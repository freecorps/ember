// API rewrites of `ember migrate convex`, per file: imports, validators, system tables, `ConvexError`, crons and the
// convex-helpers forms Ember has natively (triggers, middlewares). Each rewrite is a set of edits around the code it
// keeps (edits.ts); whatever has no safe mechanical form is reported instead.

import { posix } from "node:path";
import ts from "typescript";
import { CUSTOM_BUILDERS, EMBER_SERVER, EMBER_VALUES, IDENTITY_FIELDS, RENAME_NOTES, RENAMED, SAME_NAME, VALUES_ONLY, WEEKDAYS } from "./apis.ts";
import { isFnNode, isJs, keyOf, norm, outerOf, paramsOf, type RegisterLoop, skipOuter, type Analysis, type FnNode, type Severity } from "./analyze.ts";
import type { BetterAuth } from "./better-auth.ts";
import { errorClassOf, isConvexError, isLostUse } from "./error-classes.ts";
import { entryOf, memberName, nameIn, type ComponentEntry, type EntryModule } from "./component-calls.ts";
import { claimAdvice, claimRead, isTested, movesClaim, usesOfIdentities } from "./identity.ts";
import type { Said } from "./inner-db.ts";
import { addedCtxType, appStates, asksWho, extraOf, freshName, functionsBehind, helperArgs, isBuilder, isFactory, isHeldCtx, isHeldObject, isMadeFromItself, nesting, planBuilder, TRIGGER_CTX, triggerReads, wrapsOther, type BuilderPlan } from "./builders.ts";
import { buildersThatAdd, isFlushed, namesOf, readsOfState, readText, type Kept, type State } from "./states.ts";
import { caughtWrites } from "./trigger-writes.ts";
import { Edits, skipSpace } from "./edits.ts";
import { type Packaged, packageFunctions } from "./package-functions.ts";
import { isWritten } from "./real-ctx.ts";
import type { Routes } from "./routes.ts";
import { isStorageGet, isStoredFileEnough } from "./stored-blobs.ts";

export interface ErrorSite {
  code: string;
  /** Original codes that map to it (`NOT_FOUND`, `notFound` → `NotFound`). */
  raw: Set<string>;
  sites: string[];
}

const some = (xs: readonly string[]): string => `${xs.slice(0, 8).join(", ")}${xs.length > 8 ? `, and ${xs.length - 8} more` : ""}`;
const builtWith = (fns: readonly string[]): string => `${fns.length === 1 ? "function" : `${fns.length} functions`} built with it: ${some(fns)}`;

/** State shared by every file of one run. */
export interface MigrationState {
  a: Analysis;
  /** Module of the generated `defineErrors` (path without extension, relative to the root: "errors"). */
  errorsModule: string;
  errors: Map<string, ErrorSite>;
  /** A class of the app extends the `ErrorBase` of that file (error-classes.ts). */
  errorBase?: boolean;
  /** `<module>:<export>` of each extracted trigger, by table. */
  triggers: Array<{ module: string; file: string; name: string; table: string }>;
  /** The app's Better Auth component, when it uses one. */
  auth?: BetterAuth;
  /** The convex-helpers builders not converted: each refuses every call (builders.ts). */
  refused: RefusedBuilder[];
  /** The app's own wrappers of builders that have their item. */
  wrappers: Set<ts.Node>;
  /** The routes on paths Ember serves itself. */
  routes?: Routes;
  /** The Convex packages that became their `/convex` entry, and where one is first used. */
  entries: Map<string, { file: string; line: number }>;
}

export interface RefusedBuilder {
  builder: string;
  file: string;
  line: number;
  /** `file:name` of the functions built with it, through other builders too. */
  functions: string[];
}

interface Spec {
  imported: string;
  local: string;
  type: boolean;
}

/**
 * Whether an object is only read where it is made: `triggers.wrapDB(ctx).db`, `const { db } = …`, `{ ...…, viewer }`. Any other
 * place may keep it, and what is changed on it is not changed on the `ctx` it was made of, nor the other way.
 */
const isReadOnce = (n: ts.Expression): boolean => {
  const x = outerOf(n);
  const p = x.parent;
  if (ts.isPropertyAccessExpression(p)) return TRIGGER_CTX.has(p.name.text) && !isWritten(outerOf(p));
  return ts.isSpreadAssignment(p) || (ts.isVariableDeclaration(p) && ts.isObjectBindingPattern(p.name));
};
/** Whether it stands alone, so that what is written there needs no parentheses: nothing follows it, and no statement starts with it. */
const isAlone = (n: ts.Node): boolean => {
  const p = n.parent;
  return ts.isSpreadAssignment(p) || ts.isVariableDeclaration(p) || ts.isPropertyAssignment(p) || ts.isReturnStatement(p) || ts.isArrayLiteralExpression(p) || ts.isParenthesizedExpression(p) || (ts.isCallExpression(p) && p.expression !== n);
};

/** Whether a statement ends with a block: nothing after it goes on it. */
const isClosed = (st: ts.Statement): boolean => {
  if (ts.isIfStatement(st)) return isClosed(st.elseStatement ?? st.thenStatement);
  if (ts.isIterationStatement(st, false) && !ts.isDoStatement(st)) return isClosed(st.statement);
  return ts.isBlock(st) || ts.isTryStatement(st) || ts.isSwitchStatement(st) || ts.isClassDeclaration(st) || ts.isInterfaceDeclaration(st) || ts.isEnumDeclaration(st) || (ts.isFunctionDeclaration(st) && !!st.body);
};
/** Whether a member can follow an expression as it is written (after `a?.b`, it would be left out with `b`). */
const isPlain = (e: ts.Expression): boolean =>
  ts.isIdentifier(e) || e.kind === ts.SyntaxKind.ThisKeyword || ts.isParenthesizedExpression(e) || ((ts.isPropertyAccessExpression(e) || ts.isElementAccessExpression(e) || ts.isCallExpression(e)) && !ts.isOptionalChain(e));

export class FileRewriter {
  readonly e: Edits;
  readonly counts = new Map<string, number>();
  /** Imports to add or merge: module → specs. */
  private readonly adds = new Map<string, Spec[]>();
  private readonly errorsLocal: string;
  private readonly prefix: string;
  /** Names of the file's own imports an added use refers to: they stay. */
  private readonly pinned = new Set<string>();
  readonly sf: ts.SourceFile;
  /** Path relative to the root, posix (`lib/auth.ts`). */
  readonly rel: string;
  readonly st: MigrationState;

  constructor(sf: ts.SourceFile, rel: string, st: MigrationState) {
    this.sf = sf;
    this.rel = rel;
    this.st = st;
    this.e = new Edits(sf.text);
    const depth = rel.split("/").length - 1;
    this.prefix = depth === 0 ? "./" : "../".repeat(depth);
    this.errorsLocal = /\berrors\b/.test(sf.text) ? "appErrors" : "errors";
  }

  get a(): Analysis {
    return this.st.a;
  }
  count(what: string, n = 1): void {
    this.counts.set(what, (this.counts.get(what) ?? 0) + n);
  }
  find(n: ts.Node, severity: Severity, code: string, message: string): void {
    this.a.find(n, severity, code, message);
  }
  /** Fields of a table that look like the body of a page or a message, and that no index has: `v.blob()` may be for them (docs/design/blob-fields.md). Only said. */
  private bodies(table: ts.CallExpression): void {
    const doc = table.arguments[0] && skipOuter(table.arguments[0]);
    if (!doc || !ts.isObjectLiteralExpression(doc)) return;
    const indexed = new Set<string>();
    const strings = (n: ts.Node): void => {
      if (ts.isStringLiteralLike(n)) indexed.add(n.text);
      ts.forEachChild(n, strings);
    };
    for (let on: ts.Node = table; ts.isPropertyAccessExpression(on.parent) && ts.isCallExpression(on.parent.parent); on = on.parent.parent) on.parent.parent.arguments.forEach(strings);
    for (const p of doc.properties) {
      if (!ts.isPropertyAssignment(p) || !(ts.isIdentifier(p.name) || ts.isStringLiteral(p.name))) continue;
      const name = p.name.text;
      if (!/^(html|body|raw)($|[A-Z_])|(Html|HTML|Body|Raw)$/.test(name) || indexed.has(name) || !/^(v\.optional\(\s*)?v\.(string|bytes)\(\)[\s,)]*$/.test(p.initializer.getText())) continue;
      this.find(p, "info", "large-field", `\`${name}\` stays in its document, which every read of it loads. Where its content is large, \`v.blob()\` keeps it apart, and queries return a reference to it (docs/design/blob-fields.md)`);
    }
  }
  private addImport(module: string, imported: string, type: boolean, local = imported): void {
    const list = this.adds.get(module) ?? [];
    if (!list.some((s) => s.local === local)) list.push({ imported, local, type });
    else if (!type) for (const s of list) if (s.local === local) s.type = false;
    this.adds.set(module, list);
  }
  /** Whether a word is in the file, for whatever it is there. */
  private hasWord(word: string): boolean {
    return new RegExp(`(^|[^\\w$])${word.replace(/\$/g, "\\$")}($|[^\\w$])`).test(this.sf.text);
  }
  /** `base`, `base2`, …: the first that neither the file nor `used` has. */
  private unusedName(base: string, used: ReadonlySet<string>): string {
    let name = base;
    for (let n = 2; used.has(name) || this.hasWord(name); n++) name = `${base}${n}`;
    return name;
  }
  /** The name that the file already gives a type of Convex, or of `_generated`, which is of the same name in Ember. */
  private typeHere(from: "ember" | "generated", name: string): string | undefined {
    const of = from === "ember" ? /^(convex\/server|@freecorps\/ember-server)$/ : /(^|\/)_generated\/(dataModel|server)(\.js)?$/;
    for (const st of this.sf.statements) {
      const nb = ts.isImportDeclaration(st) && of.test((st.moduleSpecifier as ts.StringLiteral).text) ? st.importClause?.namedBindings : undefined;
      const own = nb && ts.isNamedImports(nb) ? nb.elements.find((s) => (s.propertyName ?? s.name).text === name) : undefined;
      if (own) return own.name.text;
    }
    return undefined;
  }
  /** The same for a type of `_generated/server` that an app may have one of its own by the name of: `TriggerCtx`, `Change`. */
  private ownType(name: "TriggerCtx" | "Change"): string {
    const module = `${this.prefix}_generated/server`;
    let isTaken = false;
    const visit = (n: ts.Node): void => {
      // (That of convex-helpers, `type Change`, goes with its import.)
      if (isTaken || (ts.isImportDeclaration(n) && /^convex-helpers\//.test((n.moduleSpecifier as ts.StringLiteral).text))) return;
      if (ts.isIdentifier(n) && n.text === name && (n.parent as ts.NamedDeclaration).name === n && !ts.isPropertyAccessExpression(n.parent) && !ts.isObjectLiteralElement(n.parent) && !ts.isTypeElement(n.parent)) isTaken = true;
      ts.forEachChild(n, visit);
    };
    visit(this.sf);
    const local = isTaken ? this.freeName(module, name) : name;
    this.addImport(module, name, true, local);
    return local;
  }
  /** The local name for an added import: `imported`, or `ember<Imported>` when the file already uses the word. */
  private freeName(module: string, imported: string): string {
    if (this.adds.get(module)?.some((s) => s.imported === imported)) return this.adds.get(module)!.find((s) => s.imported === imported)!.local;
    return this.hasWord(imported) ? `ember${imported[0]!.toUpperCase()}${imported.slice(1)}` : imported;
  }
  /**
   * Makes `imported` of the output's module `module` (from the functions directory, `_generated/server`) usable in this
   * file; its local name: the one an import already gives it, else its own, else `ember<Imported>` when the file binds that.
   */
  importHere(module: string, imported: string, type: boolean): string {
    const from = `${this.prefix}${module}`;
    const added = this.adds.get(from)?.find((s) => s.imported === imported);
    if (added) {
      this.addImport(from, imported, type, added.local);
      return added.local;
    }
    for (const st of this.sf.statements) {
      const nb = ts.isImportDeclaration(st) && (st.moduleSpecifier as ts.StringLiteral).text.replace(/\.js$/, "") === from ? st.importClause?.namedBindings : undefined;
      const own = nb && ts.isNamedImports(nb) ? nb.elements.find((s) => (s.propertyName ?? s.name).text === imported) : undefined;
      if (own && (type || !(own.isTypeOnly || own.parent.parent.isTypeOnly))) {
        this.pinned.add(own.name.text);
        return own.name.text;
      }
    }
    let bound = false;
    const visit = (n: ts.Node): void => {
      if (bound || (ts.isIdentifier(n) && n.text === imported && !(ts.isPropertyAccessExpression(n.parent) && n.parent.name === n) && !(ts.isPropertyAssignment(n.parent) && n.parent.name === n))) bound = true;
      else ts.forEachChild(n, visit);
    };
    visit(this.sf);
    const local = bound ? `ember${imported[0]!.toUpperCase()}${imported.slice(1)}` : imported;
    this.addImport(from, imported, type, local);
    return local;
  }
  /**
   * Code without semicolons: a statement that now starts with what would go on the one before it (`await f(x)` → `(x)(…)`) gets a
   * `;`. Asked of what is written, once the edits are made, so no rewrite has to think of it. `own`: the edits of a copy.
   */
  private separate(within: ts.Node, own?: Edits): void {
    const all = () => [...this.e.list, ...(own?.list ?? [])];
    const changed = all().filter((e) => e.end > e.start || e.text || e.parts);
    if (!changed.length) return;
    /** What is written for a statement, without comments: nothing for one that is removed. */
    const written = (st: ts.Statement): string => {
      const [start, end] = [st.getStart(this.sf), st.end];
      // (Also by a rearrange that keeps none of the code there: one that takes a statement out has the space after it too.)
      const over = all().find((e) => e.end > e.start && e.start <= start && e.end >= end && (e.parts ?? []).every((p) => typeof p === "string"));
      return (over ? (over.parts?.join("") ?? over.text) : this.e.renderWith(start, end, own?.list ?? [])).replace(/^(\s|\/\/.*(\n|$)|\/\*[^]*?\*\/)+/, "").trimEnd();
    };
    const visit = (n: ts.Node): void => {
      const list = ts.isBlock(n) || ts.isSourceFile(n) || ts.isCaseOrDefaultClause(n) || ts.isModuleBlock(n) ? n.statements : undefined;
      list?.forEach((st, i) => {
        const at = st.getStart(this.sf);
        if (!i || !ts.isExpressionStatement(st) || !changed.some((e) => e.start <= at && e.end >= list[i - 1]!.getStart(this.sf))) return;
        if (!/^[([`+\-/<]/.test(written(st)) || all().some((e) => !e.parts && e.end > e.start && e.start <= at && e.end >= st.end)) return;
        // (One that is removed took its `;` along: the last that is there counts.)
        const last = list.slice(0, i).findLast((x) => written(x));
        if (last && !written(last).endsWith(";") && !isClosed(last)) (own ?? this.e).prepend(at, ";", all());
      });
      ts.forEachChild(n, visit);
    };
    visit(within);
  }
  /** The synchronous copies of this file's mixed-ctx helpers (#238 item 5), each right after its original. */
  private twins(): void {
    for (const t of this.a.twins.values()) {
      const st = t.c.mixed!.stmt;
      if (st.getSourceFile() !== this.sf) continue;
      this.separate(st, t.edits);
      const copy = this.e.renderWith(st.getStart(this.sf), st.end, t.edits.list);
      const doc = `/** \`${t.c.mixed!.name.text}\` for queries and mutations (synchronous): added by \`ember migrate convex\`, ${t.c.callbacks ? "for calls that hand it synchronous functions; the others" : "actions"} keep the original. Keep the two in step. */`;
      this.e.insert(st.end, `\n\n${doc}\n${copy}`);
      this.count("synchronous copies of mixed-ctx helpers");
    }
  }
  private isV(e: ts.Expression): boolean {
    const imp = this.a.importOf(e);
    return !!imp && imp.name === "v" && (imp.module === "convex/values" || imp.module === "convex/server");
  }
  private text(n: ts.Node): string {
    return n.getText(this.sf);
  }

  /** Runs every rewrite and returns the new text (or null when nothing changed). */
  run(): string | null {
    this.a.syncEdits(
      this.sf,
      this.e,
      (w, n) => this.count(w, n),
      (module, imported, local) => {
        const name = local ?? this.freeName(module, imported);
        this.addImport(module, imported, false, name);
        return name;
      },
      (from, name) => {
        const module = from === "ember" ? EMBER_SERVER : `${this.prefix}_generated/server`;
        const local = this.typeHere(from, name) ?? this.freeName(module, name);
        this.addImport(module, name, true, local);
        return local;
      },
    );
    this.st.auth?.apply(this);
    const visit = (n: ts.Node) => {
      if (this.st.auth?.owns(n)) return; // its text went to auth.config.ts
      if (this.st.routes?.has(n)) return;
      if (this.dropped.has(n)) {
        const kept = this.dropped.get(n);
        if (kept) visit(kept);
        return;
      }
      if (ts.isCallExpression(n)) {
        this.call(n);
        this.streams(n);
      } else if (ts.isNewExpression(n)) this.newExpr(n);
      else if (ts.isBinaryExpression(n) && n.operatorToken.kind === ts.SyntaxKind.InstanceOfKeyword) this.instanceOf(n);
      else if (ts.isTypeReferenceNode(n)) this.typeRef(n);
      else if (ts.isBindingElement(n) && keyOf(n.propertyName ?? n.name) === "table") {
        const from = n.parent.parent;
        if (ts.isVariableDeclaration(from) && from.initializer && this.a.ctxPath(skipOuter(from.initializer))?.join(".") === "ctx.db") this.dbTable(n, "table");
      }
      else if (ts.isElementAccessExpression(n) && ts.isStringLiteralLike(n.argumentExpression) && n.argumentExpression.text === "table" && this.a.ctxPath(n.expression)?.join(".") === "ctx.db") this.dbTable(n, "table");
      else if (ts.isClassLike(n)) this.errorClass(n);
      else if (isFnNode(n)) this.hookType(n);
      else if (ts.isIdentifier(n) || ts.isPropertyAccessExpression(n)) this.helperArgs(n);
      if (isLostUse(this.a, n)) this.lostError(n);
      this.identity(n);
      ts.forEachChild(n, visit);
    };
    this.txnStates();
    visit(this.sf);
    const routes = this.st.routes?.apply(this.sf, this.e, (n) => this.deleteLine(n));
    if (routes) this.count("routes on Ember's own paths left out", routes);
    this.triggerRegistrations();
    this.triggerHelpers();
    this.separate(this.sf);
    this.twins();
    this.freeze();
    this.componentExports();
    this.imports();
    this.helperModules();
    this.packaged = packageFunctions(this.a, this.sf).filter(({ at }) => !this.e.consumed(at.getStart(this.sf), at.end));
    for (const [at, [end, text]] of this.said) if (!this.e.consumed(at, end)) this.e.replace(at, end, text);
    // (The imports it removes are statements too.)
    this.separate(this.sf);
    if (!this.e.size) return null;
    return this.e.apply();
  }

  /** The constants of the module not every use of which is known to leave them as they are (module-state.ts): once they are made, a write throws. */
  private freeze(): void {
    const isGone = (n: ts.Node): boolean => !ts.isSourceFile(n) && (!!this.st.auth?.owns(n) || !!this.st.routes?.has(n) || this.dropped.has(n) || isGone(n.parent));
    const all = this.a.caches.frozen.filter((s) => s.at.getSourceFile() === this.sf);
    const here = all.filter((s) => !isGone(s.at) && !this.e.consumed(s.at.getStart(this.sf), s.at.end));
    // (One that is taken out had only gone code to name it, as Better Auth's options, of which auth.config.ts has a copy.)
    for (const s of all) if (!here.includes(s) && !this.e.deleted(s.at.getStart(this.sf), s.at.end)) this.a.moduleState(s);
    const [first] = here;
    if (!first) return;
    const local = this.freeName(EMBER_SERVER, "deepFreeze");
    this.addImport(EMBER_SERVER, "deepFreeze", false, local);
    const names = here.map((s) => s.freeze).join(", ");
    this.e.insert(this.sf.text.length, `${this.sf.text.endsWith("\n") ? "" : "\n"}\n// Every shard of the isolate shares these: a write to one throws.\n${local}({ ${names} });\n`);
    this.count("module-level constants that are frozen", here.length);
    this.find(first.at, "review", "frozen-constant", `${here.map((s) => `\`${s.name}\``).join(", ")}: nothing is seen to write to ${here.length > 1 ? "them, and not every use of them" : "it, and not every use of it"} can be followed (\`${norm(first.use, 60)}\`, ${this.a.where(first.use)}). One isolate of Ember serves several shards, so ${here.length > 1 ? "they are" : "it is"} frozen as the module has loaded (\`deepFreeze\`): code that does write to an object or a list there throws, and has to make a copy of its own`);
    for (const { at, name, caught } of here)
      if (caught) this.find(at, "review", "frozen-constant-caught", `\`${name}\` is frozen, and \`${norm(caught, 60)}\` (${this.a.where(caught)}) is given it where a failure is caught: if something there writes to it, that throws, and this \`catch\` has it. Check that nothing there does, or give it a copy`);
  }

  // ------------------------------------------------------------------------------------------------- calls

  private call(n: ts.CallExpression): void {
    const sf = this.sf;
    const callee = skipOuter(n.expression);
    // v.* validators
    if (ts.isPropertyAccessExpression(callee) && this.isV(callee.expression)) {
      const name = callee.name.text;
      const [a0, a1] = n.arguments;
      if (name === "id" && a0 && ts.isStringLiteralLike(a0)) {
        if (a0.text === "_storage") {
          // Only the method part: `v` stays (an edit over it would make its import look unused).
          this.e.replace(callee.name.getStart(sf), n.end, "file()");
          this.count('v.id("_storage") → v.file()');
        } else if (a0.text === "_scheduled_functions") {
          this.e.replace(callee.name.getStart(sf), n.end, "string()");
          this.count('v.id("_scheduled_functions") → v.string()');
          this.find(n, "review", "scheduled-id", "job ids are strings in Ember (`ctx.scheduler.runAfter` returns a string): the field became v.string()");
        }
      } else if (name === "record" && a0 && a1) {
        this.e.delete(a0.getStart(sf), a1.getStart(sf));
        this.count("v.record(keys, values) → v.record(values)");
        const k = this.text(a0).replace(/\s+/g, "");
        if (!/^v\.string\(\)$/.test(k)) {
          const ids = /\bid\(/.test(k) ? "; code that walks validators no longer finds the table of those ids in `.key` (it is always v.string()), so one that erases a tenant's rows must check this record's keys by hand" : "";
          this.find(n, "review", "record-keys", `v.record keys were ${k}: Ember records have string keys (validated values only); check the keys in code${ids}`);
        }
      } else if (name === "bigint") {
        this.e.replace(callee.name.getStart(sf), callee.name.end, "int64");
        this.count("v.bigint() → v.int64()");
      } else if (name === "any") {
        this.count("v.any() (unknown in Ember)");
      }
      return;
    }
    const segs = this.a.chain(n);
    if (segs && segs[0] === "ctx" && segs[1] === "db" && ts.isPropertyAccessExpression(callee)) this.dbCall(n, callee, segs);
    if (segs && segs.join(".") === "ctx.storage.generateUploadUrl" && this.inSyncCode(n)) {
      this.find(n, "review", "upload-url", "ctx.storage.generateUploadUrl() returns an upload ticket `{ url, headers, storageId, ... }` in Ember, not a URL string: the client uploads with the ticket (contracts.md \"Files\")");
    }
    if (isStorageGet(this.a, n) && !isStoredFileEnough(this.a, n)) {
      this.e.insert(n.end, ".then((file) => file?.blob() ?? null)");
      this.count("ctx.storage.get → its blob()");
    }
    if (segs && segs[0] === "ctx" && segs[1] === "vectorSearch") {
      this.find(n, "review", "vector-search", "ctx.vectorSearch(table, index, query) takes `{ vector | text, limit, filter }` in Ember (PLAN §6) and returns `{ _id, _score }` like Convex: check the filter form");
    }
    const imp = this.a.importOf(callee);
    if (imp && imp.name === "cronJobs" && n.arguments.length === 0) {
      this.e.insert(n.arguments.pos, '{ shard: "global:main" }');
      this.count('cronJobs() → cronJobs({ shard: "global:main" })');
      this.find(n, "info", "cron-shard", 'crons run in a shard in Ember: they were pinned to "global:main" (change it per cron with { shard })');
    }
    if (imp?.name === "defineTable" && imp.module === "convex/server") this.bodies(n);
    if (imp && CUSTOM_BUILDERS.has(imp.name)) this.customBuilder(n, imp.name);
    else if (isFactory(this.a, n.expression)) this.definition(n);
    else if (isMadeFromItself(this.a, n.expression)) this.endless(n);
    else this.wrappedBuilder(n);
    this.customHelper(n, imp?.name);
    this.builtByAssigned(n);
    if (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression)) this.cronCall(n, callee);
  }

  /**
   * Inside a function the output makes synchronous: the innermost candidate around `n` converts (`Analysis.converts`:
   * not a mixed-ctx helper left as it is, whose body actions keep running asynchronously).
   */
  private inSyncCode(n: ts.Node): boolean {
    for (let p: ts.Node | undefined = n; p; p = p.parent) {
      const c = isFnNode(p) ? this.a.candidates.get(p) : undefined;
      if (c) return this.a.converts(c);
    }
    return false;
  }

  /** `ctx.db.table("books")` of Convex: the database of one table (#668). */
  private dbTable(n: ts.Node, table: string): void {
    this.find(n, "manual", "db-table", `\`${this.text(n).slice(0, 60)}\`: Ember's ctx.db has no \`table()\`, so this throws when it runs. Name the table in the call: \`ctx.db.query(${table})\`, \`ctx.db.insert(${table}, value)\`, \`ctx.db.get(${table}, id)\`, \`ctx.db.patch(${table}, id, value)\``);
  }
  /** `ctx.db.table(name)` and `ctx.db.system.*`. (`ctx.db.get("table", id)` stays as it is written: Ember has it, and checks the table.) */
  private dbCall(n: ts.CallExpression, callee: ts.PropertyAccessExpression, segs: string[]): void {
    const sf = this.sf;
    const method = segs[2];
    const args = n.arguments;
    if (method === "table" && segs.length === 3) return this.dbTable(n, args[0] ? this.text(args[0]) : "table");
    if (method !== "system" || segs.length !== 4) return;
    // callee = <ctx>.db.system.<op>
    const sys = callee.expression;
    const db = ts.isPropertyAccessExpression(sys) ? sys.expression : undefined;
    const ctx = db && ts.isPropertyAccessExpression(db) && db.name.text === "db" ? db.expression : undefined;
    const op = segs[3];
    if (op === "table") {
      this.find(n, "manual", "system-table", `\`${this.text(n).slice(0, 60)}\`: Ember has no ctx.db.system, nor \`table()\`; use ctx.storage.getMetadata(id) or ctx.scheduler.get(id)`);
      return;
    }
    if (!ctx) {
      this.find(n, "manual", "system-table", `\`${this.text(n).slice(0, 60)}\`: Ember has no ctx.db.system; use ctx.storage.getMetadata(id) or ctx.scheduler.get(id) (needs ctx, not just db)`);
      return;
    }
    const c = this.text(ctx);
    if (op === "get") {
      let table: string | undefined;
      let idArg: ts.Expression | undefined;
      if (args.length === 2 && ts.isStringLiteralLike(args[0]!)) {
        table = args[0]!.text;
        idArg = args[1];
      } else if (args.length === 1) {
        idArg = args[0];
        const t = this.idTableOf(idArg!);
        table = t;
      }
      if (table === "_storage" && idArg) {
        this.e.replace(callee.getStart(sf), callee.end, `${c}.storage.getMetadata`);
        if (args.length === 2) this.e.delete(args[0]!.getStart(sf), args[1]!.getStart(sf));
        this.count("ctx.db.system.get(_storage) → ctx.storage.getMetadata");
        this.find(n, "info", "storage-metadata", "ctx.storage.getMetadata(id) has the `_storage` fields (`_id`, `_creationTime`, `contentType`, `sha256`, `size`), but `sha256` is lowercase hex (base64 in Convex) and `size`/`sha256` are null until the upload is checked");
        return;
      }
      if (table === "_scheduled_functions" && idArg) {
        this.e.replace(callee.getStart(sf), callee.end, `${c}.scheduler.get`);
        if (args.length === 2) this.e.delete(args[0]!.getStart(sf), args[1]!.getStart(sf));
        this.count("ctx.db.system.get(_scheduled_functions) → ctx.scheduler.get");
        this.find(n, "info", "scheduler-get", "ctx.scheduler.get(id) (PLAN §22 L7): `id` instead of `_id`, `args` is the object passed (Convex keeps `[args]`), plus `attempts`");
        return;
      }
      this.find(n, "manual", "system-table", `\`${this.text(n).slice(0, 80)}\`: cannot tell whether the id is a file or a job; use ctx.storage.getMetadata(id) or ctx.scheduler.get(id)`);
      return;
    }
    if (op === "query") {
      const t = args[0] && ts.isStringLiteralLike(args[0]) ? args[0].text : undefined;
      const outer = n.parent && ts.isPropertyAccessExpression(n.parent) && n.parent.name.text === "collect" && n.parent.parent && ts.isCallExpression(n.parent.parent) ? n.parent.parent : undefined;
      if (t === "_scheduled_functions" && outer && outer.arguments.length === 0) {
        // ctx.scheduler.list has no cursor: 1000 (LIST_SCHEDULED_MAX) is as far as one call goes, so this is not an exact
        // port of an unbounded .collect(); the comment and the finding say so.
        this.e.replace(n.getStart(sf), outer.end, `${c}.scheduler.list({ limit: 1000 /* at most 1000 jobs: Convex's .collect() returned all of them */ })`);
        this.count("ctx.db.system.query(_scheduled_functions).collect() → ctx.scheduler.list()");
        this.find(n, "review", "scheduler-list", "`.collect()` over `_scheduled_functions` became `ctx.scheduler.list({ limit: 1000 })`, which returns at most 1000 jobs (the maximum; there is no cursor to page past it), oldest first, where Convex returned all of them: if the shard can hold more, narrow it with `{ state }` or keep the ids you need in a table of your own");
        return;
      }
      this.find(n, "manual", "system-table", `\`${this.text(n.parent ?? n).slice(0, 80)}\`: Ember has no ctx.db.system.query; ${t === "_scheduled_functions" ? "use ctx.scheduler.list({ state?, limit? }) and filter in code" : "files are not listable: keep their ids in a table of your own"}`);
    }
  }

  /** `_storage` / `_scheduled_functions` when the id's type or declaration says so. */
  private idTableOf(e: ts.Expression): string | undefined {
    const texts: string[] = [];
    try {
      texts.push(this.a.checker.typeToString(this.a.checker.getTypeAtLocation(e)));
    } catch {
      /* unresolved */
    }
    const x = skipOuter(e);
    if (ts.isIdentifier(x) || ts.isPropertyAccessExpression(x)) {
      const d = this.a.declOf(ts.isPropertyAccessExpression(x) ? x.name : x);
      if (d) texts.push(d.getText());
      // an argument validated with v.id("_storage") / v.file()
      if (d && ts.isBindingElement(d)) texts.push(this.argValidatorText(d) ?? "");
    }
    const all = texts.join(" ");
    if (/_scheduled_functions/.test(all) && /_storage/.test(all)) return undefined; // (an id of either)
    if (/_scheduled_functions/.test(all)) return "_scheduled_functions";
    if (/_storage|\bv\.file\(\)|FileId/.test(all)) return "_storage";
    return undefined;
  }
  /** For `handler: (ctx, { fileId }) =>`, the text of `args: { fileId: v.id("_storage") }`. */
  private argValidatorText(d: ts.BindingElement): string | undefined {
    const name = keyOf(d.propertyName ?? d.name);
    if (name === undefined) return undefined;
    for (let p: ts.Node | undefined = d; p; p = p.parent) {
      if (ts.isObjectLiteralExpression(p)) {
        for (const prop of p.properties) {
          if (ts.isPropertyAssignment(prop) && keyOf(prop.name) === "args" && ts.isObjectLiteralExpression(prop.initializer)) {
            const f = prop.initializer.properties.find((q) => keyOf(q.name) === name);
            if (f) return f.getText();
          }
        }
      }
    }
    return undefined;
  }

  // --------------------------------------------------------------------------------------------- errors

  private newExpr(n: ts.NewExpression): void {
    if (!isConvexError(this.a, n.expression)) return;
    const { sf } = this;
    const arg = n.arguments?.[0];
    const make = this.errorFor(n, arg);
    if (arg) this.e.replace(n.getStart(sf), arg.getStart(sf), `${make}(`);
    else this.e.replace(n.getStart(sf), n.end, `${make}()`);
    this.count("ConvexError → errors.X");
  }
  /** What makes the error of the payload `arg`: `errors.NotFound`. */
  private errorFor(n: ts.Node, arg: ts.Expression | undefined, payload = arg ? `\`${this.text(arg).replace(/\s+/g, " ").slice(0, 60)}\`` : "no data"): string {
    const code = arg ? codeOf(arg) : undefined;
    const final = code?.code ?? "AppError";
    const site = this.st.errors.get(final) ?? { code: final, raw: new Set<string>(), sites: [] };
    if (code) site.raw.add(code.raw);
    site.sites.push(`${this.a.name(this.sf.fileName)}:${this.a.line(n)}`);
    this.st.errors.set(final, site);
    this.addImport(`${this.prefix}${this.st.errorsModule}`, "errors", false, this.errorsLocal);
    if (!code) this.find(n, "review", "error-without-code", `ConvexError without a code (${payload}): it became ${this.errorsLocal}.AppError(data) with the same payload; give it a code of its own in ${this.st.errorsModule}.ts`);
    return `${this.errorsLocal}.${final}`;
  }
  /** `class Missing extends ConvexError<string>`: made from the error that `new ConvexError(...)` becomes (error-classes.ts). */
  private errorClass(c: ts.ClassLikeDeclaration): void {
    const of = errorClassOf(this.a, c);
    if (!of) return;
    const { sf } = this;
    const { base, supers, refused } = of;
    const name = c.name ? `\`${c.name.text}\`` : "this class";
    if (refused) {
      if (!base) this.find(c.name ?? c, "manual", "error-class", `${name} comes from \`ConvexError\`, which is now Ember's \`AppError\`, and ${refused.why} (line ${this.a.line(refused.at)}): what it has there goes to the caller in place of what the error was made with. Give it another name`);
      else this.find(c.name ?? c, "manual", "error-class", `${name} extends \`ConvexError\`, whose constructor takes \`(data)\`, and Ember's \`AppError\` takes \`(code, message, data)\`. It was not rewritten, since ${refused.why} (line ${this.a.line(refused.at)}): as it is, the caller does not get the payload in \`error.data\` that it got from Convex. Call \`super(code, message, data)\`, with a \`code\` in PascalCase`);
      return;
    }
    if (!base) return;
    const module = `${this.prefix}${this.st.errorsModule}`;
    const local = this.freeName(module, "ErrorBase");
    this.addImport(module, "ErrorBase", false, local);
    this.st.errorBase = true;
    this.e.replace(base.expression.getStart(sf), base.expression.end, local);
    for (const s of supers) {
      this.e.insert(s.arguments[0]!.getStart(sf), `${this.errorFor(s, s.arguments[0])}(`);
      this.e.insert(s.end, ")");
    }
    if (!c.members.some(ts.isConstructorDeclaration)) {
      const isTs = /\.[cm]?tsx?$/.test(sf.fileName);
      const type = base.typeArguments?.[0] ? this.text(base.typeArguments[0]) : "any";
      this.e.insert(c.members.pos, `\n  constructor(data${isTs ? `: ${type}` : ""}) {\n    super(${this.errorFor(c, undefined, "what each call of the class gives")}(data));\n  }${c.members.length ? "" : "\n"}`);
    }
    this.count("class … extends ConvexError → ErrorBase");
  }
  private lostError(n: ts.Node): void {
    this.find(n, "manual", "error-value", `\`${this.text(n).replace(/\s+/g, " ").slice(0, 80)}\`: ${ts.isCallExpression(n) || ts.isExportDeclaration(n) ? "it gives `ConvexError` too" : "`ConvexError` is used as a value here"}, so code that is not rewritten may make one with \`(data)\`. Ember's \`AppError\`, which it is now, takes \`(code, message, data)\`: the payload would be the code, and \`error.data\` undefined. Make the errors with \`errors.X(data)\` of ${this.st.errorsModule}.ts, or \`new AppError(code, message, data)\`, and tell them apart with \`isAppError(e)\``);
  }

  private instanceOf(n: ts.BinaryExpression): void {
    if (!isConvexError(this.a, n.right)) return;
    const sf = this.sf;
    this.e.replace(n.getStart(sf), n.left.getStart(sf), "isAppError(");
    this.e.replace(n.left.end, n.end, ")");
    this.addImport(EMBER_SERVER, "isAppError", false);
    this.count("instanceof ConvexError → isAppError()");
  }

  // ---------------------------------------------------------------------------------------------- types

  private typeRef(n: ts.TypeReferenceNode): void {
    const name = n.typeName.getText(this.sf);
    const arg = n.typeArguments?.[0];
    if (!arg || !ts.isLiteralTypeNode(arg) || !ts.isStringLiteral(arg.literal)) return;
    const table = arg.literal.text;
    if ((name === "Id" || name === "GenericId") && table === "_storage") {
      this.e.replace(n.getStart(this.sf), n.end, "FileId");
      this.addImport(EMBER_SERVER, "FileId", true);
      this.count('Id<"_storage"> → FileId');
    } else if ((name === "Id" || name === "GenericId") && table === "_scheduled_functions") {
      this.e.replace(n.getStart(this.sf), n.end, "string");
      this.count('Id<"_scheduled_functions"> → string');
    } else if (name === "Doc" && table === "_storage") {
      this.e.replace(n.getStart(this.sf), n.end, "FileMetadata");
      this.addImport(EMBER_SERVER, "FileMetadata", true);
      this.count('Doc<"_storage"> → FileMetadata');
    } else if (name === "Doc" && table === "_scheduled_functions") {
      this.find(n, "manual", "system-table", 'Doc<"_scheduled_functions">: use the return type of ctx.scheduler.get (PLAN §22 L7)');
    }
  }

  /** `identity.email` on `ctx.auth.getUserIdentity()`: Ember's Identity keeps profile fields in `claims`. */
  private identity(n: ts.Node): void {
    const u = usesOfIdentities(this.a).get(n);
    if (u && movesClaim(this.a, u)) this.moveClaim(n);
    else if (u?.field !== undefined) this.identityField(n, u.field, !!u.tested);
    else if (u) this.identityWhole(n, !!u.taken);
    else if (ts.isPropertyAccessExpression(n)) this.identityParam(n);
  }
  /** It goes where what is read of it is not seen, or `getUserIdentity` itself does. */
  private identityWhole(n: ts.Node, taken: boolean): void {
    const how = taken
      ? "what this answers when it is called is not followed: call `ctx.auth.getUserIdentity()` where the identity is needed"
      : "the identity goes there whole, and what is read of it is not seen. Every other claim of Convex's is `undefined` on it: read what is needed by name (`identity.claims?.email`), and hand that on";
    this.find(n, "manual", "identity-whole", `\`${norm(n, 60)}\`: Ember's Identity is { subject, issuer?, claims? }: ${how}`);
  }
  /** `who.email` → `who.claims?.email`; the claims of a pattern move together. */
  private moveClaim(n: ts.Node): void {
    this.count("identity claims → identity.claims");
    if (ts.isPropertyAccessExpression(n)) return this.e.replace(n.expression.end, n.name.getStart(this.sf), `${n.questionDotToken ? "?." : "."}claims?.`);
    if (ts.isElementAccessExpression(n)) return this.e.replace(n.expression.end, n.argumentExpression.getStart(this.sf), `${n.questionDotToken ? "?." : "."}claims?.[`);
    const all = (n.parent as ts.ObjectBindingPattern).elements.filter((x) => {
      const u = usesOfIdentities(this.a).get(x);
      return !!u && movesClaim(this.a, u);
    });
    const [first] = all;
    if (n === first) return this.e.replace(n.getStart(this.sf), n.end, `claims: { ${all.map((x) => this.text(x)).join(", ")} } = {}`);
    // (Its comma goes too: one is before it.)
    const list = (n.parent as ts.ObjectBindingPattern).elements;
    this.e.replace(list[list.indexOf(n as ts.BindingElement) - 1]!.end, n.end, "");
  }
  /** The same, on a parameter typed `UserIdentity`. */
  private identityParam(n: ts.PropertyAccessExpression): void {
    if (!ts.isIdentifier(n.expression) || !this.sf.text.includes("UserIdentity")) return;
    const d = this.a.symbolOf(n.expression)?.declarations?.[0];
    if (d && ts.isParameter(d) && d.type && /\bUserIdentity\b/.test(d.type.getText())) this.identityField(n, n.name.text, isTested(this.a, n));
  }
  private identityField(n: ts.Node, field: string, tested: boolean): void {
    if (IDENTITY_FIELDS.has(field) || ["then", "catch", "finally"].includes(field)) return; // (of the Promise)
    // A check on it fails open: `if (identity.banned) throw`.
    const what = tested ? `it is \`undefined\` here and it decides something, so the check always passes or always fails until this is done: ${claimAdvice(field)}` : `use ${claimRead(field)}`;
    this.find(n, tested ? "manual" : "review", "identity-field", `\`${this.text(n)}\`: Ember's Identity is { subject, issuer?, claims? }: ${what}`);
  }

  // ------------------------------------------------------------------------------------------------ crons

  private cronCall(n: ts.CallExpression, callee: ts.PropertyAccessExpression): void {
    const method = callee.name.text;
    if (!["daily", "weekly", "monthly", "hourly", "interval"].includes(method)) return;
    const init = this.a.constInit(callee.expression as ts.Identifier);
    if (!init || !ts.isCallExpression(skipOuter(init)) || this.a.importOf((skipOuter(init) as ts.CallExpression).expression)?.name !== "cronJobs") return;
    const sched = n.arguments[1] && skipOuter(n.arguments[1]);
    if (!sched || !ts.isObjectLiteralExpression(sched)) return;
    const sf = this.sf;
    for (const p of sched.properties) {
      if (!ts.isPropertyAssignment(p)) continue;
      const key = keyOf(p.name);
      if (key === "hourUTC" || key === "minuteUTC") {
        this.e.replace(p.name.getStart(sf), p.name.end, key === "hourUTC" ? "hour" : "minute");
        this.count(`crons ${key} → ${key.replace("UTC", "")}`);
      } else if (key === "dayOfWeek" && ts.isStringLiteralLike(p.initializer)) {
        const d = WEEKDAYS[p.initializer.text.toLowerCase()];
        if (d !== undefined) {
          this.e.replace(p.initializer.getStart(sf), p.initializer.end, String(d));
          this.count("crons dayOfWeek name → number");
        }
      } else if (key === "seconds" && method === "interval") {
        const v = ts.isNumericLiteral(p.initializer) ? Number(p.initializer.text) : NaN;
        if (v > 0 && v % 60 === 0) {
          this.e.replace(p.getStart(sf), p.end, `minutes: ${v / 60}`);
          this.count("crons interval seconds → minutes");
        } else this.find(p, "manual", "cron-seconds", "crons.interval in seconds: Ember's smallest interval is one minute ({ minutes } or { hours })");
      }
    }
  }

  // ---------------------------------------------------------------------------------------- convex-helpers

  /**
   * customQuery(base, customCtx(fn)) → base.use(...); customMutation(base, customCtx(triggers.wrapDB)) → base; one held
   * by a constant is called through it (`X.input(ctx, args)`); one that does not convert whole → base.use(notMigrated("name")), which refuses every call (builders.ts).
   */
  private customBuilder(n: ts.CallExpression, which: string): void {
    const sf = this.sf;
    const plan = planBuilder(this.a, n, which);
    const isAction = which === "customAction";
    if (plan.form === "refuse") {
      const [builder, behind] = this.refusedBuilder(n, which, n.arguments[0], plan.base, plan.reasons.join("; "));
      const list = behind.length ? ` The ${builtWith(behind)}.` : "";
      return this.find(n, "manual", "custom-builder", `${builder} (${which}) was not converted, and refuses every call until you port it to a \`.use()\` middleware (docs/design/dx.md §3.8): ${plan.reasons.join("; ")}.${list}`);
    }
    const base = n.arguments[0]!;
    // A name, a member or a call takes `.use` as it is; the rest needs parentheses.
    const open = isPlain(base) ? "" : "(";
    // (One that is a function of what each definition passes gets nothing from what is built on it.)
    const close = `${open && ")"}${isFactory(this.a, base) ? "({})" : ""}`;
    const extra = plan.form === "base" || !plan.takes.extra ? undefined : freshName(this.a, "extra", [plan.form === "ctx" ? (plan.name ?? plan.fn) : (plan.custom.name ?? plan.custom.input)]);
    this.e.replace(n.getStart(sf), base.getStart(sf), `${extra && plan.form !== "base" ? `(${extra}: ${this.extraType(plan)}) => ` : ""}${open}`);
    if (plan.form === "base" && plan.of === "states") {
      this.e.rearrange(base.end, n.end, [close + this.alwaysAsked(plan.states.states)]);
      this.dropped.set(n.arguments[1]!, this.keptIn(n.arguments[1]!));
      this.count("customMutation(…, { args, input }) that keeps values for its triggers → builder");
      return this.keptItem(n, plan.states.states);
    }
    if (plan.form === "base") {
      this.e.replace(base.end, n.end, close);
      if (plan.of === "NoOp") return this.count("custom builders with NoOp → builder");
      this.count("customMutation(…, triggers.wrapDB) → builder (triggers are native)");
      return;
    }
    // The wrapper's own names hide none that the function uses from outside (`ctx` or `args` of a function around it).
    const held = plan.form === "ctx" ? plan.name : plan.custom.name;
    const moved = [held ?? (plan.form === "ctx" ? plan.fn : plan.custom.input)];
    const ctx = freshName(this.a, "ctx", moved);
    if (plan.form === "ctx") {
      const fn = held ?? plan.fn;
      this.e.replace(base.end, fn.getStart(sf), `${close}${isAction ? `.use(async (${ctx}) => ({ /* added to the incoming ctx */ ctx: await (` : `.use((${ctx}) => ({ /* added to the incoming ctx */ ctx: (`}`);
      this.e.replace(fn.end, n.end, `)(${ctx}${extra ? `, ${extra}` : ""}) }))`);
      this.count(`${which}(customCtx) → .use()`);
      this.find(n, "review", "custom-ctx", `${which}(…, customCtx(fn)) became \`.use((ctx) => ({ ctx: fn(ctx) }))\` (docs/design/dx.md §3.8): \`.use()\` adds the returned \`ctx\` fields to the incoming ctx (\`{ ...ctx, ...added }\`, like customCtx), so \`ctx.db\`/\`ctx.auth\` stay; check that \`fn\` does not rely on anything else of convex-helpers`);
      return;
    }
    const { custom, does, takes } = plan;
    const { object: m, input } = custom;
    const only = held && plan.only ? `${this.text(held)}.args` : plan.only;
    const args = freshName(this.a, "args", moved, typeof only === "string" ? [only] : []);
    // Those it declares, as convex-helpers picks them: the others are the function's own, which a caller chooses.
    const k = only === "k" ? "name" : "k";
    const declares = typeof only === "string" ? `Object.hasOwn(${only}, ${k})` : `${JSON.stringify(only)}.includes(k)`;
    const given = !only ? args : only.length === 0 ? `{} as typeof ${args}` : `Object.fromEntries(Object.entries(${args}).filter(([${k}]) => ${declares})) as typeof ${args}`;
    // `onSuccess` gets the ctx `input` got, and the answer.
    const added = freshName(this.a, "added", moved);
    // (Its `args` are those the call came with: a handler of convex-helpers changes a copy.)
    const was = takes.hookArgs ? freshName(this.a, "given", moved, [args, added]) : undefined;
    const names: Record<string, string> = { ctx: ctx === "ctx" ? "ctx" : `ctx: ${ctx}`, args: was ? `args: ${was}` : args === "args" ? "args" : `args: ${args}`, result: "result" };
    const told = takes.onSuccess.length ? `{ ${takes.onSuccess.map((x) => names[x]).join(", ")} }` : "";
    const [before, after] = does.onSuccess
      ? [`{ ${was ? `const ${was} = { ...${args} }; ` : ""}const ${added} = ${isAction ? "await " : ""}`, `; return { ctx: ${added}.ctx, onSuccess: (${told.includes("result") ? "_ctx, result" : ""}) => ${added}.onSuccess?.(${told}) }; }`]
      : isAction ? ["({ ctx: (await ", ").ctx })"] : ["({ ctx: ", ".ctx })"];
    const isAsked = takes.input > 1 || (does.onSuccess && takes.onSuccess.includes("args"));
    const params = isAsked ? `${ctx}, ${args}` : takes.input || takes.onSuccess.includes("ctx") ? ctx : "";
    const start = `handler: ${isAction ? "async " : ""}(${params}) => ${before}`;
    const end = `(${[ctx, given, extra].slice(0, takes.input).join(", ")})${after}`;
    if (held) {
      const name = this.text(held);
      this.e.replace(base.end, held.getStart(sf), `${close}.use({ ${custom.args ? `args: ${name}.args, ` : ""}${start}`);
      this.e.replace(held.end, n.end, `.input${end} })`);
    } else {
      this.e.replace(base.end, m.getStart(sf), `${close}.use(`);
      if (ts.isCallExpression(skipOuter(n.arguments[1]!))) this.e.replace(m.end, n.end, ")");
      if (ts.isPropertyAssignment(input)) {
        this.e.replace(input.getStart(sf), input.initializer.getStart(sf), `${start}(`);
        this.e.insert(input.initializer.end, `)${end}`);
      } else if (ts.isMethodDeclaration(input)) {
        // (A function there: what a method gets has no type from the call.)
        this.e.insert(input.getStart(sf), `${start}(`);
        this.e.replace(input.name.getStart(sf), input.name.end, "function ");
        this.e.insert(input.end, `)${end}`);
      } else {
        // (`input` may have a synchronous copy, whose name was written there as `input: inputSync`: here, or in the copy of the function around.)
        const copy = [...this.a.twins.values()].flatMap((t) => t.refs).find((r) => r.id === input.name)?.local;
        for (const e of [this.e, ...[...this.a.twins.values()].filter((t) => t.c.node.getSourceFile() === sf).map((t) => t.edits)]) e.drop(input.getStart(sf), input.end);
        this.e.replace(input.getStart(sf), input.end, `${start}${copy ?? input.name.text}${end}`);
      }
    }
    if (plan.states) {
      // (After it: what makes one does nothing else.)
      this.e.insert(n.end, this.alwaysAsked(plan.states.states));
      this.keptItem(n, plan.states.states);
    }
    this.count(`${which}({ args, input }) → .use({ args, handler })`);
    this.find(n, "review", "custom-input", `${which}(…, { args, input }) became \`.use({ args, handler })\` (docs/design/dx.md §3.8): the arguments it declares stay in the handler's \`args\` (convex-helpers takes them away; no handler here can tell)`);
  }

  /** `.use((ctx) => { ctx.txn.get(touchedState); })`: each is there in every mutation of the builder, and so its flush runs, as `onSuccess` did. */
  private alwaysAsked(states: readonly State[]): string {
    const asked = states.filter(isFlushed);
    for (const s of asked) if (s.at.getSourceFile() !== this.sf) this.addImport(this.modulePath(s.at.getSourceFile()), s.name, false);
    return asked.length ? `.use((ctx) => { ${namesOf(asked).map((x) => `ctx.txn.get(${x});`).join(" ")} })` : "";
  }
  /** The function in `n` whose `onSuccess` becomes a flush: it is taken out, and what it does is not. */
  private keptIn(n: ts.Node): ts.Node | undefined {
    return appStates(this.a).states.find((s) => s.of && n.getSourceFile() === s.of.input.getSourceFile() && n.pos <= s.of.input.pos && s.of.input.end <= n.end)?.of?.input;
  }
  private keptItem(n: ts.CallExpression, states: readonly State[]): void {
    const flushed = states.filter(isFlushed);
    const kept = states[0]?.of;
    const names = namesOf(states).map((x) => `\`${x}\``).join(", ");
    const what = kept ? `${names} (defineTxnState, \`keep: true\`): one object with ${states.map((s) => `\`${s.key}\``).join(", ")}, made on the first \`ctx.txn.get\` of a mutation${flushed.length ? ", written out before it commits by what `onSuccess` did," : ""} and the same one until then` : `${names} (defineTxnState): made on the first \`ctx.txn.get\` of a mutation${flushed.length ? `, and flushed ${flushed.length > 1 ? "in the same order " : ""}before it commits` : ""}`;
    this.find(n, "review", "txn-state", `what it kept for its triggers became ${what}. ${flushed.length ? "This builder asks for it in each of its mutations (`.use()`), as `onSuccess` ran in each. " : ""}In Ember it is there in every mutation, also in one built without this builder${flushed.length ? ", where it is flushed only when something asked for it" : ""}${caughtWrites(this.a).at ? "" : ". A `catch` after a write whose trigger filled it and then threw makes the mutation fail (`TxnStateRolledBack`)"}`);
  }
  /** A trigger reads what builders keep for it (`by`): one item for each trigger, and one change for all of them. */
  private addedItem(fn: FnNode, on: string, names: string, by: readonly string[]): void {
    const many = by.length > 1;
    const who = by.length ? `the builder${many ? "s" : ""} ${some(by)}` : "a function builder";
    this.find(fn, "manual", "trigger", `the trigger on ${on} reads ${names}, which ${who} added to the \`ctx\` given to \`wrapDB\`. In Ember triggers run for every write (jobs and dashboard edits too), with a \`ctx\` of their own, so it refuses every write to the table until you rewrite it. This item, those of the other triggers that read what ${many ? "they" : "it"} added, and the one of ${many ? "each builder" : "the builder"} are one change: keep that in a \`defineTxnState("runs", { create, flush, keep: true })\` whose \`flush\` does what \`onSuccess\` did, read it in the triggers with \`ctx.txn.get(runsState)\`, and make ${many ? "each" : "the"} builder \`mutation.use((ctx) => { ctx.txn.get(runsState); })\` (docs/migrate-from-convex.md "A builder that keeps what its triggers add"). For who is calling, a trigger has \`ctx.auth\``);
  }
  /** `// @ts-expect-error` before one of them → `@ts-ignore`: the error may be gone with what made it. */
  private ignores(...before: ReadonlyArray<ts.Node | undefined>): void {
    const WORD = "@ts-expect-error";
    const { text } = this.sf;
    for (const n of new Set(before)) {
      for (const c of (n && ts.getLeadingCommentRanges(text, n.pos)) ?? []) {
        const i = text.slice(c.pos, c.end).indexOf(WORD);
        if (i >= 0) this.e.replace(c.pos + i, c.pos + i + WORD.length, "@ts-ignore");
      }
    }
  }
  /** `ctx.touched` → `ctx.txn.get(touchedState)`, what makes and flushes it → `defineTxnState` (states.ts). */
  private txnStates(): void {
    const sf = this.sf;
    const { states, gone, moved, tests } = appStates(this.a);
    if (!states.length) return;
    const here = (n: ts.Node): boolean => n.getSourceFile() === sf;
    const made = new Map<ts.Statement, string[]>();
    for (const s of states) {
      if (here(s.at) && !s.of) {
        const text = `/** What \`${s.key}\` of \`ctx\` was: one value per transaction (contracts.md "Transaction state"). */\nexport const ${s.name} = ${this.generatedName("defineTxnState")}(${JSON.stringify(s.label)}, {\n  create: ${s.create},\n${s.flush ? `  flush: ${s.flush},\n` : ""}${s.order ? `  order: ${s.order},\n` : ""}});`;
        made.set(s.at, [...(made.get(s.at) ?? []), text]);
        this.count("a value kept for triggers → defineTxnState");
      }
      for (const r of readsOfState(this.a, s.key).reads.filter(here)) {
        const get = `${r.questionDotToken ? "?." : "."}${readText(s)}`;
        const on = skipOuter(r.expression);
        // (`(ctx as { touched?: Set<string> }).touched`: of that type it has no `txn`.)
        if (this.isMutationCtx(r.expression)) this.e.replace(r.expression.end, r.name.end, get);
        else this.e.rearrange(r.expression.getStart(sf), r.name.end, ["(", [on.getStart(sf), on.end], ` as unknown as ${this.importHere("_generated/server", "MutationCtx", true)})${get}`]);
        if (!here(s.at)) this.addImport(this.modulePath(s.at.getSourceFile()), s.name, false);
        this.count("ctx.<value> → ctx.txn.get(…)");
      }
    }
    for (const { at, ctx, fn } of tests.filter((x) => here(x.at))) {
      this.e.rearrange(at.getStart(sf), at.end, [[ctx.getStart(sf), ctx.end]]);
      // (`: LibraryCtx`, or a Promise of it: it answers what it is given, which has none of them.)
      if (fn.type) this.e.rearrange(fn.type.pos - 1, fn.type.end, []);
      this.ignores(ts.findAncestor(at, ts.isStatement), ts.findAncestor(fn, ts.isStatement));
      const keys = states.map((s) => `\`ctx.${s.key}\` is \`ctx.${readText(s)}\``).join(", ");
      this.find(at, "review", "txn-state", `${this.a.nameOf(fn)} gives back the \`ctx\` it is given: no code of the app calls it, and its tests may. In Ember the triggers run for every write, also for those of \`t.run\`, and what they fill is flushed at the end, which this function did not do: a test that counts rows may see those of the flush. There ${keys}`);
    }
    // A type that has them (`MutationCtx & { touched: Set<string> }`) is that of a `ctx` that has none. (A trigger's is `TriggerCtx`.)
    const typed = new Map<ts.TypeNode, string[]>();
    for (const s of states) for (const t of readsOfState(this.a, s.key).types) if (here(t)) typed.set(t, [...(typed.get(t) ?? []), s.key]);
    const ofTriggers = new Set<ts.Node>([...this.a.triggerRegistrations.flatMap((r) => (r.fn ? [r.fn] : [])), ...this.a.innerDb.all().keys()]);
    for (const [t, keys] of typed) {
      if (ts.findAncestor(t.parent, (p) => typed.has(p as ts.TypeNode) || (ts.isParameter(p) && ofTriggers.has(p.parent)))) continue;
      // (In code that is taken out, or written anew, it is gone: `new Triggers<DataModel, LoanCtx>()`.)
      this.e.wrap(t.getStart(sf), t.end, "Omit<", `, ${keys.map((k) => JSON.stringify(k)).join(" | ")}>`);
    }
    // (What is written right after a statement that is taken out goes with that edit, whose place it would share.)
    const cuts = new Map<number, ts.Node>();
    const out = new Set([...gone, ...moved].filter(here));
    for (const n of out) {
      if (gone.has(n)) this.dropped.set(n, this.keptIn(n));
      if (ts.isStatement(n)) {
        const texts = made.get(n as ts.Statement);
        made.delete(n as ts.Statement);
        if (texts) this.e.rearrange(n.getStart(sf), n.end, [texts.join("\n")]);
        else if (!states.some((s) => s.of?.at === n)) cuts.set(this.afterStatement(n), n);
      }
    }
    for (const o of new Set([...out].filter((n) => ts.isObjectLiteralExpression(n.parent)).map((n) => n.parent as ts.ObjectLiteralExpression))) this.removeProperties(o, out);
    for (const [st, texts] of made) {
      const at = this.above(st);
      const text = `${texts.join("\n")}\n\n`;
      const cut = cuts.get(at);
      if (cut) this.e.rearrange(cut.getStart(sf), at, [text]);
      else this.e.insert(at, text);
      cuts.delete(at);
    }
    for (const [end, n] of cuts) this.e.rearrange(n.getStart(sf), end, []);
    for (const kept of new Set(states.flatMap((s) => (s.of && here(s.of.at) ? [s.of] : [])))) this.keptObject(kept, gone.has(kept.at));
  }
  /** `const runs = createRuns()` and `onSuccess` → `defineTxnState("runs", { create, flush, keep: true })`, before the statement they are in: what makes it and what writes it out are moved as they are, with their own edits. */
  private keptObject({ name, label, at, made, type, flush }: Kept, isGone: boolean): void {
    const range = (n: ts.Node) => [n.getStart(this.sf), n.end] as const;
    const isLiteral = ts.isObjectLiteralExpression(skipOuter(made));
    const start = isGone ? at.getStart(this.sf) : this.above(at);
    this.e.rearrange(start, at.end, [
      `/** What the triggers of a mutation fill, and what writes it out: one object per transaction, until it ends (contracts.md "Transaction state"). */\nexport const ${name} = ${this.generatedName("defineTxnState")}(${JSON.stringify(label)}, {\n  create: ()`,
      ...(type ? [": ", range(type)] : []),
      ` => ${isLiteral ? "(" : ""}`,
      range(made),
      isLiteral ? ")" : "",
      ...(flush ? [`,\n  flush: (${flush.names.join(", ")}) => `, range(flush.body)] : []),
      ",\n  keep: true,\n});",
      ...(isGone ? [] : ["\n\n", [start, at.end] as const]),
    ]);
    this.count("a value kept for triggers → defineTxnState");
  }
  /** A name of `_generated/server`, imported here: typed with the app's tables. */
  private generatedName(name: string): string {
    return this.importHere("_generated/server", name, false);
  }
  /** Whether what a `ctx` is by its type may have `txn`, once that type is Ember's. */
  private isMutationCtx(e: ts.Expression): boolean {
    const t = this.a.checker.getNonNullableType(this.a.checker.getTypeAtLocation(e));
    // (JavaScript says no types.)
    return /\.[cm]?jsx?$/.test(e.getSourceFile().fileName) || !!(t.flags & ts.TypeFlags.Any) || !!this.a.checker.getPropertyOfType(this.a.checker.getApparentType(t), "scheduler");
  }
  /** `./lib/loans`, of a file of the app as this one imports it. */
  private modulePath(of: ts.SourceFile): string {
    const p = posix.relative(posix.dirname(this.rel), this.a.rel(of.fileName).replace(/\.[cm]?[jt]sx?$/, ""));
    return p.startsWith(".") ? p : `./${p}`;
  }
  /** Where a statement starts, with the comment right above it. */
  private above(st: ts.Statement): number {
    const { text } = this.sf;
    let at = st.getStart(this.sf);
    for (const c of [...(ts.getLeadingCommentRanges(text, st.getFullStart()) ?? [])].reverse()) if (/^[ \t]*\r?\n?[ \t]*$/.test(text.slice(c.end, at))) at = c.pos;
    return at;
  }
  /** Where what follows a statement starts, when the statement is taken out. */
  private afterStatement(n: ts.Node): number {
    let end = skipSpace(this.sf.text, n.end);
    if (this.sf.text[end] === "\r") end++;
    if (this.sf.text[end] === "\n") end++;
    // (With the indentation of the next line, when it is in a block.)
    return ts.isSourceFile(n.parent) ? end : skipSpace(this.sf.text, end);
  }
  /** Takes properties out of an object literal, each with one comma. */
  private removeProperties(o: ts.ObjectLiteralExpression, gone: ReadonlySet<ts.Node>): void {
    const all = o.properties;
    const last = all.findLastIndex((p) => !gone.has(p));
    all.forEach((p, i) => void (i < last && gone.has(p) && this.e.rearrange(p.getStart(this.sf), all[i + 1]!.getStart(this.sf), [])));
    if (last < all.length - 1) this.e.rearrange(last < 0 ? all[0]!.getStart(this.sf) : all[last]!.end, all.at(-1)!.end, []);
  }

  /** `const d: any = e; const e: any = d;`, and `d({ … })`: no builder is behind the names. */
  private endless(n: ts.CallExpression): void {
    const d = this.a.declOf(skipOuter(n.expression));
    if (!d || this.st.wrappers.has(d)) return;
    this.st.wrappers.add(d);
    this.find(n, "manual", "custom-builder", `\`${this.text(n.expression)}\` is a constant made from itself (${this.a.where(d)}), so nothing says what \`${this.text(n).replace(/\s+/g, " ").slice(0, 60)}\` builds: it was not converted`);
  }
  /** The type of what a definition passes, as the function says it. */
  private extraType(plan: Extract<BuilderPlan, { form: "ctx" | "object" }>): string {
    const at = plan.takes.input - 1;
    if (plan.form === "ctx" && ts.isIdentifier(skipOuter(plan.fn)) && !plan.name) return `Parameters<typeof ${this.text(skipOuter(plan.fn))}>[${at}]`;
    if (plan.form === "ctx" && plan.name) return `Parameters<typeof ${this.text(plan.name)}>[${at}]`;
    if (plan.form === "object" && plan.custom.name) return `Parameters<typeof ${this.text(plan.custom.name)}.input>[${at}]`;
    const input = plan.form === "object" ? plan.custom.input : undefined;
    const by = input && (ts.isShorthandPropertyAssignment(input) ? input.name : ts.isPropertyAssignment(input) ? skipOuter(input.initializer) : undefined);
    if (by && ts.isIdentifier(by)) return `Parameters<typeof ${by.text}>[${at}]`;
    const { type } = plan.takes.extra!;
    return type ? this.text(type) : "Record<string, unknown>";
  }
  /** `forRole({ role: "admin", args, handler })` → `forRole({ role: "admin" })({ args, handler })`. */
  private definition(n: ts.CallExpression): void {
    const moved = extraOf(this.a, n);
    if (!moved) return;
    this.e.insert(n.expression.end, moved.length ? `({ ${moved.map((p) => this.text(p)).join(", ")} })` : "({})");
    this.count("what a definition passes to its builder → builder({ … })");
    if (!moved.length) return;
    const all = (skipOuter(n.arguments[0]!) as ts.ObjectLiteralExpression).properties;
    const isMoved = (p: ts.ObjectLiteralElementLike) => (moved as readonly ts.ObjectLiteralElementLike[]).includes(p);
    const last = all.findLastIndex((p) => !isMoved(p));
    all.forEach((p, i) => void (i < last && isMoved(p) && this.e.delete(p.getStart(this.sf), all[i + 1]!.getStart(this.sf))));
    if (last < all.length - 1) this.e.delete(last < 0 ? all[0]!.getStart(this.sf) : all[last]!.end, all.at(-1)!.end);
  }

  /** Names whose module may have had them imported for `stream(ctx.db, schema)` alone. */
  private readonly schemas = new Set<ts.Symbol>();
  /** The streams of convex-helpers: `stream(ctx.db, schema)` → `ctx.db`, `mergedStream(streams, order)` → `mergeStreams(…)`. */
  private streams(n: ts.CallExpression): void {
    if (this.a.isStreamDb(n)) {
      const [db, schema] = n.arguments as unknown as [ts.Expression, ts.Expression];
      const open = ts.isLeftHandSideExpression(db) ? "" : "(";
      this.e.replace(n.getStart(this.sf), db.getStart(this.sf), open);
      this.e.replace(db.end, n.end, open && ")");
      const name = skipOuter(schema);
      const of = ts.isIdentifier(name) ? this.a.symbolOf(name) : undefined;
      if (of) this.schemas.add(of);
      this.count("stream(ctx.db, schema) → ctx.db");
    } else if (this.a.isMerged(n)) {
      this.e.replace(n.expression.getStart(this.sf), n.arguments.pos, `${this.serverName("mergeStreams")}(`);
      this.count("mergedStream(…) → mergeStreams(…)");
      this.find(n, "review", "merged-stream", "mergedStream(streams, order) became mergeStreams(streams, order) (contracts.md \"Merged streams\"): a document that two of the streams have comes once, not twice, and a cursor of convex-helpers that a client or a table still holds is refused. A last page that is exactly full has `isDone: true` (it was false, and an empty page came after it), a page has no `pageStatus` nor `splitCursor`, and `take(0)` gives `[]` (it gave every document)");
    } else if (ts.isPropertyAccessExpression(n.expression) && STREAM_ONLY.has(n.expression.name.text) && this.a.isQueryValue(n.expression.expression)) {
      this.find(n, "manual", "convex-helpers", `convex-helpers streams: \`.${n.expression.name.text}()\` is not one of Ember's queries or of mergeStreams. ${streamHint(n.expression.name.text)}`);
    }
  }

  /** `let build = customQuery(…); build = …; build({ … })`: what builds it is not followed, so its handler stays as it was. */
  private builtByAssigned(n: ts.CallExpression): void {
    const by = skipOuter(n.expression);
    const d = ts.isIdentifier(by) ? this.a.declOf(by) : undefined;
    if (!d || !ts.isVariableDeclaration(d) || !this.a.reassigned(d) || !this.a.handlerOf(n)) return;
    const kinds = (this.a.assignedValues(d) ?? (d.initializer ? [d.initializer] : [])).map((x) => this.a.builderKind(x));
    if (!kinds.some((k) => k === "query" || k === "mutation")) return;
    this.find(n, "manual", "custom-builder", `${this.a.nameOf(n)} was not converted: \`${this.text(by)}\`, which builds it, is assigned again (${this.a.where(d)}), so which builder it is cannot be told. Its handler stays as it was, and Ember refuses every call of an asynchronous query or mutation. Give each builder a constant of its own`);
  }

  /** What the app has besides the builders: `const signedIn = customCtx(fn)` → `const signedIn = fn`, `triggers.wrapDB(ctx)` → `ctx`. */
  private customHelper(n: ts.CallExpression, name: string | undefined): void {
    const arg = n.arguments[0];
    if (!arg) return;
    const isHeld = name === "customCtx" ? isHeldCtx(this.a, n) : name === "customCtxAndArgs" && ts.isObjectLiteralExpression(skipOuter(arg)) && isHeldObject(this.a, skipOuter(arg) as ts.ObjectLiteralExpression);
    if (!isHeld && !this.a.isWrapDB(n)) return;
    const isBare = isHeld || (isReadOnce(n) ? isPlain(arg) || (isAlone(n) && !ts.isObjectLiteralExpression(skipOuter(arg))) : false);
    const isCopy = !isHeld && !isReadOnce(n) && !ts.isObjectLiteralExpression(skipOuter(arg));
    const [open, close] = isBare ? ["", ""] : !isCopy ? ["(", ")"] : isAlone(n) ? ["{ ...", " }"] : ["({ ...", " })"];
    this.e.replace(n.getStart(this.sf), arg.getStart(this.sf), open);
    this.e.replace(arg.end, n.end, close);
    if (!isHeld) return this.count("triggers.wrapDB(ctx) → ctx (triggers are native)");
    // (Its parameters had their types from the call: they are written out, as loose as convex-helpers' own.)
    const x = skipOuter(arg);
    const input = ts.isObjectLiteralExpression(x) ? x.properties.find((p) => keyOf(p.name) === "input") : x;
    const fn = input && (ts.isPropertyAssignment(input) ? skipOuter(input.initializer) : input);
    if (fn && isFnNode(fn)) paramsOf(fn).forEach((p, i) => void (p.type || p.initializer || this.typed(p, i ? "any" : "Record<string, any>")));
  }
  /** `x => …`, `(x) => …` → `(x: type) => …`. */
  private typed(p: ts.ParameterDeclaration, type: string): void {
    const fn = p.parent;
    const bare = ts.isArrowFunction(fn) && paramsOf(fn).length === 1 && this.sf.text[p.end] !== ")" && !/^\s*,?\s*\)/.test(this.sf.text.slice(p.end));
    if (bare) this.e.insert(p.getStart(this.sf), "(");
    this.e.insert(p.end, `: ${type}${bare ? ")" : ""}`);
  }
  /** `({ ctx, result }) => …`, an `onSuccess` convex-helpers' types described: they are written out. */
  private hookType(fn: FnNode): void {
    const kind = this.a.hookKinds.get(fn);
    const p = paramsOf(fn)[0];
    if (!kind || !p || p.type || !ts.isObjectBindingPattern(p.name)) return;
    const ctx = `${kind[0]!.toUpperCase()}${kind.slice(1)}Ctx`;
    if (!this.importsName(ctx)) this.addImport(`${this.prefix}_generated/server`, ctx, true);
    this.e.insert(p.name.end, `: { ctx: ${ctx}; args: Record<string, unknown>; result: unknown }`);
  }

  /** `counted(mutation)`, a function of the app that gives a builder back (wrapped.ts) → `mutation.use(notMigrated("name"))`. */
  private wrappedBuilder(n: ts.CallExpression): void {
    const kindOf = (e: ts.Expression) => this.a.builderKind(e);
    const wrapped = this.a.wrapped.baseOf(n, kindOf);
    if (!wrapped) return this.unprovenWrapper(n);
    if (kindOf(wrapped.base) === "action") return;
    const { fn, base } = wrapped;
    const name = this.a.nameOf(fn);
    this.refusedBuilder(n, name, base, isBuilder(this.a, base, kindOf(base)), `what \`${name}\` (${this.a.where(fn)}) does to its handlers was not converted`);
    if (this.st.wrappers.has(fn)) return;
    this.st.wrappers.add(fn);
    const made = this.a.wrapped.callsTo(fn, kindOf).filter((x) => kindOf(x) !== "action");
    const behind = [...new Set(made.flatMap((x) => this.behind(x)))];
    const names = [...new Set(made.map((x) => `${this.a.nameOf(x)} (${this.a.where(x)})`))];
    this.a.find(fn, "manual", "custom-builder", `${name} gives back the function builder it is given, with every handler wrapped. It was not converted, so what is built with it refuses every call: ${some(names)}. Port what it does before a handler to a \`.use()\` middleware (docs/design/dx.md §3.8), and what it does to the answer to a function the handlers call.${behind.length ? ` The ${builtWith(behind)}.` : ""}`);
  }
  /**
   * `role("admin")(query)`, `role({ base: query })`, or `role()` with `base = query`: a function of the app gets a builder, and
   * what it does with it is not told. One item for each.
   */
  private unprovenWrapper(n: ts.CallExpression): void {
    let by = skipOuter(n.expression);
    while (ts.isCallExpression(by) || ts.isElementAccessExpression(by)) by = skipOuter(by.expression);
    const d = ts.isIdentifier(by) || ts.isPropertyAccessExpression(by) ? this.a.declOf(ts.isPropertyAccessExpression(by) ? by.name : by) : undefined;
    if (!d || !this.a.inProject(d) || this.st.wrappers.has(d)) return;
    const base = n.arguments.map((x) => this.builderIn(x)).find((x) => x) ?? this.defaultBuilder(n);
    if (!base) return;
    this.st.wrappers.add(d);
    this.find(n, "manual", "custom-builder", `\`${this.text(n).replace(/\s+/g, " ").slice(0, 60)}\`: \`${this.text(by)}\` (${this.a.where(d)}) is given the builder \`${base.getText()}\`, and what it does with it cannot be followed, so what is built with the result was not converted: an asynchronous handler fails with "returned a Promise". Port it to a \`.use()\` middleware (docs/design/dx.md §3.8)`);
  }
  /** A builder of queries or mutations in what a function is given: itself, or in an object or a list written there or in a constant. */
  private builderIn(e: ts.Expression, depth = 0): ts.Expression | undefined {
    const x = skipOuter(e);
    if (depth > 4 || isFnNode(x) || ts.isLiteralExpression(x)) return undefined;
    if (["query", "mutation"].includes(this.a.builderKind(x) ?? "")) return x;
    const of = ts.isIdentifier(x) ? this.a.constInit(x) : x;
    const held = of && skipOuter(of);
    if (!held) return undefined;
    const parts = ts.isObjectLiteralExpression(held)
      ? held.properties.flatMap((p) => (ts.isPropertyAssignment(p) ? [p.initializer] : ts.isShorthandPropertyAssignment(p) ? [p.name] : ts.isSpreadAssignment(p) ? [p.expression] : []))
      : ts.isArrayLiteralExpression(held)
        ? held.elements.map((y) => (ts.isSpreadElement(y) ? y.expression : y))
        : ts.isConditionalExpression(held)
          ? [held.whenTrue, held.whenFalse]
          : [];
    for (const p of parts) {
      const hit = this.builderIn(p, depth + 1);
      if (hit) return hit;
    }
    return undefined;
  }
  /** The builder that a function takes when a call gives it none: `(base = query) => …`, `({ base = query } = {}) => …`. */
  private defaultBuilder(n: ts.CallExpression): ts.Expression | undefined {
    const inName = (name: ts.BindingName): ts.Expression | undefined => {
      for (const x of ts.isIdentifier(name) ? [] : name.elements) {
        const hit = ts.isBindingElement(x) && ((x.initializer && this.builderIn(x.initializer)) || inName(x.name));
        if (hit) return hit;
      }
      return undefined;
    };
    for (const p of paramsOf(this.a.writtenFn(n.expression))) {
      const hit = (p.initializer && this.builderIn(p.initializer)) ?? inName(p.name);
      if (hit) return hit;
    }
    return undefined;
  }
  /** The functions a builder stands behind: `file:name`. */
  private behind(n: ts.CallExpression): string[] {
    return [...new Set(functionsBehind(this.a).get(n) ?? [])];
  }

  /**
   * The builder that refuses, in place of `n`, with its arguments and what it added to `ctx`; the original in a comment.
   * Its name, and the functions behind it.
   */
  private refusedBuilder(n: ts.CallExpression, which: string, base: ts.Expression | undefined, onConvex: boolean, why: string): [string, string[]] {
    const sf = this.sf;
    const isWrapped = !CUSTOM_BUILDERS.has(which);
    const name = this.a.nameOf(n);
    const builder = name === "<anonymous>" ? which : name;
    const behind = this.behind(n);
    this.st.refused.push({ builder, file: this.rel, line: this.a.line(n), functions: behind });
    this.count("custom builders not converted (they refuse every call)");
    const mod = !isWrapped && n.arguments[1] ? skipOuter(n.arguments[1]) : undefined;
    const inline = mod && ts.isObjectLiteralExpression(mod) ? mod.properties.find((p): p is ts.PropertyAssignment => ts.isPropertyAssignment(p) && keyOf(p.name) === "args") : undefined;
    const args = inline && !(ts.isObjectLiteralExpression(skipOuter(inline.initializer)) && !(skipOuter(inline.initializer) as ts.ObjectLiteralExpression).properties.length) ? inline.initializer : undefined;
    const added = isWrapped ? undefined : addedCtxType(this.a, n);
    const refuse = this.serverName("notMigrated");
    for (const t of ["Doc", "Id"]) {
      if (added && new RegExp(`\\b${t}\\b`).test(added.replace(/"[^"]*"/g, "")) && !this.importsName(t)) this.addImport(`${this.prefix}_generated/dataModel`, t, true);
    }
    if (mod) this.dropped.set(mod, args);
    // On a base that is not known to be a builder of Convex, on one of Ember's own: `.use` must be there to refuse.
    const keep = base && onConvex;
    if (base && !keep) this.dropped.set(base, undefined);
    for (const x of n.arguments) if (x !== base && (isWrapped || x !== n.arguments[1])) this.dropped.set(x, undefined);
    const kind = isWrapped ? base && this.a.builderKind(base) : /(Query|Action)$/.exec(which)?.[1]?.toLowerCase();
    const own = keep ? "" : this.serverName(kind === "query" ? "queryGeneric" : kind === "action" ? "actionGeneric" : "mutationGeneric");
    const call = `${refuse}${added ? `<${added}>` : ""}(${JSON.stringify(builder)})`;
    const nothing = keep && isFactory(this.a, base) ? ["({})"] : [];
    const at = keep ? (isPlain(base) ? [[base.getStart(sf), base.end] as const, ...nothing] : ["(", [base.getStart(sf), base.end] as const, ")", ...nothing]) : [own];
    this.e.rearrange(n.getStart(sf), n.end, args ? [...at, ".use({ args: ", [args.getStart(sf), args.end], `, handler: ${call} })`] : [...at, `.use(${call})`]);

    let stmt: ts.Node = n;
    while (stmt.parent && !ts.isSourceFile(stmt.parent) && !ts.isBlock(stmt.parent)) stmt = stmt.parent;
    const start = stmt.getStart(sf);
    const indent = /[ \t]*$/.exec(sf.text.slice(0, start))![0];
    const original = this.text(n).split(/\r\n|[\n\r\u2028\u2029]/).map((l) => `${indent}//   ${l}`.trimEnd()).join("\n");
    this.e.insert(start, `// TODO(ember-migrate): ${builder} refuses every call until it is ported: ${why}. It was:\n${original}\n${indent}`);
    return [builder, behind];
  }
  /** `args: SessionIdArg` of convex-helpers → `args: { sessionId: v.string() }`, and `{ ...SessionIdArg, id }` → `{ sessionId: v.string(), id }`. */
  private helperArgs(n: ts.Identifier | ts.PropertyAccessExpression): void {
    const e = outerOf(n);
    const p = e.parent;
    const isSpread = ts.isSpreadAssignment(p);
    if (!isSpread && !((ts.isPropertyAssignment(p) || ts.isVariableDeclaration(p)) && p.initializer === e) && !(ts.isCallExpression(p) && p.expression !== e)) return;
    const helper = helperArgs(this.a, n);
    if (!helper) return;
    let v: string | undefined;
    for (const s of this.sf.statements) {
      const names = ts.isImportDeclaration(s) && (s.moduleSpecifier as ts.StringLiteral).text === "convex/values" ? s.importClause?.namedBindings : undefined;
      if (names && ts.isNamedImports(names)) v ??= names.elements.find((x) => (x.propertyName ?? x.name).text === "v" && !x.isTypeOnly)?.name.text;
    }
    // (A name of the code around it may hide the import: `(v: string) => customQuery(…)`.)
    const seen = v && this.a.checker.resolveName(v, e, ts.SymbolFlags.Value | ts.SymbolFlags.Alias, false)?.declarations?.some(ts.isImportSpecifier);
    // (Nothing else may use it.)
    if (v && seen) this.addImport(EMBER_SERVER, "v", false, v);
    const text = helper.text(v && seen ? v : this.serverName("v"));
    // (Beside another of its name it stays a spread: which of the two counts is as it was.)
    const isBeside = isSpread && p.parent.properties.some((x) => x !== p && helper.names.includes(keyOf(x.name) ?? ""));
    const at = isSpread && !isBeside ? p : e;
    this.e.replace(at.getStart(this.sf), at.end, at === p ? text : `{ ${text} }`);
  }
  /** The customizations of refused builders, now in a comment: nothing in them is rewritten but the arguments kept. */
  readonly dropped = new Map<ts.Node, ts.Node | undefined>();

  /** The local name of an added `@freecorps/ember-server` import. */
  private serverName(imported: string): string {
    const local = this.freeName(EMBER_SERVER, imported);
    this.addImport(EMBER_SERVER, imported, false, local);
    return local;
  }
  private importsName(name: string): boolean {
    return this.sf.statements.some((s) => ts.isImportDeclaration(s) && !!s.importClause?.namedBindings && ts.isNamedImports(s.importClause.namedBindings) && s.importClause.namedBindings.elements.some((x) => x.name.text === name));
  }

  /** Whether the `change` of a trigger is `any`, or its documents are (`new Triggers<any>()`). */
  private isAnyChange(p: ts.ParameterDeclaration | undefined): boolean {
    const isAny = (t: ts.Type | undefined): boolean => !!t && !!(t.flags & ts.TypeFlags.Any);
    const { checker } = this.a;
    const t = p && checker.getTypeAtLocation(p);
    const doc = t && !isAny(t) ? checker.getPropertyOfType(t, "newDoc") : undefined;
    return isAny(t) || (!!doc && isAny(checker.getTypeOfSymbolAtLocation(doc, p!)));
  }

  /** `triggers.register("table", fn)` → `export const tableTrigger = fn` (listed in the generated ember/triggers.ts). */
  private triggerRegistrations(): void {
    const sf = this.sf;
    // (In the order they are registered: a loop registers where it is, not where its function is written.)
    const at = (r: { call: ts.Node; loop?: RegisterLoop }) => (r.loop?.loop ?? r.call).pos;
    const regs = this.a.triggerRegistrations.filter((r) => r.call.getSourceFile() === sf).sort((x, y) => at(x) - at(y));
    const used = new Set<string>();
    const registries = new Set<ts.Symbol>();
    this.dropRegistryExports();
    if (regs.length) this.uncheck();
    const looped: string[] = [];
    let made = "";
    for (const r of regs) {
      const stmt = r.call.parent;
      const fnExpr = r.call.arguments[1] && skipOuter(r.call.arguments[1]);
      if (!stmt || !(r.loop || (ts.isExpressionStatement(stmt) && stmt.parent === sf)) || !r.fn || !fnExpr || !isFnNode(fnExpr)) {
        this.find(r.call, "manual", "trigger", `triggers.register("${r.table}", …): not a top-level registration with an inline function; move it to ember/triggers.ts (defineTriggers) by hand`);
        continue;
      }
      const name = this.unusedName(`${r.table.replace(/[^A-Za-z0-9_$]/g, "_")}Trigger`, used);
      used.add(name);
      const nested = !nesting(this.a).not.has(r.table);
      const wrap = nested ? "" : `${this.generatedName("trigger")}(`;
      this.st.triggers.push({ module: this.rel.replace(/\.[cm]?[jt]sx?$/, ""), file: this.rel, name, table: r.table });
      this.count("triggers.register → export (ember/triggers.ts)");
      if (r.loop) {
        const { make } = r.loop;
        const own = regs.filter((x) => x.call === r.call);
        if (own[0] === r) {
          made = make ? this.a.nameOf(make) : this.unusedName("triggerOn", used);
          used.add(made);
          this.listItem(r.loop);
        }
        looped.push(`export const ${name} = ${wrap}${made}(${JSON.stringify(r.table)})${nested ? "" : ", { nested: false })"};`);
        if (own.at(-1) === r) {
          const { loop } = r.loop;
          this.commentsAsText(r.loop.loop);
          if (make) this.commentsAsText(ts.isFunctionDeclaration(make) ? make : ts.findAncestor(make, ts.isVariableStatement)!);
          const said = this.commentsOf(r.loop.loop, loop.end, make ? undefined : fnExpr);
          const all = looped.splice(0).join("\n");
          if (make) this.e.replace(loop.getStart(sf), loop.end, said + all);
          else {
            // `for (const table of TABLES) triggers.register(table, fn);` → `const triggerOn = (table: "a" | "b") => fn;`, and its calls.
            this.e.replace(loop.getStart(sf), fnExpr.getStart(sf), `${said}const ${made} = (${this.eachText(r.call.arguments[0]!)}) => `);
            this.e.replace(fnExpr.end, loop.end, `;\n${all}`);
          }
        }
      } else {
        this.commentsAsText(stmt);
        this.e.replace(stmt.getStart(sf), fnExpr.getStart(sf), `${this.commentsOf(stmt, stmt.end, fnExpr)}export const ${name} = ${wrap}`);
        this.e.replace(fnExpr.end, stmt.end, nested ? ";" : ", { nested: false });");
      }
      if (!nested) this.find(r.call, "review", "trigger", `the trigger on ${r.table} became \`trigger(fn, { nested: false })\`: what the app's triggers write to ${r.table} goes through \`ctx.innerDb\`, which fires no triggers in Convex. In Ember the others of the table (\`auditTriggers\`, an \`.e2ee()\` table's guard) do see those writes`);
      const fn = fnExpr as FnNode;
      if (r.loop) {
        // `(table) => triggers.register(table, fn)` → `(table) => fn`: one function for all of them, edited once.
        const { make } = r.loop;
        if (regs.find((x) => x.call === r.call) !== r) continue;
        if (make) {
          if (make.type) this.e.replace(make.parameters.end, make.type.end, ")");
          this.e.replace(ts.isExpressionStatement(stmt) || ts.isReturnStatement(stmt) ? stmt.getStart(sf) : r.call.getStart(sf), fn.getStart(sf), `${this.commentsOf(ts.isExpressionStatement(stmt) || ts.isReturnStatement(stmt) ? stmt : r.call, r.call.end, fn)}${make.body === r.call ? "" : "return "}`);
          this.e.replace(fn.end, r.call.end, "");
        }
      }
      const tables = [...new Set(r.loop?.tables ?? [r.table])];
      const on = tables.join(" and ");
      // In Convex a builder may add to the `ctx` of its triggers. Here they run for every write: what is not there must not pass for `undefined`.
      const reads = triggerReads(this.a, fn).filter((x) => x !== "ctx");
      const missing = reads.filter((x) => x !== "innerDb" && !appStates(this.a).states.some((s) => s.key === x));
      const inner = this.a.innerDb.uses(fn);
      const both = nesting(this.a).mixed.get(fn);
      const also = nesting(this.a).also.get(fn);
      const lost = this.a.innerDb.lost(fn);
      const writes = !inner || both !== undefined || reads.includes("innerDb");
      const who = asksWho(this.a, fn) && wrapsOther(this.a, r.registry);
      this.nameDb(inner?.at ?? [], inner?.said ?? []);
      if (inner?.at.length) this.count("ctx.innerDb (in a trigger) → ctx.db");
      if ((missing.length || writes || who) && fn.body) {
        const names = missing.map((x) => `ctx.${x}`).join(", ");
        const why = [...(names ? [`it reads ${names}, which a function builder added in Convex`] : []), ...(writes ? ["it may write through ctx.innerDb, which fires no triggers"] : []), ...(who ? ["it asks who is calling, by a ctx.auth that may be another in Convex"] : [])].join(", and ");
        // (`if`: TypeScript does not narrow `change` by its operation in code that nothing reaches.)
        const refuse = `${isJs(sf) ? "" : "if (true as boolean) "}throw new Error(${JSON.stringify(`the trigger on ${on} is not migrated yet: ${why}`)});`;
        if (ts.isBlock(fn.body)) this.e.insert(fn.body.getStart(sf) + 1, ` ${refuse}`);
        else {
          this.e.insert(fn.body.getStart(sf), `{ ${refuse} return `);
          this.e.insert(fn.body.end, "; }");
        }
        if (writes) this.find(fn, "manual", "trigger", both ? `the trigger on ${on} writes to ${both} through \`ctx.innerDb\`, which fires no triggers in Convex, and ${this.a.unreadTriggers ? "one in the file that was left out may write" : "a trigger writes"} there through \`ctx.db\`, which does. In Ember that is a choice of each trigger of ${both}, not of a write, so this one refuses every write to ${on} until you decide: use \`ctx.db\` here, and put those that must not run for what triggers write in \`trigger(fn, { nested: false })\` (docs/design/contracts.md "Triggers")` : `the trigger on ${on} hands \`ctx.innerDb\` on where it is not followed${lost ? ` (\`${norm(lost, 60)}\`, ${this.a.where(lost)})` : ""}, and it fires no triggers in Convex.${also ? ` It writes to ${also} through it too, where a trigger writes through \`ctx.db\`.` : ""} In Ember every write does, so it refuses every write to the table until you decide: use \`ctx.db\`, and put the triggers that must not run for what triggers write in \`trigger(fn, { nested: false })\` (docs/design/contracts.md "Triggers")`);
        if (who) this.find(fn, "manual", "trigger", `the trigger on ${on} asks who is calling, and in Convex it is given the \`ctx.auth\` of what the app wraps, which may not be Convex's own (${who}). In Ember a trigger has the \`ctx.auth\` of who calls, whoever writes, so it refuses every write to the table until you decide: check who calls in the mutations, or remove the \`throw\` if the caller is right`);
        if (missing.length) this.addedItem(fn, on, names, buildersThatAdd(this.a, r.registry, missing));
      }
      if (isJs(sf)) continue;
      // (Of several tables, a field that only one has is an error in Ember's type: what had none by `any` keeps it.)
      const isLoose = (r.loop || tables.length > 1) && this.isAnyChange(paramsOf(fn)[1]);
      const types = [this.ownType("TriggerCtx"), isLoose ? "any" : paramsOf(fn).length < 2 ? "" : `${this.ownType("Change")}<${tables.map((t) => JSON.stringify(t)).join(" | ")}>`];
      paramsOf(fn).slice(0, 2).forEach((p, i) => {
        const t = types[i]!;
        if (p.type) this.e.replace(p.type.getStart(sf), p.type.end, t);
        else if (sf.text[p.getStart(sf) - 1] === "(" || sf.text.slice(fn.getStart(sf), p.getStart(sf)).includes("(")) this.e.insert(p.name.end, `: ${t}`);
        else {
          this.e.insert(p.getStart(sf), "(");
          this.e.insert(p.name.end, `: ${t})`);
        }
      });
    }
    // The registry itself goes once nothing else uses it, in any file.
    for (const r of this.a.triggerRegistrations) {
      const by = r.registry.valueDeclaration;
      if (by?.getSourceFile() === sf && (r.call.getSourceFile() === sf || this.goes(by))) registries.add(r.registry);
    }
    for (const s of registries) {
      const d = s.valueDeclaration;
      const stmt = d?.parent?.parent;
      if (!d || !stmt || !ts.isVariableStatement(stmt) || stmt.declarationList.declarations.length !== 1) continue;
      if (!this.goes(d) || this.refsOutside(s, stmt)) {
        this.find(d, "manual", "trigger", `the convex-helpers Triggers object is used beyond register/wrapDB: port those uses to ember/triggers.ts by hand${ts.isVariableDeclaration(d) && !this.goes(d) ? `. ${this.a.unmovedText(d)}` : ""}`);
        continue;
      }
      this.commentsAsText(stmt, true);
      this.deleteLine(stmt);
    }
  }

  /** The item about the names of a list that are written out: in Convex, one that is added there has the trigger too. */
  private listItem({ loop, tables, lists, asks }: RegisterLoop): void {
    const all = (ds: readonly ts.VariableDeclaration[]) => ds.map((d) => `\`${d.name.getText()}\` (${this.a.where(d)})`).join(" and ");
    if (!lists.length && !asks.length) return;
    const from = [
      ...(lists.length ? [`The names come from ${all(lists)}. A table that is added there later has no trigger in Ember: write its \`export const\` here too, and put it in ember/triggers.ts`] : []),
      ...(asks.length ? [`Which of them have it is asked of ${all(asks)}, and a change there changes nothing here`] : []),
    ].join(". ");
    this.find(loop, "review", "trigger", `the loop over \`${norm(loop.expression, 60)}\` became one trigger for each table that it goes over now: ${tables.join(", ")}. ${from}`);
  }
  /** The comments before `n` and in it, to `end`, but for those of the function that stays (`but`). */
  private commentsIn(n: ts.Node, end = n.end, but?: ts.Node): ts.CommentRange[] {
    const { sf } = this;
    const out = new Map<number, ts.CommentRange>();
    const visit = (x: ts.Node): void => {
      for (const c of [...(ts.getLeadingCommentRanges(sf.text, x.pos) ?? []), ...(ts.getTrailingCommentRanges(sf.text, x.end) ?? [])]) if (c.end <= end) out.set(c.pos, c);
      if (x !== but) for (const y of x.getChildren(sf)) visit(y);
    };
    visit(n);
    return [...out.values()].sort((x, y) => x.pos - y.pos);
  }
  /** Those in what is written anew: they go before what becomes of it. */
  private commentsOf(n: ts.Node, end: number, but?: ts.Node): string {
    return this.commentsIn(n, end, but).filter((c) => c.pos >= n.getStart(this.sf)).map((c) => `${this.asText(this.sf.text.slice(c.pos, c.end))}\n`).join("");
  }
  /** What a comment says to TypeScript is said of the code that was there. */
  private asText(comment: string): string {
    const said = comment.replace(/@ts-expect-error\b/, "@ts-ignore");
    // (`/** @type {…} */`, in a file of JavaScript.)
    return isJs(this.sf) ? said.replace(/^\/\*\*(?!\/)/, "/*") : said;
  }
  /** The same for the comments that stay where they are: before a statement that is written anew, and in it. */
  private commentsAsText(n: ts.Node, goes = false): void {
    for (const c of this.commentsIn(n)) {
      const is = this.sf.text.slice(c.pos, c.end);
      // (Before one that goes, it would be said of the next.)
      const to = this.asText(is).replace(goes ? /@ts-ignore\b[: ]*/ : /(?!)/, "");
      if (to !== is) this.said.set(c.pos, [c.end, to]);
    }
  }
  /** (Written last, for a part of them is in what goes.) */
  private readonly said = new Map<number, readonly [end: number, text: string]>();
  /** In a file of JavaScript that is checked, a trigger's `ctx` would need a type. */
  private uncheck(): void {
    const { sf } = this;
    if (!isJs(sf)) return;
    const on = (ts.getLeadingCommentRanges(sf.text, 0) ?? []).find((c) => /^\/\/\/?\s*@ts-check\b/.test(sf.text.slice(c.pos, c.end)));
    if (!on && !this.a.program.getCompilerOptions().checkJs) return;
    if (on) this.e.replace(on.pos, on.end, "// @ts-nocheck");
    else this.e.insert(0, "// @ts-nocheck\n");
    this.find(sf, "review", "trigger", "this file of JavaScript was checked, and a trigger in it has no types for its `ctx` and `change`: it says `@ts-nocheck` now. Give them their types (`@param {import(\"./_generated/server\").TriggerCtx} ctx`), or make it a file of TypeScript, and check it again");
  }
  /** The variable of a loop as the parameter of a function. */
  private eachText(e: ts.Expression): string {
    const type = this.a.checker.getTypeAtLocation(e);
    const all = type.isUnion() ? type.types : [type];
    const text = all.every((t) => t.isStringLiteral()) ? all.map((t) => JSON.stringify((t as ts.StringLiteralType).value)).join(" | ") : "string";
    return isJs(e) ? e.getText() : `${e.getText()}: ${text}`;
  }

  /** The helpers that are given the `ctx` of a trigger, by triggers alone, and read `innerDb` on it. */
  private triggerHelpers(): void {
    for (const { param, index, at, said } of this.a.innerDb.readersIn(this.sf)) {
      this.nameDb(at, said);
      if (!param.type) continue;
      // (What a builder added, and Ember has nothing for, stays in the type: its triggers refuse, and say so.)
      const has = this.a.checker.getTypeFromTypeNode(param.type);
      const local = this.ownType("TriggerCtx");
      const left = triggerReads(this.a, param.parent as FnNode, index).filter((x) => x !== "ctx" && !appStates(this.a).states.some((s) => s.key === x) && this.a.checker.getPropertyOfType(has, x));
      this.e.replace(param.type.getStart(this.sf), param.type.end, left.length ? `${local} & Pick<${param.type.getText(this.sf)}, ${left.map((x) => JSON.stringify(x)).join(" | ")}>` : local);
    }
  }
  /** `ctx.innerDb` → `ctx.db`, `{ innerDb }` → `{ db: innerDb }`, `(ctx as Own)` → `ctx`. */
  private nameDb(at: readonly (ts.Identifier | ts.StringLiteral)[], said: readonly Said[]): void {
    for (const { from, to } of said) {
      if (to) this.e.rearrange(from.getStart(this.sf), from.end, [[to.getStart(this.sf), to.end]]);
      else this.e.rearrange((from.parent as ts.VariableDeclaration).name.end, from.end, [""]);
    }
    for (const n of at) {
      if (this.e.consumed(n.getStart(this.sf), n.end)) continue;
      if (ts.isBindingElement(n.parent) && !n.parent.propertyName) this.e.insert(n.getStart(this.sf), "db: ");
      else this.e.replace(n.getStart(this.sf), n.end, "db");
    }
  }

  /** Whether every use of a `Triggers`, in any file, is one that is converted. */
  private goes(d: ts.Declaration): boolean {
    return ts.isVariableDeclaration(d) && this.a.registrationsMove(d);
  }
  /** `export { triggers, guarded } from "./registry"`: without the `Triggers` that is there no more. */
  private dropRegistryExports(): void {
    const gone = new Set(this.a.triggerRegistrations.flatMap((r) => r.registry.valueDeclaration ?? []).filter((d) => this.goes(d)));
    if (!gone.size) return;
    const { sf, a } = this;
    for (const st of sf.statements) {
      const xs = ts.isExportDeclaration(st) && st.exportClause && ts.isNamedExports(st.exportClause) ? st.exportClause.elements : [];
      const isGone = xs.map((x) => {
        const s = a.checker.getExportSpecifierLocalTargetSymbol(x);
        const of = s && (s.flags & ts.SymbolFlags.Alias ? a.checker.getAliasedSymbol(s) : s).valueDeclaration;
        return !!of && gone.has(of);
      });
      if (!isGone.includes(true)) continue;
      if (!isGone.includes(false)) this.deleteLine(st);
      else
        for (let i = 0, j = 0; i < xs.length; i = j + 1) {
          for (j = i; isGone[j + 1] === isGone[i] && j + 1 < xs.length; ) j++;
          if (!isGone[i]) continue;
          if (j + 1 < xs.length) this.e.replace(xs[i]!.getStart(sf), xs[j + 1]!.getStart(sf), "");
          else this.e.replace(xs[i - 1]!.end, xs[j]!.end, "");
        }
      this.count("an export of a Triggers removed");
    }
  }

  /** Whether some reference to `s` is outside `except` and not inside code an edit replaced. */
  refsOutside(s: ts.Symbol, except?: ts.Node): boolean {
    let hit = false;
    const visit = (n: ts.Node) => {
      if (hit) return;
      if (ts.isIdentifier(n) && !ts.isImportSpecifier(n.parent) && n !== (s.declarations?.[0] as ts.NamedDeclaration | undefined)?.name && this.names(n, s)) {
        const inside = except && n.getStart(this.sf) >= except.getStart(this.sf) && n.end <= except.end;
        if (!inside && !this.e.consumed(n.getStart(this.sf), n.end)) hit = true;
      }
      ts.forEachChild(n, visit);
    };
    visit(this.sf);
    return hit;
  }

  /** Whether `n` is a use of `s`: `{ asyncMap }` and `export { asyncMap }` have a symbol of their own beside that of the name (`symbolOf` knows the first). */
  private names(n: ts.Identifier, s: ts.Symbol | undefined): boolean {
    const p = n.parent;
    if (ts.isExportSpecifier(p)) return !p.parent.parent.moduleSpecifier && n === (p.propertyName ?? p.name) && this.a.checker.getExportSpecifierLocalTargetSymbol(p) === s;
    return !!s && this.a.symbolOf(n) === s;
  }

  /** The uses of an imported namespace that no edit replaced, with the member each is of: `helpers.nullThrows`. */
  private usesLeft(name: ts.Identifier): ts.Node[] {
    const s = this.a.symbolOf(name);
    const out: ts.Node[] = [];
    const visit = (n: ts.Node): void => {
      if (ts.isImportDeclaration(n)) return;
      if (ts.isIdentifier(n) && n !== name && n.text === name.text && this.names(n, s) && !this.e.consumed(n.getStart(this.sf), n.end)) {
        const p = n.parent;
        out.push((ts.isPropertyAccessExpression(p) && p.expression === n) || (ts.isQualifiedName(p) && p.left === n) ? p : n);
      }
      ts.forEachChild(n, visit);
    };
    visit(this.sf);
    return out;
  }

  /** Whether an imported name had uses and every one is in code an edit replaced. */
  private emptied(name: ts.Identifier): boolean {
    const s = this.a.symbolOf(name);
    if (!s || this.pinned.has(name.text)) return false;
    let uses = 0;
    const visit = (n: ts.Node): void => {
      if (ts.isImportDeclaration(n)) return;
      if (ts.isIdentifier(n) && n.text === name.text && this.names(n, s)) uses++;
      ts.forEachChild(n, visit);
    };
    visit(this.sf);
    return uses > 0 && !this.refsOutside(s);
  }

  /** An import every use of which was replaced by something else (`asyncMap` → `Array.from`). */
  private replaced(spec: ts.ImportSpecifier): boolean {
    const s = this.a.symbolOf(spec.name);
    const uses: ts.Identifier[] = [];
    const visit = (n: ts.Node): void => {
      if (ts.isImportDeclaration(n)) return;
      if (ts.isIdentifier(n) && n.text === spec.name.text && this.names(n, s)) uses.push(n);
      ts.forEachChild(n, visit);
    };
    visit(this.sf);
    return uses.length > 0 && uses.every((u) => this.a.replaced.has(u));
  }

  /** Deletes a statement with its line break. */
  deleteLine(n: ts.Node): void {
    const text = this.sf.text;
    const start = n.getStart(this.sf);
    let end = skipSpace(text, n.end);
    if (text[end] === "\r") end++;
    if (text[end] === "\n") end++;
    // Keep one blank line where the statement sat between two.
    if (text[start - 1] === "\n" && text[start - 2] === "\n" && text[end] === "\n") end++;
    this.e.delete(start, end);
  }

  // ---------------------------------------------------------------------------------------------- imports

  /** An import of a component that has a `/convex` entry: from there, but for the names it has not. */
  private component(d: ts.ImportDeclaration, of: EntryModule, specs: Array<Spec & { node: ts.ImportSpecifier }>, isUsed: (s: { node: ts.ImportSpecifier }) => boolean, keep: Map<ts.ImportDeclaration, Spec[]>, moved: Map<ts.ImportDeclaration, { module: string }>, replaced: ts.ImportDeclaration[]): void {
    const clause = d.importClause;
    const missing = (at: ts.Node, name: string): void => void this.find(at, "manual", "convex-component", `\`${name}\` of ${(d.moduleSpecifier as ts.StringLiteral).text}: ${of.module} does not have it. ${componentReadme(of.entry)}`);
    if (!clause) return missing(d, this.text(d));
    if (clause.name && !nameIn(of, "default")) return missing(clause.name, "default");
    const whole = clause.namedBindings && ts.isNamespaceImport(clause.namedBindings) ? clause.namedBindings.name : undefined;
    for (const x of whole ? this.usesLeft(whole) : []) {
      const name = ts.isPropertyAccessExpression(x) ? x.name.text : ts.isQualifiedName(x) ? x.right.text : undefined;
      if (name === undefined) this.find(x, "review", "convex-component", `\`${this.text(x)}\`, all of ${of.from}, is ${of.module} now: check what is read of it`);
      else if (!nameIn(of, name)) missing(x, this.text(x));
    }
    const gone = specs.filter((s) => !nameIn(of, s.imported));
    const rest = gone.filter(isUsed);
    for (const s of rest) missing(s.node, s.imported);
    // (What the entry has goes in an import of its own; the rest stays, and says where it was from. One that nothing uses goes.)
    if (gone.length) {
      if (clause.name) this.addImport(of.module, "default", !!clause.isTypeOnly, clause.name.text);
      for (const s of specs) if (!gone.includes(s)) this.addImport(of.module, s.imported, s.type, s.local);
      if (rest.length) keep.set(d, rest);
      else replaced.push(d);
    } else moved.set(d, { module: of.module });
    this.st.entries.set(of.from, this.st.entries.get(of.from) ?? { file: this.a.name(this.sf.fileName), line: this.a.line(d) });
    this.count("imports of components → their /convex entry");
  }
  /** `export { Workpool } from "@convex-dev/workpool"`. */
  private componentExports(): void {
    for (const d of this.sf.statements) {
      const of = ts.isExportDeclaration(d) && d.moduleSpecifier && ts.isStringLiteral(d.moduleSpecifier) ? entryOf(d.moduleSpecifier.text) : undefined;
      if (!of || !ts.isExportDeclaration(d)) continue;
      // (Another file may read of it what the entry has not.)
      if (!d.exportClause || !ts.isNamedExports(d.exportClause)) this.find(d, "manual", "convex-component", `\`${norm(d, 60)}\` hands on all of ${of.from}, and ${of.module} does not have all its names: export the ones that the app uses by their names. ${componentReadme(of.entry)}`);
      const names = d.exportClause && ts.isNamedExports(d.exportClause) ? d.exportClause.elements : [];
      for (const s of names) if (!nameIn(of, (s.propertyName ?? s.name).text)) this.find(s, "manual", "convex-component", `\`${(s.propertyName ?? s.name).text}\` of ${of.from}: ${of.module} does not have it. ${componentReadme(of.entry)}`);
      this.e.replace(d.moduleSpecifier!.getStart(this.sf), d.moduleSpecifier!.end, JSON.stringify(of.module));
      this.st.entries.set(of.from, this.st.entries.get(of.from) ?? { file: this.a.name(this.sf.fileName), line: this.a.line(d) });
      this.count("imports of components → their /convex entry");
    }
  }

  /** The Convex functions of packages that the output still exports (package-functions.ts). */
  packaged: readonly Packaged[] = [];
  /** What is used of a whole module by its name, and no edit replaced: `H.getAll`, `H["getAll"]`, `const { getAll } = H`. No `name`: all of it goes on. */
  private takenOf(name: ts.Identifier, seen = new Set<ts.Node>()): Taken[] {
    if (seen.has(name)) return [];
    seen.add(name);
    return this.usesLeft(name).flatMap((x) => (ts.isPropertyAccessExpression(x) ? [{ at: x, name: x.name.text }] : ts.isQualifiedName(x) ? [{ at: x, name: x.right.text }] : this.takenFrom(x as ts.Expression, seen)));
  }
  /** The same of an expression that is the whole module: `H`, `require("…")`, `await import("…")`. */
  private takenFrom(x: ts.Expression, seen: Set<ts.Node>): Taken[] {
    const e = outerOf(x);
    const p = e.parent;
    if ((ts.isPropertyAccessExpression(p) || ts.isElementAccessExpression(p)) && p.expression === e) return [{ at: p, name: memberName(p) }];
    if (!ts.isVariableDeclaration(p) || p.initializer !== e) return [{ at: x }];
    if (ts.isObjectBindingPattern(p.name)) return p.name.elements.map((y) => ({ at: y, name: y.dotDotDotToken ? undefined : keyOf(y.propertyName ?? (ts.isIdentifier(y.name) ? y.name : undefined)) }));
    const isExported = ts.isVariableStatement(p.parent.parent) && !!p.parent.parent.modifiers?.some((y) => y.kind === ts.SyntaxKind.ExportKeyword);
    return [...(isExported ? [{ at: p.name }] : []), ...(ts.isIdentifier(p.name) ? this.takenOf(p.name, seen) : [])];
  }
  /** An item for each member of convex-helpers that is still used. */
  private sayHelpers(all: readonly Taken[], m: string, how = ""): void {
    const said = new Set<string>();
    for (const { at, name } of all) {
      const text = ts.isImportSpecifier(at) || ts.isExportSpecifier(at) || ts.isBindingElement(at) || ts.isImportTypeNode(at) ? (name ?? this.text(at)) : norm(at, 60);
      if (said.has(text)) continue;
      said.add(text);
      this.find(at, "manual", "convex-helpers", `convex-helpers \`${text}\` (${m}): no automatic port. ${name === undefined ? "It goes on whole from here, and what is read of it there is not known: name each member where it is used." : helperHint(name)}${how}`);
    }
  }
  /** convex-helpers where no `import … from` names it: `import H = require("…")`, `export … from "…"`, `require("…")`, `import("…")`, `import("…").T`. */
  private helperModules(): void {
    const isIt = (e: ts.Node | undefined): e is ts.StringLiteralLike => !!e && ts.isStringLiteralLike(e) && /^convex-helpers(\/|$)/.test(e.text);
    const visit = (n: ts.Node): void => {
      if (ts.isImportDeclaration(n) || this.e.consumed(n.getStart(this.sf), n.end)) return;
      if (ts.isImportEqualsDeclaration(n)) {
        const m = ts.isExternalModuleReference(n.moduleReference) ? n.moduleReference.expression : undefined;
        if (!isIt(m)) return;
        const isExported = !!n.modifiers?.some((y) => y.kind === ts.SyntaxKind.ExportKeyword);
        const left = [...(isExported ? [{ at: n.name }] : []), ...this.takenOf(n.name)];
        if (left.length) this.sayHelpers(left, m.text);
        else this.deleteLine(n);
        return;
      }
      if (ts.isExportDeclaration(n) && isIt(n.moduleSpecifier)) {
        const again = " This file exports it again: delete that once no code reads it.";
        const names = n.exportClause && ts.isNamedExports(n.exportClause) ? n.exportClause.elements.map((y) => ({ at: y, name: (y.propertyName ?? y.name).text })) : [{ at: n }];
        return this.sayHelpers(names, n.moduleSpecifier.text, again);
      }
      if (ts.isImportTypeNode(n) && ts.isLiteralTypeNode(n.argument) && isIt(n.argument.literal)) {
        let of = n.qualifier;
        while (of && ts.isQualifiedName(of)) of = of.left;
        this.sayHelpers([{ at: n, name: of?.text }], n.argument.literal.text);
      }
      if (ts.isCallExpression(n) && isIt(n.arguments[0])) {
        const isImport = n.expression.kind === ts.SyntaxKind.ImportKeyword;
        const p = outerOf(n).parent;
        if (isImport || (ts.isIdentifier(n.expression) && n.expression.text === "require")) {
          const all = !isImport ? this.takenFrom(n, new Set()) : ts.isAwaitExpression(p) ? this.takenFrom(p, new Set()) : [];
          // (One that is loaded, and of which nothing is seen to be read, is said too.)
          this.sayHelpers(all.length ? all : [{ at: n }], n.arguments[0].text);
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(this.sf);
  }

  private imports(): void {
    const sf = this.sf;
    const decls = sf.statements.filter(ts.isImportDeclaration);
    /** Declarations to re-render: decl → kept specs. */
    const keep = new Map<ts.ImportDeclaration, Spec[]>();
    const replaced: ts.ImportDeclaration[] = [];
    /** The new module of a declaration, and what to say of it. Written at the end, once: names of it, or all of it, may go before that. */
    const moved = new Map<ts.ImportDeclaration, { module: string; code?: string; message?: string }>();
    /** Declarations standing for names whose module is gone. */
    const placeholders: string[] = [];
    const generated = (m: string, mod: string) => new RegExp(`^(\\.{1,2}/)+_generated/${mod}(\\.js)?$`).test(m);
    for (const d of decls) {
      const m = (d.moduleSpecifier as ts.StringLiteral).text;
      const clause = d.importClause;
      // Modules the output does not have (Better Auth's component, a local component's folder): better-auth.ts.
      const gone = this.st.auth?.importGone(this, d);
      if (gone) {
        placeholders.push(...gone);
        replaced.push(d);
        continue;
      }
      const named = clause?.namedBindings && ts.isNamedImports(clause.namedBindings) ? clause.namedBindings : undefined;
      const specs: Array<Spec & { node: ts.ImportSpecifier }> = (named?.elements ?? []).map((s) => ({
        imported: (s.propertyName ?? s.name).text,
        local: s.name.text,
        type: s.isTypeOnly || !!clause?.isTypeOnly,
        node: s,
      }));
      const used = (s: { node: ts.ImportSpecifier }) => {
        const sym = this.a.symbolOf(s.node.name);
        return !sym || this.refsOutside(sym);
      };
      if (m === "convex/server" || m === "convex/values") {
        if (clause?.name || (clause?.namedBindings && ts.isNamespaceImport(clause.namedBindings))) {
          moved.set(d, { module: EMBER_SERVER, code: "namespace-import", message: `\`${this.text(d)}\`: now from ${EMBER_SERVER}; check the names it uses` });
          continue;
        }
        const residual: Spec[] = [];
        for (const s of specs) {
          if (s.imported === "ConvexError") {
            if (used(s)) {
              this.addImport(EMBER_SERVER, "AppError", s.type, s.local);
              this.find(s.node, "review", "convex-error-type", "ConvexError is still used: it now names Ember's AppError (`code`, `data`)");
            }
            continue;
          }
          if (!used(s)) continue;
          if (SAME_NAME.has(s.imported)) this.addImport(EMBER_SERVER, s.imported, s.type, s.local);
          else if (RENAMED[s.imported]) {
            this.addImport(VALUES_ONLY.has(RENAMED[s.imported]!) && RENAMED[s.imported] !== "JSONValue" ? EMBER_VALUES : EMBER_SERVER, RENAMED[s.imported]!, s.type, s.local);
            const note = RENAME_NOTES[s.imported];
            if (note) this.find(s.node, "review", "renamed-type", `${s.imported} → ${RENAMED[s.imported]}: ${note}`);
          } else if (VALUES_ONLY.has(s.imported)) {
            this.addImport(EMBER_VALUES, s.imported, s.type, s.local);
            this.find(s.node, "info", "values-import", `${s.imported} comes from ${EMBER_VALUES} (add it to package.json; @freecorps/ember-server depends on it)`);
          } else if (used(s)) {
            residual.push(s);
            this.find(s.node, "manual", "unsupported-api", `\`${s.imported}\` from ${m} has no Ember equivalent: rewrite its uses`);
          }
        }
        if (residual.length) keep.set(d, residual);
        else replaced.push(d);
        this.count("imports convex/* → @freecorps/ember-server");
        continue;
      }
      if (generated(m, "dataModel") || generated(m, "api")) {
        const move = generated(m, "dataModel") ? "DataModel" : "components";
        if (!specs.some((s) => s.imported === move)) continue;
        const serverMod = m.replace(/_generated\/(dataModel|api)(\.js)?$/, "_generated/server");
        for (const s of specs) if (s.imported === move && used(s)) this.addImport(serverMod, s.imported, s.type, s.local);
        const rest = specs.filter((s) => s.imported !== move);
        if (rest.length) keep.set(d, rest);
        else replaced.push(d);
        this.count(`${move} from _generated/server`);
        continue;
      }
      if (m === "convex-helpers" || m.startsWith("convex-helpers/")) {
        // (`import * as helpers`: what it is still used for.)
        const wholes = [clause?.name, clause?.namedBindings && ts.isNamespaceImport(clause.namedBindings) ? clause.namedBindings.name : undefined].filter((x) => x !== undefined);
        const left = wholes.flatMap((x) => this.takenOf(x));
        this.sayHelpers(left, m);
        if (left.length) {
          for (const s of specs) if (used(s) && !this.replaced(s.node)) this.sayHelpers([{ at: s.node, name: s.imported }], m);
          continue;
        }
        const rest = specs.filter((s) => used(s) && !this.replaced(s.node));
        this.sayHelpers(rest.map((s) => ({ at: s.node, name: s.imported })), m);
        if (rest.length === specs.length && specs.length) continue;
        if (rest.length) keep.set(d, rest);
        else replaced.push(d);
        continue;
      }
      if (m === "convex-test") {
        moved.set(d, { module: "@freecorps/ember-testing/convex-test", code: "convex-test", message: "convex-test → @freecorps/ember-testing/convex-test (PLAN §22 L8)" });
        continue;
      }
      if (m === "convex/react" || m === "convex/browser" || m === "convex/nextjs" || m.startsWith("convex/")) {
        this.find(d, "manual", "unsupported-api", `import from ${m} in server code: use the Ember client packages (@freecorps/ember-client, -react) outside ember/`);
        continue;
      }
      const component = entryOf(m);
      if (component) {
        this.component(d, component, specs, used, keep, moved, replaced);
        continue;
      }
      if (m.startsWith("@convex-dev/")) this.find(d, "manual", "convex-component", `${m}: Convex component or package, no automatic port. ${componentHint(m)}`);
    }

    // Render: merge additions into an existing declaration of the same module, else into the first replaced one.
    const existing = new Map<string, ts.ImportDeclaration>();
    for (const d of decls) {
      const c = d.importClause;
      const m = (d.moduleSpecifier as ts.StringLiteral).text;
      if (!replaced.includes(d) && c && !c.name && c.namedBindings && ts.isNamedImports(c.namedBindings) && !existing.has(m)) existing.set(m, d);
    }
    const specsOf = (d: ts.ImportDeclaration): Spec[] =>
      keep.get(d) ??
      ((d.importClause!.namedBindings as ts.NamedImports).elements.map((s) => ({ imported: (s.propertyName ?? s.name).text, local: s.name.text, type: s.isTypeOnly || !!d.importClause!.isTypeOnly })) as Spec[]);
    // A name whose every use now calls its synchronous copy (#238 item 5) leaves its import (the copy's name is added
    // below): only names the renames emptied, never one that was unused already.
    const emptied = new Set<ts.ImportSpecifier>();
    for (const t of this.a.twins.values()) {
      for (const r of t.refs) {
        const spec = r.module && r.id.getSourceFile() === sf ? this.a.symbolOf(r.id)?.declarations?.[0] : undefined;
        const sym = spec && ts.isImportSpecifier(spec) ? this.a.symbolOf(spec.name) : undefined;
        if (spec && ts.isImportSpecifier(spec) && sym && !this.refsOutside(sym)) emptied.add(spec);
      }
    }
    // One of what its module has no more: a `Triggers`, what made and flushed the values kept for them.
    const removed = new Set<ts.Node>(this.a.triggerRegistrations.flatMap((r) => r.registry.declarations ?? []));
    const { gone } = appStates(this.a);
    for (const d of decls) for (const spec of d.importClause?.namedBindings && ts.isNamedImports(d.importClause.namedBindings) ? d.importClause.namedBindings.elements : []) {
      const sym = this.a.symbolOf(spec.name);
      const of = sym && this.a.declOf(spec.name);
      if (of && (removed.has(of) || gone.has(of) || gone.has(of.parent?.parent) || this.schemas.has(sym)) && !this.refsOutside(sym)) emptied.add(spec);
    }
    // (`import schema from "./schema"`, for the streams alone.)
    for (const d of decls) {
      const name = d.importClause?.name;
      const sym = name && !d.importClause!.namedBindings ? this.a.symbolOf(name) : undefined;
      if (sym && this.schemas.has(sym) && !replaced.includes(d) && !this.refsOutside(sym, d)) replaced.push(d);
    }
    // The same for names only Better Auth's own code used (createClient, the options): it went to auth.config.ts.
    const auth = this.st.auth;
    if (auth) {
      const gone = (name: ts.Identifier) => (auth.edited(sf) && this.emptied(name)) || auth.gonePart(name);
      for (const d of decls) {
        const c = d.importClause;
        if (!c || replaced.includes(d)) continue;
        const named = c.namedBindings && ts.isNamedImports(c.namedBindings) ? c.namedBindings.elements : [];
        for (const s of named) if (gone(s.name)) emptied.add(s);
        const alone = c.namedBindings ? (ts.isNamespaceImport(c.namedBindings) && !c.name ? c.namedBindings.name : undefined) : c.name;
        if (alone && gone(alone)) replaced.push(d);
      }
    }
    for (const spec of emptied) {
      const d = spec.parent.parent.parent;
      if (!ts.isImportDeclaration(d) || d.importClause?.name || replaced.includes(d)) continue;
      const rest = specsOf(d).filter((x) => x.local !== spec.name.text);
      const m = (d.moduleSpecifier as ts.StringLiteral).text;
      if (rest.length) keep.set(d, rest);
      else {
        keep.delete(d);
        replaced.push(d);
        if (existing.get(m) === d) existing.delete(m);
      }
    }
    if (placeholders.length) {
      const next = sf.statements[sf.statements.indexOf(decls[decls.length - 1]!) + 1];
      this.e.insert(next ? next.getStart(sf, true) : sf.end, `${placeholders.join("\n")}\n\n`);
    }
    const fresh: string[] = [];
    for (const [m, adds] of this.adds) {
      const d = existing.get(m);
      if (d) {
        const merged = [...specsOf(d)];
        for (const s of adds) if (!merged.some((x) => x.local === s.local)) merged.push(s);
        keep.set(d, merged);
      } else fresh.push(renderImport(m, adds));
    }
    // Each declaration is written by one of these: replaced as a whole, printed again, or only its module.
    for (const [d, { module, code, message }] of moved) {
      if (replaced.includes(d)) continue;
      if (!keep.has(d)) this.e.replace(d.moduleSpecifier.getStart(sf), d.moduleSpecifier.end, JSON.stringify(module));
      if (code !== undefined && message !== undefined) this.find(d, "review", code, message);
    }
    for (const [d, specs] of keep) this.e.replace(d.getStart(sf), d.end, renderImport(moved.get(d)?.module ?? (d.moduleSpecifier as ts.StringLiteral).text, specs));
    if (fresh.length) {
      const first = replaced.shift();
      if (first) this.e.replace(first.getStart(sf), first.end, fresh.join("\n"));
      else {
        const last = decls[decls.length - 1];
        const at = last ? last.end : directivesEnd(sf);
        this.e.insert(at, `${at === 0 ? "" : "\n"}${fresh.join("\n")}${at === 0 ? "\n" : ""}`);
      }
    }
    for (const d of replaced) this.deleteLine(d);
  }
}

function renderImport(module: string, specs: Spec[]): string {
  const allType = specs.every((s) => s.type);
  const list = specs.map((s) => `${s.type && !allType ? "type " : ""}${s.imported === s.local ? s.local : `${s.imported} as ${s.local}`}`).join(", ");
  return `import ${allType ? "type " : ""}{ ${list} } from ${JSON.stringify(module)};`;
}

function directivesEnd(sf: ts.SourceFile): number {
  let end = 0;
  for (const s of sf.statements) {
    if (ts.isExpressionStatement(s) && ts.isStringLiteral(s.expression)) end = s.end;
    else break;
  }
  return end;
}

const CODE_LIKE = /^[A-Za-z][A-Za-z0-9_.:-]{0,63}$/;

/** The error code of a ConvexError payload: `"NOT_FOUND"` or `{ code: "NOT_FOUND", ... }` → NotFound. */
export function codeOf(arg: ts.Expression): { code: string; raw: string } | undefined {
  const a = skipOuter(arg);
  let raw: string | undefined;
  if (ts.isStringLiteralLike(a)) raw = a.text;
  else if (ts.isObjectLiteralExpression(a)) {
    for (const p of a.properties) {
      if (ts.isPropertyAssignment(p) && keyOf(p.name) === "code" && ts.isStringLiteralLike(p.initializer)) raw = p.initializer.text;
    }
  }
  if (raw === undefined || !CODE_LIKE.test(raw)) return undefined;
  return { code: pascal(raw), raw };
}

/** `NOT_FOUND`, `not-found`, `notFound` → `NotFound` (defineErrors codes are PascalCase). */
export function pascal(raw: string): string {
  const parts = raw.split(/[^A-Za-z0-9]+/).filter(Boolean);
  const out = parts
    .map((p) => (p === p.toUpperCase() || p === p.toLowerCase() ? p.charAt(0).toUpperCase() + p.slice(1).toLowerCase() : p.charAt(0).toUpperCase() + p.slice(1)))
    .join("");
  return (/^[0-9]/.test(out) ? `E${out}` : out).slice(0, 64) || "AppError";
}

/** What a stream of convex-helpers has and a query has not. */
const STREAM_ONLY = new Set(["filterWith", "map", "flatMap", "distinct", "narrow", "reflect", "iterWithKeys", "getOrder", "getIndexFields", "getEqualityIndexFilter"]);
function streamHint(name: string): string {
  if (name === "filterWith") return "Use .filter() on each query, or filter the page (it may come short).";
  if (name === "map") return "Map the page or the documents after they are read.";
  if (name === "flatMap") return "Read the page of the outer query, and the inner ones for each of its documents.";
  if (name === "narrow") return "Give the narrower range to `.withIndex()`.";
  if (name === "distinct") return "Read .first() of the range past the last value found, in a loop, or keep a table of the values.";
  return "";
}

/** What is used of a module, by its name there. */
interface Taken {
  at: ts.Node;
  name?: string | undefined;
}
function helperHint(name: string): string {
  if (name === "Triggers") return "Ember has triggers natively: ember/triggers.ts with defineTriggers (contracts.md \"Triggers\").";
  if (/^custom(Query|Mutation|Action|Ctx)$/.test(name)) return "Use builder.use(...) middlewares (docs/design/dx.md §3.8).";
  if (/^get(All|OneFrom|ManyFrom|ManyVia)/.test(name)) return "Reads are synchronous: `ids.map((id) => ctx.db.get(id))` or `ctx.db.query(t).withIndex(...).collect()`.";
  if (name === "paginator" || name === "stream") return "Given `ctx.db`, it is `ctx.db`: `ctx.db.query(...).withIndex(...).paginate(opts)`.";
  if (/^([Mm]erged|Concat|Query|Empty|Singleton)Stream/.test(name)) return "Use mergeStreams([q1, q2], orderBy) of @freecorps/ember-server over `ctx.db.query(...)` (contracts.md \"Merged streams\").";
  if (/rowLevelSecurity|wrapDatabase/i.test(name)) return "Check access in a .use() middleware or in `authorize` (queries).";
  if (/^z[A-Z]/.test(name) || name === "zid") return "Use v validators (Ember's v has refinements: .min/.max/.email..., docs/design/dx.md §3.10).";
  return "";
}

/** Where an entry says what is not as in Convex. */
export const componentReadme = (entry: ComponentEntry): string => `What is not there, and what differs: "Coming from Convex" in the README of ${entry.to}`;

function componentHint(m: string): string {
  if (m.startsWith("@convex-dev/auth")) return "Ember auth is Better Auth (ember/auth.config.ts): ctx.auth.getUserIdentity()?.subject is the user id.";
  if (m.startsWith("@convex-dev/workflow")) return "Use @freecorps/ember-workflows.";
  if (m.startsWith("@convex-dev/aggregate")) return "Use defineTable(...).aggregate(name, ...) and ctx.db.aggregate (built in).";
  return "";
}
