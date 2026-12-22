// `ember migrate convex` and the writes of `@convex-dev/better-auth`'s adapter (#238, docs/design/auth-commands.md §13):
// where Convex's component and a command differ, the converted app does the same, throws, or the call is left to a person.
// The plain conversions are in migrate-better-auth.test.ts.
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import * as emberPlugins from "@freecorps/ember-auth/plugins";
import { afterAll, describe, expect, it } from "vitest";
import { AUTH_FIELDS, authFields } from "../src/migrate/auth-fields.ts";
import { updateOneThrew } from "../src/migrate/component-version.ts";
import { migrateConvex } from "../src/migrate/index.ts";
import { app, AUTH, CONFIG, found, HEAD, message, project, ROOT, setup, snippet, verify } from "./better-auth-app.ts";

afterAll(() => rmSync(ROOT, { recursive: true, force: true }));

const write = (op: string, input: string, more = "") => `ctx.runMutation(components.betterAuth.adapter.${op}, { input: ${input}${more} })`;
const PAGE = ", paginationOpts: { cursor: null, numItems: 100 }";
const MEMBER = '{ model: "member", where: [{ field: "organizationId", value: args.a }, { field: "userId", value: args.b }] }';
const BY_ID = 'where: [{ field: "_id", value: args.a }]';
const ARGS = "{ a: v.string(), b: v.string() }";
const inMutation = (body: string, name = "f") => `export const ${name} = mutation({ args: ${ARGS}, handler: async (ctx, args) => {\n  ${body}\n} });\n`;
const inAction = (body: string, name = "f") => `export const ${name} = action({ args: ${ARGS}, handler: async (ctx, args) => {\n  ${body}\n} });\n`;
const DROP = write("deleteOne", `{ model: "member", ${BY_ID} }`);
const RENAME = write("updateOne", `{ model: "organization", ${BY_ID}, update: { name: args.b } }`);
const LOOK = 'ctx.runQuery(components.betterAuth.adapter.findOne, { model: "member", where: [{ field: "organizationId", value: args.b }, { field: "userId", value: args.a }] })';
const API = 'import { api, internal } from "./_generated/api";\nimport { internalAction, internalMutation, internalQuery, type MutationCtx } from "./_generated/server";\n';
const TEAMS = "organization({ teams: { enabled: true }, dynamicAccessControl: { enabled: true } }), ";
/** The one write of `code` stays as it is, as a manual item that says `why`. */
function left(code: string, why: RegExp, o?: Parameters<typeof app>[1]): void {
  const r = app(API + code, o);
  expect(r.outputs["a.ts"], code).not.toMatch(/authCommands\(|authCreate\(|authUpdateOne\(|authDelete\w+\(/);
  expect(found(r), code).toContain("manual auth-write");
  expect(message(r, "auth-write"), code).toMatch(why);
}
function converted(code: string, out: string, o?: Parameters<typeof app>[1]): string {
  const r = app(API + code, o);
  expect(r.outputs["a.ts"], code).toContain(out);
  expect(found(r).filter((f) => f === "manual auth-write"), code).toEqual([]);
  return r.findings.find((f) => f.code === "auth-write")!.message;
}

describe("updateOne on a missing row threw, up to 0.12.7 of the component", () => {
  it("in a mutation, only where the shard's copy can say that there is one", () => {
    expect(converted(inMutation(`await ${RENAME};`), 'authCommands(ctx, "organization").update(')).toMatch(/No such row in this shard's copy throws here, as in Convex.*`global:main`, which has no copy, throws/);
    const to = (why: string) => new RegExp(`Convex's \`updateOne\` threw when no row matched.*${why}.*The target is \`ctx\\.authAdmin\\.`);
    left(inMutation(`await ${write("updateOne", '{ model: "user", where: [{ field: "email", value: args.a }], update: { name: args.b } }')};`), to("no copy of `user` rows.*write it in an action"));
    left(inMutation(`await ${write("updateOne", `{ model: "session", ${BY_ID}, update: { userAgent: args.b } }`)};`), to("no copy of `session` rows"));
    left(inMutation(`await ${write("updateOne", `{ model: "organizationRole", ${BY_ID}, update: { permission: args.b } }`)};`), to("no copy of `organizationRole` rows"), { plugins: TEAMS });
  });
  it("in an action, the call throws; deleteOne did nothing in every version", () => {
    expect(converted(inAction(`await ${RENAME};`), 'await authUpdateOne(ctx, "organization"')).toMatch(/throws when no row matches, as Convex's did/);
    const text = app(inAction(`await ${RENAME};\n  await ${DROP};`)).outputs["authCompat.ts"]!;
    expect(text).toContain("data: AuthData): Promise<AuthDoc<M>> {");
    expect(text).toMatch(/authDeleteOne[^\n]*\n[^\n]*orNoRow/);
  });
  it("from 0.13.0 it answered null: so does the action, and a mutation goes on", () => {
    const files = { "convex.config.ts": CONFIG, "auth.ts": setup(), "../bun.lock": '"@convex-dev/better-auth": ["@convex-dev/better-auth@0.13.1", "", {}],\n' };
    const r = snippet({ ...files, "a.ts": HEAD + inMutation(`await ${write("updateOne", '{ model: "user", where: [{ field: "email", value: args.a }], update: { name: args.b } }')};`) + inAction(`return await ${RENAME};`, "g") });
    expect(r.outputs["a.ts"]).toContain('authCommands(ctx, "user").update([{ field: "email", value: args.a }], { name: args.b });');
    expect(found(r)).toEqual(["review auth-write", "review auth-write"]);
    expect(r.findings.find((f) => f.message.includes("ctx.authAdmin.organization.update"))!.message).toContain("answers null when no row matches");
    expect(r.outputs["authCompat.ts"]).toContain("data: AuthData): Promise<AuthDoc<M> | null> {");
    expect(r.outputs["authCompat.ts"]).not.toContain("has no copy of the row");
  });
  it("the version: what is installed and what the lockfile has, else the range; anything unknown is an older one", () => {
    const dir = mkdtempSync(join(tmpdir(), "ember-version-"));
    let n = 0;
    const threw = (files: Record<string, string>, more?: (at: string) => void) => {
      const at = join(dir, String(n++));
      for (const [f, text] of Object.entries({ ".git": "", ...files })) {
        mkdirSync(join(at, f, ".."), { recursive: true });
        writeFileSync(join(at, f), text);
      }
      mkdirSync(join(at, "app", "convex"), { recursive: true });
      more?.(at);
      return updateOneThrew(join(at, "app", "convex"));
    };
    const range = (x: string) => ({ "app/package.json": JSON.stringify({ dependencies: { "@convex-dev/better-auth": x } }) });
    const installed = (x: string) => ({ "node_modules/@convex-dev/better-auth/package.json": JSON.stringify({ version: x }) });
    const PKG = "@convex-dev/better-auth";
    try {
      expect(threw({})).toBe(true);
      for (const x of ["0.12.7", "^0.12.0", "0.13.0-alpha.1", ">=0.10 <1", "*", "latest", "workspace:*", "^0.12 || ^0.13"]) expect(threw(range(x)), x).toBe(true);
      for (const x of ["0.13.0", "^0.13.0", "~0.13.1", ">=0.13.0", "1.0.0", "0.14.x"]) expect(threw(range(x)), x).toBe(false);
      expect(threw({ ...range("^0.10.0"), ...installed("0.13.1") })).toBe(false);
      expect(threw({ ...range("^0.13.0"), ...installed("0.12.7") })).toBe(true);
      const locks = (x: string): Array<Record<string, string>> => [
        { "bun.lock": `    "${PKG}": ["${PKG}@${x}", "", {}],\n` },
        { "package-lock.json": JSON.stringify({ packages: { [`node_modules/${PKG}`]: { version: x } } }, null, 2) },
        { "pnpm-lock.yaml": `packages:\n\n  '${PKG}@${x}(convex@1.0.0)':\n    resolution: {}\n` },
        { "yarn.lock": `"${PKG}@^0.10.0":\n  version "${x}"\n` },
      ];
      for (const lock of locks("0.13.1")) expect(threw({ ...range("^0.10.0"), ...lock }), Object.keys(lock)[0]).toBe(false);
      for (const lock of locks("0.12.7")) {
        expect(threw({ ...range("^0.13.0"), ...lock }), Object.keys(lock)[0]).toBe(true);
        expect(threw({ ...installed("0.13.1"), ...lock }), Object.keys(lock)[0]).toBe(true);
      }
      expect(threw({ ...range("^0.13.0"), "bun.lockb": "x" })).toBe(true);
      // A lockfile that is there and cannot be read does not say, whatever the range, what is installed or another lockfile has.
      const newer = { ...range("^0.13.0"), ...installed("0.13.1"), ...locks("0.13.1")[0] };
      expect(threw(newer)).toBe(false);
      for (const f of ["package-lock.json", "yarn.lock"]) {
        expect(threw(newer, (at) => mkdirSync(join(at, f))), `${f}, a directory`).toBe(true);
        expect(threw(newer, (at) => symlinkSync(join(at, "nowhere"), join(at, f))), `${f}, a broken link`).toBe(true);
      }
      // Root reads a file whatever its mode.
      if (process.getuid?.() !== 0) expect(threw(newer, (at) => chmodSync(join(at, "bun.lock"), 0))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("a write whose rows are read before the command is applied", () => {
  const TARGETS = `export const look = internalMutation({ args: ${ARGS}, handler: async (ctx, args) => { if (await ${LOOK}) throw new Error("still"); } });
export const act = internalAction({ args: ${ARGS}, handler: async (ctx, args) => { if (await ${LOOK}) throw new Error("still"); } });
export const other = internalMutation({ args: ${ARGS}, handler: async (ctx, args) => { console.log(args.a); } });
`;
  const later = /reads Better Auth's rows after it \(a\.ts:\d+:.*`onComplete`/;
  it.each([
    ["scheduled, a mutation", `await ${DROP};\n  await ctx.scheduler.runAfter(0, internal.a.look, args);`],
    ["scheduled, an action", `await ${DROP};\n  await ctx.scheduler.runAfter(1000, internal.a.act, args);`],
    ["scheduled with runAt", `await ${DROP};\n  await ctx.scheduler.runAt(Date.now(), internal.a.look, args);`],
    ["scheduled before the write", `await ctx.scheduler.runAfter(0, internal.a.look, args);\n  await ${DROP};`],
    ["scheduled by a helper before it", `await later(ctx, args);\n  await ${DROP};`],
    ["scheduled, a target nobody can tell", `const pick = args.b === "x" ? internal.a.look : internal.a.other;\n  await ${DROP};\n  await ctx.scheduler.runAfter(0, pick, args);`],
    ["handed on to a pool", `await ${DROP};\n  await pool.enqueue(ctx, internal.a.act, args);`],
    ["handed on as an onComplete", `await pool.enqueue(ctx, internal.a.other, args, { onComplete: internal.a.look });\n  await ${DROP};`],
    ["by reference: a constant", `const ref = internal.a.look;\n  await ${DROP};\n  await ctx.runMutation(ref, args);`],
    ["by reference: a destructured one", `const { look } = internal.a;\n  await ${DROP};\n  await ctx.runMutation(look, args);`],
    ["by reference: an element", `await ${DROP};\n  await ctx.runMutation(internal["a"]["look"], args);`],
    ["by reference: a parameter", `await ${DROP};\n  await run(ctx, internal.a.look);`],
  ])("negative: %s", (_, body) => {
    left(`declare const pool: { enqueue(...a: unknown[]): Promise<void> };\n${TARGETS}async function later(ctx: MutationCtx, args: { a: string; b: string }) { await ctx.scheduler.runAfter(0, internal.a.look, args); }\nasync function run(ctx: MutationCtx, ref: any) { await ctx.runMutation(ref, { a: "", b: "" }); }\n${inMutation(body)}`, later);
  });
  it("negative: in the action that ran the mutation, by runAction too", () => {
    const drop = inMutation(`await ${DROP};`, "drop");
    left(`${TARGETS}${drop}${inAction("await ctx.runMutation(api.a.drop, args);\n  await ctx.runAction(internal.a.act, args);", "g")}`, later);
    left(`${TARGETS}${drop}${inAction("const ref = api.a.drop;\n  await ctx.runMutation(ref, args);\n  await ctx.runMutation(internal.a.look, args);", "g")}`, later);
  });
  it("after a delete, an updateOne that threw on the missing row", () => {
    const r = app(inMutation(`await ${DROP};\n  await ${write("updateOne", `{ model: "member", ${BY_ID}, update: { role: args.b } }`)};`));
    expect(message(r, "auth-write")).toMatch(later);
    expect(r.outputs["a.ts"]).toContain("adapter.deleteOne");
  });
  it("what is scheduled, handed on or run and reads none of them keeps it", () => {
    for (const body of [`await ${DROP};\n  await ctx.scheduler.runAfter(0, internal.a.other, args);`, `const ref = internal.a.other;\n  await ${DROP};\n  await ctx.runMutation(ref, args);`, `await ctx.runMutation(internal.a.look, args);\n  await ${DROP};`]) {
      converted(TARGETS + inMutation(body), 'authCommands(ctx, "member").delete(');
    }
  });
});

describe("a failure the app catches", () => {
  const drop = `async function drop(ctx: MutationCtx, args: { a: string }) { await ${DROP}; }\n`;
  const run = inMutation(`await ${DROP};`, "run").replace("mutation(", "internalMutation(");
  const why = /its failure would be caught.*`onComplete`/;
  it.each([
    ["try/finally", inMutation(`try { await ${DROP}; } finally { console.log("x"); }`)],
    ["a .catch", inMutation(`await ${DROP}.catch(() => {});`)],
    ["a helper in a try", drop + inMutation('try { await drop(ctx, args); } catch { console.log("x"); }')],
    ["a helper with a .catch", drop + inMutation("await drop(ctx, args).catch(() => {});")],
    ["a helper with a two-argument .then", drop + inMutation("await drop(ctx, args).then(() => {}, () => {});")],
    ["a helper two calls away", `${drop}async function outer(ctx: MutationCtx, args: { a: string }) { await drop(ctx, args); }\n${inMutation("try { await outer(ctx, args); } catch { return; }")}`],
    ["a function by reference, in a try", run + inMutation("try { await ctx.runMutation(internal.a.run, args); } catch { return; }")],
    ["a function by a constant reference, in an action's try", run + inAction("const ref = internal.a.run;\n  try { await ctx.runMutation(ref, args); } catch { return; }")],
    ["a map in a try", inMutation(`try { await Promise.all(["x"].map(async () => { await ${DROP}; })); } catch { return; }`)],
    ["Promise.allSettled", inMutation(`await Promise.allSettled(["x"].map(async () => { await ${DROP}; }));`)],
    ["a helper given to Promise.allSettled", drop + inMutation("await Promise.allSettled([drop(ctx, args)]);")],
    ["a callback of a function that may catch", `declare const retry: (f: () => Promise<void>) => Promise<void>;\n${inMutation(`await retry(async () => { await ${DROP}; });`)}`],
    ["a handler wrapped by a function that may catch", `declare const safe: <T>(f: T) => T;\nexport const f = mutation({ args: ${ARGS}, handler: safe(async (ctx: MutationCtx, args: { a: string; b: string }) => { await ${DROP}; }) });\n`],
  ])("negative: %s", (_, code) => {
    const r = app(API + code);
    expect(r.outputs["a.ts"]).not.toMatch(/authCommands\(/);
    expect(found(r)).toContain("manual auth-write");
    if (!code.includes("safe(")) expect(message(r, "auth-write")).toMatch(why);
  });
  it("a try that does not hold it, and a map that hides nothing, keep it", () => {
    converted(inMutation(`try { console.log("x"); } catch { return; }\n  await ${DROP};`), 'authCommands(ctx, "member").delete(');
    converted(inMutation(`try { throw new Error("x"); } catch { await ${DROP}; }`), 'authCommands(ctx, "member").delete(');
    for (const method of ["map", "forEach", "findIndex", "findLast", "findLastIndex", "reduceRight", "sort"]) converted(inMutation(`await Promise.all([["x"].${method}(async () => { await ${DROP}; })]);`), 'authCommands(ctx, "member").delete(');
  });
});

const plugin = (name: string) => ({ plugins: `${name}(), organization(), `, more: `import { ${name} } from "better-auth/plugins";\n` });
describe("fields a command would refuse after the commit", () => {
  const create = (model: string, data: string) => `await ${write("create", `{ model: "${model}", data: { ${data} } }`)};`;
  const update = (model: string, data: string) => `await ${write("updateOne", `{ model: "${model}", ${BY_ID}, update: ${data} }`)};`;
  const ORG = "name: args.a, slug: args.b, createdAt: 1";
  it("unique ones: manual in a mutation, with the field; an action answers in the call", () => {
    left(inMutation(create("organization", ORG)), /it sets `slug`, which must be unique.*Write it in an action/);
    left(inMutation(update("organization", "{ slug: args.b }")), /it sets `slug`, which must be unique/);
    left(inMutation(create("user", 'name: "x", email: args.a, emailVerified: false, createdAt: 1, updatedAt: 1')), /it sets `email`, which must be unique/);
    left(inMutation(update("user", "{ username: args.b }")), /it sets `username`, which must be unique/, plugin("username"));
    left(inMutation(update("user", "{ phoneNumber: args.b }")), /it sets `phoneNumber`, which must be unique/, plugin("phoneNumber"));
    converted(inAction(create("organization", ORG)), 'authCreate(ctx, "organization"');
  });
  it("the app's own unique, `input: false` and ordinary fields, from the options", () => {
    const options = 'user: { additionalFields: { handle: { type: "string", unique: true }, score: { type: "number", input: false }, city: { type: "string", required: false } } },';
    left(inMutation(update("user", "{ handle: args.b }")), /it sets `handle`, which must be unique/, { options });
    converted(inAction(update("user", "{ city: args.b }")), "authUpdateOne(", { options });
    left(inAction(update("user", "{ town: args.b }")), /`town` is not a field Better Auth's `user` is known to have here/, { options });
    const plugins = 'organization({ schema: { member: { additionalFields: { badge: { type: "string", input: false }, title: { type: "string" } } } } }), ';
    left(inMutation(update("member", "{ badge: args.b }")), /it sets `badge`, which Better Auth sets itself \(`input: false`\)/, { plugins });
    const r = app(API + inMutation(update("member", "{ title: args.b }")), { plugins });
    expect(found(r)).toEqual(["review auth-write"]);
    expect(r.outputs["authCompat.ts"]).toMatch(/ {2}member: \{ badge: "-string!", title: "string!", organizationId: "\^string!"/);
  });
  it("`input: false` ones of the organization's rows, names Better Auth does not have, models whose plugin is off", () => {
    left(inMutation(update("team", "{ memberCount: 3 }")), /it sets `memberCount`, which Better Auth sets itself/, { plugins: TEAMS });
    left(inAction(create("teamMember", 'teamId: args.a, userId: args.b, membershipKey: "x"')), /it sets `membershipKey`, which Better Auth sets itself/, { plugins: TEAMS });
    left(inMutation(update("user", "{ userId: args.b }")), /`userId` is not a field Better Auth's `user` is known to have/);
    left(inAction(update("user", "{ userId: args.b }")), /`userId` is not a field Better Auth's `user` is known to have/);
    left(inMutation(`await ${write("deleteMany", '{ model: "session", where: [{ field: "userId", value: args.a }, { field: "nope", value: args.b }] }', PAGE)};`), /`nope` is not a field Better Auth's `session`/);
    left(inAction(update("team", '{ name: "x" }')), /`team` is not a model of Better Auth with the options in sight/);
    left(inAction(update("user", "{ banned: true }")), /`banned` is not a field Better Auth's `user`/);
    left(inMutation(`await ${write("updateOne", `{ model: "session", ${BY_ID}, update: { activeOrganizationId: args.b } }`)};`), /checks that the session's user is a member/);
  });
  it("a user's `input: false` fields are a system shard's to write: an action converts", () => {
    converted(inAction(update("user", "{ banned: true }")), 'authUpdateOne(ctx, "user", [{ field: "id", value: args.a }], { banned: true })', plugin("admin"));
  });
  it("`banned`: a user's converts in an action; an `input: false` field of that name on an organization's row is manual", () => {
    const admin = plugin("admin");
    const plugins = admin.plugins.replace("organization()", 'organization({ schema: { member: { additionalFields: { banned: { type: "boolean", input: false } } } } })');
    for (const wrap of [inAction, inMutation]) left(wrap(update("member", "{ banned: true }")), /it sets `banned`, which Better Auth sets itself \(`input: false`\)/, { ...admin, plugins });
    converted(inAction(update("user", "{ banned: true }")), 'authUpdateOne(ctx, "user"', { ...admin, plugins });
  });
  it("a new row without a field it needs; data that is empty or not all in sight", () => {
    left(inMutation(create("member", 'organizationId: args.a, userId: args.b, role: "x"')), /its `data` has no `createdAt`, which a new row needs/);
    left(inMutation(update("member", "{}")), /its `update` has no field/);
    const patch = `async function save(ctx: MutationCtx, args: { a: string }, patch: { role: string }) { ${update("member", "patch")} }\n`;
    left(patch + inMutation("await save(ctx, args, { role: args.b });"), /the fields of its `update` are not all known/);
    left(inMutation(`const patch = { role: args.b };\n  ${update("member", "{ ...patch }")}`), /the fields of its `update` are not all known/);
    converted(inMutation(update("member", "{ ...(args.b ? { role: args.b } : {}) }")), 'authCommands(ctx, "member").update(');
    left(inMutation(update("member", "{ ...(args.b ? { userId: args.b } : {}) }")), /gives a membership to another user/);
  });
  it("the fields are Better Auth's own", async () => {
    // (Dependencies of ember-auth, not of the CLI.)
    const load = async (file: string) => (await import(pathToFileURL(join(AUTH, "node_modules", file)).href)) as Record<string, (...a: unknown[]) => unknown>;
    const { stripe } = await load("@better-auth/stripe/dist/index.mjs");
    const { getAuthTables } = await load("better-auth/dist/db/index.mjs");
    const { organization, admin, username, phoneNumber, anonymous, twoFactor } = emberPlugins;
    const plugins = [organization({ teams: { enabled: true }, dynamicAccessControl: { enabled: true }, ac: {} as never }), admin(), username(), phoneNumber(), anonymous(), twoFactor(), stripe!({ stripeClient: {} as never, stripeWebhookSecret: "x", subscription: { enabled: true, plans: [] }, organization: { enabled: true } })];
    const tables = getAuthTables!({ plugins }) as Record<string, { fields: Record<string, { type: string; unique?: boolean; input?: boolean; required?: boolean; defaultValue?: unknown }> }>;
    const on = new Set(AUTH_FIELDS.map(([p]) => p));
    for (const model of new Set(AUTH_FIELDS.map(([, m]) => m))) {
      const ours = authFields(model, on, [])!;
      const theirs = tables[model]!.fields;
      expect([...ours.keys()].sort(), model).toEqual(Object.keys(theirs).sort());
      for (const [name, f] of Object.entries(theirs)) {
        const x = ours.get(name)!;
        const at = `${model}.${name}`;
        expect({ at, type: x.type, unique: x.unique, input: x.input }).toEqual({ at, type: f.type === "date" ? "number" : f.type, unique: !!f.unique, input: f.input !== false });
        // Never less strict than Better Auth: what it needs has to be there, unless it has a default for it.
        if (f.required !== false && f.defaultValue === undefined) expect({ at, need: x.need }).toEqual({ at, need: "!" });
        if (f.required === false) expect({ at, need: x.need }).not.toEqual({ at, need: "!" });
      }
    }
  });
});

describe("what runs with a write", () => {
  it("negative: a write that a trigger of the app reaches, which Ember would run again for it", () => {
    const client = (body: string) => `{ authFunctions, triggers: { member: { onUpdate: async (ctx, doc) => { ${body} } } } }`;
    const trigger = (r: ReturnType<typeof app>) => r.findings.filter((f) => f.code === "auth-write" && f.severity === "manual").map((f) => f.message);
    const why = /a Better Auth trigger of the app reaches it.*set itself off again/;
    const own = snippet({ "convex.config.ts": CONFIG, "auth.ts": setup({ client: client(write("updateOne", '{ model: "member", where: [{ field: "_id", value: doc._id }], update: { role: "x" } }').replace(/^/, "await ")) }) });
    expect(trigger(own)).toEqual([expect.stringMatching(why)]);
    for (const body of ["await ctx.runMutation(internal.b.touch, { a: doc._id });", "await ctx.scheduler.runAfter(0, internal.b.touch, { a: doc._id });"]) {
      const touch = `import { internalMutation } from "./_generated/server";\nimport { components } from "./_generated/api";\nimport { v } from "convex/values";\nexport const touch = internalMutation({ args: { a: v.string() }, handler: async (ctx, args) => { await ${write("updateOne", `{ model: "member", ${BY_ID}, update: { role: "x" } }`)}; } });\n`;
      const r = snippet({ "convex.config.ts": CONFIG, "auth.ts": setup({ client: client(body) }), "b.ts": touch });
      expect(trigger(r), body).toEqual([expect.stringMatching(why)]);
      expect(r.outputs["b.ts"], body).not.toContain("authCommands(");
    }
  });
  it("negative: the app's databaseHooks for that write, and generateId", () => {
    const hooks = (model: string, op: string) => ({ options: `databaseHooks: { ${model}: { ${op}: { before: async () => false } } },` });
    left(inMutation(`await ${RENAME};`), /`databaseHooks` \(auth\.ts:\d+\) run on it in Ember/, hooks("organization", "update"));
    converted(inMutation(`await ${RENAME};`), 'authCommands(ctx, "organization").update(', hooks("user", "create"));
    left(inMutation(`await ${RENAME};`), /`databaseHooks`/, { options: "...shared,", more: "const shared = { databaseHooks: {} };\n" });
    left(inMutation(`await ${write("create", '{ model: "member", data: { organizationId: args.a, userId: args.b, role: "x", createdAt: 1 } }')};`), /`generateId` is set/, { options: 'advanced: { database: { generateId: "uuid" } },' });
  });
  it("deleteMany: converts only where Convex's one page held every row that matches", () => {
    const many = (page: string, input = MEMBER, wrap = inMutation) => wrap(`await ${write("deleteMany", input, page)};`);
    const m = converted(many(PAGE), 'authCommands(ctx, "member").deleteMany(');
    expect(m).toContain("None is a success");
    expect(m).not.toContain("NotFound");
    converted(many(PAGE, MEMBER, inAction), 'authDeleteMany(ctx, "member", ');
    converted(many(PAGE, MEMBER.replace("member", "teamMember").replace("organizationId", "teamId")), 'authCommands(ctx, "teamMember").deleteMany(', { plugins: TEAMS });
    for (const wrap of [inMutation, inAction]) {
      // More rows than the page may match, whatever its size: of an organization with 150 members, 50 stayed.
      const owned = [["session", "userId"], ["member", "organizationId"], ["invitation", "organizationId"]] as const;
      for (const [model, owner] of owned) for (const n of ["100", "1000"]) {
        left(many(`, paginationOpts: { cursor: null, numItems: ${n} }`, `{ model: "${model}", where: [{ field: "${owner}", value: args.a }] }`, wrap), new RegExp(`one page of the rows that match \\(\`numItems\` is \`${n}\`\\), and Ember's \`deleteMany\` all of them.*the one call replaces the loop.*read the rows, then delete each by its id.*The target is \`ctx\\.auth(Commands|Admin)\\.${model}\\.deleteMany`));
      }
      left(many(", paginationOpts: { cursor: null, numItems: 5 }", MEMBER, wrap), /one page of the rows that match \(`numItems` is `5`\)/);
      left(many(", paginationOpts: { cursor: null, numItems: Number(args.b) }", MEMBER, wrap), /`numItems` is `Number\(args\.b\)`/);
      left(many(", paginationOpts: { cursor: args.b, numItems: 100 }", MEMBER, wrap), /one page of the rows that match, from a cursor/);
      // Another limit, or a spread that may give a smaller `numItems` or a cursor, before or after.
      left(many(", paginationOpts: { cursor: null, numItems: 100, maximumRowsRead: 5 }", MEMBER, wrap), /the page has `maximumRowsRead`, which may make it smaller/);
      for (const page of ["cursor: null, numItems: 100, ...{ numItems: 5 }", "...{ numItems: 5 }, cursor: null, numItems: 100"]) left(many(`, paginationOpts: { ${page} }`, MEMBER, wrap), /the page has `\.\.\.\{ numItems: 5 \}`/);
      left(`const PAGE = { cursor: null, numItems: 100 };\n${many(", paginationOpts: PAGE", MEMBER, wrap)}`, /`numItems` is not in sight/);
    }
    expect(converted(inMutation(`await ${DROP};`), "authCommands(")).toContain("`NotFound`");
  });
  it("deleteMany in a loop until `isDone` stays, with the one call that replaces it", () => {
    const loop = (cursor: string) => `let cursor: string | null = null;\n  for (;;) {\n    const r = await ${write("deleteMany", '{ model: "session", where: [{ field: "userId", value: args.a }] }', `, paginationOpts: { cursor${cursor}, numItems: 100 }`)};\n    if (r.isDone) break;\n    cursor = r.continueCursor;\n  }`;
    for (const cursor of ["", ": null"]) for (const wrap of [inMutation, inAction]) left(wrap(loop(cursor)), /If the app means them all \(a loop that ends with `isDone`\), the one call replaces the loop/);
  });
  it("a delete says what Better Auth deletes with the row", () => {
    expect(converted(inMutation(`await ${write("deleteOne", `{ model: "organization", ${BY_ID} }`)};`), "authCommands(")).toContain("Better Auth deletes the row's members, invitations, teams and roles with it");
  });
  it("a write that takes access away says how long the old access holds", () => {
    const HOLDS = "Until it is applied the old access still holds, and if it fails for good it stays: pass `onComplete` if the app must know.";
    const COPIES = "The shards' copies of Better Auth's rows follow a moment later: until then the old access still holds there.";
    const o = { plugins: TEAMS };
    const op = (name: string, model: string, more = "") => `await ${write(name, `{ model: "${model}", ${BY_ID}${more} }`)};`;
    const text = (body: string, wrap = inMutation) => converted(wrap(body), wrap === inMutation ? "authCommands(" : "await auth", o);
    for (const model of ["user", "session", "organization", "member", "team", "teamMember", "invitation", "organizationRole"]) {
      expect(text(op("deleteOne", model)), model).toContain(HOLDS);
      const action = text(op("deleteOne", model), inAction);
      expect(action, model).not.toContain(HOLDS);
      // (A session and a role have no copy in the shards.)
      expect(action.includes(COPIES), model).toBe(model !== "session" && model !== "organizationRole");
    }
    expect(converted(inAction(op("deleteOne", "user")), "authDeleteOne(", { plugins: "" })).not.toContain(COPIES); // no organizations, no copies
    expect(text(`await ${write("deleteMany", MEMBER, PAGE)};`)).toContain(HOLDS);
    for (const [model, field, value] of [["member", "role", '"member"'], ["invitation", "status", '"canceled"'], ["invitation", "expiresAt", "1"]] as const) {
      expect(text(op("updateOne", model, `, update: { ${field}: ${value} }`)), field).toContain(HOLDS);
      expect(text(op("updateOne", model, `, update: { ${field}: ${value} }`), inAction), field).toContain(COPIES);
    }
    for (const wrap of [inMutation, inAction]) for (const what of [HOLDS, COPIES]) expect(text(op("updateOne", "organization", ', update: { name: "x" }'), wrap)).not.toContain(what);
    expect(text(`await ${write("create", '{ model: "team", data: { name: "x", organizationId: args.a, createdAt: 1 } }')};`)).not.toContain(HOLDS);
  });
  it("in a mutation from 0.13.0 on, a ban, a role's permission and a session's end say it too", () => {
    const files = { "convex.config.ts": CONFIG, "auth.ts": setup({ plugins: `admin(), ${TEAMS}`, more: 'import { admin } from "better-auth/plugins";\n' }), "../bun.lock": '"@convex-dev/better-auth": ["@convex-dev/better-auth@0.13.1", "", {}],\n' };
    for (const [model, data] of [["user", "banned: true"], ["user", "banExpires: 1"], ["organizationRole", 'permission: "{}"'], ["session", "expiresAt: 1"]] as const) {
      const r = snippet({ ...files, "a.ts": HEAD + inMutation(`await ${write("updateOne", `{ model: "${model}", ${BY_ID}, update: { ${data} } }`)};`) });
      expect(r.findings.find((f) => f.code === "auth-write"), data).toMatchObject({ severity: "review", message: expect.stringContaining("Until it is applied the old access still holds, and if it fails for good it stays") });
    }
  });
  it("an empty where still names the target", () => {
    left(inMutation(`await ${write("deleteMany", '{ model: "session", where: [] }', PAGE)};`), /it has no `where`\. The target is `ctx\.authCommands\.session\.deleteMany\(…\)`/);
    left(inAction(`await ${write("deleteOne", '{ model: "member", where: [] }')};`), /it has no `where`\. The target is `ctx\.authAdmin\.member\.delete\(…\)`/);
  });
});

it("deleteMany, in an action and in a mutation, typechecks", async () => {
  const dir = project("delete-many");
  const files = {
    "convex.config.ts": CONFIG,
    "schema.ts": 'import { defineSchema } from "convex/server";\nexport default defineSchema({});\n',
    "auth.ts": setup(),
    "a.ts": `import { action, mutation } from "./_generated/server";\nimport { components } from "./_generated/api";\nimport { v } from "convex/values";\n${inMutation(`await ${write("deleteMany", MEMBER, PAGE)};`)}${inAction(`await ${write("deleteMany", MEMBER, PAGE)};`, "g")}`,
  };
  mkdirSync(join(dir, "convex"), { recursive: true });
  for (const [f, text] of Object.entries(files)) writeFileSync(join(dir, "convex", f), text);
  const r = migrateConvex({ src: join(dir, "convex"), out: join(dir, "ember") });
  expect(r.outputs["a.ts"]).toContain('authCommands(ctx, "member").deleteMany(');
  expect(r.outputs["a.ts"]).toContain('authDeleteMany(ctx, "member", ');
  expect((await verify(join(dir, "ember"), false)).diagnostics).toEqual([]);
}, 60_000);

it("an app without organizations: its helpers typecheck", async () => {
  const dir = project("no-orgs");
  const files = {
    "convex.config.ts": CONFIG,
    "schema.ts": 'import { defineSchema } from "convex/server";\nexport default defineSchema({});\n',
    "auth.ts": setup({ plugins: "" }).replace(", organization }", " }").replace("magicLink", "magicLink as _unused"),
    "a.ts": `import { action, mutation } from "./_generated/server";\nimport { components } from "./_generated/api";\nimport { v } from "convex/values";\n${inMutation(`await ${write("deleteOne", `{ model: "session", ${BY_ID} }`)};`)}${inAction(`const user = await ${write("create", '{ model: "user", data: { name: args.a, email: args.b, emailVerified: false, createdAt: 1, updatedAt: 1 } }')};
  await ${write("updateOne", '{ model: "user", where: [{ field: "_id", value: user._id }], update: { name: args.b } }')};
  await ${write("deleteOne", `{ model: "session", ${BY_ID} }`)};`, "g")}`,
  };
  for (const [f, text] of Object.entries(files)) {
    mkdirSync(join(dir, "convex", f, ".."), { recursive: true });
    writeFileSync(join(dir, "convex", f), text);
  }
  const r = migrateConvex({ src: join(dir, "convex"), out: join(dir, "ember") });
  for (const helper of ["authCreate", "authUpdateOne", "authDeleteOne", "authCommands"]) expect(r.outputs["a.ts"]).toContain(`${helper}(ctx, `);
  expect(r.outputs["authCompat.ts"]).not.toMatch(/ctx\.db|"organization\w*": \{/);
  expect((await verify(join(dir, "ember"), false)).diagnostics).toEqual([]);
}, 60_000);
