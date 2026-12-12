/**
 * #217 c5a1 in workerd (docs/design/auth-sharding.md §6.2–§6.3): the organization tier's references at N = 4 on real
 * Auth shards (`AUTH_SHARDS`, every RPC counted with the shard it reached), through the Worker:
 *
 * - an organization on O, an invitation to a new email whose home H is another shard, its sign-up, its accept: O
 *   registers with H (`refAdd`, one RPC), the member row commits on O with the user's copy;
 * - get-full-organization on O lists the member homed on H from the copy: no read of H's user table;
 * - the member renames themself on H: H's `userRow` (its queue to O) updates the copy, and O serves the new name alone
 *   (#217 c5a2);
 * - the member's list on H comes from H's membership mirror, H alone (#217 c5b1);
 * - the member deletes their account on H: H's `userDeleted` (its queue to O) removes the member row and the copy on O.
 */
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { importPlaceKey, shardOf } from "../src/routing.ts";
import { uncountedAuthStub } from "../src/stub.ts";
import type { AuthRpc } from "../src/worker.ts";
import { Client, rnd } from "./helpers.ts";
import { ORG_LIMIT } from "./auth.config.ts";
import { DIRECTORY_ALARM_HOOK, DIRECTORY_DELIVER_HOOK, SHARDS_DEADLINE, SHARDS_PLACE_KEY, SHARDS_REMOTE_HOOK, SHARDS_RPCS } from "./worker.ts";

const N = 4;
const PASSWORD = "password-123456";
const bindings = env as unknown as Record<string, unknown>;
const raw = (k: number) => uncountedAuthStub<AuthRpc & DurableObjectStub>(bindings, "AUTH_SHARDS", "auth", { shard: k });
const sql = (k: number, q: string, ...p: unknown[]) => runInDurableObject(raw(k), (_i, st) => st.storage.sql.exec(q, ...p).toArray());

/** An email whose directory shard (and so its sign-up's home) is `d`. */
async function emailAt(d: number): Promise<string> {
  const key = await importPlaceKey(SHARDS_PLACE_KEY);
  for (;;) {
    const email = `${rnd()}@org-refs.test`;
    const v = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`email:${email}`)));
    if ((((v[0]! << 8) | v[1]!) % 4096) % N === d) return email;
  }
}


const req = (path: string, token: string | null, body?: unknown) =>
  new Client().req(`/api/auth${path}`, { headers: { "x-auth": "shards", ...(token ? { authorization: `Bearer ${token}` } : {}) }, ...(body !== undefined ? { body } : {}) });
const rpcs = () => SHARDS_RPCS.map(([k, m]) => `${m}@${k}`).sort();
const hooks = globalThis as unknown as Record<symbol, ((m: { source: number; batch: Array<{ msg: { t: string; u?: string } }> }, shard?: number) => unknown) | undefined>;

describe("c5a1 and c5a2 at N = 4 (§6.2–§6.3)", () => {
  it("invite, sign-up and accept across shards; the copy serves get-full-organization and follows a rename; the user's delete cascades to O", async () => {
    const O = 1;
    const H = 3;
    const ownerUp = await req("/sign-up/email", null, { email: await emailAt(O), password: PASSWORD, name: "Owner" });
    expect(ownerUp.status, ownerUp.text).toBe(200);
    const owner = ownerUp.json.token as string;
    const org = await req("/organization/create", owner, { name: "Refs", slug: `refs-${rnd()}` });
    expect(org.status, org.text).toBe(200);
    expect(shardOf(org.json.id, N)).toBe(O);
    const email = await emailAt(H);
    const inv = await req("/organization/invite-member", owner, { email, role: "member", organizationId: org.json.id });
    expect(inv.status, inv.text).toBe(200);
    const up = await req("/sign-up/email", null, { email, password: PASSWORD, name: "Invitee" });
    expect(up.status, up.text).toBe(200);
    const invitee = { id: up.json.user.id as string, token: up.json.token as string };
    expect(shardOf(invitee.id, N)).toBe(H);

    // The accept, routed to O by its invitation: O's handle, the session read on H, and one refAdd to H.
    SHARDS_RPCS.length = 0;
    const accepted = await req("/organization/accept-invitation", invitee.token, { invitationId: inv.json.id });
    expect(accepted.status, accepted.text).toBe(200);
    expect(SHARDS_RPCS.filter(([, m]) => m === "refAdd")).toEqual([[H, "refAdd"]]);
    expect(await sql(O, `SELECT "organizationId" FROM "member" WHERE "userId" = ?`, invitee.id)).toEqual([{ organizationId: org.json.id }]);
    expect(await sql(O, `SELECT "home" FROM "_ember_auth_member_users" WHERE "id" = ?`, invitee.id)).toEqual([{ home: H }]);
    expect(await sql(H, `SELECT "shard", "live" FROM "_ember_auth_refs" WHERE "userId" = ?`, invitee.id)).toEqual([{ shard: O, live: 1 }]);

    // #217 c5b1 (§6.4): the invitee's next request on H lists the org from H's mirror, H alone. (That the accept's flush
    // delivered it before answering, with no alarm, is pinned in Node, `shard-mirror.test.ts`: workerd fires a due alarm
    // by itself.)
    expect(await sql(H, `SELECT "orgId", json_extract("member", '$.role') AS role FROM "_ember_auth_memberships" WHERE "userId" = ?`, invitee.id)).toEqual([{ orgId: org.json.id, role: "member" }]);
    SHARDS_RPCS.length = 0;
    const mine = await req("/organization/list", invitee.token);
    expect(mine.status, mine.text).toBe(200);
    expect((mine.json as Array<{ id: string; name: string }>).map((o) => [o.id, o.name])).toEqual([[org.json.id, "Refs"]]);
    expect(rpcs()).toEqual([`handle@${H}`]);

    // get-full-organization by the owner (homed on O): O alone serves it, the member homed on H from the copy.
    SHARDS_RPCS.length = 0;
    const full = await req(`/organization/get-full-organization?organizationId=${org.json.id}`, owner);
    expect(full.status, full.text).toBe(200);
    expect((full.json.members as Array<{ userId: string; user: { name: string } }>).map((m) => [m.userId === invitee.id, m.user.name]).sort()).toEqual([
      [false, "Owner"],
      [true, "Invitee"],
    ]);
    expect(rpcs()).toEqual([`handle@${O}`]);

    // #217 c5a2: the invitee renames themself on H, which queues a `userRow` to O (§6.3) in the same transaction. The
    // delivery's own barrier, as for the delete below; then O serves the new name from its copy, alone.
    const renamed = await req("/update-user", invitee.token, { name: "Renamed" });
    expect(renamed.status, renamed.text).toBe(200);
    const [meta] = await sql(H, `SELECT "uver" FROM "_ember_auth_user_meta" WHERE "userId" = ?`, invitee.id);
    const rows = await sql(H, `SELECT "seq", "msg" FROM "_ember_auth_queue" WHERE "target" = ? ORDER BY "seq"`, O);
    for (const r of rows) expect(JSON.parse(String(r.msg))).toMatchObject({ t: "userRow", u: invitee.id });
    if (rows.length) await raw(O).deliver({ source: H, batch: rows.map((r) => ({ seq: Number(r.seq), msg: JSON.parse(String(r.msg)) })) });
    await runInDurableObject(raw(H), (i) => (i as unknown as { alarm(): Promise<void> }).alarm());
    expect(await sql(H, `SELECT "seq" FROM "_ember_auth_queue" WHERE "target" = ?`, O)).toEqual([]);
    expect(await sql(O, `SELECT "uver" FROM "_ember_auth_member_users" WHERE "id" = ?`, invitee.id)).toEqual([{ uver: meta!.uver }]);
    SHARDS_RPCS.length = 0;
    const fresh = await req(`/organization/get-full-organization?organizationId=${org.json.id}`, owner);
    expect(fresh.status, fresh.text).toBe(200);
    expect((fresh.json.members as Array<{ userId: string; user: { name: string } }>).find((m) => m.userId === invitee.id)?.user.name).toBe("Renamed");
    expect(rpcs()).toEqual([`handle@${O}`]);

    // The invitee deletes their account on H, which queues userDeleted to O in the same transaction.
    const del = await req("/delete-user", invitee.token, { password: PASSWORD });
    expect(del.status, del.text).toBe(200);
    expect(await sql(H, `SELECT 1 FROM "user" WHERE "id" = ?`, invitee.id)).toEqual([]);
    // The delivery's own barrier, not H's alarm: workerd fires a due alarm by itself, and `runDurableObjectAlarm` does
    // not wait for one already running (CI 48427397328 read O mid-delivery). What H still holds for O is delivered
    // here; O's `receive` dedupes it by sequence number against the alarm's delivery. A row H no longer holds was
    // acknowledged, and O acknowledges only after applying it.
    // That the delete arms H's alarm for it is pinned in Node, where the alarm is the test's (`shard-refs.test.ts`,
    // review B m3): here H's alarm may already be running, which no read from outside it can tell.
    const held = await sql(H, `SELECT "seq", "msg" FROM "_ember_auth_queue" WHERE "target" = ? ORDER BY "seq"`, O);
    expect(held.map((r) => JSON.parse(String(r.msg)))).toEqual(held.length ? [{ t: "userDeleted", u: invitee.id }] : []);
    if (held.length) await raw(O).deliver({ source: H, batch: held.map((r) => ({ seq: Number(r.seq), msg: JSON.parse(String(r.msg)) })) });
    // And H's own delivery code, awaited to its end: it sends what H holds (O dedupes it) and drops it on O's ack.
    await runInDurableObject(raw(H), (i) => (i as unknown as { alarm(): Promise<void> }).alarm());
    expect(await sql(H, `SELECT "seq" FROM "_ember_auth_queue" WHERE "target" = ?`, O)).toEqual([]);
    expect(await sql(O, `SELECT 1 FROM "member" WHERE "userId" = ?`, invitee.id)).toEqual([]);
    expect(await sql(O, `SELECT 1 FROM "_ember_auth_member_users" WHERE "id" = ?`, invitee.id)).toEqual([]);
    expect(await sql(O, `SELECT 1 AS t FROM "_ember_auth_ref_tombs" WHERE "userId" = ?`, invitee.id)).toEqual([{ t: 1 }]);
    const after = await req(`/organization/get-full-organization?organizationId=${org.json.id}`, owner);
    expect(after.status, after.text).toBe(200);
    expect((after.json.members as Array<{ userId: string }>).map((m) => m.userId)).not.toContain(invitee.id);
  });
});

describe("c5b1's flush at N = 4 (§6.4)", () => {
  /** An org on O = 1 owned by a user homed there, and an invitation to a new user homed on H = 3, signed up. */
  async function invited() {
    const ownerUp = await req("/sign-up/email", null, { email: await emailAt(1), password: PASSWORD, name: "Owner" });
    expect(ownerUp.status, ownerUp.text).toBe(200);
    const owner = ownerUp.json.token as string;
    const org = await req("/organization/create", owner, { name: "Flushed", slug: `flushed-${rnd()}` });
    expect(org.status, org.text).toBe(200);
    const email = await emailAt(3);
    const inv = await req("/organization/invite-member", owner, { email, role: "member", organizationId: org.json.id });
    expect(inv.status, inv.text).toBe(200);
    const up = await req("/sign-up/email", null, { email, password: PASSWORD, name: "Invitee" });
    expect(up.status, up.text).toBe(200);
    return { org: org.json.id as string, inv: inv.json.id as string, user: up.json.user.id as string, token: up.json.token as string };
  }
  /** Whether each delivery to H that carries the invitee's mUp ran while the accept had not answered yet. */
  const watch = (user: string, hold?: Promise<void>) => {
    const seen: boolean[] = [];
    const state = { answered: false, seen };
    hooks[DIRECTORY_DELIVER_HOOK] = async (m, shard) => {
      if (shard !== 3 || !m.batch.some((b) => b.msg.t === "mUp" && b.msg.u === user)) return;
      seen.push(!state.answered);
      await hold;
    };
    return state;
  };

  it("accept-invitation sends the membership to H before it answers: H's delivery runs inside the accept, and the list on H has it at once", async () => {
    const w = await invited();
    const state = watch(w.user);
    try {
      const accepted = await req("/organization/accept-invitation", w.token, { invitationId: w.inv });
      state.answered = true;
      expect(accepted.status, accepted.text).toBe(200);
      // The first delivery of the invitee's mUp to H ran while the accept was still running: its flush (an alarm runs
      // on its own, never inside the request).
      expect(state.seen[0]).toBe(true);
      SHARDS_RPCS.length = 0;
      const mine = await req("/organization/list", w.token);
      expect((mine.json as Array<{ id: string }>).map((o) => o.id)).toEqual([w.org]);
      expect(rpcs()).toEqual(["handle@3"]);
    } finally {
      delete hooks[DIRECTORY_DELIVER_HOOK];
    }
  });

  it("H hangs: the accept still answers once its deadline fails the pair, and the membership reaches H when it answers again", async () => {
    // Every step is the test's: H holds the delivery until the test releases it, the flush's deadline fails it when the
    // test says (the flag's `deadline`), and O's own alarms do nothing meanwhile (workerd fires due alarms by
    // itself: one would send the pair again, and its acknowledgement would delete O's rows once H answers).
    const w = await invited();
    let release!: () => void;
    const hold = new Promise<void>((r) => (release = r));
    let arrived!: () => void;
    const reached = new Promise<void>((r) => (arrived = r));
    let fire!: () => void;
    const deadline = new Promise<void>((r) => (fire = r));
    SHARDS_DEADLINE.of = (of) => (of === "flush" ? deadline : undefined);
    let answered = false;
    const seen: boolean[] = [];
    hooks[DIRECTORY_ALARM_HOOK] = (_m, shard) => shard === 1;
    hooks[DIRECTORY_DELIVER_HOOK] = async (m, shard) => {
      if (shard !== 3 || !m.batch.some((b) => b.msg.t === "mUp" && b.msg.u === w.user)) return;
      seen.push(!answered);
      arrived();
      await hold;
    };
    try {
      try {
        const accepting = req("/organization/accept-invitation", w.token, { invitationId: w.inv }).then((r) => ((answered = true), r));
        // H holds the flush's delivery: the accept waits on it, until the test's deadline fails the send.
        await reached;
        expect(answered).toBe(false);
        fire();
        const accepted = await accepting;
        expect(accepted.status, accepted.text).toBe(200);
        expect(seen).toEqual([true]);
        const [row] = await sql(1, `SELECT "error" FROM "_ember_auth_queue" WHERE "target" = 3 ORDER BY "seq" LIMIT 1`);
        expect(row?.error).toBe("no answer before the test's deadline");
      } finally {
        release();
        delete hooks[DIRECTORY_DELIVER_HOOK];
        delete SHARDS_DEADLINE.of;
      }
      // H answers again; O's rows for H are still queued (no alarm of O's ran), delivered here (H dedupes what the
      // released delivery applied), and the list on H has the org.
      const rows = await sql(1, `SELECT "seq", "msg" FROM "_ember_auth_queue" WHERE "target" = 3 ORDER BY "seq"`);
      expect(rows.length).toBeGreaterThan(0);
      await raw(3).deliver({ source: 1, batch: rows.map((r) => ({ seq: Number(r.seq), msg: JSON.parse(String(r.msg)) })) });
      const mine = await req("/organization/list", w.token);
      expect((mine.json as Array<{ id: string }>).map((o) => o.id)).toEqual([w.org]);
    } finally {
      delete hooks[DIRECTORY_ALARM_HOOK];
    }
  });
});

describe("D-96: organizationLimit under concurrent creates at N = 4 (Re-check B M-B1)", () => {
  const OWN = "__emberOwn";
  const remoteHooks = globalThis as unknown as Record<symbol, ((m: { args: Record<string, unknown> }, shard?: number) => unknown) | undefined>;
  /**
   * U, a member of one organization (on shard 1 at N = 4, U homed on 3), sends three creates at once: their statuses,
   * sorted, and U's organizations after. At N = 4 every read of U's rows on 1 waits until each create either sent one
   * or waits for the user's lock (the test's deadline, which never comes, reports each wait): without the lock, all
   * three would have read before any inserted.
   */
  async function burst(sharded: boolean) {
    const req = (path: string, token: string | null, body?: unknown) =>
      new Client().req(`/api/auth${path}`, { headers: { ...(sharded ? { "x-auth": "shards" } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) }, ...(body !== undefined ? { body } : {}) });
    const email = async (d: number) => (sharded ? emailAt(d) : `${rnd()}@org-refs.test`);
    const owner = (await req("/sign-up/email", null, { email: await email(1), password: PASSWORD, name: "Owner" })).json.token as string;
    const org = await req("/organization/create", owner, { name: "A", slug: `a-${rnd()}` });
    expect(org.status, org.text).toBe(200);
    const mail = await email(3);
    const inv = await req("/organization/invite-member", owner, { email: mail, role: "member", organizationId: org.json.id });
    const up = await req("/sign-up/email", null, { email: mail, password: PASSWORD, name: "U" });
    const token = up.json.token as string;
    expect((await req("/organization/accept-invitation", token, { invitationId: inv.json.id })).status).toBe(200);
    const seen = { reads: 0, waits: 0 };
    let open!: () => void;
    const gate = new Promise<void>((r) => (open = r));
    const count = () => void (seen.reads + seen.waits === 3 && open());
    if (sharded) {
      remoteHooks[SHARDS_REMOTE_HOOK] = async (m, shard) => {
        if (shard !== 1 || !(OWN in m.args)) return;
        seen.reads++;
        count();
        await gate;
      };
      SHARDS_DEADLINE.of = (of) => (of === "lock" ? (seen.waits++, count(), new Promise<never>(() => {})) : undefined);
    }
    try {
      const statuses = (await Promise.all([0, 1, 2].map((i) => req("/organization/create", token, { name: `C${i}`, slug: `c${i}-${rnd()}` })))).map((r) => r.status);
      const list = await req("/organization/list", token);
      return { statuses: statuses.sort(), orgs: (list.json as unknown[]).length, waited: sharded ? seen.waits : 2 };
    } finally {
      delete remoteHooks[SHARDS_REMOTE_HOOK];
      delete SHARDS_DEADLINE.of;
    }
  }

  // Margin: no wall-clock wait; each `it` is a dozen requests on each topology (≈ 0.5 s locally).
  it.each([
    [1, [403, 403, 403]],
    [2, [200, 403, 403]],
    [3, [200, 200, 403]],
  ])("limit %i, U already in one organization on another shard: three creates at once answer as at N = 1", async (limit, statuses) => {
    ORG_LIMIT.n = limit;
    try {
      const one = await burst(false);
      expect(one).toEqual({ statuses, orgs: statuses.filter((s) => s === 200).length + 1, waited: 2 });
      expect(await burst(true)).toEqual(one);
    } finally {
      delete ORG_LIMIT.n;
    }
  });
});
