// `ember migrate convex` (#245): a factory that a module calls as it loads, with an object that says what to make
// (`defineTool({ name, lends })`). What it makes outlives a call, and so does the object: a member of it that is called may
// change it by `this`, and a text that is made of it once (`size ??= …`) is kept for every tenant. Both are left alone where what
// the app gives there is known and leaves it as it is; each other way to write it has an item. And what such a factory gives, in each of a list that a `map` makes: the
// forms that migrate-list-members.test.ts does not have.
import { beforeAll, describe, expect, it } from "vitest";
import { type App, app, compare, HEAD, holes, type Call } from "./migrate-app.ts";
import { migrateFiles } from "./migrate-oracle.ts";

interface Parts { size: string; stopped: string; first: string; lend: string; find: string; more: string; use: string; json: string }
const PARTS: Parts = {
  size: "() => (size ??= JSON.stringify({ name: spec.name, about: spec.about }).length)",
  stopped: "turn.dirty && (spec.access.stopped || spec.lends?.(input, turn.who) === true)",
  first: "",
  lend: "({ name, ...more, lends: (input) => toOthers(name, input) })",
  find: '({ name: "find", about: "finds", input: { to: "x" }, access: {} })',
  more: "",
  use: "",
  json: "",
};
const TOOLS = ({ size, stopped, first, json }: Parts) => `import { keep } from "guards";
${json}
export interface Who { id: string }
export interface Turn { dirty: boolean; who: Who }
export interface Input { to: string }
export interface Tool { name: string; access: { stopped?: boolean }; size: () => number; build: (turn: Turn) => (input: Input) => boolean }
export interface Spec { name: string; about: string; fields?: unknown; brief?: Record<string, string>; input: Input; access: { stopped?: boolean }; lends?: (input: Input, who: Who) => boolean }
const NAME = /^[a-z]+$/;
export function defineTool(spec: Spec): Tool {
  if (!NAME.test(spec.name)) throw new Error(\`bad name \${spec.name}\`);
  let size: number | undefined;
  ${first}
  return {
    name: spec.name,
    access: spec.access,
    size: ${size},
    build: (turn) => {
      const stopped = (input: Input) => ${stopped};
      return (input) => stopped(input) === true;
    },
  };
}
`;
const LEND = ({ lend, find, more }: Parts) => `const toOthers = (name: string, input: Input) => input.to !== name;
${more}
const lendTool = (name: string, more: { about: string; input: Input; access: { stopped?: boolean } }) => defineTool${lend};
export const TOOLS = [lendTool("lend", { about: "lends", input: { to: "a" }, access: {} }), lendTool("keep", { about: "keeps", input: { to: "a" }, access: { stopped: true } }), defineTool${find}];
`;
const USE = ({ use }: Parts) => `${use} const n = (await ctx.db.query("docs").collect()).length; return [n, TOOLS.filter((t) => !t.access.stopped).reduce((all, t) => all + t.size(), 0), TOOLS.map((t) => t.build({ dirty: true, who: { id: "a" } })({ to: "keep" })), TOOLS.map((t) => t.size())];`;

const JSON_OF = `const LABELS: Record<string, string> = { a: "A" }; const jsonOf = (of: unknown, brief: Record<string, string>): unknown => { const out: Record<string, unknown> = {}; for (const [k, x] of Object.entries(brief)) out[k] = [LABELS[k] ?? k, x.trim()]; return { of: typeof of, out }; };`;
/** The same function, that does `does` before it gives what it made; `more`: what is beside it. */
const DOES = (does: string, more = "") => `${JSON_OF.replace("return {", `${does} return {`)}${more}`;
/** A size of what a function of the app makes, of what a package made. */
const PACKED = { json: JSON_OF, first: 'const fields = keep(spec.input); const brief = (spec.input ?? {}) as unknown as Record<string, string>;', size: "() => (size ??= JSON.stringify({ name: spec.name, about: spec.about, fields: jsonOf(fields, brief) }).length)" };
/** What `keep` answers (`from`), copied by `copy`, and written to further in. */
const COPIED = (copy: string, from = "of") => `const full = ${copy.replace("$", `keep(${from})`)} as { [key: string]: any; parts?: Record<string, unknown> };`;
const FURTHER = 'for (const [k, about] of Object.entries(brief)) if (full.parts?.[k]) full.parts[k] = { kind: "object", about };';
const PARTED = "{ parts: { to: { a: 1 }, by: 2 }, more: { in: { n: 1 } } }";
const BY_JSON = "JSON.parse(JSON.stringify($))";
const CONVERTED: Record<string, Partial<Parts>> = {
  "a member that some give, and a size that is made once": {},
  "a member that is called where it is there": { stopped: "(spec.lends ? spec.lends(input, turn.who) : false)" },
  "a size of a copy of what a package gave, that is written further in": { ...PACKED, json: DOES(`${COPIED(BY_JSON, PARTED)} ${FURTHER} out.full = full;`) },
  "the same, by `structuredClone`": { ...PACKED, json: DOES(`${COPIED("structuredClone($)", PARTED)} ${FURTHER} out.full = full;`) },
  "the same, beside a `global` and a `window` of other objects": { ...PACKED, json: DOES(`${COPIED("structuredClone($)", PARTED)} ${FURTHER} out.full = full;`, ' export const isAll = (re: RegExp) => re.global; export const wide = (of: { window: number }) => { const { window: w } = of; return w + of.window + (typeof globalThis.crypto === "object" ? 1 : 0); }; export const read = (x: string) => JSON.parse(x);') },
  "a size of a copy that is written at any depth": { ...PACKED, json: DOES(`${COPIED(BY_JSON, PARTED)} full.more.in.n += 2; full.more.in["to"] = brief.to; full.more.all = ["a"]; delete full.more.in.n; full.parts ??= {}; full.parts.end = { deep: { k: 1 } }; full.about = brief.to; out.full = full;`) },
  "a member that is a function with a name": { lend: "({ name, ...more, lends: toMe })", more: 'const toMe = (input: Input, who: Who) => input.to === who.id;' },
  "a member that is a method": { lend: "({ name, ...more, lends(input) { return toOthers(name, input); } })" },
  "a method that reads its object by `this`": { lend: "({ name, ...more, lends(input) { return this.about.length > input.to.length; } })" },
  "a member that nobody gives": { lend: "({ name, ...more })" },
  "a member that a spread brings": { lend: "({ name, ...more, ...RULE })", more: 'const RULE = { lends: (input: Input, who: Who) => input.to === who.id };' },
  "an object that has a name first": { find: "(spec0)", more: 'const spec0: Spec = { name: "find", about: "finds", input: { to: "x" }, access: {}, lends: (input) => input.to === "keep" };' },
  "a size that is made in a block": { size: "() => { if (!size) size = spec.about.length + 1; return size; }" },
  "a size of a text of a module": { size: "() => (size ??= `${HEAD}${spec.name}`.trim().length)", first: 'const HEAD = "tool: ";' },
  "a size of all its input": { size: "() => (size ??= JSON.stringify({ ...spec.input, name: spec.name }).length)" },
  "a size of what a function of the app makes of a package's": PACKED,
  "a size of a part of what it is given, beside a package's": { ...PACKED, find: '({ name: "find", about: "finds", input: { to: "x" }, fields: { to: 1 }, brief: { to: "to whom " }, access: {} })', first: "const fields = keep(spec.fields); const brief = (spec.brief ?? {}) as Record<string, string>;" },
  "a size that is the text of it": { ...PACKED, size: "() => (size ??= String(jsonOf(fields, brief)).length + (spec.about ? 1 : 0))" },
  "a size of a function that sets members of what it makes, by their names": { ...PACKED, json: DOES('out.kind = "text"; out.all = Object.keys(brief).map((k) => k.length); out.n = 1; (out.n as number) += 2;') },
  "a size of a function that takes members out of what it makes": { ...PACKED, json: DOES('out.kind = "text"; delete out.kind; for (const k of Object.keys(out)) if (k === "to") delete out[k];') },
  "a size of a function that asks a set and a map of the module, which nobody changes": { ...PACKED, json: DOES('for (const k of Object.keys(brief)) if (COPIED.has(k)) out[k] = NAMES.get(k) ?? k; out.n = [...COPIED].length + NAMES.size; for (const k of COPIED) out[k + k] = 1;', ' const COPIED = new Set(["to", "by"]); const NAMES = new Map([["to", "To whom"]]); export const isCopied = (k: string) => COPIED.has(k);') },
  "a size of a list of texts": { size: '() => (size ??= [spec.name, spec.about, "end"].join(" ").length * 2)' },
};
/** A row goes through two helpers with its options, and the last one makes a desk when it is given none. */
const DESKS = `type Row = { _id: string; body: string };
interface Desk { sees: (book: Row) => Promise<boolean>; opens: (box: Row) => Promise<boolean> }
function makeDesk(ctx: QueryCtx, shelf: string): Desk { return { sees: async (book) => (await ctx.db.get(book._id as any)) !== null && shelf !== "", opens: async (box) => (await ctx.db.get(box._id as any)) === null }; }
interface More { lamp?: Row; limit?: number; desk?: Desk }
async function toRow(ctx: QueryCtx, row: Row, more: More) { const desk = more.desk ?? makeDesk(ctx, "none"); return [(await desk.sees(row)) ? row.body : null, await desk.opens(row), more.lamp?.body, more.limit]; }
async function toRows(ctx: QueryCtx, rows: Row[], more: More) { const out: unknown[] = []; for (const row of rows) out.push(await toRow(ctx, row, more)); return out; }`;
const FOUND = 'const found: { row: Row; rows: Row[] }[] = []; for (const id of ids) { const row = (await ctx.db.get(id as any)) as Row | null; if (row) found.push({ row, rows: [row, row] }); } const desk = makeDesk(ctx, "a");';
/** `each`: what the first `map` gives of `pair`. */
const ready = (each: string) => `const ready = await Promise.all(found.map(async (pair) => { const lamp = (await ctx.db.get(pair.row._id as any)) as Row | null; ${each.includes("return ") ? each : `return ${each};`} }));`;
const SHAPE = "{ ...pair, more: { lamp: lamp ?? undefined, limit: 5, desk } satisfies More }";
const OUT = "return await Promise.all(ready.map(async (pair, i) => [i, await toRows(ctx, pair.rows, pair.more)]));";
const LISTED: Record<string, string> = {
  "in a list of a list": `${ready(SHAPE)} const again = await Promise.all(ready.map(async (pair) => ({ rows: pair.rows, more: { ...pair.more, limit: 9 } }))); return await Promise.all(again.map(async (pair) => await toRows(ctx, pair.rows, pair.more)));`,
  "another of the same factory in one of them": `${ready("return ids.length > 5 ? { ...pair, more: { limit: 1, desk } } : { ...pair, more: { limit: 2, desk: makeDesk(ctx, '') } };")} ${OUT}`,
};
const manualOf = (r: App["r"]) => r.findings.filter((f) => f.severity === "manual").map((f) => `${f.code}: ${f.message}`);

describe("what a factory is given as its module loads, as it was", () => {
  const all = Object.values(CONVERTED).map((c): Parts => ({ ...PARTS, ...c }));
  const lists = Object.values(LISTED);
  const names = [...Object.keys(CONVERTED), ...Object.keys(LISTED).map((name) => `an object in each of a list, ${name}`)];
  let a: App;
  let out: Awaited<ReturnType<typeof compare>>;
  beforeAll(async () => {
    const files = Object.fromEntries(all.map((p, i) => [`tools${i}.ts`, TOOLS(p)]));
    const code = all.map((p, i) => `import { defineTool as defineTool${i}, type Input as Input${i}, type Spec as Spec${i}, type Who as Who${i} } from "./tools${i}";\n${LEND(p)}`.replace(/\b(defineTool|Input|Spec|Who|toOthers|lendTool|TOOLS|RULE|spec0|toMe)\b(?! as)/g, `$1${i}`) + `export const see${i} = query({ args: { id: v.id("docs") }, handler: async (ctx: QueryCtx) => { ${USE(p).replaceAll("TOOLS", `TOOLS${i}`)} } });\n`);
    const listed = lists.map((use, i) => `${DESKS}\nexport const see${all.length + i} = query({ args: { id: v.id("docs") }, handler: async (ctx: QueryCtx, args: any) => { const ids: string[] = [args.id, args.id]; ${FOUND} ${use} } });\n`.replace(/\b(Row|Desk|makeDesk|More|toRow|toRows)\b/g, `$1${i}`));
    a = await app("specs", HEAD + code.join("") + listed.join(""), files);
    out = await compare(a, names.map((_, i): Call => ({ fn: `see${i}`, kind: "query" })), [undefined]);
  }, 120_000);
  it("converts and says nothing", () => expect(manualOf(a.r)).toEqual([]));
  it.each(names.map((name, i) => [name, i] as const))("answers the same: %s", (_name, i) => {
    const got = out[`see${i}`]!;
    expect(got.original[0]).toHaveProperty("value");
    expect(holes({ [`see${i}`]: got })).toEqual({});
  });
});

const SPEC0 = '{ name: "find", about: "finds", input: { to: "x" }, access: {}';
/** `of`: the name that the item is about. */
const STAYS: Record<string, Partial<Parts> & { of: string }> = {
  "a method that writes its `this`": { of: "spec", lend: "({ name, ...more, lends(input) { this.about = input.to; return true; } })" },
  "a function that writes its `this`": { of: "spec", lend: "({ name, ...more, lends: function (this: Spec, input: Input) { this.about = input.to; return true; } })" },
  "a method that writes its `this`, given by one of two factories that call each other": { of: "spec", find: "(spec0)", more: `const spec0: Spec = ${SPEC0} }; const one = (n: number, spec: Spec): Tool => (n ? two(n - 1, spec) : defineTool(spec)); const two = (n: number, spec: Spec): Tool => one(n, { ...spec, lends(input) { this.about = input.to; return true; } }); export const FOUND = one(1, spec0);` },
  "a function with a name that writes its `this`": { of: "spec", lend: "({ name, ...more, lends: mark })", more: "function mark(this: Spec, input: Input) { this.access.stopped = input.to.length > 3; return true; }" },
  "one that keeps its `this`": { of: "spec", lend: "({ name, ...more, lends(input) { kept.push(this); return !!input; } })", more: "const kept: unknown[] = [];" },
  "one that writes to the object by its first name": { of: "spec0", find: "(spec0)", more: `const spec0: Spec = ${SPEC0}, lends: (input) => { spec0.about = input.to; return true; } };` },
  "one of many that is not known": { of: "spec", find: `(${SPEC0}, lends: ext.lends })`, more: "declare const ext: any;" },
  "one that a package gives": { of: "spec", find: `(${SPEC0}, lends: lends as any })`, more: 'import { lends } from "some-rules";' },
  "one that a spread brings, out of sight": { of: "spec", find: `(${SPEC0}, ...JSON.parse("{}") })` },
  "one that is given later": { of: "spec", find: "(spec0)", more: `const spec0: Spec = ${SPEC0} };`, use: "spec0.lends = (input) => input.to === String(ctx.db); " },
  "one that is given later in the factory": { of: "spec", stopped: "(spec.lends = (i) => i.to === turn.who.id, spec.lends(input, turn.who))" },
  "an object that is merged into": { of: "spec", stopped: "(Object.assign(spec, { about: input.to }), spec.lends?.(input, turn.who) === true)" },
  "an accessor that gives it": { of: "spec", find: `(${SPEC0}, get lends() { return (input: Input) => input.to === this.about; } })` },
  "an object that is made out of sight": { of: "spec", find: "(JSON.parse(\"{}\") as Spec)" },
  "a size of an argument": { of: "size", size: "(more = 0) => (size ??= spec.name.length + more)" },
  "a size of who asks": { of: "size", first: "let last = \"\";", stopped: "((last = turn.who.id), false)", size: "() => (size ??= last.length)" },
  "a size of a `let` of the module": { of: "size", more: "let count = 0;", first: "let calls = 0;", stopped: "++calls > 2", size: "() => (size ??= calls)" },
  "a size that is made again": { of: "size", stopped: "((size = undefined), false)" },
  "a size that is asked before it is made": { of: "size", size: "() => (size === undefined ? (size = spec.name.length) : -1)" },
  "a size of who builds it": { of: "size", stopped: "(size ??= turn.who.id.length) > 3", size: "() => size ?? 0" },
  "a size of who builds it, by a function of its own": { of: "size", stopped: "(() => (size ??= turn.who.id.length))() > 3", size: "() => 1" },
  "an object of the call that made it, which a function changes": { of: "more", lend: "({ name, about: more.about, input: more.input, access: more.access, lends: (input) => { more.access.stopped = !input; return true; } })" },
  "a size of the time": { of: "size", size: "() => (size ??= Date.now())" },
  "a size that is drawn": { of: "size", size: "() => (size ??= Math.random())" },
  "a size of what a call changes": { of: "size", stopped: "((spec.about = turn.who.id), false)", size: "() => (size ??= spec.about.length)" },
  "a size of what a call changes further in": { of: "size", stopped: "((spec.input.to = turn.who.id), false)", size: "() => (size ??= JSON.stringify(spec.input).length)" },
  "a size of a list that a call fills": { of: "size", first: "const seen: string[] = [];", stopped: "seen.push(turn.who.id) > 3", size: "() => (size ??= seen.length)" },
  "a size of a map that a call fills": { of: "size", first: "const seen = new Map<string, number>();", stopped: "seen.set(turn.who.id, 1).size > 3", size: "() => (size ??= seen.size)" },
  "a size of an accessor": { of: "size", find: `(${SPEC0.replace('about: "finds"', "get about() { return String(Date.now()); }")} })` },
  "a size of a function of the app": { of: "size", first: "let n = 0; const next = () => ++n;", size: "() => (size ??= next())" },
  "a size of a function in the object": { of: "size", size: "() => (size ??= Number(spec.lends?.({ to: \"\" }, { id: \"\" })))" },
  "a size of a `toJSON`": { of: "size", more: "export const odd = { toJSON() { return Date.now(); } };", size: "() => (size ??= JSON.stringify(spec.input).length)" },
  "an object that is said to be a number": { of: "size", size: "() => (size ??= ({ of: spec.name }) as unknown as number)" },
  "a list that is said to be a number": { of: "size", size: "() => (size ??= spec.name.split(\"\") as unknown as number)" },
  "a size of a function that reads a map of the module": { ...PACKED, of: "size", json: JSON_OF.replace("LABELS[k]", "NAMES.get(k)") + " const NAMES = new Map<string, string>(); export const nameIt = (k: string) => NAMES.set(k, k);" },
  "a size of a function that writes to a map of the module": { ...PACKED, of: "size", json: JSON_OF.replace("return {", "NAMES.set(String(brief.to), 1); return {") + " const NAMES = new Map<string, number>();" },
  "a size of a function that counts": { ...PACKED, of: "size", json: JSON_OF.replace("typeof of", "++count") + " let count = 0;" },
  "a size of a function that asks for the time": { ...PACKED, of: "size", json: JSON_OF.replace("typeof of", "new Date().getTime()") },
  "a size of a function that draws": { ...PACKED, of: "size", json: JSON_OF.replace("typeof of", "Math.random()") },
  "a size of a function that calls one that draws": { ...PACKED, of: "size", json: JSON_OF.replace("typeof of", "drawn()") + " const drawn = () => Math.random();" },
  "a size of a function that writes to what it is given": { ...PACKED, of: "size", json: JSON_OF.replace("return {", "brief.more = \"x\"; return {") },
  "a size of a function that takes a member out of what it is given": { ...PACKED, of: "size", json: DOES("delete brief.to;") },
  "a size of a function that writes to what it is given, by what it makes": { ...PACKED, of: "size", json: DOES('const own = { brief }; own.brief.more = "x";') },
  "a size of a function that sets what it makes to who asked last": { ...PACKED, of: "size", json: DOES("out.who = last;", ' let last = ""; export const asks = (who: string) => { last = who; };') },
  "a size of a function that gives what it makes another prototype": { ...PACKED, of: "size", json: DOES("(out as any).__proto__ = brief;") },
  "a size of a function that asks a set that a call adds to": { ...PACKED, of: "size", json: DOES("out.is = SEEN.has(String(brief.to));", ' const SEEN = new Set(["to"]); export const see = (k: string) => { SEEN.add(k); };') },
  "a size of a function that asks a set that a call takes out of": { ...PACKED, of: "size", json: DOES("out.is = SEEN.has(String(brief.to));", ' const SEEN = new Set(["to"]); export const drop = (k: string) => (SEEN as any).delete(k);') },
  "a size of a function that asks a set with another name": { ...PACKED, of: "size", json: DOES("out.is = SEEN.has(String(brief.to));", ' const SEEN = new Set(["to"]); const other = SEEN; export const see = (k: string) => { other.add(k); };') },
  "a size of a function that asks a set that a package has": { ...PACKED, of: "size", json: DOES("out.is = SEEN.has(String(brief.to));", ' const SEEN = new Set(["to"]); keep(SEEN);') },
  "a size of a function that asks a set of the time": { ...PACKED, of: "size", json: DOES("out.is = SEEN.has(String(brief.to));", " const SEEN = new Set([String(Date.now())]);") },
  "a size of a function that asks a map of objects": { ...PACKED, of: "size", json: DOES('out.is = SEEN.get("to")?.n;', ' const SEEN = new Map([["to", { n: 1 }]]); export const count = () => { SEEN.get("to")!.n++; };') },
  "a size of a function that writes further in, to what a package gave": { ...PACKED, of: "size", json: DOES('const full = keep(of) as { parts?: Record<string, unknown> }; for (const [k, about] of Object.entries(brief)) if (full.parts?.[k]) full.parts[k] = { kind: "object", about };') },
  "a size of a shallow copy that is written further in": { ...PACKED, of: "size", json: DOES(`${COPIED("{ ...($ as object) }", PARTED)} ${FURTHER}`) },
  "a size of a shallow copy that is written further in, by `Object.assign`": { ...PACKED, of: "size", json: DOES(`${COPIED("Object.assign({}, $)", PARTED)} ${FURTHER}`) },
  "a size of a copy by a `structuredClone` of the app": { ...PACKED, of: "size", json: DOES(`const structuredClone = (x: unknown) => x; ${COPIED("structuredClone($)", PARTED)} ${FURTHER}`) },
  "a size of a copy by a `structuredClone` that the app replaces": { ...PACKED, of: "size", json: DOES(`${COPIED("structuredClone($)", PARTED)} ${FURTHER}`, ' globalThis.structuredClone = ((x: unknown) => x) as any;') },
  "a size of a copy by a `JSON.parse` that the app replaces": { ...PACKED, of: "size", json: DOES(`${COPIED(BY_JSON, PARTED)} ${FURTHER}`, ' const same = JSON.parse; JSON.parse = (x) => same(x);') },
  "a size of a copy by a `structuredClone` that the app may replace by another name": { ...PACKED, of: "size", json: DOES(`${COPIED("structuredClone($)", PARTED)} ${FURTHER}`, " const g = globalThis as any; g.structuredClone = (x: unknown) => x;") },
  "a size of a copy by a `JSON` that the app gives away": { ...PACKED, of: "size", json: DOES(`${COPIED(BY_JSON, PARTED)} ${FURTHER}`, ' Object.assign(JSON, { more: 1 });') },
  "a size of a copy by a `JSON.parse` with a function": { ...PACKED, of: "size", json: DOES(`${COPIED("JSON.parse(JSON.stringify($), (_k, x) => (x === 2 ? of : x))", PARTED)} ${FURTHER}`) },
  "a size of a copy that is made after the first write": { ...PACKED, of: "size", json: DOES(`const own = keep(of) as any; own.parts.x = 1; ${COPIED("JSON.parse(JSON.stringify(own))")} ${FURTHER}`) },
  "a size of what is copied and written after": { ...PACKED, of: "size", json: DOES(`const own = keep(of) as any; ${COPIED("JSON.parse(JSON.stringify(own))")} ${FURTHER} own.parts.x = 1;`) },
  "a size of a copy that the module keeps": { ...PACKED, of: "size", json: DOES(`KEPT.parts.x = 1; out.kept = KEPT;`, ' const KEPT = JSON.parse(JSON.stringify(keep({ parts: {} })));') },
  "a size of a copy that is written to by a second name": { ...PACKED, of: "size", json: DOES(`${COPIED(BY_JSON, PARTED)} const parts = full.parts!; parts.x = 1;`) },
  "a size of a copy that holds what a package gave, which is written to": { ...PACKED, of: "size", json: DOES(`${COPIED(BY_JSON, PARTED)} full.parts = of as any; full.parts!.x = 1;`) },
  "a size of a copy that holds what a package gave further in, which is written to": { ...PACKED, of: "size", json: DOES(`${COPIED(BY_JSON, PARTED)} full.more = { of }; full.more.of.x = 1;`) },
  "a size of a copy that holds what a package gave by a key that is computed": { ...PACKED, of: "size", json: DOES(`${COPIED(BY_JSON, PARTED)} for (const k of Object.keys(brief)) full[k] = of; full.to.x = 1;`) },
  "a size of a copy whose prototype is what a package gave": { ...PACKED, of: "size", json: DOES(`${COPIED(BY_JSON, PARTED)} full.more = { __proto__: of as object }; full.more.to.x = 1;`) },
  "a size of a copy that is written to by the way of its class": { ...PACKED, of: "size", json: DOES(`${COPIED(BY_JSON, PARTED)} full.constructor.x = 1;`) },
  "a size of a function that calls what it is given": { ...PACKED, of: "size", json: JSON_OF.replace("typeof of", "(of as { go: () => number }).go()") },
  "a size of a function that takes a function out of it": { ...PACKED, of: "size", json: JSON_OF.replace("const out", "const { go } = of as { go: () => number }; const n = go(); void n; const out") },
  "a size of a factory that a call calls too": { ...PACKED, of: "size", use: 'const own = defineTool({ name: "own", about: String(ctx.db), input: { to: "x" }, access: {} }); void own.size();' },
  "a size of a part that a call writes to": { ...PACKED, of: "size", first: "const fields = keep(spec.fields); const brief = (spec.brief ?? {}) as Record<string, string>;", stopped: "((brief.last = turn.who.id), false)" },
  "a size of a part that a call writes to by the object": { ...PACKED, of: "size", first: "const fields = keep(spec.fields); const brief = (spec.brief ?? {}) as Record<string, string>;", stopped: "((spec.brief!.last = turn.who.id), false)" },
  "a size of a part with an accessor": { ...PACKED, of: "size", first: "const fields = keep(spec.fields); const brief = (spec.brief ?? {}) as Record<string, string>;", find: `(${SPEC0}, brief: { get to() { return String(Date.now()); } } })` },
  "two sizes that are made in one": { of: "size", first: "let other: number | undefined;", size: "() => (size ??= other ??= spec.name.length)" },
  "a size by a key that is computed": { of: "size", size: "() => (size ??= String((spec as any)[process.pid ? \"name\" : \"about\"]).length)" },
};
describe("what the item of a size says", () => {
  const said = (json: string) => {
    const p = { ...PARTS, ...PACKED, json };
    return manualOf(migrateFiles({ "tools.ts": TOOLS(p), "b.ts": `import { query, type QueryCtx } from "./_generated/server";\nimport { defineTool, type Input, type Spec, type Who } from "./tools";\n${LEND(p)}export const see = query({ args: {}, handler: async (ctx: QueryCtx) => { ${USE(p)} } });\n` })).filter((m) => m.includes("`size` outlives")).join("\n");
  };
  const WAY = /`full\.parts\[k\] = \{ kind: "object", about \}` \(\S*tools\.ts:\d+\) writes into what a package answered, which it may answer again: copy that first, `JSON\.parse\(JSON\.stringify\(…\)\)` where it is plain data, and run the codemod again\. Or make it inside/;
  it("names the way out of a write into what a package answered", () => expect(said(DOES(`${COPIED("$")} ${FURTHER}`))).toMatch(WAY));
  it("also where a function of the app calls the one that writes", () => expect(said(`${DOES(`${COPIED("$")} ${FURTHER}`).replace("const jsonOf =", "const inner =")} const jsonOf = (of: unknown, brief: Record<string, string>) => [inner(of, brief)];`)).toMatch(WAY));
  it("not where a copy would not do", () => {
    const of = said(DOES(`${COPIED("$")} full.parts = brief; full.parts.x = 1;`));
    expect(of).toContain("Make it inside the function");
    expect(of).not.toContain("copy that first");
    expect(said(DOES('brief.more = "x";'))).not.toContain("copy that first");
  });
});
describe("has an item, and the query stays async", () => {
  it.each(Object.entries(STAYS))("%s", (_name, { of, ...c }) => {
    const p = { ...PARTS, ...c };
    const r = migrateFiles({ "tools.ts": TOOLS(p), "b.ts": `import { query, type QueryCtx } from "./_generated/server";\nimport { defineTool, type Input, type Spec, type Who } from "./tools";\n${LEND(p)}export const see = query({ args: {}, handler: async (ctx: QueryCtx) => { ${USE(p)} } });\n` });
    expect(manualOf(r).filter((m) => m.startsWith("module-state")).join("\n")).toContain(`\`${of}\` outlives a call`);
    expect(manualOf(r).join("\n")).toMatch(/query see stays async because it uses/);
  });
});

describe("a size that the module keeps, of what a factory was given", () => {
  // (Whoever asks first says which of the two it is of. `size` is of its own shelf, and may be asked first.)
  it.each([
    ["the variable after the factory", (factory: string, kept: string) => factory + kept],
    ["the variable before it", (factory: string, kept: string) => kept + factory],
  ])("has an item: %s", (_name, order) => {
    const of = "JSON.stringify({ n: len() }).length";
    const factory = `function shelf(name: string) { let size: number | undefined; const len = () => name.length; return { size: () => (size ??= ${of}), first: () => (measured ??= ${of}) }; }\n`;
    const r = migrateFiles({ "b.ts": `import { query, type QueryCtx } from "./_generated/server";\n${order(factory, "let measured: number | undefined;\n")}const A = shelf("a"); const B = shelf("bbb");\nexport const see = query({ args: {}, handler: async (ctx: QueryCtx, a: { one: boolean }) => { const n = (await ctx.db.query("docs").collect()).length; return [n, A.size(), a.one ? A.first() : B.first()]; } });\n` });
    expect(manualOf(r).filter((m) => m.startsWith("module-state")).map((m) => m.split(": one ")[0])).toEqual(["module-state: `measured` outlives a call"]);
    expect(manualOf(r).join("\n")).toMatch(/query see stays async because it uses `measured`/);
  });
});

const PRE = 'import { query, type QueryCtx } from "./_generated/server";\nconst far = async (_: { body: string }) => (await fetch("https://books.example")).ok;\n';
const OTHER = "{ sees: far, opens: far }";
const OTHERS: Record<string, string> = {
  "another return gives another": `${ready(`if (!lamp) return { ...pair, more: { desk: ${OTHER} } as More }; return ${SHAPE};`)} ${OUT}`,
  "a function of it is written by its first name": `${ready(SHAPE)} desk.sees = far; ${OUT}`,
  "it is replaced by a map, that is given the list": `${ready("{ ...pair, more: { desk } as More }")} ready.map((one, _i, all) => { all[0]!.more = { desk: ${OTHER} }; return one; }); ${OUT}`,
  "another is merged into one of the list": `${ready("{ ...pair, more: { desk } as More }")} Object.assign(ready[0]!, { more: { desk: ${OTHER} } }); ${OUT}`,
  "one is added to the Promises": `const jobs = found.map(async (pair) => ({ ...pair, more: { desk } as More })); jobs.push(Promise.resolve({ ...found[0]!, more: { desk: ${OTHER} } })); const ready = await Promise.all(jobs); ${OUT}`,
  "the callback goes to another list too, which has another": `const one = async (pair: { rows: Row[]; more: More }) => await toRows(ctx, pair.rows, pair.more); ${ready(SHAPE)} const second = found.map((pair) => ({ rows: pair.rows, more: { desk: ${OTHER} } })); return [await Promise.all(ready.map(one)), await Promise.all(second.map(one))];`,
  "the `map` is not the array's": `const ready = { map: async (f: (pair: { rows: Row[]; more: More }, i: number) => Promise<unknown>) => await f({ rows: found[0]!.rows, more: { desk: ${OTHER} } }, 0) }; await toRows(ctx, found[0]!.rows, { desk }); return await ready.map(async (pair, i) => [i, await toRows(ctx, pair.rows, pair.more)]);`,
};
describe("stays async, with an item: an object in each of a list, where", () => {
  it.each(Object.entries(OTHERS))("%s", (_name, use) => {
    const r = migrateFiles({ "b.ts": `${PRE}${DESKS}\nexport const see = query({ args: {}, handler: async (ctx: QueryCtx, { ids }: { ids: string[] }) => { ${FOUND} ${use} } });\n` });
    expect(manualOf(r).join("\n")).toMatch(/see stays async/);
    expect(r.outputs["b.ts"] ?? "").not.toMatch(/export const see = query\(\{ args: \{\}, handler: \(/);
  });
});
