// `@freecorps/ember-auth/test` (#242): the Better Auth component's `adapter.*` of @convex-dev/better-auth 0.13.1 in a
// `convexTest`, over the auth database that the app's auth.config.ts describes, with the rows copied to the organizations'
// shards and the app's triggers run there. The app is a gym.
import { execFileSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import v8 from "node:v8";
import vm from "node:vm";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { anyApi, AppError, componentsOf, defineApp, defineComponent, defineSchema, defineShard, defineTable, defineTriggers, fromAuth, internalMutationGeneric as internalMutation, type MutationCtx, mutationGeneric as mutation, queryGeneric as query, unsafeRef, v, type AppDefinition } from "@freecorps/ember-server";
import { convexTest, type ConvexTestModules, type ConvexTestOptions, type TestConvex } from "@freecorps/ember-testing/convex-test";
import { organization, twoFactor } from "better-auth/plugins";
import { defineAuth } from "../../src/index.ts";
import authTest, { register, type AuthDoc, type AuthWhere, type BetterAuthTestApi } from "../../src/test.ts";
import { openTestAuth, runtimeEntry } from "../../src/test-auth.ts";

const authConfig = defineAuth({
  emailAndPassword: { enabled: true },
  user: { additionalFields: { level: { type: "number", required: false }, tags: { type: "string[]", required: false }, vip: { type: "boolean", required: false }, pin: { type: "string", required: false, returned: false } } },
  plugins: [organization({ teams: { enabled: true } }), twoFactor()],
  ember: { replicate: { organization: { shard: "gym" } }, claims: ({ user }: { user: { level?: unknown } }) => ({ level: user.level }) },
} as never);

const schema = defineSchema({
  shards: { gym: defineShard({ key: v.string() }) },
  tables: { log: defineTable({ what: v.string() }) },
});
const gym = {
  log: query({ handler: (ctx) => ctx.db.query("log").collect().map((r) => r.what) }),
  users: query({ handler: (ctx) => ctx.db.query("auth:user").collect() }),
  members: query({ handler: (ctx) => ctx.db.query("auth:member").collect().map((m) => m.userId) }),
  mine: query({ shard: { gym: fromAuth("org") }, handler: (ctx) => ctx.auth.getUserIdentity()?.claims }),
  seed: mutation({ handler: (ctx) => ctx.runMutation(unsafeRef<"mutation">("@betterAuth/adapter:create"), {}) }),
  note: internalMutation({ args: { what: v.string() }, handler: (ctx, { what }) => void ctx.db.insert("log", { what }) }),
};
const api = anyApi as never as { gym: { [K in keyof typeof gym]: never } };
type AuthChange = { operation: string; newDoc: Record<string, unknown> | null; oldDoc: Record<string, unknown> | null };
const triggers = defineTriggers({
  "auth:member": (ctx: MutationCtx, change: AuthChange) => {
    if (change.operation === "delete") return void ctx.db.insert("log", { what: `left ${String(change.oldDoc!.role)}` });
    if (change.newDoc!.role === "bad") throw new Error("no such role");
    if (change.newDoc!.role === "full") throw new AppError("GymFull", "the gym is full", { places: 0 });
    ctx.db.insert("log", { what: `${change.operation} ${String(change.newDoc!.role)}` });
    ctx.scheduler.runAfter(0, unsafeRef<"mutation">("gym:note"), { what: "welcomed" });
  },
  "auth:user": (ctx: MutationCtx, change: AuthChange) => given.push(change) && void ctx.db.insert("log", { what: `user ${change.operation} ${String((change.newDoc ?? change.oldDoc)!.name)}` }),
} as never);

const modules: ConvexTestModules = { "../ember/_generated/api.ts": {}, "../ember/gym.ts": gym, "../ember/auth.config.ts": async () => ({ default: authConfig }), "../ember/triggers.ts": { default: triggers } };
/** What the trigger on users was given. */
const given: AuthChange[] = [];
const NOW = 1_800_000_000_000;
const user = (name: string, more: object = {}) => ({ model: "user", data: { name, email: `${name.toLowerCase()}@gym.test`, emailVerified: true, createdAt: NOW, updatedAt: NOW, ...more } });
const org = (slug: string) => ({ model: "organization", data: { name: slug, slug, createdAt: NOW } });
const member = (organizationId: string, userId: string, role = "member") => ({ model: "member", data: { organizationId, userId, role, createdAt: NOW } });

const open: Array<{ close(): void }> = [];
const start = (more: ConvexTestModules = {}, opts?: ConvexTestOptions) => {
  const t = convexTest(schema, { ...modules, ...more }, opts);
  open.push(t);
  const { adapter } = register(t);
  const create = (input: { model: string; data: Record<string, unknown> }) => t.mutation(adapter.create, { input });
  const find = (model: string, where?: AuthWhere[]) => t.query(adapter.findOne, { model, ...(where ? { where } : {}) });
  const all = async (model: string, where?: AuthWhere[]) => (await t.query(adapter.findMany, { model, ...(where ? { where } : {}), paginationOpts: { numItems: 100, cursor: null } })).page;
  return { t, adapter, create, find, all };
};
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const t of open.splice(0)) t.close();
});
const logOf = (t: TestConvex, id: string): Promise<string[]> => t.query(api.gym.log, {}, { shard: `gym:${id}` } as never);
const names = (docs: AuthDoc[]) => docs.map((d) => d.name);

describe("the calls of the test", () => {
  it("the six of the adapter, with Convex's documents", async () => {
    vi.useFakeTimers({ now: NOW + 5 });
    const { t, adapter, create, find } = start();
    const ana = await create(user("Ana", { level: 3, tags: ["a", "b"], vip: false }));
    expect(ana).toEqual({ _id: expect.any(String), _creationTime: NOW + 5, name: "Ana", email: "ana@gym.test", emailVerified: true, createdAt: NOW, updatedAt: NOW, level: 3, tags: ["a", "b"], vip: false });
    expect(await find("user", [{ field: "_id", value: ana._id }])).toEqual(ana);
    expect(await find("user", [{ field: "email", value: "nobody@gym.test" }])).toBeNull();
    expect(await t.query(adapter.findOne, { model: "user", select: ["id", "name", "image"] })).toEqual({ _id: ana._id, name: "Ana" });
    const updateOne = (update: Record<string, unknown>, value = ana._id) => t.mutation(adapter.updateOne, { input: { model: "user", update, where: [{ field: "_id", value }] } });
    expect(await updateOne({ level: null, vip: true, updatedAt: NOW + 9 })).toEqual({ ...ana, level: undefined, vip: true, updatedAt: NOW + 9 });
    expect(await updateOne({ level: 1 }, "nobody")).toBeNull();
    expect(await t.mutation(adapter.incrementOne, { input: { model: "user", increment: { level: 2 }, set: { vip: false } } })).toMatchObject({ level: 2, vip: false });
    expect(await t.mutation(adapter.incrementOne, { input: { model: "user", increment: { level: 2 } } })).toMatchObject({ level: 4 });
    expect(await t.mutation(adapter.incrementOne, { input: { model: "user", increment: { level: 2 }, where: [{ field: "level", operator: "gt", value: 5 }] } })).toBeNull();
    const session = { model: "session", data: { token: "s1", userId: ana._id, expiresAt: NOW + 1000, createdAt: NOW, updatedAt: NOW } };
    // The secret too: it is the test's own database, as on Convex.
    expect(await create(session)).toMatchObject({ token: "s1", expiresAt: NOW + 1000 });
    expect(await t.mutation(adapter.consumeOne, { input: { model: "session", where: [{ field: "token", value: "s1" }] } })).toMatchObject({ token: "s1" });
    expect(await t.mutation(adapter.deleteOne, { input: { model: "session" } })).toBeNull();
    expect(await t.mutation(adapter.deleteOne, { input: { model: "user" } })).toMatchObject({ _id: ana._id });
    expect(await find("user")).toBeNull();
  });

  it("pages, sorts, and updates or deletes a page", async () => {
    const { t, adapter, create, all } = start();
    for (const [i, [name, level]] of ([["Bia", 2], ["Ana", 1], ["Caio", undefined], ["Davi", 2]] as const).entries()) await create(user(name, { level, createdAt: NOW - i }));
    expect(names(await all("user"))).toEqual(["Bia", "Ana", "Caio", "Davi"]);
    const pages = async (sortBy?: { field: string; direction: "asc" | "desc" }) => {
      const out: unknown[][] = [];
      for (let cursor: string | null = null; ; ) {
        const r: { page: AuthDoc[]; isDone: boolean; continueCursor: string } = await t.query(adapter.findMany, { model: "user", ...(sortBy ? { sortBy } : {}), paginationOpts: { numItems: 3, cursor } });
        out.push(names(r.page));
        if (r.isDone) return out;
        cursor = r.continueCursor;
      }
    };
    expect(await pages({ field: "name", direction: "desc" })).toEqual([["Davi", "Caio", "Bia"], ["Ana"]]);
    expect(await pages({ field: "level", direction: "asc" })).toEqual([["Caio", "Ana", "Bia"], ["Davi"]]);
    // `createdAt` is the time a document was written, as in Convex's adapter, whatever the field says.
    expect(await pages({ field: "createdAt", direction: "desc" })).toEqual([["Davi", "Caio", "Ana"], ["Bia"]]);
    // A page that is exactly full is not the last one: Convex's comes empty after it.
    const page = (cursor: string | null, numItems = 4) => t.query(adapter.findMany, { model: "user", paginationOpts: { numItems, cursor } });
    const full = await page(null);
    expect([full.page.length, full.isDone]).toEqual([4, false]);
    const last = await page(full.continueCursor);
    expect(last).toEqual({ page: [], isDone: true, continueCursor: "[]" });
    expect(await page(last.continueCursor)).toEqual(last);
    expect(await page(full.continueCursor, 0)).toEqual({ page: [], isDone: false, continueCursor: full.continueCursor });
    const many = { input: { model: "user", where: [{ field: "level", value: 2 }] }, paginationOpts: { numItems: 1, cursor: null } };
    expect(await t.mutation(adapter.updateMany, { ...many, input: { ...many.input, update: { level: 7 } } })).toEqual({ count: 1, ids: [expect.any(String)], isDone: false, continueCursor: expect.any(String) });
    expect((await all("user")).map((u) => u.level)).toEqual([7, 1, undefined, 2]);
    expect(await t.mutation(adapter.deleteMany, { ...many, paginationOpts: { numItems: 10, cursor: null } })).toMatchObject({ count: 1, isDone: true });
    expect(names(await all("user"))).toEqual(["Bia", "Ana", "Caio"]);
  });

  it("_creationTime: never the same twice, as Convex's; nor an integer id, though the newest row is gone", async () => {
    vi.useFakeTimers({ now: NOW });
    const { t, adapter, create } = start({ "../ember/auth.config.ts": { default: defineAuth({ ...authConfig, advanced: { database: { generateId: "serial" } } } as never) } });
    const [ana, bia] = [await create(user("Ana")), await create(user("Bia"))];
    expect([ana._creationTime, bia._creationTime]).toEqual([NOW, expect.closeTo(NOW + 0.001, 3)]);
    expect(bia._creationTime).toBeGreaterThan(NOW);
    await t.mutation(adapter.deleteOne, { input: { model: "user", where: [{ field: "email", value: "bia@gym.test" }] } });
    vi.setSystemTime(NOW + 50);
    expect(await create(user("Caio"))).toMatchObject({ _id: "3", _creationTime: NOW + 50 });
  });

  it("integer ids are text, as in the tables of the shards", async () => {
    const { t, adapter, create, find, all } = start({ "../ember/auth.config.ts": { default: defineAuth({ ...authConfig, advanced: { database: { generateId: "serial" } } } as never) } });
    const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
    await create(user("Ana"));
    expect(warned.mock.calls).toEqual([[expect.stringContaining("a user was written who is in no organization")]]);
    const [bia, iron] = [await create(user("Bia", { level: 5 })), await create(org("iron"))];
    expect([bia._id, iron._id]).toEqual(["2", "1"]);
    const its = await create(member(iron._id, bia._id));
    expect(its).toMatchObject({ _id: "1", userId: "2", organizationId: "1" });
    expect(await t.query(api.gym.members, {}, { shard: "gym:1" } as never)).toEqual(["2"]);
    // By each of them; `02` is no id, though SQLite takes it for 2.
    expect(await find("member", [{ field: "userId", value: "2" }])).toEqual(its);
    expect(names(await all("user", [{ field: "_id", operator: "in", value: ["2", "1", "02"] }]))).toEqual(["Bia", "Ana"]);
    expect(await find("user", [{ field: "_id", value: "02" }])).toBeNull();
    await expect(create(member("1", "02"))).rejects.toThrow('member.userId is an id, an integer as text ("5"), not "02"');
    await expect(create(member("1", 1 as never))).rejects.toThrow("not 1");
    await expect(find("user", [{ field: "_id", value: 2 }])).rejects.toThrow('where _id: an id is text ("5")');
    await expect(find("member", [{ field: "userId", operator: "in", value: [2] }])).rejects.toThrow("where userId: an id is text");
    // What is a number stays one.
    expect(await find("user", [{ field: "level", value: 5 }])).toMatchObject({ _id: "2", level: 5 });
    expect(await t.mutation(adapter.updateMany, { input: { model: "member", where: [{ field: "_id", value: "1" }], update: { role: "coach" } }, paginationOpts: { numItems: 9, cursor: null } })).toMatchObject({ ids: ["1"] });
    await t.mutation(adapter.deleteOne, { input: { model: "user", where: [{ field: "_id", value: "2" }] } });
    expect(await all("member")).toEqual([]);
  });

  it("with integer ids, the claims of a session are given its rows as Better Auth gives them", async () => {
    const claims = ({ user, session }: { user: { id: unknown }; session: { id: unknown; userId: unknown } }) => ({ ids: [user.id, session.id, session.userId] });
    const { t, create } = start({ "../ember/auth.config.ts": { default: defineAuth({ ...authConfig, advanced: { database: { generateId: "serial" } }, ember: { replicate: { organization: { shard: "gym" } }, claims } } as never) } });
    const [ana, iron] = [await create(user("Ana")), await create(org("iron"))];
    await create(member(iron._id, ana._id));
    const session = await create({ model: "session", data: { token: "t", userId: ana._id, activeOrganizationId: iron._id, expiresAt: Date.now() + 1e6, createdAt: NOW, updatedAt: NOW } });
    expect(await t.withIdentity({ subject: ana._id, sessionId: session._id }).query(api.gym.mine, {} as never)).toMatchObject({ ids: ["1", "1", "1"] });
  });

  it("ids of a list: all of them, in its order, whatever the page; one row by its id or a unique field", async () => {
    const { t, adapter, create, find } = start();
    const [a, b, c] = [await create(user("Ana", { level: 2 })), await create(user("Bia", { level: 1 })), await create(user("Caio", { level: 3 }))];
    const by = (...ids: string[]) => ({ field: "_id", operator: "in" as const, value: ids });
    const page = (where: AuthWhere[], more: object = {}) => t.query(adapter.findMany, { model: "user", where, paginationOpts: { numItems: 1, cursor: "whatever" }, ...more });
    const whole = { isDone: true, continueCursor: "" };
    expect(await page([by(c._id, "nobody", a._id, c._id)])).toEqual({ page: [c, a, c], ...whole });
    expect(await page([{ field: "level", operator: "gt", value: 1 }, by(b._id, c._id, a._id)])).toEqual({ page: [c, a], ...whole });
    expect(names((await page([by(c._id, a._id, b._id)], { sortBy: { field: "level", direction: "asc" } })).page)).toEqual(["Bia", "Ana", "Caio"]);
    expect(names((await page([by(a._id, c._id, b._id)], { sortBy: { field: "createdAt", direction: "desc" } })).page)).toEqual(["Caio", "Bia", "Ana"]);
    expect(await page([{ field: "_id", value: a._id }])).toEqual({ page: [a], ...whole });
    expect(await page([{ field: "email", value: "bia@gym.test" }, { field: "level", value: 1 }])).toEqual({ page: [b], ...whole });
    expect(await page([{ field: "email", value: "bia@gym.test" }, { field: "level", value: 2 }])).toEqual({ page: [], ...whole });
    expect(await page([{ field: "name", operator: "in", value: [] }])).toEqual({ page: [], ...whole });
    expect(await find("user", [by(c._id, a._id)])).toEqual(c);
    const many = (...ids: string[]) => ({ input: { model: "user", where: [by(...ids)] }, paginationOpts: { numItems: 1, cursor: null } });
    expect(await t.mutation(adapter.updateMany, { ...many(c._id, a._id), input: { ...many(c._id, a._id).input, update: { level: 9 } } })).toEqual({ count: 2, ids: [c._id, a._id], ...whole });
    expect(await t.mutation(adapter.deleteOne, { input: { model: "user", where: [by(c._id, a._id)] } })).toMatchObject({ _id: c._id });
    await expect(t.mutation(adapter.deleteMany, many(a._id, a._id))).rejects.toThrow("Delete on non-existent doc");
    expect(await t.mutation(adapter.deleteMany, many(b._id, a._id))).toEqual({ count: 2, ids: [b._id, a._id], ...whole });
    expect(await find("user")).toBeNull();
  });

  it("where: a field that is not set, as in Convex and not as in SQL", async () => {
    const { create, all } = start();
    for (const [name, level] of [["Ana", 1], ["Bia", 5], ["Caio", undefined]] as const) await create(user(name, { level }));
    const by = async (operator: AuthWhere["operator"], value: AuthWhere["value"], field = "level") => names(await all("user", [{ field, value, ...(operator ? { operator } : {}) }]));
    expect(await by(undefined, null)).toEqual(["Caio"]);
    expect(await by("ne", null)).toEqual(["Ana", "Bia"]);
    expect(await by("ne", 1)).toEqual(["Bia", "Caio"]);
    expect(await by("lt", 5)).toEqual(["Ana", "Caio"]);
    expect(await by("lte", 1)).toEqual(["Ana", "Caio"]);
    expect(await by("gt", 1)).toEqual(["Bia"]);
    expect(await by("gte", 1)).toEqual(["Ana", "Bia"]);
    expect(await by("in", [5, 6])).toEqual(["Bia"]);
    expect(await by("not_in", [5, 6])).toEqual(["Ana", "Caio"]);
    expect(await by("contains", "ia", "name")).toEqual(["Bia"]);
    expect(await by("starts_with", "a", "name")).toEqual([]);
    expect(await by("ends_with", "a@gym.test", "email")).toEqual(["Ana", "Bia"]);
    expect(names(await all("user", [{ field: "level", operator: "gte", value: 1 }, { field: "name", value: "Bia" }]))).toEqual(["Bia"]);
  });

  it("what is unique, one row per person and gym, and a row that is not there", async () => {
    const { t, adapter, create, all } = start();
    const [ana, bia, g] = [await create(user("Ana")), await create(user("Bia")), await create(org("iron"))];
    await expect(create(user("Ana"))).rejects.toThrow("user email already exists (unique constraint)");
    await expect(t.mutation(adapter.updateOne, { input: { model: "user", update: { email: "ana@gym.test" }, where: [{ field: "_id", value: bia._id }] } })).rejects.toThrow("user email already exists");
    expect(await t.mutation(adapter.updateOne, { input: { model: "user", update: { email: "bia@gym.test", name: "Bia" }, where: [{ field: "_id", value: bia._id }] } })).toEqual(bia);
    await expect(t.mutation(adapter.updateMany, { input: { model: "user", update: { email: "x@gym.test" } }, paginationOpts: { numItems: 5, cursor: null } })).rejects.toThrow("Attempted to set unique fields in multiple documents in user");
    await expect(t.mutation(adapter.create, { input: user("Ana", { email: "other@gym.test" }), unique: ["name"] })).rejects.toThrow("user name already exists");
    const account = { model: "account", data: { providerId: "google", accountId: "1", userId: ana._id, createdAt: NOW, updatedAt: NOW } };
    await create(account);
    await expect(create(account)).rejects.toThrow('account with providerId "google" and accountId "1" already exists');
    await create(member(g._id, ana._id));
    await expect(create(member(g._id, ana._id))).rejects.toThrow(/already a member.*refuses it in production too/);
    await expect(create(member(g._id, "nobody"))).rejects.toThrow('member.userId: there is no user "nobody". Ember\'s auth tables have references');
    expect(await all("member")).toHaveLength(1);
    // What a call had written when it failed goes with it.
    await create(member((await create(org("steel")))._id, ana._id));
    await t.run((ctx) => expect(ctx.runMutation(adapter.updateMany, { input: { model: "member", update: { organizationId: g._id, role: "x" } }, paginationOpts: { numItems: 5, cursor: null } })).rejects.toThrow("already a member"));
    expect((await all("member")).map((m) => m.role)).toEqual(["member", "member"]);
    // A cascade, as in production.
    await t.mutation(adapter.deleteOne, { input: { model: "user", where: [{ field: "_id", value: ana._id }] } });
    expect([await all("member"), await all("account")]).toEqual([[], []]);
  });

  it("what is refused, and why", async () => {
    const { t, adapter, create, find } = start();
    const page = { paginationOpts: { numItems: 1, cursor: null } };
    const cases: Array<[Promise<unknown>, string | RegExp]> = [
      [create({ model: "passkey", data: {} }), 'ember/auth.config.ts has no model "passkey"'],
      [create(user("Ana", { userId: "u1" })), /user has no field "userId".*user\.additionalFields/],
      [create(user("Ana", { id: "u1" })), /no field "id".*The id is _id/],
      [create({ model: "user", data: { name: "Ana" } }), "user needs email, emailVerified, createdAt, updatedAt"],
      [create(user("Ana", { createdAt: new Date(NOW).toISOString() })), "user.createdAt is a number (ms), not"],
      [create(user("Ana", { name: null })), "user.name is a string, not null"],
      [create(user("Ana", { tags: [1] })), "user.tags is a string[], not [1]"],
      [find("user", [{ field: "nome", value: 1 }]), 'user has no field "nome"'],
      [find("user", [{ field: "_id", operator: "gt", value: "a" }]), "_id can only be used with eq, ne, in, or not_in"],
      [find("user", [{ field: "name", value: "a" }, { field: "name", value: "b", connector: "OR" }]), "OR connector not supported"],
      [find("user", [{ field: "name", value: "a", mode: "insensitive" }]), "Case-insensitive queries"],
      [find("user", [{ field: "name", operator: "in", value: "a" }]), "in clause value must be an array"],
      [find("user", [{ field: "createdAt", value: new Date() as never }]), "a date's too: ms"],
      [t.query(adapter.findMany, { model: "user", offset: 2, ...page } as never), "offset not supported: 2"],
      [find("user", [{ field: "level", operator: "gte", value: null }]), /level gte null.*For the fields that are set: .*"ne"/],
      [find("user", [{ field: "level", operator: "lte", value: null }]), /level lte null.*For those that are not: \{ field: "level", value: null \}/],
      [find("user", [{ field: "level", operator: "lt", value: 3 }, { field: "createdAt", operator: "gt", value: 1 }]), "lower bound and upper bound must have the same field"],
      [find("user", [{ field: "level", operator: "lt", value: 3 }, { field: "level", operator: "lte", value: 1 }]), "more than one lower bound"],
      [find("user", [{ field: "level", operator: "gt", value: 3 }, { field: "level", operator: "gte", value: 1 }]), "more than one upper bound"],
      [find("user", [{ field: "level", operator: "gt", value: 3 }, { field: "level", value: 5 }]), "too many where clauses on the bound field"],
      [t.mutation(adapter.deleteOne, { input: { model: "user", where: [{ field: "_creationTime", operator: "gt", value: 1 }] } }), "_creationTime is only for findOne and findMany"],
      [t.mutation(adapter.updateOne, { input: { model: "user", update: { name: 5 } } }), "user.name is a string, not 5"],
      [t.mutation(adapter.updateOne, { input: { model: "user", update: { nope: 5 } } }), 'user has no field "nope"'],
      [t.mutation(adapter.incrementOne, { input: { model: "user", increment: { level: "1" as never } } }), "input.increment.level has to be a number"],
      [create(user("Ana", { createdAt: NOW + 0.5 })), /has a fraction of a millisecond, which Convex keeps/],
      [t.query(adapter.findMany, { model: "user", limit: "2", ...page } as never), 'limit is a number, not "2"'],
      [t.query(adapter.findMany, { model: "user", paginationOpts: { numItems: 0, cursor: null } }), "numItems is 0: a page has one row or more"],
      [t.query(adapter.findMany, { model: "user", paginationOpts: { numItems: 1, cursor: "[1]" } }), "cursor is not the continueCursor of a page"],
      [t.query(adapter.findMany, { model: "user", paginationOpts: { numItems: 1, cursor: "" } }), "cursor is not the continueCursor of a page"],
      [t.query(adapter.findMany, { model: "user", paginationOpts: { numItems: 1, cursor: null, endCursor: "[]" } } as never), "endCursor is not supported"],
      [find("user", [{ field: "name", operator: "in", value: ["a"] }, { field: "email", operator: "in", value: ["b"] }]), 'two "in" clauses'],
      [t.query(adapter.findMany, { model: "user" } as never), "paginationOpts has to be { numItems, cursor }"],
      [t.query(adapter.findOne, { modelo: "user" } as never), 'unknown field "modelo"'],
      [t.mutation(adapter.create, { input: user("Ana"), onCreateHandle: "function://x" } as never), /onCreateHandle is not supported.*ember\/triggers\.ts/],
      [t.query(adapter.create as never, { input: user("Ana") } as never), "adapter.create is a mutation, called as a query"],
      [t.query(unsafeRef<"query">("@betterAuth/users:list"), {}), "users.list is not a function of the Better Auth component in a test"],
      [t.query(unsafeRef<"query">("@betterAuth/adapter:toString"), {}), "adapter.toString is not a function"],
    ];
    for (const [call, why] of cases) await expect(call).rejects.toThrow(why);
    expect(await find("user")).toBeNull();
  });

  it("from a function given in the call; never from the app's own functions", async () => {
    const { t, adapter, find } = start();
    await t.mutation(async (ctx) => void (await ctx.runMutation(adapter.create, { input: user("Ana") })));
    expect(await t.query(async (ctx) => (await ctx.runQuery(adapter.findOne, { model: "user" }))?.name)).toBe("Ana");
    await t.action(async (ctx) => {
      await ctx.runMutation(adapter.create, { input: user("Bia") });
      expect(await ctx.runQuery(adapter.findOne, { model: "user", where: [{ field: "name", value: "Bia" }] })).toMatchObject({ name: "Bia" });
    });
    await expect(t.mutation(api.gym.seed, {})).rejects.toThrow(/@betterAuth\/adapter:create not found.*ctx\.authCommands to write and ctx\.authAdmin to read/);
    expect(await find("user", [{ field: "name", value: "Bia" }])).not.toBeNull();
  });
});

describe("the gyms' shards", () => {
  it("have the rows, without the secrets, and the triggers have run when the call ends, with what they schedule", async () => {
    vi.useFakeTimers({ now: NOW });
    const { t, adapter, create } = start();
    const [ana, iron, steel] = [await create(user("Ana", { twoFactorEnabled: true })), await create(org("iron")), await create(org("steel"))];
    const m = await create(member(iron._id, ana._id, "coach"));
    await create(member(steel._id, ana._id));
    expect((await logOf(t, iron._id)).sort()).toEqual(["insert coach", "user insert Ana"]);
    expect(await t.query(api.gym.members, {}, { shard: `gym:${steel._id}` } as never)).toEqual([ana._id]);
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(await logOf(t, iron._id)).toContain("welcomed");
    // A user reaches each gym they are in, and leaves with their last membership there.
    await t.mutation(adapter.updateOne, { input: { model: "user", update: { name: "Anna" }, where: [{ field: "_id", value: ana._id }] } });
    for (const g of [iron, steel]) expect(await logOf(t, g._id)).toContain("user update Anna");
    await t.mutation(adapter.deleteOne, { input: { model: "member", where: [{ field: "_id", value: m._id }] } });
    expect((await logOf(t, iron._id)).slice(-2).sort()).toEqual(["left coach", "user delete Anna"]);
    expect(await logOf(t, steel._id)).not.toContain("user delete Anna");
  });

  it("a secret field: the adapter of the test answers it; the shard's table and the triggers do not have it", async () => {
    const { t, adapter, create, find } = start();
    given.length = 0;
    // (Words with a space: digits alone may turn up in an id or a time.)
    const ana = await create(user("Ana", { pin: "pin one" }));
    const iron = await create(org("iron"));
    await create(member(iron._id, ana._id));
    await t.mutation(adapter.updateOne, { input: { model: "user", update: { pin: "pin two", name: "Anna" } } });
    expect([ana.pin, (await find("user"))!.pin]).toEqual(["pin one", "pin two"]);
    const rows = (await t.query(api.gym.users, {}, { shard: `gym:${iron._id}` } as never)) as object[];
    expect(rows).toMatchObject([{ name: "Anna", email: "ana@gym.test" }]);
    expect(given.map((c) => c.operation)).toEqual(["insert", "update"]);
    for (const doc of [...rows, ...given.flatMap((c) => [c.newDoc, c.oldDoc]).filter((d) => d !== null)]) expect(doc).not.toHaveProperty("pin");
    expect(JSON.stringify([rows, given])).not.toMatch(/pin (one|two)/);
  });

  it("a trigger sees the .replicated() tables as they are when its row is delivered", async () => {
    const seen: unknown[] = [];
    const t = convexTest(defineSchema({ shards: { gym: defineShard({ key: v.string() }) }, tables: { log: defineTable({ what: v.string() }), plans: defineTable({ name: v.string() }).replicated() } }), {
      ...modules,
      "../ember/triggers.ts": { default: defineTriggers({ "auth:member": (ctx: MutationCtx) => void seen.push(ctx.db.query("plans").collect().map((p) => p.name)) } as never) },
    });
    open.push(t);
    const { adapter } = register(t);
    const [ana, iron] = await t.run(async (ctx) => [await ctx.runMutation(adapter.create, { input: user("Ana") }), await ctx.runMutation(adapter.create, { input: org("iron") })] as const);
    await t.run((ctx) => void ctx.db.insert("plans", { name: "gold" }));
    await t.mutation(adapter.create, { input: member(iron._id, ana._id) });
    await t.run((ctx) => void ctx.db.insert("plans", { name: "silver" }));
    await t.mutation(adapter.deleteOne, { input: { model: "member" } });
    expect(seen).toEqual([["gold"], ["gold", "silver"]]);
  });

  it("closed: twice is once; a call after it, or in the run that was open, says so", async () => {
    const { t, adapter, create } = start();
    await create(user("Ana"));
    const closed = "this harness is closed (t.close())";
    await expect(
      t.run((ctx) => {
        t.close();
        return ctx.runMutation(adapter.create, { input: user("Bia") });
      }),
    ).rejects.toThrow(closed);
    t.close();
    await expect(create(user("Bia"))).rejects.toThrow(closed);
    await expect(t.withIdentity({ subject: "u", sessionId: "s" }).query(api.gym.log, {})).rejects.toThrow(closed);
  });

  it("t.run: undone with it, delivered when it ends; a call that fails undoes itself alone", async () => {
    const { t, adapter, create, all } = start();
    const iron = await create(org("iron"));
    const run = (fail: boolean) =>
      t.run(async (ctx) => {
        const ana = await ctx.runMutation(adapter.create, { input: user("Ana") });
        await expect(ctx.runMutation(adapter.create, { input: user("Ana") })).rejects.toThrow("already exists");
        const two = await Promise.all([ctx.runMutation(adapter.create, { input: member(iron._id, ana._id) }), ctx.runQuery(adapter.findOne, { model: "member" })]);
        expect(two[1]).toEqual(two[0]);
        await new Promise((r) => setTimeout(r, 1));
        ctx.db.insert("log", { what: "run" });
        if (fail) throw new Error("stop");
        return ana._id;
      });
    await expect(run(true)).rejects.toThrow("stop");
    expect([await all("user"), await all("member"), await logOf(t, iron._id)]).toEqual([[], [], []]);
    const id = await run(false);
    expect(await t.query(api.gym.members, {}, { shard: `gym:${iron._id}` } as never)).toEqual([id]);
    expect(await logOf(t, iron._id)).toHaveLength(2);
  });

  it("a trigger that throws: the call says it, and that the auth row was kept, which is delivered again", async () => {
    const { t, adapter, create, find } = start();
    const [ana, bia, iron] = [await create(user("Ana")), await create(user("Bia")), await create(org("iron"))];
    const what = { what: "of the run" };
    await expect(
      t.run(async (ctx) => {
        ctx.db.insert("log", what);
        await ctx.runMutation(adapter.create, { input: member(iron._id, ana._id, "bad") });
      }),
    ).rejects.toThrow(new RegExp(`no such role \\(in a trigger, or the copy, of gym:${iron._id}\\. The auth row was kept`));
    expect(await find("member")).toMatchObject({ role: "bad" });
    expect(await t.query(api.gym.log, {})).toEqual([what.what]);
    expect(await logOf(t, iron._id)).toEqual([]);
    // It holds back the gym's other rows, in order, until it is put right.
    await expect(create(member(iron._id, bia._id))).rejects.toThrow("no such role");
    expect(await logOf(t, iron._id)).toEqual([]);
    await t.mutation(adapter.updateOne, { input: { model: "member", update: { role: "coach" }, where: [{ field: "role", value: "bad" }] } });
    expect((await logOf(t, iron._id)).sort()).toEqual(["insert coach", "insert member", "user insert Ana", "user insert Bia"]);
  });

  it("a trigger that throws an application error: it stays one; deleted, the row no longer holds back the others", async () => {
    const { t, adapter, create } = start();
    const [ana, bia, iron] = [await create(user("Ana")), await create(user("Bia")), await create(org("iron"))];
    await expect(create(member(iron._id, ana._id, "full"))).rejects.toMatchObject({ code: "GymFull", data: { places: 0 }, message: expect.stringContaining("The auth row was kept") });
    await t.mutation(adapter.deleteOne, { input: { model: "member" } });
    await create(member(iron._id, bia._id));
    expect(await t.query(api.gym.members, {}, { shard: `gym:${iron._id}` } as never)).toEqual([bia._id]);
  });

  it("a delivery is of 100 rows: after one that fails, the later ones of the shard wait; one that the shard has does not come again", async () => {
    const { t, adapter } = start();
    const [iron, last] = await t.run(async (ctx) => {
      const g = await ctx.runMutation(adapter.create, { input: org("iron") });
      let id = "";
      for (let i = 0; i < 60; i++) {
        id = (await ctx.runMutation(adapter.create, { input: user(`U${i}`) }))._id;
        await ctx.runMutation(adapter.create, { input: member(g._id, id, i ? "member" : "bad") });
      }
      return [g._id, id];
    }).catch(async (e: Error) => {
      expect(e.message).toContain("no such role");
      return [(await t.query(adapter.findOne, { model: "organization" }))!._id, (await t.query(adapter.findOne, { model: "user", where: [{ field: "name", value: "U59" }] }))!._id];
    });
    expect(await t.query(api.gym.members, {}, { shard: `gym:${iron}` } as never)).toEqual([]);
    await t.mutation(adapter.deleteOne, { input: { model: "member" } });
    expect(await t.query(api.gym.members, {}, { shard: `gym:${iron}` } as never)).toHaveLength(59);
    expect(await t.query(api.gym.members, {}, { shard: `gym:${iron}` } as never)).toContain(last);

    const auth = await openTestAuth({ config: authConfig, env: {}, now: () => NOW });
    open.push(auth);
    auth.begin();
    auth.call("mutation", "adapter:create", { input: org("iron") });
    for (const d of auth.commit()) d.done();
    auth.begin();
    expect(auth.commit()).toEqual([]);
  });

  it("a user who is in no gym: said once, only when the app has a trigger on them", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { t, adapter, create } = start();
    const iron = await create(org("iron"));
    await t.run(async (ctx) => {
      const ana = await ctx.runMutation(adapter.create, { input: user("Ana") });
      await ctx.runMutation(adapter.create, { input: member(iron._id, ana._id) });
    });
    // Not of one who leaves: the gym's shard told its triggers.
    await t.mutation(adapter.deleteOne, { input: { model: "member" } });
    await create(org("steel"));
    expect(warn).not.toHaveBeenCalled();
    await create(user("Bia"));
    await create(user("Caio"));
    expect(warn).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/no organization.*triggers on "auth:user" did not run.*when they become a member/));
    await start({ "../ember/triggers.ts": {} }).create(user("Ana"));
    expect(warn).toHaveBeenCalledTimes(1);
  });
});

describe("withIdentity({ subject, sessionId })", () => {
  it("of a session of the test: the claims of Ember's token, under the given ones", async () => {
    const { t, adapter, create } = start();
    const [ana, iron] = [await create(user("Ana", { level: 4 })), await create(org("iron"))];
    const s = await create({ model: "session", data: { token: "s1", userId: ana._id, expiresAt: NOW, createdAt: NOW, updatedAt: NOW, activeOrganizationId: iron._id } });
    const as = (more: object = {}) => t.withIdentity({ subject: ana._id, sessionId: s._id, ...more }).query(api.gym.mine, {} as never);
    expect(await as()).toMatchObject({ org: iron._id, sid: s._id, sessionId: s._id, email: "ana@gym.test", name: "Ana", emailVerified: true, level: 4 });
    expect(await as({ name: "Other" })).toMatchObject({ name: "Other", org: iron._id });
    for (const none of [undefined, null]) await expect(as({ org: none })).rejects.toThrow(/claim/);
    // Another user's session, or one that is not there, gives nothing.
    await expect(as({ subject: (await create(user("Bia")))._id })).rejects.toThrow(/claim/);
    await expect(as({ subject: "somebody" })).rejects.toThrow(/claim/);
    await expect(as({ sessionId: "nothing" })).rejects.toThrow(/claim/);
    // Of the end of a run that is open.
    const run = t.run(async (ctx) => {
      await new Promise((r) => setTimeout(r, 5));
      await ctx.runMutation(adapter.updateOne, { input: { model: "user", update: { level: 5 } } });
    });
    await new Promise((r) => setTimeout(r, 1));
    expect(await as()).toMatchObject({ level: 5 });
    await run;
    // Read at each call.
    await t.mutation(adapter.updateOne, { input: { model: "session", update: { activeOrganizationId: null } } });
    await expect(as()).rejects.toThrow(/claim/);
  });
});

describe("@freecorps/ember-runtime/auth-replicas", () => {
  it("loads in plain Node", () => {
    const code = 'const m = await import("@freecorps/ember-runtime/auth-replicas"); process.stdout.write([m.authReplicaReader, m.ensureReplicationTables, m.authAdminHost, m.cmdSendPair].map((f) => typeof f).join())';
    const cwd = fileURLToPath(new URL("../..", import.meta.url).href);
    expect(execFileSync(process.execPath, ["--conditions=@freecorps/ember-source", "--experimental-transform-types", "--input-type=module", "-e", code], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, NODE_OPTIONS: "" } })).toBe("function,function,function,function");
  });
});

describe("register", () => {
  const first = (t: TestConvex) => t.query(async () => 1);
  it("under another name; the default export; twice", async () => {
    const t = convexTest(schema, modules);
    open.push(t);
    authTest.register(t, "auth");
    const { adapter } = authTest.register(t, "auth");
    expect(await t.query(adapter.findOne, { model: "user" })).toBeNull();
    const two = convexTest(schema, modules);
    open.push(two);
    register(two);
    register(two, "other");
    await expect(first(two)).rejects.toThrow('an app has one Better Auth, which is registered as "betterAuth"');
  });

  it("a component of the app that has its name", async () => {
    const app = defineApp().use(defineComponent({ name: "own", schema: defineSchema({ tables: {} }), functions: {} } as never), { name: "betterAuth" });
    await expect(first(start({ "../ember/ember.config.ts": { default: app } }).t)).rejects.toThrow("the app has a component of that name");
  });

  it("needs the app's auth.config.ts among the modules", async () => {
    const { "../ember/auth.config.ts": _, ...rest } = modules;
    const t = convexTest(schema, rest);
    open.push(t);
    register(t);
    await expect(first(t)).rejects.toThrow("ember/auth.config.ts, which is not among convexTest's modules");
    await expect(first(start({ "../ember/auth.config.ts": { default: {} } }).t)).rejects.toThrow("is not a defineAuth(...)");
  });

  it("without organizations: the auth database alone", async () => {
    const { create, find } = start({ "../ember/auth.config.ts": { default: defineAuth({ emailAndPassword: { enabled: true } }) }, "../ember/triggers.ts": {} });
    await create(user("Ana"));
    expect(await find("user")).toMatchObject({ name: "Ana" });
    await expect(find("organization")).rejects.toThrow('no model "organization"');
  });

  it("without the runtime, its optional peer: an error that names the package", async () => {
    const missing = Object.assign(new Error("Cannot find package '@freecorps/ember-runtime' imported from x"), { code: "ERR_MODULE_NOT_FOUND" });
    await expect(runtimeEntry(() => Promise.reject(missing))).rejects.toThrow("bun add @freecorps/ember-runtime");
    const other = new Error("ember-runtime is broken");
    await expect(runtimeEntry(() => Promise.reject(other))).rejects.toBe(other);
  });
});

/** The types: what a ported suite reads of an answer. */
export async function types(t: TestConvex, api: BetterAuthTestApi, app: AppDefinition) {
  const doc = await t.run((ctx) => ctx.runMutation(api.adapter.create, { input: { model: "user", data: {} } }));
  doc._id satisfies string;
  // @ts-expect-error no such component of the app
  componentsOf(app).betterAuth;
  // @ts-expect-error a handle is refused
  await t.mutation(api.adapter.create, { input: { model: "user", data: {} }, onCreateHandle: "x" });
}

// SQLite keeps the functions it is given where the collector does not look: one that holds the test keeps it for ever.
it("a test that is over is collected, with its auth database", async () => {
  v8.setFlagsFromString("--expose-gc");
  const gc = vm.runInNewContext("gc") as () => void;
  const over: WeakRef<object>[] = [];
  // Better Auth's databases, the only ones with a function. Not a spy, which would hold them.
  const { function: give } = DatabaseSync.prototype;
  DatabaseSync.prototype.function = function (this: DatabaseSync, ...args: Parameters<typeof give>) {
    over.push(new WeakRef(this));
    return give.apply(this, args);
  } as typeof give;
  onTestFinished(() => void (DatabaseSync.prototype.function = give));
  // (In a function of its own: this one, while it waits, would hold the last.)
  const run = async () => {
    const t = convexTest(schema, modules);
    await t.mutation(register(t).adapter.create, { input: user("Ana") });
    over.push(new WeakRef(await t.ember()));
  };
  await run();
  await run();
  expect(over.length).toBe(4);
  await vi.waitFor(() => {
    gc();
    // (How many, not which: `waitFor` keeps the error, which would keep them.)
    expect(over.filter((o) => o.deref() !== undefined).length).toBe(0);
  });
});
