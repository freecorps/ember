// The app's env vars (#245): `convex.config.ts`'s `defineApp({ env: { ... } })` moves into `ember.config.ts`'s
// `defineApp({ env })`, and `import { env } from "./_generated/server"` keeps working (Ember's `_generated/server`
// exports a module-level `env` typed from it). Ember refuses, inside queries and mutations, a read of any var not
// listed in `defineApp({ publicEnv })`; Convex allowed them, so the vars the app reads there are listed, with a
// review finding for each: a secret read by a query reaches clients, and belongs in an action.

import ts from "typescript";
import type { Analysis, Finding } from "./analyze.ts";

/** What `convex.config.ts`'s `defineApp(...)` declares. */
export interface ConvexAppConfig {
  /** The text of `env`'s object literal, as written; null when `defineApp` declares no `env`. */
  env: string | null;
  /** Names `env` declares (its property names). */
  names: string[];
  /** Line of the `env` property (1-based). */
  line: number;
  /** Identifiers `env`'s validators use besides `v` (a helper of the file: not carried over). */
  foreign: string[];
  /** `app.use(...)` calls: Convex components, which still need a person. */
  uses: number;
  /** Of those, the ones whose argument is imported: the module, and the name they are installed as. */
  installed: Array<{ module: string; name: string }>;
  /**
   * `defineApp` may declare an `env` this reader cannot carry over (Prunae, #471): `env` given as a variable, a
   * shorthand or a computed value, a spread in its argument, or an argument that is not an object literal. A person
   * moves it.
   */
  unreadEnv: boolean;
}

/** `convex.config.ts`'s `defineApp({ env })` and components, from its text (no type information needed). */
export function readConvexAppConfig(fileName: string, text: string): ConvexAppConfig {
  const sf = ts.createSourceFile(fileName, text, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);
  const out: ConvexAppConfig = { env: null, names: [], line: 1, foreign: [], uses: 0, installed: [], unreadEnv: false };
  const imports = new Map<string, string>();
  for (const st of sf.statements) if (ts.isImportDeclaration(st) && st.importClause?.name) imports.set(st.importClause.name.text, (st.moduleSpecifier as ts.StringLiteral).text);
  const visit = (n: ts.Node): void => {
    if (ts.isCallExpression(n)) {
      const callee = n.expression;
      if (ts.isPropertyAccessExpression(callee) && callee.name.text === "use") {
        out.uses++;
        const local = n.arguments[0] && ts.isIdentifier(n.arguments[0]) ? n.arguments[0].text : undefined;
        const module = local && imports.get(local);
        const opts = n.arguments[1];
        const named = opts && ts.isObjectLiteralExpression(opts) ? opts.properties.find((p) => p.name?.getText(sf) === "name") : undefined;
        if (module) out.installed.push({ module, name: named && ts.isPropertyAssignment(named) && ts.isStringLiteralLike(named.initializer) ? named.initializer.text : "" });
      }
      if (ts.isIdentifier(callee) && callee.text === "defineApp" && out.env === null) {
        const arg = n.arguments[0];
        const isEnv = (p: ts.ObjectLiteralElementLike) => !!p.name && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) && p.name.text === "env";
        const env = arg && ts.isObjectLiteralExpression(arg) ? arg.properties.find(isEnv) : undefined;
        if (arg && (!ts.isObjectLiteralExpression(arg) || arg.properties.some((p) => ts.isSpreadAssignment(p) || (!!p.name && ts.isComputedPropertyName(p.name))))) out.unreadEnv = true;
        if (env && !(ts.isPropertyAssignment(env) && ts.isObjectLiteralExpression(env.initializer))) {
          out.unreadEnv = true;
          out.line = sf.getLineAndCharacterOfPosition(env.getStart(sf)).line + 1;
        }
        if (env && ts.isPropertyAssignment(env) && ts.isObjectLiteralExpression(env.initializer)) {
          const obj = env.initializer;
          if (obj.properties.some((p) => !ts.isPropertyAssignment(p) || !p.name || !(ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)))) out.unreadEnv = true;
          out.env = obj.getText(sf);
          out.line = sf.getLineAndCharacterOfPosition(env.getStart(sf)).line + 1;
          for (const p of obj.properties) {
            const name = p.name && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) ? p.name.text : null;
            if (name) out.names.push(name);
          }
          const foreign = new Set<string>();
          const refs = (x: ts.Node): void => {
            if (ts.isPropertyAccessExpression(x)) return refs(x.expression);
            if (ts.isPropertyAssignment(x)) return refs(x.initializer);
            if (ts.isIdentifier(x) && x.text !== "v" && x.text !== "undefined") foreign.add(x.text);
            ts.forEachChild(x, refs);
          };
          for (const p of obj.properties) refs(p);
          out.foreign = [...foreign].sort();
        }
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

/** `ember.config.ts` for the `env` of a Convex `defineApp`; `publicEnv`: the vars queries or mutations read. */
export function emberConfigFile(config: ConvexAppConfig, publicEnv: readonly string[], from: string): string {
  const list = publicEnv.length
    ? `  // Read by queries or mutations in the Convex code (\`ember migrate convex\`): Ember lets them read only these. Remove
  // any secret from this list (a query's result reaches clients) and read it in an action instead.
  publicEnv: [${publicEnv.map((n) => JSON.stringify(n)).join(", ")}],
`
    : "";
  return `// From ${from}'s defineApp({ env }) (\`ember migrate convex\`): the app's env vars, typed in ctx.env and in
// \`import { env } from "./_generated/server"\`, checked when read (EnvMissing). Install Ember components here too
// (\`defineApp({ env }).use(component, { config })\`).
import { defineApp, v } from "@freecorps/ember-server";

export default defineApp({
  env: ${config.env!.replace(/\n/g, "\n  ")},
${list}});
`;
}

/** One read of the module-level `env`: inside a query or mutation definition (`kind`), or elsewhere (null). */
export interface EnvRead {
  name: string;
  file: string;
  line: number;
  kind: "query" | "mutation" | null;
}

/**
 * Reads of the module-level `env` (`import { env } from "<...>/_generated/server"`, `env.NAME` or `env["NAME"]`), with
 * the query or mutation definition they are made in (`query({ handler })`, `internalMutation(...)`, custom builders
 * over them). Reads in helpers called from one are not followed.
 */
export function envReads(a: Analysis, files: Iterable<ts.SourceFile>): EnvRead[] {
  const out: EnvRead[] = [];
  for (const sf of files) {
    const visit = (n: ts.Node): void => {
      const access = ts.isPropertyAccessExpression(n) ? { target: n.expression, name: n.name.text } : ts.isElementAccessExpression(n) && ts.isStringLiteralLike(n.argumentExpression) ? { target: n.expression, name: n.argumentExpression.text } : null;
      if (access && ts.isIdentifier(access.target)) {
        const imp = a.importOf(access.target);
        if (imp?.name === "env" && /(^|\/)_generated\/server(\.js)?$/.test(imp.module)) {
          let kind: EnvRead["kind"] = null;
          for (let p: ts.Node | undefined = n.parent; p && !kind; p = p.parent) {
            if (!ts.isCallExpression(p)) continue;
            const k = a.builderKind(p.expression);
            if (k === "query" || k === "mutation") kind = k;
          }
          out.push({ name: access.name, file: a.rel(sf.fileName), line: sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1, kind });
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  return out;
}

/** Vars Convex provides to every deployment (its generated `Env`): Ember has none of them. */
export const CONVEX_PLATFORM_ENV = /^CONVEX_/;

/** Each read of a Convex platform var (`CONVEX_SITE_URL`...): a person picks the replacement. */
export function platformEnvFindings(reads: readonly EnvRead[]): Finding[] {
  return reads
    .filter((r) => CONVEX_PLATFORM_ENV.test(r.name))
    .map((r) => ({
      file: r.file,
      line: r.line,
      severity: "manual" as const,
      code: "convex-platform-env",
      message: `env.${r.name} is set by Convex on every deployment; Ember has no such var: declare one of your own in ember.config.ts's env (and \`ember env set\` it)${r.kind ? `, listed in publicEnv since a ${r.kind} reads it` : ""}, or derive it from the request in an HTTP action`,
    }));
}

/** The findings of the move: the generated file, foreign helpers, and each var a query or mutation reads. */
export function envFindings(config: ConvexAppConfig, from: string, reads: readonly EnvRead[]): Finding[] {
  const out: Finding[] = [
    { file: from, line: config.line, severity: "info", code: "app-env", message: `defineApp({ env }) (${config.names.length} vars) moved to ember.config.ts; \`import { env } from "./_generated/server"\` keeps working` },
  ];
  if (config.foreign.length) {
    out.push({ file: from, line: config.line, severity: "review", code: "app-env-helper", message: `env's validators use ${config.foreign.map((x) => `\`${x}\``).join(", ")}, defined in ${from}: copy ${config.foreign.length === 1 ? "it" : "them"} into ember.config.ts` });
  }
  const declared = new Set(config.names);
  for (const r of reads) {
    if (!r.kind || CONVEX_PLATFORM_ENV.test(r.name)) continue;
    out.push({
      file: r.file,
      line: r.line,
      severity: "review",
      code: "env-in-query",
      message: declared.has(r.name)
        ? `a ${r.kind} reads env.${r.name}: listed in ember.config.ts's publicEnv (Ember refuses other reads there: EnvNotPublic); if it is a secret, read it in an action instead`
        : `a ${r.kind} reads env.${r.name}, which defineApp({ env }) does not declare: Ember refuses that read (EnvNotPublic); declare it and list it in publicEnv, or read it in an action`,
    });
  }
  return out;
}
