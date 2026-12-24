/**
 * Two tenants to test against, at one Auth DO (N = 1) or on N = 4 Auth shards (#235): an organization with a row of every
 * model and its user, each on the shard a test names. Synthetic data only.
 */
import { env, runInDurableObject } from "cloudflare:test";
import { expect } from "vitest";
import type { AuthCommandIn, AuthCommandOut } from "../../src/commands.ts";
import { randomAlnum, shardOf, taggedRandom } from "../../src/routing.ts";
import type { AuthRpc } from "../../src/worker.ts";
import { rnd, sleep } from "./helpers.ts";
import { cmdShardName } from "./worker.ts";

export type Row = Record<string, SqlStorageValue>;
export type Data = Record<string, unknown>;
export const MAIN = "global:main";
export const by = (field: string, value: unknown) => [{ field, value }];
export const now = () => Date.now();
export interface Tenant { id: string; from: string; user: string; member: string; team: string; teamMember: string; invitation: string; organizationRole: string; subscription: string; session: string }

export function tenantWorld(N: number) {
  const stub = (k: number) => (N === 1 ? env.AUTH_TENANT_ONE.get(env.AUTH_TENANT_ONE.idFromName("auth")) : env.AUTH_TENANT_FOUR.get(env.AUTH_TENANT_FOUR.idFromName(cmdShardName(k))));
  const at = (id: string) => (N === 1 ? 0 : shardOf(id, N));
  const on = (k: number, q: string, ...args: SqlStorageValue[]) => runInDurableObject(stub(k), (_i, s) => s.storage.sql.exec(q, ...args).toArray() as Row[]);
  /** A new id on Auth shard `k` (at N = 1, everywhere). */
  const idOn = (k: number) => (N === 1 ? randomAlnum(32) : taggedRandom(k));

  /** One command from `source`, sent to Auth shard `k` again while it answers `retry`, as the alarm does. */
  async function to(k: number, source: string, model: string, op: string, where: unknown[], data: Data = {}, o: Partial<AuthCommandIn> = {}): Promise<AuthCommandOut> {
    const c: AuthCommandIn = { id: crypto.randomUUID().replaceAll("-", ""), model, op, where, data, createdAt: now(), ...o };
    for (let i = 0; ; i++) {
      const a = ((await (stub(k) as unknown as AuthRpc).applyCommands(source, [c])) as AuthCommandOut[])[0]!;
      if (!("retry" in a) || i >= 100) return a;
      await sleep(20);
    }
  }
  const update = (source: string, model: string, id: string, data: Data) => to(at(id), source, model, "update", by("id", id), data);
  const remove = (source: string, model: string, id: string) => to(at(id), source, model, "delete", by("id", id));
  const rowOf = async (model: string, id: string) => (await on(at(id), `SELECT * FROM "${model}" WHERE "id" = ?`, id))[0];
  /** The answer without the command's id: what the app learns. */
  const answer = (a: AuthCommandOut) => ("ok" in a ? (a.ok ? { ok: true, ...(a.result === undefined ? {} : { result: a.result }) } : a.error) : a);
  const code = (a: AuthCommandOut) => ("error" in a ? a.error.code : a);
  const applied = (a: AuthCommandOut, result?: Data) => expect(a, JSON.stringify(a)).toMatchObject({ ok: true, ...(result ? { result } : {}) });
  const make = async (model: string, owner: string, data: Data) => {
    const id = idOn(at(owner));
    applied(await to(at(owner), MAIN, model, "create", [], { id, ...data }));
    return id;
  };

  const rowsOf = { member: (o: string, u: string) => ({ organizationId: o, userId: u, role: "member", createdAt: now() }), team: (o: string) => ({ organizationId: o, name: "Synthetic team", createdAt: now() }) };
  const session = async (user: string, org: string | null, team: string | null = null) => {
    const id = idOn(at(user));
    await on(at(user), `INSERT INTO "session" ("id", "userId", "token", "expiresAt", "createdAt", "updatedAt", "ipAddress", "activeOrganizationId", "activeTeamId") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id, user, N === 1 ? randomAlnum(32) : taggedRandom(shardOf(user, N)), new Date(now() + 3_600_000).toISOString(), new Date().toISOString(), new Date().toISOString(), "192.0.2.7", org, team);
    return id;
  };
  const userOn = async (k: number) => {
    const id = idOn(k);
    applied(await to(N === 1 ? 0 : k, MAIN, "user", "create", [], { id, name: "Synthetic", email: `tenant-${rnd()}@example.test`, emailVerified: false, createdAt: now(), updatedAt: now() }));
    return id;
  };
  /** An organization on shard `k` with one row of every model, its user homed on shard `u`. */
  async function tenant(k: number, u: number): Promise<Tenant> {
    const [id, user] = [idOn(k), await userOn(u)];
    applied(await to(N === 1 ? 0 : k, MAIN, "organization", "create", [], { id, name: "Synthetic org", slug: `tenant-${rnd()}`, createdAt: now() }));
    const team = await make("team", id, rowsOf.team(id));
    return {
      id, user, team, from: `org:${id}`,
      member: await make("member", id, rowsOf.member(id, user)),
      teamMember: await make("teamMember", team, { teamId: team, userId: user, createdAt: now() }),
      invitation: await make("invitation", id, { organizationId: id, email: `tenant-${rnd()}@example.test`, role: "member", status: "pending", expiresAt: now() + 60_000, inviterId: user, createdAt: now() }),
      organizationRole: await make("organizationRole", id, { organizationId: id, role: "auditor", permission: "{}", createdAt: now() }),
      subscription: await make("subscription", id, { plan: "pro", referenceId: id, stripeSubscriptionId: `sub_${rnd()}`, status: "active" }),
      session: await session(user, id, team),
    };
  }
  /** A second row of a member, as a database from before #611 may hold: written with the guard's triggers away for a moment. */
  const double = async (member: string) => {
    const [k, twin] = [at(member), idOn(at(member))];
    await runInDurableObject(stub(k), (_i, s) => {
      const { sql } = s.storage;
      const guards = sql.exec(`SELECT "name", "sql" FROM sqlite_master WHERE "type" = 'trigger' AND substr("name", 1, 18) = '_ember_one_member_'`).toArray();
      for (const g of guards) sql.exec(`DROP TRIGGER "${String(g.name)}"`);
      sql.exec(`INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") SELECT ?, "organizationId", "userId", "role", "createdAt" FROM "member" WHERE "id" = ?`, twin, member);
      for (const g of guards) sql.exec(String(g.sql));
    });
    return twin;
  };
  return { double, stub, at, on, idOn, to, update, remove, rowOf, answer, code, applied, make, rowsOf, session, userOn, tenant };
}
