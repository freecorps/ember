/**
 * #217 c3a (docs/design/auth-sharding.md §4.1, §4.2, §18 c3a row as amended by D-76): the adapter's router.
 *
 * - the owner rule for every clause the organization plugin issues (§6.9: row ids, `membershipKey`, `incrementOne`),
 *   each asserted to its shard, and `AuthNotRoutable` for each unlisted kind of clause;
 * - the adapter suite's disabled list at N = 2 (`adapter-suite-disabled.ts`), pinned;
 * - on two in-process Auth shards (`directory-harness.ts` with the router): an `IN` split, remote reads and writes,
 *   accept-invitation's deferred session write and its injected failure (`AuthPartialCommit`), the membership mirror's
 *   gap until c5b, hook locality (the profile sync on the user's home, once), RB3-3 (a remote write's key reserved by
 *   the committing shard), and the seeded bugs each of those tests catches.
 */
import { initGetDefaultFieldName, initGetFieldName } from "@better-auth/core/db/adapter";
import { getAuthTables } from "better-auth/db";
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { shardOf, taggedRandom } from "../../src/routing.ts";
import { classify, type AdapterOp, type Clause, type FieldNames, type OpArgs } from "../../src/shards/router.ts";
import { DISABLED_BY_KIND, KINDS } from "./adapter-suite-disabled.ts";
import { cluster, pluginsConfig, type Cluster, type RouterOptions, type Shard } from "./directory-harness.ts";

const PASSWORD = "password-1234";

const ctxOf = async (s: Shard) =>
  (await s.auth.$context) as unknown as {
    options: Parameters<typeof getAuthTables>[0];
    adapter: Record<AdapterOp, (o: Record<string, unknown>) => Promise<unknown>>;
  };

/** The factory's field names for the cluster's options (what the adapter hands the router). */
async function namesOf(s: Shard): Promise<FieldNames> {
  const schema = getAuthTables((await ctxOf(s)).options);
  const logical = initGetDefaultFieldName({ schema, usePlural: false });
  const physical = initGetFieldName({ schema, usePlural: false });
  return {
    logical: (model, field) => logical({ model, field }),
    physical: (model, field) => physical({ model, field }),
    has: (model, field) => {
      try {
        return logical({ model, field }) === field;
      } catch {
        return false;
      }
    },
  };
}

const eq = (field: string, value: unknown): Clause => ({ field, value, operator: "eq", connector: "AND" });
const op = (o: AdapterOp, model: string, where: Clause[], extra: Partial<OpArgs> = {}) => ({ o, args: { model, modelKey: model, where, ...extra } as OpArgs });

describe("the owner rule (§4.1) for every clause of the organization plugin (§6.9)", async () => {
  const N = 4;
  const c = await cluster(N, { router: {}, withReferences: false });
  const names = await namesOf(c.shards[0]!);
  const at = (s: number) => taggedRandom(s); // a tagged id of shard s (bucket s < N)
  const H = 1; // the user's home
  const O = 2; // the organization's
  const user = at(H);
  const org = at(O);
  const team = at(O);
  const where = (o: AdapterOp, model: string, w: Clause[], extra?: Partial<OpArgs>) => classify(N, o, op(o, model, w, extra).args, names, c.keys);

  it.each([
    // [endpoint, op, model, clauses, expected]
    ["update, get-full-organization", "findOne", "organization", [eq("id", org)], { t: "shard", shard: O }],
    ["update, delete", "update", "organization", [eq("id", org)], { t: "shard", shard: O }],
    ["update, set-active, leave, has-permission", "findOne", "member", [eq("userId", user), eq("organizationId", org)], { t: "shard", shard: O }],
    ["delete, list-members", "findMany", "member", [eq("organizationId", org)], { t: "shard", shard: O }],
    ["leave, remove-member, update-member-role (own id)", "delete", "member", [eq("id", at(O))], { t: "shard", shard: O }],
    ["update-member-role (own id)", "update", "member", [eq("id", at(O))], { t: "shard", shard: O }],
    ["remove-member by email", "findOne", "member", [eq("organizationId", org), eq("userId", user)], { t: "shard", shard: O }],
    ["delete, list-invitations", "findMany", "invitation", [eq("organizationId", org)], { t: "shard", shard: O }],
    ["invite-member", "findMany", "invitation", [eq("email", "a@b.c"), eq("organizationId", org), eq("status", "pending")], { t: "shard", shard: O }],
    ["accept, reject, cancel, get-invitation (own id)", "findOne", "invitation", [eq("id", at(O))], { t: "shard", shard: O }],
    ["accept-invitation, updateInvitation (own id)", "update", "invitation", [eq("id", at(O))], { t: "shard", shard: O }],
    ["list-teams, leave", "findMany", "team", [eq("organizationId", org)], { t: "shard", shard: O }],
    ["update-team, remove-team (own id)", "update", "team", [eq("id", team)], { t: "shard", shard: O }],
    ["set-active-team", "findOne", "team", [eq("id", team), eq("organizationId", org)], { t: "shard", shard: O }],
    ["list-team-members, update-team", "findMany", "teamMember", [eq("teamId", team)], { t: "shard", shard: O }],
    ["add-team-member, remove-team-member", "findOne", "teamMember", [eq("teamId", team), eq("userId", user)], { t: "shard", shard: O }],
    ["add-team-member: incrementOne (own id)", "incrementOne", "team", [eq("id", team), { field: "memberCount", value: 5, operator: "lt", connector: "AND" }], { t: "shard", shard: O }],
    ["roles", "findMany", "organizationRole", [eq("organizationId", org)], { t: "shard", shard: O }],
    ["roles, has-permission (+ role, a derived key)", "findOne", "organizationRole", [eq("organizationId", org), eq("role", "admin")], { t: "shard", shard: O }],
    ["create-team", "create", "team", [], { t: "shard", shard: O }],
    ["accept-invitation: member create", "create", "member", [], { t: "shard", shard: O }],
    ["set-active, accept-invitation: updateSession (token)", "update", "session", [eq("token", at(H))], { t: "shard", shard: H }],
  ] as const)("%s: %s %s", (_endpoint, o, model, w, expected) => {
    const extra = o === "create" ? { data: model === "team" ? { id: team, organizationId: org, name: "T" } : { id: at(O), organizationId: org, userId: user, role: "member" } } : o === "update" ? { update: { name: "x" } } : {};
    expect(where(o, model, [...w], extra)).toMatchObject(expected);
  });

  it("add-team-member: teamMember where membershipKey is a derived key, local on O", () => {
    expect(where("findOne", "teamMember", [eq("membershipKey", `${team}:${user}`)])).toMatchObject({ t: "local" });
  });

  it("get-full-organization, list-members: user where id IN (…) is split by tag (the member-user copy is c5a's)", () => {
    const ids = [at(0), at(1), at(1), at(3)];
    const t = where("findMany", "user", [{ field: "id", value: ids, operator: "in", connector: "AND" }]);
    expect(t).toMatchObject({ t: "split", field: "id" });
    expect(t.t === "split" && Object.fromEntries(t.parts)).toEqual({ 0: [ids[0]], 1: [ids[1], ids[2]], 3: [ids[3]] });
  });

  it("check-slug, get-full-organization by slug: organization where slug is a directory key", () => {
    expect(where("findOne", "organization", [eq("slug", "acme")])).toMatchObject({ t: "directory", kind: "slug", key: "acme" });
  });

  it("invite-member, remove-member by email: user where email is a directory key", () => {
    expect(where("findOne", "user", [eq("email", "a@b.c")])).toMatchObject({ t: "directory", kind: "email", key: "a@b.c" });
  });

  it("list, list-user-teams: member and teamMember where userId go to the user's home (the mirror's, c5b)", () => {
    expect(where("findMany", "member", [eq("userId", user)])).toMatchObject({ t: "shard", shard: H, field: "mirror:userId" });
    expect(where("findMany", "teamMember", [eq("userId", user)])).toMatchObject({ t: "shard", shard: H, field: "mirror:userId" });
  });

  it("the rest of the owner rule: sessions, accounts, API keys and their expired sweep, SSO providers, partitioned models", () => {
    expect(where("findOne", "session", [eq("token", at(3))])).toMatchObject({ t: "shard", shard: 3 });
    expect(where("findMany", "session", [eq("userId", user)])).toMatchObject({ t: "shard", shard: H });
    expect(where("findMany", "account", [eq("userId", user)])).toMatchObject({ t: "shard", shard: H });
    expect(where("findMany", "account", [eq("providerId", "google"), eq("accountId", "sub-1")])).toMatchObject({ t: "directory", kind: "account" });
    expect(where("findOne", "apikey", [eq("referenceId", org)])).toMatchObject({ t: "shard", shard: O });
    expect(where("findOne", "ssoProvider", [eq("providerId", "corp")])).toMatchObject({ t: "directory", kind: "ssoProvider" });
    expect(where("findOne", "ssoProvider", [eq("organizationId", org)])).toMatchObject({ t: "shard", shard: O });
    expect(where("findOne", "verification", [eq("identifier", "x")])).toMatchObject({ t: "local" });
    expect(where("findMany", "jwks", [])).toMatchObject({ t: "local" });
    // An API key by its hash: the Worker routed the request to the key's suffix shard (§8), so it is local.
    expect(where("findOne", "apikey", [eq("key", "hashed-key")])).toMatchObject({ t: "local" });
    expect(where("findOne", "apikey", [eq("key", "hashed-key"), eq("referenceId", org)])).toMatchObject({ t: "shard", shard: O });
    // The api-key plugin's expired-key sweep (`deleteAllExpiredApiKeys`) cleans each shard's own part (§4.1, §8).
    const expired = [{ field: "expiresAt", value: new Date(), operator: "lt", connector: "AND" }, { field: "expiresAt", value: null, operator: "ne", connector: "AND" }] as Clause[];
    expect(where("deleteMany", "apikey", expired)).toMatchObject({ t: "local" });
    expect(where("findMany", "apikey", expired)).toMatchObject({ t: "refused", kind: "scan" });
    expect(where("deleteMany", "apikey", [...expired, eq("name", "k")])).toMatchObject({ t: "refused", kind: "scan" });
    expect(where("create", "user", [], { data: { id: user, email: "a@b.c" } })).toMatchObject({ t: "shard", shard: H });
    expect(where("create", "verification", [], { data: { id: "v", identifier: "x" } })).toMatchObject({ t: "local" });
  });
});

describe("AuthNotRoutable for each clause no rule answers (§4.1)", async () => {
  const N = 2;
  const c = await cluster(N, { router: {}, withReferences: false });
  const names = await namesOf(c.shards[0]!);
  const refusal = (o: AdapterOp, model: string, w: Clause[]) => classify(N, o, op(o, model, w).args, names, c.keys);

  it.each([
    ["scan", "findMany", "user", []],
    ["scan", "count", "session", []],
    ["scan", "findMany", "user", [{ field: "createdAt", value: new Date(), operator: "lt", connector: "AND" }]],
    ["scan", "deleteMany", "session", [{ field: "expiresAt", value: new Date(), operator: "lt", connector: "AND" }]],
    ["scan", "updateMany", "user", [eq("name", "x")]],
    ["scan", "findMany", "user", [{ field: "id", value: [taggedRandom(0)], operator: "not_in", connector: "AND" }]],
    ["scan", "findOne", "ssoProvider", [eq("userId", taggedRandom(1))]],
    ["or", "findMany", "user", [{ ...eq("id", taggedRandom(0)), connector: "OR" }, { ...eq("id", taggedRandom(1)), connector: "OR" }]],
    ["insensitive", "findOne", "user", [{ ...eq("email", "A@B.C"), mode: "insensitive" }]],
    ["invitation-email", "findMany", "invitation", [eq("email", "a@b.c")]],
  ] as const)("%s: %s %s", (kind, o, model, w) => {
    expect(refusal(o, model, [...w])).toMatchObject({ t: "refused", kind });
  });

  it("model: a model with none of the owner fields, read by another field than its id", () => {
    const n2: FieldNames = { ...names, has: (m, f) => m !== "custom" && names.has(m, f), logical: (m, f) => (m === "custom" ? f : names.logical(m, f)), physical: (m, f) => (m === "custom" ? f : names.physical(m, f)) };
    expect(classify(N, "findOne", op("findOne", "custom", [eq("label", "x")]).args, n2, c.keys)).toMatchObject({ t: "refused", kind: "model" });
    expect(classify(N, "findOne", op("findOne", "custom", [eq("id", taggedRandom(1))]).args, n2, c.keys)).toMatchObject({ t: "shard", shard: 1 });
  });

  it("each refusal reaches Better Auth's caller as AuthNotRoutable, through the routed adapter", async () => {
    const adapter = (await ctxOf(c.shards[0]!)).adapter;
    for (const [o, args] of [
      ["findMany", { model: "user", where: [] }],
      ["count", { model: "session", where: [] }],
      ["findMany", { model: "invitation", where: [{ field: "email", value: "a@b.c" }] }],
      ["findOne", { model: "user", where: [{ field: "email", value: "A@B.C", mode: "insensitive" }] }],
      ["findMany", { model: "user", where: [{ field: "id", value: taggedRandom(0), connector: "OR" }, { field: "id", value: taggedRandom(1), connector: "OR" }] }],
    ] as const) {
      await expect(adapter[o]!({ ...args })).rejects.toMatchObject({ name: "AuthNotRoutable" });
    }
  });

  it("serial-id: Auth shards refuse serial ids (D-c10), and a directory key written without its row id is refused", async () => {
    await expect(cluster(2, { router: {}, config: pluginsConfig({ advanced: { database: { generateId: "serial" } } }) })).rejects.toThrow(/D-c10/);
    await expect(c.shards[0]!.dir.prepareWrite("user", { email: "serial@example.com" })).rejects.toMatchObject({ name: "AuthNotRoutable", message: expect.stringContaining("without its row id") });
  });

  it("transaction-read: a read on another shard inside a transaction is refused, naming c3b, and nothing commits", async () => {
    const ctx = await c.shards[0]!.auth.$context;
    const other = taggedRandom(1);
    const err = await ctx.adapter
      .transaction(async (tx) => {
        await tx.create({ model: "verification", data: { identifier: "in-tx", value: "v", expiresAt: new Date(Date.now() + 60_000) } });
        await tx.findOne({ model: "user", where: [{ field: "id", value: other }] });
      })
      .catch((e: unknown) => e);
    expect(err).toMatchObject({ name: "AuthNotRoutable", message: expect.stringContaining("#217 c3b") });
    expect(c.shards[0]!.store.peek(`SELECT 1 FROM "verification" WHERE "identifier" = 'in-tx'`)).toEqual([]);
  });
});

describe("the adapter suite's disabled list at N = 2 (D-76 decision 2)", () => {
  it("is pinned: its exact contents, with a clause kind for every test", () => {
    const lines = Object.entries(DISABLED_BY_KIND)
      .flatMap(([suite, tests]) => Object.entries(tests).map(([name, kind]) => `${suite}\t${name}\t${kind}`))
      .sort();
    const counts: Record<string, number> = {};
    for (const l of lines) counts[l.split("\t")[2]!] = (counts[l.split("\t")[2]!] ?? 0) + 1;
    expect(counts).toEqual({ scan: 148, or: 21, model: 18, insensitive: 11, "serial-id": 101, "transaction-read": 6 });
    expect(lines.length).toBe(305);
    expect(Object.keys(counts).every((k) => k in KINDS)).toBe(true);
    expect(createHash("sha256").update(lines.join("\n")).digest("hex")).toBe("1549b1bed929eede9a31dd2d230bf3943b9d3f3e94132e9ad95cdddb0875c62f");
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Two shards, end to end.

const cookieOf = (h: Headers) => h.getSetCookie().map((s) => s.split(";")[0]).join("; ");

/** A user signed up on shard `i` (its home), with its session's cookie. */
async function signUp(c: Cluster, i: number, email: string) {
  const r = await c.call(i, "signUpEmail", { body: { email, password: PASSWORD, name: email.split("@")[0] }, returnHeaders: true });
  return { user: r.response.user as { id: string; email: string }, token: r.response.token as string, headers: new Headers({ cookie: cookieOf(r.headers) }) };
}

/** An organization created on shard `o` by a user homed there, and a user homed on `h` invited to it. */
async function orgAndInvitee(c: Cluster, o: number, h: number, tag: string) {
  const owner = await signUp(c, o, `owner-${tag}@example.com`);
  const org = (await c.call(o, "createOrganization", { body: { name: tag, slug: `org-${tag}` }, headers: owner.headers })) as { id: string };
  const invitee = await signUp(c, h, `invitee-${tag}@example.com`);
  const inv = (await c.call(o, "createInvitation", { body: { email: invitee.user.email, role: "member", organizationId: org.id }, headers: owner.headers })) as { id: string };
  return { owner, org, invitee, inv };
}

async function routerCluster(o: RouterOptions = {}) {
  return cluster(2, { router: o, withReferences: false });
}

describe("two Auth shards through the router", () => {
  it("an IN split reads each part on its shard and merges in input order (a seeded classifier that sends it all to the first owner is caught)", async () => {
    const check = async (c: Cluster) => {
      const a = await signUp(c, 0, `split-a-${Math.random()}@example.com`);
      const b = await signUp(c, 1, `split-b-${Math.random()}@example.com`);
      const adapter = (await ctxOf(c.shards[0]!)).adapter;
      const rows = (await c.inRequest(0, [], () => adapter.findMany({ model: "user", where: [{ field: "id", operator: "in", value: [b.user.id, a.user.id] }] }))) as Array<{ id: string }>;
      expect(rows.map((r) => r.id)).toEqual([b.user.id, a.user.id]);
      const counted = await c.inRequest(1, [], () => (ctxOf(c.shards[1]!).then((x) => x.adapter.count({ model: "user", where: [{ field: "id", operator: "in", value: [a.user.id, b.user.id] }] }))));
      expect(counted).toBe(2);
    };
    await check(await routerCluster());
    // Seeded bug: the IN split routes every part to the first value's owner.
    const firstOwner: RouterOptions["classify"] = (n, o, args, names, keys) => {
      const t = classify(n, o, args, names, keys);
      if (t.t !== "split") return t;
      const all = [...t.parts.values()].flat();
      return { ...t, parts: new Map([[shardOf(all[0], n), all]]) };
    };
    await expect(check(await routerCluster({ classify: firstOwner }))).rejects.toThrow();
  });

  it("an organization on O, a user on H: invite and accept from O; the session write to H is deferred past the commit", async () => {
    const c = await routerCluster();
    const { org, invitee, inv } = await orgAndInvitee(c, 0, 1, "accept");
    expect(shardOf(org.id, 2)).toBe(0);
    expect(shardOf(invitee.user.id, 2)).toBe(1);
    const before = c.log.length;
    const r = await c.call(0, "acceptInvitation", { body: { invitationId: inv.id }, headers: invitee.headers });
    expect(r.member).toMatchObject({ organizationId: org.id, userId: invitee.user.id });
    expect(c.shards[0]!.store.peek(`SELECT "userId" FROM "member" WHERE "organizationId" = ? AND "userId" = ?`, org.id, invitee.user.id)).toHaveLength(1);
    // The session (on H) names the organization: sent to H after O committed.
    expect(c.shards[1]!.store.peek(`SELECT "activeOrganizationId" FROM "session" WHERE "token" = ?`, invitee.token)).toEqual([{ activeOrganizationId: org.id }]);
    const remote = c.log.slice(before).filter((l) => l.op === "remote");
    expect(remote.map((l) => `${l.from}>${l.to} ${String(l.arg.op)} ${String((l.arg.args as { modelKey?: string }).modelKey)}`)).toContain("0>1 update session");
  });

  it("accept-invitation's deferred write fails after the commit: AuthPartialCommit, the member stays committed on O", async () => {
    const c = await routerCluster();
    const { org, invitee, inv } = await orgAndInvitee(c, 0, 1, "partial");
    c.fault = (call) => (call.op === "remote" && call.to === 1 && call.arg.op === "update" ? "loss" : undefined);
    const err = await c.call(0, "acceptInvitation", { body: { invitationId: inv.id }, headers: invitee.headers }).catch((e: unknown) => e);
    c.fault = () => undefined;
    expect(err).toMatchObject({ name: "AuthPartialCommit" });
    expect(c.shards[0]!.store.peek(`SELECT "role" FROM "member" WHERE "organizationId" = ? AND "userId" = ?`, org.id, invitee.user.id)).toEqual([{ role: "member" }]);
    expect(c.shards[1]!.store.peek(`SELECT "activeOrganizationId" FROM "session" WHERE "token" = ?`, invitee.token)).toEqual([{ activeOrganizationId: null }]);
    // Better Auth's catch put the invitation back to pending (crud-invites.mjs), outside the transaction that committed.
    expect(c.shards[0]!.store.peek(`SELECT "status" FROM "invitation" WHERE "id" = ?`, inv.id)).toEqual([{ status: "pending" }]);
  });

  it("until c5b: an org homed on another shard is missing from the user's list, and O refuses the user's list", async () => {
    const c = await routerCluster();
    const { org, invitee, inv } = await orgAndInvitee(c, 0, 1, "gap");
    await c.call(0, "acceptInvitation", { body: { invitationId: inv.id }, headers: invitee.headers });
    const own = (await c.call(1, "createOrganization", { body: { name: "own", slug: "org-gap-own" }, headers: invitee.headers })) as { id: string };
    // On H: member where userId is H's own rows, so the org on O (whose member row is on O) is missing.
    const listed = (await c.call(1, "listOrganizations", { headers: invitee.headers })) as Array<{ id: string }>;
    expect(listed.map((o) => o.id)).toEqual([own.id]);
    expect(listed.map((o) => o.id)).not.toContain(org.id);
    // On O: the user's mirror clause is refused (only H answers it until c5b).
    await expect(c.call(0, "listOrganizations", { headers: invitee.headers })).rejects.toMatchObject({ name: "AuthNotRoutable", message: expect.stringContaining("c5b") });
  });

  it("hook locality: the profile-sync journal row lands in the home's outbox exactly once, and nothing in the executing shard's (a seeded hook on every shard is caught)", async () => {
    await check(await routerCluster(hook()));
    await expect(check(await routerCluster({ ...hook(), hooksEverywhere: true }))).rejects.toThrow();
  });
});

/**
 * Hook locality's check: the runtime's hook (packages/runtime `auth-outbox.ts` `onUserChange`) writes an outbox row and
 * consumes the trigger's journal row on the shard that ran it; `hook()` does the same into `test_outbox`.
 */
let current: Cluster;
const hook = (): RouterOptions => ({
  onUserChange: (shard, event, user) => {
    const sql = current.shards[shard]!.store.sql;
    sql.exec(`INSERT INTO "test_outbox" ("event", "user_id", "name") VALUES (?, ?, ?)`, event, user.id, user.name);
    sql.exec(`DELETE FROM "_ember_user_journal" WHERE "seq" = (SELECT MIN("seq") FROM "_ember_user_journal" WHERE "user_id" = ? AND "event" = ?)`, user.id, event);
  },
});
async function check(c: Cluster) {
  current = c;
  const outbox = (shard: number) => c.shards[shard]!.store.peek(`SELECT "event", "user_id" AS "id", "name" FROM "test_outbox" ORDER BY "seq"`);
  const journal = (shard: number) => c.shards[shard]!.store.peek(`SELECT "event", "user_id" AS "id" FROM "_ember_user_journal" ORDER BY "seq"`);
  for (const shard of [0, 1]) c.shards[shard]!.store.sql.exec(`CREATE TABLE "test_outbox" ("seq" INTEGER PRIMARY KEY AUTOINCREMENT, "event" TEXT, "user_id" TEXT, "name" TEXT)`);
  const u = await signUp(c, 1, "sync@example.com");
  expect(outbox(1)).toEqual([{ event: "create", id: u.user.id, name: "sync" }]);
  // From shard 0: the session is read on H, the user's update is sent to H, whose trigger journals it and whose hook
  // turns it into one outbox row; shard 0's own hook (Better Auth's after-hook runs there) skips a user of H.
  await c.call(0, "updateUser", { body: { name: "Renamed" }, headers: u.headers });
  expect(outbox(1)).toEqual([
    { event: "create", id: u.user.id, name: "sync" },
    { event: "update", id: u.user.id, name: "Renamed" },
  ]);
  expect(journal(1)).toEqual([]);
  expect(outbox(0)).toEqual([]);
  expect(journal(0)).toEqual([]);
  expect(c.shards[1]!.store.peek(`SELECT "name" FROM "user" WHERE "id" = ?`, u.user.id)).toEqual([{ name: "Renamed" }]);
  expect(c.shards[0]!.store.peek(`SELECT 1 FROM "user" WHERE "id" = ?`, u.user.id)).toEqual([]);
}

describe("two Auth shards through the router (RB3-3)", () => {
  it("RB3-3: a remote write that sets a directory key is reserved by the committing shard (a seeded reserve that skips it is caught)", async () => {
    const check = async (c: Cluster) => {
      // The user on H = 1; the account's key (google, sub) has its directory shard on 0, not H.
      const u = await signUp(c, 1, `rb33-${Math.random()}@example.com`);
      let sub = "";
      for (let i = 0; ; i++) {
        sub = `google-sub-${i}`;
        if ((await c.dirOf("account", `google\u001f${sub}`)) === 0) break;
      }
      const adapter = (await ctxOf(c.shards[0]!)).adapter;
      // From shard 0, outside a transaction: the create goes to H, which reserves the key at D = 0, then commits.
      await c.inRequest(0, [], () => adapter.create({ model: "account", data: { providerId: "google", accountId: sub, userId: u.user.id, createdAt: new Date(), updatedAt: new Date() } }));
      expect(c.shards[1]!.store.peek(`SELECT "userId" FROM "account" WHERE "accountId" = ?`, sub)).toEqual([{ userId: u.user.id }]);
      expect(c.shards[0]!.store.peek(`SELECT 1 FROM "account" WHERE "accountId" = ?`, sub)).toEqual([]);
      expect(await c.entry("account", `google\u001f${sub}`)).toMatchObject({ home: 1 });
      // A second lookup from shard 0 finds it through the directory.
      const found = (await c.inRequest(0, [], () => adapter.findOne({ model: "account", where: [{ field: "providerId", value: "google" }, { field: "accountId", value: sub }] }))) as { userId: string } | null;
      expect(found?.userId).toBe(u.user.id);
    };
    await check(await routerCluster());
    // Seeded bug: the committing shard runs the write without reserving its keys.
    await expect(check(await routerCluster({ reserve: () => (_w, fn) => fn() }))).rejects.toThrow();
  });
});
