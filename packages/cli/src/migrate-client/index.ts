// `ember migrate convex-client`: moves the imports of a Convex app's clients to Ember (`@freecorps/ember-convex-compat`,
// the Ember functions folder). It runs after `ember migrate convex` and `ember codegen`, edits files in place, and lists
// what it does not know. Only names of modules are changed. Nothing is shared with the backend's codemod (../migrate).

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import ts from "typescript";
import { CLI_ROOT } from "../source.ts";
import { type ClientOptions, findLayout, type Layout, moduleOf, posix, readJson, Resolver } from "./find.ts";
import { MODULES } from "./names.ts";
import { renderReport } from "./report.ts";
import { applyEdits, type Context, type Edit, type Finding, rewriteFile } from "./rewrite.ts";

export type { ClientOptions } from "./find.ts";
export type { Finding } from "./rewrite.ts";

export interface ClientResult {
  /** The files that change (or would), with what each import became. Paths are relative to `cwd`. */
  files: { file: string; imports: number }[];
  /** `package.json` files that get a dependency. */
  packages: { file: string; added: string[] }[];
  findings: Finding[];
  /** Packages with imports that moved and imports that did not, for the same client. */
  mixed: { package: string; stays: string[] }[];
  /** Files read. */
  read: number;
  /** Functions folders that were left alone. */
  foreign: string[];
  /** Absolute paths of the files written. */
  written: string[];
  convexDir: string;
  emberDir: string;
  dryRun: boolean;
  report: string;
}

/** What makes a package talk to Convex, or need its provider, when it stays. */
const TALKS = /^convex\/|^@convex-dev\/|^convex-helpers\/react/;
/** What checks the code, and is no part of the app. */
const LINT_CONFIG = /(^|\/)\.?(eslint|prettier|stylelint|knip|commitlint|lint-staged)[\w.-]*$/;
const JS_CONFIG = /(^|\/)[\w.-]+\.config\.[cm]?[jt]sx?$/;
/** A module or folder of Convex's in a config: `convex/react`, `./convex`, `@convex-dev/agent`. */
const IN_CONFIG = /(["'`])((?:[^"'`\n]*\/)?@?convex(?:\/[^"'`\n]*)?|@convex-dev\/[^"'`\n]*)\1/;
const OTHER_IMPORT = /(?:\bfrom\s*|\bimport\s*\(?\s*)(["'])((?:convex|@convex-dev\/[^"'/]+|convex-helpers)(?:\/[^"']*)?|[^"']*\bconvex\/[^"']*)\1/;

export function migrateClient(options: ClientOptions = {}): ClientResult {
  const layout = findLayout(options);
  const { cwd, convexDir, emberDir } = layout;
  if (!options.dryRun && !existsSync(join(emberDir, "_generated")))
    throw new Error(`${posix(relative(cwd, join(emberDir, "_generated")))} is not there. The clients import from it: run \`ember migrate convex\` and \`ember codegen\` first (--dry-run and --check work without it)`);
  const resolver = new Resolver(layout);
  const cx: Context = { resolver, uploads: uploadFunctions(layout) };
  const name = (path: string) => posix(relative(cwd, path));

  const findings: Finding[] = [];
  const out: { path: string; text: string }[] = [];
  const files: ClientResult["files"] = [];
  /** By `package.json`. */
  const packages = new Map<string, { needs: Set<string>; moved: Set<string>; stays: Set<string>; wrappers: Set<string> }>();
  const packageOf = (path: string) => {
    const at = resolver.packageJson(path) ?? "";
    let p = packages.get(at);
    if (!p) packages.set(at, (p = { needs: new Set(), moved: new Set(), stays: new Set(), wrappers: new Set() }));
    return p;
  };

  const read = layout.code.map((path) => {
    const source = readFileSync(path, "utf8");
    return { path, source, r: rewriteFile(path, source, cx) };
  });
  // A package with functions of its own that uses none of ours is another app: its hooks belong to its own backend.
  const others = new Map(layout.foreign.map((dir) => [resolver.packageJson(join(dir, "x")), dir]));
  for (const at of [undefined, resolver.packageJson(join(convexDir, "x")), resolver.packageJson(join(emberDir, "x")), ...read.flatMap(({ path, r }) => (r.ours ? [resolver.packageJson(path)] : []))]) others.delete(at);
  for (const [at, dir] of others) findings.push({ file: name(at!), line: 1, severity: "review", code: "other-app", message: `another app, with its own functions in \`${name(dir)}\`: left as it is. Convert it on its own, with \`--convex\`` });
  const otherApp = (path: string) => others.has(resolver.packageJson(path));

  const olds = new Set<string>();
  for (const { path, source, r } of read) {
    if (otherApp(path)) continue;
    const p = packageOf(path);
    const config = JS_CONFIG.test(posix(path));
    for (const n of r.needs) p.needs.add(n);
    for (const m of r.moved) p.moved.add(m);
    if (!config) for (const m of r.stayed) if (TALKS.test(m)) p.stays.add(m);
    for (const [w, line] of r.wrappers) {
      if (!p.wrappers.has(w)) r.findings.push({ line, severity: "manual", code: "wrapper", message: `\`${w}\` works with Convex's own client (it depends on \`convex\`): it does not see Ember's` });
      p.wrappers.add(w);
      p.stays.add(w);
    }
    if (config) r.findings.push(...inConfig(source, LINT_CONFIG.test(posix(path)) ? "review" : "manual"));
    const old = r.needs.size ? resolver.ignoresExports(path) : undefined;
    if (old && !olds.has(old)) findings.push({ file: name(old), line: 1, severity: "manual", code: "config", message: "its `moduleResolution` does not read the `exports` of a package, and `tsc` finds no module of Ember's: set it to `bundler`" });
    if (old) olds.add(old);
    findings.push(...r.findings.sort((a, b) => a.line - b.line).map((f) => ({ file: name(path), ...f })));
    if (!r.edits.length) continue;
    files.push({ file: name(path), imports: r.edits.length });
    out.push({ path, text: applyEdits(source, r.edits) });
  }
  for (const path of layout.other) {
    if (otherApp(path)) continue;
    // (Code that a page shows, and does not run.)
    const source = readFileSync(path, "utf8").replace(path.endsWith(".mdx") ? /^([ \t]*)(`{3,}|~{3,})[^\n]*\n[\s\S]*?^[ \t]*\2/gm : /$^/, (m) => m.replace(/[^\n]/g, ""));
    const line = source.split("\n").findIndex((l) => OTHER_IMPORT.test(l));
    if (line < 0) continue;
    findings.push({ file: name(path), line: line + 1, severity: "manual", code: "not-edited", message: "imports from Convex: this command does not edit such files, move its imports by hand" });
    packageOf(path).stays.add(name(path));
  }
  for (const path of layout.json) if (!otherApp(path)) findings.push(...inJson(path, layout).map((f) => ({ file: name(path), ...f })));

  const added: ClientResult["packages"] = [];
  for (const [path, p] of packages) {
    if (!path || !p.needs.size) continue;
    const source = readFileSync(path, "utf8");
    const now = addDependencies(source, [...p.needs]);
    if (!now.added.length) continue;
    added.push({ file: name(path), added: now.added });
    out.push({ path, text: now.text });
  }
  const clients = new Set(Object.keys(MODULES).filter((m) => m !== "convex/server" && m !== "convex/values"));
  const mixed = [...packages].flatMap(([path, p]) => (p.stays.size && [...p.moved].some((m) => clients.has(m)) ? [{ package: path ? name(dirname(path)) || "." : ".", stays: [...p.stays].sort() }] : []));

  if (!options.dryRun && out.length) {
    if (!options.force) refuseUncommitted(cwd, out.map((o) => o.path));
    for (const o of out) writeFileSync(o.path, o.text);
  }
  const result = {
    files,
    packages: added,
    findings,
    mixed,
    read: layout.code.length + layout.other.length + layout.json.length,
    foreign: layout.foreign.map(name),
    written: options.dryRun ? [] : out.map((o) => o.path),
    convexDir: name(convexDir) || ".",
    emberDir: name(emberDir) || ".",
    dryRun: !!options.dryRun,
  };
  return { ...result, report: renderReport(result) };
}

/** The edits are in place: git has to have what was there. */
function refuseUncommitted(cwd: string, paths: string[]): void {
  let status: string;
  try {
    status = execFileSync("git", ["status", "--porcelain", "-uall", "--ignored", "-z", "--", ...paths], { cwd, encoding: "utf8", maxBuffer: 2 ** 30, stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    throw new Error("this is no git repository, and the files are edited in place: nothing would have what was there. Pass --force to go on");
  }
  // (`XY path`, and after a rename the old path in an entry of its own, which has no state.)
  const dirty = status.split("\0").flatMap((l) => (/^.. ./.test(l) ? [l.slice(3)] : []));
  if (dirty.length) throw new Error(`${dirty.length} of the files to edit ${dirty.length === 1 ? "has" : "have"} uncommitted changes: commit them, or pass --force.\n${dirty.slice(0, 20).map((f) => `  ${f}`).join("\n")}${dirty.length > 20 ? `\n  … ${dirty.length - 20} more` : ""}`);
}

/** The functions that hand out an upload's address, in either functions folder. */
function uploadFunctions({ convexDir, emberDir }: Layout): Set<string> {
  const found = new Set<string>();
  for (const dir of new Set([convexDir, emberDir])) {
    if (!existsSync(dir)) continue;
    for (const path of ts.sys.readDirectory(dir, [".ts", ".tsx", ".js", ".jsx", ".mts", ".mjs"], ["**/node_modules", "**/_generated"])) {
      const source = readFileSync(path, "utf8");
      if (!source.includes("generateUploadUrl")) continue;
      for (const s of ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true).statements) {
        if (!ts.isVariableStatement(s)) continue;
        for (const d of s.declarationList.declarations) if (ts.isIdentifier(d.name) && d.initializer?.getText().includes("generateUploadUrl")) found.add(`${posix(relative(dir, moduleOf(path)))}:${d.name.text}`);
      }
    }
  }
  return found;
}

/** Modules and folders of Convex's in a bundler's, a test runner's or Metro's config. */
function inConfig(source: string, severity: Finding["severity"] = "manual"): Omit<Finding, "file">[] {
  return source.split("\n").flatMap((l, i) => {
    const m = /^\s*(import|export)\b.*\bfrom\b|\brequire\s*\(|^\s*(\/\/|\*)/.test(l) ? null : IN_CONFIG.exec(l);
    return m ? [{ line: i + 1, severity, code: "config", message: `\`${m[2]}\` in a config: the clients import from Ember now` }] : [];
  });
}

function inJson(path: string, layout: Layout): Omit<Finding, "file">[] {
  const source = readFileSync(path, "utf8");
  if (!/[tj]sconfig[^/\\]*\.json$/.test(path)) return inConfig(source);
  const lines = source.split("\n");
  const paths = (ts.readConfigFile(path, () => source).config as { compilerOptions?: { paths?: Record<string, unknown> } } | undefined)?.compilerOptions?.paths ?? {};
  // (An alias of the Convex folder: nothing uses it once the imports moved. Pointed at Ember's folder, it can stay.)
  return Object.entries(paths).flatMap(([alias, to]) => {
    if (layout.convexDir === layout.emberDir || !Array.isArray(to) || !to.some((t) => typeof t === "string" && /(^|\/)convex(\/|$)/.test(t))) return [];
    const line = lines.findIndex((l) => l.includes(JSON.stringify(alias))) + 1;
    return [{ line: Math.max(line, 1), severity: "review" as const, code: "alias", message: `the alias \`${alias}\` leads to the Convex folder: point it at \`${posix(relative(dirname(path), layout.emberDir))}\`, or remove it` }];
  });
}

const SECTIONS = ["dependencies", "devDependencies", "peerDependencies"];
let version: string | undefined;
/** Ember's packages are released together. */
const range = (): string => `^${(version ??= (readJson(join(CLI_ROOT, "package.json")) as { version: string }).version)}`;

/** `needs` next to `convex` (or in `dependencies`), in the file's own order and formatting. */
function addDependencies(source: string, needs: string[]): { text: string; added: string[] } {
  const file = ts.parseJsonText("package.json", source);
  const root = file.statements[0]?.expression;
  if (!root || !ts.isObjectLiteralExpression(root)) return { text: source, added: [] };
  const key = (p: ts.ObjectLiteralElementLike) => (p.name && ts.isStringLiteral(p.name) ? p.name.text : "");
  const sections = root.properties.flatMap((p) => (SECTIONS.includes(key(p)) && ts.isPropertyAssignment(p) && ts.isObjectLiteralExpression(p.initializer) ? [{ name: key(p), object: p.initializer }] : []));
  const has = (name: string) => sections.some((s) => s.object.properties.some((p) => key(p) === name));
  const added = needs.filter((n) => !has(n)).sort();
  if (!added.length) return { text: source, added };
  const ember = sections.flatMap((s) => [...s.object.properties]).find((p) => key(p).startsWith("@freecorps/ember-") && ts.isPropertyAssignment(p) && ts.isStringLiteral(p.initializer));
  const at = ember ? ((ember as ts.PropertyAssignment).initializer as ts.StringLiteral).text : range();
  const section = sections.find((s) => s.object.properties.some((p) => key(p) === "convex")) ?? sections.find((s) => s.name === "dependencies");
  const indent = /\n([ \t]+)"/.exec(source)?.[1] ?? "  ";
  const line = (n: string) => `${JSON.stringify(n)}: ${JSON.stringify(at)}`;
  const edits: Edit[] = [];
  if (!section) {
    const last = root.properties.at(-1);
    const text = `"dependencies": {\n${added.map((n) => indent + indent + line(n)).join(",\n")}\n${indent}}`;
    if (last) edits.push({ start: last.getEnd(), end: last.getEnd(), text: `,\n${indent}${text}` });
  } else if (!section.object.properties.length) edits.push({ start: section.object.getStart(file), end: section.object.getEnd(), text: `{\n${added.map((n) => indent + indent + line(n)).join(",\n")}\n${indent}}` });
  else {
    const props = section.object.properties;
    const before = new Map<number, string>();
    for (const n of added) {
      const next = props.find((p) => key(p) > n);
      const pos = next ? next.getStart(file) : props.at(-1)!.getEnd();
      before.set(pos, (before.get(pos) ?? "") + (next ? `${line(n)},\n${indent}${indent}` : `,\n${indent}${indent}${line(n)}`));
    }
    for (const [pos, text] of before) edits.push({ start: pos, end: pos, text });
  }
  return { text: applyEdits(source, edits), added };
}
