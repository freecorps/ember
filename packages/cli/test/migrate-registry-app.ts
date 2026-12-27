// Apps with triggers, for the tests of what these become (migrate-trigger-registry, migrate-inner-db): each runs as it was written,
// under convex-helpers, and converted.
import { join } from "node:path";
import ts from "typescript";
import { expect } from "vitest";
import { app, compare, HEAD, holes } from "./migrate-app.ts";

let n = 0;
/** A builder over the triggers, and a function that writes to both tables. */
export const DEFS = `\nexport const guarded = customMutation(mutation, customCtx(triggers.wrapDB as any));
export const add2 = guarded({ args: { id: v.id("docs") }, handler: async (ctx: any, { id }: any) => { await ctx.db.insert("docs", { body: "new" }); await ctx.db.insert("audit", { by: "new" }); await ctx.db.patch(id, { body: "changed" }); return 1; } } as any);\n`;
export const NEW = "const triggers = new Triggers<any>();\n";
export const run = async (source: string, files: Record<string, string> = {}, fns = ["add2"]) => {
  const a = await app(`registry-${++n}`, `${HEAD}${source}${DEFS}`, files);
  const out = await compare(a, fns.map((fn) => ({ fn, kind: "mutation" })));
  expect(holes(out)).toEqual({});
  const manual = a.r.findings.filter((f) => f.severity === "manual").map((f) => f.message);
  return { a, out, manual, text: a.text };
};
const host = ts.createCompilerHost({});
const read = host.getSourceFile;
const parsed = new Map<string, ts.SourceFile | undefined>();
// (Each app has the same libraries.)
host.getSourceFile = (f, ...x) => {
  if (f.includes("/migrate-app-")) return read(f, ...x);
  if (!parsed.has(f)) parsed.set(f, read(f, ...x));
  return parsed.get(f);
};
/** The errors of Ember's types in the converted files that have triggers. */
const typeErrors = (dir: string, files: readonly string[]): string[] => {
  const program = ts.createProgram(files.map((f) => join(dir, "ember", f)), { target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler, strict: true, noEmit: true, allowJs: true, skipLibCheck: true, allowImportingTsExtensions: true, customConditions: ["@freecorps/ember-source"], types: [] }, host);
  return files.flatMap((f) => ts.getPreEmitDiagnostics(program, program.getSourceFile(join(dir, "ember", f))).map((d) => `${f}: TS${d.code} ${ts.flattenDiagnosticMessageText(d.messageText, " ")}`));
};
/** `gone`: what the converted file has nothing of. It converts, has Ember's types, and does in Ember what it does in Convex (`holes`: the rows too). */
export const converts = async (source: string, files?: Record<string, string>, fns?: string[], gone = /triggers\.register|innerDb|new Triggers/) => {
  const r = await run(source, files, fns);
  expect(r.manual).toEqual([]);
  for (const x of Object.values(r.out)) {
    expect(x.converted).toEqual(x.original);
    expect(x.original[1]).toHaveProperty("value");
  }
  expect(r.text).not.toMatch(gone);
  expect(typeErrors(r.a.dir, ["b.ts", "triggers.ts", ...Object.keys(files ?? {}).filter((f) => /^\w+\.(m?js|mts)$/.test(f))])).toEqual([]);
  return r;
};

/** What the codemod says of an app that it leaves to do by hand (its triggers refuse every write, so it is not run). */
export const refused = async (source: string) => {
  const { r } = await app(`registry-${++n}`, `${HEAD}${source}${DEFS}`, {}, true);
  return { text: r.outputs["b.ts"]!, manual: r.findings.filter((f) => f.severity === "manual").map((f) => f.message) };
};
export { typeErrors };
