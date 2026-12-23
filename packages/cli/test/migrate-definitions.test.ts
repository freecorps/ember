// `ember migrate convex`: a function whose definition, or handler, is not written in the call that registers it. One in a
// constant that nothing else uses converts; of any other an item says that it was not found, and it stays as it was.
import { describe, expect, it } from "vitest";
import { app, compare, HEAD, REFUSED } from "./migrate-app.ts";

const ARGS = `args: { id: v.id("docs") }`;
const RUN = `async (ctx: any) => { if (!(await ctx.auth.getUserIdentity())) throw new Error("denied"); return "secret"; }`;
const [RIGHT, ASYNC] = [[{ error: "denied" }, { value: "secret" }], [1, 2].map(() => ({ error: expect.stringMatching(/returned a Promise/) }))];
const said = (r: Awaited<ReturnType<typeof app>>["r"]) => r.findings.filter((f) => f.code === "unread-handler").map((f) => [f.severity, /^(\w+ \w+) was not converted: its (.*?), and which/.exec(f.message)?.slice(1).join(": ")]);

describe("ember migrate convex: definitions", () => {
  const FOUND: Record<string, [source: string, files?: Record<string, string>]> = {
    constant: [`const def = { ${ARGS}, handler: ${RUN} };\nexport const q = query(def);`],
    after: [`export const q = query({ ...{}, ${ARGS}, handler: ${RUN} });`],
    cast: [`const def = { ${ARGS}, async handler(ctx: any) { if (!(await ctx.auth.getUserIdentity())) throw new Error("denied"); return "secret"; } } as const;\nexport const q = query(def as any);`],
    imported: [`import { def } from "./defs";\nexport const q = query(def);`, { "defs.ts": `import { v } from "convex/values";\nexport const def = { ${ARGS}, handler: ${RUN} };\n` }],
    named: [`const read = ${RUN};\nconst def = { ${ARGS}, handler: read };\nexport const q = query(def);`],
    custom: [`const signed = customQuery(query, customCtx(async (ctx) => { if (!(await ctx.auth.getUserIdentity())) throw new Error("denied"); return { word: "secret" }; }));\nconst def = { ${ARGS}, handler: async (ctx: any) => { await ctx.db.query("docs").collect(); return ctx.word; } };\nexport const q = signed(def);`],
  };
  it.each(Object.entries(FOUND))("converts: %s", async (name, [source, files]) => {
    const a = await app(`definition-${name}`, `${HEAD}${source}\n`, files);
    expect((await compare(a, [{ fn: "q", kind: "query" }])).q).toEqual({ original: RIGHT, converted: RIGHT });
    expect(said(a.r)).toEqual([]);
  }, 60_000);

  // Used for something else too, changed, or not seen: an action keeps the function it had.
  const LOST: Record<string, [source: string, what: string]> = {
    shared: [`const def = { ${ARGS}, handler: ${RUN} };\nexport const q = query(def);\nexport const act = action(def);`, "definition is `def`"],
    called: [`const def = { ${ARGS}, handler: ${RUN} };\nexport const q = query(def);\nexport const act = action({ ${ARGS}, handler: async (ctx) => await def.handler(ctx) });`, "definition is `def`"],
    changed: [`const def = { ${ARGS}, handler: async (_: any) => "open" };\ndef.handler = ${RUN};\nexport const q = query(def);`, "definition is `def`"],
    variable: [`let def = { ${ARGS}, handler: ${RUN} };\nexport const q = query(def);`, "definition is `def`"],
    spread: [`const base = { handler: ${RUN} };\nexport const q = query({ ...base, ${ARGS} });`, "definition is `{ ...base, args: { id: v.id(\"docs\") } }`"],
    store: [`const store = new Map<string, any>();\nstore.set("read", ${RUN});\nexport const q = query({ ${ARGS}, handler: store.get("read") });\nexport const act = action({ ${ARGS}, handler: async (ctx) => await store.get("read")(ctx) });`, 'handler is `store.get("read")`'],
    made: [`const make = () => ${RUN};\nexport const q = query({ ${ARGS}, handler: make() });`, "handler is `make()`"],
  };
  it.each(Object.entries(LOST))("says that it did not find: %s", async (name, [source, what]) => {
    const a = await app(`definition-lost-${name}`, `${HEAD}${source}\n`);
    const acts = source.includes("const act =");
    const out = await compare(a, [{ fn: "q", kind: "query" }, ...(acts ? [{ fn: "act", kind: "action" } as const] : [])]);
    expect(out.q).toEqual({ original: RIGHT, converted: ASYNC });
    if (acts) expect(out.act).toEqual({ original: RIGHT, converted: RIGHT });
    expect(said(a.r)).toEqual([["manual", `query q: ${what}`]]);
  }, 60_000);

  it("says nothing of an action, nor of a handler whose type says that it answers no Promise", async () => {
    const a = await app(
      "definition-quiet",
      `${HEAD}const make = (n: number) => (_: any) => n;
const held: any = { run: ${RUN} };
export const q = query({ ${ARGS}, handler: make(1) });
export const act = action({ ${ARGS}, handler: held.run });\n`,
    );
    expect(await compare(a, [{ fn: "q", kind: "query" }, { fn: "act", kind: "action" }])).toEqual({
      q: { original: [{ value: 1 }, { value: 1 }], converted: [{ value: 1 }, { value: 1 }] },
      act: { original: RIGHT, converted: RIGHT },
    });
    expect(said(a.r)).toEqual([]);
  }, 60_000);
});

describe("ember migrate convex: `SessionIdArg` of convex-helpers, whose validators are Convex's", () => {
  const own = (args: string, more = "") => `const own = customQuery(query, { args: ${args}, input: async (ctx, { sessionId }: any) => { ${more} return { ctx: { s: sessionId }, args: {} }; } });\nexport const read = own({ args: {}, handler: async (ctx: any) => ctx.s });`;
  it.each<[string, string, written: string, refuses?: true]>([
    ["spread by a builder", own("{ ...SessionIdArg }"), "args: { sessionId: v.string() }"],
    ["spread by a builder, beside another", own("{ n: v.optional(v.number()), ...SessionIdArg }"), "args: { n: v.optional(v.number()), sessionId: v.string() }"],
    ["the whole of a builder's", own("SessionIdArg"), "args: { sessionId: v.string() }"],
    ["spread by a builder that is refused", own("{ ...SessionIdArg }", "for (const x of [ctx]) void x;"), "args: { sessionId: v.string() }", true],
    ["spread by a function", `export const read = query({ args: { ...SessionIdArg }, handler: async (_ctx, a) => a.sessionId });`, "args: { sessionId: v.string() }"],
    ["the whole of a function's", `export const read = query({ args: SessionIdArg, handler: async (_ctx, a) => a.sessionId });`, "args: { sessionId: v.string() }"],
    ["in a constant", `const base = { ...SessionIdArg };\nexport const read = query({ args: base, handler: async (_ctx, a) => a.sessionId });`, "const base = { sessionId: v.string() };"],
  ])("%s", async (name, source, written, refuses) => {
    const a = await app(`session-${name.replace(/\W+/g, "-")}`, `${HEAD}${source}\n`);
    const code = a.text.replace(/^\/\/.*$/gm, "");
    expect(code).toContain(written);
    expect(code).not.toContain("convex-helpers");
    expect(a.r.findings.filter((f) => f.severity === "manual" && f.message.includes("SessionIdArg"))).toEqual([]);
    const { read } = await compare(a, [{ fn: "read", kind: "query", args: { sessionId: "s", id: undefined } }]);
    expect(read!.original).toEqual([{ value: "s" }, { value: "s" }]);
    expect(read!.converted).toEqual(refuses ? [REFUSED, REFUSED] : read!.original);
  }, 60_000);
});
