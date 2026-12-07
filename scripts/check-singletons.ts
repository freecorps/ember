// `bun run lint:singletons` (PLAN D16, #221): every stub of a singleton Durable Object (`global:main`, System, Auth)
// in packages/*/src is made by the helpers that count its RPCs: `singletonStub` / `shardStub` in
// packages/runtime/src/stubs.ts, and `authStub` in packages/auth/src/stub.ts (through the runtime's hook). The files
// are parsed with the TypeScript compiler (comments, strings and template literals are never mistaken for code), and
// the check fails on
//   - a Durable Object id or stub by name or by id string anywhere but NAMED_ID_FILES: `idFromName(…)`,
//     `getByName(…)`, `idFromString(…)`, in any call form (`ns.x(…)`, `ns?.x(…)`, `ns["x"](…)`). A singleton goes
//     through the helpers; another named Durable Object needs a reviewed NAMED_ID_FILES entry;
//   - any read of the `SHARD`, `SYSTEM` or `AUTH` binding outside the helpers (`env.SYSTEM`, `env?.AUTH`,
//     `env["SHARD"]`, `const { SYSTEM } = env`): aliasing the namespace (`const ns = env.SYSTEM`) is caught where it is
//     read. The binding names are configurable for auth (`binding`), and stay a string the helpers resolve;
//   - `shardStub(…, REPLICATED_SOURCE)` or `shardStub(…, "global:main")` outside stubs.ts (use `singletonStub(env,
//     "global", manifest)`). Literal names only: a variable that resolves to `global:main` is not caught here (the
//     runtime's own `shardStub` counts it; the public, uncounted one must not be given a singleton name);
//   - `nativeShardStub` (the uncounted helper `@freecorps/ember-runtime` exports as `shardStub`, for app code) named
//     anywhere but stubs.ts and the runtime's index.ts;
//   - a name of the shard catalog's directory objects (#218, catalog C1, W24) outside DIR_FILES: `DIR_ROOT`, a
//     `dirName(…)` call, or a string or template literal starting with `_dir:`. They are reached only through
//     `dirStub(env, b)` and `rootStub(env)` (stubs.ts: `idFromName`, never a location hint, the root counted under
//     `root`); a `shardStub(…, DIR_ROOT)` would escape both;
// and checks that `SHARD_ENTRY_POINTS` (packages/runtime/src/shard.ts) lists exactly the Shard's public methods (RPC
// exposes every one that is not `private`/`#private`/`static`; a computed string-literal name, `["query"]()`, counts
// as its text), so each one runs in a counting scope; a public function-valued field (an arrow property) is refused:
// it lives on the instance, where `scopeEntryPoints` cannot wrap it; so is a public member whose computed name is not
// a literal (`[name]()`): its RPC name cannot be checked.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript";

export interface Violation {
  file: string;
  line: number;
  message: string;
}

/** Files allowed to make Durable Object ids by name or id string: the counting helpers. */
export const NAMED_ID_FILES: Record<string, string> = {
  "packages/runtime/src/stubs.ts": "shardStub / singletonStub: the runtime's counting helpers; dirStub / rootStub / isDirectoryId: the shard catalog's buckets `_dir:<b>` and its root `_dir:root` (#218, rootStub counted under `root`)",
  "packages/auth/src/stub.ts": "authStub: the Auth DO's stub, through the runtime's counting hook",
};
/** Files allowed to read the SHARD / SYSTEM / AUTH bindings: the helpers. */
export const BINDING_FILES: Record<string, string> = {
  "packages/runtime/src/stubs.ts": "the runtime's stub helpers (shardStub, singletonStub, hasSystemBinding)",
};
const STUBS_FILE = "packages/runtime/src/stubs.ts";
/** Files that may name `nativeShardStub`: where it is defined, and the entry point that exports it as `shardStub`. */
const NATIVE_STUB_FILES = new Set([STUBS_FILE, "packages/runtime/src/index.ts"]);
export const SHARD_FILE = "packages/runtime/src/shard.ts";
/** Files that may name the shard catalog's directory objects (`_dir:root`, `_dir:<b>`). */
export const DIR_FILES: Record<string, string> = {
  [STUBS_FILE]: "dirStub / rootStub / isDirectoryId: the only stubs of the directory objects",
  "packages/runtime/src/directory.ts": "defines DIR_ROOT and dirName and reads a role from a name; it never makes a stub (no binding)",
};
const DIR_HELPERS = "the shard catalog's directory objects are reached only through dirStub(env, b) / rootStub(env) (packages/runtime/src/stubs.ts: no location hint, the root counted)";

const ID_METHODS = new Set(["idFromName", "getByName", "idFromString"]);
/**
 * A file that mentions none of these cannot break a rule (checkRepo skips parsing it). `ShardStub` covers
 * `nativeShardStub`; `\\u` and `\\x` keep files with escaped names (`\\u0053YSTEM`, `"\\x53YSTEM"`). Every name a
 * rule looks at must match: the test checks one snippet per rule.
 */
export const MENTIONS = /idFromName|getByName|idFromString|SHARD|SYSTEM|AUTH|shardStub|ShardStub|_dir:|DIR_ROOT|dirName|\\[ux]/;
const BINDINGS = new Set(["SHARD", "SYSTEM", "AUTH"]);
/** Arguments that name a singleton instance: the message then points at the helper to use. */
const SINGLETON_ARG = /^(["'`](system|auth|global:main)["'`]|REPLICATED_SOURCE|.*\binstance\b.*)$/;
/** Arguments that name a directory object (the message then points at dirStub / rootStub). */
const DIR_ARG = /["'`]_dir:|\bDIR_ROOT\b|\bdirName\s*\(/;

function parse(path: string, text: string): ts.SourceFile {
  const kind = path.endsWith(".tsx") ? ts.ScriptKind.TSX : path.endsWith(".js") || path.endsWith(".mjs") ? ts.ScriptKind.JS : ts.ScriptKind.TS;
  return ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, kind);
}

/** The property name of `a.b`, `a?.b` or `a["b"]` (a string literal key), else null. */
function accessedName(node: ts.Node): string | null {
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  if (ts.isElementAccessExpression(node) && (ts.isStringLiteral(node.argumentExpression) || ts.isNoSubstitutionTemplateLiteral(node.argumentExpression))) return node.argumentExpression.text;
  return null;
}

/** Violations of the stub rules in one file (`path` relative to the repo root). */
export function checkFile(path: string, text: string): Violation[] {
  const sf = parse(path, text);
  const out: Violation[] = [];
  const add = (node: ts.Node, message: string) => out.push({ file: path, line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1, message });
  const namedOk = path in NAMED_ID_FILES;
  const bindingOk = path in BINDING_FILES;
  // Local names of the `shardStub` import (`import { shardStub as s } from …`): a call through any of them, or through
  // a namespace (`runtime.shardStub(…)`), is checked like a bare `shardStub(…)`.
  // The directory names get the same treatment (`import { DIR_ROOT as ROOT, dirName as dn } from …`, #218 review).
  const shardStubNames = new Set(["shardStub"]);
  const dirRootNames = new Set(["DIR_ROOT"]);
  const dirNameNames = new Set(["dirName"]);
  for (const st of sf.statements) {
    const named = ts.isImportDeclaration(st) ? st.importClause?.namedBindings : undefined;
    if (!named || !ts.isNamedImports(named)) continue;
    for (const el of named.elements) {
      const imported = (el.propertyName ?? el.name).text;
      if (imported === "shardStub") shardStubNames.add(el.name.text);
      if (imported === "DIR_ROOT") dirRootNames.add(el.name.text);
      if (imported === "dirName") dirNameNames.add(el.name.text);
    }
  }
  // DIR_ARG plus the file's own aliases of the directory names, so `idFromName(dn(3))` gets the directory message too.
  const esc = (n: string) => n.replace(/[$]/g, "\\$&");
  const aliasArg = new RegExp(
    [...[...dirRootNames].map((n) => `(?<![\\w$])${esc(n)}(?![\\w$])`), ...[...dirNameNames].map((n) => `(?<![\\w$])${esc(n)}\\s*\\(`)].join("|"),
  );
  const isDirArg = (args: string) => DIR_ARG.test(args) || aliasArg.test(args);
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const name = accessedName(callee) ?? (ts.isIdentifier(callee) ? callee.text : null);
      if (!namedOk && name && ID_METHODS.has(name)) {
        const args = node.arguments.map((a) => a.getText(sf)).join(", ");
        // `ns.idFromName(…)`, or a bare `idFromName(…)` (the method destructured or bound first).
        const receiver = ts.isIdentifier(callee) ? null : (callee as ts.PropertyAccessExpression | ts.ElementAccessExpression).expression;
        const singleton = SINGLETON_ARG.test(args.trim()) || (receiver !== null && BINDINGS.has(accessedName(receiver) ?? ""));
        add(
          node,
          isDirArg(args)
            ? `a shard catalog directory id, ${name}(${args}): ${DIR_HELPERS}`
            : singleton
            ? `a singleton Durable Object id, ${name}(${args}): singletons go through singletonStub (packages/runtime/src/stubs.ts) or authStub (packages/auth/src/stub.ts)`
            : `a Durable Object id by name or id string, ${name}(${args}): a singleton (global:main, System, Auth) goes through singletonStub / authStub; another named Durable Object needs a reviewed NAMED_ID_FILES entry in scripts/check-singletons.ts`,
        );
      }
      if (path !== STUBS_FILE && ((ts.isIdentifier(callee) && shardStubNames.has(callee.text)) || accessedName(callee) === "shardStub")) {
        const args = node.arguments.map((a) => a.getText(sf));
        if (args.some((a) => /^REPLICATED_SOURCE$|^["'`]global:main["'`]$/.test(a.trim()))) add(node, `shardStub(${args.join(", ")}) makes a global:main stub outside stubs.ts: use singletonStub(env, "global", manifest)`);
      }
    }
    if (!(path in DIR_FILES)) {
      if (ts.isIdentifier(node) && dirRootNames.has(node.text) && !ts.isImportSpecifier(node.parent)) add(node, `names DIR_ROOT${node.text === "DIR_ROOT" ? "" : ` (as ${node.text})`} outside stubs.ts: ${DIR_HELPERS}`);
      // `d["DIR_ROOT"]` (a namespace read by a string key): `d.DIR_ROOT` is caught above through its identifier.
      if (ts.isElementAccessExpression(node) && accessedName(node) === "DIR_ROOT") add(node, `names DIR_ROOT (${node.getText(sf)}) outside stubs.ts: ${DIR_HELPERS}`);
      if (ts.isCallExpression(node) && ((ts.isIdentifier(node.expression) && dirNameNames.has(node.expression.text)) || accessedName(node.expression) === "dirName")) add(node, `calls dirName(…) outside stubs.ts: ${DIR_HELPERS}`);
      const literal = ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) ? node.text : ts.isTemplateExpression(node) ? node.head.text : null;
      if (literal !== null && literal.startsWith("_dir:") && !ts.isImportDeclaration(node.parent)) add(node, `names a directory object (${node.getText(sf)}) outside stubs.ts: ${DIR_HELPERS}`);
    }
    if (!NATIVE_STUB_FILES.has(path) && ts.isIdentifier(node) && node.text === "nativeShardStub") {
      add(node, "names nativeShardStub, the uncounted stub helper exported for app code: the runtime and components use shardStub / singletonStub (packages/runtime/src/stubs.ts), which count global:main");
    }
    if (!namedOk && (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node))) {
      // The method read as a value rather than called (`ns.idFromName.call(…)`, `Reflect.apply(ns.idFromName, …)`,
      // `const f = ns.getByName`): a call through it would escape the call rule above.
      const name = accessedName(node);
      const called = ts.isCallExpression(node.parent) && node.parent.expression === node;
      if (name && ID_METHODS.has(name) && !called) add(node, `reads ${name} as a value (${node.getText(sf)}): a Durable Object id by name or id string; a singleton goes through singletonStub / authStub, another named Durable Object needs a reviewed NAMED_ID_FILES entry in scripts/check-singletons.ts`);
    }
    if (!bindingOk && (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node))) {
      const name = accessedName(node);
      if (name && BINDINGS.has(name)) add(node, `reads the ${name} Durable Object binding: ${name === "SHARD" ? "use shardStub / singletonStub(env, \"global\", manifest)" : name === "SYSTEM" ? 'use singletonStub(env, "system") (hasSystemBinding to test for it)' : 'use singletonStub(env, "auth") or authStub'} (packages/runtime/src/stubs.ts). Not a Durable Object binding? Rename the property, or add a reviewed BINDING_FILES entry in scripts/check-singletons.ts`);
    }
    if (!bindingOk && ts.isBindingElement(node) && ts.isObjectBindingPattern(node.parent)) {
      const key = node.propertyName ?? node.name;
      const name = ts.isIdentifier(key) || ts.isStringLiteral(key) ? key.text : null;
      if (name && BINDINGS.has(name)) add(node, `destructures the ${name} Durable Object binding: singleton stubs come from packages/runtime/src/stubs.ts`);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

const hasModifier = (node: ts.Node, kind: ts.SyntaxKind) => (ts.canHaveModifiers(node) ? (ts.getModifiers(node) ?? []).some((m) => m.kind === kind) : false);

/** The Shard class's public members: its RPC-reachable methods, and the function-valued fields and accessors it must not have. */
export function shardMembers(shardSource: string): { methods: string[]; fields: string[]; computed: string[] } | null {
  const sf = parse(SHARD_FILE, shardSource);
  const cls = sf.statements.find((s): s is ts.ClassDeclaration => ts.isClassDeclaration(s) && s.name?.text === "Shard");
  if (!cls) return null;
  const methods: string[] = [];
  const fields: string[] = [];
  const computed: string[] = [];
  for (const m of cls.members) {
    if (!m.name || ts.isPrivateIdentifier(m.name) || hasModifier(m, ts.SyntaxKind.PrivateKeyword) || hasModifier(m, ts.SyntaxKind.StaticKeyword)) continue;
    const key = ts.isComputedPropertyName(m.name) ? m.name.expression : m.name;
    const name = ts.isIdentifier(key) && !ts.isComputedPropertyName(m.name) ? key.text : ts.isStringLiteral(key) || ts.isNoSubstitutionTemplateLiteral(key) || ts.isNumericLiteral(key) ? key.text : null;
    if (name === null) {
      // `[name]()`, `[Symbol.x]()`: RPC exposes a string-named one under a name this check cannot read.
      if (ts.isMethodDeclaration(m) || ts.isGetAccessorDeclaration(m) || ts.isSetAccessorDeclaration(m) || ts.isPropertyDeclaration(m)) computed.push(m.name.getText(sf));
      continue;
    }
    if (ts.isMethodDeclaration(m)) {
      if (!methods.includes(name)) methods.push(name);
    } else if (ts.isGetAccessorDeclaration(m) || ts.isSetAccessorDeclaration(m)) {
      // RPC exposes prototype accessors too; scopeEntryPoints wraps methods only.
      if (!fields.includes(name)) fields.push(name);
    } else if (ts.isPropertyDeclaration(m) && m.initializer && (ts.isArrowFunction(m.initializer) || ts.isFunctionExpression(m.initializer))) fields.push(name);
  }
  return { methods, fields, computed };
}

/** The Shard's public methods (not `private`, `#private` or `static`), from shard.ts. */
export function publicMethods(shardSource: string): string[] {
  return shardMembers(shardSource)?.methods ?? [];
}

/** The names in `SHARD_ENTRY_POINTS = [...]`, from shard.ts. */
export function listedEntryPoints(shardSource: string): string[] | null {
  const sf = parse(SHARD_FILE, shardSource);
  for (const s of sf.statements) {
    if (!ts.isVariableStatement(s)) continue;
    for (const d of s.declarationList.declarations) {
      if (!ts.isIdentifier(d.name) || d.name.text !== "SHARD_ENTRY_POINTS" || !d.initializer) continue;
      let e: ts.Expression = d.initializer;
      while (ts.isSatisfiesExpression(e) || ts.isAsExpression(e) || ts.isParenthesizedExpression(e)) e = e.expression;
      if (!ts.isArrayLiteralExpression(e)) return null;
      return e.elements.filter((x): x is ts.StringLiteral => ts.isStringLiteral(x)).map((x) => x.text);
    }
  }
  return null;
}

/** `SHARD_ENTRY_POINTS` against the Shard's public methods. */
export function checkEntryPoints(shardSource: string): Violation[] {
  const listed = listedEntryPoints(shardSource);
  if (!listed) return [{ file: SHARD_FILE, line: 1, message: "SHARD_ENTRY_POINTS not found: every Shard entry point must run in a singleton-counting scope" }];
  const members = shardMembers(shardSource);
  if (!members) return [{ file: SHARD_FILE, line: 1, message: "class Shard not found" }];
  const out: Violation[] = [];
  for (const m of members.methods) if (!listed.includes(m)) out.push({ file: SHARD_FILE, line: 1, message: `Shard.${m} is a public method missing from SHARD_ENTRY_POINTS (its calls would not be counted per operation)` });
  for (const f of members.fields) out.push({ file: SHARD_FILE, line: 1, message: `Shard.${f} is a public function-valued field or accessor (get/set), reachable over RPC: make it a method (listed in SHARD_ENTRY_POINTS) or private; neither can run in a counting scope` });
  for (const c of members.computed) out.push({ file: SHARD_FILE, line: 1, message: `Shard has a public member with a computed name, ${c}, that is not a string literal: RPC may expose it under a name SHARD_ENTRY_POINTS cannot list; use a plain method name, or make it private` });
  for (const l of listed) if (!members.methods.includes(l)) out.push({ file: SHARD_FILE, line: 1, message: `SHARD_ENTRY_POINTS lists ${l}, which is not a public method of Shard` });
  return out;
}

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...sourceFiles(p));
    else if (/\.(ts|tsx|mts|js|mjs)$/.test(name) && !name.endsWith(".d.ts")) out.push(p);
  }
  return out;
}

/** Every violation in packages/*\/src of the repo at `root`. */
export function checkRepo(root: string): Violation[] {
  const out: Violation[] = [];
  for (const pkg of readdirSync(join(root, "packages"))) {
    const src = join(root, "packages", pkg, "src");
    try {
      if (!statSync(src).isDirectory()) continue;
    } catch {
      continue;
    }
    for (const f of sourceFiles(src)) {
      const text = readFileSync(f, "utf8");
      // Only files that mention a name the rules look at are parsed (about 1 in 7); `\\u` and `\\x` keep files with
      // escaped names (`\\u0053YSTEM`, `env["\\x53YSTEM"]`) in.
      if (!MENTIONS.test(text)) continue;
      out.push(...checkFile(relative(root, f).split("\\").join("/"), text));
    }
  }
  out.push(...checkEntryPoints(readFileSync(join(root, SHARD_FILE), "utf8")));
  return out;
}

if (import.meta.main) {
  const violations = checkRepo(join(import.meta.dir, ".."));
  if (violations.length) {
    for (const v of violations) console.error(`${v.file}:${v.line}: ${v.message}`);
    console.error(`\nlint:singletons: ${violations.length} problem(s). Singleton stubs go through the counting helpers (PLAN D16, scripts/check-singletons.ts).`);
    process.exit(1);
  }
  console.log("lint:singletons: every singleton stub goes through the counting helpers.");
}
