// `ember keys rotate` (PLAN §9, §7): rotate the JWT signing key, the files URL signing secret and the auth secret
// of a deployed environment.
//
// Worker secrets are write-only, so a rotation never reads a value back: secrets rotate by *generation*. `<NAME>` is
// generation 0 and `<NAME>_R<n>` generation n; the runtime signs with the highest generation and verifies with every
// one still bound. A rotation uploads generation n+1 and deletes the generations older than n (the previous one keeps
// verifying what was signed before — download URLs live ≤ TTL + 5 min, cookies until the next rotation).
//
//   --jwt          new JWT signing key (Auth DO); old keys stay in /api/auth/jwks for Better Auth's grace period (30 d),
//                  so tokens already issued (5 min TTL) keep verifying; EMBER_AUTH_JWKS is refreshed from the Auth
//                  DO's answer. No sign-out. Every call of a run carries one rotation id, which the Auth DO applies
//                  once, so a retry mints nothing; a failed call is retried only while the Cloudflare API shows one
//                  version at 100% that answers auth/status (which ships with ids). A run mints at most one key.
//   --files        new EMBER_STORAGE_SECRET generation (proxy-mode download URLs). No downtime.
//   --auth-secret  new EMBER_AUTH_SECRET generation + a JWT key minted under it. Signs everybody out of cookie
//                  sessions (they are signed with the old secret); generation 0 stays bound as Better Auth's legacy
//                  key, used only to decrypt key material encrypted before the first rotation. Needs --yes.
//                  A preflight (`GET /api/_ember/auth/status`) refuses before any change against a runtime or auth
//                  package that cannot report its key material. Older generations are deleted last, once the Auth DO
//                  confirms (`wrappedUnder`, polled read-only after one rotation) that its readable key material is
//                  wrapped under the new one (docs/design/auth-refresh.md §4.3, D-b12). That covers the JWT and grant
//                  keys only: other data Better Auth encrypts under an older generation is not re-wrapped (#299).
//                  Rotations must not run concurrently (a generation is re-listed right before it is written).
//
// `ember keys status`: the Auth DO's key material (`GET /api/_ember/auth/status`); non-zero exit when the grant key is
// unreadable.

import { randomBytes } from "node:crypto";
import type { CfClient } from "./deploy/cf.ts";
import { apiUrl, checkCredentialUrl } from "./secure-url.ts";

export type RotateKind = "jwt" | "files" | "auth-secret";

export interface RotateOptions {
  client: CfClient;
  worker: string;
  /** Deployment base URL. */
  url: string;
  adminToken: string;
  kinds: RotateKind[];
  yes?: boolean;
  fetch?: typeof fetch;
  log?: (line: string) => void;
  sleep?: (ms: number) => Promise<void>;
  /** The clock compared with a deployment's `created_on` (tests). */
  now?: () => number;
}

/**
 * How long a deployment serves before a rotation call is retried: by then no isolate of the version it replaced still
 * answers (Cloudflare propagates a deployment within seconds). Measured with the local clock against `created_on`.
 */
const PROPAGATION_MS = 30_000;
/** How long the run waits for the live deployment to settle on one version that applies rotation ids. */
const SETTLE_MS = 90_000;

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

async function secretNames(client: CfClient, worker: string): Promise<string[]> {
  return ((await client.call<Array<{ name: string }>>("GET", `/workers/scripts/${worker}/secrets`)) ?? []).map((s) => s.name);
}

async function putSecret(client: CfClient, worker: string, name: string, text: string) {
  await client.call("PUT", `/workers/scripts/${worker}/secrets`, { name, text, type: "secret_text" });
}

export interface RotateResult {
  jwt?: { kids: string[]; jwksSecret: boolean; wrappedUnder?: number };
  files?: { added: string; removed: string[] };
  authSecret?: { added: string; removed: string[] };
}

export async function rotateKeys(o: RotateOptions): Promise<RotateResult> {
  const log = o.log ?? ((l: string) => console.log(l));
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = o.now ?? Date.now;
  const f = o.fetch ?? fetch;
  const out: RotateResult = {};
  const kinds = new Set(o.kinds.length ? o.kinds : (["jwt"] as RotateKind[]));
  if (kinds.has("auth-secret") && !o.yes) {
    throw new Error("--auth-secret signs every user out of cookie sessions (they are signed with the old secret); pass --yes to proceed");
  }
  // Before any Cloudflare call: a refused URL must not leave a half-done rotation behind.
  // `--auth-secret` mints a JWT key through the admin endpoint too (it adds "jwt" below).
  if (kinds.has("jwt") || kinds.has("auth-secret")) checkCredentialUrl(o.url);
  // `--auth-secret` preflight (#217), before any change (no secret written, nobody signed out): the runtime and the
  // auth package must report the Auth DO's key material, which is how the rotation is confirmed before any deletion.
  if (kinds.has("auth-secret")) {
    const st = await readAuthStatus(f, o.url, o.adminToken);
    if (!st.ok) throw new Error(`keys rotate --auth-secret: ${st.message}; nothing was changed`);
    if (st.status.grantKey === "unreadable") {
      throw new Error(
        "keys rotate --auth-secret: the Auth DO's grant key is unreadable (a secret generation was deleted or overwritten by hand), so no rotation can be confirmed; " +
          "nothing was changed. No grant is issued and every JWT refresh takes the Auth DO path; it reads again only once the generation it is wrapped under is bound again with its old value",
      );
    }
  }
  let names = await secretNames(o.client, o.worker);

  // One id for every rotation call of this run: the Auth DO applies an id once and answers its recorded answer to a
  // retry (docs/design/auth-refresh.md §4.3), so a call that committed without answering is never minted twice.
  const rotationId = randomBytes(16).toString("base64url");

  /**
   * Whether a rotation call can only reach a handler that applies rotation ids, the condition for retrying one: the live
   * deployment (Cloudflare API) serves exactly one version at 100%, that version answers `auth/status` (which ships with
   * rotation ids; its answer names the version), and it has served for `PROPAGATION_MS`, so no isolate of an older
   * version is left. A preflight answered by a new version proves nothing about the POST while an older one still
   * serves part of the traffic (a gradual rollout, a deployment still propagating). `transient`: worth waiting for.
   */
  const idempotentRoute = async (): Promise<{ ok: true } | { ok: false; reason: string; transient: boolean; waitMs?: number }> => {
    let head: { created_on?: string; versions?: Array<{ version_id: string; percentage: number }> } | undefined;
    try {
      head = (await o.client.call<{ deployments?: Array<typeof head> }>("GET", `/workers/scripts/${o.worker}/deployments`))?.deployments?.[0];
    } catch (e) {
      return { ok: false, reason: `the live deployment could not be read (${(e as Error).message})`, transient: false };
    }
    const only = head?.versions?.length === 1 && head.versions[0]!.percentage === 100 ? head.versions[0]! : null;
    if (!only) return { ok: false, reason: "the live deployment is not one version at 100% (a gradual rollout)", transient: true };
    const created = Date.parse(head?.created_on ?? "");
    if (!Number.isFinite(created)) return { ok: false, reason: "the live deployment has no creation time", transient: false };
    const age = now() - created;
    if (age < PROPAGATION_MS) {
      return { ok: false, reason: `the live deployment is ${Math.max(0, Math.round(age / 1000))} s old (under ${PROPAGATION_MS / 1000} s)`, transient: true, waitMs: PROPAGATION_MS - age };
    }
    const st = await readAuthStatus(f, o.url, o.adminToken);
    if (!st.ok) return { ok: false, reason: `auth/status: ${st.message}`, transient: !st.permanent };
    if (!st.version) return { ok: false, reason: "the runtime does not name its version (no EMBER_VERSION binding)", transient: false };
    if (st.version !== only.version_id) return { ok: false, reason: `auth/status was answered by version ${st.version}, not the live ${only.version_id}`, transient: true };
    return { ok: true };
  };

  /**
   * One JWT key rotation, then `EMBER_AUTH_JWKS` refreshed from its answer (the Auth DO's own JWKS; the public
   * `/api/auth/jwks` is the serving isolate's cached copy, possibly the one embedded at deploy). A failed call is
   * retried with the same id (up to 20 times) only while `idempotentRoute()` holds, checked before the first call
   * (waiting up to `SETTLE_MS` for it) and again before every retry; otherwise the call is sent once and a failure stops
   * the run: a retry could reach a handler that ignores the id and mint a second key.
   */
  const rotateJwt = async (): Promise<{ wrappedUnder?: unknown }> => {
    type Answer = { ok?: boolean; kids?: string[]; keys?: unknown[]; wrappedUnder?: unknown; replayed?: unknown; rotationId?: unknown; error?: { code: string; message: string } };
    let route = await idempotentRoute();
    for (let w = 0, start = now(); !route.ok && route.transient && w < 60 && now() - start < SETTLE_MS; w++, route = await idempotentRoute()) await sleep(Math.min(route.waitMs ?? 1500, SETTLE_MS));
    let idempotent = route.ok;
    if (!route.ok) log(`  jwt: ${route.reason}: the rotation is sent once and not retried`);
    let body: Answer = {};
    let failure = "";
    let answered = false;
    let stopped = "";
    for (let i = 0; i < 20; i++) {
      if (i > 0) {
        if (!idempotent) break;
        // The Worker may still be rolling out a secret change, or the Auth DO restarting under it.
        await sleep(1500);
        const again = await idempotentRoute();
        if (!again.ok) {
          stopped = again.reason;
          break;
        }
      }
      try {
        const r = await f(apiUrl(o.url, "/api/_ember/keys/rotate"), {
          method: "POST",
          headers: { authorization: `Bearer ${o.adminToken}`, "content-type": "application/json" },
          body: JSON.stringify({ rotationId }),
        });
        body = (await r.json().catch(() => ({}))) as Answer;
        if (r.ok && body.ok) {
          answered = true;
          break;
        }
        if (r.status === 400 || r.status === 401 || r.status === 403 || r.status === 404) throw new Error(`keys rotate: ${body.error?.code ?? r.status}: ${body.error?.message ?? ""}`);
        failure = `${body.error?.code ?? `HTTP ${r.status}`}: ${body.error?.message ?? ""}`;
      } catch (e) {
        if ((e as Error).message.startsWith("keys rotate: ")) throw e;
        failure = `no answer (${(e as Error).message})`;
      }
    }
    if (!answered) {
      const jwks = names.includes("EMBER_AUTH_JWKS") ? "; EMBER_AUTH_JWKS was not refreshed (the Worker verifies a key it lacks through the Auth DO)" : "";
      const why = stopped
        ? ` and was not retried (${stopped}: a retry could reach a handler that ignores the rotation id)`
        : idempotent
          ? " after 20 attempts with one rotation id"
          : ` and was not retried (${route.ok ? "" : route.reason}: a retry could reach a handler that ignores the rotation id)`;
      throw new Error(`keys rotate: the rotation did not answer (${failure})${why}; it may have committed${jwks}`);
    }
    if (idempotent && body.rotationId !== rotationId) {
      idempotent = false;
      log("  warning: the rotation's answer does not echo its rotation id: the handler that answered did not apply it");
    }
    const kids = body.kids ?? [];
    log(`  jwt: new signing key${body.replayed === true ? " (an earlier attempt of this run minted it)" : ""}; published kids: ${kids.join(", ")}`);
    let jwksSecret = false;
    if (names.includes("EMBER_AUTH_JWKS")) {
      // The Worker verifies first with the JWKS embedded at deploy: the Auth DO's set, so the new kid needs no DO round trip.
      if (Array.isArray(body.keys) && body.keys.length) {
        await putSecret(o.client, o.worker, "EMBER_AUTH_JWKS", JSON.stringify({ keys: body.keys }));
        jwksSecret = true;
        log(`  jwt: EMBER_AUTH_JWKS refreshed from the Auth DO (${body.keys.length} keys)`);
      } else {
        log("  warning: this runtime's rotation answer carries no keys (an older @freecorps/ember-runtime): EMBER_AUTH_JWKS not refreshed; the Worker verifies the new key through the Auth DO");
      }
    }
    out.jwt = { kids, jwksSecret, ...(typeof body.wrappedUnder === "number" ? { wrappedUnder: body.wrappedUnder } : {}) };
    return { wrappedUnder: body.wrappedUnder };
  };

  if (kinds.has("files")) {
    const plan = planRotation(names, "EMBER_STORAGE_SECRET");
    await putSecret(o.client, o.worker, plan.next, randomBytes(32).toString("base64url"));
    for (const n of plan.remove) await o.client.call("DELETE", `/workers/scripts/${o.worker}/secrets/${n}`);
    out.files = { added: plan.next, removed: plan.remove };
    log(`  files: ${plan.next} signs from now on${plan.remove.length ? `; removed ${plan.remove.join(", ")}` : ""} (the previous generation keeps verifying until the next rotation)`);
    names = await secretNames(o.client, o.worker);
  }
  if (kinds.has("auth-secret")) {
    if (!names.includes("EMBER_AUTH_SECRET")) throw new Error("--auth-secret: this Worker has no EMBER_AUTH_SECRET (no local Auth DO)");
    const plan = planRotation(names, "EMBER_AUTH_SECRET", true);
    // Right before the write: a generation another run added meanwhile would be overwritten (rotations must not run
    // concurrently; D-b12 keeps the grant key through it, but the newest JWT key would be lost).
    const fresh = await secretNames(o.client, o.worker);
    if (fresh.includes(plan.next) || planRotation(fresh, "EMBER_AUTH_SECRET", true).next !== plan.next) {
      throw new Error(`keys rotate --auth-secret: ${plan.next} appeared meanwhile: another rotation is running or just ran (rotations must not run concurrently); the auth secret was not changed`);
    }
    await putSecret(o.client, o.worker, plan.next, randomBytes(32).toString("base64url"));
    log(`  auth-secret: ${plan.next} signs from now on; cookie sessions signed before are invalid`);
    const gen = Number(plan.next.slice("EMBER_AUTH_SECRET_R".length));
    const kept = plan.remove.length ? `kept ${plan.remove.join(", ")}` : "no older generation was due for deletion";
    // No command deletes an EMBER_* secret by hand (`ember env rm` refuses managed names): the older generations stay
    // bound, which is safe (they only decrypt; the new one signs), until the next confirmed rotation deletes them.
    const leftBound = plan.remove.length
      ? ` ${plan.remove.join(", ")} stay${plan.remove.length === 1 ? "s" : ""} bound: that is safe (older generations only decrypt; ${plan.next} signs), and the next --auth-secret rotation that is confirmed deletes ${plan.remove.length === 1 ? "it" : "them"} (read #299 first: other encrypted data may still need them).`
      : "";
    // Do not repeat the rotation: a second --auth-secret adds another generation and signs everyone out again.
    const next = `Wait for the new version to serve and check \`ember keys status\`: it should name generation ${gen} with the grant key not unreadable.${leftBound} Do not run --auth-secret again to finish this one: it would sign everyone out again`;
    // Let the new version (with the new secret) take traffic before minting the key that must be encrypted with it.
    await sleep(8000);
    // A JWT key encrypted with the new secret (the old ones are retired, still published for verification).
    let rotated: { wrappedUnder?: unknown };
    try {
      rotated = await rotateJwt();
    } catch (e) {
      throw new Error(`${(e as Error).message}. ${plan.next} is bound and signs; ${kept}. ${next}`);
    }
    if (typeof rotated.wrappedUnder !== "number") {
      throw new Error(`keys rotate: the runtime did not confirm which secret generation the Auth DO's keys are wrapped under (an older runtime answered the rotation); ${plan.next} is bound and signs; ${kept}. Update @freecorps/ember-runtime and @freecorps/ember-auth and redeploy. ${next}`);
    }
    // The Auth DO's confirmation that its readable key material is wrapped under the new generation: only then are
    // older generations deleted (D-b12). Read-only (the boot that binds the new generation re-wraps): no new key.
    let last: AuthKeyStatus | null = null;
    // The last failed read, kept for the error; one that another read would answer the same (or three reads in a row
    // with no answer at all: the Worker or the network is down, not rolling out) ends the poll early.
    let failed: { message: string; permanent: boolean } | null = null;
    let unanswered = 0;
    for (let i = 0; i < 20; i++) {
      const st = await readAuthStatus(f, o.url, o.adminToken);
      if (st.ok) {
        last = st.status;
        failed = null;
        unanswered = 0;
        if (last.grantKey !== "unreadable" && last.wrappedUnder !== null && last.wrappedUnder >= gen) break;
        log(`  auth-secret: the Auth DO reports generation ${String(last.wrappedUnder)}${last.grantKey === "unreadable" ? " and an unreadable grant key" : ""}; waiting for ${gen}`);
      } else {
        failed = st;
        unanswered = st.network ? unanswered + 1 : 0;
        log(`  auth-secret: auth/status failed: ${st.message}`);
        if (st.permanent || unanswered >= 3) break;
      }
      if (i < 19) await sleep(1500);
    }
    if (failed || !last || last.grantKey === "unreadable" || last.wrappedUnder === null || last.wrappedUnder < gen) {
      const why = failed
        ? `auth/status failed${failed.permanent ? "" : " on the last read"}: ${failed.message}`
        : !last
          ? "auth/status did not answer"
          : last.grantKey === "unreadable"
            ? "the grant key is unreadable"
            : `its key material is wrapped under generation ${String(last.wrappedUnder)}`;
      throw new Error(`keys rotate: the Auth DO has not confirmed generation ${gen} (${why}); ${plan.next} is bound and signs; ${kept}. ${next}`);
    }
    out.jwt = { ...out.jwt!, wrappedUnder: last.wrappedUnder };
    // Deleting a generation is safe for the JWT and grant keys only: other data Better Auth encrypts under it (2FA
    // secrets, encrypted OAuth tokens) is not re-wrapped (#299).
    for (const n of plan.remove) await o.client.call("DELETE", `/workers/scripts/${o.worker}/secrets/${n}`);
    out.authSecret = { added: plan.next, removed: plan.remove };
    if (plan.remove.length) log(`  auth-secret: removed ${plan.remove.join(", ")} (see #299: data other than the JWT and grant keys may still need them)`);
    names = await secretNames(o.client, o.worker);
  }
  if (kinds.has("jwt") && !out.jwt) {
    try {
      await rotateJwt();
    } catch (e) {
      const m = (e as Error).message;
      throw new Error(m.includes("it may have committed") ? `${m}. Wait for the deployment to settle and check \`ember keys status\`; do not run the rotation again to finish this one (it would mint another key)` : m);
    }
  }
  return out;
}

/**
 * `GET /api/_ember/auth/status`, with the Worker version that answered (null without the EMBER_VERSION binding), or why
 * it cannot be used: `permanent` for what another read would answer the same (an older runtime or auth package, a
 * refused token, an answer it cannot read), `network` when no answer came at all.
 */
async function readAuthStatus(
  f: typeof fetch,
  url: string,
  adminToken: string,
): Promise<{ ok: true; status: AuthKeyStatus; version: string | null } | { ok: false; message: string; permanent: boolean; network?: true }> {
  let r: Response;
  try {
    r = await f(apiUrl(url, "/api/_ember/auth/status"), { headers: { authorization: `Bearer ${adminToken}` } });
  } catch (e) {
    return { ok: false, message: `GET /api/_ember/auth/status failed: ${(e as Error).message}`, permanent: false, network: true };
  }
  const body = (await r.json().catch(() => ({}))) as { ok?: boolean; grantKey?: unknown; wrappedUnder?: unknown; version?: unknown; error?: { code: string; message: string } };
  if (!r.ok || !body.ok) {
    if (r.status === 404 && body.error?.code === "not_found") return { ok: false, message: "this runtime has no auth/status endpoint (an older @freecorps/ember-runtime): update it and redeploy", permanent: true };
    if (r.status === 501) return { ok: false, message: "this @freecorps/ember-auth does not report its key status: update it and redeploy", permanent: true };
    // A 4xx other than a timeout or a rate limit answers the same next time (a refused token, no local Auth DO).
    const permanent = r.status >= 400 && r.status < 500 && r.status !== 408 && r.status !== 429;
    return { ok: false, message: `${body.error?.code ?? `HTTP ${r.status}`}: ${body.error?.message ?? ""}`, permanent };
  }
  const grantKey = body.grantKey === "ok" || body.grantKey === "unreadable" || body.grantKey === "absent" ? body.grantKey : null;
  const wrappedUnder = typeof body.wrappedUnder === "number" ? body.wrappedUnder : body.wrappedUnder === null ? null : undefined;
  if (!grantKey || wrappedUnder === undefined) return { ok: false, message: "unexpected answer from GET /api/_ember/auth/status", permanent: true };
  return { ok: true, status: { grantKey, wrappedUnder }, version: typeof body.version === "string" && body.version ? body.version : null };
}

/** The Auth DO's key material (`AuthKeyStatus` of `@freecorps/ember-auth`). */
type AuthKeyStatus = { grantKey: "ok" | "unreadable" | "absent"; wrappedUnder: number | null };

export interface KeysStatusOptions {
  /** To compare with the generations bound to the Worker (optional: without a Cloudflare account, not compared). */
  client?: CfClient;
  worker?: string;
  url: string;
  adminToken: string;
  fetch?: typeof fetch;
  log?: (line: string) => void;
}

export interface KeysStatus {
  grantKey: "ok" | "unreadable" | "absent";
  wrappedUnder: number | null;
  /** The newest `EMBER_AUTH_SECRET` generation bound to the Worker, when the Cloudflare client was given. */
  newestGeneration?: number;
}

/**
 * `ember keys status`: the grant key's state and the generation the Auth DO's readable key material is wrapped under.
 * The caller exits non-zero when `grantKey` is `"unreadable"`.
 */
export async function keysStatus(o: KeysStatusOptions): Promise<KeysStatus> {
  const log = o.log ?? ((l: string) => console.log(l));
  checkCredentialUrl(o.url);
  const st = await readAuthStatus(o.fetch ?? fetch, o.url, o.adminToken);
  if (!st.ok) throw new Error(`keys status: ${st.message}`);
  const { grantKey, wrappedUnder } = st.status;
  const out: KeysStatus = { grantKey, wrappedUnder };
  if (o.client && o.worker) {
    try {
      const gens = generations(await secretNames(o.client, o.worker), "EMBER_AUTH_SECRET");
      if (gens.length) out.newestGeneration = gens[gens.length - 1]!.gen;
    } catch (e) {
      log(`  (the bound generations could not be listed: ${(e as Error).message})`);
    }
  }
  log(`  grant key: ${grantKey === "absent" ? "none yet (Worker-side refresh not used)" : grantKey}`);
  log(`  key material wrapped under: ${wrappedUnder === null ? "-" : `auth secret generation ${wrappedUnder}`}${out.newestGeneration !== undefined ? ` (newest bound: ${out.newestGeneration})` : ""}`);
  if (wrappedUnder !== null && out.newestGeneration !== undefined && wrappedUnder < out.newestGeneration) {
    log("  note: older than the newest bound generation; the Auth DO re-wraps it at its next boot or key rotation. Do not delete older generations by hand");
  }
  if (grantKey === "unreadable") {
    log("  warning: the grant key cannot be unwrapped (a secret generation was deleted or overwritten by hand): no grant is issued, every JWT refresh takes the Auth DO path, and `keys rotate --auth-secret` refuses to run; it reads again only once the generation it is wrapped under is bound again with its old value");
  }
  return out;
}
