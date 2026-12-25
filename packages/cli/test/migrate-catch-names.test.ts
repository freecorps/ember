// `ember migrate convex` (#238): what comes after a `catch`, where a load past the failure may still run in Convex. What that load
// reads may be changed there by another name: in two functions that call each other, one object goes by a parameter of each
// (`Database.meet` in touches.ts). And `load.then(f)` changes nothing of the load, nor of the cache that keeps it, but by what `f`
// does with the row. The second arm of a crane is slower than the failure of the first, and reads the tone at its end.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { migrateConvex, type MigrateResult } from "../src/migrate/index.ts";
import { load, type Rows, runConvex, runEmber } from "./convex-sim.ts";
import { TMP } from "./helpers.ts";

const ROWS: Rows = { cranes: ["a", "b"].map((name, i) => ({ _id: `cranes:${name}`, _creationTime: i, name, turns: i })), hooks: [{ _id: "hooks:a", _creationTime: 0, turns: 0 }] };
let seq = 0;
function migrate(source: string) {
  const dir = join(TMP, `migrate-catch-names-${process.pid}-${seq++}`, "convex");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "a.ts"), source);
  let r: MigrateResult;
  try {
    r = migrateConvex({ src: dir, dryRun: true });
  } finally {
    rmSync(join(dir, ".."), { recursive: true, force: true });
  }
  return { out: r.outputs["a.ts"] ?? source, said: r.findings.filter((x) => x.severity === "manual").map((x) => x.message) };
}
/** Each converts, and answers as it did: a run that fails says nothing of what was read. */
async function same(source: string, out: string) {
  for (const id of ["cranes:a", "cranes:b"]) {
    const was = await runConvex(load(source, "f"), { id }, ROWS);
    expect(was).toHaveProperty("value");
    expect(runEmber(load(out, "f"), { id }, ROWS)).toEqual(was);
  }
}
const change = (source: string, by: ReadonlyArray<readonly [string, string]>): string =>
  by.reduce((s, [from, to]) => {
    if (!s.includes(from)) throw new Error(`no ${from}`);
    return s.replaceAll(from, to);
  }, source);

const APP = (after: string, more = "") => `import { query, type QueryCtx } from "./_generated/server";
type CraneId = string & { __tableName: "cranes" };
type Crane = { _id: CraneId; _creationTime: number; name: string; turns: number };
type Tone = { end: number; seen: Set<string> };
type Kit = { cranes: Map<CraneId, Promise<Crane | null>>; arms: Map<string, Promise<string>> };
const toneOf = (): Tone => ({ end: 1, seen: new Set<string>() });
function craneOf(ctx: QueryCtx, id: CraneId, kit: Kit): Promise<Crane | null> {
  const hit = kit.cranes.get(id);
  if (hit) return hit;
  const made = (async () => (await ctx.db.get(id)) as Crane | null)();
  kit.cranes.set(id, made);
  return made;
}
async function measure(ctx: QueryCtx, id: CraneId, arm: string, tone: Tone): Promise<string> {
  if (!(await ctx.db.get(id)) || arm === "left") throw new Error("no " + arm);
  for (let i = 0; i < 12; i++) await ctx.db.get(id);
  return arm + tone.end + tone.seen.has(id);
}
function armOf(ctx: QueryCtx, id: CraneId, arm: string, kit: Kit, tone: Tone): Promise<string> {
  const key = id + ":" + arm;
  const hit = kit.arms.get(key);
  if (hit) return hit;
  const made = measure(ctx, id, arm, tone);
  kit.arms.set(key, made);
  return made;
}
${more}
async function both(ctx: QueryCtx, id: CraneId, kit: Kit, tone: Tone): Promise<unknown> {
  let all: string[] | null = null;
  try {
    all = await Promise.all(["left", "right"].map((arm) => armOf(ctx, id, arm, kit, tone)));
  } catch {
    all = null;
  }
  ${after}
  return [all, await armOf(ctx, id, "right", kit, tone), (await craneOf(ctx, id, kit))?.name];
}
export const f = query({
  handler: async (ctx: QueryCtx, { id }: { id: CraneId }) => {
    const kit: Kit = { cranes: new Map(), arms: new Map() };
    const tone: Tone = toneOf();
    return [await both(ctx, id, kit, tone), tone.end];
  },
});
`;
/** The load runs a helper that keeps its place in a `let` of its own, which a function in it sets. */
const PLACED = (source: string) =>
  change(source, [
    ["async function measure(", `async function placeOf(ctx: QueryCtx, id: CraneId, tone: Tone): Promise<string> {
  let cut = false;
  const step = async (n: number) => { if (n > 1) cut = true; await ctx.db.get(id); };
  await step(1);
  await step(2);
  return String(cut) + tone.end;
}
async function measure(`],
    ["return arm + tone.end", `return arm + (await placeOf(ctx, id, tone)) + tone.end`],
  ]);
/** The loads are kept beside a `let` that they read, by a function of the same one. */
const LAST = (after: string) => `${APP("").slice(0, APP("").indexOf("export const f"))}export const f = query({
  handler: async (ctx: QueryCtx, { id }: { id: CraneId }) => {
    let last = "a";
    const arms = new Map<string, Promise<string>>();
    const load = async (arm: string): Promise<string> => {
      if (!(await ctx.db.get(id)) || arm === "left") throw new Error("no " + arm);
      for (let i = 0; i < 12; i++) await ctx.db.get(id);
      return arm + last;
    };
    const at = (arm: string): Promise<string> => {
      const hit = arms.get(arm);
      if (hit) return hit;
      const made = load(arm);
      arms.set(arm, made);
      return made;
    };
    let all: string[] | null = null;
    try {
      all = await Promise.all(["left", "right"].map((arm) => at(arm)));
    } catch {
      all = null;
    }
    ${after}
    return [all, await at("right")];
  },
});
`;
const OUT = "const out: number[] = []; for (const n of [1, 2]) out.push(n);";
const GOES_BY = /`runAll` cannot load them, for what is loaded goes by something that is changed after the `catch`/;

describe("what a load reads, and what is changed after the `catch`", () => {
  it.each([
    ["nothing is", APP("")],
    ["a list of its own is", APP(OUT)],
    ["a `let` is, of a function that runs again there", PLACED(APP('await armOf(ctx, id, "aft", kit, tone);'))],
    ["a `let` is, that counts, of a function that only runs there", APP("await countOf(ctx, id);", "async function countOf(ctx: QueryCtx, id: CraneId): Promise<number> { let n = 0; const step = async () => { n += 1; await ctx.db.get(id); }; await step(); await step(); return n; }")],
    ["it is only asked what every object has", APP('if (!tone.hasOwnProperty("end") || tone.valueOf() !== tone) return null;')],
    ["an object of its own is, by a helper", APP("const count = { n: 0 }; bump(count);", "function bump(of: { n: number }) { of.n += 1; }")],
  ])("converts where %s", async (_, source) => {
    const { out, said } = migrate(source);
    expect(said).toEqual([]);
    expect(out).toContain("runAll(");
    await same(source, out);
  });
  it.each([
    ["by the name that the caller has for it", APP("tone.end += 1;")],
    ["by a helper", APP("turn(tone);", "function turn(of: Tone) { of.end += 1; }")],
    ["by another name in the same function", APP("const by = tone; by.end += 1;")],
    ["in an object that it is put in", APP("const box = { tone }; box.tone.end += 1;")],
    ["by `Object.assign`", APP("Object.assign(tone, { end: 5 });")],
    ["by a name that is worked out", APP('const k = ["end"][0]!; (tone as unknown as Record<string, number>)[k] = 7;')],
    ["in a `Set` that is in it", APP("tone.seen.add(id);")],
    ["in a `Set` that is taken out of it", APP("const { seen } = tone; seen.add(id);")],
    ["in a `Set` that a helper is given", APP("note(tone.seen, id);", "function note(to: Set<string>, id: string) { to.add(id); }")],
    ["by a second parameter that has it", change(APP("other.end += 1;"), [["kit: Kit, tone: Tone): Promise<unknown>", "kit: Kit, tone: Tone, other: Tone): Promise<unknown>"], ["both(ctx, id, kit, tone)", "both(ctx, id, kit, tone, tone)"]])],
    ["by a `let` that has it", APP("let row = tone; if (id) row.end = 9; row = toneOf();")],
    ["by a `let` that the load reads itself", LAST('last = "x";')],
    ["by who calls the function with the `catch`", change(APP(""), [["return [await both(ctx, id, kit, tone), tone.end];", "const got = await both(ctx, id, kit, tone);\n    tone.end += 5;\n    return [got, await armOf(ctx, id, \"right\", kit, tone)];"]])],
  ])("stays async where it is changed %s", (_, source) => {
    const { out, said } = migrate(source);
    expect(out, said.join("\n")).toMatch(/handler: async \(ctx/);
    expect(said.join("\n")).toMatch(GOES_BY);
  });
});

// The object is made by the `input` of a builder, and is on the ctx: what may be it is told by what each may hold. What a hook changes
// counts where the cache is not gone when the handler is done: the `input` makes that too.
const BUILT = (after: string, more = "", hook = "") =>
  change(APP(after, more), [
    ['import { query, type QueryCtx } from "./_generated/server";', `import { mutation, type QueryCtx } from "./_generated/server";\nimport { customMutation } from "convex-helpers/server/customFunctions";\ntype Own = QueryCtx & { tone: Tone; turn: () => void${hook && "; kit: Kit"} };`],
    ["export const f = query(", `const known = customMutation(mutation, {
  args: {},
  input: async (ctx: QueryCtx) => {
    const tone = toneOf();
    ${hook && "const kit: Kit = { cranes: new Map(), arms: new Map() };\n    "}return { ctx: { tone, turn: () => { tone.end += 1; }${hook && ", kit"} }, args: {}${hook ? `, onSuccess: async () => { ${hook} }` : ""} };
  },
});
export const f = known(`],
    ["handler: async (ctx: QueryCtx,", "handler: async (ctx: Own,"],
    ["const tone: Tone = toneOf();\n    return", "const tone = ctx.tone;\n    return"],
    ...(hook ? [["    const kit: Kit = { cranes: new Map(), arms: new Map() };\n    const tone = ctx.tone;", "    const { kit, tone } = ctx;"] as const] : []),
  ]);
const PLAIN = (source: string) => change(source, [["seen: Set<string> };", "seen: string };"], ["seen: new Set<string>()", 'seen: "no"'], ["tone.seen.has(id)", "tone.seen"]]);
describe("the same, of an object that a builder has put on the ctx", () => {
  it.each([
    ["nothing is changed but what cannot be it", BUILT(OUT)],
    ["a `let` is, of a function that runs again there", PLACED(BUILT('await armOf(ctx, id, "aft", kit, tone);'))],
    ["a list of its own is sorted, which goes by what it is given", change(BUILT("if ((pick ? up.filter((_, i) => i > 0) : up).sort((a, b) => a.turns - b.turns)[0]?.turns === 99) return null;"), [["type Kit = {", "type Kit = { pick?: (crane: Crane) => boolean;"], ["kit: Kit, tone: Tone): Promise<unknown> {", 'kit: Kit, tone: Tone, pick?: Kit["pick"]): Promise<unknown> {\n  const rows = await Promise.all([id].map(async (one) => (await ctx.db.get(one)) as Crane | null));\n  const up = rows.filter((x): x is Crane => !!x);']])],
    ["a `Set` of that function alone is", BUILT("const ids = new Set<string>(); ids.add(id);")],
    ["a `let` is, that counts, of a function that only runs there", BUILT("await countOf(ctx, id);", "async function countOf(ctx: QueryCtx, id: CraneId): Promise<number> { let n = 0; const step = async () => { n += 1; await ctx.db.get(id); }; await step(); await step(); return n; }")],
    ["a `let` is, and the load reads it on the ctx", change(BUILT("let n = 0; const step = async () => { n += 1; await ctx.db.get(id); }; await step(); if (n > 5) return null;"), [["return arm + tone.end", "return arm + (ctx as Own).tone.end"]])],
    ["an object with no member of its type is, by a helper", BUILT("const count = { n: 0 }; bump(count);", "function bump(of: { n: number }) { of.n += 1; }")],
  ])("converts where %s", (_, source) => {
    const { out, said } = migrate(source);
    expect(said).toEqual([]);
    expect(out).toContain("runAll(");
  });
  it.each<[what: string, source: string, says?: RegExp]>([
    ["it is changed on the ctx", BUILT("(ctx as Own).tone.end += 1;")],
    ["it is changed by its parameter", BUILT("tone.end += 1;")],
    ["it is changed by a function that is beside it on the ctx", BUILT("(ctx as Own).turn();"), /may read `cranes`, which is written after that/], // (it is not seen, and may write in a mutation)
    ["it is changed when the handler is done", BUILT("", "", "tone.end += 1;")],
    ["it is changed when the handler is done, by a name that says more of it", change(BUILT("", "", "tone.end += 1;"), [["const tone = toneOf();", "const tone = { ...toneOf(), last: 0 };"]])],
    ["it is changed by a name that says less of it", change(BUILT("", "", "tone.end += 1;"), [["const tone = toneOf();", "const tone: { end: number } = toneOf();"], ["{ ctx: { tone, turn", "{ ctx: { tone: tone as Tone, turn"]])],
    ["it is changed by a name that says more of it, and nothing in it is an object", PLAIN(change(BUILT("", "", "tone.end += 1;"), [["const tone = toneOf();", "const tone = { ...toneOf(), last: 0 };"]]))],
    ["a function that is in it is changed", change(BUILT("", "", "ask.done = true;"), [["seen: Set<string> };", "seen: Set<string>; ask: (() => string) & { done?: boolean } };"], ["seen: new Set<string>() });", 'seen: new Set<string>(), ask: () => "" });'], ["const tone = toneOf();", 'const ask: (() => string) & { done?: boolean } = () => "a"; const tone = { ...toneOf(), ask };'], ["return arm + tone.end", "return arm + tone.ask.done + tone.end"]])],
    ["a `Set` that may be the one in it is, by a helper", BUILT("const ids = new Set<string>(); keep(ids);", 'function keep(of: Set<string>) { of.add("x"); }')],
    ["it is given to one that takes anything", BUILT("bump(ctx);", "function bump(of: any) { of.tone.end += 1; }")],
    ["it is changed by a name that is worked out, in another function", BUILT('put(tone as any, "end");', "function put(of: Record<string, unknown>, k: string) { of[k] = 9; }")],
    ["the load reads it on the ctx, and a function beside it changes it", change(BUILT("(ctx as Own).turn();"), [["return arm + tone.end", "return arm + (ctx as Own).tone.end"]]), /may read `cranes`, which is written after that/],
  ])("stays async where %s", (_, source, says = GOES_BY) => {
    const { out, said } = migrate(source);
    expect(out, said.join("\n")).toMatch(/handler: async \(ctx/);
    expect(said.join("\n")).toMatch(says);
  });
});

// Which one sets it last goes by how long each waits.
const TWICE = (all: string) => `import { query, type QueryCtx } from "./_generated/server";
export const f = query({
  handler: async (ctx: QueryCtx, { id }: { id: string }) => {
    let last = "";
    const set = async (arm: string, turns: number) => {
      last = arm;
      for (let i = 0; i < turns; i++) await ctx.db.get(id as never);
      last = arm + "!";
    };
    const other = async () => {
      last = "b";
      await ctx.db.get(id as never);
      last = "c";
    };
    ${all}
    return last;
  },
});
`;
describe("a `let` that two of them set, each in two ways", () => {
  it.each([
    ["of two functions", TWICE('await Promise.all([set("a", 5), other()]);')],
    ["of the items of a list", TWICE('await Promise.all([5, 1].map((n) => set("a" + n, n)));')],
  ])("stays async: %s", async (_, source) => {
    const was = await runConvex(load(source, "f"), { id: "cranes:a" }, ROWS);
    expect(was).toHaveProperty("value", expect.stringMatching(/^a5?!$/)); // (the one that waits longest, which is the first)
    const { out, said } = migrate(source);
    expect(out, said.join("\n")).toMatch(/handler: async \(ctx/);
    expect(said).not.toEqual([]);
  });
});

// What a load reads of it, and what is changed when the handler is done: neither has a name that the other has.
const READS = (read: string, hook: string, more = "", tone = "") =>
  change(BUILT("", more, hook), [
    ["return arm + tone.end + tone.seen.has(id)", `return arm + ${read}`],
    ["type Tone = { end: number; seen: Set<string> };", "type Tone = { end: number; last: number; seen: Set<string>; ends: number[]; at?: { end: number } };"],
    ["({ end: 1, seen: new Set<string>() })", "({ end: 1, last: 2, seen: new Set<string>(), ends: [2, 1] })"],
    ...(tone ? [["arm: string, tone: Tone): Promise<string> {\n  if", `arm: string, tone: ${tone}): Promise<string> {\n  if`] as const, ["measure(ctx, id, arm, tone)", `measure(ctx, id, arm, tone as unknown as ${tone})`] as const] : []),
  ]);
/** The same, of a tone that has one more: `own`. */
const OWN = (type: string, made: string, read: string, hook: string, more = "") =>
  READS(read, hook, more).replace("ends: number[]; at?:", `ends: number[]; own: ${type}; at?:`).replace("ends: [2, 1] })", `ends: [2, 1], own: ${made} })`);
const SAID = "function said(of: string): string { return of + `.`; }";
/** What is changed is another one, which a function gives. */
const MADE = (type: string, hook: string) =>
  READS("tone.seen.has(id)", hook, `const madeOf = (): { of: ${type} } => ({ of: ${type.startsWith("Set") ? "new Set()" : "[]"} });`).replace("const tone = toneOf();", "const { of } = madeOf(); const tone = toneOf();");
/** Goes by the table that its id is of. */
const MARK = "type Mark<T extends string> = { of: string & { __tableName: T }; end: number };\n";
describe("the member that is read, and the one that is changed", () => {
  it.each([
    ["another one is changed", READS("tone.end", "tone.last = 1;")],
    ["another one is changed, of a name that says less", READS("tone.end", "(tone as { last: number }).last = 1;")],
    ["a list in it is sorted, and only a number is read", READS("tone.end", "tone.ends.sort();")],
    ["a list is sorted, and a `Set` is read", READS("tone.seen.has(id)", "tone.ends.sort();")],
    ["a `Set` of numbers is changed, and one of texts is read", MADE("Set<number>", "of.add(1);")],
    ["a list of texts is sorted, and a `Set` of texts is read", MADE("string[]", "of.sort();")],
    ["a list in it is longer, and it is only asked which one it is", READS("(tone.ends === toneOf().ends)", "tone.ends.push(3);")],
    ["a list in it is longer, and it is only asked whether it is there", READS("(!tone.ends)", "tone.ends.push(3);")],
    ["a list in it is longer, and it is put in another, of which only the length is read", READS("[tone.ends].length", "tone.ends.push(3);")],
    ["a list in it is longer, and a number is said to be another type of number", READS("((tone.end as unknown as 1 | 2) + (id as string).length)", "tone.ends.push(3);")],
    ["a list in it is longer, and a number is made a text", READS("`${tone.end}` + [tone.end].join()", "tone.ends.push(3);")],
    ["a list in a list is longer, and it is only asked how many lists there are", OWN("number[][]", "[[1], [2]]", "tone.own.length", "tone.own[0]!.push(3);")],
    ["a list in a list is longer, and another list is made a text", OWN("number[][]", "[[1], [2]]", "(`${tone.seen.size}` + [tone.last])", "tone.own[0]!.push(3);")],
    ["a list in it is longer, and a number is given to another as if it were a text", READS("said(tone.end as any)", "tone.ends.push(3);", SAID)],
    ["a list in it is longer, and bytes are read", OWN("Uint8Array", "new Uint8Array(2)", "tone.own[0]", "tone.ends.push(3);")],
    ["a `Set` in it has one more, and an address is read", OWN("URL", 'new URL("https://dock.example/a")', "tone.own.href", 'tone.seen.add("b");')],
    ["one of another table is changed", READS("tone.end", "hook.end = 5;", MARK, 'Mark<"cranes">').replace("const tone = toneOf();", 'const tone = toneOf(); const hook: Mark<"hooks"> = { of: "hooks:a" as Mark<"hooks">["of"], end: 1 };')],
    ["one of another kind is changed", READS("tone.end", "jib.end = 5;", "", '{ end: number; kind: "boom" }').replace("const tone = toneOf();", 'const tone = toneOf(); const jib: { end: number; kind: "jib" } = { end: 1, kind: "jib" };')],
    ["the same one is changed, of what has another type for it", READS("tone.end", "row.end = id;", "", "").replace("const tone = toneOf();", 'const id = "a"; const row: { end: string } = { end: "" }; const tone = toneOf();')],
  ])("converts where %s", (_, source) => {
    const { out, said } = migrate(source);
    expect(said).toEqual([]);
    expect(out).toContain("runAll(");
  });
  it.each([
    ["the same one is changed", READS("tone.end", "tone.end = 1;")],
    ["the same one is changed, by a name that may have been given another", READS("tone.end", "if (!tone) tone = toneOf(); tone.end = 1;").replace("const tone = toneOf();", "let tone = toneOf();")],
    ["the same one is changed, by a name that is then given another", READS("tone.end", "tone.end = 1; tone = toneOf();").replace("const tone = toneOf();", "let tone = toneOf();")],
    ["neither type is all of the other", READS("tone.end", "(tone as { end: number; last: number }).end = 1;", "", "{ end: number; ends: number[] }")],
    ["the load says that it is another type", READS("(tone as unknown as Tone).end", "tone.end = 1;", "", "{ name: string }")],
    ["the load says that it is anything", READS("(tone as any).end", "tone.end = 1;", "", "{ name: string }")],
    ["the change says that it is another type", READS("tone.end", "(box as Tone).end = 1;").replace("const tone = toneOf();", "const tone = toneOf(); const box: unknown = tone;")],
    ["a function that takes any with it reads it", READS("endOf(tone)", "tone.end = 1;", "function endOf<T extends { end: number }>(of: T): number { return of.end; }")],
    ["it is taken out of it", READS("String(((of: Tone) => { const { end } = of; return end; })(tone))", "tone.end = 1;")],
    ["it is taken out of a parameter", READS("endOf(tone)", "tone.end = 1;", "function endOf({ end }: Tone): number { return end; }")],
    ["the name of what is read is worked out", READS('(tone as unknown as Record<string, number>)[["end"][0]!]', "tone.end = 1;")],
    ["the name of what is changed is worked out", READS("tone.end", '(tone as unknown as Record<string, number>)[["end"][0]!] = 1;')],
    ["all of it is copied", READS("Object.keys({ ...tone }).length", "tone.last = 1;")],
    ["all of it is gone over, by a name that does not say which", READS("allOf(tone)", "tone.end = 1;", 'function allOf(of: { name: string }): string { let all = ""; for (const k in of) all += of[k as "name"]; return all; }', "{ name: string }")],
    ["it is asked whether it has it", READS('String("at" in tone)', "tone.at = { end: 1 };")],
    ["all of it is written as a text", READS("JSON.stringify(tone)", "tone.end = 1;", "", "{ name: string }")],
    ["all of it is changed", READS("tone.end", "Object.assign(tone, { end: 5 });")],
    ["what is in it is changed", READS("tone.at!.end", "at.end = 1;").replace("const tone = toneOf();", "const at = { end: 5 }; const tone = { ...toneOf(), at };")],
    ["a list in it is sorted, and gone over", READS("[...tone.ends].join()", "tone.ends.sort();")],
    ["a list in it is sorted, and one of it is read", READS("tone.ends[0]", "tone.ends.sort();")],
    ["a list in it is sorted, and given to another", READS("new Set(tone.ends).size", "tone.ends.push(3);")],
    ["a list in it is sorted, and gone over as if it were of another type", READS("joined(tone.ends as unknown as Iterable<string>)", "tone.ends.sort();", 'function joined(of: Iterable<string>): string { let all = ""; for (const x of of) all += x; return all; }')],
    ["a list in it is longer, and only how long it is is read", READS("sizeOf(tone.ends)", "tone.ends.push(3);", "function sizeOf(of: { length: number }): number { return of.length; }")],
    ["a list in it is another", READS("tone.ends.length", "tone.ends = [];")],
    // (What has no member written after it reads one all the same, where a text or a number is made of it.)
    ["a list in it is longer, and it is put in a text", READS("`${tone.ends}`", "tone.ends.push(3);")],
    ["a list in it is longer, and it is added to a text", READS("tone.ends", "tone.ends.push(3);")],
    ["a list in it is longer, and it is compared with a text", READS('((tone.ends as unknown) == "2,1")', "tone.ends.push(3);")],
    ["a list in it is longer, and it is compared with a number", READS("((tone.ends as unknown as number) > 2)", "tone.ends.push(3);")],
    ["a list in it is longer, and it is made a number", READS("+(tone.ends as unknown as string)", "tone.ends.push(3);")],
    ["a list in it is longer, and it is the name of a member", READS("Object.keys({ [tone.ends as unknown as string]: 1 })[0]", "tone.ends.push(3);")],
    ["a list in it is longer, and it is the name of what is read", READS('({ "2,1": "two" } as Record<string, string>)[tone.ends as unknown as string]', "tone.ends.push(3);")],
    ["a list in it is longer, and it is asked how long it is as if it were a text", READS("(tone.ends as unknown as string).length", "tone.ends.push(3);")],
    ["a list in it is longer, and it is given to another as if it were a text", READS("said(tone.ends as unknown as string)", "tone.ends.push(3);", "function said(of: string): string { return of + `.`; }")],
    ["a list in it is longer, and one that has it is made a text", READS("[tone.ends].join()", "tone.ends.push(3);")],
    ["a list in it is longer, and one that has it is made flat", READS("[tone.ends].flat().length", "tone.ends.push(3);")],
    ["a list in it is longer, and one that has it is made texts", READS("[tone.ends].map(String)[0]", "tone.ends.push(3);")],
    // (A list has each of its own made a text too, however deep.)
    ["a list in a list is longer, and all is put in a text", OWN("number[][]", "[[1], [2]]", "`${tone.own}`", "tone.own[0]!.push(3);")],
    ["a list in a list is longer, and all is added to a text", OWN("number[][]", "[[1], [2]]", "tone.own", "tone.own[0]!.push(3);")],
    ["a list in a list is longer, and all is compared with a text", OWN("number[][]", "[[1], [2]]", '((tone.own as unknown) == "1,2")', "tone.own[0]!.push(3);")],
    ["a list in a list is longer, and a new list with it is put in a text", OWN("number[][]", "[[1], [2]]", "`${[...tone.own]}`", "tone.own[0]!.push(3);")],
    ["a day of a list is another, and the list is put in a text", OWN("Date[]", "[new Date(0)]", "`${tone.own}`", "tone.own[0]!.setTime(1e12);")],
    ["a day of a list is another, and the list is a name of a member", OWN("Date[]", "[new Date(0)]", "Object.keys({ [tone.own as any]: 1 })[0]", "tone.own[0]!.setTime(1e12);")],
    ["a list in it is longer, and it is given to another as if it were anything, which asks for a text", READS("said(tone.ends as any)", "tone.ends.push(3);", SAID)],
    ["a list in it is longer, and it is read as if it were anything", READS("(tone.ends as any).length", "tone.ends.push(3);")],
    ["a list in it is longer, and the language reads it as if it were anything", READS("Number.parseInt(tone.ends as any)", "tone.ends.unshift(3);")],
    // (Two objects of the language may be one thing.)
    ["bytes are changed by another view of them", OWN("Uint8Array", "new Uint8Array(2)", "tone.own[0]", "new DataView(tone.own.buffer).setUint8(0, 9);")],
    ["bytes are changed by a list of wider numbers", OWN("Uint8Array", "new Uint8Array(2)", "tone.own.join()", "new Uint16Array(tone.own.buffer)[0] = 9;")],
    ["what is asked of an address is changed, and the address is read", OWN("URL", 'new URL("https://dock.example/a")', "tone.own.href", 'tone.own.searchParams.set("arm", "b");')],
    ["the change is of a type that may be of any table", READS("tone.end", 'turnOf(tone as unknown as Mark<"cranes">);', `${MARK}function turnOf<T extends string>(of: Mark<T>) { of.end = 5; }`, 'Mark<"cranes">')],
    ["the change is of a type whose text may be the same one", READS("tone.end", "(tone as unknown as { end: number; kind: `${string}m` }).end = 5;", "", "{ end: number; kind: `b${string}` }")],
  ])("stays async where %s", (_, source) => {
    const { out, said } = migrate(source);
    expect(out, said.join("\n")).toMatch(/handler: async \(ctx/);
    expect(said.join("\n")).toMatch(GOES_BY);
  });
});

const NEAR = (then: string, more = "") => APP("if (await isNear(ctx, id, kit)) return null;", `${more}function isNear(ctx: QueryCtx, id: CraneId, kit: Kit): Promise<unknown> { return craneOf(ctx, id, kit)${then}; }`);
// (The name of a crane that is changed is seen by who asks the cache next.)
const NAMED = '.then((crane) => { if (crane) crane.name = "x"; return false; })';
describe("a `.then` on what a cache keeps, after the `catch`", () => {
  it.each([
    ["with a function that is written there", NEAR('.then((crane) => crane?.name === "b")')],
    ["with a function by its name", NEAR(".then(isB)", 'const isB = (crane: Crane | null): boolean => crane?.name === "b";\n')],
    ["that is a `.catch`", NEAR(".catch(() => null).then((crane) => !crane)")],
    ["that is a `.finally`", NEAR(".finally(() => {}).then((crane) => !crane)")],
  ])("converts: %s", async (_, source) => {
    const { out, said } = migrate(source);
    expect(said).toEqual([]);
    expect(out).toContain("runAll(");
    await same(source, out);
  });
  // (`tone` is what the loads go by, and the row is not: what counts is that the `.then` is no longer "nothing".)
  const KEPT = (source: string) => change(source, [["return arm + tone.end", "return arm + (await craneOf(ctx, id, kit))?.name + tone.end"], ["async function measure(ctx: QueryCtx, id: CraneId, arm: string, tone: Tone)", "async function measure(ctx: QueryCtx, id: CraneId, arm: string, tone: Tone, kit: Kit)"], ["measure(ctx, id, arm, tone)", "measure(ctx, id, arm, tone, kit)"]]);
  it.each([
    ["its function changes the row", KEPT(NEAR(NAMED))],
    ["a function by its name changes the row", KEPT(NEAR(".then(mark)", 'const mark = (crane: Crane | null): boolean => { if (crane) crane.name = "x"; return false; };\n'))],
    ["its function gives the row to one that changes it", KEPT(NEAR(".then((crane) => { if (crane) mark(crane); return false; })", 'function mark(crane: Crane) { crane.name = "x"; }\n'))],
    ["the app has a `then` of its own", KEPT(NEAR(".then((crane) => !crane)", "export const odd = { then(done: (n: number) => void) { done(1); } };\n"))],
    ["the app changes the `then` of every Promise", KEPT(NEAR(".then((crane) => !crane)", "const was = Promise.prototype.then;\nPromise.prototype.then = function (this: any, ...all: any[]) { return (was as any).apply(this, all); } as any;\n"))],
  ])("stays async where %s", (_, source) => {
    const { out, said } = migrate(source);
    expect(out, said.join("\n")).toMatch(/handler: async \(ctx/);
  });
  it("keeps the item of one that nobody waits for", () => {
    const source = change(APP(""), [["return [await both(ctx, id, kit, tone), tone.end];", "await craneOf(ctx, id, kit);\n    kit.cranes.get(id)?.then((crane) => crane?.name);\n    return tone.end;"]]);
    const { out, said } = migrate(source);
    expect(out).toMatch(/handler: async \(ctx/);
    expect(said.join("\n")).toMatch(/without waiting for it, on what a cache keeps: that is a value once synchronous, and has no `\.then`/);
  });
});

// The arm asks for one more row, by an id that may be of either table.
const MARKED = (of: string, after = "") =>
  change(APP(after), [
    ["type Kit = {", `type HookId = string & { __tableName: "hooks" };\ntype Mark = { type: "crane"; id: CraneId } | { type: "hook"; id: HookId } | { type: "none"; id: string };\nconst marks: Array<${of}> = [{ type: "crane", id: "cranes:b" as CraneId }, { type: "hook", id: "hooks:a" as HookId }];\ntype Kit = {`],
    ["return arm + tone.end", 'const mark = marks[arm === "right" ? 1 : 0]!;\n  const marked = (await ctx.db.get(mark.id)) as { _id: string } | null;\n  return arm + marked?._id + tone.end'],
  ]);
describe("a read by an id that may be of one of several tables", () => {
  const EITHER = 'Extract<Mark, { type: "crane" | "hook" }>';
  it("is a read of each of them", async () => {
    const source = MARKED(EITHER);
    const { out, said } = migrate(source);
    expect(said).toEqual([]);
    expect(out).toContain("runAll(");
    await same(source, out);
  });
  it("is not known where it may be any text", () => {
    const { said } = migrate(MARKED("Mark"));
    expect(said.join("\n")).toMatch(/`runAll` cannot load them, for what an element does is not known, by `ctx\.db\.get\(/);
  });
  it("counts for each table that is written after the `catch`", () => {
    const write = MARKED(EITHER, 'const hook = String(id).replace(/.*/, "hooks:a") as HookId; await ctx.db.patch(hook, { turns: 1 } as never);').replaceAll("type QueryCtx }", "type MutationCtx }").replaceAll("query, ", "mutation, ").replaceAll("= query(", "= mutation(").replaceAll("QueryCtx", "MutationCtx");
    const { said } = migrate(write);
    expect(said.join("\n")).toMatch(/may read `hooks`, which is written after that/);
  });
});
