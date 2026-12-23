// The codemod's cost on a large app (#238 item 6): what it does grows with the app, not with its square. A walk of the
// whole project for each exported variable took a 1,000-file app from one minute to four. Counted in work, not in time:
// the nodes visited, the names resolved and the types asked for, on an app and on one four times as large.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type tsTypes from "typescript";
import { describe, expect, it, vi } from "vitest";
import { migrateConvex } from "../src/migrate/index.ts";
import { TMP } from "./helpers.ts";

const count = vi.hoisted(() => ({ nodes: 0, names: 0, types: 0 }));
// What the codemod asks of TypeScript, counted (what TypeScript does by itself is not).
vi.mock("typescript", async (original) => {
  const { default: ts } = await original<{ default: typeof tsTypes }>();
  const forEachChild: typeof ts.forEachChild = (node, one, many) => {
    count.nodes++;
    return ts.forEachChild(node, one, many);
  };
  const createProgram = (...args: unknown[]) => {
    const program = (ts.createProgram as (...a: unknown[]) => tsTypes.Program)(...args);
    const checker = program.getTypeChecker();
    const at = checker.getSymbolAtLocation.bind(checker);
    checker.getSymbolAtLocation = (node) => {
      count.names++;
      return at(node);
    };
    const typeAt = checker.getTypeAtLocation.bind(checker);
    checker.getTypeAtLocation = (node) => {
      count.types++;
      return typeAt(node);
    };
    return program;
  };
  return { default: { ...ts, forEachChild, createProgram } };
});

/** Helpers that every module gives its constants to, and gets them back from. */
const HELPERS = `export const same = <T>(x: T): T => x;
export function orElse<T>(x: T, other?: T): T {
  const given = other ?? x;
  return given;
}
`;
/** One module of the app: exported constants, a load, a cache of them, writes, handlers, and calls into the module before it. */
const file = (i: number) => {
  const prev = i ? `import { LIMIT as PREV, load as loadPrev, save as savePrev } from "./m${i - 1}";\n` : "";
  return `import { mutation, query, type MutationCtx, type QueryCtx } from "./_generated/server";
import { orElse, same } from "./helpers";
${prev}export const LIMIT = ${i};
export const NAMES = ["a", "b"];
export const LABELS: Record<string, string> = { a: "A" };
export function labels(on: boolean) {
  const own = orElse(LABELS, on ? same(LABELS) : undefined);
  return [own.a, same(orElse(NAMES)).length, same(NAMES)[0]];
}
type Id<T extends string> = string & { __tableName: T };
type Row = { _id: Id<"t${i}">; _creationTime: number; name: string };
export async function load(ctx: QueryCtx, id: Id<"t${i}">): Promise<Row | null> {
  return await ctx.db.get(id);
}
async function loadAll(ctx: QueryCtx, ids: Id<"t${i}">[]) {
  const cache = new Map<string, Promise<Row | null>>();
  const one = (id: Id<"t${i}">) => {
    if (!cache.has(id)) cache.set(id, load(ctx, id));
    return cache.get(id)!;
  };
  return await Promise.all(ids.map(one));
}
export async function save(ctx: MutationCtx, id: Id<"t${i}">, name: string) {
  const held = load(ctx, id);
  const row = await held;
  if (!row || NAMES.length > LIMIT${i ? " + PREV" : ""}) return;
  await ctx.db.patch(id, { name: LABELS[name] ?? name });${i ? "\n  await savePrev(ctx, name as never, name);" : ""}
}
export const list = query({ handler: async (ctx, { ids }: { ids: Id<"t${i}">[] }) => await loadAll(ctx, ids) });
export const rename = mutation({ handler: async (ctx: MutationCtx, { id }: { id: Id<"t${i}"> }) => {${i ? "\n  await loadPrev(ctx, id as never);" : ""}
  await save(ctx, id, "b");
} });
`;
};

/** The nodes visited, the names resolved and the types asked for by a run on an app of `n` modules. */
function work(n: number): { nodes: number; names: number; types: number; manual: string[] } {
  const dir = join(TMP, `migrate-scale-${process.pid}-${n}`, "convex");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "helpers.ts"), HELPERS);
  for (let i = 0; i < n; i++) writeFileSync(join(dir, `m${i}.ts`), file(i));
  count.nodes = count.names = count.types = 0;
  try {
    const r = migrateConvex({ src: dir, dryRun: true });
    return { ...count, manual: r.findings.filter((f) => f.severity === "manual").map((f) => f.message) };
  } finally {
    rmSync(join(dir, ".."), { recursive: true, force: true });
  }
}

describe("the codemod's work", () => {
  it("grows with the app, not with its square", () => {
    work(1); // (what is loaded once)
    const small = work(20);
    const large = work(80);
    expect(small.manual).toEqual([]);
    expect(large.manual).toEqual([]);
    expect(small.nodes).toBeGreaterThan(1_000);
    expect(small.names).toBeGreaterThan(1_000);
    // Four times the modules: about four times the work.
    expect(large.nodes / small.nodes).toBeLessThan(5);
    expect(large.names / small.names).toBeLessThan(5);
    expect(large.types / small.types).toBeLessThan(5);
  });
});
