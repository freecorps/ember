// `ember migrate convex` (#238, #530): when an `await` may go (src/migrate/awaits.ts). Everything it can reach must be
// synchronous after the conversion, asked again once the rules are done. An `await` left out before a Promise makes
// `if (!(await allowed()))` pass for everyone.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Analysis } from "../src/migrate/analyze.ts";
import { migrateConvex, type MigrateResult } from "../src/migrate/index.ts";
import { Reach } from "../src/migrate/reach.ts";
import { TMP } from "./helpers.ts";

const HEAD = 'import { query, mutation, action, internalAction, type QueryCtx, type MutationCtx, type ActionCtx } from "./_generated/server";\n';
let seq = 0;
function snippet(text: string): MigrateResult {
  const dir = join(TMP, `migrate-awaits-${process.pid}-${seq++}`, "convex");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "a.ts"), HEAD + text);
  try {
    return migrateConvex({ src: dir, dryRun: true });
  } finally {
    rmSync(join(dir, ".."), { recursive: true, force: true });
  }
}
const manual = (r: MigrateResult) => r.findings.filter((f) => f.severity === "manual").map((f) => `${f.code} ${f.message}`);

describe("the last check, with a rule that is wrong", () => {
  afterEach(() => void vi.restoreAllMocks());
  const DB = "{ visible: async (ctx: QueryCtx, id: string) => !!(await ctx.db.get(id as never)) }";
  const IO = '{ visible: async (_ctx: QueryCtx, id: string) => (await fetch("https://rules.example/" + id)).ok }';
  const see = (e: string) => `export const see = query({ handler: async (ctx: QueryCtx, { id, kind }: { id: string; kind: "a" | "b" }) => {\n  if (!(await ${e})) return "denied";\n  return "secret";\n} });\n`;

  it("each entry of a record is asked, though the call is taken for the first (#530)", () => {
    // (By their types. Of two objects of one type the checker keeps one: there only `Reach.others`, asked here too, can tell.)
    vi.spyOn(Reach.prototype, "others").mockReturnValue(undefined);
    const other = IO.replace("{ visible", "{ remote: true, visible");
    for (const code of [`const RULES = { a: ${DB}, b: ${other} };\n${see("RULES[kind].visible(ctx, id)")}`, `const A = { ...${DB}, local: true };\nconst B = ${other};\n${see('(kind === "a" ? A : B).visible(ctx, id)')}`]) {
      const r = snippet(code);
      expect(r.outputs["a.ts"]).toContain("query({ handler: async (ctx: QueryCtx");
      expect(r.outputs["a.ts"]).toMatch(/if \(!\(await .*visible\(ctx, id\)\)\) return "denied";/);
      expect(manual(r).join("\n")).toMatch(/async-handler query see stays async because it may still wait on `visible` \(a\.ts:\d\), which stays async/);
    }
  });

  it("whatever the rules say, what waits keeps its await", () => {
    vi.spyOn(Analysis.prototype, "classify").mockReturnValue({ k: "sync" });
    vi.spyOn(Analysis.prototype, "allBlocks").mockReturnValue([]);
    const WAITS: Record<string, string> = {
      fetch: 'await fetch("x")',
      "a runAction": 'await (ctx as any).runAction("x")',
      "a new Promise": "await new Promise((r) => setTimeout(r, 1))",
      "an async function": "await outside(1)",
      "an async function in a conditional": "await (x ? outside(1) : null)",
      "after ??": "await (x ?? outside(1))",
      "in a const": "await held",
      "a Promise.race": "await Promise.race([outside(1)])",
      "an element of a Promise.all": "await Promise.all([ctx.db.get(x), outside(1)])",
      "a mapped function": "await Promise.all([1, 2].map((n) => outside(n)))",
      "a mapped function by name": "await Promise.all([1, 2].map(outside))",
      "a then": "await outside(1).then((n) => n)",
      "a then that waits": "await ctx.db.get(x).then(() => outside(1))",
      "a function of a type": "await typed(1)",
      "of no known type": "await (x as any).load()",
      "WebCrypto": 'await crypto.subtle.digest("SHA-512", new Uint8Array(1))',
    };
    for (const [name, e] of Object.entries(WAITS)) {
      const code = `const outside = async (n: number) => (await fetch("x" + n)).ok;\ndeclare const typed: (n: number) => Promise<number>;\nexport const m = mutation({ handler: async (ctx: MutationCtx, { x }: { x: never }) => {\n  const held = outside(2);\n  const value = ${e};\n  return value;\n} });\n`;
      const out = snippet(code).outputs["a.ts"] ?? HEAD + code;
      expect(out, name).toContain(`const value = ${e};`);
      expect(out, name).toContain("mutation({ handler: async (");
    }
  });
});
