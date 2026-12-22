/**
 * #217 c5a2 (docs/design/auth-sharding.md §6.3, D-c18): the user's meta row on its home H (`uver`, the 30-day delete
 * tombstone) and the member-user copy on O fed by `uver`, on two shards (O = 0 holds the organization, H = 1 is the
 * invitee's home), real Better Auth on Ember's adapter and router (`directory-harness.ts`):
 *
 * - every write path bumps `uver` once and queues the copy's columns, nothing else, to O; the write's own scope arms
 *   H's alarm due now (the HTTP handler, `api()`, the adapter in a request, a remote write from another shard, the
 *   delete), and that due alarm alone delivers it; a delivery that queues (O's `refDel` answering a row it no longer
 *   references) arms O's own alarm (seeded: no arming, caught);
 * - a row H sends between its `refAdd` answer and O's commit is kept with the registration in flight and reaches the
 *   copy; a registration whose user is deleted meanwhile leaves no field on O; one that never gets an answer is cleared
 *   after 60 s on O's clock, armed by the delivery that filled it;
 * - an older `uver` never overwrites a newer one, a duplicate delivery changes nothing;
 * - the delete strips the user's fields from every `userRow` still queued, and a batch already in flight when it does
 *   still ends with nothing on O;
 * - the meta tombstone is stamped from H's clock in the delete's transaction and kept 30 days; `refAdd` answers
 *   `deleted` before and after it is gone (RC22), after it as a user H has no trace of (#235), refused the same way;
 * - seeded code bugs (SQL rewritten), each caught.
 */
import { organization } from "better-auth/plugins";
import { describe, expect, it } from "vitest";
import { shardOf } from "../../src/routing.ts";
import { COPY_FIELDS, META_TOMBSTONE_MS, REF_TABLES, REGISTRATION_MS, unknownUserOf, USER_TOMBSTONE_MS } from "../../src/shards/refs.ts";
import { cluster, ORIGIN, pluginsConfig, type Cluster } from "./directory-harness.ts";

const O = 0;
const H = 1;
const PASSWORD = "password-1234";
const DAY = 86_400_000;

const cookieOf = (h: Headers) =>
  h
    .getSetCookie()
    .map((s) => s.split(";")[0])
    .join("; ");
const post = (path: string, body: unknown, headers?: Headers) =>
  new Request(`${ORIGIN}/api/auth${path}`, { method: "POST", headers: { "content-type": "application/json", origin: ORIGIN, ...(headers ? { cookie: headers.get("cookie")! } : {}) }, body: JSON.stringify(body) });

type ClusterOptions = NonNullable<Parameters<typeof cluster>[1]>;

/** Owner and organization on O, the invitee homed on H and invited (as `shard-refs.test.ts`). */
async function world(o: Omit<ClusterOptions, "config"> = {}) {
  const base = pluginsConfig();
  const config = pluginsConfig({
    user: { deleteUser: { enabled: true } },
    plugins: [...(base.plugins ?? []).filter((p) => p.id !== "organization"), organization({ async sendInvitationEmail() {}, teams: { enabled: true } })],
  });
  const c = await cluster(2, { router: {}, config, ...o });
  const sign = async (i: number, email: string) => {
    const r = await c.call(i, "signUpEmail", { body: { email, password: PASSWORD, name: email.split("@")[0] }, returnHeaders: true });
    return { id: (r.response.user as { id: string }).id, headers: new Headers({ cookie: cookieOf(r.headers) }) };
  };
  const owner = await sign(O, "owner@example.com");
  const invitee = await sign(H, "invitee@example.com");
  expect([shardOf(owner.id, 2), shardOf(invitee.id, 2)]).toEqual([O, H]);
  const org = (await c.call(O, "createOrganization", { body: { name: "o", slug: "org-o" }, headers: owner.headers })) as { id: string };
  const invitation = (await c.call(O, "createInvitation", { body: { email: "invitee@example.com", role: "member", organizationId: org.id }, headers: owner.headers })) as { id: string };
  const accept = () => c.handle(O, post("/organization/accept-invitation", { invitationId: invitation.id }, invitee.headers));
  return { c, sign, owner, invitee, org, invitation, accept };
}
type World = Awaited<ReturnType<typeof world>>;

const peek = (c: Cluster, s: number, q: string, ...p: unknown[]) => c.shards[s]!.store.peek(q, ...(p as never[]));
const meta = (w: World) => peek(w.c, H, `SELECT "uver", "deleted", "deletedAt" FROM "_ember_auth_user_meta" WHERE "userId" = ?`, w.invitee.id)[0];
const uverOf = (w: World) => Number(meta(w)!.uver);
/** O's copy of the invitee: its row and `uver`, or null. */
const copyOf = (w: World) => {
  const r = peek(w.c, O, `SELECT "row", "uver" FROM "_ember_auth_member_users" WHERE "id" = ?`, w.invitee.id)[0];
  return r ? { row: JSON.parse(String(r.row)) as Record<string, unknown>, uver: Number(r.uver) } : null;
};
/** The invitee's row on H, the copy's columns only (as the feed reads it). */
const homeRow = (w: World) => peek(w.c, H, `SELECT ${COPY_FIELDS.map((f) => `"${f}"`).join(", ")} FROM "user" WHERE "id" = ?`, w.invitee.id)[0];
/** The messages queued on `from` for `to`, parsed. */
const queued = (c: Cluster, from: number, to: number) => peek(c, from, `SELECT "msg" FROM "_ember_auth_queue" WHERE "target" = ? ORDER BY "seq"`, to).map((r) => JSON.parse(String(r.msg)) as Record<string, unknown>);
const userRows = (w: World) => queued(w.c, H, O).filter((m) => m.t === "userRow");
/** Shard `s`'s alarm is due now (the write or delivery that queued armed it). */
const dueNow = (c: Cluster, s: number) => c.shards[s]!.alarmAt !== null && c.shards[s]!.alarmAt! <= c.now(s);
/** Runs shard `s`'s alarm alone (as workerd would, once due). */
const alarmOf = async (c: Cluster, s: number) => {
  c.shards[s]!.alarmAt = null;
  await c.shards[s]!.dir.alarm();
};
/** Every value stored on O that holds the invitee's fields (copy, registrations, registrations in flight). */
const fieldsOnO = (w: World) => [
  ...peek(w.c, O, `SELECT "row" FROM "_ember_auth_member_users" WHERE "id" = ?`, w.invitee.id),
  ...peek(w.c, O, `SELECT "row" FROM "_ember_auth_ref_pending" WHERE "userId" = ?`, w.invitee.id),
  ...peek(w.c, O, `SELECT "row" FROM "_ember_auth_ref_inflight" WHERE "userId" = ? AND "row" IS NOT NULL`, w.invitee.id),
];
/** The seed that makes every scope end and delivery see nothing queued (c5a1's arming seed, review B m3). */
const noArming = { mutateSql: (q: string) => (q === `SELECT "seq" FROM sqlite_sequence WHERE "name" = ?` ? `SELECT 0 AS "seq" WHERE ? IS NOT NULL` : q) };

/** The invitee a member of O, every alarm run, its copy at H's `uver`. */
async function member(o: Omit<ClusterOptions, "config"> = {}) {
  const w = await world(o);
  expect((await w.accept()).status).toBe(200);
  await w.c.alarms({ all: true });
  expect(copyOf(w)).toEqual({ row: homeRow(w), uver: uverOf(w) });
  return w;
}

/** The write paths of a user row on H (each changes one column). */
const PATHS: Array<[string, (w: World) => Promise<void>]> = [
  ["HTTP /update-user", async (w) => expect((await w.c.handle(H, post("/update-user", { name: "via-http" }, w.invitee.headers))).status).toBe(200)],
  ["api() updateUser", async (w) => void (await w.c.call(H, "updateUser", { body: { name: "via-api" }, headers: w.invitee.headers }))],
  ["a plugin's column through HTTP (username: a directory key)", async (w) => expect((await w.c.handle(H, post("/update-user", { username: "invitee_u" }, w.invitee.headers))).status).toBe(200)],
  [
    "the adapter in a request (role: no column of the copy)",
    async (w) => {
      const ctx = await w.c.shards[H]!.auth.$context;
      await w.c.inRequest(H, [], async (s) => expect((await s.router!.inRequest(() => ctx.adapter.update({ model: "user", where: [{ field: "id", value: w.invitee.id }], update: { role: "admin" } }))).failure).toBeNull());
    },
  ],
  [
    // `Auth.lookupSession` runs Better Auth's session read in the router's scope alone (`#routed`, no directory scope):
    // an app hook there that writes the user (a `lastSeenAt` on refresh) is this write. The Node harness has no
    // `lookupSession`; this is the scope it gives (review A m1 on #392).
    "the adapter in the router's scope alone (a session lookup's hook)",
    async (w) => {
      const ctx = await w.c.shards[H]!.auth.$context;
      expect((await w.c.shards[H]!.router!.inRequest(() => ctx.adapter.update({ model: "user", where: [{ field: "id", value: w.invitee.id }], update: { name: "via-lookup" } }))).failure).toBeNull();
    },
  ],
  [
    "a remote write from O (Auth.remote: H's own scope)",
    async (w) => {
      const ctx = await w.c.shards[O]!.auth.$context;
      const at = w.c.log.length;
      expect((await w.c.shards[O]!.router!.inRequest(() => ctx.adapter.update({ model: "user", where: [{ field: "id", value: w.invitee.id }], update: { name: "via-remote" } }))).failure).toBeNull();
      expect(w.c.log.slice(at).filter((l) => l.op === "remote").map((l) => l.to)).toEqual([H]);
    },
  ],
];

describe("c5a2: uver on every write path, and the copy's feed (§6.3, D-c18)", () => {
  it("sign-up writes uver 1; the copy starts at the refAdd answer's uver", async () => {
    const w = await world();
    expect(meta(w)).toEqual({ uver: 1, deleted: 0, deletedAt: null });
    expect((await w.accept()).status).toBe(200);
    expect(copyOf(w)).toEqual({ row: homeRow(w), uver: 1 });
  });

  for (const [name, write] of PATHS) {
    it(`${name}: uver + 1, the copy's columns queued to O and armed by the write's scope; the due alarm alone delivers them`, async () => {
      const w = await member();
      expect(dueNow(w.c, H)).toBe(false);
      const before = uverOf(w);
      await write(w);
      expect(uverOf(w)).toBe(before + 1);
      const rows = userRows(w);
      expect(rows).toEqual([{ t: "userRow", u: w.invitee.id, uver: before + 1, row: homeRow(w) }]);
      // Nothing beyond the copy's columns leaves H (c5a1-6): not `role`, not a plugin's column, not an app field.
      expect(Object.keys(rows[0]!.row as object).sort()).toEqual([...COPY_FIELDS].sort());
      expect(dueNow(w.c, H)).toBe(true);
      await w.c.alarms();
      expect(userRows(w)).toEqual([]);
      expect(copyOf(w)).toEqual({ row: homeRow(w), uver: before + 1 });
    });
  }

  it("a user delete in the router's scope alone: userDeleted armed by the write's own scope; O ends with nothing", async () => {
    const w = await member();
    const ctx = await w.c.shards[H]!.auth.$context;
    expect((await w.c.shards[H]!.router!.inRequest(() => ctx.adapter.delete({ model: "user", where: [{ field: "id", value: w.invitee.id }] }))).failure).toBeNull();
    expect(queued(w.c, H, O).filter((m) => m.t !== "release")).toEqual([{ t: "userDeleted", u: w.invitee.id }]);
    expect(dueNow(w.c, H)).toBe(true);
    await w.c.alarms();
    expect(fieldsOnO(w)).toEqual([]);
  });

  it("seeded (a write outside a transaction that sets no key runs with no scope): its userRow is queued and not armed, caught", async () => {
    const w = await member({ router: { seeded: "unscoped-write" } });
    await PATHS.find(([name]) => name.startsWith("the adapter in the router's scope alone"))![1](w);
    expect(userRows(w)).toHaveLength(1);
    expect(dueNow(w.c, H)).toBe(false);
    await w.c.alarms();
    expect(userRows(w)).toHaveLength(1);
    expect(copyOf(w)!.row.name).toBe("invitee");
  });

  // c2-19 (docs/design/auth-sharding.md): a slice that adds a kind checks that every receiver knows it. At N > 1 every
  // Auth shard runs the same code with its references (`apply`), so each knows c5a1's and c5a2's kinds; an unknown
  // kind still fails at the receiver, loudly, and its pair's mark does not move (review A on #392).
  it("c2-19: every Auth shard knows refDel, userDeleted and userRow; an unknown kind still fails loudly, its mark unmoved", async () => {
    const w = await world();
    const stranger = "s".repeat(32);
    for (const i of [O, H]) {
      const dir = w.c.shards[i]!.dir;
      const source = 1 - i;
      const known = [
        { t: "userRow", u: stranger, uver: 3 },
        { t: "userDeleted", u: stranger },
        { t: "refDel", u: stranger, o: source, v: 1 },
      ];
      for (const [k, msg] of known.entries()) expect(await dir.deliver({ source, batch: [{ seq: 1000 + k, msg }] }), `${i} ${msg.t}`).toBe(1000 + k);
      await expect(dir.deliver({ source, batch: [{ seq: 2000, msg: { t: "fromTheFuture" } }] })).rejects.toThrow(`auth: unknown queue message "fromTheFuture"`);
      expect(peek(w.c, i, `SELECT "seq" FROM "_ember_auth_queue_in" WHERE "source" = ?`, source)).toEqual([{ seq: 1002 }]);
    }
  });

  it("the refAdd answer carries the copy's columns and the uver, nothing else", async () => {
    const w = await world();
    const a = await w.c.shards[H]!.refs.refAdd({ userId: w.invitee.id, o: O, v: 1 });
    expect(a).toEqual({ user: homeRow(w), uver: 1 });
  });

  it("a user homed on O and referenced there: its copy follows the update in the same transaction, nothing queued", async () => {
    const w = await member();
    const local = await w.sign(O, "local@example.com");
    await w.c.call(O, "addMember", { body: { userId: local.id, organizationId: w.org.id, role: "member" } });
    expect((await w.c.handle(O, post("/update-user", { name: "renamed-local" }, local.headers))).status).toBe(200);
    const copy = peek(w.c, O, `SELECT "row", "uver" FROM "_ember_auth_member_users" WHERE "id" = ?`, local.id)[0]!;
    expect({ name: JSON.parse(String(copy.row)).name, uver: copy.uver }).toEqual({ name: "renamed-local", uver: 2 });
    expect(queued(w.c, O, H).filter((m) => m.t === "userRow")).toEqual([]);
  });

  it("the delete: uver + 1, the meta tombstone, userDeleted flushed to O before it answers (#404, D-100); O ends with nothing, no alarm run", async () => {
    const w = await member();
    const before = uverOf(w);
    expect((await w.c.handle(H, post("/delete-user", { password: PASSWORD }, w.invitee.headers))).status).toBe(200);
    expect(meta(w)).toMatchObject({ uver: before + 1, deleted: 1 });
    expect(queued(w.c, H, O).filter((m) => m.t !== "release")).toEqual([]);
    expect(fieldsOnO(w)).toEqual([]);
    expect(peek(w.c, O, `SELECT 1 FROM "member" WHERE "userId" = ?`, w.invitee.id)).toEqual([]);
  });

  it("an older uver never overwrites a newer one; a duplicate delivery changes nothing", async () => {
    const w = await member();
    const k = uverOf(w);
    const dir = w.c.shards[O]!.dir;
    const row = (name: string) => ({ ...homeRow(w), name });
    // A source of its own (7), so H's real pair keeps its marks.
    const batch = (seq: number, uver: number, name: string) => [{ seq, msg: { t: "userRow", u: w.invitee.id, uver, row: row(name) } }];
    expect(await dir.deliver({ source: 7, batch: batch(1, k + 2, "newer") })).toBe(1);
    expect(copyOf(w)).toEqual({ row: row("newer"), uver: k + 2 });
    expect(await dir.deliver({ source: 7, batch: batch(2, k + 1, "older") })).toBe(2);
    expect(copyOf(w)).toEqual({ row: row("newer"), uver: k + 2 });
    // The same sequence number again (a re-send after a lost acknowledgement), whatever it carries.
    expect(await dir.deliver({ source: 7, batch: batch(2, k + 9, "duplicate") })).toBe(2);
    expect(copyOf(w)).toEqual({ row: row("newer"), uver: k + 2 });
  });

  it("seeded (O applies a row without the uver check): the older row overwrites the newer, caught", async () => {
    const w = await member({ mutateSql: (q) => q.replace(`WHERE "id" = ? AND "uver" < ?`, `WHERE "id" = ? AND ? IS NOT NULL`) });
    const k = uverOf(w);
    const dir = w.c.shards[O]!.dir;
    await dir.deliver({ source: 7, batch: [{ seq: 1, msg: { t: "userRow", u: w.invitee.id, uver: k + 2, row: { ...homeRow(w), name: "newer" } } }] });
    await dir.deliver({ source: 7, batch: [{ seq: 2, msg: { t: "userRow", u: w.invitee.id, uver: k + 1, row: { ...homeRow(w), name: "older" } } }] });
    expect(copyOf(w)!.row.name).toBe("older");
  });

  it("seeded (no uver bump on update): the row reaches O with its old uver and is dropped there, caught", async () => {
    const w = await member({ mutateTrigger: (s) => (s.startsWith(`CREATE TRIGGER "_ember_auth_refs_user_u"`) ? s.replace(/^(CREATE TRIGGER "_ember_auth_refs_user_u" AFTER UPDATE ON "user" BEGIN )INSERT INTO "_ember_auth_user_meta"[^;]*; /, "$1") : s) });
    await PATHS[0]![1](w);
    await w.c.alarms();
    expect(copyOf(w)!.row.name).toBe("invitee");
  });

  it("seeded (the feed sends a column beyond the copy's, role): caught by the column check", async () => {
    const w = await member({ mutateTrigger: (s) => (s.startsWith(`CREATE TRIGGER "_ember_auth_refs_user_u"`) ? s.replace(`'row', json_object(`, `'row', json_object('role', NEW."role", `) : s) });
    await PATHS[0]![1](w);
    expect(Object.keys(userRows(w)[0]!.row as object).sort()).not.toEqual([...COPY_FIELDS].sort());
  });

  it("seeded (the write's scope end sees nothing queued): an update's userRow is not armed, caught", async () => {
    const w = await member(noArming);
    await PATHS[0]![1](w);
    expect(userRows(w)).toHaveLength(1);
    expect(dueNow(w.c, H)).toBe(false);
  });
});

/** The invitee's registration answered by H, but its answer lost on the way back: H lists O, O holds nothing. */
async function lostAnswer(o: Omit<ClusterOptions, "config"> = {}) {
  const w = await world(o);
  w.c.fault = (call) => (call.op === "refAdd" ? "lose-answer" : undefined);
  const res = await w.accept();
  expect(res.status).toBe(503);
  w.c.fault = () => undefined;
  await w.c.alarms({ all: true });
  expect(peek(w.c, H, `SELECT "shard", "live" FROM "_ember_auth_refs" WHERE "userId" = ?`, w.invitee.id)).toEqual([{ shard: O, live: 1 }]);
  // The registration's row in flight is gone with its (failed) answer.
  expect(peek(w.c, O, `SELECT COUNT(*) AS n FROM "_ember_auth_ref_inflight"`)).toEqual([{ n: 0 }]);
  return w;
}

describe("c5a2: O answers a row it does not reference with refDel, armed by the delivery", () => {
  it("H lists O for a registration that never committed: H's next update reaches O, which answers refDel and arms its own alarm; H then drops O; a later accept registers again", async () => {
    const w = await lostAnswer();
    expect((await w.c.handle(H, post("/update-user", { name: "renamed" }, w.invitee.headers))).status).toBe(200);
    await alarmOf(w.c, H);
    expect(fieldsOnO(w)).toEqual([]);
    expect(queued(w.c, O, H)).toMatchObject([{ t: "refDel", u: w.invitee.id, o: O }]);
    expect(dueNow(w.c, O)).toBe(true);
    await w.c.alarms();
    expect(peek(w.c, H, `SELECT "live" FROM "_ember_auth_refs" WHERE "userId" = ?`, w.invitee.id)).toEqual([{ live: 0 }]);
    expect((await w.accept()).status).toBe(200);
    expect(copyOf(w)).toEqual({ row: homeRow(w), uver: uverOf(w) });
  });

  it("seeded (the delivery arms nothing): the refDel waits for a later alarm, caught", async () => {
    const w = await lostAnswer(noArming);
    expect((await w.c.handle(H, post("/update-user", { name: "renamed" }, w.invitee.headers))).status).toBe(200);
    await alarmOf(w.c, H);
    expect(queued(w.c, O, H)).toMatchObject([{ t: "refDel" }]);
    expect(dueNow(w.c, O)).toBe(false);
  });
});

/** Runs `between` once, after H answered the first `refAdd` and before O receives the answer. */
const betweenAnswerAndCommit = (w: World, between: () => Promise<void>) => {
  let done = false;
  w.c.after = (call) => {
    if (call.op !== "refAdd" || done) return undefined;
    done = true;
    return between();
  };
};

describe("c5a2: the registration in flight (§6.3 step 2)", () => {
  it("an update H sends between its answer and O's commit is kept with the registration and reaches the copy", async () => {
    const w = await world();
    let kept: unknown[] = [];
    betweenAnswerAndCommit(w, async () => {
      expect((await w.c.handle(H, post("/update-user", { name: "later" }, w.invitee.headers))).status).toBe(200);
      await alarmOf(w.c, H);
      kept = peek(w.c, O, `SELECT json_extract("row", '$.name') AS name, "uver" FROM "_ember_auth_ref_inflight" WHERE "userId" = ?`, w.invitee.id);
    });
    expect((await w.accept()).status).toBe(200);
    expect(kept).toEqual([{ name: "later", uver: 2 }]);
    expect(copyOf(w)).toEqual({ row: homeRow(w), uver: 2 });
    expect(peek(w.c, O, `SELECT COUNT(*) AS n FROM "_ember_auth_ref_inflight"`)).toEqual([{ n: 0 }]);
  });

  it("seeded (O drops a row while its registration is in flight: model R's pending-add-drops-row): the copy stays stale, caught", async () => {
    const w = await world({ mutateSql: (q) => q.replace(`UPDATE "_ember_auth_ref_inflight" SET "row" = ?, "rep" = ?, "uver" = ? WHERE "userId" = ? AND "uver" < ?`, `UPDATE "_ember_auth_ref_inflight" SET "row" = ?, "rep" = ?, "uver" = ? WHERE "userId" = ? AND "uver" < ? AND 0`) });
    betweenAnswerAndCommit(w, async () => {
      expect((await w.c.handle(H, post("/update-user", { name: "later" }, w.invitee.headers))).status).toBe(200);
      await alarmOf(w.c, H);
    });
    expect((await w.accept()).status).toBe(200);
    expect(copyOf(w)).toMatchObject({ row: { name: "invitee" }, uver: 1 });
    expect(uverOf(w)).toBe(2);
  });

  for (const seeded of [false, true]) {
    it(`${seeded ? "seeded (userDeleted leaves the registrations in flight): caught, the deleted user's fields stay on O" : "a user deleted while its registration is in flight: userDeleted clears the row kept there, the answer then finds the tombstone; no field of the user stays on O"}`, async () => {
      const w = await world(seeded ? { mutateSql: (q) => (q === `DELETE FROM "_ember_auth_ref_inflight" WHERE "userId" = ?` ? `DELETE FROM "_ember_auth_ref_inflight" WHERE "userId" = ? AND 0` : q) } : {});
      let after: unknown[] = [];
      betweenAnswerAndCommit(w, async () => {
        expect((await w.c.handle(H, post("/update-user", { name: "secret-name" }, w.invitee.headers))).status).toBe(200);
        await alarmOf(w.c, H);
        expect(fieldsOnO(w)).toHaveLength(1);
        expect((await w.c.handle(H, post("/delete-user", { password: PASSWORD }, w.invitee.headers))).status).toBe(200);
        await alarmOf(w.c, H);
        after = fieldsOnO(w);
      });
      const res = await w.accept();
      if (seeded) return void expect(after).toHaveLength(1);
      expect(after).toEqual([]);
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ code: "USER_NOT_FOUND" });
      expect(fieldsOnO(w)).toEqual([]);
      expect(peek(w.c, O, `SELECT COUNT(*) AS n FROM "_ember_auth_ref_inflight"`)).toEqual([{ n: 0 }]);
      expect(peek(w.c, O, `SELECT "status" FROM "invitation" WHERE "id" = ?`, w.invitation.id)).toEqual([{ status: "pending" }]);
    });
  }

  for (const seeded of [false, true]) {
    it(`${seeded ? "seeded (the retention does not count the registrations in flight): the delivery arms nothing for it, caught" : "a registration that never gets its answer (O crashed): its row in flight goes 60 s after it on O's clock, armed by the delivery that filled it"}`, async () => {
      const w = await world(seeded ? { mutateSql: (q) => q.replace(` UNION ALL SELECT MIN("at") + ${REGISTRATION_MS} FROM "_ember_auth_ref_inflight"`, "") } : {});
      await w.c.alarms({ all: true });
      // Nothing due on O within the window (its next alarm, if any, is a later retention or the daily audit).
      const prior = w.c.shards[O]!.alarmAt;
      expect(prior === null || prior > w.c.now(O) + 2 * REGISTRATION_MS).toBe(true);
      let armedAt: number | null = null;
      let at = 0;
      betweenAnswerAndCommit(w, async () => {
        expect((await w.c.handle(H, post("/update-user", { name: "kept" }, w.invitee.headers))).status).toBe(200);
        await alarmOf(w.c, H);
        at = Number(peek(w.c, O, `SELECT "at" FROM "_ember_auth_ref_inflight" WHERE "userId" = ?`, w.invitee.id)[0]!.at);
        armedAt = w.c.shards[O]!.alarmAt;
        w.c.crash(O);
      });
      expect((await w.accept().catch((e: unknown) => e)) instanceof Error).toBe(true);
      if (seeded) return void expect(armedAt).not.toBe(at + REGISTRATION_MS);
      expect(armedAt).toBe(at + REGISTRATION_MS);
      await w.c.restart(O);
      expect(fieldsOnO(w)).toHaveLength(1);
      // O's clock frozen at each instant, so no pause of the runner moves it (review A m2 on #392): kept at the 60 s
      // mark exactly, gone 1 ms after it.
      w.c.clock.at[O] = at + REGISTRATION_MS;
      await alarmOf(w.c, O);
      expect(fieldsOnO(w)).toHaveLength(1);
      w.c.clock.at[O] = at + REGISTRATION_MS + 1;
      await alarmOf(w.c, O);
      expect(fieldsOnO(w)).toEqual([]);
    });
  }
});

describe("c5a2: the delete strips the queued rows (privacy)", () => {
  it("the strip finds a user's queued rows by its index, not by a scan of the queue", async () => {
    const w = await world();
    // The trigger's own statement, as SQLite stores it, with OLD's id bound.
    const trigger = String(peek(w.c, H, `SELECT "sql" FROM sqlite_master WHERE "name" = '_ember_auth_refs_user_d'`)[0]!.sql);
    const strip = trigger.match(/UPDATE "_ember_auth_queue" SET [^;]*/)![0].replaceAll(`OLD."id"`, "?");
    const plan = peek(w.c, H, `EXPLAIN QUERY PLAN ${strip}`, "x", "x");
    expect(plan.map((r) => r.detail)).toEqual(["SEARCH _ember_auth_queue USING INDEX _ember_auth_refs_queued_rows (<expr>=?)"]);
  });

  for (const seeded of [false, true]) {
    it(`${seeded ? "seeded (no strip): caught, H's queue keeps the deleted user's fields while O is down" : "with O down, H's queue keeps no field of a deleted user: its queued rows lose them, userDeleted follows"}`, async () => {
      const w = await member(seeded ? { mutateTrigger: (s) => s.replace(/UPDATE "_ember_auth_queue" SET "msg" = json_object\('t', 'userRow'[^;]*; /, "") } : {});
      w.c.crash(O);
      expect((await w.c.handle(H, post("/update-user", { name: "secret-name" }, w.invitee.headers))).status).toBe(200);
      expect((await w.c.handle(H, post("/delete-user", { password: PASSWORD }, w.invitee.headers))).status).toBe(200);
      // (With the release of the invitee's email when its directory shard is O.)
      const msgs = queued(w.c, H, O).filter((m) => m.t !== "release");
      if (seeded) return void expect(JSON.stringify(msgs)).toContain("secret-name");
      expect(msgs).toEqual([{ t: "userRow", u: w.invitee.id, uver: 2 }, { t: "userDeleted", u: w.invitee.id }]);
      await w.c.restart(O);
      w.c.clock.skew[H] = 60_000;
      await w.c.alarms({ all: true });
      expect(fieldsOnO(w)).toEqual([]);
      expect(queued(w.c, H, O)).toEqual([]);
    });
  }

  // Mira r4898984252: the strip rewrites rows in place, which moves no sequence, so no scope or delivery arms anything
  // for it. Nothing needs arming: a rewritten row keeps its `next_at`, armed by the scope that queued it (or by the
  // alarm that backed it off). Here the delete queues no `userDeleted` (O's reference is already dead), so the stripped
  // row is delivered by the update's own arming alone. Seeded without the scopes' arming: it stays queued, caught.
  for (const seeded of [false, true]) {
    it(`${seeded ? "seeded (no scope arms what it queued): the stripped row stays queued, caught" : "a strip that queues nothing (O's reference already dead) leaves the row's due time armed: the due alarms alone deliver it, and O drops it"}`, async () => {
      const w = await member(seeded ? noArming : {});
      expect((await w.c.handle(H, post("/update-user", { name: "stripped" }, w.invitee.headers))).status).toBe(200);
      const memberId = w.c.shards[O]!.store.peek(`SELECT "id" FROM "member" WHERE "userId" = ?`, w.invitee.id)[0]!.id;
      const remove = await w.c.handle(O, post("/organization/remove-member", { memberIdOrEmail: memberId, organizationId: w.org.id }, w.owner.headers));
      expect(remove.status).toBe(200);
      await alarmOf(w.c, O);
      expect(peek(w.c, H, `SELECT "live" FROM "_ember_auth_refs" WHERE "userId" = ? AND "shard" = ?`, w.invitee.id, O)).toEqual([{ live: 0 }]);
      const due = peek(w.c, H, `SELECT MIN("next_at") AS "at" FROM "_ember_auth_queue" WHERE "target" = ?`, O)[0]!.at;
      expect((await w.c.handle(H, post("/delete-user", { password: PASSWORD }, w.invitee.headers))).status).toBe(200);
      expect(queued(w.c, H, O).filter((m) => m.t !== "release")).toEqual([{ t: "userRow", u: w.invitee.id, uver: uverOf(w) - 1 }]);
      expect(peek(w.c, H, `SELECT MIN("next_at") AS "at" FROM "_ember_auth_queue" WHERE "target" = ?`, O)[0]!.at).toBe(due);
      await w.c.alarms();
      if (seeded) return void expect(queued(w.c, H, O).filter((m) => m.t === "userRow")).toHaveLength(1);
      expect(queued(w.c, H, O)).toEqual([]);
      expect(fieldsOnO(w)).toEqual([]);
    });
  }

  it("a batch already in flight when the delete strips the queue (userRow sent, then the strip, then userDeleted) still ends with nothing on O", async () => {
    const w = await member();
    expect((await w.c.handle(H, post("/update-user", { name: "in-flight" }, w.invitee.headers))).status).toBe(200);
    let held = false;
    w.c.hold = (call) => {
      if (call.op !== "deliver" || call.from !== H || held) return undefined;
      held = true;
      return (async () => {
        expect(JSON.stringify(call.arg)).toContain("in-flight");
        expect((await w.c.handle(H, post("/delete-user", { password: PASSWORD }, w.invitee.headers))).status).toBe(200);
        expect(JSON.stringify(queued(w.c, H, O))).not.toContain("in-flight");
      })();
    };
    await alarmOf(w.c, H);
    // #404: the delete's flush delivered userDeleted while that batch was held; the batch, delivered after it, brings
    // nothing back (the tombstone and the pair's sequence).
    expect(copyOf(w)).toBeNull();
    await w.c.alarms();
    expect(fieldsOnO(w)).toEqual([]);
    expect(queued(w.c, H, O)).toEqual([]);
  });
});

describe("c5a2: the meta tombstone (D-c18)", () => {
  // Review A on #392: an operator path (an import with `forceAllowId`, a restored export) can write a deleted user's id
  // again. The meta row is an upsert, so the re-insert continues from the tombstone's `uver` (never 1 again), and no
  // row numbered before the delete can win over the new one anywhere. The import's path here (the adapter, its id kept).
  for (const seeded of [false, true]) {
    it(`${seeded ? "seeded (an insert restarts the meta row at uver 1): the re-inserted user goes back below the delete's uver, caught" : "a deleted user's id inserted again within 30 days continues from the tombstone's uver, never from 1; refAdd answers it"}`, async () => {
      const w = await member(seeded ? { mutateTrigger: (t) => (t.startsWith(`CREATE TRIGGER "_ember_auth_refs_user_i"`) ? t.replace(`"uver" = "uver" + 1`, `"uver" = 1`) : t) } : {});
      const k = uverOf(w);
      const row = peek(w.c, H, `SELECT "name", "email" FROM "user" WHERE "id" = ?`, w.invitee.id)[0]!;
      expect((await w.c.handle(H, post("/delete-user", { password: PASSWORD }, w.invitee.headers))).status).toBe(200);
      expect(meta(w)).toMatchObject({ uver: k + 1, deleted: 1 });
      await w.c.alarms({ all: true });
      await w.c.inRequest(H, [], async (s) =>
        (await s.auth.$context).adapter.create({
          model: "user",
          data: { id: w.invitee.id, name: String(row.name), email: String(row.email), emailVerified: false, createdAt: new Date(), updatedAt: new Date() },
          forceAllowId: true,
        }),
      );
      if (seeded) return void expect(uverOf(w)).toBeLessThan(k + 1);
      expect(meta(w)).toEqual({ uver: k + 2, deleted: 0, deletedAt: null });
      expect(await w.c.shards[H]!.refs.refAdd({ userId: w.invitee.id, o: O, v: 99 })).toEqual({ user: homeRow(w), uver: k + 2 });
    });
  }

  for (const seeded of [false, true]) {
    it(`${seeded ? "seeded (the delete's path does not stamp it): caught, unstamped" : "stamped from H's clock (not SQLite's) in the delete's transaction, kept 30 days on that clock; refAdd answers deleted before and after it goes, and O refuses the user the same way (RC22)"}`, async () => {
      const w = await world(seeded ? { noStamp: true } : {});
      // H's clock 5 days ahead of SQLite's: a stamp from the trigger's clock would be 5 days off.
      w.c.clock.skew[H] = 5 * DAY;
      const t0 = w.c.now(H);
      expect((await w.c.handle(H, post("/delete-user", { password: PASSWORD }, w.invitee.headers))).status).toBe(200);
      const t1 = w.c.now(H);
      const stamp = meta(w)!.deletedAt;
      if (seeded) return void expect(stamp).toBeNull();
      expect(Number(stamp)).toBeGreaterThanOrEqual(t0);
      expect(Number(stamp)).toBeLessThanOrEqual(t1);
      const ask = () => w.c.shards[H]!.refs.refAdd({ userId: w.invitee.id, o: O, v: 50 });
      const refused = () => w.c.shards[O]!.refs.register(w.invitee.id).then(() => "registered", (e: { body?: { code?: string } }) => e.body?.code);
      expect(await ask()).toEqual({ deleted: true, gone: true });
      expect(await refused()).toBe("USER_NOT_FOUND");
      // H's clock frozen at each instant (no runner pause moves it): kept at the 30-day mark exactly, gone 1 ms after.
      w.c.clock.at[H] = Number(stamp) + META_TOMBSTONE_MS;
      await alarmOf(w.c, H);
      expect(meta(w)).toMatchObject({ deleted: 1 });
      w.c.clock.at[H] = Number(stamp) + META_TOMBSTONE_MS + 1;
      await alarmOf(w.c, H);
      expect(meta(w)).toBeUndefined();
      expect(await ask()).toEqual({ deleted: true, unknown: true });
      // Past O's own 10-minute tombstone, so the answer is H's.
      w.c.clock.at[O] = w.c.now(O) + USER_TOMBSTONE_MS + 1;
      await alarmOf(w.c, O);
      expect(await refused()).toBe("USER_NOT_FOUND");
      expect(peek(w.c, O, `SELECT 1 AS "x" FROM "${REF_TABLES.tombs}" WHERE "userId" = ?`, w.invitee.id)).toEqual([]);
    });
  }

  // Mira r4898984246: the adapter asks for the stamp before it deletes, and a shard whose refs do not exist yet answers
  // with an error (`worker.ts`'s `#ref()`), so the delete fails closed rather than skip the tombstone's stamp.
  for (const seeded of [false, true]) {
    it(`${seeded ? "seeded (a missing refs object answers no stamp, the old `?.`): caught, the user deleted with its tombstone unstamped" : "a delete while the shard's refs do not exist fails closed: the user, its meta row and H's queue unchanged"}`, async () => {
      const w = await world({ refsMissing: seeded ? "skip" : "throw" });
      const before = meta(w);
      const res = await w.c.handle(H, post("/delete-user", { password: PASSWORD }, w.invitee.headers));
      if (seeded) {
        expect(res.status).toBe(200);
        return void expect(meta(w)).toMatchObject({ deleted: 1, deletedAt: null });
      }
      expect(res.status).toBeGreaterThanOrEqual(500);
      expect(peek(w.c, H, `SELECT 1 AS "x" FROM "user" WHERE "id" = ?`, w.invitee.id)).toEqual([{ x: 1 }]);
      expect(meta(w)).toEqual(before);
      expect(queued(w.c, H, O).filter((m) => m.t === "userDeleted")).toEqual([]);
    });
  }

  it("a bare `deleted` (a home on the version before `gone` and `unknown`): a request's user is gone, a command's is not known yet (#235)", async () => {
    const w = await world();
    const o = w.c.shards[O]!.refs;
    const tomb = (id: string) => peek(w.c, O, `SELECT 1 AS "x" FROM "${REF_TABLES.tombs}" WHERE "userId" = ?`, id).length;
    const refused = async (id: string, command: boolean) => {
      const e: unknown = await o.register(id, command).then(() => null, (e: unknown) => e);
      expect(e).toMatchObject({ body: { code: "USER_NOT_FOUND" } });
      return [unknownUserOf(e), tomb(id)];
    };
    const [a, b, c, d] = ["1", "2", "3", "4"].map((x) => `e001${x.repeat(29)}`) as [string, string, string, string];
    const home = w.c.shards[H]!.refs;
    const answer = home.refAdd;
    home.refAdd = async () => ({ deleted: true });
    expect(await refused(a, false)).toEqual([undefined, 1]);
    expect(await refused(b, true)).toEqual([b, 0]);
    // A home that says so: the same for both.
    home.refAdd = async () => ({ deleted: true, gone: true });
    expect(await refused(c, true)).toEqual([undefined, 1]);
    home.refAdd = answer;
    expect(await refused(d, false)).toEqual([d, 0]);
  });

  it("a delete through another path (raw SQL: no adapter) is stamped by the next prune, so it is kept 30 days from then", async () => {
    const w = await world();
    await w.c.shards[H]!.store.tx(() => w.c.shards[H]!.store.sql.exec(`DELETE FROM "user" WHERE "id" = ?`, w.invitee.id));
    expect(meta(w)).toMatchObject({ deleted: 1, deletedAt: null });
    await alarmOf(w.c, H);
    expect(Number(meta(w)!.deletedAt)).toBeLessThanOrEqual(w.c.now(H));
  });
});
