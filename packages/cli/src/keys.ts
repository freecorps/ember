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
//                  Older generations are deleted last, once the Auth DO confirms (`wrappedUnder`) that its key material
//                  is wrapped under the new one (docs/design/auth-refresh.md §4.3, D-b12).
//
// `ember keys status`: the Auth DO's key material (`GET /api/_ember/auth/status`).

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
  let names = await secretNames(o.client, o.worker);

  /**
   * `expect`: the auth secret generation just added. The rotation must answer `wrappedUnder` ≥ it (the Auth DO's key
   * material wrapped under the new generation) before the caller deletes older ones: an older one (a Worker version
   * without the new secret still serving) is retried like a failed call; none (an older runtime) stops here.
   */
  const rotateJwt = async (expect?: { gen: number; keep: string[] }) => {
    // The Worker may still be rolling out a secret change: retry until the admin endpoint answers.
    let body: { ok?: boolean; kids?: string[]; wrappedUnder?: unknown; error?: { code: string; message: string } } = {};
    let confirmed = expect === undefined;
    for (let i = 0; i < 20; i++) {
      const r = await f(apiUrl(o.url, "/api/_ember/keys/rotate"), { method: "POST", headers: { authorization: `Bearer ${o.adminToken}` } });
      body = (await r.json().catch(() => ({}))) as typeof body;
      if (r.ok && body.ok) {
        if (!expect) break;
        if (typeof body.wrappedUnder !== "number") {
          throw new Error(
            `keys rotate: the runtime does not confirm which secret generation the Auth DO's keys are wrapped under (update @freecorps/ember-runtime and @freecorps/ember-auth, then redeploy); ` +
              `kept ${expect.keep.join(", ")}: delete them by hand only after \`ember keys status\` names generation ${expect.gen}`,
          );
        }
        if (body.wrappedUnder >= expect.gen) {
          confirmed = true;
          break;
        }
        log(`  auth-secret: the Auth DO still wraps its keys under generation ${body.wrappedUnder}; retrying`);
      } else if (r.status === 404 || r.status === 401 || r.status === 403) throw new Error(`keys rotate: ${body.error?.code ?? r.status}: ${body.error?.message ?? ""}`);
      await sleep(1500);
    }
    if (!body.ok) throw new Error(`keys rotate: ${body.error?.code ?? "failed"}: ${body.error?.message ?? ""}`);
    if (!confirmed) {
      throw new Error(
        `keys rotate: the Auth DO's keys are still wrapped under generation ${String(body.wrappedUnder)}, not ${expect!.gen}; kept ${expect!.keep.join(", ") || "every older generation"} ` +
          "(see `ember keys status`, then run the rotation again)",
      );
    }
    log(`  jwt: new signing key; published kids: ${body.kids!.join(", ")}`);
    // The Worker verifies first with the JWKS embedded at deploy: refresh it so the new kid needs no DO round trip.
    let jwksSecret = false;
    if (names.includes("EMBER_AUTH_JWKS")) {
      const r = await f(apiUrl(o.url, "/api/auth/jwks"), { headers: { accept: "application/json" } });
      // The key is already rotated: say why the embedded JWKS could not be refreshed (re-run deploy to refresh it).
      if (!r.ok) throw new Error(`keys rotate: the new key is live but GET /api/auth/jwks failed (HTTP ${r.status}): EMBER_AUTH_JWKS not refreshed`);
      const jwks = (await r.json()) as { keys?: unknown[] };
      if (!Array.isArray(jwks.keys) || !jwks.keys.length) throw new Error("keys rotate: /api/auth/jwks returned no keys");
      await putSecret(o.client, o.worker, "EMBER_AUTH_JWKS", JSON.stringify(jwks));
      jwksSecret = true;
      log(`  jwt: EMBER_AUTH_JWKS refreshed (${jwks.keys.length} keys)`);
    }
    out.jwt = { kids: body.kids!, jwksSecret, ...(typeof body.wrappedUnder === "number" ? { wrappedUnder: body.wrappedUnder } : {}) };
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
    await putSecret(o.client, o.worker, plan.next, randomBytes(32).toString("base64url"));
    log(`  auth-secret: ${plan.next} signs from now on; cookie sessions signed before are invalid`);
    // Let the new version (with the new secret) take traffic before minting the key that must be encrypted with it.
    await sleep(8000);
    // A JWT key encrypted with the new secret (the old ones are retired, still published for verification), and the
    // Auth DO's confirmation that its key material is wrapped under it: only then are older generations deleted, or a
    // key wrapped under one of them would become unreadable (D-b12).
    await rotateJwt({ gen: Number(plan.next.slice("EMBER_AUTH_SECRET_R".length)), keep: plan.remove });
    for (const n of plan.remove) await o.client.call("DELETE", `/workers/scripts/${o.worker}/secrets/${n}`);
    out.authSecret = { added: plan.next, removed: plan.remove };
    if (plan.remove.length) log(`  auth-secret: removed ${plan.remove.join(", ")}`);
    names = await secretNames(o.client, o.worker);
  }
  if (kinds.has("jwt") && !out.jwt) await rotateJwt();
  return out;
}

export interface KeysStatusOptions {
  /** To compare with the generations bound to the Worker (optional). */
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

/** `ember keys status`: the grant key's state and the generation the Auth DO's key material is wrapped under. */
export async function keysStatus(o: KeysStatusOptions): Promise<KeysStatus> {
  const log = o.log ?? ((l: string) => console.log(l));
  const f = o.fetch ?? fetch;
  checkCredentialUrl(o.url);
  const r = await f(apiUrl(o.url, "/api/_ember/auth/status"), { headers: { authorization: `Bearer ${o.adminToken}` } });
  const body = (await r.json().catch(() => ({}))) as { ok?: boolean; grantKey?: unknown; wrappedUnder?: unknown; error?: { code: string; message: string } };
  if (!r.ok || !body.ok) {
    if (r.status === 404 && body.error?.code === "not_found") throw new Error("keys status: this runtime has no auth/status endpoint: update @freecorps/ember-runtime and redeploy");
    throw new Error(`keys status: ${body.error?.code ?? r.status}: ${body.error?.message ?? ""}`);
  }
  const grantKey = body.grantKey === "ok" || body.grantKey === "unreadable" || body.grantKey === "absent" ? body.grantKey : null;
  const wrappedUnder = typeof body.wrappedUnder === "number" ? body.wrappedUnder : body.wrappedUnder === null ? null : undefined;
  if (!grantKey || wrappedUnder === undefined) throw new Error("keys status: unexpected answer from the runtime");
  const out: KeysStatus = { grantKey, wrappedUnder };
  if (o.client && o.worker) {
    const gens = generations(await secretNames(o.client, o.worker), "EMBER_AUTH_SECRET");
    if (gens.length) out.newestGeneration = gens[gens.length - 1]!.gen;
  }
  log(`  grant key: ${grantKey === "absent" ? "none yet (Worker-side refresh not used)" : grantKey}`);
  log(`  key material wrapped under: ${wrappedUnder === null ? "-" : `auth secret generation ${wrappedUnder}`}${out.newestGeneration !== undefined ? ` (newest bound: ${out.newestGeneration})` : ""}`);
  if (wrappedUnder !== null && out.newestGeneration !== undefined && wrappedUnder < out.newestGeneration) {
    log("  note: older than the newest bound generation; the Auth DO re-wraps it at its next boot or key rotation. Do not delete older generations by hand");
  }
  if (grantKey === "unreadable") {
    log("  warning: the grant key cannot be unwrapped (a secret generation was deleted by hand): no grant is issued and every JWT refresh takes the Auth DO path; recovery is an emergency key rotation");
  }
  return out;
}
