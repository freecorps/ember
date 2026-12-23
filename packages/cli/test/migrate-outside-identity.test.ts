// Code beside the functions directory that reads an identity and imports nothing of Convex's (#240): it is not converted
// (outside.ts), so its claims are `undefined` in Ember, and an item says so. And helpers that call `ctx.runQuery`.
import { mkdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { app, compare, HEAD, holes, root, type Call } from "./migrate-app.ts";

const DESK = `export const requireUser = async (ctx: any) => { const who = await ctx.auth.getUserIdentity(); if (!who || who.banned) throw new Error("denied"); return who.subject; };
export const mailOf = async (ctx: any) => { const who = await ctx.auth.getUserIdentity(); return who?.email ?? null; };
`;
const using = (from: string) => `${HEAD}import { mailOf, requireUser } from "${from}";
export const user = action({ args: { id: v.id("docs") }, handler: async (ctx) => await requireUser(ctx) });
export const mail = action({ args: { id: v.id("docs") }, handler: async (ctx) => await mailOf(ctx) });
`;
const CALLS: Call[] = ["user", "mail"].map((fn) => ({ fn, kind: "action" }));
const items = (r: { findings: Array<{ code: string; severity: string; file: string; message: string }> }) => r.findings.filter((f) => f.code === "outside-identity").map((f) => [f.severity, f.file, /\((lines? [\d, ]+)\)|: only the types of `(\w+)`/.exec(f.message)?.slice(1).find((x) => x)]);
/** A package of the workspace, linked in `node_modules` as a package manager does. */
const linked = (name: string, pkg: string, files: Record<string, string>, main: Record<string, string>) => {
  mkdirSync(join(root, name, "node_modules"), { recursive: true });
  mkdirSync(join(root, name, "packages", pkg), { recursive: true });
  symlinkSync(join("..", "packages", pkg), join(root, name, "node_modules", pkg));
  const own = Object.fromEntries(Object.entries({ ...files, "package.json": JSON.stringify({ name: pkg, version: "0.0.0", type: "module", ...main }) }).map(([f, t]) => [`../packages/${pkg}/${f}`, t]));
  return own;
};

describe("ember migrate convex: an identity read outside the functions directory", () => {
  it("in a module that is not converted: an item, where Ember answers another", async () => {
    const a = await app("outside-beside", using("../shared/desk"), { "../shared/desk.ts": DESK });
    expect(items(a.r)).toEqual([["manual", "../shared/desk.ts", "lines 1, 2"]]);
    expect(Object.keys(holes(await compare(a, CALLS))).sort()).toEqual(["mail", "user"]);
  });
  it("in a package of the workspace: its source, or its types only", async () => {
    const source = linked("outside-linked", "deskauth", { "index.ts": DESK }, { main: "index.ts", types: "index.ts" });
    expect(items((await app("outside-linked", using("deskauth"), source, true)).r)).toEqual([["manual", "../packages/deskauth/index.ts", "lines 1, 2"]]);
    const types = linked("outside-types", "desktypes", { "index.d.ts": `export declare const requireUser: (ctx: any) => Promise<any>;\nexport declare const mailOf: (ctx: { auth: any }) => Promise<any>;\nexport declare const shelf: (n: number) => number;\n`, "index.js": "" }, { main: "index.js", types: "index.d.ts" });
    expect(items((await app("outside-types", `${using("desktypes")}import { shelf } from "desktypes";\nexport const at = shelf(1);\n`, types, true)).r)).toEqual([["manual", "b.ts", "requireUser"], ["manual", "b.ts", "mailOf"]]);
  });
  it("nothing of one that only asks who it is, or that has the type of its ctx and is converted", async () => {
    const id = `export const mailOf = async (ctx: any) => { const who = await ctx.auth.getUserIdentity(); return who?.subject ?? null; };\nexport const requireUser = mailOf;\n`;
    const a = await app("outside-subject", using("../shared/desk"), { "../shared/desk.ts": id });
    expect(items(a.r)).toEqual([]);
    expect(holes(await compare(a, CALLS))).toEqual({});
    const typed = DESK.replaceAll("ctx: any", `ctx: import("../convex/_generated/server").ActionCtx`);
    const b = await app("outside-typed", using("../shared/desk"), { "../shared/desk.ts": typed });
    expect(items(b.r)).toEqual([]);
    expect(Object.entries(b.r.outputs).find(([f]) => /^_server\/.*shared\/desk\.ts$/.test(f))![1]).toContain("who?.claims?.email");
    expect(b.r.findings.filter((f) => f.severity === "manual").map((f) => [f.code, f.file])).toEqual([["identity-field", "../shared/desk.ts"]]);
    expect(Object.keys(holes(await compare(b, CALLS)))).toEqual(["user"]);
  });
});

describe("ember migrate convex: a helper that calls ctx.runQuery", () => {
  it("answers in an action what it did, also one that got a copy for queries", async () => {
    const a = await app(
      "helper-runquery",
      `${HEAD}import { anyApi } from "convex/server";
export const byId = query({ args: { id: v.id("docs") }, handler: async (ctx, { id }) => (await ctx.db.get(id))?.body ?? null });
const plain = async (ctx: any, id: any) => { const body = await ctx.runQuery((anyApi as any).b.byId, { id }); return body ? body + "!" : "none"; };
const typed = async (ctx: ActionCtx, id: any) => { const body = await ctx.runQuery((anyApi as any).b.byId, { id }); return body ? body + "!" : "none"; };
const both = async (ctx: QueryCtx | ActionCtx, id: any) => { const body = await ctx.runQuery((anyApi as any).b.byId, { id }); return body ? body + "!" : "none"; };
export const one = action({ args: { id: v.id("docs") }, handler: async (ctx, { id }) => await plain(ctx, id) });
export const two = action({ args: { id: v.id("docs") }, handler: async (ctx, { id }) => await typed(ctx, id) });
export const three = action({ args: { id: v.id("docs") }, handler: async (ctx, { id }) => await both(ctx, id) });
export const four = query({ args: { id: v.id("docs") }, handler: async (ctx, { id }) => await both(ctx, id) });
`,
    );
    expect(a.r.findings.filter((f) => f.severity === "manual")).toEqual([]);
    const out = await compare(a, [...["one", "two", "three"].map((fn): Call => ({ fn, kind: "action" })), { fn: "four", kind: "query" }]);
    // (The stand-in for Convex gives its `ctx` no `runQuery`: what it answers there is what is written here.)
    for (const [fn, x] of Object.entries(out)) expect([fn, x.converted]).toEqual([fn, [{ value: "secret!" }, { value: "secret!" }]]);
  });
});
