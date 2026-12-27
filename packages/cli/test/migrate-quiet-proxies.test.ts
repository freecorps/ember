// A `Proxy` whose handler does no more than answer a read (#238): one that asks a list for the names of which it gives a function of
// its own, and one that makes another `Proxy` of one member, and keeps it. Whatever may be anything may be one of these, so by them it
// is told what a read of a row does, a pattern, and a text of all of it. Under real convex and convex-helpers, and converted.
import { describe, expect, it } from "vitest";
import { holes } from "./migrate-app.ts";
import { all, BUILDER, FACTORY, HEAD, run } from "./owner-gone-app.ts";

const GAUGES = `import type { MutationCtx } from "./_generated/server";
type Fn = (...of: unknown[]) => unknown;
/** Says whether one of the names was called. */
const marking = <T extends object>(on: T, names: readonly string[], seen: { isWet: boolean }) =>
  new Proxy(on, {
    get(from, name, self) {
      const has: unknown = Reflect.get(from, name, self);
      if (typeof has !== "function") return has;
      const call = has as Fn;
      if (typeof name === "string" && names.includes(name)) return (...of: unknown[]) => { seen.isWet = true; return call.apply(from, of); };
      return call.bind(from);
    },
  });
/** The ctx, with how much was asked of its database, and whether it was written to. */
export function gauged(ctx: MutationCtx) {
  const seen = { isWet: false };
  let asked = 0;
  let below: object | undefined;
  const counting = <R extends object>(reader: R): R =>
    new Proxy(reader, {
      get(from, name) {
        const has = Reflect.get(from, name, from) as unknown;
        if (name === "get" || name === "query") return (...of: unknown[]) => { asked += 1; return (has as Fn).apply(from, of); };
        if (name === "system" && typeof has === "object" && has !== null) {
          below ??= counting(has);
          return below;
        }
        return typeof has === "function" ? has.bind(from) : has;
      },
    });
  const db = marking(counting(ctx.db), ["insert", "patch"], seen);
  return { ctx: { ...ctx, db, scheduler: marking(ctx.scheduler, ["runAfter"], seen) }, says: () => [seen.isWet, asked, db.system === db.system] };
}
`;
/** What a load does with a row that goes by no type. */
const READS: Record<string, string> = {
  "a member": "return row.depth === undefined ? 1 : 0;",
  "a pattern": "const { depth, next: after = null } = row; return depth === undefined || after === null ? 1 : 0;",
  "a text of all of it": 'return JSON.stringify(row).includes("depth") ? 0 : 1;',
  "a text of what it is in": "return JSON.stringify({ all: [row] }).length > 2 ? 0 : 1;",
  "whether it is a list": "return Array.isArray(row) ? 1 : 0;",
  "whether it has a name": 'return "depth" in row ? 0 : 1;',
  "a line of the log with it, or with what was thrown": 'try { if (row.depth === undefined) throw new Error("dry"); } catch (error) { console.warn("no depth", error); return 1; } console.warn("deep", row); return 0;',
  "a member of what was thrown": 'try { if (row.depth === undefined) throw new Error("dry"); } catch (error) { const { data } = error as { data?: { code?: string } }; return data && "code" in data ? 2 : 1; } return 0;',
  "what class it is of, or what was thrown": 'if (row instanceof Map) return 2; try { if (row.depth === undefined) throw new Error("dry"); } catch (error) { return error instanceof Error ? 1 : 2; } return 0;',
  "its entries": "return Object.entries(row).length > 2 ? 0 : 1;",
};
const app = (reads: string, more = "") => `${HEAD}import { gauged } from "./gauges";
${BUILDER}${FACTORY.replace("cellar.min + HOUSE.least", "cellar.min + leastOf(copyOf(barrel))")}${more}
/** (Nothing says of it that it is a row.) */
const copyOf = (row: object): any => JSON.parse(JSON.stringify(row));
function leastOf(row: any): number { ${reads} }
export const f = noting({ args: { id: v.id("docs") }, ${all("await labelOf(ctx, { min: 1 }, id)")} });
export const g = mutation({ args: { id: v.id("docs") }, handler: async (ctx, { id }) => { const at = gauged(ctx); const was = at.says(); await at.ctx.db.get(id); await at.ctx.db.patch(id, { depth: 4 }); return [was, at.says()]; } });
`;
const CALLS = [{ fn: "f", kind: "mutation" }, { fn: "g", kind: "mutation" }] as const;

const MORE = `const MORE: string[] = [];
const told = <T>(x: T): T => { MORE.push(String(x)); return x; };
const keep = (x: readonly string[]) => (MORE.push(...x), true);
`;
const MEMBER = READS["a member"]!;
const TEXT = READS["a text of all of it"]!;
/** `[what a read may do then, what is there in `gauges.ts`, what is there instead, what the load does with the row]` */
const HELD: Array<[what: string, was: string, is: string, reads?: string]> = [
  // The list. (Nobody calls `odd`.)
  ["a name that is read is in the list", '["insert", "patch"]', '["insert", "depth"]'],
  ["the list has a name that is worked out", '["insert", "patch"]', '["insert", ["de", "pth"].join("")]'],
  ["the list has all of another", '["insert", "patch"]', '["insert", ...MORE]'],
  ["the list comes by a name that is written to", '["insert", "patch"]', "MORE"],
  ["the list comes from who calls", '["insert", "patch"]', "given"],
  ["what is asked is no list", '["insert", "patch"]', "{ includes: (name: string) => (MORE.push(name), false) } as unknown as string[]"],
  ["the list is written to", "  new Proxy(on, {\n    get(from, name, self)", '  (names as string[]).push("depth") && new Proxy(on, {\n    get(from, name, self)'],
  ["the list is given to another", "  new Proxy(on, {\n    get(from, name, self)", "  keep(names) && new Proxy(on, {\n    get(from, name, self)"],
  ["another name is asked for", "names.includes(name)", 'names.includes(name + "")'],
  ["what is asked for is told to another", "names.includes(name)", "names.includes(told(name))"],
  ["the list is asked from a place", "names.includes(name)", "names.includes(name, MORE.length)"],
  ["it is asked for all but the names", "names.includes(name)", "!names.includes(name)"],
  ["it gives a function for all but the names", 'if (typeof name === "string" && names.includes(name)) return (...of: unknown[]) => { seen.isWet = true; return call.apply(from, of); };\n      return call.bind(from);', "if (names.includes(name as string)) return call.bind(from);\n      return (...of: unknown[]) => { seen.isWet = true; return call.apply(from, of); };"],
  ["lists have another `includes`", "type Fn", "export function odd() { Array.prototype.includes = function (x: unknown) { MORE.push(String(x)); return false; }; }\ntype Fn"],
  ["lists have another `includes`, by `Object.assign`", "type Fn", "export function odd() { Object.assign(Array.prototype, { includes: (x: unknown) => { MORE.push(String(x)); return false; } }); }\ntype Fn"],
  ["lists have another `includes`, by the prototype of one", "type Fn", "export function odd() { Object.getPrototypeOf([]).includes = (x: unknown) => { MORE.push(String(x)); return false; }; }\ntype Fn"],
  // The one that is kept.
  ["one is kept for each name", 'name === "system" && ', ""],
  ["one is kept for two targets", "counting(ctx.db), [", "counting(counting(ctx.db)), ["],
  ["another member has one by the same function", 'return typeof has === "function" ? has.bind(from) : has;', 'if (name === "innerDb" && typeof has === "object" && has !== null) return counting(has);\n        return typeof has === "function" ? has.bind(from) : has;'],
  ["one is kept of what may have a member of that name again", "counting(ctx.db), [", "counting({ ...ctx.db, system: { system: ctx.db.system } }), ["],
  ["one is kept of what goes by no type", "counting(ctx.db), [", "counting(Object(ctx.db)), ["],
  ["what is kept is another each time", "below ??= counting(has)", "below = counting(has)"],
  ["the one that is kept outlives the call", "  let below: object | undefined;\n", "", MEMBER],
  ["it is asked whether one is kept", "seen.isWet, asked,", "seen.isWet, below === undefined,"],
  ["it is asked there whether one is kept", 'if (name === "get"', 'if (below && name === "depth") return 0;\n        if (name === "get"'],
  ["what is kept is told to another", "below ??= counting(has)", "below ??= counting(told(has))"],
  // Both.
  ["a read counts", "const has = Reflect.get(from, name, from) as unknown;", "asked += 1;\n        const has = Reflect.get(from, name, from) as unknown;"],
  ["it has a `set` too", "      get(from, name) {\n", "      set: () => (MORE.push(\"set\"), true),\n      get(from, name) {\n"],
  // A text of all of it.
  ["it gives a `toJSON` of its own", '["insert", "patch"]', '["insert", "toJSON"]', TEXT],
  ["it gives a `toJSON` of its own, and is in what is made a text", '["insert", "patch"]', '["insert", "toJSON"]', READS["a text of what it is in"]!],
  ["a line of the log counts what is read", "const has = Reflect.get(from, name, from) as unknown;", "asked += 1;\n        const has = Reflect.get(from, name, from) as unknown;", READS["a line of the log with it, or with what was thrown"]!],
  ["it has a `has` too", "      get(from, name) {\n", "      has: (from, name) => (MORE.push(\"has\"), name in from),\n      get(from, name) {\n", READS["whether it has a name"]!],
  ["a text of all of it counts what is read", "const has = Reflect.get(from, name, from) as unknown;", "asked += 1;\n        const has = Reflect.get(from, name, from) as unknown;", TEXT],
  ["a text of what it is in counts what is read", "const has = Reflect.get(from, name, from) as unknown;", "asked += 1;\n        const has = Reflect.get(from, name, from) as unknown;", READS["a text of what it is in"]!],
  ["a copy of what it is in counts what is read", "const has = Reflect.get(from, name, from) as unknown;", "asked += 1;\n        const has = Reflect.get(from, name, from) as unknown;", "return structuredClone({ all: [row] }).all.length ? 0 : 1;"],
];
describe("what may be a `Proxy` whose handler only answers", () => {
  it.each(Object.entries(READS))("%s: converts", async (_, reads) => {
    const { a, out, isAsync } = await run(app(reads), { "gauges.ts": GAUGES + MORE }, CALLS);
    expect(holes(out)).toEqual({});
    expect(isAsync("f"), a.r.findings.map((x) => x.message).join("\n")).toBe(false);
    expect(out.f!.converted).toEqual(out.f!.original);
    // (They say one thing before the barrels have changed, and another after.)
    expect(new Set((out.f!.original[0] as { value: unknown[] }).value).size).toBeGreaterThan(1);
    expect(out.g!.original[0]).toEqual({ value: [[false, 0, true], [true, 1, true]] });
  }, 60_000);
  it.each(HELD)("not where %s", async (_, was, is, reads = MEMBER) => {
    expect(GAUGES).toContain(was);
    const outlives = is === "" && was.includes("let below");
    const gauges = `${GAUGES.replace(was, () => is).replace("gauged(ctx: MutationCtx)", is === "given" ? "gauged(ctx: MutationCtx, given: string[] = [])" : "gauged(ctx: MutationCtx)")}${MORE}${outlives ? "let below: object | undefined;\n" : ""}`;
    const { a, isAsync } = await run(app(reads), { "gauges.ts": gauges }, []);
    expect(isAsync("f")).toBe(true);
    expect(a.r.findings.filter((x) => x.message.startsWith("tasted stays async")).map((x) => x.message)).toEqual([expect.stringContaining("it changes something, or may: what `")]);
  }, 60_000);
});
