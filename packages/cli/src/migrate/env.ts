// The app's env vars (#245): `convex.config.ts`'s `defineApp({ env: { ... } })` moves into `ember.config.ts`'s
// `defineApp({ env })`, and `import { env } from "./_generated/server"` keeps working (Ember's `_generated/server`
// exports a module-level `env` typed from it). Ember refuses, inside queries and mutations, a read of any var not
// listed in `defineApp({ publicEnv })`; Convex allowed them, so the vars the app reads there are listed, with a
// review finding for each: a secret read by a query reaches clients, and belongs in an action.

import ts from "typescript";
import { type Analysis, type Finding, type FnNode, isFnNode, keyOf, outerOf, skipOuter } from "./analyze.ts";
import { usesOf } from "./builders.ts";
import type { BuilderKind } from "./apis.ts";
import { reindent } from "./edits.ts";

export interface InstalledComponent {
  module: string;
  name: string | null;
  line: number;
  /** The keys of what `use` is given besides `name`; null: some cannot be read. */
  options: string[] | null;
  /** Whether it is a statement of its own on the app: `app.use(component)`, or in a chain of those. */
  isPlain: boolean;
}

/** What `convex.config.ts`'s `defineApp(...)` declares. */
export interface ConvexAppConfig {
  /** The text of `env`'s object literal, as written; null when `defineApp` declares no `env`. */
  env: string | null;
  /** Names `env` declares (its property names). */
  names: string[];
  /** Line of the `env` property (1-based). */
  line: number;
  /** Those of `names` whose validator is no `v.optional(…)`. */
  required: string[];
  /** Identifiers `env`'s validators use besides `v` (a helper of the file: not carried over). */
  foreign: string[];
  /** `app.use(...)` calls, and what else is done with the app: Convex components, which still need a person. */
  uses: number;
  /** Of those, the ones whose argument is imported: the module, and the name given in `use` ("": none; null: one that cannot be read here). */
  installed: InstalledComponent[];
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
  const out: ConvexAppConfig = { env: null, names: [], required: [], line: 1, foreign: [], uses: 0, installed: [], unreadEnv: false };
  const imports = new Map<string, string>();
  for (const st of sf.statements) {
    if (!ts.isImportDeclaration(st) || !st.importClause) continue;
    const module = (st.moduleSpecifier as ts.StringLiteral).text;
    const { name, namedBindings } = st.importClause;
    if (name) imports.set(name.text, module);
    if (namedBindings && ts.isNamedImports(namedBindings)) for (const s of namedBindings.elements) if (s.propertyName?.text === "default") imports.set(s.name.text, module);
  }
  const line = (n: ts.Node) => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;
  const held = constants(sf);
  const visit = (n: ts.Node): void => {
    if (ts.isCallExpression(n)) {
      const callee = n.expression;
      if (ts.isPropertyAccessExpression(callee) && callee.name.text === "use") {
        out.uses++;
        const component = n.arguments[0] && held(n.arguments[0]);
        const module = component && ts.isIdentifier(component) ? imports.get(component.text) : undefined;
        if (module) out.installed.push({ module, name: installedName(n.arguments[1], held), line: line(n), options: otherOptions(n.arguments[1], held), isPlain: isPlainUse(n, held) });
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
            const is = name && ts.isPropertyAssignment(p) ? skipOuter(p.initializer) : undefined;
            if (name && !(is && ts.isCallExpression(is) && ts.isPropertyAccessExpression(is.expression) && is.expression.name.text === "optional")) out.required.push(name);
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
  out.uses += otherUses(sf, held);
  return out;
}

/** How often the app is in anything but `app.use(...)`, a `const` of the file and the default export: `app["use"](x)`, `pools(app)`. */
function otherUses(sf: ts.SourceFile, held: (e: ts.Expression) => ts.Expression): number {
  /** `defineApp(…)`, or what a chain of `.use(…)` on it gives. */
  const isApp = (e: ts.Expression): boolean => {
    let x = held(e);
    while (ts.isCallExpression(x) && ts.isPropertyAccessExpression(x.expression)) x = held(x.expression.expression);
    return ts.isCallExpression(x) && ts.isIdentifier(x.expression) && x.expression.text === "defineApp";
  };
  const isKnown = (e: ts.Expression): boolean => {
    const x = outerOf(e);
    const p = x.parent;
    if (ts.isPropertyAccessExpression(p) && p.name.text === "use" && ts.isCallExpression(p.parent) && p.parent.expression === p) return isKnown(p.parent);
    if (ts.isVariableDeclaration(p)) return ts.isIdentifier(p.name) && !!(p.parent.flags & ts.NodeFlags.Const) && ts.isVariableStatement(p.parent.parent) && !p.parent.parent.modifiers?.length;
    return ts.isExpressionStatement(p) || ts.isExportAssignment(p) || (ts.isExportSpecifier(p) && p.name.text === "default");
  };
  let n = 0;
  const visit = (x: ts.Node): void => {
    if (ts.isImportDeclaration(x)) return;
    const isName = ts.isIdentifier(x) && !(ts.isPropertyAccessExpression(x.parent) && x.parent.name === x) && !(ts.isPropertyAssignment(x.parent) && x.parent.name === x) && !(ts.isVariableDeclaration(x.parent) && x.parent.name === x);
    if (isName && x.text === "defineApp") n += ts.isCallExpression(x.parent) && x.parent.expression === x && isKnown(x.parent) ? 0 : 1;
    else if (isName && isApp(x)) n += isKnown(x) ? 0 : 1;
    ts.forEachChild(x, visit);
  };
  visit(sf);
  return n;
}

/**
 * What an expression holds, through the file's own constants: the expression itself where it is not one of them. An
 * object may change through any other reference to it (an alias, an export, a write to it), so one held by a constant is
 * read only when the constant's one use is as an argument of `.use(…)`.
 */
function constants(sf: ts.SourceFile): (e: ts.Expression) => ts.Expression {
  const made = new Map<string, ts.Expression | null>();
  const uses = new Map<string, ts.Identifier[]>();
  /** The name of a property (`x.name`, `{ name: 1 }`), which is no use of a constant called the same. */
  const isKey = (n: ts.Identifier): boolean => (ts.isPropertyAccessExpression(n.parent) || ts.isPropertyAssignment(n.parent)) && n.parent.name === n;
  const visit = (n: ts.Node): void => {
    if ((ts.isVariableDeclaration(n) || ts.isParameter(n) || ts.isBindingElement(n)) && ts.isIdentifier(n.name)) {
      const init = ts.isVariableDeclaration(n) && n.parent.flags & ts.NodeFlags.Const ? n.initializer : undefined;
      made.set(n.name.text, init && !made.has(n.name.text) ? init : null);
    } else if (ts.isIdentifier(n) && !isKey(n)) uses.set(n.text, [...(uses.get(n.text) ?? []), n]);
    ts.forEachChild(n, visit);
  };
  visit(sf);
  /** `const o = {…}`, not exported, whose name appears once more: `app.use(component, o)`. */
  const onlyUsed = (init: ts.Expression, name: string): boolean => {
    const st = init.parent.parent?.parent;
    const [, use, more] = uses.get(name) ?? []; // (the first is the declaration's own name)
    const call = use?.parent;
    return !more && !!st && ts.isVariableStatement(st) && !st.modifiers?.length && !!call && ts.isCallExpression(call) && call.arguments.includes(use!) && ts.isPropertyAccessExpression(call.expression) && call.expression.name.text === "use";
  };
  return (e) => {
    let x = skipOuter(e);
    for (let i = 0; i < 10 && ts.isIdentifier(x); i++) {
      const init = made.get(x.text);
      if (!init) break;
      const value = skipOuter(init);
      if (ts.isObjectLiteralExpression(value) && !onlyUsed(init, x.text)) break;
      x = value;
    }
    return x;
  };
}

/** The `name` of `app.use(component, { name })`: "" when there is none, null when it cannot be read. */
function installedName(options: ts.Expression | undefined, held: (e: ts.Expression) => ts.Expression): string | null {
  if (!options) return "";
  const o = held(options);
  if (!ts.isObjectLiteralExpression(o)) return null;
  // The last one wins, and a spread or a computed key may be it.
  for (const p of [...o.properties].reverse()) {
    const key = keyOf(p.name);
    if (key === undefined) return null;
    if (key !== "name") continue;
    const value = ts.isPropertyAssignment(p) ? held(p.initializer) : ts.isShorthandPropertyAssignment(p) ? held(p.name) : undefined;
    return value && ts.isStringLiteralLike(value) ? value.text : null;
  }
  return "";
}

/** The keys of `app.use(component, { … })` besides `name`. */
function otherOptions(options: ts.Expression | undefined, held: (e: ts.Expression) => ts.Expression): string[] | null {
  const o = options && held(options);
  if (!o) return [];
  if (!ts.isObjectLiteralExpression(o)) return null;
  const keys = o.properties.map((p) => (ts.isSpreadAssignment(p) ? undefined : keyOf(p.name)));
  return keys.every((k) => k !== undefined) ? keys.filter((k) => k !== "name") : null;
}
/** `app.use(…);`, `export default defineApp().use(…).use(…)`: run once, whatever happens, on the app itself. */
function isPlainUse(use: ts.CallExpression, held: (e: ts.Expression) => ts.Expression): boolean {
  let on: ts.Expression = use;
  while (ts.isCallExpression(on) && ts.isPropertyAccessExpression(on.expression) && on.expression.name.text === "use") on = held(on.expression.expression);
  if (!ts.isCallExpression(on) || !ts.isIdentifier(on.expression) || on.expression.text !== "defineApp") return false;
  let at: ts.Node = use;
  while (ts.isCallExpression(at) || ts.isPropertyAccessExpression(at) || ts.isParenthesizedExpression(at) || ts.isVariableDeclaration(at) || ts.isVariableDeclarationList(at)) at = at.parent;
  return (ts.isExpressionStatement(at) || ts.isExportAssignment(at) || ts.isVariableStatement(at)) && ts.isSourceFile(at.parent);
}

/** A component of the app's `ember.config.ts`: `import { [export] } from [module]`, installed as `name` ("": its own). */
export interface EmberInstall {
  module: string;
  export: string;
  name: string;
}

/** Whether an `ember.config.ts` has `storage: { [rule]: … }`, or `limits`, in its `defineApp({ … })`, written there. */
export const hasStorageRule = (text: string, rule: string): boolean => hasSetting(text, "storage", rule);
export function hasSetting(text: string, name: string, rule?: string): boolean {
  const property = (o: ts.Expression | undefined, name: string) =>
    o && ts.isObjectLiteralExpression(o) ? o.properties.find((p) => p.name && (ts.isIdentifier(p.name) || ts.isStringLiteralLike(p.name)) && p.name.text === name) : undefined;
  let found = false;
  const visit = (n: ts.Node): void => {
    if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === "defineApp") {
      const at = property(n.arguments[0], name);
      if (at && (rule === undefined || (ts.isPropertyAssignment(at) && property(at.initializer, rule)))) found = true;
    }
    ts.forEachChild(n, visit);
  };
  visit(ts.createSourceFile("ember.config.ts", text, ts.ScriptTarget.ES2022, false, ts.ScriptKind.TS));
  return found;
}

/** What `ember.config.ts` has of the app. */
export interface EmberConfigParts {
  /** Convex's `convex.config.ts`, with its `defineApp`: its `env`, and its components that Ember has. */
  own?: { file: string; config: ConvexAppConfig; installs: readonly EmberInstall[] };
  /** The declared vars that queries or mutations read. */
  publicEnv?: readonly string[];
  /** The app stores files. */
  files?: boolean;
}

const FILE_RULES = `  // Files as in Convex. "unique": each file that is stored has an id of its own, also when the bytes are there already (they
  // are kept once). "keep": a file stays until \`ctx.storage.delete\`. Without it, one that no \`v.file()\` field names is
  // deleted after 24 hours. "allow": \`ctx.storage.delete\` deletes a file that a \`v.file()\` field names too. Without it, it throws.
  storage: { fileIds: "unique", unreferenced: "keep", deleteInUse: "allow" },
`;

/**
 * What a transaction of Convex may read and write (docs.convex.dev, Limits, 2026-12: 32,000 documents scanned, 16,000 written, 16 MiB of each,
 * which is Ember's default). `rowsRead`, `rowsWritten` and `triggerRuns` are Ember's own: as high as the documents need, up to `MAX_LIMITS`.
 */
const LIMITS = `  // What one query or mutation may read and write, as in Convex: 32,000 documents read, and 16,000 written. A document that is read
  // takes one or two rows and more, one that is written takes one for itself and one for each index, so 65,536 rows are 16,000 documents of
  // a table with three indexes. \`triggerRuns\` is five for each of those. (The last two are as high as Ember allows.)
  limits: { documentsRead: 32_000, rowsRead: 128_000, rowsWritten: 65_536, triggerRuns: 80_000 },
`;

/** `ember.config.ts` for a Convex app. */
export function emberConfigFile({ own, publicEnv = [], files = false }: EmberConfigParts): string {
  const { file: from, installs = [] } = own ?? {};
  const env = own?.config.env ?? null;
  const names = new Map<string, string[]>();
  for (const i of installs) names.set(i.module, [...new Set([...(names.get(i.module) ?? []), i.export])]);
  const imports = [...names].map(([m, all]) => `import { ${all.join(", ")} } from ${JSON.stringify(m)};\n`).join("");
  const uses = installs.map((i) => `.use(${i.export}${i.name ? `, { name: ${JSON.stringify(i.name)} }` : ""})`);
  const chain = uses.length > 1 ? uses.map((u) => `\n  ${u}`).join("") : uses.join("");
  if (env === null) {
    return `// ${installs.length ? `From ${from} (\`ember migrate convex\`): the app's components.` : "The app's settings (`ember migrate convex`)."}
import { defineApp } from "@freecorps/ember-server";
${imports}
export default defineApp({
${LIMITS}${files ? FILE_RULES : ""}})${chain};
`;
  }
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
${imports}
export default defineApp({
  env: ${reindent(env, 2)},
${list}${LIMITS}${files ? FILE_RULES : ""}})${chain};
`;
}

/** One read of the module-level `env`: by a query or a mutation (`kind`), or by neither (null). `by`: the helper that a query or a mutation calls for it. */
export interface EnvRead {
  name: string;
  file: string;
  line: number;
  kind: "query" | "mutation" | null;
  by?: string;
  /** The code there goes on without the var: `env.NAME ?? ""`, `env.NAME?.trim()`, `if (!env.NAME)`. */
  optional?: boolean;
}

/**
 * Reads of the module-level `env` (`import { env } from "<...>/_generated/server"`, `env.NAME`, `env["NAME"]` or `const { NAME } = env`), with
 * the query or mutation they are made in: its definition (`query({ handler })`, `internalMutation(...)`, custom builders
 * over them, and what makes these), or a function that such a definition names, through any number of others.
 */
export function envReads(a: Analysis, files: Iterable<ts.SourceFile>): EnvRead[] {
  const out: EnvRead[] = [];
  const kindOf = (n: ts.Node): Pick<EnvRead, "kind" | "by"> => {
    // (A function that a query names is asked where it is named, and so on: `at` grows as they are found.)
    const at: Array<{ n: ts.Node; by?: string }> = [{ n }];
    const seen = new Set<FnNode>();
    for (const { n, by } of at) {
      const around: FnNode[] = [];
      let k: BuilderKind | undefined;
      for (let p: ts.Node | undefined = n.parent; p && !k; p = p.parent) {
        if (isFnNode(p)) around.push(p);
        if (ts.isCallExpression(p)) k = a.builderKind(p.expression) ?? a.builderKind(p);
      }
      if (k === "query" || k === "mutation") return { kind: k, ...(by && { by }) };
      if (!k) for (const f of around) if (!seen.has(f)) seen.add(f), at.push(...(a.refsTo(f) ?? []).map((r) => ({ n: r, by: by ?? a.nameOf(f) })));
    }
    return { kind: null };
  };
  for (const sf of files) {
    const visit = (n: ts.Node): void => {
      const access = accessOf(n);
      if (access && ts.isIdentifier(access.target)) {
        const imp = a.importOf(access.target);
        if (imp?.name === "env" && /(^|\/)_generated\/server(\.js)?$/.test(imp.module)) {
          out.push({ name: access.name, file: a.name(sf.fileName), line: sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1, ...kindOf(n), ...(isOptional(a, n) && { optional: true }) });
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  return out;
}

/** `env.NAME`, `env["NAME"]`, and the `NAME` of `const { NAME } = env`: the name, and what it is read of. */
function accessOf(n: ts.Node): { target: ts.Expression; name: string } | undefined {
  if (ts.isPropertyAccessExpression(n)) return { target: skipOuter(n.expression), name: n.name.text };
  if (ts.isElementAccessExpression(n)) return ts.isStringLiteralLike(n.argumentExpression) ? { target: skipOuter(n.expression), name: n.argumentExpression.text } : undefined;
  if (!ts.isBindingElement(n) || n.dotDotDotToken || !ts.isVariableDeclaration(n.parent.parent) || !n.parent.parent.initializer) return undefined;
  const name = keyOf(n.propertyName ?? n.name);
  return name === undefined ? undefined : { target: skipOuter(n.parent.parent.initializer), name };
}
const EQUALS = new Set([ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.EqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsToken]);
const EITHER = new Set([ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.AmpersandAmpersandToken]);
/** Whether the code at `n` has something for the case that it is not there. A name that is given it is followed. */
function isOptional(a: Analysis, n: ts.Node, depth = 0): boolean {
  const named = (name: ts.BindingName) => depth < 5 && ts.isIdentifier(name) && !!usesOf(a, name)?.some((u) => isOptional(a, u, depth + 1));
  if (ts.isBindingElement(n)) return !!n.initializer || named(n.name);
  const x = outerOf(n) as ts.Expression;
  const p = x.parent;
  if ((ts.isPropertyAccessExpression(p) || ts.isElementAccessExpression(p) || ts.isCallExpression(p)) && p.expression === x) return !!p.questionDotToken;
  if (ts.isCallExpression(p)) return ts.isIdentifier(p.expression) && p.expression.text === "Boolean";
  if (ts.isPrefixUnaryExpression(p)) return p.operator === ts.SyntaxKind.ExclamationToken;
  if (ts.isTypeOfExpression(p) || ts.isIfStatement(p) || ts.isWhileStatement(p)) return true;
  if (ts.isConditionalExpression(p)) return p.condition === x || isOptional(a, p, depth + 1);
  if (ts.isBinaryExpression(p)) {
    if (EITHER.has(p.operatorToken.kind)) return p.left === x || isOptional(a, p, depth + 1);
    const other = skipOuter(p.left === x ? p.right : p.left);
    return EQUALS.has(p.operatorToken.kind) && ((ts.isIdentifier(other) && other.text === "undefined") || other.kind === ts.SyntaxKind.NullKeyword || (ts.isStringLiteralLike(other) && !other.text) || ts.isVoidExpression(other));
  }
  return ts.isVariableDeclaration(p) && p.initializer === x && named(p.name);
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
  for (const name of config.required) {
    const [r, ...others] = reads.filter((x) => x.optional && x.name === name);
    if (r) out.push({ file: r.file, line: r.line, severity: "review", code: "env-optional", message: `env.${name} is declared as one that is always set, and the code here goes on without it${others.length ? ` (also ${others.slice(0, 5).map((o) => `${o.file}:${o.line}`).join(", ")}${others.length > 5 ? ", …" : ""})` : ""}. On Convex a deploy without it is refused. On Ember the read throws \`EnvMissing\` where it is not set: make it \`v.optional(…)\` in ember.config.ts, or set it in every environment` });
  }
  for (const r of reads) {
    if (!r.kind || CONVEX_PLATFORM_ENV.test(r.name)) continue;
    const what = `a ${r.kind} reads env.${r.name}${r.by ? ` through \`${r.by}\`` : ""}`;
    out.push({
      file: r.file,
      line: r.line,
      severity: "review",
      code: "env-in-query",
      message: declared.has(r.name)
        ? `${what}: listed in ember.config.ts's publicEnv (Ember refuses other reads there: EnvNotPublic); if it is a secret, read it in an action instead`
        : `${what}, which defineApp({ env }) does not declare: Ember refuses that read (EnvNotPublic); declare it and list it in publicEnv, or read it in an action`,
    });
  }
  return out;
}
