// `ember migrate convex` on apps that use `@convex-dev/better-auth` (#238 item 1). The fixture app (fixtures/
// convex-better-auth, written for these tests: a local install with the organization plugin and teams) converts to its
// golden tree with nothing left for a person, passes `ember codegen` and tsc, and its functions behave in `emberTest`
// over the copied tables. The snippets hold each pattern with its negative case: what cannot be shown to be the same
// stays as it was, and is reported with the call that replaces it.
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { authReplicaTables, defineAuth, type EmberAuthConfig } from "@freecorps/ember-auth";
import { anyApi, EmberError, type GenericShards, type GenericTables, prepareAuthCommand, prepareAuthRead, type SchemaDefinition } from "@freecorps/ember-server";
import { emberTest } from "@freecorps/ember-testing";
import * as emberPlugins from "@freecorps/ember-auth/plugins";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { EMBER_PLUGINS } from "../src/migrate/auth-config.ts";
import { AUTO_INDEXES } from "../src/migrate/better-auth.ts";
import { migrateConvex, rootsJson, type MigrateResult } from "../src/migrate/index.ts";
import { app, AUTH, CONFIG, found, HEAD, HTTP, inAction, inQuery, message, project, read, ROOT, setup, snippet, verify } from "./better-auth-app.ts";

const FIXTURE = fileURLToPath(new URL("./fixtures/convex-better-auth/convex", import.meta.url));
const EXPECTED = fileURLToPath(new URL("./fixtures/convex-better-auth/expected", import.meta.url));

function tree(dir: string, root = dir, out: Record<string, string> = {}): Record<string, string> {
  for (const name of readdirSync(dir).sort()) {
    if (name === "_generated" || name === "node_modules") continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) tree(p, root, out);
    else out[relative(root, p).split(sep).join("/")] = readFileSync(p, "utf8");
  }
  return out;
}
afterAll(() => rmSync(ROOT, { recursive: true, force: true }));

describe("the fixture app: a local install with organizations", () => {
  const out = join(ROOT, "app", "ember");
  let r: MigrateResult;
  beforeAll(() => {
    project("app");
    r = migrateConvex({ src: FIXTURE, out });
  });

  it("writes the golden ember/ tree, with nothing left for a person", () => {
    const got = tree(out);
    if (process.env.UPDATE_GOLDEN) {
      rmSync(EXPECTED, { recursive: true, force: true });
      for (const [f, text] of Object.entries(got)) {
        mkdirSync(join(EXPECTED, f, ".."), { recursive: true });
        writeFileSync(join(EXPECTED, f), text);
      }
    }
    expect(got).toEqual(tree(EXPECTED));
    expect(r.findings.filter((f) => f.severity === "manual")).toEqual([]);
    expect(r.sync.blocked).toBe(0);
    expect(Object.keys(got).filter((f) => f.startsWith("betterAuth/"))).toEqual(["betterAuth/permissions.ts"]);
    expect(new Set(r.files.map((f) => f.file)).size).toBe(r.files.length);
  });

  it("is the same on a second run, --json included", () => {
    const again = migrateConvex({ src: FIXTURE, dryRun: true });
    expect(again.outputs).toEqual(r.outputs);
    expect(again.findings).toEqual(r.findings);
    expect(rootsJson(again)).toEqual(rootsJson(r));
  });

  it("is idempotent: converting the output again changes nothing", () => {
    const again = migrateConvex({ src: out, inPlace: true, dryRun: true });
    expect(again.outputs).toEqual({});
  });

  it("passes ember codegen and tsc", async () => {
    const v = await verify(out);
    expect(v).toEqual({ diagnostics: [], codegenWarnings: [] });
  }, 60_000);

  it("behaves as the Convex app did, in the organization's shard", async () => {
    const load = async (p: string) => (await import(pathToFileURL(join(out, p)).href)) as Record<string, unknown>;
    if (!existsSync(join(out, "_generated"))) await verify(out);
    const schema = (await load("schema.ts")).default as SchemaDefinition<GenericTables, GenericShards>;
    const t = emberTest({
      schema,
      modules: { projects: await load("projects.ts"), auth: await load("auth.ts") },
      replicas: authReplicaTables((await load("auth.config.ts")).default as EmberAuthConfig),
      defaultShard: "org:acme",
    });
    const user = (id: string, name: string) => ({ id, name, email: `${id}@example.test`, emailVerified: true, createdAt: 1, updatedAt: 1 });
    await t.seedReplica("auth:user", [user("u1", "Ana"), user("u2", "Bia"), user("u4", "Davi")]);
    await t.seedReplica("auth:organization", [{ id: "acme", name: "Acme", slug: "acme", createdAt: 1 }]);
    await t.seedReplica("auth:member", [
      { id: "m1", organizationId: "acme", userId: "u1", role: "owner", createdAt: 1 },
      { id: "m2", organizationId: "acme", userId: "u2", role: "member", createdAt: 2 },
    ]);
    const [ana, bia, eve] = ["u1", "u2", "u3"].map((subject) => t.withIdentity({ subject }));
    const { projects, auth } = anyApi as any;
    // `_id` is the Better Auth id, as Convex's component had it.
    expect(await ana!.query(auth.getCurrentUser, {})).toMatchObject({ _id: "u1", name: "Ana" });
    expect(await t.query(auth.getCurrentUser, {})).toBeNull();
    await expect(t.query(auth.getAuthUser, {})).rejects.toMatchObject({ code: "Unauthenticated", data: "Unauthenticated" });
    await ana!.mutation(projects.create, { organizationId: "acme", name: "Site" });
    expect(await bia!.query(projects.list, { organizationId: "acme" })).toMatchObject([{ name: "Site", createdBy: "u1" }]);
    await expect(bia!.mutation(projects.create, { organizationId: "acme", name: "No" })).rejects.toThrow(/Only owners/);
    await expect(eve!.query(projects.list, { organizationId: "acme" })).rejects.toMatchObject({ code: "Unauthenticated" });
    // Not "not a member": this shard cannot tell.
    await expect(ana!.query(projects.list, { organizationId: "other" })).rejects.toMatchObject({ code: "WrongShard" });
    // In the organization's shard "no such member" is an answer; where there is no copy, it is an error.
    const davi = t.withIdentity({ subject: "u4" });
    await expect(davi.query(projects.list, { organizationId: "acme" })).rejects.toMatchObject({ code: "NotAMember" });
    await expect(ana!.query(projects.list, { organizationId: "acme" }, { shard: "global:main" })).rejects.toMatchObject({ code: "WrongShard" });
    await expect(ana!.query(projects.members, { organizationId: "acme", paginationOpts: { numItems: 1, cursor: null } }, { shard: "org:new" })).rejects.toMatchObject({ code: "Unavailable" });
    const page = (await ana!.query(projects.members, { organizationId: "acme", paginationOpts: { numItems: 1, cursor: null } })) as { page: unknown[]; isDone: boolean };
    expect(page).toMatchObject({ page: [{ _id: "m1", userId: "u1" }], isDone: false });
    expect(page.page[0]).not.toHaveProperty("_creationTime");
    // Its commands are written with the mutation; the Auth DO applies them.
    await ana!.mutation(projects.renameOrganization, { organizationId: "acme", name: "Acme" });
    await expect(bia!.mutation(projects.renameOrganization, { organizationId: "acme", name: "No" })).rejects.toThrow(/Only owners/);
  });

  it("its action helpers answer as the component did when no row matches: updateOne threw, deleteOne did nothing", async () => {
    const { authUpdateOne } = (await import(pathToFileURL(join(out, "authCompat.ts")).href)) as { authUpdateOne: (...a: unknown[]) => Promise<unknown> };
    const ctx = (update: () => Promise<unknown>, shard = "global:main") => ({ shard, authAdmin: { member: { update } } });
    expect(await authUpdateOne(ctx(async () => ({ id: "m1", role: "admin" })), "member", [], {})).toEqual({ id: "m1", _id: "m1", role: "admin" });
    const none = () => Promise.reject(new EmberError("NotFound", "no row"));
    for (const shard of ["global:main", "org:acme"]) await expect(authUpdateOne(ctx(none, shard), "member", [{ field: "id", value: "m9" }], {})).rejects.toMatchObject({ code: "NotFound" });
    await expect(authUpdateOne(ctx(() => Promise.reject(new EmberError("CommandRefused" as never, "refused"))), "member", [], {})).rejects.toThrow("refused");
  });

  it("a write its shard may not make undoes the whole mutation, instead of being refused after its commit", async () => {
    const load = async (p: string) => (await import(pathToFileURL(join(out, p)).href)) as Record<string, unknown>;
    if (!existsSync(join(out, "_generated"))) await verify(out);
    const schema = (await load("schema.ts")).default as SchemaDefinition<GenericTables, GenericShards>;
    const { mutation, query } = (await load("_generated/server.js")) as Record<"mutation" | "query", (d: unknown) => unknown>;
    const { authCommands } = (await load("authCompat.ts")) as { authCommands: (ctx: unknown, model: string) => Record<string, (...a: unknown[]) => unknown> };
    const send = (model: string, op: string, ...a: unknown[]) => async (shard: string) => {
      const f = emberTest({
        schema,
        modules: { w: { send: mutation({ args: {}, handler: (ctx: any) => { ctx.db.insert("projects", { organizationId: "acme", name: "x", createdBy: "u1" }); authCommands(ctx, model)[op]!(...a); } }), all: query({ args: {}, handler: (ctx: any) => ctx.db.query("projects").collect() }) } },
        replicas: authReplicaTables((await load("auth.config.ts")).default as EmberAuthConfig),
        defaultShard: shard,
      });
      if (shard !== "org:new") await f.seedReplica("auth:organization", [{ id: "acme", name: "Acme", slug: "acme", createdAt: 1 }]);
      if (shard !== "org:new") await f.seedReplica("auth:member", [{ id: "m1", organizationId: "acme", userId: "u1", role: "owner", createdAt: 1 }]);
      if (shard !== "org:new") await f.seedReplica("auth:invitation", [{ id: "i1", organizationId: "acme", email: "b@example.test", status: "pending", expiresAt: 5, createdAt: 1, inviterId: "u1" }]);
      const code = await f.mutation((anyApi as any).w.send, {}).then(() => "sent", (e: { code?: string }) => e.code);
      return [code, (await f.query((anyApi as any).w.all, {}) as unknown[]).length];
    };
    const [sent, refused, invalid, missing] = [["sent", 1], ["WrongShard", 0], ["ValidationError", 0], ["NotFound", 0]];
    const id = (value: unknown, field = "id") => [{ field, value }];
    expect(await send("member", "delete", id("m1"))("org:acme")).toEqual(sent);
    expect(await send("member", "delete", id("m9"))("org:acme")).toEqual(refused);
    expect(await send("member", "delete", id("m9"))("global:main")).toEqual(sent);
    expect(await send("member", "deleteMany", id("other", "organizationId"))("org:acme")).toEqual(refused);
    expect(await send("team", "create", { name: "t", organizationId: "other", createdAt: 1 })("org:acme")).toEqual(refused);
    expect(await send("user", "update", id("u1"), { image: "x" })("org:acme")).toEqual(refused);
    expect(await send("session", "deleteMany", id("u1", "userId"))("org:acme")).toEqual(refused);
    expect(await send("member", "update", id("m1"), { role: "admin" })("org:acme")).toEqual(sent);
    // Whose organization it is, said beside: not a way past the model (M2), and only as the string itself (minor 2).
    for (const model of ["user", "session"]) expect(await send(model, "delete", [...id("u1"), ...id("acme", "organizationId")])("org:acme"), model).toEqual(invalid);
    for (const own of [["acme"], { toString: () => "acme" }, 5, null, true]) expect(await send("member", "deleteMany", id(own, "organizationId"))("org:acme")).toEqual(invalid);
    // An OR names no row, and its values are checked all the same; so are the fields under another operator.
    const either = (value: unknown, field = "organizationId") => [{ field, value, connector: "OR" }, { field: "role", value: "x", connector: "OR" }];
    expect(await send("member", "deleteMany", either(123))("global:main")).toEqual(invalid);
    expect(await send("member", "deleteMany", either("acme", "nope"))("global:main")).toEqual(invalid);
    expect(await send("member", "deleteMany", [{ field: "nope", operator: "ne", value: "x" }])("global:main")).toEqual(invalid);
    for (const operator of ["in", "not_in"]) {
      for (const value of ["owner", ["owner", 1]]) expect(await send("member", "deleteMany", [{ field: "role", operator, value }])("global:main"), operator).toEqual(invalid);
      expect(await send("member", "deleteMany", [{ field: "role", operator, value: ["owner"] }])("global:main"), operator).toEqual(sent);
      expect(await send("member", "deleteMany", [{ field: "organizationId", operator, value: ["acme"] }])("org:acme"), operator).toEqual(refused);
    }
    expect(await send("member", "deleteMany", either("acme"))("org:acme")).toEqual(refused);
    expect(await send("member", "deleteMany", either("acme"))("global:main")).toEqual(sent);
    // What the Auth DO would refuse, or find out, only after the commit.
    expect(await send("organization", "update", id("acme"), { slug: "new" })("org:acme")).toEqual(invalid);
    expect(await send("member", "update", id("m1"), { userId: "u2" })("org:acme")).toEqual(invalid);
    expect(await send("member", "update", id("m1"), { organizationId: "acme" })("org:acme")).toEqual(invalid);
    expect(await send("member", "update", id("m1"), { id: "m2" })("org:acme")).toEqual(invalid);
    expect(await send("member", "update", id("m1"), {})("org:acme")).toEqual(invalid);
    expect(await send("member", "update", id("m1"), { role: null })("org:acme")).toEqual(invalid);
    expect(await send("member", "update", id("m1"), { role: 1 })("org:acme")).toEqual(invalid);
    expect(await send("member", "update", id("m1"), { nickname: "x" })("org:acme")).toEqual(invalid);
    expect(await send("member", "create", { organizationId: "acme", userId: "u2", role: "member" })("org:acme")).toEqual(invalid);
    expect(await send("member", "create", { organizationId: "acme", userId: "u2", role: "member", createdAt: NaN })("org:acme")).toEqual(invalid);
    expect(await send("team", "create", { name: "t", organizationId: "acme", createdAt: 1, memberCount: 3 })("global:main")).toEqual(invalid);
    expect(await send("user", "create", { name: "x", email: "x@example.test" })("global:main")).toEqual(invalid);
    expect(await send("session", "update", id("s1"), { activeOrganizationId: "acme" })("global:main")).toEqual(invalid);
    expect(await send("organization", "deleteMany", id("acme"))("org:acme")).toEqual(invalid);
    expect(await send("passkey", "delete", id("p1"))("global:main")).toEqual(invalid);
    // The component's `updateOne` threw when no row matched: every equality, in a shard whose copy says so (B1).
    expect(await send("member", "update", [...id("m9"), ...id("acme", "organizationId")], { role: "admin" })("org:acme")).toEqual(missing);
    expect(await send("member", "update", [...id("m1"), ...id("admin", "role")], { role: "owner" })("org:acme")).toEqual(missing);
    expect(await send("member", "update", [...id("m1"), ...id("owner", "role")], { role: "admin" })("org:acme")).toEqual(sent);
    // …and every other clause, as Better Auth's SQL answers it: the invitation's `role` is null.
    const update = (model: string, row: string, field: string, operator: string, value: unknown) => send(model, "update", [...id(row), { field, operator, value }], model === "member" ? { role: "admin" } : { status: "canceled" })("org:acme");
    expect(await update("member", "m1", "role", "in", ["admin", "owner"])).toEqual(sent);
    expect(await update("member", "m1", "role", "in", ["admin", "member"])).toEqual(missing);
    expect(await update("member", "m1", "role", "in", [])).toEqual(missing);
    expect(await update("member", "m1", "role", "not_in", ["admin", "member"])).toEqual(sent);
    expect(await update("member", "m1", "role", "not_in", ["admin", "owner"])).toEqual(missing);
    expect(await update("member", "m1", "role", "not_in", [])).toEqual(sent);
    expect(await update("invitation", "i1", "status", "in", ["pending"])).toEqual(sent);
    expect(await update("invitation", "i1", "role", "eq", "admin")).toEqual(missing);
    expect(await update("invitation", "i1", "role", "in", ["admin"])).toEqual(missing);
    expect(await update("invitation", "i1", "role", "not_in", ["admin"])).toEqual(missing);
    expect(await update("invitation", "i1", "role", "not_in", [])).toEqual(sent);
    for (const operator of ["in", "not_in"]) expect(await update("invitation", "i1", "role", operator, ["admin", null])).toEqual(invalid);
    for (const operator of ["ne", "lt", "lte", "gt", "gte", "contains", "starts_with", "ends_with"]) expect(await update("member", "m1", "role", operator, "owner"), operator).toEqual(invalid);
    expect(await update("invitation", "i1", "expiresAt", "not_in", [6])).toEqual(sent);
    expect(await update("invitation", "i1", "expiresAt", "not_in", [5.5])).toEqual(invalid);
    // An OR, and a row that no `id` names: not "no such row", which is not known.
    expect(await send("member", "update", [...id("acme", "organizationId"), ...id("u1", "userId")], { role: "admin" })("org:acme")).toEqual(invalid);
    expect(await send("organization", "update", [...id("acme"), { field: "name", value: "Acme", connector: "OR" }], { name: "x" })("org:acme")).toEqual(refused);
    expect(await send("organization", "update", id("acme"), { name: "x" })("global:main")).toEqual(refused);
    expect(await send("organization", "update", id("new"), { name: "x" })("org:new")).toEqual(["Unavailable", 0]);
  });

  it("null finds the row whose field is missing, as the component did, and no other", async () => {
    const load = async (p: string) => (await import(pathToFileURL(join(out, p)).href)) as Record<string, unknown>;
    if (!existsSync(join(out, "_generated"))) await verify(out);
    const { query } = (await load("_generated/server.js")) as { query: (d: unknown) => unknown };
    const { authCopyFindOne } = (await load("authCompat.ts")) as { authCopyFindOne: (...a: unknown[]) => { id: string } | null };
    const t = emberTest({
      schema: (await load("schema.ts")).default as SchemaDefinition<GenericTables, GenericShards>,
      modules: { r: { noImage: query({ args: {}, handler: (ctx: any) => ["u1", "u2"].map((id) => authCopyFindOne(ctx, "user", { id }, { image: null })?.id ?? null) }) } },
      replicas: authReplicaTables((await load("auth.config.ts")).default as EmberAuthConfig),
      defaultShard: "org:acme",
    });
    const user = { email: "a@example.test", name: "Ana", emailVerified: true, createdAt: 1, updatedAt: 1 };
    await t.seedReplica("auth:user", [{ ...user, id: "u1" }, { ...user, id: "u2", image: "https://example.test/i.png" }]);
    expect(await t.query((anyApi as any).r.noImage, {})).toEqual(["u1", null]);
  });

  // Convex refused the call: `value` is not optional in the component's arguments. A clause that is dropped reads every row.
  it("a `where` value that is undefined at run time is refused, and never widens what is read or deleted", async () => {
    const load = async (p: string) => (await import(pathToFileURL(join(out, p)).href)) as Record<string, unknown>;
    if (!existsSync(join(out, "_generated"))) await verify(out);
    const { query } = (await load("_generated/server.js")) as { query: (d: unknown) => unknown };
    const copy = (await load("authCompat.ts")) as Record<"authCopyFindOne" | "authCopyFindPage", (...a: unknown[]) => any>;
    const page = { numItems: 10, cursor: null };
    const reads: Record<string, (ctx: any, none: undefined) => unknown> = {
      one: (ctx, none) => copy.authCopyFindOne(ctx, "user", { id: none }),
      oneOfTheRest: (ctx, none) => copy.authCopyFindOne(ctx, "user", { id: "u1" }, { image: none }),
      page: (ctx, none) => copy.authCopyFindPage(ctx, "member", { organizationId: none }, {}, page),
      pageOfTheRest: (ctx, none) => copy.authCopyFindPage(ctx, "member", { organizationId: "acme" }, { userId: none }, page),
      known: (ctx) => copy.authCopyFindPage(ctx, "member", { organizationId: "acme" }, { userId: "u1" }, page).page.map((x: { id: string }) => x.id),
    };
    const t = emberTest({
      schema: (await load("schema.ts")).default as SchemaDefinition<GenericTables, GenericShards>,
      modules: { r: Object.fromEntries(Object.entries(reads).map(([n, f]) => [n, query({ args: {}, handler: (ctx: any) => f(ctx, undefined) })])) as never },
      replicas: authReplicaTables((await load("auth.config.ts")).default as EmberAuthConfig),
      defaultShard: "org:acme",
    });
    await t.seedReplica("auth:organization", [{ id: "acme", name: "Acme", slug: "acme", createdAt: 1 }]);
    await t.seedReplica("auth:user", [{ email: "a@example.test", name: "Ana", emailVerified: true, createdAt: 1, updatedAt: 1, id: "u1" }]);
    await t.seedReplica("auth:member", ["u1", "u2"].map((userId, i) => ({ id: `m${i}`, organizationId: "acme", userId, role: "member", createdAt: 1 })));
    const ask = (n: string) => t.query((anyApi as any).r[n], {});
    expect(await ask("known")).toEqual(["m0"]);
    for (const n of ["one", "oneOfTheRest", "pageOfTheRest"]) await expect(ask(n), n).rejects.toThrow(/the value of "\w+" is undefined/);
    await expect(ask("page")).rejects.toThrow(/this shard has only the rows of its own organization/);
  });
  it("in an action too, before anything is asked of Better Auth", async () => {
    const file = join(project("undefined"), "authCompat.ts");
    const where = '[{ field: "organizationId", value: args.a }, { field: "userId", value: args.b }]';
    const r = app(["findOne", "findMany"].map((op, i) => inAction(read(op, `{ model: "member", where: ${where}${op === "findMany" ? ", paginationOpts: { cursor: null, numItems: 5 }" : ""} }`)).replace("const f ", `const f${i} `)).join("") + `export const f2 = action({ args: { a: v.string(), b: v.string() }, handler: async (ctx, args) => {\n  await ctx.runMutation(components.betterAuth.adapter.deleteMany, { input: { model: "member", where: ${where} }, paginationOpts: { cursor: null, numItems: 100 } });\n} });\n`);
    writeFileSync(file, r.outputs["authCompat.ts"]!);
    const m = (await import(pathToFileURL(file).href)) as Record<string, (...a: unknown[]) => Promise<unknown>>;
    // The checks that `ctx.authAdmin` makes before it asks the Auth DO; `asked`: what gets that far.
    const asked: unknown[] = [];
    const read1 = (op: "findOne" | "findMany") => async (w: unknown, o?: never) => (asked.push(prepareAuthRead("global:main", "member", op, w, o).query.where), op === "findOne" ? null : []);
    const ctx = { shard: "global:main", authAdmin: { member: { findOne: read1("findOne"), findMany: read1("findMany"), deleteMany: async (w: unknown) => asked.push(prepareAuthCommand("global:main", "member", "deleteMany", w, undefined, undefined)) } } };
    const by = (value: unknown) => [{ field: "organizationId", value: "acme" }, { field: "userId", value }];
    await m.authFindOne!(ctx, "member", by("u1"));
    expect(asked).toEqual([by("u1")]);
    for (const f of [() => m.authFindOne!(ctx, "member", by(undefined)), () => m.authFindPage!(ctx, "member", by(undefined), 5), () => m.authDeleteMany!(ctx, "member", by(undefined))]) await expect(f()).rejects.toThrow(/where\[1\] needs a value/);
    expect(asked).toHaveLength(1);
  });

  it("only a plain equality that every row must meet names the row a mutation writes", async () => {
    const { authCommands } = (await import(pathToFileURL(join(out, "authCompat.ts")).href)) as { authCommands: (ctx: unknown, model: string) => Record<string, (...a: unknown[]) => unknown> };
    const issued: unknown[] = [];
    const command = (...a: unknown[]) => issued.push(a);
    const none = { withIndex: () => none, first: () => null };
    const member = authCommands({ shard: "org:acme", db: { query: () => none }, authCommands: { member: { update: command, delete: command, deleteMany: command } } }, "member");
    const own = { field: "organizationId", value: "acme" };
    const other = { field: "id", value: "m9" };
    for (const where of [[{ ...own, operator: "ne" }], [{ ...own, operator: "in", value: ["acme"] }], [{ ...own, connector: "OR" }, { ...other, connector: "OR" }], [own, { ...other, connector: "OR" }]]) {
      for (const op of ["delete", "deleteMany"]) expect(() => member[op]!(where)).toThrow(expect.objectContaining({ code: "WrongShard" }));
      expect(() => member.update!(where, { role: "admin" })).toThrow(expect.objectContaining({ code: "WrongShard" }));
    }
    expect(issued).toEqual([]);
    member.deleteMany!([{ ...own, operator: "eq", connector: "AND" }]);
    expect(issued).toHaveLength(1);
  });

  it("an update does not look for its row by a field that holds a list", async () => {
    const r = app(`export const f = mutation({ args: { a: v.string() }, handler: async (ctx, args) => { await ctx.runMutation(components.betterAuth.adapter.updateOne, { input: { model: "member", where: [{ field: "_id", value: args.a }], update: { role: "admin" } } }); } });\n`, {
      plugins: 'organization({ schema: { member: { additionalFields: { tags: { type: "string[]", required: false } } } } }), ',
    });
    const file = join(project("lists"), "authCompat.ts");
    writeFileSync(file, r.outputs["authCompat.ts"]!);
    const { authCommands } = (await import(pathToFileURL(file).href)) as { authCommands: (ctx: unknown, model: string) => Record<string, (...a: unknown[]) => unknown> };
    const table = { withIndex: () => table, first: () => ({ id: "m1", role: "owner", tags: ["a"] }) };
    const issued: unknown[] = [];
    const member = authCommands({ shard: "org:acme", db: { query: () => table, replicaStatus: () => ({ state: "ready" }) }, authCommands: { member: { update: (...a: unknown[]) => issued.push(a) } } }, "member");
    const id = { field: "id", value: "m1" };
    for (const tags of [{ field: "tags", value: ["a"] }, { field: "tags", operator: "in", value: [["a"]] }, { field: "tags", operator: "not_in", value: [["b"]] }]) {
      expect(() => member.update!([id, tags], { role: "admin" })).toThrow(expect.objectContaining({ code: "ValidationError", message: expect.stringContaining('takes no "tags" here') }));
    }
    expect(issued).toEqual([]);
    member.update!([id], { role: "admin" });
    expect(issued).toHaveLength(1);
  });

  it("its action helpers never take another organization's row for no row", async () => {
    const m = (await import(pathToFileURL(join(out, "authCompat.ts")).href)) as Record<string, (...a: unknown[]) => Promise<unknown>>;
    // What ctx.authAdmin answers: outside global:main, only of the shard's own organization, and null for the rest.
    const ctx = (shard: string, row: unknown = null) => ({ shard, runAction: () => {}, auth: { getUserIdentity: async () => ({ subject: "u1" }) }, authAdmin: { user: { findOne: async () => row }, member: { findOne: async () => row }, organization: { findOne: async () => row } } });
    const id = (value: string, field = "id") => [{ field, value }];
    expect(await m.authFindOne!(ctx("global:main"), "member", id("m9"))).toBeNull();
    await expect(m.authFindOne!(ctx("org:acme"), "member", id("m9"))).rejects.toMatchObject({ code: "WrongShard" });
    await expect(m.authFindOne!(ctx("org:acme"), "organization", id("other"))).rejects.toMatchObject({ code: "WrongShard" });
    expect(await m.authFindOne!(ctx("org:acme"), "member", [...id("m9"), ...id("acme", "organizationId")])).toBeNull();
    expect(await m.authFindOne!(ctx("org:acme", { id: "m1" }), "member", id("m1"))).toEqual({ id: "m1", _id: "m1" });
    // Only a plain equality that every row must meet names the organization.
    const own = { field: "organizationId", value: "acme" };
    for (const where of [[{ ...own, operator: "ne" }], [{ ...own, connector: "OR" }, { field: "id", value: "m9", connector: "OR" }], [own, { field: "id", value: "m9", connector: "OR" }]]) {
      await expect(m.authFindOne!(ctx("org:acme"), "member", where)).rejects.toMatchObject({ code: "WrongShard" });
    }
    expect(await m.authFindOne!(ctx("org:acme"), "member", [{ ...own, operator: "eq", connector: "AND" }])).toBeNull();
    // An organization's shard gets part of a user's row: a field like `banned` would be missing, not false.
    await expect(m.authFindOne!(ctx("org:acme", { id: "u1" }), "user", id("u1"))).rejects.toMatchObject({ code: "WrongShard" });
    await expect(m.getAuthUser!(ctx("org:acme", { id: "u1" }))).rejects.toMatchObject({ code: "WrongShard" });
    expect(await m.getAuthUser!(ctx("global:main", { id: "u1" }))).toEqual({ id: "u1", _id: "u1" });
  });
});

it("takes Better Auth's plugins from Ember's entry, which has every name of theirs", async () => {
  const root = join(AUTH, "node_modules", "better-auth");
  const { exports } = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { exports: Record<string, { default?: string; import?: string | { default: string } } | string> };
  const load = async (key: string) => {
    const e = exports[key]!;
    const file = typeof e === "string" ? e : (e.default ?? (typeof e.import === "string" ? e.import : e.import!.default));
    return Object.keys((await import(pathToFileURL(join(root, file)).href)) as object);
  };
  const modules = Object.keys(exports).map((k) => k.replace(/^\./, "better-auth")).filter((m) => EMBER_PLUGINS.test(m));
  expect(modules.length).toBeGreaterThan(20);
  const ours = Object.keys(emberPlugins);
  for (const m of modules) expect(ours, m).toEqual(expect.arrayContaining(await load(m.replace("better-auth", "."))));
  expect(ours).toContain("apiKey");
  const r = app("", { plugins: "organization(), magicLink({ sendMagicLink: async () => {} }), " });
  expect(r.outputs["auth.config.ts"]).toContain('import { magicLink, organization } from "@freecorps/ember-auth/plugins";');
});

it("knows the indexes every copied table has", () => {
  const tables = authReplicaTables(defineAuth({ plugins: [emberPlugins.organization({ teams: { enabled: true } })], ember: { replicate: { organization: true } } }));
  const byModel = Object.fromEntries(tables.map((t) => [t.name.slice("auth:".length), (t.indexes ?? []).map((i) => i.fields)]));
  const sorted = (x: string[][]) => x.map((f) => f.join()).sort();
  expect(Object.fromEntries(Object.entries(byModel).map(([m, x]) => [m, sorted(x)]))).toEqual(Object.fromEntries(Object.entries(AUTO_INDEXES).map(([m, f]) => [m, sorted(f.map((x) => [x]))])));
});

describe("the signed-in user", () => {
  it("a helper that only forwards to the component becomes synchronous, and what awaited it too", () => {
    const r = app(`async function me(ctx: QueryCtx) {
  return await authComponent.safeGetAuthUser(ctx);
}
async function mustBeMe(ctx: QueryCtx) {
  const user = await me(ctx);
  if (!user) throw new Error("no");
  return user;
}
export const f = query({ args: {}, handler: async (ctx) => (await mustBeMe(ctx)).name });
`);
    const text = r.outputs["a.ts"]!;
    expect(text).toContain("function me(ctx: QueryCtx) {\n  return safeGetAuthUser(ctx);");
    expect(text).toContain("  const user = me(ctx);");
    expect(text).toContain("handler: (ctx) => mustBeMe(ctx).name");
    expect(r.outputs["authCompat.ts"]).toContain("const user = ctx.auth.user();");
    expect(found(r)).toEqual(["review auth-user"]);
  });

  it("in an action it is ctx.authAdmin, and the report says so", () => {
    const r = app("export const f = action({ args: {}, handler: async (ctx) => (await authComponent.getAuthUser(ctx)).name });\n");
    expect(r.outputs["a.ts"]).toContain("handler: async (ctx) => (await getAuthUser(ctx)).name");
    const m = r.findings.find((f) => f.code === "auth-user")!.message;
    expect(m).toContain("ctx.authAdmin.user.findOne");
    expect(m).not.toContain("ctx.auth.user()");
  });

  it("without organizations there is no copy: the token's claims, and getAnyUserById in a query is reported", () => {
    const r = app("export const f = query({ args: {}, handler: async (ctx) => await authComponent.getAuthUser(ctx) });\nexport const g = query({ args: {}, handler: async (ctx) => await authComponent.getAnyUserById(ctx, \"x\") });\n", { plugins: "" });
    expect(r.outputs["authCompat.ts"]).not.toContain("ctx.auth.user()");
    expect(r.outputs["authCompat.ts"]).toContain("identity.claims");
    expect(r.outputs["auth.config.ts"]).not.toContain("replicate");
    expect(found(r)).toEqual(["review auth-user", "manual auth-adapter"]);
  });

  it("negative: Better Auth's server API does I/O, so a mutation that awaits it stays async", () => {
    const r = app(`export const f = mutation({ args: {}, handler: async (ctx) => {
  const { auth, headers } = await authComponent.getAuth(createAuth, ctx);
  await auth.api.updateUser({ body: { name: "x" }, headers });
} });
export const g = query({ args: {}, handler: async (ctx) => await createAuth(ctx).api.getSession({ headers: new Headers() }) });
`);
    expect(r.outputs["a.ts"]).toContain("handler: async (ctx) => {\n  const { auth, headers } = await authComponent.getAuth(createAuth, ctx);");
    expect(found(r)).toEqual(["manual async-handler", "manual async-handler"]);
    // The module still loads: the names stand for values that throw when used.
    expect(r.outputs["auth.ts"]).toContain('export const createAuth = notConverted("createAuth");');
    expect(app(`export const f = action({ args: {}, handler: async (ctx) => await authComponent.getHeaders(ctx) });\n`).findings.map((x) => x.code)).toContain("auth-api");
  });
});

describe("adapter reads", () => {
  it("in a query: the copied table, by an automatic index, a declared one, or the id", () => {
    const one = app(inQuery(read("findMany", '{ model: "member", where: [{ field: "organizationId", value: args.a }], paginationOpts: { numItems: 5, cursor: null } }')));
    expect(one.outputs["a.ts"]).toContain('=> authCopyFindPage(ctx, "member", { organizationId: args.a }, {}, { numItems: 5, cursor: null }) });');
    expect(one.outputs["auth.config.ts"]).toContain("replicate: { organization: true }");
    const two = app(inQuery(read("findOne", '{ model: "member", where: [{ field: "userId", value: args.a }, { field: "organizationId", value: args.b }] }')));
    // A membership check never waits on an index of the app's own (`IndexNotReady`): one user's rows, then a filter.
    expect(two.outputs["a.ts"]).toContain('=> authCopyFindOne(ctx, "member", { userId: args.a }, { organizationId: args.b }) });');
    expect(two.outputs["auth.config.ts"]).toContain("replicate: { organization: true } }");
    // Every member of an organization, by role: an index, and the report says it was declared.
    const role = app(inQuery(read("findMany", '{ model: "member", where: [{ field: "role", value: args.a }, { field: "organizationId", value: args.b }], paginationOpts: { numItems: 5, cursor: null } }')));
    expect(role.outputs["a.ts"]).toContain('authCopyFindPage(ctx, "member", { organizationId: args.b, role: args.a }, {}, ');
    expect(role.outputs["auth.config.ts"]).toContain('member: { indexes: { by_organizationId_role: ["organizationId", "role"] } }');
    const review = role.findings.find((f) => f.code === "auth-read")!.message;
    expect(review).toMatch(/needs the index `by_organizationId_role`, declared in ember\/auth\.config\.ts.*`IndexNotReady`.*comma-separated/);
    const id = app(inQuery(read("findOne", '{ model: "invitation", where: [{ field: "_id", value: args.a }, { field: "status", value: "pending" }] }')));
    expect(id.outputs["a.ts"]).toContain('authCopyFindOne(ctx, "invitation", { id: args.a }, { status: "pending" })');
    for (const r of [one, two, role, id]) expect(found(r)).toEqual(["review auth-read"]);
  });

  it("a value awaited in place: converted with the function, reported when the function stays async", () => {
    const call = read("findOne", '{ model: "member", where: [{ field: "userId", value: (await me(ctx))._id }, { field: "organizationId", value: args.a }] }');
    const me = (body: string) => `async function me(ctx: QueryCtx) {\n  ${body}\n  return await authComponent.getAuthUser(ctx);\n}\n${inQuery(call)}`;
    const sync = app(me(""));
    expect(sync.outputs["a.ts"]).toContain('{ userId: me(ctx)._id }, { organizationId: args.a }');
    expect(found(sync)).toEqual(["review auth-user", "review auth-read"]);
    const async = app(me('await fetch("https://example.test");'));
    expect(async.outputs["a.ts"]).toContain(call);
    expect(message(async, "auth-adapter")).toMatch(/awaited in place/);
  });

  it("in an action: ctx.authAdmin", () => {
    const r = app(inAction(read("findOne", '{ model: "session", where: [{ field: "_id", value: args.a }] }')));
    expect(r.outputs["a.ts"]).toContain('await authFindOne(ctx, "session", [{ field: "id", value: args.a }])');
    expect(found(r)).toEqual(["review auth-read"]);
    const page = app(inAction(read("findMany", '{ model: "member", where: [{ field: "organizationId", value: args.a }], paginationOpts: { cursor: null, numItems: 50 } }')));
    expect(page.outputs["a.ts"]).toContain('authFindPage(ctx, "member", [{ field: "organizationId", value: args.a }], 50)');
  });

  const m = '"member"';
  it.each<[string, RegExp]>([
    // Rows of every organization: no shard holds them.
    [`{ model: ${m}, where: [{ field: "userId", value: args.a }] }`, /every organization/],
    [`{ model: ${m} }`, /every organization/],
    [`{ model: "session", where: [{ field: "token", value: args.a }] }`, /only in the Auth Durable Object/],
    [`{ model: args.a, where: [] }`, /not a literal name/],
    [`{ model: ${m}, where: args.a }`, /not an inline list/],
    [`{ model: ${m}, where: [{ field: args.b, value: args.a }] }`, /no literal field/],
    [`{ model: ${m}, where: [{ field: "organizationId", value: args.a }, { field: "role", operator: "in", value: ["x"] }] }`, /other than equality/],
    [`{ model: ${m}, where: [{ field: "organizationId", value: args.a }, { field: "userId", value: args.b, connector: "OR" }] }`, /an OR/],
    // Another organization may have it: this shard cannot say that nobody does.
    [`{ model: "organization", where: [{ field: "slug", value: args.a }] }`, /cannot say that no such row exists/],
    [`{ model: "user", where: [{ field: "email", value: args.a }] }`, /cannot say that no such row exists/],
    [`{ model: ${m}, where: [{ field: "organizationId", value: args.a }, { field: "role", value: "x", operator: args.b }] }`, /not a literal/],
    [`{ model: ${m}, where: [{ field: "organizationId", value: args.a }, { field: "role", value: "x", mode: "insensitive" }] }`, /has a `mode`, which/],
    [`{ model: ${m}, where: [{ field: "organizationId", value: args.a, ...args }] }`, /not an inline object/],
    [`{ model: ${m}, where: [{ field: "organizationId", value: args.a }, { field: "organizationId", value: args.b }] }`, /names a field twice/],
    [`{ model: ${m}, where: [{ field: "organizationId", value: args.a }], sortBy: { field: "createdAt", direction: "desc" } }`, /`sortBy`/],
    [`{ model: ${m}, where: [{ field: "organizationId", value: args.a }], offset: 1 }`, /`offset`/],
    [`{ model: ${m}, where: [{ field: "organizationId", value: args.a }], join: { user: true } }`, /`join`/],
    [`{ model: ${m}, where: [{ field: "organizationId", value: args.a }], select: ["role"] }`, /`select`/],
    [`{ ...args, model: ${m} }`, /spread/],
    [`{ model: "team", where: [{ field: "organizationId", value: args.a }] }`, /teams are not on/],
  ])("negative: not shown to be the same in a query, so left as it was, and reported with its target: %s", (args, why) => {
    const r = app(inQuery(read("findOne", args)));
    expect(r.outputs["a.ts"]).toContain(read("findOne", args));
    expect(found(r)).toEqual(["manual auth-adapter"]);
    expect(message(r, "auth-adapter")).toMatch(why);
    expect(message(r, "auth-adapter")).toContain("ctx.authAdmin");
  });

  it.each<[string, RegExp]>([
    ['{ model: "member", where: [{ field: "role", operator: "in", value: ["x"] }] }', /more than equalities/],
    ['{ model: "member", where: [{ field: "role", value: null }] }', /more than equalities/],
    ['{ model: "rateLimit", where: [{ field: "key", value: args.a }] }', /no model `rateLimit`/],
    ['{ model: "member" }', /no `where`/],
    ['{ model: "member", where: [{ field: "userId", value: args.a }, { field: "userId", value: args.b }] }', /names a field twice/],
    ['{ model: "session", where: [{ field: "token", value: args.a }] }', /names `token`, a secret/],
    ['{ model: "member", where: [{ field: "userId", value: args.a }], select: ["role"] }', /`select`/],
    ['{ model: "member", where: [{ field: "userId", value: args.a }], sortBy: { field: "createdAt", direction: "desc" } }', /`sortBy`/],
    ['{ model: "member", where: [{ field: "userId", value: args.a }], offset: 1 }', /`offset`/],
    ['{ model: "member", where: [{ field: "userId", value: args.a }], join: { user: true } }', /`join`/],
  ])("negative: the same in an action: %s", (args, why) => {
    const r = app(inAction(read("findOne", args)));
    expect(r.outputs["a.ts"]).toContain(read("findOne", args));
    expect(message(r, "auth-adapter")).toMatch(why);
  });

  it("negative: a cursor, too many rows, a helper of every kind of function, a part handed on, a write", () => {
    const cursor = app(inAction(read("findMany", '{ model: "member", where: [], paginationOpts: { cursor: args.a, numItems: 5 } }')));
    expect(message(cursor, "auth-adapter")).toMatch(/pages with a cursor/);
    for (const [more, name] of [["maximumRowsRead: 50", "maximumRowsRead"], ["...JSON.parse(args.a)", "...JSON.parse(args.a)"]] as const) {
      const said = message(app(inAction(read("findMany", `{ model: "member", where: [], paginationOpts: { cursor: null, numItems: 5, ${more} } }`))), "auth-adapter");
      expect(said).toContain(`its page has \`${name}\`, which \`ctx.authAdmin\` has no counterpart for`);
      expect(said).not.toContain("cursor");
    }
    const many = app(inAction(read("findMany", '{ model: "member", where: [], paginationOpts: { cursor: null, numItems: 1000 } }')));
    expect(message(many, "auth-adapter")).toMatch(/reads 1000 rows at once/);
    const mixed = app(`export async function memberOf(ctx: QueryCtx | ActionCtx, id: string) {\n  await fetch("https://example.test");\n  return await ${read("findOne", '{ model: "member", where: [{ field: "_id", value: id }] }')};\n}\nexport const f = query({ args: {}, handler: async (ctx) => await memberOf(ctx, "x") });\nexport const g = action({ args: {}, handler: async (ctx) => await memberOf(ctx, "x") });\n`);
    expect(message(mixed, "auth-adapter")).toMatch(/helper of queries, mutations and actions/);
    const handed = app("export const reader = components.betterAuth.adapter.findOne;\nexport const reads = [reader];\n");
    expect(message(handed, "auth-adapter")).toMatch(/hands the Better Auth component to other code/);
  });

  it("says when a findOne may answer another of several rows, and names the index when there is no config", () => {
    const review = (r: MigrateResult) => r.findings.find((f) => f.code === "auth-read")!.message;
    expect(review(app(inQuery(read("findOne", '{ model: "member", where: [{ field: "organizationId", value: args.a }, { field: "role", value: "owner" }] }'))))).toContain("When several rows match");
    expect(review(app(inQuery(read("findOne", '{ model: "member", where: [{ field: "organizationId", value: args.a }, { field: "userId", value: args.b }] }'))))).not.toContain("When several rows match");
    const r = snippet({
      "convex.config.ts": CONFIG,
      "a.ts": 'import { query } from "./_generated/server";\nimport { components } from "./_generated/api";\nimport { v } from "convex/values";\n' + inQuery(read("findOne", '{ model: "member", where: [{ field: "organizationId", value: args.a }, { field: "role", value: "owner" }] }')),
    });
    expect(message(r, "auth-adapter")).toContain('member: { indexes: { by_organizationId_role: ["organizationId", "role"] } }');
  });

  it("a provider's token and codes of the app's own have kinds of their own", () => {
    const token = app(`export const f = action({ args: {}, handler: async (ctx) => {
  const account = await ${read("findOne", '{ model: "account", where: [{ field: "userId", value: "u" }] }')};
  return account.accessToken;
} });
`);
    expect(found(token)).toEqual(["manual auth-provider-token"]);
    expect(message(token, "auth-provider-token")).toContain("authClient.getAccessToken");
    // Without a token field it is a plain read.
    expect(found(app(inAction(read("findOne", '{ model: "account", where: [{ field: "userId", value: "u" }] }'))))).toEqual(["review auth-read"]);
    const code = app('export const f = mutation({ args: {}, handler: async (ctx) => { await ctx.runMutation(components.betterAuth.adapter.create, { input: { model: "verification", data: {} } }); } });\n');
    expect(found(code)).toEqual(["manual auth-verification-codes"]);
    expect(message(code, "auth-verification-codes")).toContain("defineTable");
  });
});

describe("adapter writes", () => {
  const write = (op: string, input: string, more = "") => `ctx.runMutation(components.betterAuth.adapter.${op}, { input: ${input}${more} })`;
  const inMutation = (body: string) => `export const f = mutation({ args: { a: v.string(), b: v.string() }, handler: async (ctx, args) => {\n  ${body}\n} });\n`;
  const TODO = "// TODO(ember): onComplete, if the app must know how it ended: this runs after the mutation commits.\n  ";
  const BY_ID = 'where: [{ field: "_id", value: args.a }]';

  it.each([
    ["create", '{ model: "member", data: { organizationId: args.a, userId: args.b, role: "member", createdAt: 1 } }', "", 'authCommands(ctx, "member").create({ organizationId: args.a, userId: args.b, role: "member", createdAt: 1 })'],
    ["updateOne", `{ model: "organization", ${BY_ID}, update: { name: args.b } }`, "", 'authCommands(ctx, "organization").update([{ field: "id", value: args.a }], { name: args.b })'],
    ["updateOne", `{ model: "member", ${BY_ID}, update: { role: args.b } }`, "", 'authCommands(ctx, "member").update([{ field: "id", value: args.a }], { role: args.b })'],
    ["deleteOne", `{ model: "invitation", ${BY_ID} }`, "", 'authCommands(ctx, "invitation").delete([{ field: "id", value: args.a }])'],
    ["deleteMany", '{ model: "member", where: [{ field: "organizationId", value: args.a }, { field: "userId", value: args.b }] }', ", paginationOpts: { cursor: null, numItems: 100 }", 'authCommands(ctx, "member").deleteMany([{ field: "organizationId", value: args.a }, { field: "userId", value: args.b }])'],
  ])("in a mutation: %s %s", (op, input, more, out) => {
    const r = app(inMutation(`await ${write(op, input, more)};`));
    expect(r.outputs["a.ts"]).toContain(`handler: (ctx, args) => {\n  ${TODO}${out};\n}`);
    expect(found(r)).toEqual(["review auth-write"]);
    const m = r.findings.find((f) => f.code === "auth-write")!.message;
    expect(m).toContain("after this mutation commits");
    if (op === "deleteMany") expect(m).toContain("deletes every row that matches");
  });

  it("a call nobody awaited says it too, and a handler that stays async loses the await", () => {
    const input = `{ model: "invitation", ${BY_ID} }`;
    for (const how of ["", "void ", "void await "]) expect(app(inMutation(`${how}${write("deleteOne", input)};`)).outputs["a.ts"], how).toContain(`{\n  ${TODO}authCommands(ctx, "invitation").delete([{ field: "id", value: args.a }]);`);
    // Beside other code on its line, the note takes none of it.
    const line = app(inMutation(`if (args.b) { await ${write("deleteOne", input)}; }`)).outputs["a.ts"]!;
    expect(line).toContain(`if (args.b) { /* ${TODO.slice(3).trim()} */ authCommands(ctx, "invitation").delete([{ field: "id", value: args.a }]); }`);
    const r = app(inMutation(`await fetch("https://example.test");\n  await ${write("deleteOne", input)};`));
    expect(r.outputs["a.ts"]).toContain(`${TODO}authCommands(ctx, "invitation").delete(`);
    expect(found(r)).toContain("review auth-write");
  });

  it("in an action: ctx.authAdmin, with the result the component gave", () => {
    const r = app(`export const f = action({ args: { a: v.string() }, handler: async (ctx, args) => {
  const team = await ${write("create", '{ model: "team", data: { name: "x", organizationId: args.a, createdAt: 1 } }')};
  await ${write("updateOne", '{ model: "team", where: [{ field: "_id", value: team._id }], update: { name: "y" } }')};
  await ${write("deleteOne", `{ model: "invitation", ${BY_ID} }`)};
  await ${write("deleteMany", '{ model: "member", where: [{ field: "organizationId", value: args.a }, { field: "userId", value: "u1" }] }', ", paginationOpts: { cursor: null, numItems: 100 }")};
} });
`, { plugins: "organization({ teams: { enabled: true } }), " });
    const text = r.outputs["a.ts"]!;
    expect(text).toContain('const team = await authCreate(ctx, "team", { name: "x", organizationId: args.a, createdAt: 1 });');
    expect(text).toContain('await authUpdateOne(ctx, "team", [{ field: "id", value: team._id }], { name: "y" });');
    expect(text).toContain('await authDeleteOne(ctx, "invitation", [{ field: "id", value: args.a }]);');
    expect(text).toContain('await authDeleteMany(ctx, "member", [{ field: "organizationId", value: args.a }, { field: "userId", value: "u1" }]);');
    expect(new Set(found(r))).toEqual(new Set(["review auth-write"]));
  });

  const DATA = 'data: { organizationId: args.a, userId: args.b, role: "x", createdAt: 1 }';
  it.each([
    ["the result is used", `const row = await ${write("create", `{ model: "member", ${DATA} }`)};\n  return row;`, /its result is used.*`rowId`/],
    ["the result is returned", `return await ${write("deleteOne", `{ model: "member", ${BY_ID} }`)};`, /its result is used/],
    ["a where that names no single row", `await ${write("deleteOne", '{ model: "member", where: [{ field: "organizationId", value: args.a }, { field: "userId", value: args.b }] }')};`, /cannot be routed.*name it by id/],
    ["a where that may name two owners", `await ${write("deleteOne", '{ model: "member", where: [{ field: "_id", value: args.a }, { field: "organizationId", value: args.b }] }')};`, /names two owners/],
    ["a where with another operator", `await ${write("deleteMany", '{ model: "member", where: [{ field: "organizationId", value: args.a }, { field: "role", operator: "ne", value: "owner" }] }', ", paginationOpts: { cursor: null, numItems: 9 }")};`, /more than equalities/],
    ["deleteMany over every tenant", `await ${write("deleteMany", '{ model: "member", where: [{ field: "role", value: "x" }] }', ", paginationOpts: { cursor: null, numItems: 9 }")};`, /names one owner only by organizationId/],
    ["a where with null", `await ${write("deleteMany", '{ model: "member", where: [{ field: "organizationId", value: null }] }', ", paginationOpts: { cursor: null, numItems: 9 }")};`, /more than equalities/],
    ["a where by a secret", `await ${write("deleteMany", '{ model: "session", where: [{ field: "userId", value: args.a }, { field: "token", value: args.b }] }', ", paginationOpts: { cursor: null, numItems: 9 }")};`, /secret field/],
    ["a where by Convex's own field", `await ${write("deleteOne", '{ model: "member", where: [{ field: "_id", value: args.a }, { field: "_creationTime", value: 1 }] }')};`, /`_creationTime`/],
    ["no where", `await ${write("deleteOne", '{ model: "member" }')};`, /no `where`/],
    ["updateMany", `await ${write("updateMany", `{ model: "member", ${BY_ID}, update: { role: "x" } }`, ", paginationOpts: { cursor: null, numItems: 9 }")};`, /no `updateMany`/],
    ["a model that is a variable", `await ${write("deleteOne", `{ model: args.b, ${BY_ID} }`)};`, /not a literal name/],
    ["a model that carries credentials", `await ${write("deleteOne", `{ model: "passkey", ${BY_ID} }`)};`, /no command writes `passkey`.*authClient/],
    ["a new session", `await ${write("create", '{ model: "session", data: { userId: args.a } }')};`, /no command creates a session/],
    ["data whose fields are unknown", `const x: any = args;\n  await ${write("create", '{ model: "member", data: x }')};`, /fields of its `data` are not all known/],
    ["a create without its owner", `await ${write("create", '{ model: "member", data: { role: "x" } }')};`, /no placement field \(organizationId\)/],
    ["a row that changes owner", `await ${write("updateOne", `{ model: "member", ${BY_ID}, update: { organizationId: args.b } }`)};`, /a row never moves/],
    ["a trigger handle", `await ${write("deleteOne", `{ model: "member", ${BY_ID} }`, ', onDeleteHandle: "h"')};`, /onDeleteHandle/],
    ["a failure the code catches", `try { await ${write("deleteOne", `{ model: "member", ${BY_ID} }`)}; } catch { return 1; }`, /its failure would be caught \(a `try`/],
  ])("negative: %s", (_what, body, why) => {
    const r = app(inMutation(body));
    expect(r.outputs["a.ts"]).toContain("components.betterAuth.adapter.");
    expect(r.outputs["a.ts"]).not.toMatch(/authCommands|TODO/);
    expect(found(r)).toEqual(["manual auth-write"]);
    expect(message(r, "auth-write")).toMatch(why);
  });

  const DROP = `ctx.runMutation(components.betterAuth.adapter.deleteOne, { input: { model: "member", ${BY_ID} } })`;
  const READ = 'ctx.runQuery(components.betterAuth.adapter.findOne, { model: "member", where: [{ field: "organizationId", value: args.b }, { field: "userId", value: args.a }] })';
  it.each([
    ["in the same function", inMutation(`await ${DROP};\n  if (!(await ${READ})) throw new Error("no");`)],
    ["through a helper", `async function check(ctx: MutationCtx, args: { a: string; b: string }) { if (!(await ${READ})) throw new Error("no"); }\n${inMutation(`await ${DROP};\n  await check(ctx, args);`)}`],
    ["in the caller of a helper that writes", `async function drop(ctx: MutationCtx, args: { a: string }) { await ${DROP}; }\n${inMutation(`await drop(ctx, args);\n  if (!(await ${READ})) throw new Error("no");`)}`],
    ["in the next turn of a loop", inMutation(`for (const _ of [1, 2]) {\n    if (!(await ${READ})) throw new Error("no");\n    await ${DROP};\n  }`)],
    ["the signed-in user, after a delete", inMutation(`await ${DROP};\n  await authComponent.getAuthUser(ctx);`)],
  ])("negative: Better Auth's rows are read after the write, %s", (_what, code) => {
    const r = app(code);
    expect(r.outputs["a.ts"]).toContain("components.betterAuth.adapter.deleteOne");
    expect(message(r, "auth-write")).toMatch(/reads Better Auth's rows after it \(a\.ts:\d+: /);
  });

  it("a read before the write, or of other rows, does not keep it", () => {
    expect(found(app(inMutation(`if (!(await ${READ})) throw new Error("no");\n  await ${DROP};`)))).toEqual(["review auth-read", "review auth-write"]);
    const rename = write("updateOne", `{ model: "organization", ${BY_ID}, update: { name: args.b } }`);
    expect(found(app(inMutation(`await ${rename};\n  if (!(await ${READ})) throw new Error("no");`)))).toEqual(["review auth-write", "review auth-read"]);
  });

  it("follows other names of the component and of its operations", () => {
    const input = `{ input: { model: "member", ${BY_ID} } }`;
    for (const [head, op] of [
      ["const ba = components.betterAuth;\n", "ba.adapter.deleteOne"],
      ["const { deleteOne } = components.betterAuth.adapter;\n", "deleteOne"],
      ["const { adapter: { deleteOne: drop } } = components.betterAuth;\n", "drop"],
      ["", 'components["betterAuth"].adapter["deleteOne"]'],
    ] as const) {
      const r = app(`${head}${inMutation(`await ctx.runMutation(${op}, ${input});`)}`);
      expect(r.outputs["a.ts"], op).toContain('authCommands(ctx, "member").delete([{ field: "id", value: args.a }]);');
      expect(found(r), op).toEqual(["review auth-write"]);
      const left = app(`${head}${inMutation(`return await ctx.runMutation(${op}, ${input});`)}`);
      expect(found(left).filter((f) => f.startsWith("manual")), op).toContain("manual auth-write");
    }
    const handed = app(`export const ops = [components.betterAuth.adapter.updateOne];\n`);
    expect(found(handed)).toEqual(["manual auth-adapter"]);
  });

  it("negative: in an action, a delete's result, and a helper of every kind of function", () => {
    const r = app(inAction(write("deleteOne", `{ model: "member", ${BY_ID} }`)));
    expect(message(r, "auth-write")).toMatch(/its result is used.*ctx\.authAdmin\.member\.delete/);
    const mixed = app(`export async function drop(ctx: MutationCtx | ActionCtx, id: string) {\n  await ${write("deleteOne", '{ model: "member", where: [{ field: "_id", value: id }] }')};\n}\nexport const f = mutation({ args: {}, handler: async (ctx) => { await drop(ctx, "x"); } });\n`);
    expect(message(mixed, "auth-write")).toMatch(/helper of queries, mutations and actions/);
  });
});

describe("the options, the routes and the triggers", () => {
  it("the options move to auth.config.ts; a callback that needs the ctx throws there until it is ported", () => {
    const r = app("", { plugins: "organization(), magicLink({ sendMagicLink: async ({ email }) => { await requireActionCtx(ctx).runQuery(email as never); } }), ", options: "baseURL: process.env.SITE_URL, socialProviders: { github: { clientId: process.env.GITHUB_ID!, clientSecret: process.env.GITHUB_SECRET! } }," });
    const config = r.outputs["auth.config.ts"]!;
    expect(config).toContain("defineAuth((env) => {");
    expect(config).toContain("const vars = env as Record<string, string | undefined>;");
    expect(config).toContain("clientId: vars.GITHUB_ID!");
    expect(config).toMatch(/sendMagicLink: async \(\) => \{\s+todo\("magicLink.sendMagicLink \(auth\.ts:\d+\)"\);\s+\}/);
    expect(config).not.toMatch(/baseURL|authComponent|convex-dev|convex\(/);
    expect(found(r, "auth.ts")).toEqual(["manual auth-config"]);
  });

  it("negative: options given beside createAuthOptions, and a second set of them, are reported", () => {
    const text = setup().replace("export const createAuth = (ctx: GenericCtx<DataModel>) =>\n  betterAuth({", "export const createAuthOptions = (ctx: GenericCtx<DataModel>) => ({").replace("  });\n", "  });\nexport const createAuth = (ctx: GenericCtx<DataModel>) => betterAuth({ ...createAuthOptions(ctx), appName: \"x\" });\nexport const createOther = (ctx: GenericCtx<DataModel>) => betterAuth({ database: authComponent.adapter(ctx) });\n");
    const r = snippet({ "convex.config.ts": CONFIG, "auth.ts": text });
    const messages = r.findings.filter((f) => f.code === "auth-config" && f.severity === "manual").map((f) => f.message);
    expect(messages).toHaveLength(2);
    expect(messages.join("\n")).toMatch(/`appName`, given beside the other options/);
    expect(messages.join("\n")).toMatch(/a second set of Better Auth options/);
    expect(r.outputs["auth.ts"]).not.toMatch(/createAuth|createOther|authComponent/);
  });

  it("negative: options the codemod cannot find are reported, and no config is written", () => {
    const r = snippet({ "convex.config.ts": CONFIG, "auth.ts": 'import { createClient } from "@convex-dev/better-auth";\nimport { components } from "./_generated/api";\nexport const authComponent = createClient(components.betterAuth);\n' });
    expect(r.outputs["auth.config.ts"]).toBeUndefined();
    expect(message(r, "auth-config")).toContain("write it by hand");
  });

  it("says what a page on another origin cannot do, and that `trustedOrigins` does not change it (#729)", () => {
    const r = snippet({
      "convex.config.ts": CONFIG,
      "auth.ts": setup({ plugins: 'crossDomain({ siteUrl: "https://a.test" }), ', options: 'trustedOrigins: ["https://a.test"],' }).replace("import { convex }", "import { convex, crossDomain }"),
    });
    expect(r.outputs["auth.config.ts"]).toContain('trustedOrigins: ["https://a.test"]');
    expect(r.outputs["auth.config.ts"]).not.toContain("crossDomain");
    // For a person to decide on, not a note: the app's sign-in fails until one of the two ways out is taken.
    const of = (severity: string, code: string) => r.findings.filter((f) => f.severity === severity && f.code === code).map((f) => f.message);
    const says = /browser refuses .*`\/api\/auth\/\*`, actions, and calls of an HTTP client\. `trustedOrigins` does not change that.*`defineApp\(\{ origins: \[\.\.\.\] \}\)`.* opens actions and the calls of an HTTP client, and not `\/api\/auth\/\*`.*page's own origin.*`@freecorps\/ember-auth\/react-start`/;
    expect(of("review", "auth-config")).toEqual([expect.stringMatching(new RegExp(/^the `crossDomain\(\)` plugin left out.*/.source + says.source))]);
    expect(of("info", "auth-routes")).toEqual([expect.stringMatching(says)]);
    // `convex()` alone is still only a note.
    const plain = snippet({ "convex.config.ts": CONFIG, "auth.ts": setup() });
    expect(plain.findings.filter((f) => f.severity === "review" && f.code === "auth-config")).toEqual([]);
  });

  it("registerRoutes goes; triggers are kept as synchronous handlers, each with where it goes", () => {
    const r = snippet({
      "convex.config.ts": CONFIG,
      "auth.ts": setup({
        client: `{ authFunctions, triggers: {
    user: { onCreate: async (ctx, doc) => { await ctx.db.insert("profiles", { userId: doc._id }); } },
    member: { onDelete: async (ctx, doc) => { await ctx.db.insert("left", { userId: doc.userId }); } },
    session: { onCreate: async () => {} },
    subscription: { onUpdate: async () => {} },
  } }`,
        more: "export const { onCreate, onUpdate, onDelete } = authComponent.triggersApi();\n",
      }),
      "http.ts": 'import { httpRouter } from "convex/server";\nimport { authComponent, createAuth } from "./auth";\nconst http = httpRouter();\nauthComponent.registerRoutes(http, createAuth);\nexport default http;\n',
    });
    expect(r.outputs["http.ts"]).toBe('import { httpRouter } from "@freecorps/ember-server";\nconst http = httpRouter();\nexport default http;\n');
    const text = r.outputs["auth.ts"]!;
    expect(text).toContain("export const authTriggers: AuthTriggers = {");
    expect(text).toContain('onCreate: (ctx, doc) => { ctx.db.insert("profiles", { userId: doc._id }); }');
    expect(text).not.toMatch(/triggersApi|authFunctions|createClient\b.*from|notConverted/);
    const messages = r.findings.filter((f) => f.code === "auth-trigger").map((f) => f.message);
    expect(messages).toHaveLength(4);
    expect(messages[0]).toContain("internal.users.sync");
    expect(messages[1]).toContain('"auth:member": authTrigger<"auth:member">(authTriggers.member)');
    expect(messages[2]).toContain("ember.replicate.events.session");
    expect(messages[3]).toContain("ember.replicate.subscription: true");
    // Those that run in the organization's shard say who does not see what they write.
    for (const [i, m] of messages.entries()) expect(m.includes("A converted function reads `global:main` unless it has a `shard`"), m).toBe(i === 1 || i === 3);
  });
});

it("the kept trigger handlers fit ember/triggers.ts exactly as the report says", async () => {
  const dir = project("triggers");
  const files = {
    "convex.config.ts": CONFIG,
    "http.ts": HTTP,
    "schema.ts": 'import { defineSchema, defineTable } from "convex/server";\nimport { v } from "convex/values";\nexport default defineSchema({ profiles: defineTable({ userId: v.string() }), left: defineTable({ userId: v.string() }) });\n',
    "auth.ts": setup({
      client: `{ authFunctions, triggers: {
    user: { onCreate: async (ctx, doc) => { await ctx.db.insert("profiles", { userId: doc._id }); } },
    member: { onUpdate: async (ctx, newDoc, oldDoc) => { if (newDoc.role !== oldDoc.role) await ctx.db.insert("left", { userId: newDoc.userId }); }, onDelete: async (ctx, doc) => { await ctx.db.insert("left", { userId: doc.userId }); } },
  } }`,
    }),
  };
  for (const [f, text] of Object.entries(files)) {
    mkdirSync(join(dir, "convex"), { recursive: true });
    writeFileSync(join(dir, "convex", f), text);
  }
  const out = join(dir, "ember");
  const r = migrateConvex({ src: join(dir, "convex"), out });
  const m = r.findings.find((f) => f.code === "auth-trigger" && f.message.includes("auth:member"))!.message;
  const code = /`(export default defineTriggers\([^`]+)`/.exec(m)![1]!;
  writeFileSync(join(out, "triggers.ts"), `import { defineTriggers } from "./_generated/server";\nimport { authTrigger } from "./authCompat";\nimport { authTriggers } from "./auth";\n${code};\n`);
  expect(await verify(out, false)).toEqual({ diagnostics: [], codegenWarnings: [] });
}, 60_000);

describe("the generated modules' names", () => {
  it("never one the app has, however many of them it has", () => {
    const more = (...names: string[]) => Object.fromEntries(names.map((n) => [n, "export const x = 1;\n"]));
    const code = `${HEAD}import { TTL } from "@convex-dev/better-auth/nope";\nexport const ttl = TTL;\nexport const me = query({ args: {}, handler: async (ctx) => await authComponent.getAuthUser(ctx) });\n`;
    const own = more("authCompat.ts", "emberAuthCompat.ts", "notConverted.ts", "emberNotConverted/index.ts", "errors.ts", "emberErrors.ts");
    const r = snippet({ "convex.config.ts": CONFIG, "auth.ts": setup(), "a.ts": code, ...own });
    const made = r.files.filter((f) => f.status === "generated").map((f) => f.file);
    expect(made).toEqual(expect.arrayContaining(["emberEmberAuthCompat.ts", "emberEmberNotConverted.ts", "emberEmberErrors.ts"]));
    for (const f of Object.keys(own)) expect(made).not.toContain(f);
    expect(r.outputs["a.ts"]).toContain('from "./emberEmberAuthCompat"');
    expect(r.outputs["a.ts"]).toContain('from "./emberEmberNotConverted"');
    expect(r.outputs["emberEmberAuthCompat.ts"]).toContain('from "./emberEmberErrors"');
  });
});

describe("a local install's folder", () => {
  const LOCAL = {
    "convex.config.ts": 'import { defineApp } from "convex/server";\nimport betterAuth from "./ba/convex.config";\nconst app = defineApp();\napp.use(betterAuth);\nexport default app;\n',
    "ba/convex.config.ts": 'import { defineComponent } from "convex/server";\nexport default defineComponent("betterAuth");\n',
    "ba/schema.ts": 'import { defineSchema } from "convex/server";\nexport default defineSchema({});\n',
    "ba/adapter.ts": 'import { createApi } from "@convex-dev/better-auth";\nimport schema from "./schema";\nimport { createAuth } from "../auth";\nexport const { findOne } = createApi(schema, createAuth);\n',
    "ba/limits.ts": "export const MAX_SEATS = 3;\n",
    "ba/codes.ts": 'import { mutation, query } from "./_generated/server";\nexport const TTL = 60;\nexport const put = mutation({ args: {}, handler: async (ctx) => { await ctx.db.insert("verification", {}); } });\nexport const teams = query({ args: {}, handler: async (ctx) => await ctx.db.query("team").collect() });\n',
    "auth.ts": setup(),
  };
  const use = (code: string) => snippet({ ...LOCAL, "a.ts": code });

  it("plain modules stay; the component's types become Ember's", () => {
    const r = use('import type { Doc, Id } from "./ba/_generated/dataModel";\nimport { MAX_SEATS } from "./ba/limits";\nexport type M = Doc<"member">;\nexport type U = Id<"user">;\nexport const seats = MAX_SEATS;\n');
    expect(r.outputs["a.ts"]).toContain('import { MAX_SEATS } from "./ba/limits";');
    expect(r.outputs["a.ts"]).toContain('export type M = AuthDoc<"member">;\nexport type U = string;');
    expect(r.outputs["a.ts"]).not.toContain("_generated/dataModel");
    expect(r.files.filter((f) => f.file.startsWith("ba/") && f.status !== "skipped").map((f) => f.file)).toEqual(["ba/limits.ts"]);
    expect(found(r)).toEqual([]);
  });

  it("negative: its own code is not in the output, so each import that needs it is a placeholder and a manual item", () => {
    const r = use(`import { mutation } from "./_generated/server";
import { components } from "./_generated/api";
import { TTL } from "./ba/codes";
export { TTL as LIFETIME } from "./ba/codes";
export const f = mutation({ args: {}, handler: async (ctx) => {
  await ctx.runMutation(components.betterAuth.codes.put, {});
  return TTL;
} });
`);
    const text = r.outputs["a.ts"]!;
    // In a function a value that is only returned would be a value: it throws instead.
    expect(text).toContain('return throwNotConverted("TTL");');
    expect(text).not.toContain("const TTL");
    expect(text).toContain('export const LIFETIME = notConverted("LIFETIME");');
    expect(text).not.toContain("./ba/");
    expect(use('import { type TTL } from "./ba/codes";\nexport type T = typeof TTL;\n').outputs["a.ts"]).toContain('const TTL = notConverted("TTL");');
    expect(found(r)).toEqual(["manual auth-import", "manual auth-import", "manual auth-verification-codes"]);
    const own = r.findings.find((f) => f.code === "local-component")!;
    expect(own.severity).toBe("manual");
    expect(own.message).toContain("put (ba/codes.ts:3), teams (ba/codes.ts:4)");
  });

  it("a function of its folder is one to port whatever builds it", () => {
    const files = { ...LOCAL, "ba/codes.ts": "export const TTL = 60;\n", "ba/seats.ts": 'import * as server from "./_generated/server";\nimport { own } from "../own";\nexport const plain = server.query({ args: {}, handler: async () => 1 });\nexport const mine = own({ args: {}, handler: async () => 1 });\nexport const none = Object.freeze({ seats: 3 });\n', "own.ts": 'import { customQuery } from "convex-helpers/server/customFunctions";\nimport { query } from "./_generated/server";\nexport const own = customQuery(query, { args: {}, input: async () => ({ ctx: {}, args: {} }) });\n' };
    const own = snippet(files).findings.filter((f) => f.code === "local-component");
    expect(own.map((f) => [f.severity, /to port: (.*?)\. A read/.exec(f.message)?.[1]])).toEqual([["manual", "plain (ba/seats.ts:3), mine (ba/seats.ts:4)"]]);
  });

  it("negative: a reference deeper than an export, or to none, is a manual item with its target", () => {
    const at = (path: string, more: Record<string, string> = {}) => {
      const files = { ...LOCAL, ...more, "ba/auth.ts": 'import { createAuth } from "../auth";\nexport const auth = createAuth({} as never);\nconst hidden = 1;\n' };
      const r = snippet({ ...files, "a.ts": `import { mutation } from "./_generated/server";\nimport { components } from "./_generated/api";\nexport const f = mutation({ args: {}, handler: async (ctx) => { await ctx.runMutation(components.betterAuth.${path}, {}); } });\n` });
      return r.findings.filter((f) => f.file === "a.ts" && f.severity !== "info").map((f) => `${f.severity} ${f.code}: ${f.message}`);
    };
    expect(at("auth.auth.api.signUpEmail")).toEqual([expect.stringMatching(/^manual auth-api: .*reaches through `auth` of Better Auth's component \(ba\/auth\.ts:2\), to Better Auth's server API.*`ctx\.authAdmin\.<model>`/)]);
    expect(at("auth.api.signUpEmail")).toEqual([expect.stringMatching(/^manual auth-api: .*does not export by that name, to Better Auth's server API.*`authClient`/)]);
    expect(at("codes.put.x")).toEqual([expect.stringMatching(/^manual auth-verification-codes: .*reaches through `put`/)]);
    for (const path of ["auth.hidden", "nope.f", "codes.teams.x"]) expect(at(path), path).toEqual([expect.stringMatching(/^manual component-call: .*`ctx\.authAdmin\.<model>`/)]);
    // What another declaration beside it touches is not its own: on its line, in its statement, or ending where it starts.
    const FN = (body: string) => `query({ args: {}, handler: async (ctx) => { ${body} } })`;
    const codes = FN('return await ctx.db.query("verification").collect();');
    for (const [before, after] of [[`export const old = ${codes}; export const`, ";"], [`export const old = ${codes},`, ";"], [`export const old = ${codes.replace("{ return", "{\n  return")}; export const`, ";"], ["export const", `, old = ${codes};`]] as const) {
      const text = `import { query } from "./_generated/server";\n${before} teams = ${FN('return await ctx.db.query("team").collect();')}${after}\n`;
      expect(at("codes.teams", { "ba/codes.ts": text }), text).toEqual([expect.stringMatching(/^review component-call: .*calls `teams`, a query/)]);
      expect(at("codes.old", { "ba/codes.ts": text }), text).toEqual([expect.stringMatching(/^manual auth-verification-codes: .*calls `old`, a query/)]);
    }
    expect(at("codes")).toEqual([expect.stringMatching(/^manual auth-adapter: .*hands the Better Auth component to other code.*`ctx\.authAdmin\.<model>`/)]);
    expect(at("codes.teams")).toEqual([expect.stringMatching(/^review component-call: .*calls `teams`, a query/)]);
  });

  it("an app with leftovers still reaches codegen, and only the reported lines fail tsc", async () => {
    const dir = project("leftovers");
    const files = { ...LOCAL, "schema.ts": 'import { defineSchema } from "convex/server";\nexport default defineSchema({});\n', "a.ts": HEAD.replace('import { v } from "convex/values";\n', "").replace(", type ActionCtx, type MutationCtx, type QueryCtx", "").replace("mutation, query", "mutation")+ `import { TTL } from "./ba/codes";
export const f = action({ args: {}, handler: async (ctx) => { const { auth } = await authComponent.getAuth(createAuth, ctx); return [auth, TTL]; } });
export const g = mutation({ args: {}, handler: async (ctx) => { await ctx.runMutation(components.betterAuth.codes.put, {}); } });
` };
    for (const [f, text] of Object.entries(files)) {
      mkdirSync(join(dir, "convex", f, ".."), { recursive: true });
      writeFileSync(join(dir, "convex", f), text);
    }
    const r = migrateConvex({ src: join(dir, "convex"), out: join(dir, "ember") });
    const v = await verify(join(dir, "ember"), false);
    expect(v.codegenError).toBeUndefined();
    const lines = r.outputs["a.ts"]!.split("\n");
    // tsc points at the two uses that nothing converted, and at nothing else.
    const at = v.diagnostics.map((d) => lines[Number(/^a\.ts:(\d+)/.exec(d)?.[1]) - 1] ?? d);
    expect(at).toEqual([expect.stringMatching(/authComponent\.getAuth\(/), expect.stringMatching(/codes\.put/)]);
  }, 60_000);
});

describe("the name Better Auth's component is installed as", () => {
  const use = (args: string, before = "", from = "@convex-dev/better-auth/convex.config") => `import { defineApp } from "convex/server";\nimport betterAuth from "${from}";\n${before}const app = defineApp();\napp.use(${args});\nexport default app;\n`;
  const code = `import { action } from "./_generated/server";\nimport { components } from "./_generated/api";\nexport const f = action({ args: {}, handler: async (ctx) => await ctx.runQuery(components.login.adapter.findOne, { model: "user", where: [{ field: "email", value: "a" }] }) });\n`;
  const LOCAL = { "ba/convex.config.ts": 'import { defineComponent } from "convex/server";\nexport default defineComponent("betterAuth");\n', "ba/adapter.ts": 'import { createApi } from "@convex-dev/better-auth";\nexport const x = createApi;\n' };
  // No `createClient` says it, so convex.config.ts alone does.
  const run = (config: string, more: Record<string, string> = {}) => snippet({ "convex.config.ts": config, "a.ts": code, ...more });
  const FORMS: Array<[name: string, args: string, before: string]> = [
    ["a literal", 'betterAuth, { name: "login" }', ""],
    ["a quoted key", 'betterAuth, { "name": "login" }', ""],
    ["a computed literal key", 'betterAuth, { ["name"]: `login` }', ""],
    ["a constant", "betterAuth, { name: LOGIN }", 'const LOGIN = "login" as const;\n'],
    ["a shorthand", "betterAuth, { name }", 'const name = "login";\n'],
    ["constant options", "betterAuth, options", 'const options = { "name": "login" };\n'],
    ["constant options called like a property elsewhere", "betterAuth, options", 'const options = { name: "login" };\nconst other = { options: 1 };\nconst one = other.options;\n'],
    ["a constant component", 'auth, { name: "login" }', "const auth = betterAuth;\n"],
    ["the last of two", 'betterAuth, { ...other, name: "login" }', "const other = {};\n"],
  ];
  it.each(FORMS)("%s is read", (_, args, before) => {
    for (const r of [run(use(args, before)), run(use(args, before, "./ba/convex.config"), LOCAL)]) {
      expect(r.outputs["a.ts"]).toContain("authFindOne(ctx, \"user\"");
      expect(r.findings.filter((f) => f.severity === "manual")).toEqual([]);
    }
  });
  it.each([
    ["an imported constant", "betterAuth, { name: LOGIN }", 'import { LOGIN } from "./names";\n'],
    ["a variable that may change", "betterAuth, { name: login }", 'let login = "login";\n'],
    ["options that change", "betterAuth, options", 'const options = { name: "betterAuth" };\noptions.name = "login";\n'],
    ["options changed through an alias", "betterAuth, options", 'const options = { name: "betterAuth" };\nconst same = options;\nsame.name = "login";\n'],
    ["options read through an alias", "betterAuth, same", 'const options = { name: "betterAuth" };\nconst same = options;\n'],
    ["exported options", "betterAuth, options", 'export const options = { name: "betterAuth" };\n'],
    ["options exported by a list", "betterAuth, options", 'const options = { name: "betterAuth" };\nexport { options };\n'],
    ["options held by another object through a shorthand, which is a use", "betterAuth, options", 'const options = { name: "betterAuth" };\nconst all = { options };\n'],
    ["options changed through a property of the same name", "betterAuth, options", 'const options = { name: "betterAuth" };\nconst all = { options: options };\nall.options.name = "login";\n'],
    ["options held by another object", "betterAuth, options", 'const options = { name: "betterAuth" };\nexport const all = [options];\n'],
    ["a call", 'betterAuth, { name: ["lo", "gin"].join("") }', ""],
    ["a spread after it", 'betterAuth, { name: "betterAuth", ...other }', 'const other = { name: "login" };\n'],
  ])("negative: %s is a manual item, and no name is guessed", (_, args, before) => {
    const inConfig = (r: MigrateResult) => r.findings.filter((f) => f.file === "convex.config.ts" && f.severity === "manual" && /is not a literal in this file/.test(f.message));
    const guess = { "a.ts": code.replace("components.login", "components.betterAuth") };
    for (const r of [run(use(args, before)), run(use(args, before), guess), run(use(args, before, "./ba/convex.config"), LOCAL), run(use(args, before, "./ba/convex.config"), { ...LOCAL, ...guess })]) {
      expect(inConfig(r)).toHaveLength(1);
      expect(r.outputs["a.ts"] ?? "").not.toContain("authFindOne");
    }
    // What `createClient` is given still says it.
    const client = snippet({ "convex.config.ts": use(args, before), "auth.ts": setup().replace("components.betterAuth", "components.login"), "a.ts": code });
    expect(inConfig(client)).toHaveLength(1);
    expect(client.outputs["a.ts"]).toContain("authFindOne(ctx, \"user\"");
  });

  it("other quoted keys: the options' `database`, a binding of `clientApi`, a trigger's model, a handler", () => {
    const auth = setup({ more: 'export const { "getAuthUser": me } = authComponent.clientApi();\n' }).replace("database:", '"database":');
    const r = snippet({ "convex.config.ts": CONFIG, "auth.ts": auth, "a.ts": code.replace("login", "betterAuth").replace("handler:", '"handler":').replace('action({ args: {}', 'query({ "args": {}').replace("import { action }", "import { query }").replaceAll("email", "id") });
    expect(r.outputs["auth.config.ts"]).toContain("emailAndPassword: { enabled: true }");
    expect(r.outputs["auth.ts"]).toMatch(/export const me = query\(/);
    expect(r.outputs["a.ts"]).toMatch(/"handler": \(ctx\) => authCopyFindOne\(ctx, "user"/);
  });
});

// The module of an import is changed, and names of it went with Better Auth's setup: one edit, not two over each other.
describe("an import whose module changes, in the file of the setup", () => {
  const withUse = (imports: string, use: string, more = "") =>
    snippet({ "convex.config.ts": CONFIG, "auth.ts": `${imports}\n${setup({ more }).replace("  betterAuth({", `{\n  ${use}\n  return betterAuth({`).replace("  });\n", "  });\n};\n")}` });
  const CASES: Record<string, [imports: string, use: string, more: string, out: string | null]> = {
    "`convex-test`, that nothing uses now": ['import { convexTest } from "convex-test";', "void convexTest;", "", null],
    "`convex-test`, one of two names": ['import { convexTest, type TestConvex } from "convex-test";', "void convexTest;", "export type T = TestConvex<any>;", 'import type { TestConvex } from "@freecorps/ember-testing/convex-test";'],
    "`convex-test`, all of it still used": ["import {\n  convexTest, // (as it was written)\n} from 'convex-test';", "void convexTest;", "export const t = convexTest;", 'import {\n  convexTest, // (as it was written)\n} from "@freecorps/ember-testing/convex-test";'],
    "`convex-test` whole": ['import * as testing from "convex-test";', "void testing;", "", null],
    "`convex/values` whole": ['import * as values from "convex/values";', "void values;", "", null],
    "`convex/server` whole, still used": ['import * as server from "convex/server";', "void server;", "export const paginate = server.paginationOptsValidator;", 'import * as server from "@freecorps/ember-server";'],
  };
  for (const [name, [imports, use, more, out]] of Object.entries(CASES))
    it(name, () => {
      const r = withUse(imports, use, more);
      const text = r.outputs["auth.ts"] ?? "";
      expect(text).not.toMatch(/["']convex(-test|\/values|\/server)["']/);
      if (out) expect(text).toContain(out);
      else expect(text).not.toMatch(/convexTest|testing|values/);
      expect(r.outputs["auth.config.ts"]).toContain("defineAuth");
    });
});

describe("a file's instance for Better Auth's CLI, with a ctx of its own (`{} as GenericCtx<DataModel>`)", () => {
  it.each([
    ["the instance", "export const auth = createAuth({} as GenericCtx<DataModel>);\n"],
    ["a list of them", "export const all = [createAuth({} as GenericCtx<DataModel>), createAuth({} as GenericCtx<DataModel>)];\n"],
    ["an expression", "createAuth({} as GenericCtx<DataModel>);\n"],
  ])("%s goes away with its ctx, and the other types convert", (_, more) => {
    const kept = "export const idOf = (ctx: GenericCtx<DataModel>) => ctx.auth;\n";
    const r = snippet({ "convex.config.ts": CONFIG, "auth.ts": setup({ more: more + kept }) });
    expect(r.outputs["auth.ts"]).toContain("ctx: QueryCtx | MutationCtx | ActionCtx) => ctx.auth");
    expect(r.outputs["auth.ts"]).not.toMatch(/GenericCtx|createAuth\(/);
  });
});
