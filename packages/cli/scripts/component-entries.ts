// Writes src/migrate/component-entries.ts: what the `/convex` entries of the official components have, read from the entries
// themselves by the type checker, for `ember migrate convex`. An app that is being converted has none of them installed yet.
// `bun packages/cli/scripts/component-entries.ts` writes it again; test/component-entries.test.ts fails when it is stale.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import type { ComponentEntry, EntryCall, EntryName } from "../src/migrate/component-calls.ts";

const PACKAGES = fileURLToPath(new URL("../../", import.meta.url));
const OUT = fileURLToPath(new URL("../src/migrate/component-entries.ts", import.meta.url));

/** The Convex package, and the folder of the one that has its names. (By hand; everything else is read.) */
export const PAIRS: Readonly<Record<string, string>> = {
  "@convex-dev/agent": "agent",
  "@convex-dev/migrations": "migrations",
  "@convex-dev/rate-limiter": "rate-limit",
  "@convex-dev/workpool": "workpool",
};

/** What a function of an entry returns, by its declared type. Throws on a shape that nobody has looked at. */
export function callOf(checker: ts.TypeChecker, signatures: readonly ts.Signature[], where: string): EntryCall {
  const no = (why: string): never => {
    throw new Error(`${where}: ${why}. Teach packages/cli/scripts/component-entries.ts what such a call is to the codemod`);
  };
  const waits = (t: ts.Type): boolean => (t.isUnion() ? t.types.some(waits) : !!checker.getPropertyOfType(checker.getApparentType(t), "then"));
  const typeOf = (p: ts.Symbol) => checker.getTypeOfSymbol(p);
  const bound = (t: ts.Type) => checker.getBaseConstraintOfType(t) ?? t;
  /** Whether a ctx of the type has a `db` (`{ db?: never }`: it has not). */
  const hasDb = (t: ts.Type): boolean => {
    const db = checker.getPropertyOfType(bound(t), "db");
    return !!db && !(checker.getNonNullableType(typeOf(db)).flags & ts.TypeFlags.Never);
  };
  const isCtx = (t: ts.Type) => !!checker.getPropertyOfType(bound(t), "runQuery");
  const turn = (sig: ts.Signature, at: number): EntryCall => {
    const p = sig.parameters[at] ?? no("its ctx is no parameter");
    return { ctx: at, writes: !!checker.getPropertyOfType(bound(typeOf(p)), "runMutation") };
  };
  const all = signatures.map((sig) => {
    const t = checker.getReturnTypeOfSignature(sig);
    if (!(t.flags & ts.TypeFlags.Conditional)) return { sig, is: waits(t) ? ("promise" as const) : ("value" as const) };
    const { root } = t as ts.ConditionalType;
    const [yes, or] = [root.node.trueType, root.node.falseType].map((n) => waits(checker.getTypeFromTypeNode(n)));
    if (!yes && !or) return { sig, is: "value" as const };
    if (yes || !or || !checker.getPropertyOfType(root.extendsType, "db")) no("it returns a conditional type that does not ask for a `db`");
    const at = sig.parameters.findIndex((p) => typeOf(p) === (t as ts.ConditionalType).checkType);
    return { sig, is: turn(sig, at) };
  });
  const [first] = all;
  if (!first) return no("it has no signature");
  if (all.length === 1) return first.is;
  if (all.every((x) => x.is === first.is && typeof x.is === "string")) return first.is;
  // `create(ctx: ActionCtx & { db?: never }): Promise<…>`, `create(ctx: … & { db: object }): …`.
  const at = first.sig.parameters.findIndex((p) => isCtx(typeOf(p)));
  const kinds = all.map((x) => (x.sig.parameters[at] ? { db: hasDb(typeOf(x.sig.parameters[at])), is: x.is } : no("its overloads differ in more than the ctx")));
  if (kinds.some((k) => k.is !== (k.db ? "value" : "promise"))) no("its overloads are no value with a `db` and a Promise without");
  return turn(all.find((_, i) => kinds[i]!.db)!.sig, at);
}

/** What an exported name is. */
function nameOf(checker: ts.TypeChecker, s: ts.Symbol, where: string): EntryName {
  const at = s.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(s) : s;
  if (!(at.flags & ts.SymbolFlags.Value)) return "type";
  if (at.flags & ts.SymbolFlags.Class) {
    const own = checker.getDeclaredTypeOfSymbol(at).getProperties().filter((p) => !p.declarations?.some((d) => ts.getCombinedModifierFlags(d) & (ts.ModifierFlags.Private | ts.ModifierFlags.Protected)) && !p.name.startsWith("__"));
    return { class: Object.fromEntries(own.map((p) => [p.name, member(checker, p, `${where}.${p.name}`)]).sort(byName)) };
  }
  return member(checker, at, where);
}
const byName = (a: unknown[], b: unknown[]): number => (String(a[0]) < String(b[0]) ? -1 : 1);
function member(checker: ts.TypeChecker, p: ts.Symbol, where: string): EntryCall {
  const signatures = checker.getNonNullableType(checker.getTypeOfSymbol(p)).getCallSignatures();
  return signatures.length ? callOf(checker, signatures, where) : "value";
}

/** The component that an entry exports to install: its name, and its public functions by their module. */
function componentOf(checker: ts.TypeChecker, names: readonly ts.Symbol[], where: string): ComponentEntry["component"] {
  const found = names.flatMap((s) => {
    const at = s.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(s) : s;
    const t = at.flags & ts.SymbolFlags.Variable ? checker.getTypeOfSymbol(at) : undefined;
    return t && (t.aliasSymbol ?? t.symbol)?.name === "ComponentDefinition" ? [{ s, t }] : [];
  });
  if (found.length !== 1) throw new Error(`${where} exports ${found.length} components, not one`);
  const { s, t } = found[0]!;
  const of = (from: ts.Type, name: string) => checker.getTypeOfSymbol(checker.getPropertyOfType(from, name)!);
  const name = of(t, "name");
  if (!name.isStringLiteral()) throw new Error(`${where}: the name of its component is no literal`);
  const functions = of(t, "functions").getProperties().map((m) => {
    const isPublic = (f: ts.Symbol) => checker.typeToString(checker.getTypeOfSymbol(f), undefined, ts.TypeFormatFlags.NoTruncation).includes('"public"');
    return [m.name, checker.getTypeOfSymbol(m).getProperties().filter(isPublic).map((f) => f.name).sort()] as const;
  });
  return { export: s.name, name: name.value, functions: Object.fromEntries(functions.filter(([, fns]) => fns.length)) };
}

/** The entries, as they are in the repository now. */
export function readEntries(packages: string = PACKAGES, pairs: Readonly<Record<string, string>> = PAIRS): Record<string, ComponentEntry> {
  const own = Object.entries(pairs).map(([from, dir]) => {
    const pkg = JSON.parse(readFileSync(`${packages}${dir}/package.json`, "utf8")) as { name: string; exports: Record<string, { "@freecorps/ember-source": string }> };
    const entries = Object.entries(pkg.exports).filter(([path]) => /^\.\/convex(\/|$)/.test(path));
    return { from, to: pkg.name, entries: entries.map(([path, at]) => ({ path: path.slice(1), file: `${packages}${dir}/${at["@freecorps/ember-source"].slice(2)}` })) };
  });
  const files = own.flatMap((p) => p.entries.map((e) => e.file));
  for (const f of files) if (!existsSync(f)) throw new Error(`${f} is not there`);
  const program = ts.createProgram(files, {
    strict: true,
    noEmit: true,
    skipLibCheck: true,
    allowImportingTsExtensions: true,
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    customConditions: ["@freecorps/ember-source"],
    jsx: ts.JsxEmit.ReactJSX,
    lib: ["lib.es2023.d.ts", "lib.dom.d.ts", "lib.dom.iterable.d.ts"],
    types: [],
  });
  const checker = program.getTypeChecker();
  return Object.fromEntries(
    own.map(({ from, to, entries }) => {
      const paths = entries.map(({ path, file }) => {
        const module = checker.getSymbolAtLocation(program.getSourceFile(file)!);
        if (!module) throw new Error(`${file} is no module`);
        const all = checker.getExportsOfModule(module);
        return { path, all, names: Object.fromEntries(all.map((s): [string, EntryName] => [s.name, nameOf(checker, s, `${to}${path}: ${s.name}`)]).sort(byName)) };
      });
      const main = paths.find((p) => p.path === "/convex");
      if (!main) throw new Error(`${to} has no ./convex`);
      return [from, { to, component: componentOf(checker, main.all, `${to}/convex`), paths: Object.fromEntries(paths.map((p) => [p.path, p.names])) }];
    }),
  );
}

export function entriesModule(entries: Record<string, ComponentEntry>): string {
  const key = (k: string) => (/^[A-Za-z_$][\w$]*$/.test(k) ? k : JSON.stringify(k));
  const flat = (x: unknown): string => {
    if (Array.isArray(x)) return `[${x.map(flat).join(", ")}]`;
    if (typeof x !== "object" || x === null) return JSON.stringify(x);
    return `{ ${Object.entries(x).map(([k, y]) => `${key(k)}: ${flat(y)}`).join(", ")} }`;
  };
  const print = (x: unknown, pad: string): string => {
    const short = flat(x);
    if (short.length + pad.length < 120 || typeof x !== "object" || x === null || Array.isArray(x)) return short;
    return `{\n${Object.entries(x).map(([k, y]) => `${pad}  ${key(k)}: ${print(y, `${pad}  `)},\n`).join("")}${pad}}`;
  };
  return `// Generated by packages/cli/scripts/component-entries.ts from the \`/convex\` entries: do not edit.

import type { ComponentEntry } from "./component-calls.ts";

/** By the Convex package. */
export const COMPONENT_ENTRIES: Readonly<Record<string, ComponentEntry>> = ${print(entries, "")};
`;
}

if (import.meta.main) writeFileSync(OUT, entriesModule(readEntries()));
