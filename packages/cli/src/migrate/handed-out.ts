// A function of the app that is handed to a package (`ember migrate convex`, #238):
//
//   const all = await stream(ctx.db, schema).query("tanks").filterWith(async (tank) => await isFull(ctx, tank, limits));
//
// The analysis does not see who calls it. For one run of another function of the app, that says little: the package has what this
// place gave it, so that run calls it when it comes to this place itself, or when it goes to a package that may have kept it from
// another run. Here: at which call a function is handed over, to which package, and where the app goes to that one.
import { existsSync, readFileSync } from "node:fs";
import ts from "typescript";
import { dirname, join } from "../paths.ts";
import { type Analysis, inType, isFnNode, outerOf, skipOuter } from "./analyze.ts";
import { packageName } from "./auth-path.ts";

/** A package that is installed: where it is, and which others it may call. */
interface Package {
  name: string;
  dir: string;
  needs: ReadonlySet<string>;
}
/** It keeps a function only in what it gives back for it: nothing of its modules is written to. (convex-helpers, by its source.) */
const ONLY_IN_OBJECTS = new Set(["convex-helpers"]);
/** The methods of a query that give rows, and not another query. */
const READS_IT = new Set(["collect", "take", "first", "unique", "paginate"]);
/** The list, the Promise and the database call it there and then, or for that one Promise. */
export const THERE = "";
/** What Convex has on a ctx. (One that a package gave is told by `mayBeDb`.) */
const CONVEX = new Set(["db", "auth", "storage", "scheduler", "runQuery", "runMutation", "runAction"]);
/** Of what is called and not found: it may be any package's. */
const ANY = "*";

export class HandedOut {
  private readonly a: Analysis;
  private readonly roots = new Map<string, Package | undefined>();
  private readonly byName = new Map<string, Package>();
  private readonly gone = new Map<string, readonly ts.Node[]>();
  private all: Map<string, ts.Node[]> | undefined;
  constructor(a: Analysis) {
    this.a = a;
  }

  /**
   * The call that is given what is at `at` as an argument, and the package that gets it; `THERE`: it is called there. Undefined: not
   * told. `isDone`: what the call gives has it, and is waited for there, to the end.
   */
  to(at: ts.Node): { call: ts.CallExpression; name: string; isDone?: boolean } | undefined {
    const x = outerOf(at);
    const call = x.parent;
    const i = ts.isCallExpression(call) ? call.arguments.indexOf(x as ts.Expression) : -1;
    if (!ts.isCallExpression(call) || i < 0) return undefined;
    if (this.isLibrary(call.expression) && this.a.callers.records.callsBack(call, i)) return { call, name: THERE };
    const name = this.packageOf(call.expression);
    if (name === undefined || (!this.isStream(call.expression) && (this.mayBeDb(this.lastOf(call)) || this.mayBeDb(skipOuter(call.expression))))) return undefined;
    if (ONLY_IN_OBJECTS.has(name) && this.isUsedUp(call)) return { call, name: THERE, isDone: true };
    return { call, name: name === "convex" ? THERE : name };
  }
  /** `await stream(…).filterWith(f).take(3)`: what the call gives is read there, to the end, and is nowhere else. */
  private isUsedUp(call: ts.CallExpression): boolean {
    const last = this.lastOf(call);
    const callee = last === call || !ts.isCallExpression(last) ? undefined : skipOuter(last.expression);
    return !!callee && ts.isPropertyAccessExpression(callee) && READS_IT.has(callee.name.text);
  }
  /** `stream(ctx.db, schema)…filterWith(f)`, `mergedStream`: by its source, it gives no database but the one that it was given. */
  private isStream(callee: ts.Expression): boolean {
    const x = skipOuter(callee);
    const ds = ts.isPropertyAccessExpression(x) ? this.a.symbolOf(x.name)?.declarations : undefined;
    return !!ds?.length && ds.every((d) => /\/convex-helpers\/(?:.*\/)?server\/stream\.(?:d\.)?ts$/.test(d.getSourceFile().fileName));
  }
  /** `await filter(q, f).order("desc").first()`: what comes of the call, where the objects before that go nowhere. */
  private lastOf(call: ts.CallExpression): ts.Expression {
    let last: ts.Expression = call;
    for (;;) {
      const p = outerOf(last).parent;
      const up = ts.isPropertyAccessExpression(p) && p.expression === outerOf(last) ? outerOf(p).parent : undefined;
      if (!up || !ts.isCallExpression(up) || up.expression !== outerOf(p)) return ts.isAwaitExpression(p) ? last : call;
      last = up;
    }
  }
  /**
   * Whether what `e` gives, or a method of what it is one of, may be a ctx or a database, by its type: `wrap(ctx.db, rule)`, whose
   * function each `ctx.db.get` runs then.
   */
  private mayBeDb(e: ts.Expression): boolean {
    const { checker } = this.a;
    const parts = (t: ts.Type): readonly ts.Type[] => (t.isUnionOrIntersection() ? t.types.flatMap(parts) : [t]);
    // (`map<T>(f: (id: Id) => Promise<T>): Promise<T[]>`: what the function that it is given makes. Not `wrap<D>(db: D): D`.)
    const isMade = (t: ts.Type, by: ts.Signature | undefined): boolean => {
      const of = by?.declaration?.parameters.map((p) => (ts.isParameter(p) ? p.type : undefined)) ?? [];
      const has = (n: ts.Node): boolean => (ts.isIdentifier(n) && n.text === t.symbol?.name) || !!ts.forEachChild(n, has);
      return !!by?.typeParameters?.some((p) => p.symbol === t.symbol) && of.some((n) => n && has(n)) && of.every((n) => !n || !has(n) || (ts.isFunctionTypeNode(n) && !n.parameters.some(has)));
    };
    const lists = new Set<ts.Type>();
    const is = (t: ts.Type, depth: number, by?: ts.Signature): boolean =>
      !isMade(t, by) &&
      parts(checker.getAwaitedType(t) ?? t).some((x) => {
        if (x.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.Instantiable | ts.TypeFlags.NonPrimitive)) return true;
        const has = (name: string): boolean => !!x.getProperty(name);
        // (A query of Convex's, by its type: `filter(ctx.db.query("tanks"), f)`.)
        if (this.packageOfAll(x.symbol?.declarations ?? []) === "convex" && this.hasCode(x, e)) return true;
        if ((has("get") && has("query")) || ["db", "insert", "patch", "getUserIdentity", "runQuery"].some(has)) return true;
        // (`Value`, that is one of `Value[]`.)
        if (checker.isArrayType(x)) return !lists.has(x) && !!lists.add(x) && is(checker.getTypeArguments(x as ts.TypeReference)[0]!, depth, by);
        return depth > 0 && x.getProperties().some((p) => checker.getTypeOfSymbolAtLocation(p, e).getCallSignatures().some((c) => is(c.getReturnType(), depth - 1, c)));
      });
    const at = ts.isPropertyAccessExpression(e) ? e.expression : ts.isCallExpression(e) ? e : undefined;
    return !!at && is(checker.getTypeAtLocation(at), 1);
  }
  /** Where the app goes to the package `name`, or to one that may call it. */
  uses(name: string): readonly ts.Node[] {
    let hit = this.gone.get(name);
    if (!hit) this.gone.set(name, (hit = [...this.everywhere()].flatMap(([other, at]) => (this.mayCall(other, name) ? at : []))));
    return hit;
  }

  private readonly called = new Map<string, ReadonlySet<string>>();
  private mayCall(from: string, to: string): boolean {
    const first = this.byName.get(from);
    // (One that is not found may call any. A dependency that is not installed is not there to call one.)
    if (from === to || !first) return true;
    let all = this.called.get(from);
    if (!all) {
      const found = new Set<string>();
      const todo = [first];
      for (let it = todo.pop(); it; it = todo.pop())
        for (const x of it.needs) {
          if (found.has(x)) continue;
          found.add(x);
          const next = this.installed(x, it.dir);
          if (next) todo.push(next);
        }
      this.called.set(from, (all = found));
    }
    return all.has(to);
  }
  private installed(name: string, from: string): Package | undefined {
    for (let dir = from; ; dir = dirname(dir)) {
      if (this.byName.has(name)) return this.byName.get(name);
      const at = join(dir, "node_modules", name);
      const json = read(join(at, "package.json"));
      if (json) return this.known(name, at, json);
      if (dirname(dir) === dir) return undefined;
    }
  }
  private everywhere(): Map<string, ts.Node[]> {
    if (this.all) return this.all;
    const all = (this.all = new Map<string, ts.Node[]>());
    const add = (name: string | undefined, n: ts.Node): void => {
      if (name !== undefined && name !== "convex") all.get(name)?.push(n) ?? all.set(name, [n]);
    };
    const visit = (n: ts.Node): void => {
      if (ts.isTypeNode(n) || ts.isImportDeclaration(n)) return;
      if (ts.isIdentifier(n) && !inType(n)) {
        const by = this.moduleOf(n);
        if (by !== undefined && !ONLY_IN_OBJECTS.has(by)) add(by, n);
      }
      // (An object of it: called, or gone through, or waited for, or handed on.)
      if (ts.isCallExpression(n) || ts.isNewExpression(n) || ts.isTaggedTemplateExpression(n)) {
        const callee = skipOuter(ts.isTaggedTemplateExpression(n) ? n.tag : n.expression);
        // (`box.next()`, of what has no type, or one of the app: it may be a package's.)
        if (this.packageOf(callee) === undefined && !this.isFound(n, callee) && this.a.started.isOpen(n)) add(ANY, n);
        if (ts.isPropertyAccessExpression(callee) || ts.isElementAccessExpression(callee)) add(this.packageOfType(callee.expression), n);
        for (const x of ts.isTaggedTemplateExpression(n) ? [] : (n.arguments ?? [])) if (!ts.isFunctionLike(x) && !ts.isLiteralExpression(x) && !ts.isObjectLiteralExpression(x)) add(this.packageOfType(ts.isSpreadElement(x) ? x.expression : x), n);
      } else if (ts.isForOfStatement(n) || ts.isAwaitExpression(n) || ts.isSpreadElement(n) || ts.isYieldExpression(n)) {
        if (n.expression) add(this.packageOfType(n.expression), n);
      } else if (ts.isPropertyAccessExpression(n) || ts.isElementAccessExpression(n) || ts.isTemplateSpan(n) || (ts.isVariableDeclaration(n) && !ts.isIdentifier(n.name))) {
        // (A getter.)
        const of = ts.isVariableDeclaration(n) ? n.initializer : n.expression;
        const name = of && this.packageOfType(of);
        if (name !== undefined && name !== "convex" && this.hasCode(this.a.checker.getTypeAtLocation(of!), of!)) add(name, n);
      }
      ts.forEachChild(n, visit);
    };
    this.a.eachFile(visit);
    return all;
  }

  /** The package that a called function is of: by where it is declared, else by the import that the call starts from. */
  private packageOf(callee: ts.Expression): string | undefined {
    const x = skipOuter(callee);
    const id = ts.isPropertyAccessExpression(x) ? x.name : x;
    const direct = ts.isIdentifier(id) ? this.a.symbolOf(id) : undefined;
    const s = direct && direct.flags & ts.SymbolFlags.Alias ? this.a.checker.getAliasedSymbol(direct) : direct;
    if (s?.declarations?.length) return this.packageOfAll(s.declarations);
    let from = x;
    while (ts.isPropertyAccessExpression(from) || ts.isCallExpression(from)) from = skipOuter(from.expression);
    return ts.isIdentifier(from) ? this.moduleOf(from) : undefined;
  }
  /** What is known without a look at all that it runs: a function of the app, whose own calls are looked at; the ctx's; the language's, which is given no function. */
  private isFound(n: ts.CallExpression | ts.NewExpression | ts.TaggedTemplateExpression, callee: ts.Expression): boolean {
    if (ts.isTaggedTemplateExpression(n)) return false;
    if (this.a.functionOf(callee) || CONVEX.has(this.a.ctxPath(callee)?.[1] ?? "")) return true;
    const isCode = (x: ts.Expression): boolean => isFnNode(x) || this.a.checker.getTypeAtLocation(ts.isSpreadElement(x) ? x.expression : x).getCallSignatures().length > 0;
    return this.isLibrary(callee) && !["call", "apply", "bind"].includes(ts.isPropertyAccessExpression(callee) ? callee.name.text : "") && !n.arguments?.some((x) => ts.isSpreadElement(x) || isCode(x));
  }
  private isLibrary(callee: ts.Expression): boolean {
    const x = skipOuter(callee);
    const id = ts.isPropertyAccessExpression(x) ? x.name : x;
    const ds = ts.isIdentifier(id) ? this.a.symbolOf(id)?.declarations : undefined;
    return !!ds?.length && ds.every((d) => this.a.program.isSourceFileDefaultLibrary(d.getSourceFile()));
  }
  /** More than data: a method, or a getter. */
  private hasCode(t: ts.Type, e: ts.Expression): boolean {
    const { checker } = this.a;
    return checker.getNonNullableType(t).getProperties().some((p) => !!(p.flags & (ts.SymbolFlags.Method | ts.SymbolFlags.Accessor)) || checker.getTypeOfSymbolAtLocation(p, e).getCallSignatures().length > 0);
  }
  private readonly ofType = new Map<ts.Type, string | undefined>();
  private packageOfType(e: ts.Expression): string | undefined {
    const t = this.a.checker.getTypeAtLocation(e);
    if (!this.ofType.has(t)) this.ofType.set(t, this.packageOfOne(this.a.checker.getNonNullableType(t)));
    return this.ofType.get(t);
  }
  private packageOfOne(t: ts.Type): string | undefined {
    for (const x of t.isUnion() ? t.types : [t]) {
      const name = this.packageOfAll([...(x.symbol?.declarations ?? []), ...(x.aliasSymbol?.declarations ?? [])].slice(0, 4));
      if (name !== undefined) return name;
    }
    return undefined;
  }
  private packageOfAll(ds: readonly ts.Declaration[]): string | undefined {
    const names = new Set(ds.map((d) => (this.a.inProject(d) || this.a.program.isSourceFileDefaultLibrary(d.getSourceFile()) ? undefined : this.at(d.getSourceFile().fileName)?.name)));
    const [name] = names;
    return names.size === 1 && name !== undefined && !name.startsWith("@types/") ? name : undefined;
  }
  /** The package that a name is imported from. */
  private moduleOf(n: ts.Identifier): string | undefined {
    const d = this.a.symbolOf(n)?.declarations?.[0];
    const by = d && (ts.isImportSpecifier(d) ? d.parent.parent.parent : ts.isNamespaceImport(d) ? d.parent.parent : ts.isImportClause(d) ? d.parent : undefined);
    if (!by || !ts.isImportDeclaration(by) || !ts.isStringLiteral(by.moduleSpecifier)) return undefined;
    const { text } = by.moduleSpecifier;
    const s = this.a.checker.getSymbolAtLocation(by.moduleSpecifier);
    const file = s?.declarations?.find(ts.isSourceFile);
    if (file && this.a.inProject(file)) return undefined;
    const name = file && this.at(file.fileName)?.name;
    if (name !== undefined) return name;
    return /^[./#]|^node:/.test(text) ? undefined : packageName(text);
  }
  /** The package that a file is in; none for one that is in the package of the app itself. */
  private at(file: string): Package | undefined {
    const of = (dir: string): Package | undefined => {
      if (this.roots.has(dir)) return this.roots.get(dir);
      const json = read(join(dir, "package.json"));
      const up = dirname(dir);
      const out = json?.name !== undefined ? this.known(json.name, dir, json) : up === dir ? undefined : of(up);
      this.roots.set(dir, out);
      return out;
    };
    const own = [...this.a.files][0];
    const it = of(dirname(file));
    return it && own !== undefined && it === of(dirname(own)) ? undefined : it;
  }
  private known(name: string, dir: string, json: Json): Package {
    let hit = this.byName.get(name);
    if (!hit) this.byName.set(name, (hit = { name, dir, needs: new Set([json.dependencies, json.peerDependencies, json.optionalDependencies].flatMap((x) => Object.keys(x ?? {}))) }));
    return hit;
  }
}

interface Json {
  name?: string;
  dependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
}
function read(file: string): Json | undefined {
  if (!existsSync(file)) return undefined;
  try {
    const x: unknown = JSON.parse(readFileSync(file, "utf8"));
    return typeof x === "object" && x ? (x as Json) : undefined;
  } catch {
    return undefined;
  }
}
