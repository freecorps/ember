// What the config of a bundler, a test runner or a linter says of the Convex folder and of Convex's packages. A config is
// read as code: what counts is where a path leads, and not that a name has "convex" in it (`tests/convex`, a project of
// Vitest's with that name). An alias of the functions folder is made to lead to Ember's; the rest is for a person.

import { existsSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import ts from "typescript";
import { inside, type Layout, posix, type Resolver } from "./find.ts";
import type { Edit, Finding } from "./rewrite.ts";
import { configReader } from "./vite-alias.ts";

/** An import that is left, by the name it is written with. */
export interface Left {
  specifier: string;
  /** `src/a.vue:3` */
  at: string;
}
export interface ConfigResult {
  edits: Edit[];
  findings: Omit<Finding, "file">[];
}

const PACKAGE = /^(convex|@convex-dev\/[^/]+)(\/|$)/;
const GLOB = /[*?{}[\]()!]/;

/** `{a,b/c}` → `a`, `b/c`. */
function braces(pattern: string): string[] {
  const m = /^(.*?)\{([^{}]*)\}(.*)$/s.exec(pattern);
  return m ? m[2]!.split(",").flatMap((x) => braces(m[1]! + x + m[3]!)) : [pattern];
}

/** Whether a path or a pattern, written in `base`, names the folder `dir` or something in it. (`**\/*.ts` names no folder.) */
function names(pattern: string, base: string, dir: string): boolean {
  const wanted = posix(dir).split("/").filter(Boolean);
  return braces(posix(pattern).replace(/^!/, "")).some((p) => {
    const up = /^(\.\.?(\/|$))*/.exec(p)![0];
    const start = p.startsWith("/") ? [] : posix(resolve(base, up)).split("/").filter(Boolean);
    const own = p.slice(up.length).split("/").filter((x) => x && x !== ".");
    const segments = [...start, ...own];
    const matches = (i: number, j: number, end: number): boolean => {
      if (i === end) return j === wanted.length;
      if (segments[i] === "**") return matches(i + 1, j, end) || (j < wanted.length && matches(i, j + 1, end));
      return j < wanted.length && segment(segments[i]!, wanted[j]!, i >= start.length) && matches(i + 1, j + 1, end);
    };
    // Up to a name: `**` and `*` say nothing of this folder.
    return segments.some((s, i) => !/^\*+$/.test(s) && matches(0, 0, i + 1));
  });
}
const segment = (pattern: string, name: string, isPattern: boolean): boolean =>
  pattern === name || (isPattern && /[*?]/.test(pattern) && new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replaceAll("*", ".*").replaceAll("?", ".")}$`).test(name));

/** `left`: what the files import after this run. */
export function readConfig(file: string, source: string, cx: { layout: Layout; resolver: Resolver; severity: Finding["severity"]; left(): readonly Left[] }): ConfigResult {
  const { layout, resolver, severity } = cx;
  const { cwd, convexDir, emberDir } = layout;
  const dir = dirname(file);
  const sf = file.endsWith("json") || /(^|[/\\])\.babelrc$/.test(file) ? ts.parseJsonText(file, source) : ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const out: ConfigResult = { edits: [], findings: [] };
  const find = (n: ts.Node, message: string) => {
    const line = sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
    if (!out.findings.some((f) => f.line === line)) out.findings.push({ line, severity, code: "config", message });
  };
  const own = convexDir === emberDir ? undefined : posix(relative(cwd, emberDir)) || ".";
  const config = configReader(sf, file);

  const inFunctions = (path: string): boolean => {
    if (own === undefined) return false;
    if (isAbsolute(path) && names(path, dir, convexDir)) return true;
    // (`convex/react` is a module of the package, unless the folder has it.)
    if (PACKAGE.test(path) && !GLOB.test(path) && /^@|^convex(\/[\w-]+)?$/.test(path) && !existsSync(join(convexDir, path.slice("convex/".length)))) return false;
    if (names(path, dir, convexDir)) return true;
    // From the root that a config may name: of the project, or of the disk (`/convex`).
    if (/^\.\.?(\/|$)/.test(path)) return false;
    const fixed = path.replace(/^[!/]+/, "");
    if (!existsSync(join(dir, fixed.split(/[/*{]/)[0]!)) && names(fixed, cwd, convexDir)) return true;
    const module = /\s/.test(path) || GLOB.test(path) ? undefined : resolver.resolve(path, file);
    return module !== undefined && resolver.functionsModule(module) !== undefined;
  };
  /** Whether a path is what is asked about, and has its item. */
  const path = (n: ts.Node, text: string): void => {
    if (inFunctions(text)) find(n, `\`${n.getText(sf).replace(/^(["'`])(.*)\1$/s, "$2")}\` in a config is of the Convex folder: the functions are in \`${own}\` now`);
    else if (PACKAGE.test(text) && !GLOB.test(text) && !/\.\w+$/.test(text)) find(n, `\`${text}\` in a config: the clients import from Ember now`);
  };

  // The aliases of the functions folder. (Of no file but one that this command reads as a config of Vite's or Vitest's.)
  const done = new Set<ts.Node>();
  if (own !== undefined && /^vite(st)?\.config\./.test(basename(file))) {
    for (const { name, to } of config.aliases()) {
      const old = config.path(to);
      if (done.has(to) || old === undefined || !isAbsolute(old) || !inside(convexDir, resolve(old))) continue;
      done.add(to);
      const now = join(emberDir, relative(convexDir, resolve(old)));
      const target = posix(relative(dir, now)) || ".";
      const base = name.replace(/\/$/, "");
      const uses = cx.left().filter((l) => l.specifier === base || l.specifier.startsWith(`${base}/`));
      const lacks = uses.filter((l) => !hasModule(join(now, l.specifier.slice(base.length))));
      if (lacks.length) {
        find(to, `the alias \`${name}\` leads to the Convex folder, and ${lacks.length === 1 ? "an import" : `${lacks.length} imports`} by it still ${lacks.length === 1 ? "needs" : "need"} that folder: ${lacks.slice(0, 3).map((l) => `\`${l.specifier}\` (${l.at})`).join(", ")}${lacks.length > 3 ? ", …" : ""} ${lacks.length === 1 ? "is" : "are"} not in \`${own}\`. Port ${lacks.length === 1 ? "it" : "them"}, then point the alias at \`${target}\``);
        continue;
      }
      const edit = existsSync(emberDir) && !hasModule(now) ? undefined : pointed(to, resolve(old), now, target);
      if (edit) out.edits.push(edit);
      else find(to, `the alias \`${name}\` leads to the Convex folder: point it at \`${target}\`${uses.length ? "" : ", or remove it"}`);
    }
  }

  /** The edit of one text in `to` that makes it lead to `now`. */
  function pointed(to: ts.Expression, old: string, now: string, target: string): Edit | undefined {
    const texts: ts.StringLiteralLike[] = [];
    const visit = (n: ts.Node): void => void (ts.isStringLiteralLike(n) ? texts.push(n) : ts.forEachChild(n, visit));
    visit(to);
    const [was, is] = [basename(convexDir), basename(emberDir)];
    for (const n of texts.reverse()) {
      const parts = n.text.split("/");
      const at = parts.lastIndexOf(was);
      const slash = n.text.endsWith("/") ? "/" : "";
      const texts = [...(at < 0 ? [] : [[...parts.slice(0, at), is, ...parts.slice(at + 1)].join("/")]), `${n.text.startsWith("./") && !target.startsWith(".") ? "./" : ""}${target}${slash}`];
      for (const text of texts) {
        const path = config.path(to, new Map([[n, text]]));
        if (path === undefined || !isAbsolute(path) || resolve(path) !== now || resolve(path) === old) continue;
        const quote = n.getText(sf)[0]!;
        return { start: n.getStart(sf), end: n.end, text: `${quote}${text}${quote}` };
      }
    }
    return undefined;
  }

  const visit = (n: ts.Node): void => {
    if (done.has(n) || ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) return;
    // The imports have their own items.
    if (ts.isCallExpression(n) && (n.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(n.expression) && n.expression.text === "require"))) return;
    if (ts.isPropertyAssignment(n)) {
      const key = ts.isStringLiteralLike(n.name) || ts.isIdentifier(n.name) ? n.name.text : "";
      // (What a project, or a set of rules, is called: `test: { name: "convex" }`, `name: { label: "convex", color: "red" }`.)
      if (key === "name") return;
      if (ts.isStringLiteralLike(n.name) && PACKAGE.test(key) && !GLOB.test(key)) path(n.name, key);
      return visit(n.initializer);
    }
    if (ts.isStringLiteralLike(n)) return path(n, n.text);
    if (ts.isCallExpression(n) || ts.isNewExpression(n) || ts.isTemplateExpression(n) || ts.isBinaryExpression(n) || ts.isPropertyAccessExpression(n)) {
      const text = config.path(n);
      if (text !== undefined) return path(n, text);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  out.findings.sort((a, b) => a.line - b.line);
  return out;
}

/** A folder, or a module without its extension. (`_generated` may be in no commit.) */
const hasModule = (path: string): boolean => {
  const bare = path.replace(/\.[cm]?[jt]sx?$/, "");
  return /[/\\]_generated([/\\](api|dataModel|server))?$/.test(bare) || existsSync(path) || [".ts", ".tsx", ".js", ".jsx", ".mts", ".mjs"].some((e) => existsSync(bare + e));
};
