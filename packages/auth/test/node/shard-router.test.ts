/**
 * #217 c3a (docs/design/auth-sharding.md §4.1, §4.2, §18 c3a row as amended by D-76): the adapter's router.
 *
 * - the owner rule for every clause the organization plugin issues (§6.9: row ids, `membershipKey`, `incrementOne`),
 *   each asserted to its shard, and `AuthNotRoutable` for each unlisted kind of clause;
 * - the adapter suite's disabled list at N = 2 (`adapter-suite-disabled.ts`), pinned;
 * - on two in-process Auth shards (`directory-harness.ts` with the router): an `IN` split, remote reads and writes,
 *   accept-invitation's deferred session write and its injected failure (`AuthPartialCommit`), the membership mirror (#217 c5b1),
 *   hook locality (the profile sync on the user's home, once), RB3-3 (a remote write's key reserved by
 *   the committing shard), and the seeded bugs each of those tests catches.
 */
import { initGetDefaultFieldName, initGetFieldName } from "@better-auth/core/db/adapter";
import { getAuthTables } from "better-auth/db";
import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { importPlaceKey, place, shardOf, taggedRandom } from "../../src/routing.ts";
import { classify, type AdapterOp, type Clause, type FieldNames, type InnerAdapter, type OpArgs } from "../../src/shards/router.ts";
import { migrate, tableSpecs } from "../../src/ddl.ts";
import { DIRECTORY_TABLES_DDL, directoryTriggersDDL } from "../../src/shards/directory.ts";
import { QUEUE_DDL } from "../../src/shards/queues.ts";
import { createDirectory, type Directory, type DirectoryRpc } from "../../src/shards/reservations.ts";
import { DISABLED_BY_KIND, KINDS } from "./adapter-suite-disabled.ts";
import { cluster, Gate, KEY, pluginsConfig, sqlite, type Cluster, type RouterOptions, type Shard } from "./directory-harness.ts";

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
  // One id per row kind, drawn once: a row's clause and its expected shard name the same value.
  const member = at(O);
  const invitation = at(O);
  const token = at(H);
  const where = (o: AdapterOp, model: string, w: Clause[], extra?: Partial<OpArgs>) => classify(N, o, op(o, model, w, extra).args, names, c.keys);

  it.each([
    // [endpoint, op, model, clauses, expected]
    ["update, get-full-organization", "findOne", "organization", [eq("id", org)], { t: "shard", shard: O }],
    ["update, delete", "update", "organization", [eq("id", org)], { t: "shard", shard: O }],
    ["update, set-active, leave, has-permission", "findOne", "member", [eq("userId", user), eq("organizationId", org)], { t: "shard", shard: O }],
    ["delete, list-members", "findMany", "member", [eq("organizationId", org)], { t: "shard", shard: O }],
    ["leave, remove-member, update-member-role (own id)", "delete", "member", [eq("id", member)], { t: "shard", shard: O }],
    ["update-member-role (own id)", "update", "member", [eq("id", member)], { t: "shard", shard: O }],
    ["remove-member by email", "findOne", "member", [eq("organizationId", org), eq("userId", user)], { t: "shard", shard: O }],
    ["delete, list-invitations", "findMany", "invitation", [eq("organizationId", org)], { t: "shard", shard: O }],
    ["invite-member", "findMany", "invitation", [eq("email", "a@b.c"), eq("organizationId", org), eq("status", "pending")], { t: "shard", shard: O }],
    ["accept, reject, cancel, get-invitation (own id)", "findOne", "invitation", [eq("id", invitation)], { t: "shard", shard: O }],
    ["accept-invitation, updateInvitation (own id)", "update", "invitation", [eq("id", invitation)], { t: "shard", shard: O }],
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
    ["set-active, accept-invitation: updateSession (token)", "update", "session", [eq("token", token)], { t: "shard", shard: H }],
  ] as const)("%s: %s %s", (_endpoint, o, model, w, expected) => {
    const extra = o === "create" ? { data: model === "team" ? { id: team, organizationId: org, name: "T" } : { id: member, organizationId: org, userId: user, role: "member" } } : o === "update" ? { update: { name: "x" } } : {};
    expect(where(o, model, [...w], extra)).toMatchObject(expected);
  });

  it("add-team-member: teamMember where membershipKey is a derived key, local on O", () => {
    expect(where("findOne", "teamMember", [eq("membershipKey", `${team}:${user}`)])).toMatchObject({ t: "local" });
  });

  it("get-full-organization, list-members: user where id IN (…) is split by tag (the router serves the member-user copy first, #217 c5a1: shard-refs.test.ts)", () => {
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
    // An API key by its hash: local, answered only on the shard the request's API key names (§8, review A-1)...
    expect(where("findOne", "apikey", [eq("key", "hashed-key")])).toMatchObject({ t: "local", byApiKey: true });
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
    ["scan", "count", "invitation", [eq("email", "a@b.c")]],
  ] as const)("%s: %s %s", (kind, o, model, w) => {
    expect(refusal(o, model, [...w])).toMatchObject({ t: "refused", kind });
  });

  it("invitation where email is §4.4's listed scatter (#217 c5b3), a findMany only; with its organization, O's", () => {
    expect(refusal("findMany", "invitation", [eq("email", "a@b.c")])).toMatchObject({ t: "scatter" });
    // What an address is not names no shard, in either form (#585).
    for (const [operator, value] of [["ne", "A@b.c"], ["not_in", ["A@b.c", "a@b.c"]]] as const) {
      const not = { field: "email", operator, value } as never;
      expect(refusal("findMany", "invitation", [not])).toMatchObject({ t: "refused" });
      expect(refusal("deleteMany", "invitation", [not, eq("organizationId", taggedRandom(1))])).toMatchObject({ t: "shard", shard: 1 });
    }
    // The spellings of one address (#585); never without case, which every shard would scan for.
    expect(refusal("findMany", "invitation", [{ ...eq("email", ["A@b.c", "a@b.c"]), operator: "in" } as never])).toMatchObject({ t: "scatter" });
    expect(refusal("findMany", "invitation", [{ ...eq("email", "a@b.c"), mode: "insensitive" } as never])).toMatchObject({ t: "refused" });
    expect(refusal("findMany", "invitation", [eq("email", "a@b.c"), eq("organizationId", taggedRandom(1))])).toMatchObject({ t: "shard", shard: 1 });
    // sso's `providersLimit` (/sso/register): a count only, by the user alone (a findOne stays a scan, above).
    expect(refusal("count", "ssoProvider", [eq("userId", taggedRandom(1))])).toMatchObject({ t: "scatter" });
    expect(refusal("count", "ssoProvider", [eq("userId", taggedRandom(1)), eq("issuer", "x")])).toMatchObject({ t: "refused" });
    // D-97: every provider is a scatter in `/sso/providers` only (`listing`); the start's scan and the verified-domain
    // paging stay refused (#402), the latter even inside a listing.
    const all = op("findMany", "ssoProvider", []).args;
    expect(classify(N, "findMany", all, names, c.keys, true)).toMatchObject({ t: "scatter" });
    expect(classify(N, "findMany", all, names, c.keys)).toMatchObject({ t: "refused", kind: "scan" });
    const verified = op("findMany", "ssoProvider", [eq("domainVerified", true)], { limit: 100, offset: 0, sortBy: { field: "providerId", direction: "asc" } }).args;
    for (const listing of [false, true]) expect(classify(N, "findMany", verified, names, c.keys, listing)).toMatchObject({ t: "refused", kind: "scan" });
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
      ["findOne", { model: "user", where: [{ field: "email", value: "A@B.C", mode: "insensitive" }] }],
      ["findMany", { model: "user", where: [{ field: "id", value: taggedRandom(0), connector: "OR" }, { field: "id", value: taggedRandom(1), connector: "OR" }] }],
    ] as const) {
      await expect(adapter[o]!({ ...args })).rejects.toMatchObject({ name: "AuthNotRoutable" });
    }
  });

  it("serial-id: Auth shards refuse serial ids (D-c10), and a directory key written without its row id is refused", async () => {
    for (const database of [{ generateId: "serial" as const }, { useNumberId: true }]) await expect(cluster(2, { router: {}, config: pluginsConfig({ advanced: { database } }) })).rejects.toThrow(/D-c10/);
    await expect(c.shards[0]!.dir.prepareWrite("user", { email: "serial@example.com" })).rejects.toMatchObject({ name: "AuthNotRoutable", message: expect.stringContaining("without its row id") });
  });

  it("transaction-read: past its read, the untagged suite's sign-up creates its user on another shard inside the transaction, setting its email: AuthNotRoutable (D-77), nothing sent", async () => {
    // As the suite does: shard 1 runs it, and the user's id is untagged (a legacy id, homed on shard 0). The suite has
    // no placement, so the router is driven here as the suite's adapter drives it (its inner adapter a recorder).
    const id = "legacyUserIdForTheSuite0123456789";
    expect(shardOf(id, N)).toBe(0);
    const router = c.shards[1]!.router!;
    const written: string[] = [];
    const ops: AdapterOp[] = ["create", "findOne", "findMany", "count", "update", "updateMany", "delete", "deleteMany", "incrementOne", "consumeOne"];
    const inner = Object.fromEntries(ops.map((op) => [op, async () => (written.push(op), null)])) as unknown as InnerAdapter;
    const routed = router.wrap(inner, await namesOf(c.shards[1]!), true);
    const at = c.log.length;
    let runs = 0;
    const out = await router.inRequest(() =>
      router.transaction(async (check) => {
        runs++;
        await routed.create({ model: "verification", data: { id: "v-in-tx-key", identifier: "in-tx-key", value: "v" } });
        await routed.create({ model: "user", data: { id, email: "tx-key@example.com", name: "Key" } }).catch(() => undefined);
        check();
      }),
    );
    expect(out.failure).toMatchObject({ name: "AuthNotRoutable", message: expect.stringContaining("create user on Auth shard 0 inside a transaction sets a directory key, and only an account link is written first (D-77)") });
    // The refusal, swallowed by the callback, still fails the transaction (its check), and nothing goes to shard 0.
    expect("error" in out && out.error).toMatchObject({ name: "AuthNotRoutable" });
    expect(runs).toBe(1);
    expect(written).toEqual(["create"]);
    expect(c.log.slice(at).filter((l) => l.op === "remote")).toEqual([]);
  });

  it("transaction-read: a read on another shard inside a transaction is a need (#217 c3b): the run rolls back, the read runs outside it, and the re-run commits with its answer", async () => {
    const ctx = await c.shards[0]!.auth.$context;
    const { user } = await c.call(1, "signUpEmail", { body: { email: "tx-read@example.com", password: PASSWORD, name: "Read" } });
    expect(shardOf(user.id, N)).toBe(1);
    const at = c.log.length;
    let runs = 0;
    const out = await c.shards[0]!.router!.inRequest(() =>
      ctx.adapter.transaction(async (tx) => {
        runs++;
        await tx.create({ model: "verification", data: { identifier: "in-tx", value: "v", expiresAt: new Date(Date.now() + 60_000) } });
        return tx.findOne({ model: "user", where: [{ field: "id", value: user.id }] });
      }),
    );
    expect(out).toMatchObject({ failure: null, value: { id: user.id, email: "tx-read@example.com" } });
    // K = 1 need, 2 runs; the read is one remote findOne, sent outside the transaction.
    expect(runs).toBe(2);
    expect(c.log.slice(at).filter((l) => l.op === "remote").map((l) => [l.to, (l.arg as { op: string }).op])).toEqual([[1, "findOne"]]);
    expect(c.inTx).toEqual([]);
    // The first run rolled back: the row committed once.
    expect(c.shards[0]!.store.peek(`SELECT 1 FROM "verification" WHERE "identifier" = 'in-tx'`)).toHaveLength(1);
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

/**
 * Hook locality's check: the runtime's hook (packages/runtime `auth-outbox.ts` `onUserChange`) writes an outbox row and
 * consumes the trigger's journal row on the shard that ran it; this cluster's hook does the same into `test_outbox`.
 * The hook writes into its own cluster's stores (bound once the cluster exists; no user changes before that).
 */
async function hookCluster(o: Pick<RouterOptions, "hooksEverywhere"> = {}): Promise<Cluster> {
  const own: { c?: Cluster } = {};
  const c = await routerCluster({
    ...o,
    onUserChange: (shard, event, user) => {
      const sql = own.c!.shards[shard]!.store.sql;
      sql.exec(`INSERT INTO "test_outbox" ("event", "user_id", "name") VALUES (?, ?, ?)`, event, user.id, user.name);
      sql.exec(`DELETE FROM "_ember_user_journal" WHERE "seq" = (SELECT MIN("seq") FROM "_ember_user_journal" WHERE "user_id" = ? AND "event" = ?)`, user.id, event);
    },
  });
  own.c = c;
  return c;
}
async function checkHookLocality(c: Cluster) {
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

describe("two Auth shards through the router", () => {
  it("an IN split reads each part on its shard and merges in input order (a seeded classifier that sends it all to the first owner is caught)", async () => {
    const check = async (c: Cluster) => {
      const a = await signUp(c, 0, "split-a@example.com");
      const b = await signUp(c, 1, "split-b@example.com");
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

  it("accept-invitation's deferred write fails after the commit: AuthPartialCommit, the member and the accepted invitation stay committed on O, and a retry adds no second member", async () => {
    const c = await routerCluster();
    const { org, invitee, inv } = await orgAndInvitee(c, 0, 1, "partial");
    c.fault = (call) => (call.op === "remote" && call.to === 1 && call.arg.op === "update" ? "loss" : undefined);
    const err = await c.call(0, "acceptInvitation", { body: { invitationId: inv.id }, headers: invitee.headers }).catch((e: unknown) => e);
    c.fault = () => undefined;
    expect(err).toMatchObject({ name: "AuthPartialCommit" });
    const members = () => c.shards[0]!.store.peek(`SELECT "role" FROM "member" WHERE "organizationId" = ? AND "userId" = ?`, org.id, invitee.user.id);
    expect(members()).toEqual([{ role: "member" }]);
    expect(c.shards[1]!.store.peek(`SELECT "activeOrganizationId" FROM "session" WHERE "token" = ?`, invitee.token)).toEqual([{ activeOrganizationId: null }]);
    // After the partial commit the request writes nothing more (§4.2, review A-2): Better Auth's catch (crud-invites.mjs)
    // could not put the invitation back to pending, so it matches the committed member.
    expect(c.shards[0]!.store.peek(`SELECT "status" FROM "invitation" WHERE "id" = ?`, inv.id)).toEqual([{ status: "accepted" }]);
    // A retry (a client re-sending after the 500) finds no pending invitation: still one member row.
    await expect(c.call(0, "acceptInvitation", { body: { invitationId: inv.id }, headers: invitee.headers })).rejects.toMatchObject({ status: "BAD_REQUEST" });
    expect(members()).toEqual([{ role: "member" }]);
    // What the partial commit left out, the session's active organization, is set again on the user's home.
    await c.call(1, "setActiveOrganization", { body: { organizationId: org.id }, headers: invitee.headers });
    expect(c.shards[1]!.store.peek(`SELECT "activeOrganizationId" FROM "session" WHERE "token" = ?`, invitee.token)).toEqual([{ activeOrganizationId: org.id }]);
  });

  it("c5b1 (the gap c3a-6 left): an org homed on another shard is listed on H once the accept answers, with no alarm run, and O's list of the user reads H's mirror", async () => {
    const c = await routerCluster();
    const { org, invitee, inv } = await orgAndInvitee(c, 0, 1, "gap");
    await c.call(0, "acceptInvitation", { body: { invitationId: inv.id }, headers: invitee.headers });
    const own = (await c.call(1, "createOrganization", { body: { name: "own", slug: "org-gap-own" }, headers: invitee.headers })) as { id: string };
    // On H: the mirror holds the membership on O (the accept's flush delivered it) and the user's own org.
    const listed = (await c.call(1, "listOrganizations", { headers: invitee.headers })) as Array<{ id: string }>;
    expect(listed.map((o) => o.id)).toEqual([org.id, own.id]);
    // On O: the user's clause is read on H (one remote read there), the same list.
    const before = c.log.length;
    const fromO = (await c.call(0, "listOrganizations", { headers: invitee.headers })) as Array<{ id: string }>;
    expect(fromO).toEqual(listed);
    expect(c.log.slice(before).filter((l) => l.op === "remote" && String((l.arg.args as { modelKey?: string }).modelKey) === "member").map((l) => `${l.from}>${l.to}`)).toEqual(["0>1"]);
  });

  it("hook locality: the profile-sync journal row lands in the home's outbox exactly once, and nothing in the executing shard's (a seeded hook on every shard is caught)", async () => {
    await checkHookLocality(await hookCluster());
    await expect(checkHookLocality(await hookCluster({ hooksEverywhere: true }))).rejects.toThrow();
  });
});

describe("two Auth shards through the router (RB3-3)", () => {
  it("RB3-3: a remote write that sets a directory key is reserved by the committing shard (a seeded reserve that skips it is caught)", async () => {
    const check = async (c: Cluster) => {
      // The user on H = 1; the account's key (google, sub) has its directory shard on 0, not H.
      const u = await signUp(c, 1, "rb33@example.com");
      let sub = "";
      for (let i = 0; i < 256 && !sub; i++) if ((await c.dirOf("account", `google\u001fgoogle-sub-${i}`)) === 0) sub = `google-sub-${i}`;
      if (!sub) throw new Error("shard-router: no account key among 256 with its directory shard on 0 (check KEY and N)");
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

describe("a reserve that throws (#217 c3a, Mira on #374)", () => {
  it("decides nothing: the key is not left in flight, and a write of it is refused AUTH_BUSY with nothing bound", async () => {
    const N = 2;
    const placeKey = importPlaceKey(KEY);
    const specs = tableSpecs({});
    let failGrant = false;
    const dirs: Directory[] = [];
    const stores = [0, 1].map((i) => sqlite(() => false, i, new Gate()));
    const stub = (to: number): DirectoryRpc => ({
      reserve: async (m) => structuredClone(await dirs[to]!.reserve(structuredClone(m))),
      queryKey: async (m) => structuredClone(await dirs[to]!.queryKey(structuredClone(m))),
      deliver: async (m) => structuredClone(await dirs[to]!.deliver(structuredClone(m))),
    });
    for (const [self, store] of stores.entries()) {
      migrate(store.sql, {}, { withReferences: false });
      for (const stmt of [...DIRECTORY_TABLES_DDL, ...QUEUE_DDL, ...directoryTriggersDDL(specs, self)]) store.sql.exec(stmt);
      dirs.push(
        createDirectory({
          n: N,
          self,
          placeKey: () => placeKey,
          sql: store.sql,
          // Shard 0's transaction recording a grant fails once, as a storage error would.
          tx: (fn) => (self === 0 && failGrant ? ((failGrant = false), Promise.reject(new Error("grant transaction failed"))) : store.tx(fn)),
          now: () => 1_000_000,
          stub,
          specs,
          arm: async () => {},
        }),
      );
    }
    // An email whose directory shard is 1, written by shard 0: a remote reserve.
    let email = "";
    for (let i = 0; i < 64 && !email; i++) if ((await place(await placeKey, `email:throw-${i}@example.com`)) % N === 1) email = `throw-${i}@example.com`;
    expect(email).not.toBe("");
    const dir = dirs[0]!;
    let ran = false;
    await dir.inRequest([], async () => {
      failGrant = true;
      await expect(dir.withKeys([{ kind: "email", key: email, owner: "u-throw" }], async () => (ran = true))).rejects.toThrow("grant transaction failed");
      // Finished, undecided: answered from the outcome, which refuses the write as busy (retryable), never binds it.
      expect(dir.reserved("email", email)).toBe(true);
      await expect(dir.prepareWrite("user", { id: "u-throw", email })).rejects.toMatchObject({ body: { code: "AUTH_BUSY", message: "the email could not be reserved (unavailable)" } });
    });
    expect(ran).toBe(false);
    expect(stores[0]!.sql.exec(`SELECT * FROM "_ember_auth_bindings"`).toArray()).toEqual([]);
    // D granted the id before shard 0's transaction failed: the request's end fenced it and queued the cancel to D.
    expect(stores[0]!.sql.exec(`SELECT "target" FROM "_ember_auth_queue"`).toArray()).toEqual([{ target: 1 }]);
  });
});
