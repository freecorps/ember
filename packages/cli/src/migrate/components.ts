// Local Convex components (#238 item 2): a folder of the functions directory with a `convex.config.ts` of its own is
// a component (`defineComponent`), with its own schema and functions the app reaches through `components.<name>.*`.
// The codemod does not convert it (its tables and functions are not the app's): the folder is skipped and reported
// once, and every app reference to one of its functions is reported with its target (the function, its kind, file
// and line), so a human can move a query into an app helper or port the component as an Ember component.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import type { Analysis, Finding } from "./analyze.ts";
import { BUILDERS } from "./apis.ts";

export interface LocalComponent {
  /** The folder, relative to the functions directory (`counter`, `components/rate`). */
  dir: string;
  /** Its `convex.config.ts`. */
  config: string;
  /** The name the app reaches it by (`components.<name>`). */
  name: string;
  /** Its files (relative to the functions directory). */
  files: string[];
}

const CONFIG = /(^|\/)convex\.config\.(ts|js)$/;
const parse = (src: string, f: string) => ts.createSourceFile(f, readFileSync(join(src, f), "utf8"), ts.ScriptTarget.Latest, true);
const dirOf = (f: string) => f.slice(0, f.lastIndexOf("/"));

/**
 * The local components among `all` (paths relative to `src`): every folder below the root holding a
 * `convex.config.*` (a component nested in another belongs to the outer one). Its name is the `name` the root
 * config's `app.use(x, { name })` gives it, else its `defineComponent("name")`, else the folder's name.
 */
export function findLocalComponents(src: string, all: string[]): LocalComponent[] {
  const dirs = all
    .filter((f) => CONFIG.test(f) && f.includes("/"))
    .map(dirOf)
    .sort((a, b) => a.length - b.length);
  const outer = dirs.filter((d, i) => !dirs.slice(0, i).some((o) => d.startsWith(`${o}/`)));
  if (!outer.length) return [];
  const renamed = new Map<string, string>();
  const root = all.find((f) => CONFIG.test(f) && !f.includes("/"));
  if (root) {
    const sf = parse(src, root);
    const imports = new Map<string, string>();
    for (const st of sf.statements) {
      if (ts.isImportDeclaration(st) && st.importClause?.name) imports.set(st.importClause.name.text, (st.moduleSpecifier as ts.StringLiteral).text);
    }
    const visit = (n: ts.Node): void => {
      if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === "use" && n.arguments[0] && ts.isIdentifier(n.arguments[0])) {
        const m = imports.get(n.arguments[0].text)?.replace(/^\.\//, "").replace(/\/convex\.config(\.(ts|js))?$/, "");
        const opts = n.arguments[1];
        if (m && opts && ts.isObjectLiteralExpression(opts)) {
          for (const p of opts.properties) {
            if (ts.isPropertyAssignment(p) && ts.isIdentifier(p.name) && p.name.text === "name" && ts.isStringLiteralLike(p.initializer)) renamed.set(m, p.initializer.text);
          }
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  return outer.map((dir) => {
    const config = all.find((f) => CONFIG.test(f) && dirOf(f) === dir)!;
    let declared: string | undefined;
    const visit = (n: ts.Node): void => {
      if (!declared && ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === "defineComponent" && n.arguments[0] && ts.isStringLiteralLike(n.arguments[0])) declared = n.arguments[0].text;
      ts.forEachChild(n, visit);
    };
    visit(parse(src, config));
    const name = renamed.get(dir) ?? declared ?? dir.slice(dir.lastIndexOf("/") + 1);
    return { dir, config, name, files: all.filter((f) => f.startsWith(`${dir}/`)) };
  });
}

/** `export const fn = query(...)` (any builder) in a component module: its kind and line. */
function exportOf(src: string, file: string, fn: string): { kind: string; line: number } | undefined {
  const sf = parse(src, file);
  for (const st of sf.statements) {
    if (!ts.isVariableStatement(st) || !st.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword)) continue;
    for (const d of st.declarationList.declarations) {
      if (!ts.isIdentifier(d.name) || d.name.text !== fn || !d.initializer) continue;
      const init = d.initializer;
      const callee = ts.isCallExpression(init) ? init.expression : undefined;
      const builder = callee && ts.isIdentifier(callee) ? callee.text : callee && ts.isPropertyAccessExpression(callee) ? callee.name.text : undefined;
      const kind = (builder && BUILDERS[builder]) ?? "function";
      return { kind: builder?.startsWith("internal") ? `internal ${kind}` : kind, line: sf.getLineAndCharacterOfPosition(d.getStart(sf)).line + 1 };
    }
  }
  return undefined;
}

const CONTRACT = 'docs/design/contracts.md "Components"';

/**
 * The findings for the local components: one manual finding per component (at its config), and one review finding
 * per app reference to it (`components.<name>.<module>.<fn>`), naming the function it reaches and where to take it.
 */
export function componentFindings(a: Analysis, src: string, all: string[], comps: LocalComponent[]): Finding[] {
  if (!comps.length) return [];
  const byName = new Map(comps.map((c) => [c.name, c]));
  const calls = new Map<LocalComponent, Finding[]>();
  for (const sf of a.program.getSourceFiles()) {
    if (!a.files.has(sf.fileName) || !sf.text.includes("components")) continue;
    const visit = (n: ts.Node): void => {
      // The outermost access of a chain on `components` (imported from _generated/api or _generated/server).
      if (ts.isPropertyAccessExpression(n) && !(ts.isPropertyAccessExpression(n.parent) && n.parent.expression === n)) {
        const segs: string[] = [];
        let e: ts.Expression = n;
        while (ts.isPropertyAccessExpression(e)) {
          segs.unshift(e.name.text);
          e = e.expression;
        }
        const imp = ts.isIdentifier(e) ? a.importOf(e) : undefined;
        const comp = imp && imp.name === "components" && /(^|\/)_generated\/(api|server)(\.js)?$/.test(imp.module) ? byName.get(segs[0]!) : undefined;
        if (comp) {
          const ref = `\`components.${segs.join(".")}\``;
          let message: string;
          if (segs.length < 3) message = `${ref} hands the local component \`${comp.name}\` (${comp.dir}/) to other code, which is not converted: port \`${comp.name}\` as an Ember component (defineComponent, ${CONTRACT})`;
          else {
            const fn = segs[segs.length - 1]!;
            const mod = segs.slice(1, -1).join("/");
            const file = all.find((f) => f === `${comp.dir}/${mod}.ts` || f === `${comp.dir}/${mod}.js`);
            const target = file ? exportOf(src, file, fn) : undefined;
            if (!file || !target) message = `${ref} names a function of the local component \`${comp.name}\` that was not found in ${comp.dir}/ (it is not converted): port \`${comp.name}\` as an Ember component (defineComponent, ${CONTRACT})`;
            else if (target.kind.endsWith("query")) message = `${ref} reads \`${fn}\`, a ${target.kind} of the local component \`${comp.name}\` (${file}:${target.line}), which is not converted: move it into an app helper (a synchronous function over ctx.db, with its tables in ember/schema.ts) and call that instead, or port \`${comp.name}\` as an Ember component (defineComponent, ${CONTRACT})`;
            else message = `${ref} calls \`${fn}\`, a ${target.kind} of the local component \`${comp.name}\` (${file}:${target.line}), which is not converted: port \`${comp.name}\` as an Ember component (defineComponent, ${CONTRACT}), or move the function and its tables into the app`;
          }
          const f: Finding = { file: a.rel(sf.fileName), line: a.line(n), severity: "review", code: "component-call", message };
          calls.set(comp, [...(calls.get(comp) ?? []), f]);
          return;
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  const out: Finding[] = [];
  for (const c of comps) {
    const sites = calls.get(c) ?? [];
    out.push({
      file: c.config,
      line: 1,
      severity: "manual",
      code: "local-component",
      message: `local Convex component \`${c.name}\` (${c.dir}/, ${c.files.length} files): not converted (its schema and functions are its own). ${sites.length === 1 ? "1 reference in the app names it" : `${sites.length} references in the app name it`} (component-call). Port it as an Ember component (defineComponent, ${CONTRACT}), or move its tables into ember/schema.ts and its functions into the app (its queries become plain helpers)`,
    });
    out.push(...sites);
  }
  return out;
}
