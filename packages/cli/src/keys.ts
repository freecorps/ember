// `ember keys rotate` (PLAN §9, §7): rotate the JWT signing key, the files URL signing secret, the auth secret and the
// secret of `ctx.tokens` (`--tokens`: token-keys.ts) of a deployed environment.
//
// Worker secrets are write-only, so a rotation never reads a value back: secrets rotate by *generation*. `<NAME>` is
// generation 0 and `<NAME>_R<n>` generation n; the runtime signs with the highest generation and verifies with every
// one still bound. A `--files` rotation uploads generation n+1 and deletes the generations older than n (the previous
// one keeps verifying what was signed before — download URLs live ≤ TTL + 5 min). An `--auth-secret` rotation keeps
// every older generation unless `--prune-old-generations` is given (#299).
//
//   --jwt          new JWT signing key (Auth DO); old keys stay in /api/auth/jwks for Better Auth's grace period (30 d),
//                  so tokens already issued (5 min TTL) keep verifying; EMBER_AUTH_JWKS is refreshed from the Auth
//                  DO's answer. No sign-out. Every call of a run carries one rotation id, which the Auth DO applies
//                  once, so a retry mints nothing; it goes to keys/rotate-once, which only that handler serves (an
//                  older runtime answers 404 and mints nothing). A run mints at most one key.
//   --jwt --emergency --yes
//                  an incident (a key or the grant key exposed): POST /api/_ember/keys/rotate-emergency (admin feature
//                  keys/rotate-emergency, checked first). The Auth DO deletes every JWT key (/api/auth/jwks stops
//                  publishing them: tokens they signed stop verifying as verifiers refresh), replaces the grant key and
//                  empties the refresh spill, and must answer `emergency: true` (an older one, or a lazy entry point
//                  that drops the argument, does not: refused). EMBER_AUTH_JWKS is rewritten from the answer (a failure
//                  to is an error that says how to finish: --resume), then /api/auth/jwks is polled (advisory: a warning
//                  if a deleted kid is still listed; a 404 before any set: unchecked) (docs/design/auth-refresh.md §4.3).
//                  Never retried: a second run is another emergency rotation.
//   --jwt --emergency --resume
//                  finishes one that committed (EMBER_AUTH_JWKS not rewritten): no rotation; EMBER_AUTH_JWKS rewritten
//                  from the Auth DO's current keys (GET /api/_ember/keys/rotate-emergency: authenticated, no-store; never
//                  the public /api/auth/jwks, which a cache may hold), then read again to check it.
//   --files        new EMBER_STORAGE_SECRET generation (proxy-mode download URLs). No downtime.
//   --auth-secret  new EMBER_AUTH_SECRET generation + a JWT key minted under it. Signs everybody out of cookie
//                  sessions (they are signed with the old secret); generation 0 stays bound as Better Auth's legacy
//                  key, used only to decrypt key material encrypted before the first rotation. Needs --yes.
//                  A preflight (`GET /api/_ember/auth/status`) refuses before any change against a runtime or auth
//                  package that cannot report its key material. Every older generation stays bound (#299): Better
//                  Auth decrypts 2FA TOTP secrets and backup codes, and OAuth tokens under `encryptOAuthTokens`, with
//                  the generation they were written under, and the Auth DO moves them to the newest one a week after it
//                  is bound (`encrypted` in the status; packages/auth/src/reencrypt.ts). The run ends once the Auth DO
//                  confirms (`wrappedUnder`, polled read-only after one rotation) that its readable key material is
//                  wrapped under the new one (docs/design/auth-refresh.md §4.3, D-b12). Rotations must not run
//                  concurrently (a generation is re-listed right before it is written).
//   --auth-secret --prune-old-generations --yes
//                  opt-in: after that confirmation, deletes the generations older than the previous one (generation 0
//                  stays), unless a look that the Auth DO made with the new one finds something under them
//                  (`stillNeeded`). Refused before any change while the Auth DO still needs one (`checkPrune`). A
//                  warning first names what becomes unreadable (`PRUNE_LOSS`). Each
//                  generation is a Worker secret, and Cloudflare caps a Worker at 64 (Free) / 128 (Paid) variables and
//                  secrets together: a write refused there is reported as such, nothing deleted.
//
// `ember keys status`: the Auth DO's key material (`GET /api/_ember/auth/status`); non-zero exit when the grant key is
// unreadable.

import { createHash, randomBytes } from "node:crypto";
import { embeddedJwksNote, embeddedJwksOf, publicJwk } from "./auth-jwks.ts";
import type { CfClient } from "./deploy/cf.ts";
import { emberCommand, type CommandTarget } from "./ember-command.ts";
import { ago } from "./restore.ts";
import { apiUrl, checkCredentialUrl } from "./secure-url.ts";
import { checkRotateTokens, rotateTokens } from "./token-keys.ts";
import { halfwayLine, isSavedHalfway, type SavedHalfway } from "./halfway.ts";
import { deleteCommands, deleteSecret, putNewSecret, putSecret, secretNames } from "./worker-secrets.ts";
import { directFetch } from "./direct-fetch.ts";

export type RotateKind = "jwt" | "files" | "auth-secret" | "tokens";

export interface RotateOptions {
  client: CfClient;
  worker: string;
  /** Deployment base URL. Not used by `--files` and `--tokens`, nor is `adminToken`: they only write Worker secrets. */
  url: string;
  /** Where clients read `/api/auth/jwks`, when `url` does not serve it (`workersDev: "admin"`). */
  publicUrl?: string;
  adminToken: string;
  kinds: RotateKind[];
  yes?: boolean;
  /** With `--jwt` alone (`rotateEmergency`) or `--tokens` alone (`rotateTokens`): the emergency rotation. */
  emergency?: boolean;
  /** With `emergency`: finish one that committed, rotating nothing (`resumeEmergency`). */
  resume?: boolean;
  /**
   * With `--auth-secret` and `yes`: delete the generations older than the previous one once the rotation is confirmed
   * (generation 0 stays). Off by default: data Better Auth encrypted under them becomes unreadable (#299).
   * With `--tokens` and `yes`: the same for the token keys (generation 0 included).
   */
  pruneOldGenerations?: boolean;
  /** What the commands in the messages must name (`emberCommand`). */
  target?: CommandTarget;
  fetch?: typeof fetch;
  log?: (line: string) => void;
  sleep?: (ms: number) => Promise<void>;
}

const GEN = (name: string) => new RegExp(`^${name}(?:_R(\\d+))?$`);

/** Generations of `name` bound to the Worker: `[{ name, gen }]`, oldest first. */
export function generations(secretNames: string[], name: string): Array<{ name: string; gen: number }> {
  const re = GEN(name);
  return secretNames
    .map((n) => [n, re.exec(n)] as const)
    .filter(([, m]) => m)
    .map(([n, m]) => ({ name: n, gen: m![1] === undefined ? 0 : Number(m![1]) }))
    .sort((a, b) => a.gen - b.gen);
}

/** The new generation's name and the old ones to delete afterwards (keeps current + new; `keep0` keeps generation 0). */
export function planRotation(secretNames: string[], name: string, keep0 = false): { next: string; remove: string[] } {
  const gens = generations(secretNames, name);
  const current = gens.length ? gens[gens.length - 1]!.gen : -1;
  return {
    next: `${name}_R${current + 1}`,
    remove: gens.filter((g) => g.gen < current && !(keep0 && g.gen === 0)).map((g) => g.name),
  };
}

/** What deleting an `EMBER_AUTH_SECRET` generation loses for good (#299), past what the Auth DO knows of and moves first. */
export const PRUNE_LOSS =
  "data encrypted under a deleted generation becomes unreadable for good; the Auth object moves two-factor TOTP secrets and backup codes, " +
  "account OAuth tokens stored with `account.encryptOAuthTokens` and the encrypted client secrets of the OAuth provider plugin to the newest generation, " +
  "and none is deleted while one of these needs it (#299), but it does not know what other plugins, or your own code, encrypt with the auth secret, " +
  "and a restore of the Auth object to before that move brings back values that need the deleted generation";

/** What else Better Auth encrypted, by generation (`EncryptedStatus` of `@freecorps/ember-auth`, #299). */
type EncryptedStatus = { newest: number; under: Record<string, number>; state: "counting" | "waiting" | "moving" | "done"; unreadable?: number[]; movesAt?: number; countedAt?: number; inCookies?: true };

function encryptedOf(v: unknown): EncryptedStatus | undefined {
  const e = v as Partial<EncryptedStatus> | null | undefined;
  if (typeof e !== "object" || e === null || typeof e.newest !== "number" || typeof e.under !== "object" || e.under === null) return undefined;
  if (e.state !== "counting" && e.state !== "waiting" && e.state !== "moving" && e.state !== "done") return undefined;
  return {
    newest: e.newest,
    under: Object.fromEntries(Object.entries(e.under).map(([g, n]) => [g, Number(n)])),
    state: e.state,
    ...(Array.isArray(e.unreadable) ? { unreadable: e.unreadable.map(Number) } : {}),
    ...(typeof e.movesAt === "number" ? { movesAt: e.movesAt } : {}),
    ...(typeof e.countedAt === "number" ? { countedAt: e.countedAt } : {}),
    ...(e.inCookies === true ? { inCookies: true } : {}),
  };
}
const day = (ms: number) => `${new Date(ms).toISOString().slice(0, 16)}Z`;

/**
 * Before any change of `--auth-secret --prune-old-generations` (#299): throws while the Auth DO still has something under a
 * generation that is due for deletion, or cannot say. What no bound secret decrypts is no reason to keep one: it answers so.
 */
function checkPrune(names: string[], e: EncryptedStatus | undefined, status: string, log: (l: string) => void): void {
  const { remove } = planRotation(names, "EMBER_AUTH_SECRET", true);
  if (!remove.length) return;
  const gens = generations(names, "EMBER_AUTH_SECRET");
  const newest = gens[gens.length - 1]!.gen;
  const no = (why: string) => new Error(`--prune-old-generations would delete ${remove.join(", ")}, and ${why}; nothing was changed. Without --prune-old-generations the rotation keeps every generation, which is safe`);
  if (!e) throw no("the Auth object does not say what is still encrypted under them (an older @freecorps/ember-auth or @freecorps/ember-runtime): update both and redeploy");
  if (e.inCookies) {
    throw no("`account.storeAccountCookie` is on: the browsers have encrypted OAuth tokens too, Better Auth sets that cookie again with the same ones as long as a session is used, and nobody can count them. To delete them, turn the option off, deploy, wait until the last of these cookies has ended (`session.cookieCache.maxAge`, 5 minutes by default), and run this again");
  }
  if (e.newest !== newest) throw no(`the Auth object runs with generation ${e.newest} as its newest, not ${newest}: wait for the last version of the Worker to serve, and check ${status}`);
  if (e.state === "counting") throw no(`the Auth object is still counting what is encrypted under them: look again with ${status}`);
  const { needed, lost } = heldUnder(remove, e);
  if (needed) {
    throw no(`something still needs them: ${needed}. The Auth object moves them to generation ${newest} ${e.state === "waiting" && e.movesAt ? `from ${day(e.movesAt)} on, a week after it was bound` : "now"}: run this again once ${status} shows none`);
  }
  if (lost) log(`  warning: ${lost} (2FA secrets, OAuth tokens): no bound secret decrypts them, so they are lost with or without this deletion, unless a generation that was overwritten is bound again with its old value`);
}

/** What is under the generations `remove`: `needed` where the Auth DO can decrypt any of it, or did not say that it cannot. */
function heldUnder(remove: string[], e: EncryptedStatus): { needed: string; lost: string } {
  const held = generations(remove, "EMBER_AUTH_SECRET").filter((g) => (e.under[g.gen] ?? 0) > 0);
  const said = (lost: boolean) => held.filter((g) => !!e.unreadable?.includes(g.gen) === lost).map((g) => `${values(e.under[g.gen]!)} under ${g.name}`).join(", ");
  return { needed: said(false), lost: said(true) };
}

/**
 * After the rotation, before the deletion: why `remove` has to stay, or null. The Auth DO looks at every row again once it
 * runs with the new generation. A look from before says less: a token refresh that was asking its provider while its row
 * moved writes back what it had read, and a generation that nothing could use may have its old value back.
 */
function stillNeeded(remove: string[], gen: number, e: EncryptedStatus | undefined): { why: string; again: "soon" | "counting" | null } | null {
  if (!e) return { why: "the Auth object does not say what is still encrypted under them", again: "soon" };
  if (e.newest !== gen) return { why: `the Auth object still runs with generation ${e.newest} as its newest`, again: "soon" };
  if (e.state === "counting") return { why: "the Auth object is still counting what is encrypted under them", again: "counting" };
  const { needed } = heldUnder(remove, e);
  return needed ? { why: `something needs them: ${needed}`, again: null } : null;
}
const values = (n: number) => `${n} value${n === 1 ? "" : "s"}`;

/** Cloudflare's cap on a Worker's environment variables and secrets together. */
const WORKER_VARS_CAP = "64 on Workers Free, 128 on Workers Paid, variables and secrets together";

export interface RotateResult {
  jwt?: { kids: string[]; jwksSecret: boolean; wrappedUnder?: number; emergency?: { deletedKids: string[]; grantKid?: string } };
  files?: { added: string; removed: string[] };
  authSecret?: { added: string; removed: string[] };
  tokens?: { added: string; removed: string[] };
}

/** A rotation call the runtime refused before it minted anything. */
class JwtRefused extends Error {}

/** The order in which a run rotates its kinds. `--auth-secret` mints a JWT key itself, which is what `--jwt` asks. */
const ORDER: RotateKind[] = ["tokens", "files", "auth-secret", "jwt"];
const ordered = (kinds: ReadonlySet<RotateKind>): RotateKind[] => ORDER.filter((k) => kinds.has(k) && !(k === "jwt" && kinds.has("auth-secret")));

/** The command that rotates these kinds of a run, with the flags the run was given for them. */
function rotateCommand(o: Pick<RotateOptions, "pruneOldGenerations" | "emergency" | "target">, kinds: RotateKind[]): string {
  // With both, `rotateKeys` refuses --prune-old-generations: it is for the one of the two the run has.
  const prune = o.pruneOldGenerations === true && kinds.some((k) => k === "auth-secret" || k === "tokens");
  const yes = prune || o.emergency === true || kinds.includes("auth-secret");
  return emberCommand(o.target, `keys rotate${kinds.map((k) => ` --${k}`).join("")}${prune ? " --prune-old-generations" : ""}${o.emergency ? " --emergency" : ""}${yes ? " --yes" : ""}`);
}

export async function rotateKeys(o: RotateOptions): Promise<RotateResult> {
  const log = o.log ?? ((l: string) => console.log(l));
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const f = directFetch(o.fetch);
  const out: RotateResult = {};
  const kinds = new Set(o.kinds.length ? o.kinds : (["jwt"] as RotateKind[]));
  // One of the two: what is lost differs, and one --yes must not confirm both.
  if (o.pruneOldGenerations && kinds.has("auth-secret") === kinds.has("tokens")) {
    throw new Error("--prune-old-generations goes with --auth-secret or with --tokens, one at a time");
  }
  const tokenOptions = { client: o.client, worker: o.worker, yes: o.yes === true, emergency: o.emergency === true, pruneOldGenerations: o.pruneOldGenerations === true, log, command: rotateCommand(o, ["tokens"]), deployCommand: emberCommand(o.target, "deploy") };
  if (kinds.has("tokens")) checkRotateTokens(tokenOptions);
  if (kinds.size === 1 && kinds.has("tokens")) return { tokens: await rotateTokens(tokenOptions) };
  if (o.emergency) {
    if (kinds.size !== 1 || !kinds.has("jwt")) throw new Error("--emergency goes with --jwt alone or with --tokens alone");
    return { jwt: await rotateEmergency(o, log, sleep, f) };
  }
  if (o.pruneOldGenerations && kinds.has("auth-secret") && !o.yes) {
    throw new Error(`--prune-old-generations deletes older EMBER_AUTH_SECRET generations: ${PRUNE_LOSS}; pass --yes to proceed`);
  }
  if (kinds.has("auth-secret") && !o.yes) {
    throw new Error("--auth-secret signs every user out of cookie sessions (they are signed with the old secret); pass --yes to proceed");
  }
  // Before any Cloudflare call: a refused URL must not leave a half-done rotation behind.
  // `--auth-secret` mints a JWT key through the admin endpoint too (it adds "jwt" below).
  if (kinds.has("jwt") || kinds.has("auth-secret")) checkCredentialUrl(o.url);
  // `--auth-secret` preflight (#217), before any change (no secret written, nobody signed out): the runtime and the
  // auth package must report the Auth DO's key material, which is how the rotation is confirmed before any deletion.
  // N Auth shards (from the preflight's status): the messages name the shards, never "an older runtime".
  let shardedTier = false;
  let encrypted: EncryptedStatus | undefined;
  if (kinds.has("auth-secret")) {
    const st = await readAuthStatus(f, o.url, o.adminToken);
    if (!st.ok) throw new Error(`keys rotate --auth-secret: ${st.message}; nothing was changed`);
    encrypted = st.status.encrypted;
    // N Auth shards (#217 c6c, auth-sharding.md §7.3): every shard must answer before a secret is written, and the
    // runtime must rotate on every shard (else the rotation could not be confirmed, and everyone is signed out for nothing).
    if (st.missing.length) {
      throw new Error(`keys rotate --auth-secret: Auth shard ${st.missing.join(", ")} did not answer auth/status, so no rotation could be confirmed on it; nothing was changed: run it again once every shard answers (${emberCommand(o.target, "auth shards status")})`);
    }
    if (st.sharded) {
      shardedTier = true;
      if (st.staticSource === "settings") log(`  warning: ${IN_CODE}`);
      await checkFeature(o, f, SHARDS_FEATURE, "--auth-secret");
      // The runtime's feature says nothing of the auth package (m-4 on #419): a whole read of every shard's keys, each
      // shard's line in it, shows both fan out before anyone is signed out.
      await checkEveryShardReads(o, f, st.gens.map((g) => g.shard));
    }
    if (st.status.grantKey === "unreadable") {
      throw new Error(
        "keys rotate --auth-secret: the Auth DO's grant key is unreadable (a secret generation was deleted or overwritten by hand), so no rotation can be confirmed; " +
          "nothing was changed. No grant is issued and every JWT refresh takes the Auth DO path; it reads again only once the generation it is wrapped under is bound again with its old value",
      );
    }
  }
  // `--jwt`: whether the runtime has keys/rotate-once, and at N Auth shards what must hold before anything is changed,
  // the other kinds of the run included.
  let jwtOnce = false;
  let jwtSharded = false;
  if (kinds.has("jwt") && !kinds.has("auth-secret")) {
    // A status that cannot be read is no reason to stop: the old route, once, as before #217 c6c. `readAuthStatus`
    // answers a failure rather than throwing; the `.catch` is a defence only (Mira 4905686079).
    const st = await readAuthStatus(f, o.url, o.adminToken).catch((e: unknown) => ({ ok: false as const, message: (e as Error).message, permanent: false, unauthorized: undefined }));
    // A refused admin token is refused again after the other kinds have rotated.
    if (!st.ok && st.unauthorized) throw new Error(`keys rotate --jwt: ${st.message}; nothing was changed`);
    jwtOnce = st.ok;
    // N Auth shards: only a runtime that rotates every shard (and says which did not) is asked, and only while every
    // shard answers (m-3 on #419: a missing one would fail all 20 attempts).
    if (st.ok && st.sharded) {
      jwtSharded = true;
      if (st.missing.length) {
        throw new Error(`keys rotate --jwt: Auth shard ${st.missing.join(", ")} did not answer auth/status, so the rotation would fail on it; nothing was changed: run it again once every shard answers (${emberCommand(o.target, "auth shards status")})`);
      }
      await checkFeature(o, f, SHARDS_FEATURE, "--jwt");
      if (st.staticSource === "settings") log(`  warning: ${IN_CODE}`);
    }
  }
  // Read once: no rotation below changes what the others look up in it, and each lists again right before its write.
  const names = await secretNames(o.client, o.worker);
  if (kinds.has("auth-secret") && !names.includes("EMBER_AUTH_SECRET")) throw new Error("--auth-secret: this Worker has no EMBER_AUTH_SECRET (no local Auth DO)");
  if (kinds.has("auth-secret") && o.pruneOldGenerations) checkPrune(names, encrypted, emberCommand(o.target, "keys status"), log);

  // Another run rotates a finished kind once more, and a prune then deletes the key that signed until this run. So an
  // error names the kinds that finished, and the command for those that did not start.
  const order = ordered(kinds);
  const finished: string[] = [];
  const done = () => `Finished in this run, not to be repeated: ${finished.join("; ")}`;
  const step = async (kind: RotateKind, rotate: () => Promise<string>): Promise<void> => {
    try {
      finished.push(await rotate());
    } catch (e) {
      const rest = order.slice(order.indexOf(kind) + 1);
      if (!finished.length && !rest.length) throw e;
      throw new Error(
        (e as Error).message +
          (finished.length ? `. ${done()}` : "") +
          (rest.length ? `. Not started in this run: ${rest.map((k) => `--${k}`).join(", ")}. Once --${kind} is settled, run ${rotateCommand(o, rest)}` : ""),
        { cause: e },
      );
    }
  };
  /** The secrets right before a write of `name`: a generation another run added meanwhile would be overwritten. */
  const beforeWrite = async (kind: "files" | "auth-secret", name: string, next: string, keep0: boolean) => {
    const fresh = await secretNames(o.client, o.worker).catch((e: unknown) => {
      throw new Error(`keys rotate --${kind}: the Worker's secrets could not be listed (${(e as Error).message}); ${name} was not changed. Run ${rotateCommand(o, [kind])}`);
    });
    const plan = planRotation(fresh, name, keep0);
    if (fresh.includes(next) || plan.next !== next) {
      throw new Error(`keys rotate --${kind}: ${next} appeared meanwhile: another rotation is running or just ran (rotations must not run concurrently); ${name} was not changed`);
    }
    return { fresh, remove: plan.remove };
  };

  // One id for every rotation call of this run: the Auth DO applies an id once (docs/design/auth-refresh.md §4.3), so a
  // retry of a call that committed without answering mints nothing.
  const rotationId = randomBytes(16).toString("base64url");
  // N Auth shards (C-1 on #419): a write of EMBER_AUTH_JWKS the Worker was not seen serving fails the run at its end.
  let unserved = false;

  /**
   * One JWT key rotation, then `EMBER_AUTH_JWKS` refreshed from its answer (the Auth DO's own JWKS; the public
   * `/api/auth/jwks` is the serving isolate's cached copy, possibly the one embedded at deploy).
   *
   * `once` (a runtime that answers `auth/status`): `POST /api/_ember/keys/rotate-once` with the run's id, up to 20
   * times. Only the idempotent handler serves that route, down to the Auth DO's own method (`rotateJwksOnce`), so a
   * retry is safe whichever version serves it: an older runtime answers 404 `not_found` (a rollback, a rollout in
   * progress) and mints nothing, and the call is tried again. Otherwise (an older runtime or auth package, `--jwt`
   * only): `POST /api/_ember/keys/rotate` once, never retried, since that handler may ignore the id.
   */
  const rotateJwt = async (once: boolean): Promise<{ wrappedUnder?: unknown }> => {
    type Answer = { ok?: boolean; kids?: string[]; keys?: unknown[]; wrappedUnder?: unknown; replayed?: unknown; rotationId?: unknown; order?: unknown; shards?: unknown; error?: { code: string; message: string } };
    let body: Answer = {};
    let failure = "";
    let answered = false;
    // Every 404 so far came from a runtime without the route: then nothing was minted by any call.
    let olderOnly = true;
    let calls = 0;
    const attempts = once ? 20 : 1;
    for (let i = 0; i < attempts; i++) {
      // The Worker may still be rolling out (or rolling back), or the Auth DO restarting under it.
      if (i > 0) await sleep(1500);
      calls++;
      try {
        const r = await f(apiUrl(o.url, once ? "/api/_ember/keys/rotate-once" : "/api/_ember/keys/rotate"), {
          method: "POST",
          headers: { authorization: `Bearer ${o.adminToken}`, "content-type": "application/json" },
          body: JSON.stringify({ rotationId }),
        });
        body = (await r.json().catch(() => ({}))) as Answer;
        if (r.ok && body.ok) {
          answered = true;
          break;
        }
        if (once && r.status === 404 && body.error?.code === "not_found") {
          // A version without the route answered (it minted nothing): wait for the new one.
          failure = "not_found: this version of the runtime does not serve keys/rotate-once (an older @freecorps/ember-runtime)";
          continue;
        }
        const refused = r.status === 400 || r.status === 401 || r.status === 403 || r.status === 404 || r.status === 501;
        failure = `${body.error?.code ?? `HTTP ${r.status}`}: ${body.error?.message ?? ""}`;
        // Another call would be refused too. Nothing was minted, unless a call before this one failed with no such answer.
        if (refused && olderOnly) throw new JwtRefused(`keys rotate: ${failure}; no JWT key was minted. Once the cause is fixed, run ${rotateCommand(o, ["jwt"])}`);
        olderOnly = false;
        if (refused) break;
      } catch (e) {
        if (e instanceof JwtRefused) throw e;
        olderOnly = false;
        failure = `no answer (${(e as Error).message})`;
      }
    }
    if (!answered) {
      const jwks = names.includes("EMBER_AUTH_JWKS") ? "; EMBER_AUTH_JWKS was not refreshed (the Worker verifies a key it lacks through the Auth DO)" : "";
      if (once && olderOnly) throw new Error(`keys rotate: no version that serves keys/rotate-once answered in ${attempts} attempts (${failure}); nothing was minted. Once it is updated, run ${rotateCommand(o, ["jwt"])}`);
      throw new Error(`keys rotate: the rotation did not answer (${failure})${once ? ` after ${calls} attempts with one rotation id` : " and was not retried (this runtime has no keys/rotate-once: a retry could mint a second key)"}; it may have committed${jwks}`);
    }
    if (once && body.rotationId !== rotationId) log("  warning: the rotation's answer does not echo its rotation id: the handler that answered did not apply it");
    const kids = body.kids ?? [];
    log(`  jwt: new signing key${body.replayed === true ? " (an earlier attempt of this run minted it)" : ""}; published kids: ${kids.join(", ")}`);
    let jwksSecret = false;
    if (names.includes("EMBER_AUTH_JWKS")) {
      // The Worker verifies first with the JWKS embedded at deploy: the Auth DO's set, so the new kid needs no DO round trip.
      // Only the newest keys that fit in a secret (5 KB): the Worker verifies the others through the Auth DO.
      const fit = Array.isArray(body.keys) && body.keys.length ? embeddedJwksOf({ keys: body.keys as Array<Record<string, unknown>>, order: body.order, shards: body.shards }) : null;
      if (fit?.text) {
        const seen = await writeJwks(o, f, sleep, fit.text, Array.isArray(body.shards));
        jwksSecret = true;
        log(`  jwt: EMBER_AUTH_JWKS refreshed from the Auth DO (${fit.kept} keys)`);
        // The rotation is done either way: the rest of the run goes on, and the run fails at its end (C-1 on #419).
        if (seen === "timeout") unserved = true;
      }
      const note = fit && embeddedJwksNote(fit);
      if (note) log(`  warning: ${note}`);
      if (!fit) {
        log("  warning: this runtime's rotation answer carries no keys (an older @freecorps/ember-runtime): EMBER_AUTH_JWKS not refreshed; the Worker verifies the new key through the Auth DO");
      }
    }
    out.jwt = { kids, jwksSecret, ...(typeof body.wrappedUnder === "number" ? { wrappedUnder: body.wrappedUnder } : {}) };
    return { wrappedUnder: body.wrappedUnder };
  };

  const rotateFiles = async (): Promise<string> => {
    const { next } = planRotation(names, "EMBER_STORAGE_SECRET");
    const { remove } = await beforeWrite("files", "EMBER_STORAGE_SECRET", next, false);
    const put = await putNewSecret(o.client, o.worker, next, randomBytes(32).toString("base64url"));
    if (put.state !== "written") {
      // Another run would take a write that landed for the previous generation, and delete the one that signed until now.
      throw new Error(
        `keys rotate --files: ${next} could not be written (${put.error}); ` +
          (put.state === "refused"
            ? `EMBER_STORAGE_SECRET was not changed. Once the cause is fixed, run ${rotateCommand(o, ["files"])}`
            : `it may have been written: look for it in \`bunx wrangler secret list --name ${o.worker}\`. If it is there, it signs and the rotation is done; another run would delete the generation that signed the download URLs already out. If it is not, wait a minute and look again; only then run ${rotateCommand(o, ["files"])}`),
      );
    }
    if (put.error) log(`  files: the write of ${next} failed (${put.error}), but ${next} is there`);
    log(`  files: ${next} signs from now on (the previous generation keeps verifying until the next rotation: run --files once, a second run is a second rotation and deletes it)`);
    const removed: string[] = [];
    for (const n of remove) {
      try {
        await deleteSecret(o.client, o.worker, n);
      } catch (e) {
        const left = remove.filter((x) => !removed.includes(x));
        throw new Error(
          `keys rotate --files: ${next} signs, but ${n} could not be deleted (${(e as Error).message}). ` +
            `${removed.length ? `Deleted: ${removed.join(", ")}. ` : ""}Still bound (${n} perhaps not): ${left.join(", ")}. ` +
            `Finish with ${deleteCommands(left, o.worker)}, not with another rotation, which would also delete the generation that signed until now: the download URLs already out would stop working early`,
        );
      }
      removed.push(n);
    }
    if (removed.length) log(`  files: deleted ${removed.join(", ")}`);
    out.files = { added: next, removed };
    return `--files (${next} signs)`;
  };
  const rotateAuthSecret = async (): Promise<string> => {
    const plan = planRotation(names, "EMBER_AUTH_SECRET", true);
    // D-b12 keeps the grant key through an overwritten generation, but the newest JWT key would be lost.
    const { fresh, remove: due } = await beforeWrite("auth-secret", "EMBER_AUTH_SECRET", plan.next, true);
    // #299: older generations stay bound unless the operator opts in to deleting them. Both lists from the listing
    // the write is checked against, so every message names the generations bound at write time (Mira 4933239721).
    let remove = o.pruneOldGenerations ? due : [];
    const older = generations(fresh, "EMBER_AUTH_SECRET").map((g) => g.name);
    if (o.pruneOldGenerations) {
      // The loss warning only when a generation is due for deletion (Gitar 4933191061).
      log(remove.length
        ? `  warning: --prune-old-generations: ${remove.join(", ")} will be deleted once the Auth DO confirms ${plan.next}; ${PRUNE_LOSS}`
        : `  --prune-old-generations: no generation is due for deletion once the Auth DO confirms ${plan.next}`);
    }
    const put = await putNewSecret(o.client, o.worker, plan.next, randomBytes(32).toString("base64url"));
    if (put.state !== "written") {
      // Never a deletion to make room: the operator decides (#299).
      throw new Error(
        `keys rotate --auth-secret: ${plan.next} could not be written (${put.error}); ` +
          (put.state === "refused"
            ? "the auth secret was not changed and nobody was signed out. "
            : `it may have been written: check with ${emberCommand(o.target, "keys status")} before anything else. If ${plan.next} is bound, it signs and everyone was signed out: finish with ${rotateCommand(o, ["jwt"])}, ` +
              `not with another --auth-secret, which would sign everyone out again. If it is not, wait a minute and look again; only then run ${rotateCommand(o, ["auth-secret"])}. `) +
          `The Worker had ${fresh.length} secrets bound (vars not counted), ${older.length} of them EMBER_AUTH_SECRET generations, all kept` +
          (put.state === "refused"
            ? `. If Cloudflare refused it for the Worker's limit on variables and secrets (${WORKER_VARS_CAP}), free a slot (${emberCommand(o.target, "env rm <NAME>")} for an app secret or var you no longer need). Then run ${rotateCommand(o, ["auth-secret"])}. No generation is deleted to make room: ` +
              `--prune-old-generations deletes only after the new generation is confirmed (before that the grant key could become unreadable), and ${PRUNE_LOSS}`
            : ""),
      );
    }
    if (put.error) log(`  auth-secret: the write of ${plan.next} failed (${put.error}), but ${plan.next} is there`);
    log(`  auth-secret: ${plan.next} signs from now on; cookie sessions signed before are invalid`);
    const gen = Number(plan.next.slice("EMBER_AUTH_SECRET_R".length));
    const kept = remove.length ? `kept ${remove.join(", ")}` : o.pruneOldGenerations || !older.length ? "no older generation was due for deletion" : "every older generation stays bound";
    // No command deletes an EMBER_* secret by hand (`ember env rm` refuses managed names): the generations
    // --prune-old-generations would have deleted stay bound, which is safe (they only decrypt; the new one signs).
    const leftBound = remove.length
      ? ` ${remove.join(", ")} stay${remove.length === 1 ? "s" : ""} bound: that is safe (older generations only decrypt; ${plan.next} signs); only a later --auth-secret --prune-old-generations rotation that is confirmed deletes ${remove.length === 1 ? "it" : "them"}.`
      : "";
    // Do not repeat the rotation: a second --auth-secret adds another generation and signs everyone out again.
    const next = `Wait for the new version to serve and check ${emberCommand(o.target, "keys status")}: it should name generation ${gen} with the grant key not unreadable.${leftBound} Do not run --auth-secret again to finish this one: it would sign everyone out again`;
    // Let the new version (with the new secret) take traffic before minting the key that must be encrypted with it.
    await sleep(8000);
    // A JWT key encrypted with the new secret (the old ones are retired, still published for verification).
    // The preflight showed a runtime and auth package that answer auth/status, which ship with keys/rotate-once.
    let rotated: { wrappedUnder?: unknown };
    try {
      rotated = await rotateJwt(true);
    } catch (e) {
      throw new Error(`${(e as Error).message}. ${plan.next} is bound and signs; ${kept}. ${next}`);
    }
    if (typeof rotated.wrappedUnder !== "number") {
      // At N Auth shards the generation is absent when a shard reported none (c6c-1), not only from an older runtime.
      const who = shardedTier
        ? `an Auth shard reported no generation (${emberCommand(o.target, "auth shards status")} names it)`
        : "an older runtime answered the rotation";
      throw new Error(`keys rotate: the runtime did not confirm which secret generation the Auth DO's keys are wrapped under (${who}); ${plan.next} is bound and signs; ${kept}. ${shardedTier ? "Check that shard's status and auth package" : "Update @freecorps/ember-runtime and @freecorps/ember-auth"} and redeploy. ${next}`);
    }
    // The Auth DO's confirmation that its readable key material is wrapped under the new generation: only then are
    // older generations deleted (D-b12). Read-only (the boot that binds the new generation re-wraps): no new key.
    let last: AuthKeyStatus | null = null;
    // The last failed read, kept for the error; one that another read would answer the same (or three reads in a row
    // with no answer at all: the Worker or the network is down, not rolling out) ends the poll early.
    let failed: { message: string; permanent: boolean } | null = null;
    let unanswered = 0;
    // N Auth shards: the top-level generation is the oldest shard's, null while one is missing; `lagging` names them.
    let lagging = "";
    for (let i = 0; i < 20; i++) {
      const st = await readAuthStatus(f, o.url, o.adminToken);
      if (st.ok) {
        last = st.status;
        failed = null;
        unanswered = 0;
        const behind = st.gens.filter((s) => s.wrappedUnder === null || s.wrappedUnder < gen).map((s) => `shard ${s.shard} at ${String(s.wrappedUnder)}`);
        lagging = [...behind, ...st.missing.map((k) => `shard ${k} not answering`)].join(", ");
        if (!st.missing.length && last.grantKey !== "unreadable" && last.wrappedUnder !== null && last.wrappedUnder >= gen) break;
        log(`  auth-secret: the Auth DO reports generation ${String(last.wrappedUnder)}${last.grantKey === "unreadable" ? " and an unreadable grant key" : ""}${lagging ? ` (${lagging})` : ""}; waiting for ${gen}`);
      } else {
        failed = st;
        // A failed read says nothing of the shards: the cause is the failure, never an earlier read's lag.
        lagging = "";
        unanswered = st.network ? unanswered + 1 : 0;
        log(`  auth-secret: auth/status failed: ${st.message}`);
        if (st.permanent || unanswered >= 3) break;
      }
      if (i < 19) await sleep(1500);
    }
    if (failed || !last || last.grantKey === "unreadable" || last.wrappedUnder === null || last.wrappedUnder < gen || lagging) {
      const why = failed
        ? `auth/status failed${failed.permanent ? "" : " on the last read"}: ${failed.message}`
        : !last
          ? "auth/status did not answer"
          : last.grantKey === "unreadable"
            ? "the grant key is unreadable"
            : `its key material is wrapped under generation ${String(last.wrappedUnder)}${lagging ? `: Auth ${lagging}` : ""}`;
      throw new Error(`keys rotate: the Auth DO has not confirmed generation ${gen} (${why}); ${plan.next} is bound and signs; ${kept}. ${next}`);
    }
    out.jwt = { ...out.jwt!, wrappedUnder: last.wrappedUnder };
    // Only on --prune-old-generations (#299), and only by a look that the Auth DO made with the new generation.
    let needed: ReturnType<typeof stillNeeded> = null;
    // A new version is there within seconds. A whole count takes a turn of the alarm for each 2,000 rows: up to 5 minutes.
    for (let soon = 20, counting = 60; remove.length; ) {
      const st = await readAuthStatus(f, o.url, o.adminToken);
      needed = st.ok ? stillNeeded(remove, gen, st.missing.length ? undefined : st.status.encrypted) : { why: `auth/status failed: ${st.message}`, again: st.permanent ? null : "soon" };
      if (!needed?.again) break;
      if (needed.again === "counting") {
        if (!counting) break;
        if (counting-- % 12 === 0) log(`  auth-secret: ${needed.why}; waiting, up to 5 minutes for a whole count`);
        await sleep(5000);
      } else {
        if (!--soon) break;
        log(`  auth-secret: ${needed.why}; waiting`);
        await sleep(1500);
      }
    }
    if (needed) {
      log(
        `  warning: auth-secret: NOT pruned: ${needed.why}. ${remove.join(", ")} stay${remove.length === 1 ? "s" : ""} bound, which is safe (older generations only decrypt). ` +
          `The rotation itself is done: do not run it again now, it would sign everyone out again. The Auth object moves what is left in a week; once ${emberCommand(o.target, "keys status")} shows nothing under them, the next rotation with --prune-old-generations deletes them`,
      );
      remove = [];
    }
    // A failed deletion names what was deleted and what stays bound: the rotation itself is done (Mira 4933239747).
    const pruned: string[] = [];
    for (const n of remove) {
      try {
        await deleteSecret(o.client, o.worker, n);
      } catch (e) {
        // Whatever the last answer was, an earlier attempt of the client's may have deleted this one (#586).
        const left = remove.filter((x) => !pruned.includes(x) && x !== n);
        throw new Error(
          `keys rotate --auth-secret: the rotation is confirmed and ${plan.next} signs, but pruning failed (${(e as Error).message}): ` +
            `${pruned.length ? `deleted ${pruned.join(", ")}; ` : ""}${n} may or may not have been deleted (${emberCommand(o.target, "keys status")} lists the generations bound); ` +
            `${left.length ? `still bound: ${left.join(", ")}. That is safe (older generations only decrypt); only a later --auth-secret --prune-old-generations rotation that is confirmed deletes ${left.length === 1 ? "it" : "them"} (it signs everyone out again). ` : ""}` +
            `Do not run --auth-secret again to finish this one`,
        );
      }
      pruned.push(n);
    }
    out.authSecret = { added: plan.next, removed: remove };
    if (remove.length) log(`  auth-secret: pruned ${remove.join(", ")} (--prune-old-generations): ${PRUNE_LOSS}`);
    const stays = older.filter((n) => !remove.includes(n));
    if (stays.length) {
      log(`  auth-secret: kept ${stays.join(", ")} bound: they decrypt what Better Auth encrypted under them (2FA secrets and backup codes, OAuth tokens under encryptOAuthTokens; #299). The Auth object moves that to ${plan.next} in a week (${emberCommand(o.target, "keys status")} shows what is left)`);
    }
    return `--auth-secret (${plan.next} signs)`;
  };
  const rotateJwtAlone = async (): Promise<string> => {
    try {
      // keys/rotate-once ships with auth/status: a runtime or auth package without it gets the old route, once.
      await rotateJwt(jwtOnce);
    } catch (e) {
      const m = (e as Error).message;
      if (!m.includes("it may have committed")) throw e;
      // At N Auth shards some shards may have rotated and others not: a re-run finishes it (one more key on the ones
      // that rotated, a plain rotation's cost); at one Auth DO a re-run would only mint another key.
      throw new Error(
        jwtSharded
          ? `${m}. At N Auth shards it is safe to run again: check ${emberCommand(o.target, "auth shards status")}, then run ${rotateCommand(o, ["jwt"])} again (the shards that rotated mint one more key; their older keys stay published for their grace period)`
          : `${m}. Wait for the deployment to settle and check ${emberCommand(o.target, "keys status")}; do not run the rotation again to finish this one (it would mint another key)`,
      );
    }
    return "--jwt";
  };
  const rotations: Record<RotateKind, () => Promise<string>> = {
    tokens: async () => {
      out.tokens = await rotateTokens(tokenOptions);
      return `--tokens (${out.tokens.added} signs)`;
    },
    files: rotateFiles,
    "auth-secret": rotateAuthSecret,
    jwt: rotateJwtAlone,
  };
  for (const kind of order) await step(kind, rotations[kind]);
  if (unserved) throw new Error(`keys rotate: the rotation is done and EMBER_AUTH_JWKS was rewritten, but the Worker was not seen serving it ${settle(o)}${finished.length > 1 ? `. ${done()}` : ""}`);
  return out;
}

/** The admin endpoint `--jwt --emergency` calls; the runtime lists it among its features (`capabilities`). */
const EMERGENCY_FEATURE = "keys/rotate-emergency";
/**
 * Refusals of the emergency endpoint that come before any change (the token, the route, the body). Its 502
 * `emergency_unconfirmed` (an unconfirmed DO) does too; another 502 (a proxy in front of the Worker) may come after.
 */
const BEFORE_ANY_CHANGE = new Set([400, 401, 403, 404, 405]);
/** The command that finishes a committed emergency rotation without rotating again (`resumeEmergency`). */
const resumeCommand = (o: Pick<RotateOptions, "target">) => emberCommand(o.target, "keys rotate --jwt --emergency --resume");
/**
 * How to finish once the rotation committed but `EMBER_AUTH_JWKS` may still hold the deleted keys. Neither a deploy
 * (it writes the secret only when the Worker has none) nor `ember env rm` (it refuses every `EMBER_*` name) does it.
 */
const resumeHint = (o: Pick<RotateOptions, "target">) =>
  `run ${resumeCommand(o)}: it rotates nothing, and rewrites EMBER_AUTH_JWKS from the Auth DO's current keys (read through the admin API, never a cached /api/auth/jwks)`;

/** The admin feature a rotation at N Auth shards needs (#217 c6c, level 38): every shard rotated, or a 503 naming the ones that did not. */
const SHARDS_FEATURE = "keys/rotate-shards";

/**
 * `capabilities` lists `keys/rotate-emergency`, or the refusal (nothing changed); at N Auth shards `keys/rotate-shards`
 * too (a runtime without it would answer a shard's failure as a 500, never naming it).
 */
async function checkEmergencyFeature(o: RotateOptions, f: typeof fetch, what: string): Promise<boolean> {
  const features = await checkFeature(o, f, EMERGENCY_FEATURE, what);
  if (features.includes(SHARDS_FEATURE)) return true;
  const st = await readAuthStatus(f, o.url, o.adminToken);
  if (st.ok && st.sharded) throw new Error(`keys rotate ${what}: this runtime does not serve ${SHARDS_FEATURE} (an older @freecorps/ember-runtime): update it and redeploy; nothing was changed`);
  return false;
}

/**
 * `--auth-secret` at N Auth shards (m-4 on #419): `GET keys/rotate-emergency` (every shard's keys, read from each) must
 * answer a line for every shard the status named, or nothing is written: a runtime at level 38 with an auth package
 * that does not fan out would sign everyone out, then fail every rotation call.
 */
async function checkEveryShardReads(o: RotateOptions, f: typeof fetch, shards: number[]): Promise<void> {
  let why: string | null = null;
  try {
    const r = await f(apiUrl(o.url, "/api/_ember/keys/rotate-emergency"), { headers: { authorization: `Bearer ${o.adminToken}`, "cache-control": "no-cache" } });
    const body = (await r.json().catch(() => null)) as { ok?: unknown; shards?: unknown; error?: { code?: string; message?: string } } | null;
    if (!r.ok || body?.ok !== true) why = `${body?.error?.code ?? `HTTP ${r.status}`}${body?.error?.message ? `: ${body.error.message}` : ""}`;
    else {
      const got = new Set(Array.isArray(body.shards) ? (body.shards as Array<{ shard?: unknown }>).map((l) => Number(l.shard)) : []);
      const lacking = shards.filter((k) => !got.has(k));
      if (lacking.length || !Array.isArray(body.shards)) why = `no line for Auth shard ${(lacking.length ? lacking : shards).join(", ")} (an @freecorps/ember-auth before #217 c6c?)`;
    }
  } catch (e) {
    why = (e as Error).message;
  }
  if (why) throw new Error(`keys rotate --auth-secret: every Auth shard's keys could not be read (GET /api/_ember/keys/rotate-emergency: ${why}), so a rotation could not be confirmed on each; nothing was changed`);
}

/** `capabilities` lists `feature` (its features answered), or the refusal (nothing changed). */
async function checkFeature(o: RotateOptions, f: typeof fetch, feature: string, what: string): Promise<string[]> {
  let features: unknown;
  try {
    const r = await f(apiUrl(o.url, "/api/_ember/capabilities"), { headers: { authorization: `Bearer ${o.adminToken}` } });
    const body = (await r.json().catch(() => null)) as { ok?: unknown; features?: unknown; error?: { code?: string; message?: string } } | null;
    if (!r.ok || !body?.ok) throw new Error(`${body?.error?.code ?? `HTTP ${r.status}`}${body?.error?.message ? `: ${body.error.message}` : ""}`);
    features = body.features;
  } catch (e) {
    throw new Error(`keys rotate ${what}: the runtime's capabilities could not be read (${(e as Error).message}); nothing was changed`);
  }
  if (!Array.isArray(features) || !features.includes(feature)) {
    throw new Error(`keys rotate ${what}: this runtime does not serve ${feature} (an older @freecorps/ember-runtime): update it and redeploy; nothing was changed`);
  }
  return features as string[];
}

type JwksRead = { keys: Array<Record<string, unknown>>; order?: unknown } | { missing: true } | { failure: string };

/**
 * One read of the public `/api/auth/jwks`: its keys, `missing` on a 404, or why it could not be read. Advisory only (the
 * isolates' convergence): an isolate answers it from its copy, and a cache in front may keep it for its `max-age`, so
 * nothing is ever written from it. `no-cache` asks such a cache to revalidate.
 */
async function readPublicJwks(url: string, f: typeof fetch): Promise<JwksRead> {
  try {
    const jr = await f(apiUrl(url, "/api/auth/jwks"), { headers: { "cache-control": "no-cache" } });
    if (jr.status === 404) return { missing: true };
    const set = (await jr.json().catch(() => null)) as { keys?: unknown; order?: unknown } | null;
    if (!jr.ok || !Array.isArray(set?.keys)) return { failure: `HTTP ${jr.status}` };
    return { keys: set.keys as Array<Record<string, unknown>>, ...(set.order !== undefined ? { order: set.order } : {}) };
  } catch (e) {
    return { failure: (e as Error).message };
  }
}

/**
 * `/api/auth/jwks` polled until it lists none of `deleted`, up to 60 reads 1.5 s apart (every isolate's copy is at most
 * 60 s old): advisory, a warning when it still lists one (an isolate not yet refreshed, or a cache in between), never
 * the source of what is written. A 404 before any read gave a set (an app whose auth `basePath` or `jwks.jwksPath` is
 * not the default) leaves it unchecked, with a warning; a 404 after one did is a failed read like any other.
 */
async function pollJwks(url: string, deleted: string[], log: (l: string) => void, sleep: (ms: number) => Promise<void>, f: typeof fetch, _what: string): Promise<{ unchecked: boolean; listed?: string[] }> {
  let listed: string[] = deleted;
  let failure = "";
  let seen = false;
  for (let i = 0; i < 60 && listed.length; i++) {
    if (i > 0) await sleep(1500);
    const read = await readPublicJwks(url, f);
    if ("missing" in read && !seen) {
      log(`  warning: ${url}/api/auth/jwks answered 404 (a custom auth basePath or jwksPath?): the public set could not be checked; check the app's own JWKS URL no longer lists ${deleted.join(", ")}`);
      return { unchecked: true };
    }
    if (!("keys" in read)) {
      failure = "missing" in read ? "HTTP 404" : read.failure;
      continue;
    }
    seen = true;
    const now = read.keys.map((k) => String(k.kid));
    listed = deleted.filter((k) => now.includes(k));
    failure = "";
  }
  if (listed.length) {
    log(
      `  warning: ${url}/api/auth/jwks still lists ${listed.join(", ")}${failure ? ` (last read: ${failure})` : ""} (an isolate not yet refreshed, or a cache in between; EMBER_AUTH_JWKS was written from the Auth DO, not from it): check it again, and redeploy if it persists`,
    );
    return { unchecked: false, listed };
  }
  if (deleted.length) log(`  jwt: ${url}/api/auth/jwks no longer lists the deleted keys.`);
  return { unchecked: false };
}

/**
 * `ember keys rotate --jwt --emergency --yes` (docs/design/auth-refresh.md §4.3). In order: refused without `--yes`;
 * refused, nothing changed, against a runtime whose `capabilities` do not list `keys/rotate-emergency`; one call to
 * the endpoint, never retried; success only when the answer confirms it (`emergency: true` and `deletedKids`, none of
 * them still in its keys); `EMBER_AUTH_JWKS` rewritten from the answer's keys (every new isolate trusts that set for
 * 15 min), and when it cannot be, an error naming `--resume`; then `/api/auth/jwks` polled until it lists no deleted
 * kid (`pollJwks`).
 */
async function rotateEmergency(o: RotateOptions, log: (l: string) => void, sleep: (ms: number) => Promise<void>, f: typeof fetch): Promise<NonNullable<RotateResult["jwt"]>> {
  if (o.resume) return resumeEmergency(o, log, sleep, f);
  if (!o.yes) {
    throw new Error(
      "--emergency deletes every JWT signing key (tokens they signed stop verifying, every signed-in client renews at the Auth DO once) and replaces the grant key: an incident step; pass --yes to proceed",
    );
  }
  checkCredentialUrl(o.url);
  // A runtime with keys/rotate-shards gets the opt-in (M-2 on #419): this CLI handles a shard that did not rotate.
  const shardsAware = await checkEmergencyFeature(o, f, "--emergency");
  const auth = { authorization: `Bearer ${o.adminToken}` };
  // An unclear failure (no answer, a proxy's 502/504, a 500): at N Auth shards --resume cannot finish it (m-5 on #419).
  const unclear = async (why: string) => {
    if (!shardsAware) return `keys rotate --emergency: ${why}; it may have committed: ${resumeHint(o)}, and lists their kids`;
    const st = await readAuthStatus(f, o.url, o.adminToken).catch(() => null);
    if (st?.ok && !st.sharded) return `keys rotate --emergency: ${why}; it may have committed: ${resumeHint(o)}, and lists their kids`;
    const atShards = `check ${emberCommand(o.target, "auth shards status")}, then run ${rotateCommand(o, ["jwt"])} again (not --resume: it rotates nothing, so a shard that did not rotate would keep its keys published)`;
    // N unknown (c6c-5): one Auth DO's words exactly as before, then the N shards' way out as a sentence of its own.
    return st?.ok
      ? `keys rotate --emergency: ${why}; it may have committed on some Auth shards: ${atShards}`
      : `keys rotate --emergency: ${why}; it may have committed: ${resumeHint(o)}, and lists their kids. With N Auth shards (${emberCommand(o.target, "auth shards status")} lists them), ${atShards}`;
  };
  type Answer = { ok?: boolean; emergency?: unknown; deletedKids?: unknown; grantKid?: unknown; kids?: unknown; keys?: unknown; order?: unknown; shards?: unknown; missingShards?: unknown; error?: { code?: string; message?: string } };
  let r: Response;
  let body: Answer;
  try {
    r = await f(apiUrl(o.url, "/api/_ember/keys/rotate-emergency"), { method: "POST", headers: { ...auth, "content-type": "application/json" }, body: JSON.stringify(shardsAware ? { emergency: true, shards: true } : { emergency: true }) });
    body = (await r.json().catch(() => ({}))) as Answer;
  } catch (e) {
    throw new Error(await unclear(`the rotation did not answer (${(e as Error).message})`));
  }
  if (!r.ok || !body.ok) {
    const why = `${body.error?.code ?? `HTTP ${r.status}`}: ${body.error?.message ?? ""}`;
    // N Auth shards (§7.3): some shards may have rotated; --resume would not rotate the others, a re-run does.
    if (r.status === 503 && body.error?.code === "auth_shards_missing") throw new Error(shardsMissing(body, await partialRewrite(o, body, log, f, sleep), o));
    if (BEFORE_ANY_CHANGE.has(r.status) || (r.status === 502 && body.error?.code === "emergency_unconfirmed")) throw new Error(`keys rotate --emergency: ${why}`);
    // Another failure may come after the commit (the mint after the delete, say): the old keys may be gone already.
    // No read of the public set can tell: a cached one would show the old keys after a commit.
    throw new Error(await unclear(why));
  }
  const deleted = Array.isArray(body.deletedKids) && body.deletedKids.every((k) => typeof k === "string") ? (body.deletedKids as string[]) : null;
  if (body.emergency !== true || !deleted) {
    throw new Error("keys rotate --emergency: the answer does not confirm the emergency rotation (an older Auth DO, or an entry point that dropped the argument): at most a plain rotation ran and the old keys may still be published; update @freecorps/ember-auth and redeploy");
  }
  const keys = Array.isArray(body.keys) ? (body.keys as Array<Record<string, unknown>>) : [];
  const kids = keys.map((k) => String(k.kid));
  const kept = deleted.filter((k) => kids.includes(k));
  if (kept.length) throw new Error(`keys rotate --emergency: the answer still lists deleted kid(s) ${kept.join(", ")}: not confirmed`);
  const grantKid = typeof body.grantKid === "string" ? body.grantKid : undefined;
  log(`  jwt: emergency rotation: deleted ${deleted.length} key(s) (${deleted.join(", ") || "none"}); new signing key ${kids.join(", ")}${grantKid ? `; grant key replaced (${grantKid})` : ""}`);
  let jwksSecret = false;
  // Never "run it again" past this point: that is a second emergency rotation (the key just minted deleted, the grant key
  // replaced again). `--resume` finishes it.
  const committed = (why: string) => new Error(`keys rotate --emergency: the rotation committed, but ${why}: ${resumeHint(o)}; do not run the emergency rotation again`);
  let names: string[];
  try {
    names = await secretNames(o.client, o.worker);
  } catch (e) {
    throw committed(`the Worker's secrets could not be listed (${(e as Error).message}), so EMBER_AUTH_JWKS (if it has one) still holds the deleted keys`);
  }
  if (names.includes("EMBER_AUTH_JWKS")) {
    // Every new isolate trusts this set for 15 min: a deleted key in it keeps verifying there until it is rewritten.
    const fit = keys.length ? embeddedJwksOf({ keys, order: body.order, shards: body.shards }) : null;
    if (!fit?.text) throw committed("EMBER_AUTH_JWKS could not be rewritten from its answer (no key fits)");
    let seen: Awaited<ReturnType<typeof writeJwks>>;
    try {
      seen = await writeJwks(o, f, sleep, fit.text, Array.isArray(body.shards));
    } catch (e) {
      throw committed(`EMBER_AUTH_JWKS could not be rewritten (${(e as Error).message})`);
    }
    jwksSecret = true;
    log(`  jwt: EMBER_AUTH_JWKS rewritten from the Auth DO (${fit.kept} key${fit.kept === 1 ? "" : "s"})`);
    // N Auth shards (B-1 on #419): not done until the Worker serves it, so a re-run never meets the set it replaced.
    if (seen === "timeout") throw new Error(`keys rotate --emergency: the rotation committed on every Auth shard and EMBER_AUTH_JWKS was rewritten, but the Worker was not seen serving it ${settle(o)}`);
    if (seen === "settings") throw new Error(`keys rotate --emergency: the rotation committed on every Auth shard and EMBER_AUTH_JWKS was rewritten, but ${IN_CODE}: until then every isolate keeps trusting the deleted keys`);
  }
  // The public set: every isolate answers it from a copy at most 60 s old (`publicJwks`), the new version's from the
  // rewritten secret.
  await pollJwks(o.publicUrl ?? o.url, deleted, log, sleep, f, "--emergency");
  log(`  jwt: Satellites that embed this JWKS (SSO) need a redeploy; every client's next refresh renews at the Auth DO once`);
  return { kids, jwksSecret, emergency: { deletedKids: deleted, ...(grantKid ? { grantKid } : {}) } };
}

type ShardLine = { shard?: unknown; deletedKids?: unknown; keys?: unknown; static?: unknown; order?: unknown; staticJwks?: unknown };

/** The fingerprint the auth package reports of a static set (`staticFingerprint`): SHA-256, hex, of its sorted kids joined by "\n". */
function fingerprintOf(text: string): string {
  const kids = ((JSON.parse(text) as { keys?: Array<{ kid?: unknown }> }).keys ?? []).map((k) => String(k.kid)).sort();
  return createHash("sha256").update(kids.join("\n")).digest("hex");
}

/** How long, and how many reads in a row, the Worker must show the set just written (`servedAt`). */
const SETTLE_READS = 40;
const SETTLE_RUN = 3;
/** Past the settle wait. Each read waits for the slowest Auth shard's status, so 40 reads can take longer than 60 s (C-n1 on #419). */
const settle = (o: Pick<RotateOptions, "target">) => `within ${SETTLE_READS} reads ${1.5} s apart (about ${(SETTLE_READS * 1.5).toFixed(0)} s, longer while an Auth shard is slow to answer; a deploy still settling): wait for it to settle (${emberCommand(o.target, "auth shards status")}) before running an emergency rotation again`;
/** The app sets `jwks` in code (C-2 on #419): the Worker trusts that set, whatever EMBER_AUTH_JWKS holds. */
const IN_CODE = "the Worker trusts the JWKS set in the app's code (emberAuth's `jwks` option), not EMBER_AUTH_JWKS: change that set (or drop the option, so EMBER_AUTH_JWKS is what it trusts) and redeploy";

/**
 * Whether the Worker serves `fp` (B-1 on #419): `auth/status`'s `staticJwks` (the serving isolate's static set) equal to
 * it on `SETTLE_RUN` reads in a row, within `SETTLE_READS` reads 1.5 s apart. An isolate of the version before the write
 * still answers with the old set, which a later emergency's static lines would be built from. `settings`: the set the
 * Worker serves is the app's own `jwks`, which no write of the secret changes (C-2), on `SETTLE_RUN` reads in a row too
 * (D-1 on #419: one such read may come from an isolate of a version that set it); any other mix keeps waiting.
 */
async function servedAt(o: RotateOptions, f: typeof fetch, sleep: (ms: number) => Promise<void>, fp: string): Promise<"served" | "timeout" | "settings"> {
  let run = 0;
  let inCode = 0;
  for (let i = 0; i < SETTLE_READS; i++) {
    if (i > 0) await sleep(1500);
    const st = await readAuthStatus(f, o.url, o.adminToken);
    const settings = st.ok && st.staticSource === "settings";
    inCode = settings ? inCode + 1 : 0;
    if (inCode === SETTLE_RUN) return "settings";
    run = !settings && st.ok && st.staticJwks === fp ? run + 1 : 0;
    if (run === SETTLE_RUN) return "served";
  }
  return "timeout";
}

/**
 * Every write of `EMBER_AUTH_JWKS` (C-1 on #419): the secret, then, at N Auth shards (an answer with `shards`), the wait
 * for the Worker to serve it (`servedAt`), so the next emergency never builds on the set this one replaced. N = 1: the
 * write alone, as before. A failed write throws (the caller words it); the wait's outcome is the caller's to report,
 * never as success.
 */
async function writeJwks(o: RotateOptions, f: typeof fetch, sleep: (ms: number) => Promise<void>, text: string, sharded: boolean): Promise<"served" | "timeout" | "settings" | "unsharded"> {
  await putSecret(o.client, o.worker, "EMBER_AUTH_JWKS", text);
  return sharded ? servedAt(o, f, sleep, fingerprintOf(text)) : "unsharded";
}

/** The error of an emergency rotation some Auth shards did not confirm: what the others deleted, `EMBER_AUTH_JWKS`, and the re-run (§7.3). */
function shardsMissing(body: { shards?: unknown; missingShards?: unknown; error?: { message?: string } }, rewrite: string, o: RotateOptions): string {
  const missing = (Array.isArray(body.missingShards) ? body.missingShards : []) as Array<{ shard?: unknown; error?: unknown }>;
  const done = ((Array.isArray(body.shards) ? body.shards : []) as ShardLine[]).filter((s) => s.static !== true);
  const ran = done.map((s) => `shard ${String(s.shard)} (deleted ${Array.isArray(s.deletedKids) ? s.deletedKids.join(", ") || "none" : "?"})`).join(", ");
  return (
    `keys rotate --emergency: Auth shard ${missing.map((m) => `${String(m.shard)} (${String(m.error)})`).join(", ")} did not confirm the emergency rotation; ` +
    `it ran on ${ran || "no shard"}, and ${rewrite}. Run ${rotateCommand(o, ["jwt"])} again once every shard answers (${emberCommand(o.target, "auth shards status")}): ` +
    `the shards that rotated rotate again, an accepted cost in an incident (not --resume: it rotates nothing, so the keys of the shards that did not confirm would stay published)`
  );
}

/**
 * A partial emergency (M-1 on #419): `EMBER_AUTH_JWKS` rewritten from the 503's lines, every deleted kid dropped, so a
 * new isolate stops trusting the leaked keys while a shard is down. Each missing shard's keys come from its line marked
 * `static` (the Worker's own current `EMBER_AUTH_JWKS`, already published: a key of that shard, leaked or not, stays
 * trusted until it rotates); without such a line for every missing shard nothing is written (its keys would vanish
 * from the set, and each cold isolate would fetch them from a shard that is down). What was done, for the message.
 */
async function partialRewrite(o: RotateOptions, body: { shards?: unknown; missingShards?: unknown }, log: (l: string) => void, f: typeof fetch, sleep: (ms: number) => Promise<void>): Promise<string> {
  const lines = (Array.isArray(body.shards) ? body.shards : []) as ShardLine[];
  const missing = ((Array.isArray(body.missingShards) ? body.missingShards : []) as Array<{ shard?: unknown }>).map((m) => Number(m.shard));
  const notRewritten = "EMBER_AUTH_JWKS was not rewritten";
  const whole = lines.every((l) => Array.isArray(l.keys)) && missing.every((m) => lines.some((l) => Number(l.shard) === m && l.static === true));
  if (!whole || !lines.length) return `${notRewritten} (the answer does not carry every shard's keys: an older @freecorps/ember-auth?)`;
  let names: string[];
  try {
    names = await secretNames(o.client, o.worker);
  } catch (e) {
    return `${notRewritten} (the Worker's secrets could not be listed: ${(e as Error).message})`;
  }
  if (!names.includes("EMBER_AUTH_JWKS")) return "the Worker has no EMBER_AUTH_JWKS to rewrite";
  // B-1 on #419: the static lines come from the answering isolate's set. One still on the version before an earlier
  // rewrite would bring back the keys that rewrite dropped (and lose a shard's newer key), so its lines are used only
  // when they name one set and the Worker serves that set on fresh reads; otherwise nothing is written.
  const fps = new Set(lines.filter((l) => l.static === true).map((l) => l.staticJwks));
  const fp = [...fps][0];
  if (fps.size !== 1 || typeof fp !== "string") return `${notRewritten} (the static lines do not name the one set they came from: an older @freecorps/ember-auth, or no EMBER_AUTH_JWKS where it ran)`;
  for (let i = 0; i < SETTLE_RUN; i++) {
    if (i > 0) await sleep(1500);
    const st = await readAuthStatus(f, o.url, o.adminToken);
    if (st.ok && st.staticSource === "settings") return `${notRewritten}: ${IN_CODE}; until then every isolate keeps trusting the deleted keys`;
    if (!st.ok || st.staticJwks !== fp) {
      return `${notRewritten}: the answer's static set is not the one the Worker serves (${st.ok ? `a fresh read shows ${String(st.staticJwks).slice(0, 12)}, the answer ${fp.slice(0, 12)}` : st.message}: a deploy still settling, or another rotation), so it may hold keys an earlier rotation deleted; wait for the deploy to settle`;
    }
  }
  const deleted = new Set(lines.flatMap((l) => (Array.isArray(l.deletedKids) ? l.deletedKids.map(String) : [])));
  const kept = (l: ShardLine) => (l.keys as Array<Record<string, unknown>>).filter((k) => !deleted.has(String(k.kid))).map(publicJwk);
  const fit = embeddedJwksOf({ keys: lines.flatMap(kept), shards: lines.map((l) => ({ shard: l.shard, kids: kept(l).map((k) => String(k.kid)), order: l.order, static: l.static })) });
  if (!fit.text) return `${notRewritten} (no key fits)`;
  let seen: Awaited<ReturnType<typeof writeJwks>>;
  try {
    seen = await writeJwks(o, f, sleep, fit.text, true);
  } catch (e) {
    return `${notRewritten} (${(e as Error).message})`;
  }
  log(`  jwt: EMBER_AUTH_JWKS rewritten without the ${deleted.size} deleted key(s) (${fit.kept} key${fit.kept === 1 ? "" : "s"})`);
  const held = lines.filter((l) => l.static === true).map((l) => String(l.shard));
  const served = seen === "served";
  return (
    `EMBER_AUTH_JWKS was rewritten without the ${deleted.size} deleted key(s)` +
    (held.length ? `; shard ${held.join(", ")}'s keys were kept from the EMBER_AUTH_JWKS the Worker served, not confirmed live (a key of ${held.length === 1 ? "that shard" : "those shards"} stays trusted until it rotates)` : "") +
    (served ? "" : `; the Worker was not seen serving the rewritten set ${settle(o)}, then run it`)
  );
}

/**
 * `ember keys rotate --jwt --emergency --resume`: finishes an emergency rotation that committed but could not rewrite
 * `EMBER_AUTH_JWKS` (a failed secret write or listing, a lost answer). It rotates nothing: no call to the rotation
 * endpoints. Refused, nothing changed, against a runtime without `keys/rotate-emergency`. The Auth DO is the source of
 * truth after the commit, so the keys come from it, through the authenticated, `no-store` admin read
 * `GET /api/_ember/keys/rotate-emergency` (`EmberAuthHook.jwks`), never from the public `/api/auth/jwks` (an isolate's
 * copy, and `Cache-Control: public, max-age=300`: a cache in between could hand back the leaked keys). After the write,
 * a second read must still hold every key written, or the secret is written again from it (a rotation meanwhile), at
 * most 3 times.
 */
async function resumeEmergency(o: RotateOptions, log: (l: string) => void, sleep: (ms: number) => Promise<void>, f: typeof fetch): Promise<NonNullable<RotateResult["jwt"]>> {
  checkCredentialUrl(o.url);
  await checkEmergencyFeature(o, f, "--emergency --resume");
  // `written`: the read that checks a write already made (#323). Its failure changes nothing more, but the secret was
  // written: from an authoritative read, so it is right unless another emergency rotation committed between that read
  // and the write, which a failed check cannot rule out.
  const read = async (when: string, written = false) => {
    const fail = (why: string) =>
      new Error(
        written
          ? `keys rotate --emergency --resume: EMBER_AUTH_JWKS was written but not verified: the Auth DO's keys could not be read ${when} (${why}); ` +
              `run ${resumeCommand(o)} again once no other rotation is running`
          : `keys rotate --emergency --resume: the Auth DO's keys could not be read ${when} (${why}); nothing was changed`,
      );
    let r: Response;
    let body: { ok?: unknown; keys?: unknown; order?: unknown; shards?: unknown; error?: { code?: string; message?: string } } | null;
    try {
      r = await f(apiUrl(o.url, "/api/_ember/keys/rotate-emergency"), { headers: { authorization: `Bearer ${o.adminToken}`, "cache-control": "no-cache" } });
      body = (await r.json().catch(() => null)) as typeof body;
    } catch (e) {
      throw fail((e as Error).message);
    }
    if (!r.ok || body?.ok !== true || !Array.isArray(body.keys)) {
      throw fail(`${body?.error?.code ?? `HTTP ${r.status}`}${body?.error?.message ? `: ${body.error.message}` : ""}`);
    }
    const keys = body.keys as Array<Record<string, unknown>>;
    if (!keys.length) {
      throw new Error(
        written
          ? `keys rotate --emergency --resume: EMBER_AUTH_JWKS was written but not verified: the Auth DO lists no key ${when}; run ${resumeCommand(o)} again once no other rotation is running`
          : `keys rotate --emergency --resume: the Auth DO lists no key ${when}; nothing was changed`,
      );
    }
    return { keys, ...(body.order !== undefined ? { order: body.order } : {}), ...(body.shards !== undefined ? { shards: body.shards } : {}) };
  };
  let names: string[];
  try {
    names = await secretNames(o.client, o.worker);
  } catch (e) {
    throw new Error(`keys rotate --emergency --resume: the Worker's secrets could not be listed (${(e as Error).message}); nothing was changed`);
  }
  const set = await read("now");
  const kids = set.keys.map((k) => String(k.kid));
  log(`  jwt: the Auth DO's current keys: ${kids.join(", ")}`);
  if (!names.includes("EMBER_AUTH_JWKS")) {
    log(`  jwt: the Worker has no EMBER_AUTH_JWKS: nothing to rewrite (new isolates verify through the Auth DO)`);
    return { kids, jwksSecret: false };
  }
  // N Auth shards (C-2 on #419): a `jwks` set in code is what the Worker trusts, which no rewrite of the secret changes.
  const sharded = Array.isArray(set.shards);
  if (sharded) {
    const st = await readAuthStatus(f, o.url, o.adminToken);
    // A failed read is no evidence of the source (D-2 on #419): nothing is written.
    if (!st.ok) throw new Error(`keys rotate --emergency --resume: auth/status could not be read (${st.message}), so what the Worker trusts is unknown; nothing was changed: run it again once ${emberCommand(o.target, "auth shards status")} answers`);
    if (st.staticSource === "settings") throw new Error(`keys rotate --emergency --resume: ${IN_CODE}; nothing was changed`);
  }
  // The last write's wait (C-1 on #419): at N Auth shards the run is done only once the Worker serves what it wrote.
  let seen = "unsharded" as Awaited<ReturnType<typeof writeJwks>>;
  const write = async (from: { keys: Array<Record<string, unknown>>; order?: unknown; shards?: unknown }) => {
    const fit = embeddedJwksOf(from);
    if (!fit.text) throw new Error(`keys rotate --emergency --resume: no key of the Auth DO's set fits in EMBER_AUTH_JWKS; nothing was written`);
    const held = ((JSON.parse(fit.text) as { keys: Array<{ kid?: unknown }> }).keys ?? []).map((k) => String(k.kid));
    try {
      seen = await writeJwks(o, f, sleep, fit.text, sharded);
    } catch (e) {
      throw new Error(`keys rotate --emergency --resume: EMBER_AUTH_JWKS could not be rewritten (${(e as Error).message}): run ${resumeCommand(o)} again (it rotates nothing)`);
    }
    log(`  jwt: EMBER_AUTH_JWKS rewritten from the Auth DO (${fit.kept} key${fit.kept === 1 ? "" : "s"}: ${held.join(", ")})`);
    return held;
  };
  let written = await write(set);
  // The secret never holds a key the Auth DO no longer has: a later read that drops one (a rotation meanwhile) is
  // written instead, up to 3 times.
  for (let i = 0; ; i++) {
    const last = await read("after the rewrite", true);
    const gone = written.filter((k) => !last.keys.some((x) => String(x.kid) === k));
    if (!gone.length) break;
    if (i === 3) {
      throw new Error(
        `keys rotate --emergency --resume: EMBER_AUTH_JWKS was written, but the Auth DO keeps dropping keys it holds (${gone.join(", ")}; rotations meanwhile?): ` +
          `run ${resumeCommand(o)} again once they stop`,
      );
    }
    log(`  jwt: the Auth DO no longer has ${gone.join(", ")}: rewriting EMBER_AUTH_JWKS`);
    written = await write(last);
  }
  if (seen === "timeout") throw new Error(`keys rotate --emergency --resume: EMBER_AUTH_JWKS was rewritten, but the Worker was not seen serving it ${settle(o)}`);
  if (seen === "settings") throw new Error(`keys rotate --emergency --resume: EMBER_AUTH_JWKS was rewritten, but ${IN_CODE}`);
  log(`  jwt: a token a deleted key signed stops verifying in an isolate once it refreshes its key set (up to jwks.ttlMs, 15 min by default); Satellites that embed this JWKS (SSO) need a redeploy`);
  return { kids, jwksSecret: true };
}

/**
 * `GET /api/_ember/auth/status`, or why it cannot be used: `permanent` for what another read would answer the same (an older runtime or auth package, a
 * refused token, an answer it cannot read), `network` when no answer came at all.
 */
async function readAuthStatus(
  f: typeof fetch,
  url: string,
  adminToken: string,
): Promise<
  | { ok: true; status: AuthKeyStatus; sharded: boolean; missing: number[]; gens: Array<{ shard: number; wrappedUnder: number | null }>; staticJwks?: string | null; staticSource?: "settings" | "env" | null }
  | { ok: false; message: string; permanent: boolean; network?: true; unauthorized?: true }
> {
  let r: Response;
  try {
    r = await f(apiUrl(url, "/api/_ember/auth/status"), { headers: { authorization: `Bearer ${adminToken}` } });
  } catch (e) {
    return { ok: false, message: `GET /api/_ember/auth/status failed: ${(e as Error).message}`, permanent: false, network: true };
  }
  const body = (await r.json().catch(() => ({}))) as { ok?: boolean; grantKey?: unknown; wrappedUnder?: unknown; shards?: unknown; missingShards?: unknown; staticJwks?: unknown; staticSource?: unknown; savedHalfway?: unknown; encrypted?: unknown; error?: { code: string; message: string } };
  if (!r.ok || !body.ok) {
    if (r.status === 404 && body.error?.code === "not_found") return { ok: false, message: "this runtime has no auth/status endpoint (an older @freecorps/ember-runtime): update it and redeploy", permanent: true };
    if (r.status === 501) return { ok: false, message: "this @freecorps/ember-auth does not report its key status: update it and redeploy", permanent: true };
    // A 4xx other than a timeout or a rate limit answers the same next time (a refused token, no local Auth DO).
    const permanent = r.status >= 400 && r.status < 500 && r.status !== 408 && r.status !== 429;
    return { ok: false, message: `${body.error?.code ?? `HTTP ${r.status}`}: ${body.error?.message ?? ""}`, permanent, ...(r.status === 401 || r.status === 403 ? { unauthorized: true as const } : {}) };
  }
  const grantKey = body.grantKey === "ok" || body.grantKey === "unreadable" || body.grantKey === "absent" ? body.grantKey : null;
  const wrappedUnder = typeof body.wrappedUnder === "number" ? body.wrappedUnder : body.wrappedUnder === null ? null : undefined;
  if (!grantKey || wrappedUnder === undefined) return { ok: false, message: "unexpected answer from GET /api/_ember/auth/status", permanent: true };
  const missing = Array.isArray(body.missingShards) ? body.missingShards.map((m: { shard?: unknown }) => Number(m.shard)) : [];
  // Each shard's generation (N Auth shards), to name the ones behind.
  const gens = Array.isArray(body.shards) ? (body.shards as Array<{ shard?: unknown; wrappedUnder?: unknown }>).map((s) => ({ shard: Number(s.shard), wrappedUnder: typeof s.wrappedUnder === "number" ? s.wrappedUnder : null })) : [];
  const staticJwks = typeof body.staticJwks === "string" || body.staticJwks === null ? { staticJwks: body.staticJwks } : {};
  const staticSource = body.staticSource === "settings" || body.staticSource === "env" || body.staticSource === null ? { staticSource: body.staticSource as "settings" | "env" | null } : {};
  const encrypted = encryptedOf(body.encrypted);
  return { ok: true, status: { grantKey, wrappedUnder, ...(encrypted ? { encrypted } : {}), ...(isSavedHalfway(body.savedHalfway) ? { savedHalfway: body.savedHalfway } : {}) }, sharded: Array.isArray(body.shards), missing, gens, ...staticJwks, ...staticSource };
}

/** The Auth DO's key material (`AuthKeyStatus` of `@freecorps/ember-auth`). */
type AuthKeyStatus = { grantKey: "ok" | "unreadable" | "absent"; wrappedUnder: number | null; encrypted?: EncryptedStatus; savedHalfway?: SavedHalfway };

export interface KeysStatusOptions {
  /** To compare with the generations bound to the Worker (optional: without a Cloudflare account, not compared). */
  client?: CfClient;
  worker?: string;
  url: string;
  adminToken: string;
  /** What the commands in the messages must name (`emberCommand`). */
  target?: CommandTarget;
  fetch?: typeof fetch;
  log?: (line: string) => void;
}

export interface KeysStatus {
  grantKey: "ok" | "unreadable" | "absent";
  wrappedUnder: number | null;
  /** The newest `EMBER_AUTH_SECRET` generation bound to the Worker, when the Cloudflare client was given. */
  newestGeneration?: number;
  /** Every `EMBER_AUTH_SECRET` generation bound to the Worker, oldest first (same condition). */
  boundGenerations?: number[];
  /** What else Better Auth encrypted (2FA secrets, OAuth tokens, …), by generation (#299). Absent with one generation bound, or an older auth package. */
  encrypted?: EncryptedStatus;
  /** N Auth shards: the ones that did not answer (`grantKey` is then the answering shards' worst, not the tier's). */
  missingShards?: number[];
  /** One Auth DO: transactions of it found saved halfway (#493). N Auth shards: `ember auth shards status`. */
  savedHalfway?: SavedHalfway;
}

/** What `ember keys status` says of 2FA secrets, OAuth tokens and what else Better Auth encrypted (#299). */
function encryptedLines(e: EncryptedStatus): string[] {
  const under = Object.entries(e.under).filter(([, n]) => n > 0);
  const what = "2FA secrets, OAuth tokens and other encrypted values";
  const left = under.map(([g, n]) => `${n} under generation ${g}`).join(", ");
  const lines = [`  ${what}: ${e.state === "counting" ? `still being counted${left ? ` (so far ${left})` : ""}` : left || `none under another generation than ${e.newest}`}${e.countedAt ? ` (counted ${ago(Math.max(0, Date.now() - e.countedAt))})` : ""}`];
  if (e.inCookies) lines.push("    the browsers have encrypted OAuth tokens too (`account.storeAccountCookie`), which nobody can count: no older generation can be pruned while that is on");
  if (e.state === "counting" || !left) return lines;
  if (e.state === "waiting") lines.push(`    moving to generation ${e.newest} from ${e.movesAt ? day(e.movesAt) : "a week after it was bound"} on: do not delete older generations before`);
  else if (e.state === "moving") lines.push(`    moving to generation ${e.newest} now: do not delete older generations yet`);
  if (e.unreadable?.length) lines.push(`    no bound secret decrypts those under generation ${e.unreadable.join(", ")} (it was deleted or overwritten): they are left as they are`);
  return lines;
}

/**
 * `ember keys status`: the grant key's state and the generation the Auth DO's readable key material is wrapped under.
 * The caller exits non-zero when `grantKey` is `"unreadable"`.
 */
/** `ember keys status`'s exit status: 1 for an unreadable grant key, or a partial answer at N Auth shards (as `ember auth shards status`). */
export const keysStatusExitCode = (s: KeysStatus): number => (s.grantKey === "unreadable" || s.missingShards?.length ? 1 : 0);

export async function keysStatus(o: KeysStatusOptions): Promise<KeysStatus> {
  const log = o.log ?? ((l: string) => console.log(l));
  checkCredentialUrl(o.url);
  const st = await readAuthStatus(o.fetch ?? fetch, o.url, o.adminToken);
  if (!st.ok) throw new Error(`keys status: ${st.message}`);
  const { grantKey, wrappedUnder, savedHalfway, encrypted } = st.status;
  const out: KeysStatus = { grantKey, wrappedUnder, ...(encrypted ? { encrypted } : {}), ...(savedHalfway ? { savedHalfway } : {}), ...(st.missing.length ? { missingShards: st.missing } : {}) };
  if (o.client && o.worker) {
    try {
      const gens = generations(await secretNames(o.client, o.worker), "EMBER_AUTH_SECRET");
      if (gens.length) {
        out.newestGeneration = gens[gens.length - 1]!.gen;
        out.boundGenerations = gens.map((g) => g.gen);
      }
    } catch (e) {
      log(`  (the bound generations could not be listed: ${(e as Error).message})`);
    }
  }
  const partial = st.missing.length ? ` on the Auth shards that answered; unknown on shard ${st.missing.join(", ")} (no answer)` : "";
  if (savedHalfway) log(`  ${halfwayLine("the Auth object", savedHalfway)}`);
  log(`  grant key: ${grantKey === "absent" ? "none yet (Worker-side refresh not used)" : grantKey}${partial}`);
  log(`  key material wrapped under: ${wrappedUnder === null ? "-" : `auth secret generation ${wrappedUnder}`}${out.newestGeneration !== undefined ? ` (newest bound: ${out.newestGeneration})` : ""}`);
  if (out.boundGenerations) {
    log(`  auth secret generations bound: ${out.boundGenerations.join(", ")} (the newest signs; every older one decrypts what was encrypted under it)`);
  }
  if (encrypted) for (const line of encryptedLines(encrypted)) log(line);
  else if (out.newestGeneration) log("  2FA secrets and OAuth tokens: not known under which generation (an older @freecorps/ember-auth or @freecorps/ember-runtime, or an Auth shard that did not say)");
  if (wrappedUnder !== null && out.newestGeneration !== undefined && wrappedUnder < out.newestGeneration) {
    log("  note: older than the newest bound generation; the Auth DO re-wraps it at its next boot or key rotation. Do not delete older generations by hand");
  }
  if (st.missing.length) log(`  warning: Auth shard ${st.missing.join(", ")} did not answer: this status is partial (${emberCommand(o.target, "auth shards status")} lists each shard)`);
  if (grantKey === "unreadable") {
    log("  warning: the grant key cannot be unwrapped (a secret generation was deleted or overwritten by hand): no grant is issued, every JWT refresh takes the Auth DO path, and `keys rotate --auth-secret` refuses to run; it reads again only once the generation it is wrapped under is bound again with its old value");
  }
  return out;
}
