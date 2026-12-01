// The workerd tests' world: real Better Auth accounts and organizations (the Auth DO), real org shards (Shard DOs with
// their own SQLite), and one `SecureSession` per user on an `EmberClient` with the E2EE plugin, as the page has.
import { env, runDurableObjectAlarm, runInDurableObject, SELF } from "cloudflare:test";
import type { EmberClient } from "@freecorps/ember-client";
import { hkdf } from "@freecorps/ember-e2ee/crypto";
import type { ScryptRunner } from "@freecorps/ember-e2ee/custody";
import { testClient } from "@freecorps/ember-example-testing";
import { createE2ee, SecureSession } from "../web/src/secure.ts";

/**
 * Fast deterministic KDF stand-in for scrypt in tests that are not specifically testing scrypt itself (the scrypt
 * parameter floor is still enforced; test #1 of e2ee.test.ts runs real `inlineScryptRunner` end to end).
 */
export const fastTestRunner: ScryptRunner = async (job) =>
  hkdf(job.passphrase, job.params.salt, new TextEncoder().encode(`test-kdf:${job.params.N},${job.params.r},${job.params.p}`), job.params.dkLen);

export const BASE = "http://localhost:8787";
export const PASSPHRASE = "correct horse battery staple, encrypted";
const authStub = () => env.AUTH.get(env.AUTH.idFromName("auth")) as unknown as { replicaStatus(): Promise<{ journal: number; targets: { pending: number; snapshot: number; dead: number }[] }> };
export const shardStub = (s: string) => env.SHARD.get(env.SHARD.idFromName(s));

async function authCall(path: string, o: { token?: string; body?: unknown } = {}) {
  const res = await SELF.fetch(`${BASE}/api/auth${path}`, {
    method: o.body === undefined ? "GET" : "POST",
    headers: { origin: BASE, ...(o.body !== undefined ? { "content-type": "application/json" } : {}), ...(o.token ? { authorization: `Bearer ${o.token}` } : {}) },
    ...(o.body !== undefined ? { body: JSON.stringify(o.body) } : {}),
  });
  const json = (await res.json().catch(() => null)) as Record<string, any> | null;
  if (!res.ok) throw new Error(`${path}: ${res.status} ${JSON.stringify(json)}`);
  return { json: json!, token: res.headers.get("set-auth-token") };
}

let n = 0;
export type Account = { id: string; email: string; token: string; jwt: () => Promise<string> };
export async function signUp(name: string): Promise<Account> {
  const email = `${name}-${Date.now()}-${n++}@example.test`;
  const r = await authCall("/sign-up/email", { body: { email, password: "correct horse battery staple", name } });
  const token = r.token!;
  return { id: r.json.user.id as string, email, token, jwt: async () => (await authCall("/token", { token })).json.token as string };
}

/** Runs the Auth DO's alarm until the organization rows reached every org shard. */
export async function settle() {
  let last: unknown;
  for (const end = Date.now() + 30_000; Date.now() < end; ) {
    await runDurableObjectAlarm(authStub() as never);
    const s = await authStub().replicaStatus();
    last = s;
    if (s.journal === 0 && s.targets.every((t) => t.pending === 0 && t.snapshot === 0 && t.dead === 0)) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`replication did not settle: ${JSON.stringify(last)}`);
}

/** A Better Auth organization owned by `owner`, with `members` invited and accepted (replicated into its shard). */
export async function organization(owner: Account, members: Account[] = []): Promise<string> {
  const org = (await authCall("/organization/create", { token: owner.token, body: { name: "Acme", slug: `acme-${Date.now()}-${n++}` } })).json as { id: string };
  for (const m of members) {
    await authCall("/organization/invite-member", { token: owner.token, body: { email: m.email, role: "member", organizationId: org.id } });
    // Better Auth lists invitations only to a verified email: marked so in the Auth DO.
    await runInDurableObject(authStub() as never, (_i, state: DurableObjectState) => void state.storage.sql.exec(`UPDATE "user" SET emailVerified = 1 WHERE id = ?`, m.id));
    const inv = (await authCall("/organization/list-user-invitations", { token: m.token })).json as unknown as Array<{ id: string; organizationId: string }>;
    await authCall("/organization/accept-invitation", { token: m.token, body: { invitationId: inv.find((i) => i.organizationId === org.id)!.id } });
  }
  await settle();
  return org.id;
}

/** A device of `who`: an EmberClient with the E2EE plugin, signed in, and its session. Close it at the end. */
export function device(who: Account, o: { scrypt?: { N?: number }; now?: () => number; runner?: ScryptRunner } = {}): { client: EmberClient; me: SecureSession } {
  const e2ee = createE2ee(o.now ? { now: o.now } : {});
  const client = testClient({ url: BASE, auth: () => who.jwt(), plugins: [e2ee.plugin], backoff: { initialMs: 5, maxMs: 20 } });
  // Fast deterministic KDF by default; tests covering real scrypt pass `runner: inlineScryptRunner` (N = 2^16 floor).
  return { client, me: new SecureSession(client, e2ee, who.id, { scrypt: o.scrypt ?? { N: 2 ** 16 }, runner: o.runner ?? fastTestRunner }) };
}

/** Runs SQL in a shard's own SQLite, past the engine: what someone holding the database reads. */
export const sql = <T = Record<string, unknown>>(shard: string, statement: string, ...params: unknown[]) =>
  runInDurableObject(shardStub(shard), (_i, state) => state.storage.sql.exec(statement, ...(params as never[])).toArray()) as Promise<T[]>;

/** Every value of every table of a shard, as text (bytes decoded as UTF-8): the whole database, as an attacker sees it. */
export async function dump(shard: string): Promise<string> {
  return runInDurableObject(shardStub(shard), (_i, state) => {
    const tables = state.storage.sql.exec(`SELECT name FROM sqlite_master WHERE type = 'table'`).toArray().map((r) => String(r.name));
    const dec = new TextDecoder("utf-8");
    return tables
      .map((t) => {
        try {
          return JSON.stringify(state.storage.sql.exec(`SELECT * FROM "${t.replaceAll('"', '""')}"`).toArray(), (_k, v) => (v instanceof ArrayBuffer ? dec.decode(v) : v instanceof Uint8Array ? dec.decode(v) : v));
        } catch {
          return "";
        }
      })
      .join("\n");
  }) as Promise<string>;
}

/** The shard's counters (`rows.written`, `version`): what a write costs in DO rows. */
export const inspect = (shard: string) => (shardStub(shard) as unknown as { inspect(): Promise<{ rows: { written: number; read: number }; version: number }> }).inspect();
