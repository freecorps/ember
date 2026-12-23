/**
 * #217 c5b2 (docs/design/auth-sharding.md §6.5, D-94, D-95) on workerd: this app's Auth at N = 4 Auth shards
 * (`AUTH_SHARDS`, test/worker.ts), with organization replication through the same outbox, into this app's real org
 * shards:
 *
 * - an organization homed on Auth shard 3 hears from `auth:3` alone (one state row); its members' user rows come from
 *   shard 3's member-user copy, so a member homed on shard 1 changes their name on 1 and the new name reaches the org
 *   shard from 3, while 1 sends no delivery there; the user rows' bodies are N = 1's;
 * - an organization homed on shard 0 keeps the source `auth` (today's name: its high-water mark stays valid);
 * - D-95: a resync that reaches another shard than the org's home is refused (the snapshot-wipe probe), the admin
 *   hook routes `org:X` to its home alone (every Auth RPC observed with the shard it reached), and `all` asks each
 *   shard, one that does not answer in time reported alone (the deadline is the test's, no clock).
 *
 * Deliveries are driven by running each Auth shard's alarm handler (never reading alarm state, #372) until its outbox
 * is idle; no timer is waited on. One test is about the alarms themselves (#584): it runs no handler after the request.
 */
import { env, runInDurableObject } from "cloudflare:test";
import { selfFetch } from "@freecorps/ember-example-testing";
import { fromInternet } from "@freecorps/ember-example-testing/edge";
import { requestSnapshot, type AuthReplicationStatus } from "@freecorps/ember-runtime";
import { describe, expect, it, vi } from "vitest";
import { importPlaceKey, shardOf } from "../../../packages/auth/src/routing.ts";
import { REPLICAS_DEADLINE, SHARDS_PLACE_KEY, SHARDS_RPCS, shardsAuth } from "./worker.ts";

const BASE = "http://localhost:8787";
const N = 4;
const O = 3;
const H = 1;
const PASSWORD = "correct horse battery staple";

type AuthShard = DurableObjectStub & { alarm(): Promise<void>; replicaStatus(shard?: string): Promise<AuthReplicationStatus>; replicaResync(shard: string | null): Promise<{ ok: boolean; targets?: number; error?: string }> };
const authAt = (k: number) => env.AUTH_SHARDS.get(env.AUTH_SHARDS.idFromName(k === 0 ? "auth" : `auth:${k}`)) as unknown as AuthShard;
const authN1 = () => env.AUTH.get(env.AUTH.idFromName("auth")) as unknown as AuthShard;
const orgShard = (org: string) => env.SHARD.get(env.SHARD.idFromName(`org:${org}`));
const sql = <T = Record<string, unknown>>(org: string, q: string) => runInDurableObject(orgShard(org), (_i, st) => st.storage.sql.exec(q).toArray()) as Promise<T[]>;
/** The org shard's high-water marks of Auth's sources (its `global:main` one, for this app's `.replicated()` tables, aside). */
const states = (org: string) => sql<{ source: string; snapshot: string | null }>(org, `SELECT "source", "snapshot" FROM "_ember_replicas" WHERE "source" <> 'global:main' ORDER BY "source"`);
const users = (org: string) => sql(org, `SELECT * FROM "auth:user" ORDER BY "name"`);

/** An email whose sign-up is homed on Auth shard `d` (its directory shard, by the placement key). */
async function emailAt(d: number): Promise<string> {
  const key = await importPlaceKey(SHARDS_PLACE_KEY);
  for (;;) {
    const email = `${crypto.randomUUID().slice(0, 8)}@replica-family.test`;
    const v = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`email:${email}`)));
    if ((((v[0]! << 8) | v[1]!) % 4096) % N === d) return email;
  }
}

/** `/api/auth<path>` on the N = 4 Auth (`sharded`) or this app's own (N = 1), as a non-browser client. */
async function call(sharded: boolean, path: string, token: string | null, body?: unknown) {
  const url = `${BASE}/api/auth${path}`;
  const init: RequestInit = {
    method: body === undefined ? "GET" : "POST",
    headers: { origin: BASE, ...(body !== undefined ? { "content-type": "application/json" } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  };
  const res = sharded ? (await shardsAuth.fetch(fromInternet(new Request(url, init)), env as never))! : await selfFetch(url, init);
  const json = (await res.json().catch(() => null)) as any;
  if (!res.ok) throw new Error(`${path}: ${res.status} ${JSON.stringify(json)}`);
  return json;
}

/** An organization with an owner and a member who accepted; `at`: the owner's (so the org's) and the member's homes. */
async function world(sharded: boolean, at: { owner: number; member: number } = { owner: O, member: H }) {
  const sign = async (email: string, name: string) => {
    const r = await call(sharded, "/sign-up/email", null, { email, password: PASSWORD, name });
    return { id: r.user.id as string, token: r.token as string, email };
  };
  const owner = await sign(sharded ? await emailAt(at.owner) : `owner-${crypto.randomUUID()}@n1.test`, "Owner");
  const org = (await call(sharded, "/organization/create", owner.token, { name: "Family", slug: `family-${crypto.randomUUID()}` })) as { id: string };
  const email = sharded ? await emailAt(at.member) : `member-${crypto.randomUUID()}@n1.test`;
  const inv = (await call(sharded, "/organization/invite-member", owner.token, { email, role: "member", organizationId: org.id })) as { id: string };
  const member = await sign(email, "Member");
  await call(sharded, "/organization/accept-invitation", member.token, { invitationId: inv.id });
  if (sharded) expect([shardOf(org.id, N), shardOf(owner.id, N), shardOf(member.id, N)]).toEqual([at.owner, at.owner, at.member]);
  return { owner, member, org: org.id };
}

/**
 * What an Auth shard still has to deliver, read from its tables: the directory's queue (a userRow on its way to O), the
 * replica journal not yet converted, and per outbox target the changes not acknowledged, a snapshot owed or a parked row.
 */
async function backlog(s: AuthShard): Promise<number> {
  const rows = await runInDurableObject(s, (_i, st) => {
    const count = (table: string) => {
      try {
        return Number(st.storage.sql.exec(`SELECT COUNT(*) AS "n" FROM "${table}"`).one().n);
      } catch (e) {
        if (/no such table/.test(String(e))) return 0; // the N = 1 Auth has no directory queue
        throw e;
      }
    };
    return count("_ember_auth_queue") + count("_ember_replica_journal");
  });
  return rows + (await s.replicaStatus()).targets.reduce((a, t) => a + t.pending + t.snapshot + t.dead, 0);
}

/**
 * Runs the alarm handler of every Auth shard (or `only`), awaited one after the other, until no shard has a backlog
 * (`backlog`): a condition read from table state once every handler has returned, so a delivery still on its way
 * keeps its row and another round runs. Bounded (50 rounds, a throw); no timer, no clock, no alarm state (#372).
 */
async function settle(shards: AuthShard[] = Array.from({ length: N }, (_, k) => authAt(k))) {
  for (let round = 0; round < 50; round++) {
    for (const s of shards) await runInDurableObject(s, (i) => (i as unknown as { alarm(): Promise<void> }).alarm());
    if ((await Promise.all(shards.map(backlog))).every((n) => n === 0)) return;
  }
  throw new Error("replication did not settle in 50 rounds");
}

/** A user row as the org shard holds it: its fields, without what differs between two sign-ups (ids, email, times). */
const body = (u: Record<string, unknown>) => Object.fromEntries(Object.entries(u).filter(([k]) => !k.startsWith("_") && !["id", "email", "createdAt", "updatedAt"].includes(k)));

describe("the replica family at N = 4 (#217 c5b2)", () => {
  // Margin: no timer, no clock; a few sign-ups (hashing) and a few dozen alarm runs, ~2–4 s on a laptop.
  it("an org homed on 3 hears from auth:3 alone, its member's rename on 1 arrives from 3, and the bodies are N = 1's", async () => {
    const w = await world(true);
    await settle();
    expect(await states(w.org)).toEqual([{ source: "auth:3", snapshot: null }]);
    const rows = await users(w.org);
    expect(rows.map((u) => u.id).sort()).toEqual([w.owner.id, w.member.id].sort());
    // The member (homed on 1) reached the org shard from 3's copy; 1 has no target there.
    for (let k = 0; k < N; k++) if (k !== O) expect((await authAt(k).replicaStatus()).targets.map((t) => t.target)).not.toContain(`org:${w.org}`);

    await call(true, "/update-user", w.member.token, { name: "Renamed" });
    await settle();
    expect((await users(w.org)).find((u) => u.id === w.member.id)).toMatchObject({ name: "Renamed" });
    expect(await states(w.org)).toEqual([{ source: "auth:3", snapshot: null }]);
    for (let k = 0; k < N; k++) if (k !== O) expect((await authAt(k).replicaStatus()).targets.map((t) => t.target)).not.toContain(`org:${w.org}`);

    // The same organization at N = 1 (this app's own Auth): the same bodies.
    const one = await world(false);
    await settle([authN1()]);
    await call(false, "/update-user", one.member.token, { name: "Renamed" });
    await settle([authN1()]);
    const bodies = (await users(w.org)).map(body);
    expect(bodies.map((b) => Object.keys(b).sort())).toEqual([["emailVerified", "image", "name"], ["emailVerified", "image", "name"]]);
    expect((await users(one.org)).map(body)).toEqual(bodies);
    expect(await states(one.org)).toEqual([{ source: "auth", snapshot: null }]);
  });

  it("an org homed on shard 0 keeps the source auth", async () => {
    const w = await world(true, { owner: 0, member: 2 });
    await settle();
    expect(await states(w.org)).toEqual([{ source: "auth", snapshot: null }]);
    await call(true, "/update-user", w.member.token, { name: "Again" });
    await settle();
    expect((await users(w.org)).find((u) => u.id === w.member.id)).toMatchObject({ name: "Again" });
    expect(await states(w.org)).toEqual([{ source: "auth", snapshot: null }]);
  });

  // Each write reaches the org's home from another Auth shard, and the home must wake itself: no handler is run here.
  // Margin: due now, against a home whose next alarm is more than a minute away before the request (awaited first), so
  // without the wake-up the 15 s always pass. A home shard with nothing recent waits for its daily audit.
  const idle = () =>
    vi.waitFor(async () => {
      const next = await runInDurableObject(authAt(O), (_i, st) => st.storage.getAlarm());
      expect(next! - Date.now()).toBeGreaterThan(60_000);
      expect(await backlog(authAt(O))).toBe(0);
    }, { timeout: 10_000, interval: 100 });

  // By the queue (`deliver`).
  it.each([
    ["renames themselves", (m: { token: string }) => call(true, "/update-user", m.token, { name: "Woken" }), ["Owner", "Woken"]],
    ["deletes their account", (m: { token: string }) => call(true, "/delete-user", m.token, { password: PASSWORD }), ["Owner"]],
  ] as const)("a member homed on 1 who %s: the org shard hears it from 3 at once (#584)", async (_what, write, names) => {
    const w = await world(true);
    const memberNames = () => sql<{ name: string }>(w.org, `SELECT u."name" FROM "auth:member" m JOIN "auth:user" u ON u."id" = m."userId" ORDER BY u."name"`).then((r) => r.map((u) => u.name));
    await settle();
    expect(await memberNames()).toEqual(["Member", "Owner"]);
    await idle();
    await write(w.member);
    await vi.waitFor(async () => expect(await memberNames()).toEqual(names), { timeout: 15_000, interval: 100 });
  });

  // By a routed write (`remote`): a server-side `api()` runs on the caller's home. The member it changes is homed with
  // the organization: for one homed elsewhere, a message queued to their home sets the alarm too.
  it("a role an admin homed on 1 changes through `auth.api`: the org shard hears it from 3 at once (#584)", async () => {
    const w = await world(true);
    const roles = () => sql<{ userId: string; role: string }>(w.org, `SELECT "userId", "role" FROM "auth:member"`).then((r) => Object.fromEntries(r.map((m) => [m.userId, m.role])));
    const email = await emailAt(O);
    const inv = (await call(true, "/organization/invite-member", w.owner.token, { email, role: "member", organizationId: w.org })) as { id: string };
    const other = await call(true, "/sign-up/email", null, { email, password: PASSWORD, name: "Other" });
    await call(true, "/organization/accept-invitation", other.token, { invitationId: inv.id });
    const { members } = (await call(true, `/organization/list-members?organizationId=${w.org}`, w.owner.token)) as { members: Array<{ id: string; userId: string }> };
    const memberId = (user: string) => members.find((m) => m.userId === user)!.id;
    await call(true, "/organization/update-member-role", w.owner.token, { memberId: memberId(w.member.id), role: "admin", organizationId: w.org });
    await settle();
    expect(await roles()).toEqual({ [w.owner.id]: "owner", [w.member.id]: "admin", [other.user.id]: "member" });
    await idle();
    SHARDS_RPCS.length = 0;
    const input = { headers: [["authorization", `Bearer ${w.member.token}`]] as [string, string][], body: { memberId: memberId(other.user.id), role: "admin", organizationId: w.org } };
    expect(await shardsAuth.api("updateMemberRole", input, env as never)).toMatchObject({ ok: true });
    // Only `remote` reached the organization's home.
    expect([...new Set(SHARDS_RPCS.filter(([k]) => k === O).map(([, m]) => m))]).toEqual(["remote"]);
    await vi.waitFor(async () => expect(await roles()).toMatchObject({ [other.user.id]: "admin" }), { timeout: 15_000, interval: 100 });
  });

  it("D-95: a resync reaching another shard is refused (no wipe); the admin hook routes to the home; `all` reports a silent shard alone", async () => {
    const w = await world(true);
    await settle();
    const members = (await sql(w.org, `SELECT "userId" FROM "auth:member"`)).length;
    expect(members).toBe(2);
    // The snapshot-wipe probe: shard 0 holds nothing of this org, and an empty snapshot would delete its replicas.
    expect(await authAt(0).replicaResync(`org:${w.org}`)).toEqual({ ok: false, error: `org:${w.org} is homed on Auth shard 3, not 0: only its home snapshots it (D-95)` });
    await settle();
    expect((await sql(w.org, `SELECT "userId" FROM "auth:member"`)).length).toBe(members);
    // The reader's own guard, the one every automatic path meets (bootstrap, a gap, a parked batch, the journal's
    // `resync`): a snapshot of org:X asked of shard 0's outbox and served by its alarm fails there; the rows stay.
    const guarded = `org:${w.org} is homed on Auth shard 3, not 0: only its home snapshots it (D-95)`;
    await runInDurableObject(authAt(0), (_i, st) => requestSnapshot(st.storage.sql, `org:${w.org}`));
    await runInDurableObject(authAt(0), (i) => (i as unknown as { alarm(): Promise<void> }).alarm());
    expect((await authAt(0).replicaStatus()).targets.find((t) => t.target === `org:${w.org}`)).toMatchObject({ snapshot: 1, attempts: 1, last_error: guarded });
    expect((await sql(w.org, `SELECT "userId" FROM "auth:member"`)).length).toBe(members);
    // Cleared, so the next `settle` finds no backlog on shard 0.
    await runInDurableObject(authAt(0), (_i, st) => void st.storage.sql.exec(`DELETE FROM "_ember_replication_targets" WHERE "target" = ?`, `org:${w.org}`));

    const family = shardsAuth.appSync!.replicas!;
    SHARDS_RPCS.length = 0;
    expect(await family.at(env as never, `org:${w.org}`).replicaResync(`org:${w.org}`)).toEqual({ ok: true, targets: 1 });
    expect(SHARDS_RPCS.filter(([, m]) => m === "replicaResync")).toEqual([[O, "replicaResync"]]);
    await settle();
    expect(await states(w.org)).toEqual([{ source: "auth:3", snapshot: null }]);
    expect((await sql(w.org, `SELECT "userId" FROM "auth:member"`)).length).toBe(members);

    const status = await family.statusAll(env as never);
    expect(Object.keys(status)).toEqual(["auth", "auth:1", "auth:2", "auth:3"]);
    expect((status["auth:3"] as AuthReplicationStatus).targets.map((t) => t.target)).toContain(`org:${w.org}`);

    // The fan-out asks shards 0..3 in order, each with its own deadline: shard 2's ends at once, the others' never.
    let call_ = 0;
    REPLICAS_DEADLINE.of = () => (call_++ === 2 ? Promise.resolve() : new Promise(() => undefined));
    try {
      const all = await family.resyncAll(env as never);
      expect(Object.keys(all)).toEqual(["auth", "auth:1", "auth:2", "auth:3"]);
      expect(all["auth:2"]).toEqual({ ok: false, error: "Auth shard 2 did not answer in time" });
      for (const k of ["auth", "auth:1", "auth:3"]) expect(all[k]).toMatchObject({ ok: true });
      expect((all["auth:3"] as { targets: number }).targets).toBeGreaterThanOrEqual(1);
    } finally {
      delete REPLICAS_DEADLINE.of;
    }
    await settle();
    expect((await sql(w.org, `SELECT "userId" FROM "auth:member"`)).length).toBe(members);
  });

  // #217 c5b3 (D-92): the deletion's member and organization deletes reach org:X from its home, as at N = 1's.
  it("an organization's deletion empties its replicas at org:X, delivered from its home alone, as at N = 1", async () => {
    /** Every `auth:` replica table of the org shard, with its row count. */
    const counts = async (org: string) => {
      const tables = await sql<{ name: string }>(org, `SELECT "name" FROM "sqlite_master" WHERE "type" = 'table' AND "name" LIKE 'auth:%' ORDER BY "name"`);
      return Object.fromEntries(await Promise.all(tables.map(async (t) => [t.name, Number((await sql<{ n: number }>(org, `SELECT COUNT(*) AS "n" FROM "${t.name}"`))[0]!.n)] as const)));
    };
    const after: Array<Record<string, number>> = [];
    for (const sharded of [true, false]) {
      const w = await world(sharded);
      await settle(sharded ? undefined : [authN1()]);
      expect(await counts(w.org)).toMatchObject({ "auth:member": 2, "auth:organization": 1 });
      SHARDS_RPCS.length = 0;
      await call(sharded, "/organization/delete", w.owner.token, { organizationId: w.org });
      await settle(sharded ? undefined : [authN1()]);
      after.push(await counts(w.org));
      if (sharded) {
        expect(SHARDS_RPCS.filter(([, m]) => m === "handle").map(([k]) => k)).toEqual([O]);
        for (let k = 0; k < N; k++) if (k !== O) expect((await authAt(k).replicaStatus()).targets.map((t) => t.target)).not.toContain(`org:${w.org}`);
      }
    }
    expect(after[0]).toEqual(after[1]);
    expect(after[0]).toMatchObject({ "auth:member": 0, "auth:organization": 0 });
  });
});
