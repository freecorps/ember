/**
 * #217 c5b2, D-94: what of a user leaves its home H for an organization's home O, on two shards with real Better Auth
 * (`directory-harness.ts`), organization replication on, a visible app field (`nickname`) and a hidden one
 * (`vaultSecret`, `ember.hiddenUserFields`):
 *
 * - the member-user copy's `rep` is exactly the replica spec's user fields: the `refAdd` answer, every `userRow`, the
 *   copy itself; the hidden field never leaves H;
 * - O's replica journal hears of the user from the copy alone (H journals nothing for it); a change of a field outside
 *   the spec changes no `rep` and journals nothing;
 * - a delete strips `rep` from the rows still queued, with the row;
 * - a fingerprint change (a restart with other columns) brings the new `rep` to O through the alarm's backfill.
 *
 * The backfill's batches, crash and pacing: `shard-rep-backfill.test.ts`.
 */
import { organization } from "better-auth/plugins";
import { describe, expect, it } from "vitest";
import { authReplicaSpec } from "../../src/codegen.ts";
import { replicaJournalDDL, userJournalDDL } from "../../src/ddl.ts";
import { shardOf } from "../../src/routing.ts";
import { REF_TABLES, repSpecOf } from "../../src/shards/refs.ts";
import { cluster, ORIGIN, pluginsConfig, type Cluster, type RouterOptions } from "./directory-harness.ts";

const O = 0;
const H = 1;
const PASSWORD = "password-1234";
const VAULT = "vault-secret-value";
const SECRET = "returned-false-value";

const config = (() => {
  const base = pluginsConfig();
  return pluginsConfig({
    user: { deleteUser: { enabled: true }, additionalFields: { nickname: { type: "string", required: false }, vaultSecret: { type: "string", required: false }, secretNote: { type: "string", required: false, returned: false } } },
    plugins: [...(base.plugins ?? []).filter((p) => p.id !== "organization"), organization({ async sendInvitationEmail() {} })],
    ember: { hiddenUserFields: ["vaultSecret"], replicate: { organization: true } },
  } as never);
})();
const spec = authReplicaSpec(config, { project: "acme" })!;
const userSpec = spec.tables.find((t) => t.model === "user")!;
const columnsOf = (fields: Record<string, { column: string }>) => Object.values(fields).map((c) => c.column).sort();
const REP = columnsOf(userSpec.columns);

const cookieOf = (h: Headers) => h.getSetCookie().map((s) => s.split(";")[0]).join("; ");
const post = (path: string, body: unknown, headers?: Headers) =>
  new Request(`${ORIGIN}/api/auth${path}`, { method: "POST", headers: { "content-type": "application/json", origin: ORIGIN, ...(headers ? { cookie: headers.get("cookie")! } : {}) }, body: JSON.stringify(body) });

const CURRENT = repSpecOf(spec);
type Rep = { columns: readonly string[] | null; version: string };

async function world(rep: Rep = { ...CURRENT }, router: RouterOptions = {}) {
  const c = await cluster(2, { router, config, rep });
  const sign = async (i: number, email: string, extra: Record<string, unknown> = {}) => {
    const r = await c.call(i, "signUpEmail", { body: { email, password: PASSWORD, name: email.split("@")[0], ...extra }, returnHeaders: true });
    return { id: (r.response.user as { id: string }).id, headers: new Headers({ cookie: cookieOf(r.headers) }) };
  };
  const owner = await sign(O, "owner@example.com");
  const invitee = await sign(H, "invitee@example.com", { nickname: "nick", vaultSecret: VAULT, secretNote: SECRET });
  expect([shardOf(owner.id, 2), shardOf(invitee.id, 2)]).toEqual([O, H]);
  const org = (await c.call(O, "createOrganization", { body: { name: "o", slug: "org-o" }, headers: owner.headers })) as { id: string };
  await c.call(O, "setActiveOrganization", { body: { organizationId: org.id }, headers: owner.headers });
  const invitation = (await c.call(O, "createInvitation", { body: { email: "invitee@example.com", role: "member", organizationId: org.id }, headers: owner.headers })) as { id: string };
  // The replica journal, as the Auth DO's boot installs it at N > 1 (the user's rows from the copy).
  for (const s of c.shards) for (const stmt of replicaJournalDDL(s.auth.options, REF_TABLES.copy)) s.store.sql.exec(stmt);
  const res = await c.handle(O, post("/organization/accept-invitation", { invitationId: invitation.id }, invitee.headers));
  expect(res.status, await res.clone().text()).toBe(200);
  return { c, rep, owner, invitee, org };
}

const copyOf = (c: Cluster, id: string) => c.shards[O]!.store.peek(`SELECT "row", "rep" FROM "${REF_TABLES.copy}" WHERE "id" = ?`, id)[0];
const repOf = (c: Cluster, id: string) => JSON.parse(String(copyOf(c, id)!.rep)) as Record<string, unknown>;
const userRows = (c: Cluster, id: string) =>
  c.shards[H]!.store.peek(`SELECT "msg" FROM "_ember_auth_queue" WHERE json_extract("msg", '$.t') = 'userRow' AND json_extract("msg", '$.u') = ?`, id).map((r) => JSON.parse(String(r.msg)) as Record<string, any>);
const journal = (c: Cluster, s: number) => c.shards[s]!.store.peek(`SELECT "model", "row_id", "event" FROM "_ember_replica_journal" WHERE "model" = 'user'`);

describe("D-94: the member-user copy's rep (#217 c5b2)", () => {
  // Margin: no timer is waited on; each `it` signs up two users (password hashing) and runs a few alarms, ~1 s.
  it("exactly the spec's user fields leave H: in the registration's answer, the copy and each userRow; the hidden field never", async () => {
    const { c, invitee } = await world();
    expect(REP).toContain("nickname");
    expect(REP).not.toContain("vaultSecret");
    expect(REP).not.toContain("secretNote");
    expect(c.shards[H]!.store.peek(`SELECT "secretNote" FROM "user" WHERE "id" = ?`, invitee.id)).toEqual([{ secretNote: SECRET }]);
    expect(Object.keys(repOf(c, invitee.id)).sort()).toEqual(REP);
    expect(repOf(c, invitee.id)).toMatchObject({ nickname: "nick", email: "invitee@example.com" });
    for (const hidden of [VAULT, SECRET]) expect(JSON.stringify(copyOf(c, invitee.id))).not.toContain(hidden);
    // H's answer to a registration (what O's copy was made from).
    const a = await c.shards[H]!.refs.refAdd({ userId: invitee.id, o: O, v: 1e9 }) as { rep?: Record<string, unknown> };
    expect(Object.keys(a.rep ?? {}).sort()).toEqual(REP);
    for (const hidden of [VAULT, SECRET]) expect(JSON.stringify(a)).not.toContain(hidden);
    // A profile change: one userRow to O, carrying the spec's fields; O's copy takes them and journals the user.
    // (The first boot's backfill: queued by one alarm, delivered by the next.)
    await c.alarms({ all: true, rounds: 3 });
    expect(userRows(c, invitee.id)).toEqual([]);
    const before = journal(c, O).length;
    await c.call(H, "updateUser", { body: { nickname: "nick2" }, headers: invitee.headers });
    const sent = userRows(c, invitee.id);
    expect(sent.length).toBe(1);
    expect(Object.keys(sent[0]!.rep).sort()).toEqual(REP);
    for (const hidden of [VAULT, SECRET]) expect(JSON.stringify(sent)).not.toContain(hidden);
    await c.alarms({ all: true, rounds: 2 });
    expect(repOf(c, invitee.id)).toMatchObject({ nickname: "nick2" });
    expect(journal(c, O).slice(before)).toEqual([{ model: "user", row_id: invitee.id, event: "upsert" }]);
    // H is not the organization's home: it journals nothing for its user.
    expect(journal(c, H)).toEqual([]);
  });

  it("a change outside the spec: the field never travels, and rep moves by the spec's own fields alone", async () => {
    const { c, invitee } = await world();
    await c.alarms({ all: true, rounds: 2 });
    const [before, j] = [repOf(c, invitee.id), journal(c, O).length];
    // Better Auth's write path (the user table's triggers: the `uver` bump, the userRow). Its update also sets
    // `updatedAt`, a spec field: O's copy takes that change alone and journals the user once.
    await c.call(H, "updateUser", { body: { vaultSecret: "vault-2" }, headers: invitee.headers });
    expect(c.shards[H]!.store.peek(`SELECT "vaultSecret" FROM "user" WHERE "id" = ?`, invitee.id)).toEqual([{ vaultSecret: "vault-2" }]);
    expect(userRows(c, invitee.id).length).toBe(1);
    expect(JSON.stringify(userRows(c, invitee.id))).not.toContain("vault-2");
    await c.alarms({ all: true, rounds: 2 });
    const after = repOf(c, invitee.id);
    expect(Object.keys(after).filter((k) => after[k] !== before[k])).toEqual(["updatedAt"]);
    expect(journal(c, O).length).toBe(j + 1);
    // A write of the field alone (a statement: Better Auth's update always sets `updatedAt`) runs the same triggers: a
    // userRow at a newer `uver` whose `rep` is unchanged, so O's copy journals nothing.
    const [rep, j2] = [copyOf(c, invitee.id)!.rep, journal(c, O).length];
    c.shards[H]!.store.db.exec(`UPDATE "user" SET "vaultSecret" = 'vault-3' WHERE "id" = '${invitee.id}'`);
    const raw = userRows(c, invitee.id);
    expect(raw.length).toBe(1);
    expect(raw[0]!.rep).toEqual(JSON.parse(String(rep)));
    expect(JSON.stringify(raw)).not.toContain("vault-3");
    await c.alarms({ all: true, rounds: 2 });
    expect(copyOf(c, invitee.id)!.rep).toBe(rep);
    expect(journal(c, O).length).toBe(j2);
  });

  it("a delete strips rep from the userRows still queued (O unreachable), with the row", async () => {
    const { c, invitee } = await world();
    await c.alarms({ all: true, rounds: 2 });
    await c.call(H, "updateUser", { body: { nickname: "nick3" }, headers: invitee.headers });
    expect(userRows(c, invitee.id)[0]).toHaveProperty("rep");
    // O unreachable: the delete's flush (#404) fails, and its rows stay queued.
    c.down.add(O);
    const res = await c.handle(H, post("/delete-user", { password: PASSWORD }, invitee.headers));
    expect(res.status, await res.clone().text()).toBe(200);
    expect(userRows(c, invitee.id)).toEqual([{ t: "userRow", u: invitee.id, uver: expect.any(Number) }]);
  });

  it("a fingerprint change: after a restart with other columns, the alarm's backfill brings the new rep to O", async () => {
    const { c, rep, invitee } = await world();
    await c.alarms({ all: true, rounds: 2 });
    rep.columns = REP.filter((x) => x !== "nickname");
    rep.version = `${spec.version}-without-nickname`;
    await c.restart(H);
    await c.restart(O);
    // The boots recorded the change only: O's copy is as it was until the alarms run.
    expect(Object.keys(repOf(c, invitee.id)).sort()).toEqual(REP);
    // Only the alarms the change armed (no `all`): H's backfill batch, then its queue's delivery to O.
    expect(c.shards[H]!.alarmAt).not.toBeNull();
    await c.alarms({ rounds: 3 });
    expect(Object.keys(repOf(c, invitee.id)).sort()).toEqual(rep.columns);
  });

  it("the backfill changes the replicated row only (re-check C M-1): uver bumped once, no users.sync, no journal row; a real update meanwhile syncs once", async () => {
    const syncs: string[] = [];
    const { c, rep, invitee } = await world(undefined, { onUserChange: (_s, event, u) => void syncs.push(`${event}:${String(u.id)}`) });
    await c.alarms({ all: true, rounds: 2 });
    // The user journal (the boot installs it with profile sync on): what its recovery would send as `users.sync`. This
    // harness's hook leaves its rows (the runtime's deletes them): only the rows written from here on are looked at.
    for (const stmt of userJournalDDL(c.shards[H]!.auth.options)) c.shards[H]!.store.sql.exec(stmt);
    const mark = Number(c.shards[H]!.store.peek(`SELECT COALESCE(MAX("seq"), 0) AS "s" FROM "_ember_user_journal"`)[0]!.s);
    const userJournal = () => c.shards[H]!.store.peek(`SELECT "event" FROM "_ember_user_journal" WHERE "user_id" = ? AND "seq" > ?`, invitee.id, mark);
    const uver = (s: number) => Number(c.shards[s]!.store.peek(`SELECT "uver" FROM "${s === H ? "_ember_auth_user_meta" : REF_TABLES.copy}" WHERE "${s === H ? "userId" : "id"}" = ?`, invitee.id)[0]!.uver);
    const before = uver(H);
    expect(uver(O)).toBe(before);
    Object.assign(rep, { columns: REP.filter((x) => x !== "nickname"), version: `${spec.version}-without-nickname` });
    await c.restart(H);
    await c.restart(O);
    // The backfill is recorded, not run: a real update now journals and syncs once, as any update does.
    syncs.length = 0;
    await c.call(H, "updateUser", { body: { name: "renamed" }, headers: invitee.headers });
    expect(syncs).toEqual([`update:${invitee.id}`]);
    expect(userJournal()).toEqual([{ event: "update" }]);
    await c.alarms({ rounds: 3 });
    // The backfill bumped `uver` once more and reached O's copy (the userRow feed), and left the profile sync alone.
    expect([uver(H), uver(O)]).toEqual([before + 2, before + 2]);
    expect(Object.keys(repOf(c, invitee.id)).sort()).toEqual(rep.columns);
    expect(repOf(c, invitee.id)).toMatchObject({ name: "renamed" });
    expect(syncs).toEqual([`update:${invitee.id}`]);
    expect(userJournal()).toEqual([{ event: "update" }]);
  });
});

/**
 * What O's replica reader builds an org's user rows from (`replicaUser`): `stale` makes its snapshot wait and its
 * member events ask for one (runtime `test/replication.test.ts`). On b67bc3b6 these were null (no user row in the
 * snapshot, so the end-of-resync delete dropped the org shard's) or a doc short of the new field.
 */
const atO = (c: Cluster, ...ids: string[]) => ids.map((id) => c.shards[O]!.refs.replicaUser(id));
async function restart(c: Cluster, rep: Rep, to: Rep) {
  Object.assign(rep, to);
  await c.restart(H);
  await c.restart(O);
}

describe("right after a spec change, O's reader waits for D-94's backfill (review A M1)", () => {
  // Margin: as above, ~1 s each; only the alarms the boots armed run (no `all`), no clock.
  const OFF: Rep = { columns: null, version: "off" };
  const nickless = REP.filter((x) => x !== "nickname");
  const NICKLESS: Rep = { columns: nickless, version: `user:${nickless.join(",")}` };
  const keysOf = (r: unknown) => Object.keys(r as object).sort();

  it("user replication turned on: the member homed on H is stale until its copy is current; the one homed on O never", async () => {
    const { c, rep, owner, invitee } = await world({ ...OFF });
    await restart(c, rep, CURRENT);
    const [own, inv] = atO(c, owner.id, invitee.id);
    expect(keysOf(own)).toEqual(REP);
    expect(inv).toBe("stale");
    await c.alarms({ rounds: 4 });
    expect(atO(c, invitee.id)[0]).toMatchObject({ nickname: "nick", email: "invitee@example.com" });
  });

  it("turned off and on again: the off backfill cleared O's copies, so the member is stale (not missing) until the on one", async () => {
    const { c, rep, invitee } = await world();
    await c.alarms({ all: true, rounds: 3 });
    await restart(c, rep, OFF);
    await c.alarms({ rounds: 4 });
    expect(copyOf(c, invitee.id)!.rep).toBeNull();
    await restart(c, rep, CURRENT);
    expect(atO(c, invitee.id)).toEqual(["stale"]);
    await c.alarms({ rounds: 4 });
    expect(keysOf(atO(c, invitee.id)[0])).toEqual(REP);
  });

  it("a user field added: the member is stale until its copy has the field (never a doc without it)", async () => {
    const { c, rep, invitee } = await world({ ...NICKLESS });
    await c.alarms({ all: true, rounds: 3 });
    expect(keysOf(atO(c, invitee.id)[0])).toEqual(nickless);
    await restart(c, rep, CURRENT);
    expect(atO(c, invitee.id)).toEqual(["stale"]);
    await c.alarms({ rounds: 4 });
    expect(atO(c, invitee.id)[0]).toMatchObject({ nickname: "nick" });
  });

  it("skew (re-check B M-1): H backfills on the new spec while O runs the old one; O serves its own fields, then the new one", async () => {
    const { c, rep, invitee } = await world({ ...NICKLESS });
    await c.alarms({ all: true, rounds: 3 });
    Object.assign(rep, CURRENT);
    await c.restart(H);
    // H's backfill reaches O, which still runs the old spec: stored, and O's own fields served meanwhile.
    await c.alarms({ rounds: 4 });
    expect(keysOf(atO(c, invitee.id)[0])).toEqual(nickless);
    await c.restart(O);
    expect(atO(c, invitee.id)[0]).toMatchObject({ nickname: "nick" });
  });

  it("D-95's fallback: a member homed on O is read from O's own user row, with or without its copy", async () => {
    const { c, owner } = await world();
    await c.alarms({ all: true, rounds: 3 });
    c.shards[O]!.store.db.exec(`DELETE FROM "${REF_TABLES.copy}" WHERE "id" = '${owner.id}'`);
    expect(atO(c, owner.id)[0]).toMatchObject({ email: "owner@example.com" });
  });
});
