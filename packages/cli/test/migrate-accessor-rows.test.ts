// `ember migrate convex` (#238): a row that the database gave is data, and a read of its member runs no code (`Database.isRowItself` in
// touches.ts), but where the app gives it an accessor: by a helper, on the list that it is in, or on what all of them come from. In
// Convex the two of a list read the member by turns, and the accessor counts how often: once synchronous, one reads twice first.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { migrateConvex, type MigrateResult } from "../src/migrate/index.ts";
import { load, type Rows, runConvex, runEmber } from "./convex-sim.ts";
import { TMP } from "./helpers.ts";

const ROWS: Rows = { mills: ["a", "b"].map((name, i) => ({ _id: `mills:${name}`, _creationTime: i, name, sacks: i })) };
let seq = 0;
function migrate(source: string) {
  const dir = join(TMP, `migrate-accessor-rows-${process.pid}-${seq++}`, "convex");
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
/** `setup` is done once; `read` is what each of the two reads, before a step and after it. */
const APP = (setup: string, read = "mill.name", more = "") => `import { query } from "./_generated/server";
type Mill = { _id: string & { __tableName: "mills" }; _creationTime: number; name: string; sacks: number };
${more}
export const f = query({
  handler: async (ctx: any, { id }: { id: Mill["_id"] }) => {
    let turns = 0;
    const mill = (await ctx.db.get(id)) as Mill;
    const mills = (await ctx.db.query("mills").collect()) as Mill[];
    ${setup}
    return await Promise.all(["east", "west"].map(async (side) => {
      const was = ${read};
      await ctx.db.get(id);
      return [side, was, ${read}];
    }));
  },
});
`;
const COUNTED = "const counted = (of: { name: string }, get: () => string) => { Object.defineProperty(of, \"name\", { get }); };";
const TURN = '"n" + ++turns';
/** The same, by a type that says nothing of the row, or no more than that it is an object. */
const BY = (type: string, set = 'Object.defineProperty(of as object, "name", { get });') => `const marked = (of: ${type}, get: () => string) => { ${set} };`;
const MARKED = `marked(mill, () => ${TURN});`;

it.each([
  ["nothing puts one there", APP("")],
  ["nothing puts one there, and the app makes a `Proxy` of something else", APP("void bell.at;", undefined, 'const bell = new Proxy({ at: "x" }, { get: (on, key) => Reflect.get(on, key) });')],
  ["the list is put in another order", APP("mills.reverse();", "mills[0]!.name")],
  ["a helper that takes anything puts one on an object that is made for it", APP(`const bell = {}; marked(bell, () => ${TURN});`, undefined, BY("any", 'Object.defineProperty(of, "at", { get });'))],
])("converts, and answers the same, where %s", async (_, source) => {
  const { out, said } = migrate(source);
  expect(said).toEqual([]);
  const was = await runConvex(load(source, "f"), { id: "mills:a" }, ROWS);
  expect(was).toHaveProperty("value");
  expect(runEmber(load(out, "f"), { id: "mills:a" }, ROWS)).toEqual(was);
});

it.each([
  ["a helper puts it on the row, by a type that says less", APP(`counted(mill, () => ${TURN});`, undefined, COUNTED)],
  ["a helper puts it on one that is taken out of the list", APP(`counted(mills[0]!, () => ${TURN});`, "mills[0]!.name", COUNTED)],
  ...["any", "unknown", "object", "{}", "Record<string, unknown>", "{ [k: string]: any }"].map((type): [string, string] => [`a helper puts it on the row, by the type \`${type}\``, APP(MARKED, "(mill as any).name", BY(type))]),
  ["a helper puts it on the row, by a type that is given", APP(MARKED, undefined, BY("T", 'Object.defineProperty(of, "name", { get });').replace("(of", "<T,>(of"))],
  ["a helper puts several on the row", APP(MARKED, "(mill as any).name", BY("any", "Object.defineProperties(of, { name: { get } });"))],
  ["what the row comes from is given one, by a type that says nothing", APP(`Object.setPrototypeOf(mill as any, { get turn() { return ${TURN}; } });`, "(mill as any).turn")],
  ["what every object comes from has one, by way of the row", APP(`Object.defineProperty(Object.getPrototypeOf(mill), "turn", { configurable: true, get: () => ${TURN} });`, "(mill as any).turn")],
  ["it is put in the place of a row, on the list", APP(`Object.defineProperty(mills, 0, { get: () => ({ name: ${TURN} }) });`, "mills[0]!.name")],
  ["what the list comes from has one", APP(`Object.setPrototypeOf(mills, { get turn() { return ${TURN}; } });`, "(mills as any).turn")],
  ["what the row comes from has one", APP(`(mill as any).__proto__ = { get turn() { return ${TURN}; } };`, "(mill as any).turn")],
  ["what every object comes from has one", APP(`Object.defineProperty(Object.prototype, "turn", { configurable: true, get: () => ${TURN} });`, "(mill as any).turn")],
])("stays async where %s", async (_, source) => {
  // (The order is told: in Convex each reads once before either reads again.)
  const was = await runConvex(load(source, "f"), { id: "mills:a" }, ROWS).finally(() => delete (Object.prototype as { turn?: string }).turn);
  expect(was).toMatchObject({ value: [["east", "n1", "n3"], ["west", "n2", "n4"]] });
  const { out, said } = migrate(source);
  expect(out, said.join("\n")).toMatch(/handler: async \(ctx/);
  expect(said).not.toEqual([]);
});
