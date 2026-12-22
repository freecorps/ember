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
const AUTH_INDEX_HINT = "its indexes: `ember.replicate.<model>.indexes` in ember/auth.config.ts";
/** The two uses of Better Auth's tables with no automatic target (#238). */
export const VERIFICATION_TARGET = 'that table belongs to Better Auth in Ember, and what it holds is secret, so codes of the app\'s own go in a table of the app: `codes: defineTable({ identifier: v.string(), value: v.string(), expiresAt: v.number() }).index("by_identifier", ["identifier"])` in ember/schema.ts, written and checked in a mutation';
export const PROVIDER_TOKEN_TARGET = "a provider's tokens never leave the Auth Durable Object, so no read of Ember's answers one, `ctx.authAdmin` included. The client asks Better Auth for it (`authClient.getAccessToken({ providerId })`, which also refreshes it) and passes it to the action that calls the provider";

/** What better-auth.ts says of the local component that is Better Auth's (docs/migrate-from-convex.md "Better Auth"). */
export interface AuthComponent {
  local: LocalComponent | undefined;
  /** A reference better-auth.ts converts or reports itself (`components.betterAuth.adapter.findOne`). */
  handled(n: ts.Node): boolean;
  /** Files of the folder the output keeps or that are converted as the app's. */
  kept(file: string): boolean;
}

/** Functions of its own in a Better Auth local install: what is not the adapter, the schema or the static `auth`. */
function ownFunctions(src: string, c: LocalComponent): string[] {
  const out: string[] = [];
  for (const f of c.files) {
    if (!/\.(ts|js)$/.test(f) || f === c.config || /(^|\/)(schema|generatedSchema|adapter)\.(ts|js)$/.test(f)) continue;
    const sf = parse(src, f);
    for (const st of sf.statements) {
      if (!ts.isVariableStatement(st)) continue;
      for (const d of st.declarationList.declarations) {
        const call = d.initializer && ts.isCallExpression(d.initializer) ? d.initializer.expression : undefined;
        if (call && ts.isIdentifier(call) && BUILDERS[call.text] && ts.isIdentifier(d.name)) out.push(`${d.name.text} (${f}:${sf.getLineAndCharacterOfPosition(d.getStart(sf)).line + 1})`);
      }
    }
  }
  return out;
}

/** What a function of a Better Auth local install touches that has a finding of its own kind. */
function authKind(src: string, file: string, line: number): "auth-verification-codes" | "auth-provider-token" | undefined {
  const sf = parse(src, file);
  const st = sf.statements.find((s) => sf.getLineAndCharacterOfPosition(s.getStart(sf)).line + 1 <= line && sf.getLineAndCharacterOfPosition(s.end).line + 1 >= line);
  const text = st?.getText(sf) ?? "";
  if (/["'`]verification["'`]/.test(text)) return "auth-verification-codes";
  return /["'`]account["'`]/.test(text) && /\b(accessToken|refreshToken|idToken)\b/.test(text) ? "auth-provider-token" : undefined;
}

/**
 * The findings for the local components: one manual finding per component (at its config), and one review finding
 * per app reference to it (`components.<name>.<module>.<fn>`), naming the function it reaches and where to take it.
 */
export function componentFindings(a: Analysis, src: string, all: string[], comps: LocalComponent[], auth?: AuthComponent): Finding[] {
  if (!comps.length) return [];
  const byName = new Map(comps.map((c) => [c.name, c]));
  const calls = new Map<LocalComponent, Finding[]>();
  for (const sf of a.program.getSourceFiles()) {
    if (!a.files.has(sf.fileName) || !sf.text.includes("components")) continue;
    const visit = (n: ts.Node): void => {
      // The outermost access of a chain on `components` (imported from _generated/api or _generated/server).
      if (auth?.handled(n)) return;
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
          let kind: Pick<Finding, "severity" | "code"> = { severity: "review", code: "component-call" };
          if (comp === auth?.local) {
            // The export it names, or the one it goes through (`auth.auth.api.signUpEmail`).
            let at = segs.length;
            let file: string | undefined;
            let target: ReturnType<typeof exportOf>;
            while (!target && --at >= 2) {
              const mod = `${comp.dir}/${segs.slice(1, at).join("/")}`;
              file = all.find((f) => f === `${mod}.ts` || f === `${mod}.js`);
              target = file ? exportOf(src, file, segs[at]!) : undefined;
            }
            const fn = segs[at]!;
            const beyond = target ? segs.slice(at + 1) : [];
            const own = file && target ? authKind(src, file, target.line) : undefined;
            const api = !own && segs.slice(target ? at + 1 : 2).includes("api");
            if (own || api || !target || beyond.length) kind = { severity: "manual", code: own ?? (api ? "auth-api" : "component-call") };
            const what = !target
              ? `${ref} reaches into Better Auth's component, at something its folder (${comp.dir}/) does not export by that name`
              : beyond.length
                ? `${ref} reaches through \`${fn}\` of Better Auth's component (${file}:${target.line})`
                : `${ref} calls \`${fn}\`, a ${target.kind} the app added to Better Auth's component (${file}:${target.line})`;
            if (api) message = `${what}, to Better Auth's server API, which runs in the Auth Durable Object: read and write its rows from an action with \`ctx.authAdmin.<model>\`, or call the endpoint from the client (\`authClient\`)`;
            else message =
              own === "auth-verification-codes"
                ? `${what}, which keeps codes in Better Auth's \`verification\` table: ${VERIFICATION_TARGET}`
                : own === "auth-provider-token"
                  ? `${what}, which reads a provider's token from \`account\`: ${PROVIDER_TOKEN_TARGET}`
                  : `${what}, which is not converted: its tables are Better Auth's own in Ember. Read them with \`ctx.db.query("auth:<model>")\` in the organization's shard (${AUTH_INDEX_HINT}), write them with \`ctx.authCommands.<model>\`, or do either in an action with \`ctx.authAdmin.<model>\``;
          } else if (segs.length < 3) message = `${ref} hands the local component \`${comp.name}\` (${comp.dir}/) to other code, which is not converted: port \`${comp.name}\` as an Ember component (defineComponent, ${CONTRACT})`;
          else {
            const fn = segs[segs.length - 1]!;
            const mod = segs.slice(1, -1).join("/");
            const file = all.find((f) => f === `${comp.dir}/${mod}.ts` || f === `${comp.dir}/${mod}.js`);
            const target = file ? exportOf(src, file, fn) : undefined;
            if (!file || !target) message = `${ref} names a function of the local component \`${comp.name}\` that was not found in ${comp.dir}/ (it is not converted): port \`${comp.name}\` as an Ember component (defineComponent, ${CONTRACT})`;
            else if (target.kind.endsWith("query")) message = `${ref} reads \`${fn}\`, a ${target.kind} of the local component \`${comp.name}\` (${file}:${target.line}), which is not converted: move it into an app helper (a synchronous function over ctx.db, with its tables in ember/schema.ts) and call that instead, or port \`${comp.name}\` as an Ember component (defineComponent, ${CONTRACT})`;
            else message = `${ref} calls \`${fn}\`, a ${target.kind} of the local component \`${comp.name}\` (${file}:${target.line}), which is not converted: port \`${comp.name}\` as an Ember component (defineComponent, ${CONTRACT}), or move the function and its tables into the app`;
          }
          const f: Finding = { file: a.rel(sf.fileName), line: a.line(n), ...kind, message };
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
    if (c === auth?.local) {
      const own = ownFunctions(src, c).filter((f) => !auth.kept(f.slice(f.indexOf("(") + 1, f.lastIndexOf(":"))));
      out.push(
        own.length
          ? { file: c.config, line: 1, severity: "manual", code: "local-component", message: `\`${c.name}\` (${c.dir}/) is Better Auth's local component: Ember has its tables and its adapter, so the folder is left out, with ${own.length === 1 ? "a function" : `${own.length} functions`} of the app's own to port: ${own.slice(0, 8).join(", ")}${own.length > 8 ? ", …" : ""}. A read becomes an app helper over \`ctx.db.query("auth:<model>")\` (${AUTH_INDEX_HINT}), a write \`ctx.authCommands.<model>\`, and either \`ctx.authAdmin.<model>\` in an action` }
          : { file: c.config, line: 1, severity: "info", code: "local-component", message: `\`${c.name}\` (${c.dir}/) is Better Auth's local component: left out, since Ember has its tables (from ember/auth.config.ts) and its adapter` },
        ...sites,
      );
      continue;
    }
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
