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
const OUT = "const out: number[] = []; for (const n of [1, 2]) out.push(n);";
const GOES_BY = /`runAll` cannot load them, for what is loaded goes by something that is changed after the `catch`/;

describe("what a load reads, and what is changed after the `catch`", () => {
  it.each([
    ["nothing is", APP("")],
    ["a list of its own is", APP(OUT)],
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
    ["by who calls the function with the `catch`", change(APP(""), [["return [await both(ctx, id, kit, tone), tone.end];", "const got = await both(ctx, id, kit, tone);\n    tone.end += 5;\n    return [got, await armOf(ctx, id, \"right\", kit, tone)];"]])],
  ])("stays async where it is changed %s", (_, source) => {
    const { out, said } = migrate(source);
    expect(out, said.join("\n")).toMatch(/handler: async \(ctx/);
    expect(said.join("\n")).toMatch(GOES_BY);
  });
});

// The object is made by the `input` of a builder, and is on the ctx: what may be it is told by what each may hold.
const BUILT = (after: string, more = "", hook = "") =>
  change(APP(after, more), [
    ['import { query, type QueryCtx } from "./_generated/server";', `import { mutation, type QueryCtx } from "./_generated/server";\nimport { customMutation } from "convex-helpers/server/customFunctions";\ntype Own = QueryCtx & { tone: Tone; turn: () => void };`],
    ["export const f = query(", `const known = customMutation(mutation, {
  args: {},
  input: async (ctx: QueryCtx) => {
    const tone = toneOf();
    return { ctx: { tone, turn: () => { tone.end += 1; } }, args: {}${hook ? `, onSuccess: async () => { ${hook} }` : ""} };
  },
});
export const f = known(`],
    ["handler: async (ctx: QueryCtx,", "handler: async (ctx: Own,"],
    ["const tone: Tone = toneOf();\n    return", "const tone = ctx.tone;\n    return"],
  ]);
describe("the same, of an object that a builder has put on the ctx", () => {
  it.each([
    ["nothing is changed but what cannot be it", BUILT(OUT)],
    ["a `Set` of that function alone is", BUILT("const ids = new Set<string>(); ids.add(id);")],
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
    ["a `Set` that may be the one in it is, by a helper", BUILT("const ids = new Set<string>(); keep(ids);", 'function keep(of: Set<string>) { of.add("x"); }')],
    ["it is given to one that takes anything", BUILT("bump(ctx);", "function bump(of: any) { of.tone.end += 1; }")],
    ["it is changed by a name that is worked out, in another function", BUILT('put(tone as any, "end");', "function put(of: Record<string, unknown>, k: string) { of[k] = 9; }")],
    ["the load reads it on the ctx, and a function beside it changes it", change(BUILT("(ctx as Own).turn();"), [["return arm + tone.end", "return arm + (ctx as Own).tone.end"]])],
  ])("stays async where %s", (_, source, says = GOES_BY) => {
    const { out, said } = migrate(source);
    expect(out, said.join("\n")).toMatch(/handler: async \(ctx/);
    expect(said.join("\n")).toMatch(says);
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
