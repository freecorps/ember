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
import { replicaJournalDDL } from "../../src/ddl.ts";
import { shardOf } from "../../src/routing.ts";
import { REF_TABLES } from "../../src/shards/refs.ts";
import { cluster, ORIGIN, pluginsConfig, type Cluster } from "./directory-harness.ts";

const O = 0;
const H = 1;
const PASSWORD = "password-1234";
const VAULT = "vault-secret-value";

const config = (() => {
  const base = pluginsConfig();
  return pluginsConfig({
    user: { deleteUser: { enabled: true }, additionalFields: { nickname: { type: "string", required: false }, vaultSecret: { type: "string", required: false } } },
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

async function world() {
  const rep = { columns: REP, version: spec.version };
  const c = await cluster(2, { router: {}, config, rep });
  const sign = async (i: number, email: string, extra: Record<string, unknown> = {}) => {
    const r = await c.call(i, "signUpEmail", { body: { email, password: PASSWORD, name: email.split("@")[0], ...extra }, returnHeaders: true });
    return { id: (r.response.user as { id: string }).id, headers: new Headers({ cookie: cookieOf(r.headers) }) };
  };
  const owner = await sign(O, "owner@example.com");
  const invitee = await sign(H, "invitee@example.com", { nickname: "nick", vaultSecret: VAULT });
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
    expect(Object.keys(repOf(c, invitee.id)).sort()).toEqual(REP);
    expect(repOf(c, invitee.id)).toMatchObject({ nickname: "nick", email: "invitee@example.com" });
    expect(JSON.stringify(copyOf(c, invitee.id))).not.toContain(VAULT);
    // H's answer to a registration (what O's copy was made from).
    const a = await c.shards[H]!.refs.refAdd({ userId: invitee.id, o: O, v: 1e9 }) as { rep?: Record<string, unknown> };
    expect(Object.keys(a.rep ?? {}).sort()).toEqual(REP);
    expect(JSON.stringify(a)).not.toContain(VAULT);
    // A profile change: one userRow to O, carrying the spec's fields; O's copy takes them and journals the user.
    // (The first boot's backfill: queued by one alarm, delivered by the next.)
    await c.alarms({ all: true, rounds: 3 });
    expect(userRows(c, invitee.id)).toEqual([]);
    const before = journal(c, O).length;
    await c.call(H, "updateUser", { body: { nickname: "nick2" }, headers: invitee.headers });
    const sent = userRows(c, invitee.id);
    expect(sent.length).toBe(1);
    expect(Object.keys(sent[0]!.rep).sort()).toEqual(REP);
    expect(JSON.stringify(sent)).not.toContain(VAULT);
    await c.alarms({ all: true, rounds: 2 });
    expect(repOf(c, invitee.id)).toMatchObject({ nickname: "nick2" });
    expect(journal(c, O).slice(before)).toEqual([{ model: "user", row_id: invitee.id, event: "upsert" }]);
    // H is not the organization's home: it journals nothing for its user.
    expect(journal(c, H)).toEqual([]);
  });

  it("a change outside the spec changes no rep and journals nothing at O", async () => {
    const { c, invitee } = await world();
    await c.alarms({ all: true, rounds: 2 });
    const [rep, before] = [copyOf(c, invitee.id)!.rep, journal(c, O).length];
    c.shards[H]!.store.db.exec(`UPDATE "user" SET "vaultSecret" = 'vault-2' WHERE "id" = '${invitee.id}'`);
    expect(JSON.stringify(userRows(c, invitee.id))).not.toContain("vault-2");
    await c.alarms({ all: true, rounds: 2 });
    expect(copyOf(c, invitee.id)!.rep).toBe(rep);
    expect(journal(c, O).length).toBe(before);
  });

  it("a delete strips rep from the userRows still queued, with the row", async () => {
    const { c, invitee } = await world();
    await c.alarms({ all: true, rounds: 2 });
    await c.call(H, "updateUser", { body: { nickname: "nick3" }, headers: invitee.headers });
    expect(userRows(c, invitee.id)[0]).toHaveProperty("rep");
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
    await c.alarms({ all: true, rounds: 3 });
    expect(Object.keys(repOf(c, invitee.id)).sort()).toEqual(rep.columns);
  });
});
