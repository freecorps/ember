// `ember migrate convex --verify`: `ember codegen` + `tsc --noEmit` on the converted folder, listing what is left.

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import ts from "typescript";
import { dirname, join, relative } from "../paths.ts";
import { codegen } from "../codegen/index.ts";
import { crashText, isTypeScriptCrash } from "../codegen/returnTypes.ts";
import { projectFrom, type EmberConfigFile } from "../config.ts";
import { shareDeclarations } from "../shared-sources.ts";

export interface VerifyResult {
  /** `ember codegen` failed (module evaluation, schema...): its message. */
  codegenError?: string;
  codegenWarnings: string[];
  /** `file:line: message` of the files of the functions directory (relative to it). */
  diagnostics: string[];
  /**
   * TypeScript itself crashed: the check is not whole. `files`: on which, each with its line in `diagnostics` too;
   * `unchecked`: how many files' type errors are not known, with the ones left when there were too many crashes.
   */
  crashed?: { files: Array<{ file: string; stack: string }>; unchecked: number };
}

/** After as many crashes the files left are not asked about: each one costs a new program. */
const MAX_CRASHES = 5;

function sources(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name.startsWith(".")) continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) sources(p, out);
    else if (/\.(ts|tsx)$/.test(name)) out.push(p);
  }
  return out;
}

/**
 * Runs codegen on `dir` (an Ember functions folder) and type-checks it. `compilerOptions` override the folder's
 * tsconfig.json (or the defaults: strict, bundler resolution).
 */
export async function verifyMigration(dir: string, opts: { root?: string; compilerOptions?: ts.CompilerOptions } = {}): Promise<VerifyResult> {
  const root = opts.root ?? dirname(dir);
  const config = { project: "migrated", compatibilityDate: "2026-01-01", functionsDir: relative(root, dir), environments: {} } as unknown as EmberConfigFile;
  const project = projectFrom(root, config);
  const out: VerifyResult = { codegenWarnings: [], diagnostics: [] };
  try {
    const r = await codegen(project);
    out.codegenWarnings = [...r.warnings, ...r.errors];
  } catch (e) {
    out.codegenError = (e as Error).message;
  }
  let options: ts.CompilerOptions = {
    strict: true,
    noEmit: true,
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    skipLibCheck: true,
    allowImportingTsExtensions: true,
    jsx: ts.JsxEmit.Preserve,
    lib: ["lib.es2023.d.ts", "lib.dom.d.ts"],
  };
  const cfg = join(dir, "tsconfig.json");
  if (existsSync(cfg)) {
    const read = ts.readConfigFile(cfg, (p) => readFileSync(p, "utf8"));
    if (!read.error) options = { ...options, ...ts.parseJsonConfigFileContent(read.config, ts.sys, dir).options };
  }
  options = { ...options, ...opts.compilerOptions, noEmit: true };
  const roots = sources(dir);
  const host = shareDeclarations(ts.createCompilerHost(options), options);
  let program = ts.createProgram(roots, options, host);
  const found: ts.Diagnostic[] = [];
  // File by file (as `tsc` does it): TypeScript itself crashing on one costs that file its errors, not the report (#911).
  const files = program.getSourceFiles().map((f) => f.fileName).filter((f) => !relative(dir, f).startsWith("..")); // only the converted code
  for (const [i, file] of files.entries()) {
    try {
      found.push(...ts.getPreEmitDiagnostics(program, program.getSourceFile(file)));
    } catch (e) {
      if (!isTypeScriptCrash(e)) throw e;
      const name = relative(dir, file);
      const crashed = (out.crashed ??= { files: [], unchecked: 0 });
      crashed.files.push({ file: name, stack: String(e.stack ?? e) });
      crashed.unchecked++;
      out.diagnostics.push(`${name}: TypeScript itself crashed while checking this file (${crashText(e)}): its type errors are not listed; run \`tsc --noEmit\` to see them`);
      if (crashed.files.length === MAX_CRASHES) {
        crashed.unchecked += files.length - i - 1;
        break;
      }
      // A checker that crashed answers `any` from then on.
      program = ts.createProgram(roots, options, host);
    }
  }
  for (const d of ts.sortAndDeduplicateDiagnostics(found)) {
    const msg = ts.flattenDiagnosticMessageText(d.messageText, "\n").split("\n")[0];
    if (d.file && relative(dir, d.file.fileName).startsWith("..")) continue;
    if (d.file && d.start !== undefined) {
      const { line } = d.file.getLineAndCharacterOfPosition(d.start);
      out.diagnostics.push(`${relative(dir, d.file.fileName)}:${line + 1}: ${msg}`);
    } else out.diagnostics.push(String(msg));
  }
  return out;
}
