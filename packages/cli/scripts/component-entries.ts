// Writes src/migrate/component-entries.ts: what the `/convex` entries of the official components have, read from the entries
// themselves by the type checker, for `ember migrate convex`. An app that is being converted has none of them installed yet.
// `bun packages/cli/scripts/component-entries.ts` writes it again; test/component-entries.test.ts fails when it is stale.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import type { ComponentEntry, EntryCall, EntryName, OptionShape } from "../src/migrate/component-calls.ts";

const PACKAGES = fileURLToPath(new URL("../../", import.meta.url));
const OUT = fileURLToPath(new URL("../src/migrate/component-entries.ts", import.meta.url));

/** The Convex package, and the folder of the one that has its names. (By hand; everything else is read.) */
export const PAIRS: Readonly<Record<string, string>> = {
  "@convex-dev/agent": "agent",
  "@convex-dev/migrations": "migrations",
  "@convex-dev/rate-limiter": "rate-limit",
  "@convex-dev/workpool": "workpool",
};

/**
 * The functions of each component that have Convex's arguments, less some fields, and its result. (By hand: compared with the types and
 * the code of agent 0.7.14, migrations 0.3.9, rate-limiter 0.5.0 and workpool 0.5.1. `lib.status` of a workpool, say, answers otherwise.)
 */
const SAME: Readonly<Record<string, Readonly<Record<string, readonly string[]>>>> = {
  "@convex-dev/agent": {
    messages: ["addMessages", "deleteByIds", "deleteByOrder", "finalizeMessage", "getMessagesByIds", "listMessagesByThreadId", "updateMessage"],
    streams: ["abort", "abortByOrder", "list"],
    threads: ["createThread", "deleteAllForThreadIdAsync", "getThread", "listThreadsByUserId", "updateThread"],
    users: ["deleteAllForUserIdAsync", "listUsersWithThreads"],
  },
  "@convex-dev/migrations": { lib: ["cancel", "cancelAll", "getStatus", "migrate"] },
  "@convex-dev/rate-limiter": { lib: ["checkRateLimit", "creditRateLimit", "getValue", "rateLimit", "resetRateLimit"] },
  "@convex-dev/workpool": { lib: ["cancel", "cancelAll"] },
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

/** What one of several may be. */
function merge(all: OptionShape[]): OptionShape {
  if (all.includes(1)) return 1;
  if (all.every(Array.isArray)) {
    const values = [...new Set(all.flat() as Array<string | number | boolean>)].sort(byText);
    return values.includes(true) && values.includes(false) ? 1 : values;
  }
  // (`boolean | { chunking }`: a value that is no object is one of the type's.)
  const objects = all.filter((x) => !Array.isArray(x)) as Array<Record<string, OptionShape>>;
  const keys = [...new Set(objects.flatMap(Object.keys))].sort(byText);
  return Object.fromEntries(keys.map((k) => [k, merge(objects.flatMap((o) => (Object.hasOwn(o, k) ? [o[k]!] : [])))]));
}
/** What a value of a type may be. `isOwn`: a declaration of the entry's package. An object of another one (the AI SDK's messages) is taken whole. */
function shapeOf(checker: ts.TypeChecker, type: ts.Type, isOwn: (d: ts.Declaration) => boolean): OptionShape | undefined {
  const { Any, Unknown, Never, Undefined, Null, Void, TypeParameter, Conditional, Object: Obj } = ts.TypeFlags;
  const shape = (t: ts.Type, depth: number, seen: readonly ts.Type[]): OptionShape | undefined => {
    if (t.flags & (Never | Undefined | Null | Void)) return undefined;
    if (t.flags & (Any | Unknown) || seen.includes(t)) return 1;
    const on = [...seen, t];
    if (t.flags & TypeParameter) {
      const of = checker.getBaseConstraintOfType(t);
      return of && of !== t ? shape(of, depth, on) : 1;
    }
    if (t.flags & Conditional) {
      const of = checker.getBaseConstraintOfType(t);
      return of && of !== t ? shape(of, depth, on) : 1;
    }
    if (t.isUnion()) return ((all) => (all.length ? merge(all) : undefined))(t.types.map((x) => shape(x, depth, on)).filter((x) => x !== undefined));
    if (t.isLiteral()) return typeof t.value === "object" ? 1 : [t.value];
    if (t.flags & ts.TypeFlags.BooleanLiteral) return [checker.typeToString(t) === "true"];
    // (`T & { tools }`: whatever else the call is given.)
    if (t.isIntersection() && t.types.some((x) => x.flags & TypeParameter)) return 1;
    // (`string & { __isWorkId: true }`)
    if (t.isIntersection() ? t.types.some((x) => x.flags & (ts.TypeFlags.StringLike | ts.TypeFlags.NumberLike)) : !(t.flags & Obj)) return 1;
    if (t.getCallSignatures().length || t.getConstructSignatures().length) return 1;
    const each = checker.getIndexTypeOfType(t, checker.isArrayLikeType(t) ? ts.IndexKind.Number : ts.IndexKind.String);
    if (each) {
      const of = shape(each, depth + 1, on);
      return of === undefined || of === 1 || Array.isArray(of) ? 1 : { "*": of };
    }
    const all = checker.getPropertiesOfType(t);
    // (The reference of a function, a validator.)
    if (all.some((p) => p.name === "_type" || p.name === "isOptional")) return 1;
    if (!all.length || (depth && !all.every((p) => (p.declarations ?? []).every(isOwn)))) return 1;
    const own = Object.fromEntries(all.flatMap((p) => {
      const of = shape(checker.getTypeOfSymbol(p), depth + 1, on);
      return of === undefined ? [] : [[p.name, of] as const];
    }).sort(byName));
    // (`O & (Name extends keyof Limits ? unknown : { config: C })`: what one of the two has.)
    const parts = (t.isIntersection() ? t.types : []).filter((x) => x.flags & Conditional) as ts.ConditionalType[];
    const either = parts.flatMap(({ root }) => [root.node.trueType, root.node.falseType]).filter((n) => n.kind !== ts.SyntaxKind.UnknownKeyword);
    return merge([own, ...either.map((n) => shape(checker.getTypeFromTypeNode(n), depth, on)).filter((x) => x !== undefined)]);
  };
  return shape(type, 0, []);
}
/** What the objects that a function is given may have, by argument: undefined for one that takes none (a ctx, a component, a text). */
export function optionsOf(checker: ts.TypeChecker, signatures: readonly ts.Signature[], isOwn: (d: ts.Declaration) => boolean): Array<OptionShape | undefined> {
  const isTaken = (p: ts.Symbol) => {
    const t = checker.getTypeOfSymbol(p);
    return p.name !== "component" && !checker.getPropertyOfType(checker.getBaseConstraintOfType(t) ?? t, "runQuery");
  };
  const out: OptionShape[][] = [];
  for (const sig of signatures) {
    sig.parameters.forEach((p, i) => {
      const t = checker.getTypeOfSymbol(p);
      const d = p.valueDeclaration;
      const of = isTaken(p) ? shapeOf(checker, d && ts.isParameter(d) && d.dotDotDotToken ? restOf(checker, t) : t, isOwn) : undefined;
      if (of !== undefined && of !== 1 && !Array.isArray(of) && Object.keys(of).length) (out[i] ??= []).push(of);
    });
  }
  return Array.from(out, (all) => all && merge(all));
}
/** The one element of a rest parameter: `...options: Name extends keyof Limits ? [options?: O] : [options: O]`. */
function restOf(checker: ts.TypeChecker, t: ts.Type): ts.Type {
  const of = checker.getBaseConstraintOfType(t) ?? t;
  const one = of.isUnion() ? of.types[0]! : of;
  return checker.isTupleType(one) ? checker.getTypeArguments(one as ts.TypeReference)[0]! : checker.getIndexTypeOfType(one, ts.IndexKind.Number) ?? one;
}
const byText = (a: unknown, b: unknown): number => (String(a) < String(b) ? -1 : 1);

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
const byName = (a: readonly unknown[], b: readonly unknown[]): number => (String(a[0]) < String(b[0]) ? -1 : 1);
function member(checker: ts.TypeChecker, p: ts.Symbol, where: string): EntryCall {
  const signatures = checker.getNonNullableType(checker.getTypeOfSymbol(p)).getCallSignatures();
  return signatures.length ? callOf(checker, signatures, where) : "value";
}

/** The component that an entry exports to install: its name, and what those of its functions take that are as in Convex. */
function componentOf(checker: ts.TypeChecker, names: readonly ts.Symbol[], where: string, same: Readonly<Record<string, readonly string[]>>, isOwn: (d: ts.Declaration) => boolean): ComponentEntry["component"] {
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
  const all = of(t, "functions");
  const functions = Object.entries(same).map(([m, fns]) => {
    const module = checker.getPropertyOfType(all, m);
    return [m, Object.fromEntries(fns.map((f) => {
      const fn = module && checker.getPropertyOfType(checker.getTypeOfSymbol(module), f);
      const type = fn && checker.getTypeOfSymbol(fn);
      if (!type || !checker.typeToString(type, undefined, ts.TypeFormatFlags.NoTruncation).includes('"public"')) throw new Error(`${where}: its component has no public ${m}.${f}`);
      const args = checker.getNonNullableType(of(type, "__args"));
      return [f, checker.getPropertiesOfType(args).length ? shapeOf(checker, args, isOwn)! : {}] as const;
    }))] as const;
  });
  return { export: s.name, name: name.value, functions: Object.fromEntries(functions) };
}

/** The options of what an entry exports, by its name (`Workpool`: of its constructor) or its method's (`Workpool.enqueueAction`). */
export function optionsIn(checker: ts.TypeChecker, names: readonly ts.Symbol[], isOwn: (d: ts.Declaration) => boolean): ComponentEntry["options"] {
  const out: Record<string, Array<OptionShape | undefined>> = {};
  const put = (name: string, signatures: readonly ts.Signature[]) => {
    const all = optionsOf(checker, signatures, isOwn);
    if (all.some((x) => x !== undefined)) out[name] = all;
  };
  for (const s of names) {
    const at = s.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(s) : s;
    if (!(at.flags & ts.SymbolFlags.Value)) continue;
    const t = checker.getTypeOfSymbol(at);
    if (!(at.flags & ts.SymbolFlags.Class)) {
      put(s.name, t.getCallSignatures());
      continue;
    }
    put(s.name, t.getConstructSignatures());
    for (const p of checker.getDeclaredTypeOfSymbol(at).getProperties()) {
      if (!p.declarations?.some((d) => ts.getCombinedModifierFlags(d) & (ts.ModifierFlags.Private | ts.ModifierFlags.Protected))) put(`${s.name}.${p.name}`, checker.getTypeOfSymbol(p).getCallSignatures());
    }
  }
  return Object.fromEntries(Object.entries(out).sort(byName));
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
      const isOwn = (d: ts.Declaration) => d.getSourceFile().fileName.startsWith(`${packages}${pairs[from]!}/src/`);
      return [from, { to, component: componentOf(checker, main.all, `${to}/convex`, SAME[from] ?? {}, isOwn), options: optionsIn(checker, main.all, isOwn), paths: Object.fromEntries(paths.map((p) => [p.path, p.names])) }];
    }),
  );
}

export function entriesModule(entries: Record<string, ComponentEntry>): string {
  const key = (k: string) => (/^[A-Za-z_$][\w$]*$/.test(k) ? k : JSON.stringify(k));
  const flat = (x: unknown): string => {
    if (Array.isArray(x)) return `[${x.map(flat).join(", ")}]`;
    if (typeof x !== "object" || x === null) return JSON.stringify(x) ?? "undefined";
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
