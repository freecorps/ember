// `ember keys rotate` (PLAN §9, §7): rotate the JWT signing key, the files URL signing secret and the auth secret
// of a deployed environment.
//
// Worker secrets are write-only, so a rotation never reads a value back: secrets rotate by *generation*. `<NAME>` is
// generation 0 and `<NAME>_R<n>` generation n; the runtime signs with the highest generation and verifies with every
// one still bound. A rotation uploads generation n+1 and deletes the generations older than n (the previous one keeps
// verifying what was signed before — download URLs live ≤ TTL + 5 min, cookies until the next rotation).
//
//   --jwt          new JWT signing key (Auth DO); old keys stay in /api/auth/jwks for Better Auth's grace period (30 d),
//                  so tokens already issued (5 min TTL) keep verifying; EMBER_AUTH_JWKS is refreshed. No sign-out.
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

  /** The kids `/api/auth/jwks` publishes, or null when it cannot be read. */
  const publishedKids = async (): Promise<Set<string> | null> => {
    try {
      const r = await f(apiUrl(o.url, "/api/auth/jwks"), { headers: { accept: "application/json" } });
      if (!r.ok) return null;
      const jwks = (await r.json()) as { keys?: Array<{ kid?: unknown }> };
      return Array.isArray(jwks.keys) ? new Set(jwks.keys.map((k) => String(k.kid))) : null;
    } catch {
      return null;
    }
  };

  /** Copies `/api/auth/jwks` into `EMBER_AUTH_JWKS` (when the Worker embeds it): the new kid needs no DO round trip. */
  const refreshJwks = async (): Promise<boolean> => {
    if (!names.includes("EMBER_AUTH_JWKS")) return false;
    const r = await f(apiUrl(o.url, "/api/auth/jwks"), { headers: { accept: "application/json" } });
    // The key is already rotated: say why the embedded JWKS could not be refreshed (re-run deploy to refresh it).
    if (!r.ok) throw new Error(`keys rotate: the new key is live but GET /api/auth/jwks failed (HTTP ${r.status}): EMBER_AUTH_JWKS not refreshed`);
    const jwks = (await r.json()) as { keys?: unknown[] };
    if (!Array.isArray(jwks.keys) || !jwks.keys.length) throw new Error("keys rotate: /api/auth/jwks returned no keys");
    await putSecret(o.client, o.worker, "EMBER_AUTH_JWKS", JSON.stringify(jwks));
    log(`  jwt: EMBER_AUTH_JWKS refreshed (${jwks.keys.length} keys)`);
    return true;
  };

  /**
   * One JWT key rotation, then `EMBER_AUTH_JWKS` refreshed whatever the caller does next. At most one key per run: a
   * rotation can commit and still fail to answer (the Auth DO reset by the deploy the new secret started, a lost
   * response), so before every retry the published kids are compared with `baseline` (read before the first POST) and
   * a new one means the rotation is done; without a baseline a failed call is not retried. `answered`: the rotation's
   * own answer came back (with `wrappedUnder` from a current runtime).
   */
  const rotateJwt = async (baseline: Set<string> | null): Promise<{ answered: boolean; wrappedUnder?: unknown }> => {
    let body: { ok?: boolean; kids?: string[]; wrappedUnder?: unknown; error?: { code: string; message: string } } = {};
    let failure = "";
    let answered = false;
    let committed: Set<string> | null = null;
    for (let i = 0; i < 20; i++) {
      if (i > 0) {
        if (!baseline) break;
        const now = await publishedKids();
        if (now && [...now].some((k) => !baseline.has(k))) {
          committed = now;
          break;
        }
        // Unknown whether it committed: never POST blind, look again.
        if (!now) {
          await sleep(1500);
          continue;
        }
      }
      // The Worker may still be rolling out a secret change: a failed call is retried (after the check above).
      try {
        const r = await f(apiUrl(o.url, "/api/_ember/keys/rotate"), { method: "POST", headers: { authorization: `Bearer ${o.adminToken}` } });
        body = (await r.json().catch(() => ({}))) as typeof body;
        if (r.ok && body.ok) {
          answered = true;
          break;
        }
        if (r.status === 404 || r.status === 401 || r.status === 403) throw new Error(`keys rotate: ${body.error?.code ?? r.status}: ${body.error?.message ?? ""}`);
        failure = `${body.error?.code ?? `HTTP ${r.status}`}: ${body.error?.message ?? ""}`;
      } catch (e) {
        if ((e as Error).message.startsWith("keys rotate: ")) throw e;
        failure = `no answer (${(e as Error).message})`;
      }
      await sleep(1500);
    }
    if (!answered && !committed) {
      // It may have committed anyway: refresh the embedded JWKS if it can, and say so.
      const jwks = await refreshJwks().then(
        (done) => (done ? "EMBER_AUTH_JWKS refreshed" : ""),
        () => "EMBER_AUTH_JWKS may lack the new key (`ember deploy` refreshes it)",
      );
      throw new Error(`keys rotate: the rotation did not answer (${failure})${baseline ? "" : " and was not retried (the published keys could not be read before it)"}; it may have committed${jwks ? `; ${jwks}` : ""}`);
    }
    const kids = answered ? body.kids! : [...committed!];
    log(`  jwt: new signing key${answered ? "" : " (the rotation committed without answering)"}; published kids: ${kids.join(", ")}`);
    const jwksSecret = await refreshJwks();
    out.jwt = { kids, jwksSecret, ...(answered && typeof body.wrappedUnder === "number" ? { wrappedUnder: body.wrappedUnder } : {}) };
    return answered ? { answered, wrappedUnder: body.wrappedUnder } : { answered };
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
    // The kids published before the rotation (read before any change: the old version answers): how a retry knows
    // whether a rotation that failed to answer committed anyway.
    const baseline = await publishedKids();
    if (!baseline) throw new Error("keys rotate --auth-secret: GET /api/auth/jwks failed, so a retried rotation could not be told from a committed one; the auth secret was not changed");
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
    let rotated: { answered: boolean; wrappedUnder?: unknown };
    try {
      rotated = await rotateJwt(baseline);
    } catch (e) {
      throw new Error(`${(e as Error).message}. ${plan.next} is bound and signs; ${kept}. ${next}`);
    }
    // A rotation that committed without answering is confirmed below like any other (the preflight showed a runtime
    // that reports `wrappedUnder`).
    if (rotated.answered && typeof rotated.wrappedUnder !== "number") {
      throw new Error(`keys rotate: the runtime did not confirm which secret generation the Auth DO's keys are wrapped under (an older runtime answered the rotation); ${plan.next} is bound and signs; ${kept}. Update @freecorps/ember-runtime and @freecorps/ember-auth and redeploy. ${next}`);
    }
    // The Auth DO's confirmation that its readable key material is wrapped under the new generation: only then are
    // older generations deleted (D-b12). Read-only (the boot that binds the new generation re-wraps): no new key.
    let last: AuthKeyStatus | null = null;
    for (let i = 0; i < 20; i++) {
      const st = await readAuthStatus(f, o.url, o.adminToken);
      if (st.ok) {
        last = st.status;
        if (last.grantKey !== "unreadable" && last.wrappedUnder !== null && last.wrappedUnder >= gen) break;
        log(`  auth-secret: the Auth DO reports generation ${String(last.wrappedUnder)}${last.grantKey === "unreadable" ? " and an unreadable grant key" : ""}; waiting for ${gen}`);
      }
      if (i < 19) await sleep(1500);
    }
    if (!last || last.grantKey === "unreadable" || last.wrappedUnder === null || last.wrappedUnder < gen) {
      const why = !last ? "auth/status did not answer" : last.grantKey === "unreadable" ? "the grant key is unreadable" : `its key material is wrapped under generation ${String(last.wrappedUnder)}`;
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
  if (kinds.has("jwt") && !out.jwt) await rotateJwt(await publishedKids());
  return out;
}

/** `GET /api/_ember/auth/status`, or why it cannot be used (an older runtime or auth package, an error). */
async function readAuthStatus(f: typeof fetch, url: string, adminToken: string): Promise<{ ok: true; status: AuthKeyStatus } | { ok: false; message: string }> {
  let r: Response;
  try {
    r = await f(apiUrl(url, "/api/_ember/auth/status"), { headers: { authorization: `Bearer ${adminToken}` } });
  } catch (e) {
    return { ok: false, message: `GET /api/_ember/auth/status failed: ${(e as Error).message}` };
  }
  const body = (await r.json().catch(() => ({}))) as { ok?: boolean; grantKey?: unknown; wrappedUnder?: unknown; error?: { code: string; message: string } };
  if (!r.ok || !body.ok) {
    if (r.status === 404 && body.error?.code === "not_found") return { ok: false, message: "this runtime has no auth/status endpoint (an older @freecorps/ember-runtime): update it and redeploy" };
    if (r.status === 501) return { ok: false, message: "this @freecorps/ember-auth does not report its key status: update it and redeploy" };
    return { ok: false, message: `${body.error?.code ?? `HTTP ${r.status}`}: ${body.error?.message ?? ""}` };
  }
  const grantKey = body.grantKey === "ok" || body.grantKey === "unreadable" || body.grantKey === "absent" ? body.grantKey : null;
  const wrappedUnder = typeof body.wrappedUnder === "number" ? body.wrappedUnder : body.wrappedUnder === null ? null : undefined;
  if (!grantKey || wrappedUnder === undefined) return { ok: false, message: "unexpected answer from GET /api/_ember/auth/status" };
  return { ok: true, status: { grantKey, wrappedUnder } };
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
