// `ember migrate convex` and an app's Better Auth (#238 item 1, docs/migrate-from-convex.md "Better Auth"): what used
// `@convex-dev/better-auth`, the packaged component or a "local install" (its own component folder), becomes Ember's.
//
// - The options (`createAuthOptions(ctx)`) become `ember/auth.config.ts` (auth-config.ts), with the organization tables
//   copied into the organization shards and the indexes the converted reads need.
// - `authComponent.getAuthUser(ctx)`, `safeGetAuthUser` and `getAnyUserById` keep their names, over `ctx.auth.user()`
//   (or the token's claims in an app without organizations): functions of the generated `authCompat.ts`
//   (auth-compat.ts), synchronous in queries and mutations, so what awaited them can be synchronous too.
// - `ctx.runQuery(components.betterAuth.adapter.findOne | findMany, ...)` becomes a query on the copied table when its
//   `where` is a literal list of equalities that one organization's shard answers exactly as Convex did; in an action,
//   `ctx.authAdmin`. Everything else stays as it is and is reported with the call that replaces it.
// - `createClient`, `createAuth`, `registerRoutes`, `clientApi` and `triggersApi` go. A use of them with no target
//   keeps the name, bound to `notConverted("...")`: the module still loads, the use throws, and the report has it.
//
// The rules of the analysis hold: nothing that does I/O becomes synchronous, and a rewritten read never sees a row
// Convex's call did not.

import { posix } from "node:path";
import type { AuthAdminReadModelName, AuthCommandModelName } from "@freecorps/ember-server";
import ts from "typescript";
import { isFnNode, norm, skipOuter, type Analysis, type AuthHooks, type FnNode, type Klass, type Severity } from "./analyze.ts";
import type { CompatPart } from "./auth-compat.ts";
import { AuthConfigWriter, BETTER_AUTH_PKG, plainModule, resolveModule, type AuthConfigResult } from "./auth-config.ts";
import { PROVIDER_TOKEN_TARGET, VERIFICATION_TARGET, type AuthComponent, type LocalComponent } from "./components.ts";
import type { FileRewriter } from "./rewrite.ts";

/** The Better Auth models whose rows Ember copies into the organization shards (`REPLICATED_MODELS` of ember-auth). */
const COPIED = new Set(["organization", "member", "invitation", "team", "teamMember", "user"]);
/**
 * The indexes every copied table has (`authReplicaSpec`; a test holds them equal), by field, the one with the fewest
 * rows of a shard under each key first: one user's membership before every member of the organization.
 */
export const AUTO_INDEXES: Readonly<Record<string, readonly string[]>> = {
  organization: ["slug"],
  member: ["userId", "organizationId"],
  invitation: ["email", "inviterId", "organizationId"],
  team: ["organizationId"],
  teamMember: ["userId", "teamId"],
  user: ["email"],
};
/** Models with many rows in one organization: another equality beside `organizationId` alone gets an index of its own. */
const LARGE = new Set(["member", "invitation"]);
/**
 * The fields that name rows of one organization (or one user): with an equality on one of them, a shard exists whose
 * copy answers exactly what Convex's table did. Without one the call reads rows of every organization, which no shard
 * holds.
 */
const PLACED: Readonly<Record<string, readonly string[]>> = {
  organization: ["id", "slug"],
  member: ["id", "organizationId"],
  invitation: ["id", "organizationId"],
  team: ["id", "organizationId"],
  teamMember: ["id", "teamId"],
  user: ["id", "email"],
};
/** Models `ctx.authAdmin` pages by `createdAt`. */
const DATED = new Set(["user", "session", "organization", "member", "invitation", "team"]);
/** The fields that name one row: `findOne` over them has one answer, whatever order the rows are in. */
const UNIQUE: Readonly<Record<string, readonly string[]>> = {
  organization: ["slug"],
  member: ["organizationId", "userId"],
  teamMember: ["teamId", "userId"],
  user: ["email"],
  session: ["token"],
};
/** The models `ctx.authAdmin` reads (the type holds the list complete). */
const AUTH_READ_MODELS: Record<AuthCommandModelName | AuthAdminReadModelName, true> = {
  user: true, session: true, organization: true, member: true, invitation: true, team: true, teamMember: true, organizationRole: true, subscription: true,
  account: true, verification: true, twoFactor: true, jwks: true, passkey: true, apikey: true, walletAddress: true, ssoProvider: true, deviceCode: true,
  oauthClient: true, oauthAccessToken: true, oauthRefreshToken: true, oauthConsent: true,
};
const TOKEN_FIELDS = /\b(accessToken|refreshToken|idToken)\b/;
const CLIENT_READS = new Set(["getAuthUser", "safeGetAuthUser", "getAnyUserById"]);

interface AuthClient {
  decl: ts.VariableDeclaration & { name: ts.Identifier };
  stmt: ts.VariableStatement;
  call: ts.CallExpression;
  options?: ts.ObjectLiteralExpression;
}
interface AdapterCall {
  call: ts.CallExpression;
  /** `ctx` of `ctx.runQuery(...)`. */
  ctx: ts.Expression;
  op: string;
  args: ts.ObjectLiteralExpression | undefined;
  model: string | undefined;
}
interface Clause {
  field: ts.StringLiteralLike;
  name: string;
  value: ts.Expression;
  /** Only an equality joined with AND. */
  eq: boolean;
}
type Parts = Array<string | readonly [number, number]>;

/** A local component that is a Better Auth "local install" (its adapter is `createApi` of the package). */
const isBetterAuth = (c: LocalComponent, read: (f: string) => string): boolean => c.files.some((f) => /\.(ts|js)$/.test(f) && /@convex-dev\/better-auth/.test(read(f)));
/**
 * Files of a local install's folder that are the app's own Better Auth setup (`createClient`, the options), not the
 * component's: they are converted like the app's.
 */
export function promotedFiles(components: readonly LocalComponent[], read: (f: string) => string): Set<string> {
  const setup = (text: string) => /@convex-dev\/better-auth["']/.test(text) && /\bcreateClient\s*[<(]/.test(text) && !/["']\.\/_generated\//.test(text);
  return new Set(components.filter((c) => isBetterAuth(c, read)).flatMap((c) => c.files.filter((f) => /\.(ts|js)$/.test(f) && setup(read(f)))));
}

const propOf = (o: ts.ObjectLiteralExpression, name: string): ts.Expression | undefined => {
  for (const p of o.properties) {
    if (ts.isPropertyAssignment(p) && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) && p.name.text === name) return p.initializer;
    if (ts.isShorthandPropertyAssignment(p) && p.name.text === name) return p.name;
  }
  return undefined;
};

export class BetterAuth implements AuthHooks, AuthComponent {
  readonly a: Analysis;
  /** The names the app reaches the component by (`components.<name>`). */
  readonly names = new Set<string>();
  /** Its local install, when it has one. */
  readonly local: LocalComponent | undefined;
  readonly clients: AuthClient[] = [];
  /** The functions that build the options and the `auth` object (`createAuthOptions`, `createAuth`): they go. */
  readonly own = new Set<FnNode>();
  /** Parts of authCompat.ts the output imports. */
  readonly parts = new Set<CompatPart>();
  /** ember/auth.config.ts; null when the options were not found. */
  config: AuthConfigResult | null = null;
  /** model → index → fields, for `ember.replicate`. */
  readonly indexes = new Map<string, Map<string, readonly string[]>>();
  /** Where converted code throws the "Unauthenticated" error (`file:line`). */
  readonly unauthenticated: string[] = [];
  /** Files of local components the output keeps, as they are: plain modules the app or auth.config.ts imports. */
  readonly carried = new Set<string>();
  /** notConverted.ts is imported by some file. */
  placeholders = false;
  /** Each `betterAuth(...)` call's options. */
  private readonly created: ts.ObjectLiteralExpression[] = [];
  /** Option objects after the first one with `database: authComponent.adapter(ctx)`. */
  private readonly otherOptions: ts.ObjectLiteralExpression[] = [];
  private options: { node: ts.ObjectLiteralExpression; fn: FnNode | undefined } | undefined;
  private readonly edits = new Map<ts.SourceFile, Array<(rw: FileRewriter) => void>>();
  private readonly sources: ts.SourceFile[];
  private readonly components: readonly LocalComponent[];
  private readonly all: ReadonlySet<string>;
  /** The files being converted (relative). */
  private readonly app: ReadonlySet<string>;
  private readonly read: (f: string) => string;

  constructor(a: Analysis, all: readonly string[], components: readonly LocalComponent[], packaged: readonly string[], read: (f: string) => string) {
    this.a = a;
    this.all = new Set(all);
    this.components = components;
    this.read = read;
    this.sources = a.program.getSourceFiles().filter((sf) => a.files.has(sf.fileName));
    this.app = new Set(this.sources.map((sf) => a.rel(sf.fileName)));
    for (const n of packaged) this.names.add(n);
    this.local = components.find((c) => isBetterAuth(c, read));
    if (this.local) this.names.add(this.local.name);
    for (const sf of this.sources) if (sf.text.includes("better-auth")) this.detect(sf);
  }

  /** The app uses the component. */
  get active(): boolean {
    return this.clients.length > 0 || this.names.size > 0;
  }
  /** `auth:*` tables exist in the output: the generated config copies the organization tables. */
  get copies(): boolean {
    return !!this.config?.organization;
  }

  // --------------------------------------------------------------------------------------------- detection

  private detect(sf: ts.SourceFile): void {
    const visit = (n: ts.Node): void => {
      if (ts.isCallExpression(n)) {
        const imp = this.a.importOf(n.expression);
        const d = n.parent;
        if (imp?.name === "createClient" && BETTER_AUTH_PKG.test(imp.module) && ts.isVariableDeclaration(d) && ts.isIdentifier(d.name) && ts.isVariableStatement(d.parent.parent)) {
          const opts = n.arguments[1] && skipOuter(n.arguments[1]);
          this.clients.push({ decl: d as AuthClient["decl"], stmt: d.parent.parent, call: n, ...(opts && ts.isObjectLiteralExpression(opts) ? { options: opts } : {}) });
          const c = n.arguments[0] && skipOuter(n.arguments[0]);
          if (c && ts.isPropertyAccessExpression(c) && ts.isIdentifier(c.expression)) this.names.add(c.name.text);
        }
        if (imp?.name === "betterAuth" && /^better-auth(\/|$)/.test(imp.module)) {
          const fn = this.topFunction(n);
          if (fn) this.own.add(fn);
          const o = n.arguments[0] && skipOuter(n.arguments[0]);
          if (o && ts.isObjectLiteralExpression(o)) this.created.push(o);
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  /** Finds `database: authComponent.adapter(ctx)`: the options object and the function that returns it. */
  private findOptions(): void {
    for (const sf of this.sources) {
      if (!sf.text.includes("adapter")) continue;
      const visit = (n: ts.Node): void => {
        if (ts.isPropertyAssignment(n) && n.name.getText() === "database" && this.clientMethod(skipOuter(n.initializer)) === "adapter") {
          const fn = this.topFunction(n);
          if (fn) this.own.add(fn);
          if (this.options) this.otherOptions.push(n.parent);
          else this.options = { node: n.parent, fn };
          return;
        }
        ts.forEachChild(n, visit);
      };
      visit(sf);
    }
  }
  /** The outermost function around `n`. */
  private topFunction(n: ts.Node): FnNode | undefined {
    let out: FnNode | undefined;
    for (let p: ts.Node | undefined = n; p; p = p.parent) if (isFnNode(p)) out = p;
    return out;
  }
  private clientOf(e: ts.Expression): AuthClient | undefined {
    const x = skipOuter(e);
    if (!ts.isIdentifier(x) || !this.clients.length) return undefined;
    const d = this.a.declOf(x);
    return this.clients.find((c) => c.decl === d);
  }
  /** `authComponent.<method>(...)`: the method. */
  private clientMethod(e: ts.Expression): string | undefined {
    const x = skipOuter(e);
    if (!ts.isCallExpression(x)) return undefined;
    const callee = skipOuter(x.expression);
    return ts.isPropertyAccessExpression(callee) && this.clientOf(callee.expression) ? callee.name.text : undefined;
  }

  // ------------------------------------------------------------------------------- what the analysis asks

  /** Before the analysis: the options, and the trigger handlers (synchronous in Ember, like any trigger). */
  prepare(): void {
    this.findOptions();
    for (const c of this.clients) {
      const triggers = c.options && propOf(c.options, "triggers");
      const t = triggers && skipOuter(triggers);
      if (!t || !ts.isObjectLiteralExpression(t)) continue;
      for (const m of t.properties) {
        const h = ts.isPropertyAssignment(m) ? skipOuter(m.initializer) : undefined;
        if (!h || !ts.isObjectLiteralExpression(h)) continue;
        for (const p of h.properties) {
          const fn = ts.isMethodDeclaration(p) ? p : ts.isPropertyAssignment(p) ? this.a.functionOf(p.initializer) : undefined;
          if (!fn) continue;
          this.a.add(fn, "mutation", "trigger", `Better Auth trigger ${m.name!.getText()}.${p.name!.getText()}`);
          const ctx = fn.parameters[0];
          if (ctx) this.a.bind(ctx.name, ["ctx"]);
        }
      }
    }
  }
  /** Inside a function that goes with the component (its callbacks are ported to auth.config.ts, never analysed). */
  owns(n: ts.Node): boolean {
    if (!this.own.size) return false;
    for (let p: ts.Node | undefined = n; p; p = p.parent) if (isFnNode(p) && this.own.has(p)) return true;
    return false;
  }
  /** `GenericCtx<DataModel>` of the package: a ctx of queries, mutations and actions. */
  isGenericCtx(name: ts.Identifier): boolean {
    if (name.text !== "GenericCtx") return false;
    const imp = this.a.importOf(name);
    return !!imp && BETTER_AUTH_PKG.test(imp.module);
  }
  /** What a call of the component's client is once converted (undefined: not one). */
  classify(e: ts.CallExpression): Klass | undefined {
    const m = this.clientMethod(e);
    if (m === undefined) return this.own.size && ts.isPropertyAccessExpression(skipOuter(e.expression)) && this.onInstance(e) ? this.serverApi(e) : undefined;
    if (CLIENT_READS.has(m) || m === "setUserId") return { k: "sync" };
    return m === "getAuth" || m === "getHeaders" ? this.serverApi(e) : undefined;
  }
  private serverApi(e: ts.CallExpression): Klass {
    return { k: "promise", why: `\`${norm(e.expression)}\` (Better Auth's server API: it runs in the Auth Durable Object, which only an action can wait on)`, io: true, root: { kind: "promise-method", at: e.expression } };
  }
  /** `createAuth(ctx).api.getSession(...)`: a call on what one of the `own` functions returns. */
  private onInstance(e: ts.CallExpression): boolean {
    let x: ts.Expression = skipOuter(e.expression);
    for (;;) {
      if (ts.isPropertyAccessExpression(x)) x = skipOuter(x.expression);
      else if (ts.isCallExpression(x)) {
        const f = this.a.functionOf(x.expression);
        if (f && this.own.has(f)) return true;
        x = skipOuter(x.expression);
      } else if (ts.isIdentifier(x)) {
        const init = this.a.constInit(x);
        const f = init && ts.isCallExpression(skipOuter(init)) ? this.a.functionOf((skipOuter(init) as ts.CallExpression).expression) : undefined;
        return !!f && this.own.has(f);
      } else return false;
    }
  }

  // ------------------------------------------------------------------------------------------------- plan

  private find(n: ts.Node, severity: Severity, code: string, message: string): void {
    this.a.find(n, severity, code, message);
  }
  private edit(n: ts.Node, fn: (rw: FileRewriter) => void): void {
    const sf = n.getSourceFile();
    this.edits.set(sf, [...(this.edits.get(sf) ?? []), fn]);
  }
  /** This file's edits (FileRewriter.run calls it after the synchronous ones). */
  apply(rw: FileRewriter): void {
    for (const fn of this.edits.get(rw.sf) ?? []) fn(rw);
  }
  /** Whether this file has edits of Better Auth's. */
  edited(sf: ts.SourceFile): boolean {
    return this.edits.has(sf);
  }
  /** Imports a part of authCompat.ts; the local name. */
  private compat(rw: FileRewriter, part: CompatPart, type = false): string {
    this.parts.add(part);
    return rw.importHere(this.compatModule, part, type);
  }
  /** `notConverted("name")`, imported. */
  private stub(rw: FileRewriter, name: string): string {
    this.placeholders = true;
    return `${rw.importHere(this.placeholderModule, "notConverted", false)}(${JSON.stringify(name)})`;
  }
  /** Modules of the generated files, relative to the root, without extension. */
  compatModule = "authCompat";
  placeholderModule = "notConverted";

  /** After the analysis: decides every rewrite and reports what has none. */
  plan(): void {
    if (!this.importsGone) return;
    if (this.options) {
      const sf = this.options.node.getSourceFile();
      this.config = new AuthConfigWriter(this.a, this.options.fn, sf, this.all, this.read).write(this.options.node);
      for (const x of this.config.manual) this.find(x.node, "manual", "auth-config", x.message);
      for (const x of this.config.dropped) this.find(x.node, "info", "auth-config", x.message);
      for (const f of this.config.modules) this.carry(f);
      for (const o of this.otherOptions) this.find(o, "manual", "auth-config", `a second set of Better Auth options: ember/auth.config.ts has those of ${this.a.where(this.options.node)}. Ember has one Better Auth: add what differs here to it by hand`);
      for (const o of this.created) {
        if (o === this.options.node || this.otherOptions.includes(o)) continue;
        const more = o.properties.filter((x) => !ts.isSpreadAssignment(x));
        if (more.length) this.find(more[0]!, "manual", "auth-config", `${more.map((x) => `\`${x.name?.getText()}\``).join(", ")} ${more.length === 1 ? "is an option" : "are options"} given beside the others, in \`betterAuth({ ...options, … })\`: not in ember/auth.config.ts; add ${more.length === 1 ? "it" : "them"} there by hand`);
      }
    } else if (this.clients.length) {
      this.find(this.clients[0]!.call, "manual", "auth-config", "Better Auth's options were not found (an object with `database: authComponent.adapter(ctx)`), so ember/auth.config.ts was not generated: write it by hand, `export default defineAuth({ … })` (@freecorps/ember-auth), with `ember: { replicate: { organization: true } }` when the organization plugin is on");
    }
    for (const sf of this.sources) {
      const visit = (n: ts.Node): void => {
        if (isFnNode(n) && this.own.has(n)) return;
        if (ts.isExportDeclaration(n)) this.planReexport(n);
        if (ts.isCallExpression(n)) {
          const call = this.adapterCall(n);
          if (call) this.planAdapter(call);
          if (n.expression.kind === ts.SyntaxKind.ImportKeyword) this.planDynamicImport(n);
        } else if (ts.isPropertyAccessExpression(n) && this.adapterRef(n) && !(ts.isCallExpression(n.parent) && this.adapterCall(n.parent)?.call.arguments[0] === n)) {
          this.find(n, "manual", "auth-adapter", `\`${norm(n)}\` is handed to other code, so what it reads or writes is unknown. The targets are \`ctx.db.query("auth:<model>")\` in a query or a mutation, \`ctx.authCommands.<model>\` for a mutation's writes and \`ctx.authAdmin.<model>\` in an action`);
        } else if (ts.isTypeReferenceNode(n)) {
          this.planComponentType(n);
          const name = ts.isIdentifier(n.typeName) ? n.typeName : undefined;
          if (name && this.isGenericCtx(name)) {
            this.edit(n, (rw) => {
              const wrap = ts.isArrayTypeNode(n.parent) || ts.isTypeOperatorNode(n.parent) || ts.isIndexedAccessTypeNode(n.parent);
              const names = ["QueryCtx", "MutationCtx", "ActionCtx"].map((x) => rw.importHere("_generated/server", x, true));
              rw.e.replace(n.getStart(sf), n.end, wrap ? `(${names.join(" | ")})` : names.join(" | "));
              rw.count("GenericCtx → QueryCtx | MutationCtx | ActionCtx");
            });
          }
        }
        ts.forEachChild(n, visit);
      };
      visit(sf);
    }
    for (const c of this.clients) this.planClient(c);
    this.planOwn();
    this.planCopied();
  }

  /** The references to a declaration across the project (its name, and import and export specifiers, left out). */
  private refs(d: ts.Declaration, name: string): ts.Identifier[] {
    const out: ts.Identifier[] = [];
    for (const sf of this.sources) {
      const names = new Set([name]);
      for (const st of sf.statements) {
        const nb = ts.isImportDeclaration(st) ? st.importClause?.namedBindings : undefined;
        if (nb && ts.isNamedImports(nb)) for (const s of nb.elements) if (s.propertyName?.text === name) names.add(s.name.text);
      }
      const visit = (n: ts.Node): void => {
        if (ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) return;
        if (ts.isIdentifier(n) && names.has(n.text) && n !== (d as ts.NamedDeclaration).name && this.a.declOf(ts.isShorthandPropertyAssignment(n.parent) ? n.parent : n) === d) out.push(n);
        ts.forEachChild(n, visit);
      };
      visit(sf);
    }
    return out;
  }
  /** Code that goes with the component: the option builders' own statements. */
  private gone(n: ts.Node): boolean {
    return this.owns(n) || this.clients.some((c) => c.decl.getSourceFile() === n.getSourceFile() && n.pos >= c.stmt.pos && n.end <= c.stmt.end);
  }

  // ---------------------------------------------------------------------------------------- authComponent

  private planClient(c: AuthClient): void {
    const users: ts.Node[] = [];
    let left = 0;
    for (const id of this.refs(c.decl, c.decl.name.text)) {
      if (this.gone(id)) continue;
      const access = id.parent;
      const call = ts.isPropertyAccessExpression(access) && access.expression === id && ts.isCallExpression(access.parent) && access.parent.expression === access ? access.parent : undefined;
      const method = call && ts.isPropertyAccessExpression(access) ? access.name.text : undefined;
      if (call && method && CLIENT_READS.has(method)) {
        if (method === "getAuthUser") this.unauthenticated.push(this.a.where(call));
        if (method !== "getAnyUserById") users.push(call);
        this.edit(call, (rw) => {
          rw.e.replace(access.getStart(rw.sf), access.end, this.compat(rw, method as CompatPart));
          rw.count(`authComponent.${method} → ${method === "getAnyUserById" ? "auth:user" : this.copies ? "ctx.auth.user()" : "the identity's claims"}`);
        });
        if (method === "getAnyUserById" && (this.copies || this.kindOf(call) === "action")) {
          this.find(call, "review", "auth-read", `\`${norm(call)}\` reads any user in Convex. ${this.kindOf(call) === "action" ? "In an action it is `ctx.authAdmin.user.findOne`: any user from `global:main`, only the organization's own from its shard (another is an error)" : "It now reads the shard's copy (`auth:user`), which has only the users of that shard's organization: null for anyone else, and for everyone in `global:main`"}`);
        } else if (method === "getAnyUserById") {
          this.find(call, "manual", "auth-adapter", `\`${norm(call)}\`: this app has no organizations, so no shard has a copy of Better Auth's users: keep the profiles you read in a table of your own, filled by \`internal.users.sync\` (contracts.md "Auth"), or read one in an action with \`ctx.authAdmin.user.findOne\``);
        }
        continue;
      }
      const stmt = call && this.statementOf(call);
      if (call && stmt && (method === "registerRoutes" || method === "registerRoutesLazy")) {
        this.edit(stmt, (rw) => {
          rw.deleteLine(stmt);
          rw.count("authComponent.registerRoutes removed (Ember serves /api/auth)");
        });
        this.find(call, "info", "auth-routes", "`registerRoutes` removed: Ember's Worker serves Better Auth's routes itself (`/api/auth/*`, or the `basePath` of ember/auth.config.ts). Requests from another origin need it in `trustedOrigins`");
        continue;
      }
      if (call && stmt && ts.isVariableStatement(stmt) && (method === "clientApi" || method === "triggersApi")) {
        const pattern = (call.parent as ts.VariableDeclaration).name;
        const names = ts.isObjectBindingPattern(pattern) ? pattern.elements.map((el) => ({ from: (el.propertyName ?? el.name).getText(), to: el.name.getText() })) : undefined;
        if (names && method === "triggersApi") {
          this.edit(stmt, (rw) => rw.deleteLine(stmt));
          continue;
        }
        if (names && names.every((n) => n.from === "getAuthUser")) {
          users.push(call);
          this.unauthenticated.push(this.a.where(call));
          this.edit(stmt, (rw) => {
            const query = rw.importHere("_generated/server", "query", false);
            const get = this.compat(rw, "getAuthUser");
            rw.e.replace(stmt.getStart(rw.sf), stmt.end, names.map((n) => `export const ${n.to} = ${query}({ args: {}, handler: (ctx) => ${get}(ctx) });`).join("\n"));
            rw.count("authComponent.clientApi() → a query over getAuthUser");
          });
          continue;
        }
      }
      left++;
      this.leftover(id, call ?? access, method);
    }
    this.planTriggers(c, left > 0);
    this.reportUsers(users);
  }

  /** One finding per file for the current-user reads: what they answer and what differs from Convex. */
  private reportUsers(users: ts.Node[]): void {
    const byFile = new Map<ts.SourceFile, ts.Node[]>();
    for (const n of users) byFile.set(n.getSourceFile(), [...(byFile.get(n.getSourceFile()) ?? []), n]);
    for (const list of byFile.values()) {
      const lines = [...new Set(list.map((n) => this.a.line(n)))].sort((x, y) => x - y);
      const at = `${lines.length === 1 ? "this read" : `the ${lines.length} reads (lines ${lines.slice(0, 12).join(", ")}${lines.length > 12 ? ", …" : ""})`} of the signed-in user now ${lines.length === 1 ? (this.copies ? "goes" : "answers") : this.copies ? "go" : "answer"}`;
      const actions = list.filter((n) => this.kindOf(n) === "action").length;
      const mixed = list.some((n) => this.kindOf(n) === "mixed");
      const inAction = "`ctx.authAdmin.user.findOne` with the caller's id: from `global:main` it reads anyone, from an organization's shard only that organization's own members (another caller is an error)";
      const same = "`_id` is still the Better Auth id. Convex also read the session row on every call: Ember trusts the token until it expires (5 minutes by default) or its session is revoked, which `sensitive: true` checks at each call";
      const what = this.copies
        ? `through \`ctx.auth.user()\`, which reads the shard's copy of \`auth:user\`: ${lines.length === 1 ? "run it" : "run them"} in the organization's shard (\`shard: { org: fromAuth("org") }\`), since \`global:main\` has no copy and \`ctx.auth.user()\` throws there. A caller who is not a member of that shard's organization reads as signed out, and a profile change arrives moments after Better Auth's own write`
        : "the token's claims (`email`, `name`, `emailVerified`), since an app without organizations has no copy of Better Auth's users in its shards: a claim is as old as the token, and any other field is a type error until you return it from `ember.claims` in ember/auth.config.ts and add it to `AuthUser` in authCompat.ts";
      if (this.copies && actions === list.length) this.find(list[0]!, "review", "auth-user", `${at} through ${inAction}. ${same}`);
      else this.find(list[0]!, "review", "auth-user", `${at} ${what}. ${this.copies && (actions || mixed) ? `In an action it is ${inAction}. ` : ""}${same}`);
    }
  }

  /** The statement a call is, alone: `f();`, or the only initializer of a `const`. */
  private statementOf(call: ts.CallExpression): ts.Statement | undefined {
    const p = call.parent;
    if (ts.isExpressionStatement(p) && ts.isSourceFile(p.parent)) return p;
    if (ts.isVariableDeclaration(p) && ts.isVariableDeclarationList(p.parent) && p.parent.declarations.length === 1 && ts.isVariableStatement(p.parent.parent) && ts.isSourceFile(p.parent.parent.parent)) return p.parent.parent;
    return undefined;
  }

  private planTriggers(c: AuthClient, keepName: boolean): void {
    const name = c.decl.name.text;
    const triggers = c.options && propOf(c.options, "triggers");
    const obj = triggers && skipOuter(triggers);
    const inline = obj && ts.isObjectLiteralExpression(obj) && !ts.isShorthandPropertyAssignment(obj.parent) ? obj : undefined;
    // `const authFunctions: AuthFunctions = internal.auth`, used by this call alone.
    const fns = c.options && propOf(c.options, "authFunctions");
    const fnsDecl = fns && ts.isIdentifier(skipOuter(fns)) ? this.a.symbolOf(ts.isShorthandPropertyAssignment(fns.parent) ? fns.parent : skipOuter(fns))?.valueDeclaration : undefined;
    const fnsStmt = fnsDecl && ts.isVariableDeclaration(fnsDecl) && fnsDecl.initializer && ts.isVariableDeclarationList(fnsDecl.parent) && ts.isVariableStatement(fnsDecl.parent.parent) && fnsDecl.parent.declarations.length === 1 && this.refs(fnsDecl, fnsDecl.name.getText()).every((r) => this.gone(r)) ? fnsDecl.parent.parent : undefined;
    this.edit(c.stmt, (rw) => {
      if (fnsStmt && fnsStmt.getSourceFile() === rw.sf) rw.deleteLine(fnsStmt);
      const start = c.stmt.getStart(rw.sf);
      const stub = keepName ? `${this.exported(c.stmt)}const ${name} = ${this.stub(rw, name)};` : "";
      if (inline) {
        const type = this.compat(rw, "AuthTriggers", true);
        rw.e.rearrange(start, c.stmt.end, [`/** The handlers \`createClient({ triggers })\` had. Nothing calls them yet: the report says where each model's go. */\nexport const authTriggers: ${type} = `, [inline.getStart(rw.sf), inline.end], `;${stub ? `\n${stub}` : ""}`]);
      } else if (stub) rw.e.replace(start, c.stmt.end, stub);
      else rw.deleteLine(c.stmt);
      rw.count("createClient removed (Better Auth is Ember's)");
    });
    if (!triggers) return;
    if (!inline) {
      this.find(triggers, "manual", "auth-trigger", `the triggers of \`${name}\` are not an inline object: they were left out. Better Auth's organization tables have triggers in ember/triggers.ts (\`"auth:member": (ctx, change) => …\`), its users \`internal.users.sync\` (contracts.md "Auth")`);
      return;
    }
    for (const p of inline.properties) {
      const model = p.name && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) ? p.name.text : undefined;
      if (!model) {
        this.find(p, "manual", "auth-trigger", `\`${norm(p, 40)}\`: the model of these triggers is not a literal name; port them by hand`);
        continue;
      }
      if (this.copies && COPIED.has(model)) this.parts.add("authTrigger");
      this.find(p, "manual", "auth-trigger", this.triggerTarget(model));
    }
  }
  private exported(st: ts.Statement): string {
    return ts.canHaveModifiers(st) && ts.getModifiers(st)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ? "export " : "";
  }
  /** Where the triggers of `model` go. */
  private triggerTarget(model: string): string {
    const kept = `kept in \`authTriggers.${model}\`, which nothing calls yet`;
    if (model === "user") {
      return `the \`user\` triggers are ${kept}: Ember calls the internal mutation \`internal.users.sync({ event, user, key })\` (\`sync\` in ember/users.ts, on \`global:main\`) once for each user created, updated or deleted, after Better Auth committed it. Call \`onCreate\`, \`onUpdate\` or \`onDelete\` from it with \`{ ...user, _id: user.id }\`; it has no old document, and an error there cannot undo the sign-up${this.copies ? ". Work that belongs to an organization's shard goes in ember/triggers.ts, on `\"auth:user\"`, which runs in every organization the user is in" : ""}`;
    }
    if (COPIED.has(model)) {
      return this.copies
        ? `the \`${model}\` triggers are ${kept}: in ember/triggers.ts, \`export default defineTriggers({ "auth:${model}": authTrigger<"auth:${model}">(authTriggers.${model}) })\` (\`authTrigger\` of authCompat.ts). It is not wired for you because it runs elsewhere and later: in the organization's shard (its \`ctx.db\` is that shard's), when the change is copied there, so an error cannot undo Better Auth's write, and once for each row that already exists when the organization is first copied`
        : `the \`${model}\` triggers are ${kept}: they need Better Auth's organization tables in the shards (\`ember.replicate.organization\` in ember/auth.config.ts), then \`"auth:${model}"\` in ember/triggers.ts`;
    }
    if (model === "session" || model === "subscription") {
      return `the \`${model}\` triggers are ${kept}: Ember has no ${model} trigger yet (${model === "session" ? "#235 slice 5" : "#235 slice 6"}). Until then, Better Auth's \`databaseHooks${model === "session" ? ".session" : ""}\` in ember/auth.config.ts run in the Auth Durable Object, without \`ctx.db\``;
    }
    return `the \`${model}\` triggers are ${kept}: \`auth:${model}\` is not copied into the app's shards. Better Auth's own hooks (\`databaseHooks\`, a plugin's callbacks) in ember/auth.config.ts run in the Auth Durable Object, without \`ctx.db\``;
  }

  /** A use of the component's client or of `createAuth` with no target: reported, its module still loads. */
  private leftover(id: ts.Identifier, use: ts.Node, method: string | undefined): void {
    if (this.inTypeQuery(id)) {
      this.find(id, "manual", "auth-api", `\`${norm(id.parent.parent ?? id.parent, 60)}\`: the type of Better Auth's Convex client. Use \`AuthDoc<"user">\`, \`AuthDoc<"session">\`… of authCompat.ts (\`AuthDocuments\` of _generated/dataModel), or \`Identity\` of _generated/server for the caller`);
      this.parts.add("AuthDoc");
      return;
    }
    // At module scope it would run while codegen loads the module.
    const stmt = this.moduleStatement(id);
    if (stmt) this.edit(stmt, (rw) => this.unload(rw, stmt, id.text));
    // A query or mutation that waits on it stays async, and its own finding names the call.
    if ((method === "getAuth" || method === "getHeaders" || method === undefined) && this.blockedCandidate(id)) return;
    const target =
      method === "setUserId"
        ? "Ember has no user id of the app on Better Auth's user (deprecated since 0.9): keep the Better Auth id in your own table"
        : method === "getHeaders"
          ? "Ember has no request headers for the session: use `ctx.auth.getUserIdentity()`"
          : "Better Auth's server API runs in the Auth Durable Object: read and write its rows from an action with `ctx.authAdmin.<model>`, or call the endpoint from the client (`authClient`)";
    this.find(use, "manual", "auth-api", `\`${norm(use, 60)}\` has no automatic target. ${target}`);
  }
  private inTypeQuery(n: ts.Node): boolean {
    for (let p: ts.Node | undefined = n.parent; p && !ts.isStatement(p); p = p.parent) if (ts.isTypeQueryNode(p)) return true;
    return ts.isTypeQueryNode(n.parent);
  }
  /** The top-level statement that evaluates `n` when its module loads (undefined: inside a function). */
  private moduleStatement(n: ts.Node): ts.Statement | undefined {
    for (let p: ts.Node | undefined = n; p; p = p.parent) {
      if (isFnNode(p)) return undefined;
      if (ts.isStatement(p) && ts.isSourceFile(p.parent)) return p;
    }
    return undefined;
  }
  private unload(rw: FileRewriter, st: ts.Statement, what: string): void {
    if (rw.e.consumed(st.getStart(rw.sf), st.end)) return;
    if (ts.isVariableStatement(st)) {
      const names = st.declarationList.declarations.flatMap((d) => (ts.isIdentifier(d.name) ? [d.name.text] : ts.isObjectBindingPattern(d.name) ? d.name.elements.map((x) => x.name.getText()) : []));
      rw.e.replace(st.getStart(rw.sf), st.end, names.map((n) => `${this.exported(st)}const ${n} = ${this.stub(rw, n)};`).join("\n"));
    } else if (ts.isExpressionStatement(st)) rw.deleteLine(st);
    rw.count(`module-level use of ${what} removed`);
  }
  private blockedCandidate(n: ts.Node): boolean {
    for (let p: ts.Node | undefined = n; p; p = p.parent) {
      const c = isFnNode(p) ? this.a.candidates.get(p) : undefined;
      if (c) return !c.parent && !this.a.hidden(c) && !this.a.sync.has(c.node) && this.a.ownBlocks(c.node).some((b) => n.pos >= b.node.pos && n.end <= b.node.end);
    }
    return false;
  }

  /** Constants only the options used: auth.config.ts has its copy. */
  private planCopied(): void {
    const copied = this.config?.copied ?? [];
    const inCopy = (n: ts.Node) => copied.some((st) => st.getSourceFile() === n.getSourceFile() && n.pos >= st.pos && n.end <= st.end);
    for (const st of copied) {
      const decls: readonly ts.NamedDeclaration[] = ts.isVariableStatement(st) ? st.declarationList.declarations : [st as ts.FunctionDeclaration];
      if (this.exported(st) || !decls.every((d) => d.name && ts.isIdentifier(d.name) && this.refs(d, d.name.text).every((r) => this.gone(r) || inCopy(r)))) continue;
      this.edit(st, (rw) => {
        rw.deleteLine(st);
        rw.count("constants of Better Auth's options → ember/auth.config.ts");
      });
    }
  }

  /** `createAuthOptions`, `createAuth`: removed, or bound to `notConverted` while something still names them. */
  private planOwn(): void {
    for (const fn of this.own) {
      const decl: ts.Declaration | undefined = ts.isFunctionDeclaration(fn) ? fn : ts.isVariableDeclaration(this.up(fn)) ? (this.up(fn) as ts.VariableDeclaration) : undefined;
      const name = decl && (decl as ts.NamedDeclaration).name;
      const stmt = decl && (ts.isFunctionDeclaration(decl) ? decl : (decl.parent.parent as ts.Statement));
      if (!decl || !name || !ts.isIdentifier(name) || !stmt || !ts.isSourceFile(stmt.parent)) {
        this.find(fn, "manual", "auth-config", "Better Auth's options are not built by a named top-level function: write ember/auth.config.ts (`defineAuth({ … })`) by hand");
        continue;
      }
      let left = 0;
      for (const id of this.refs(decl, name.text)) {
        if (this.gone(id)) continue;
        // An argument of `authComponent.registerRoutes(http, createAuth)` or `getAuth(createAuth, ctx)` goes with the call.
        if (ts.isCallExpression(id.parent) && id.parent.arguments.includes(id) && /^registerRoutes(Lazy)?$/.test(this.clientMethod(id.parent) ?? "")) continue;
        const made = this.staticInstance(id);
        if (made) {
          this.edit(made, (rw) => rw.deleteLine(made));
          this.find(made, "info", "auth-config", `\`${norm(made, 60)}\` removed: a static instance for Better Auth's CLI, which generated the component's schema. Ember creates Better Auth's tables from ember/auth.config.ts`);
          continue;
        }
        left++;
        if (ts.isCallExpression(id.parent) && id.parent.arguments.includes(id) && this.clientMethod(id.parent) === "getAuth") continue;
        this.leftover(id, this.apiUse(id), undefined);
      }
      this.edit(stmt, (rw) => {
        if (left) rw.e.replace(stmt.getStart(rw.sf), stmt.end, `${this.exported(stmt)}const ${name.text} = ${this.stub(rw, name.text)};`);
        else rw.deleteLine(stmt);
        rw.count("Better Auth's options → ember/auth.config.ts");
      });
    }
  }
  /** `export const auth = createAuth({} as any)` at module scope, that nothing uses: its statement. */
  private staticInstance(id: ts.Identifier): ts.Statement | undefined {
    const call = id.parent;
    if (!ts.isCallExpression(call) || call.expression !== id || (call.arguments[0] && !(ts.isObjectLiteralExpression(skipOuter(call.arguments[0])) && !(skipOuter(call.arguments[0]) as ts.ObjectLiteralExpression).properties.length))) return undefined;
    const st = this.moduleStatement(id);
    if (!st || !ts.isVariableStatement(st) || st.declarationList.declarations.length !== 1) return undefined;
    const d = st.declarationList.declarations[0]!;
    return ts.isIdentifier(d.name) && !this.refs(d, d.name.text).length ? st : undefined;
  }
  private up(n: ts.Node): ts.Node {
    let p = n.parent;
    while (ts.isParenthesizedExpression(p) || ts.isAsExpression(p) || ts.isSatisfiesExpression(p)) p = p.parent;
    return p;
  }
  /** `createAuth(ctx).api.signUpEmail` around a reference to `createAuth`. */
  private apiUse(id: ts.Identifier): ts.Node {
    let n: ts.Node = id;
    while ((ts.isCallExpression(n.parent) && n.parent.expression === n) || (ts.isPropertyAccessExpression(n.parent) && n.parent.expression === n)) n = n.parent;
    return n;
  }

  // ------------------------------------------------------------------------------------------ the adapter

  /** `ctx.runQuery(components.betterAuth.adapter.findOne, { ... })` (or `runMutation`). */
  adapterCall(n: ts.CallExpression): AdapterCall | undefined {
    const callee = skipOuter(n.expression);
    if (!ts.isPropertyAccessExpression(callee) || !/^run(Query|Mutation)$/.test(callee.name.text) || !n.arguments[0]) return undefined;
    const op = this.adapterRef(n.arguments[0]);
    if (!op) return undefined;
    const arg = n.arguments[1] && skipOuter(n.arguments[1]);
    let args = arg && ts.isObjectLiteralExpression(arg) ? arg : undefined;
    if (args && callee.name.text === "runMutation") {
      const input = propOf(args, "input");
      const x = input && skipOuter(input);
      args = x && ts.isObjectLiteralExpression(x) ? x : undefined;
    }
    const m = args && propOf(args, "model");
    const model = m && skipOuter(m);
    return { call: n, ctx: callee.expression, op, args, model: model && ts.isStringLiteralLike(model) ? model.text : undefined };
  }
  /** `components.<betterAuth>.adapter.<op>`: the op. */
  adapterRef(e: ts.Expression): string | undefined {
    const x = skipOuter(e);
    if (!ts.isPropertyAccessExpression(x) || !ts.isPropertyAccessExpression(x.expression) || x.expression.name.text !== "adapter" || !ts.isPropertyAccessExpression(x.expression.expression)) return undefined;
    const c = x.expression.expression;
    return this.names.has(c.name.text) && this.a.importOf(c.expression)?.name === "components" ? x.name.text : undefined;
  }

  /** What code runs a call: a query or a mutation, an action, a helper of both, or unknown. */
  kindOf(n: ts.Node): "db" | "action" | "mixed" | "unknown" {
    let kind: "db" | "action" | "unknown" = "unknown";
    for (let p: ts.Node | undefined = n; p; p = p.parent) {
      if (!isFnNode(p)) continue;
      const c = this.a.candidates.get(p);
      if (c?.mixed) return "mixed";
      if (c) kind = "db";
      else if (kind === "unknown" && (this.a.actionHandlers.has(p) || p.parameters.some((q) => this.a.ctxType(q.type)?.kinds.has("action")))) kind = "action";
    }
    return kind;
  }

  private planAdapter(c: AdapterCall): void {
    const kind = this.kindOf(c.call);
    const no = (code: string, message: string) => this.find(c.call, "manual", code, `\`${this.label(c)}\`: ${message}`);
    if (c.model === "verification") {
      no("auth-verification-codes", `the app keeps codes of its own in Better Auth's \`verification\`: ${VERIFICATION_TARGET}`);
      return;
    }
    if (c.model === "account" && this.readsToken(c.call)) {
      no("auth-provider-token", `it reads a provider's token from \`account\`: ${PROVIDER_TOKEN_TARGET}`);
      return;
    }
    if (c.op !== "findOne" && c.op !== "findMany") {
      no("auth-write", this.writeTarget(c, kind));
      return;
    }
    if (!c.args || c.model === undefined) {
      no("auth-adapter", `${c.args ? "its `model` is not a literal name" : "its arguments are not an inline object"}, so the table it reads is unknown. In a query or a mutation the target is \`ctx.db.query("auth:<model>")\` (${[...COPIED].join(", ")}), in an action \`ctx.authAdmin.<model>.${c.op}(where)\``);
      return;
    }
    const why = kind === "action" ? this.actionRead(c, c.args, c.model) : kind === "db" ? this.dbRead(c, c.args, c.model) : kind === "mixed" ? "it is in a helper of queries, mutations and actions, which read Better Auth's rows in different ways: split it" : "the function it is in is not a query, a mutation, an action or a helper the codemod knows";
    if (why) no("auth-adapter", `${why}. ${this.readTarget(c.model, c.op, kind)}`);
  }
  private label(c: AdapterCall): string {
    return `${norm(c.call.arguments[0]!)}${c.model ? `, model "${c.model}"` : ""}`;
  }
  /** The call that replaces a read left as it is. */
  private readTarget(model: string, op: string, kind: string): string {
    const admin = `\`ctx.authAdmin.${model}.${op}([{ field, value }])\``;
    if (kind === "action") return `The target is ${admin}`;
    if (COPIED.has(model) && this.copies) return `The targets are \`ctx.db.query("auth:${model}")\` in the organization's shard, and ${admin} in an action`;
    return `The target is ${admin}, in an action`;
  }
  private writeTarget(c: AdapterCall, kind: string): string {
    const m = c.model ?? "<model>";
    const op = ({ create: "create", updateOne: "update", deleteOne: "delete", deleteMany: "deleteMany" } as Record<string, string>)[c.op];
    if (!op) return `Ember has no \`${c.op}\` for Better Auth's rows: write them one by one (\`ctx.authCommands.${m}\` in a mutation, \`ctx.authAdmin.${m}\` in an action)`;
    return kind === "action" ? `the target is \`ctx.authAdmin.${m}.${op}(…)\`` : `the target is \`ctx.authCommands.${m}.${op}(…)\`, applied after the mutation commits (docs/design/auth-commands.md)`;
  }
  private readsToken(n: ts.Node): boolean {
    const fn = this.topFunction(n);
    return TOKEN_FIELDS.test((fn ?? n).getText());
  }

  /** The clauses of a literal `where`, or why they are not known. */
  private clauses(args: ts.ObjectLiteralExpression): Clause[] | string {
    if (args.properties.some((p) => ts.isSpreadAssignment(p))) return "its arguments have a spread";
    const w = propOf(args, "where");
    const list = w && skipOuter(w);
    if (!list) return [];
    if (!ts.isArrayLiteralExpression(list)) return "its `where` is not an inline list";
    const out: Clause[] = [];
    for (const el of list.elements) {
      const o = skipOuter(el);
      if (!ts.isObjectLiteralExpression(o) || o.properties.some((p) => ts.isSpreadAssignment(p))) return "a clause of its `where` is not an inline object";
      const f = propOf(o, "field");
      const value = propOf(o, "value");
      const field = f && skipOuter(f);
      if (!field || !ts.isStringLiteralLike(field) || !value) return "a clause of its `where` has no literal field";
      const lit = (name: string): string | null | undefined => {
        const x = propOf(o, name);
        const y = x && skipOuter(x);
        return y ? (ts.isStringLiteralLike(y) ? y.text : null) : undefined;
      };
      const [operator, connector, mode] = [lit("operator"), lit("connector"), lit("mode")];
      if (operator === null || connector === null || mode !== undefined) return "a clause of its `where` has an operator that is not a literal";
      out.push({ field, name: field.text === "_id" ? "id" : field.text, value, eq: (operator ?? "eq") === "eq" && connector !== "OR" });
    }
    return out;
  }

  /** A read in a query or a mutation → the copied table; the reason when it cannot be shown to be the same. */
  private dbRead(c: AdapterCall, args: ts.ObjectLiteralExpression, model: string): string | undefined {
    if (!COPIED.has(model)) return `Better Auth's \`${model}\` rows are only in the Auth Durable Object, which a query or a mutation cannot wait on`;
    if (this.config && !this.copies) return "this app has no organization plugin, so its shards have no copy of Better Auth's tables";
    if ((model === "team" || model === "teamMember") && this.config && !this.config.teams) return "teams are not on in the organization plugin's options, so there is no copy of them";
    for (const k of ["select", "sortBy", "offset", "join"]) if (propOf(args, k)) return `its \`${k}\` has no exact form on the copied table (write it in code over the rows)`;
    const where = this.clauses(args);
    if (typeof where === "string") return `${where}, so the index it needs is unknown`;
    if (where.some((w) => !w.eq)) return "its `where` has an operator other than equality, or an OR";
    if (where.some((w) => skipOuter(w.value).kind === ts.SyntaxKind.NullKeyword)) return "its `where` compares with null (which also matches a missing field)";
    if (new Set(where.map((w) => w.name)).size !== where.length) return "its `where` names a field twice";
    if (!where.some((w) => PLACED[model]!.includes(w.name))) {
      return `it reads \`${model}\` rows of every organization (its \`where\` has no ${PLACED[model]!.map((f) => `\`${f === "id" ? "_id" : f}\``).join(" or ")}), and a shard holds only its own organization's`;
    }
    const page = c.op === "findMany" ? propOf(args, "paginationOpts") : undefined;
    if (c.op === "findMany" && !page) return "it has no `paginationOpts`";
    const byId = where.find((w) => w.name === "id");
    // An index of the app's own may not be ready in a shard with rows (`IndexNotReady`), so a read of few rows (one
    // user's membership) goes by an automatic one and filters the rest.
    const best = where.find((w) => w.name === AUTO_INDEXES[model]!.find((f) => where.some((x) => x.name === f)))!;
    const automatic = !!byId || where.length === 1 || !(LARGE.has(model) && best.name === "organizationId");
    const eq = byId ? [byId] : automatic ? [best] : [best, ...where.filter((w) => w !== best).sort((x, y) => (x.name < y.name ? -1 : 1))];
    const rest = where.filter((w) => !eq.includes(w));
    const index = byId ? "by_source_id" : `by_${eq.map((w) => w.name).join("_")}`;
    if (where.some((w) => this.awaits(w.value)) || (page && this.awaits(page))) return "a value in its arguments is awaited in place (put it in a `const` first)";
    if (!this.config) return `ember/auth.config.ts was not generated, so the app's shards have no copy of Better Auth's tables yet. Copy them there (\`ember: { replicate: { organization: true${automatic ? "" : `, ${model}: { indexes: { ${index}: [${eq.map((w) => `"${w.name}"`).join(", ")}] } }`} } }\`) and read this with \`.withIndex("${index}", …)\``;
    if (!automatic) this.indexes.set(model, (this.indexes.get(model) ?? new Map()).set(index, eq.map((w) => w.name)));
    this.edit(c.call, (rw) => {
      const range = (n: ts.Node) => [n.getStart(rw.sf), n.end] as const;
      const used = c.call.getText(rw.sf);
      const q = ["q", "row", "idx"].find((x) => !new RegExp(`(^|[^\\w$])${x}($|[^\\w$])`).test(used)) ?? "q_";
      const parts: Parts = [`${this.compat(rw, c.op === "findOne" ? "authRow" : "authPage")}(`, range(c.ctx), `.db.query("auth:${model}").withIndex("${index}", (${q}) => ${q}`];
      for (const w of eq) parts.push(`.eq("${w.name}", `, range(w.value), ")");
      parts.push(")");
      for (const w of rest) parts.push(`.filter((${q}) => ${q}.eq(${q}.field("${w.name}"), `, range(w.value), "))");
      if (page) parts.push(".paginate(", range(page), "))");
      else parts.push(".first())");
      rw.e.rearrange(c.call.getStart(rw.sf), c.call.end, parts);
      rw.count(`adapter.${c.op} → ctx.db.query("auth:<model>")`);
    });
    const declared = automatic ? "" : `. It needs the index \`${index}\`, declared in ember/auth.config.ts (\`ember.replicate.${model}.indexes\`): it is there from the start in a new environment, but in a shard that already had rows the read throws \`IndexNotReady\` while the index is being built`;
    const role = where.some((w) => w.name === "role") ? ". As in Convex, `role` equals the whole text: a member with several roles has them comma-separated (`admin,owner`) and does not match one of them" : "";
    const shard = model === "user" ? "an organization the user is in" : "that organization";
    this.find(c.call, "review", "auth-read", `\`${this.label(c)}\` became a read of the shard's copy (\`auth:${model}\`, index \`${index}\`): it answers in the shard of ${shard} and finds nothing in any other, \`global:main\` included. The copy follows Better Auth's write by moments, leaves out secret and empty fields (\`null\` in Convex reads as \`undefined\`)${c.op === "findMany" ? ", and lists rows in the order they reached the shard" : ""}; \`_id\` is still the Better Auth id${c.op === "findOne" ? this.several(model, where) : ""}${declared}${role}`);
    return undefined;
  }
  /** `n` has an `await` that stays: its function did not become synchronous. */
  private awaits(n: ts.Node): boolean {
    let found = false;
    const visit = (x: ts.Node): void => {
      if (ts.isAwaitExpression(x)) found = true;
      if (!found && !isFnNode(x)) ts.forEachChild(x, visit);
    };
    visit(n);
    if (!found) return false;
    let fn: ts.Node | undefined = n;
    while (fn && !isFnNode(fn)) fn = fn.parent;
    return !fn || !this.a.sync.has(fn);
  }
  /** What a `findOne` that several rows may match says about which one it answers. */
  private several(model: string, where: readonly Clause[]): string {
    const names = new Set(where.map((w) => w.name));
    return names.has("id") || UNIQUE[model]?.every((f) => names.has(f)) ? "" : ". When several rows match, the one it answers may be another than Convex's";
  }

  /** A read in an action → `ctx.authAdmin`; the reason when it cannot be shown to be the same. */
  private actionRead(c: AdapterCall, args: ts.ObjectLiteralExpression, model: string): string | undefined {
    if (!Object.hasOwn(AUTH_READ_MODELS, model)) return `\`ctx.authAdmin\` has no model \`${model}\``;
    for (const k of ["select", "sortBy", "offset", "join"]) if (propOf(args, k)) return `its \`${k}\` is left to you (\`ctx.authAdmin\` has options for it, with a form of their own)`;
    const where = this.clauses(args);
    if (typeof where === "string") return where;
    if (where.some((x) => !x.eq || skipOuter(x.value).kind === ts.SyntaxKind.NullKeyword)) return "its `where` has more than equalities, which the component's own adapter and Ember's SQL one may answer differently";
    if (!where.length && c.op === "findOne") return "it has no `where`";
    let items: ts.Expression | undefined;
    if (c.op === "findMany") {
      if (!DATED.has(model)) return `\`${model}\` has no order to page by`;
      const page = propOf(args, "paginationOpts");
      const o = page && skipOuter(page);
      const cursor = o && ts.isObjectLiteralExpression(o) ? propOf(o, "cursor") : undefined;
      items = o && ts.isObjectLiteralExpression(o) && o.properties.length === 2 ? propOf(o, "numItems") : undefined;
      if (!cursor || skipOuter(cursor).kind !== ts.SyntaxKind.NullKeyword || !items) return "it pages with a cursor, and `ctx.authAdmin` pages with `offset` and `sortBy`";
    }
    const w = propOf(args, "where");
    this.edit(c.call, (rw) => {
      const range = (n: ts.Node) => [n.getStart(rw.sf), n.end] as const;
      for (const x of where) if (x.field.text === "_id") rw.e.replace(x.field.getStart(rw.sf), x.field.end, '"id"');
      const parts: Parts = [`${this.compat(rw, c.op === "findOne" ? "authFindOne" : "authFindPage")}(`, range(c.ctx), `, "${model}", `, w ? range(w) : "[]"];
      if (items) parts.push(", ", range(items));
      rw.e.rearrange(c.call.getStart(rw.sf), c.call.end, [...parts, ")"]);
      rw.count(`adapter.${c.op} in an action → ctx.authAdmin`);
    });
    this.find(c.call, "review", "auth-read", `\`${this.label(c)}\` became \`ctx.authAdmin.${model}.${c.op}\`: it reads with the authority of the shard the action runs in (\`global:main\` reads any row; an organization's shard its own organization's, and refuses the rest with an error), and never answers a secret field${c.op === "findOne" ? this.several(model, where) : ""}`);
    return undefined;
  }

  // ------------------------------------------------------------------------------- imports of what is gone

  /** What the output has no module for: the npm package, a local component's own code, Convex's auth.config.ts. */
  private goneModule(from: string, spec: string): "package" | "auth-config" | LocalComponent | undefined {
    if (BETTER_AUTH_PKG.test(spec)) return this.active ? "package" : undefined;
    if (/(^|\/)auth\.config(\.(js|ts))?$/.test(spec)) return this.config ? "auth-config" : undefined;
    const file = spec.startsWith(".") ? resolveModule(this.all, from, spec) : undefined;
    const comp = file && !this.app.has(file) ? this.components.find((c) => file.startsWith(`${c.dir}/`)) : undefined;
    const generated = !file && spec.startsWith(".") ? this.components.find((c) => posix.normalize(posix.join(posix.dirname(from), spec)).startsWith(`${c.dir}/_generated/`)) : undefined;
    if (generated) return generated;
    if (!comp) return undefined;
    if (!plainModule(this.all, file!, this.read, false)) return comp;
    this.carry(file!);
    return undefined;
  }
  /** Keeps a plain module of a component's folder, with what it imports. */
  private carry(file: string): void {
    if (this.carried.has(file) || !this.components.some((c) => file.startsWith(`${c.dir}/`))) return;
    this.carried.add(file);
    for (const m of ts.preProcessFile(this.read(file)).importedFiles) {
      const to = m.fileName.startsWith(".") ? resolveModule(this.all, file, m.fileName) : undefined;
      if (to) this.carry(to);
    }
  }
  kept(file: string): boolean {
    return this.app.has(file) || this.carried.has(file);
  }
  /** References to the component this class converts or reports: the adapter's functions, `createClient`'s argument. */
  handled(n: ts.Node): boolean {
    return (ts.isPropertyAccessExpression(n) && this.adapterRef(n) !== undefined) || this.clients.some((c) => c.call.arguments[0] === n);
  }
  /** Any import or re-export of a component that goes: an app without Better Auth uses this for its local components. */
  get importsGone(): boolean {
    return this.active || this.components.length > 0;
  }

  /**
   * An import the output cannot have: undefined when it stays; else the declarations that stand for the names still
   * used (none when only converted code used them), each reported.
   */
  importGone(rw: FileRewriter, d: ts.ImportDeclaration): string[] | undefined {
    const spec = (d.moduleSpecifier as ts.StringLiteral).text;
    const gone = this.goneModule(rw.rel, spec);
    if (!gone) return undefined;
    const c = d.importClause;
    const names: Array<{ id: ts.Identifier; type: boolean }> = [];
    if (c?.name) names.push({ id: c.name, type: c.isTypeOnly });
    if (c?.namedBindings) {
      if (ts.isNamespaceImport(c.namedBindings)) names.push({ id: c.namedBindings.name, type: c.isTypeOnly });
      else for (const s of c.namedBindings.elements) names.push({ id: s.name, type: c.isTypeOnly || s.isTypeOnly });
    }
    const used = names.filter(({ id }) => {
      const s = this.a.symbolOf(id);
      return !!s && rw.refsOutside(s);
    });
    rw.count("imports of Convex components removed");
    if (!used.length) return [];
    const type = (n: { id: ts.Identifier; type: boolean }) => this.onlyType(n.id);
    this.find(d, "manual", gone === "package" || gone === "auth-config" || gone === this.local ? "auth-import" : "component-import", `${used.map((n) => `\`${n.id.text}\``).join(", ")} (${spec}): ${this.importTarget(gone, used.map((n) => n.id.text))}. ${used.some((n) => !type(n)) ? "Until then the name stands for a value that throws when used (notConverted.ts)" : "Until then the type is `unknown`"}`);
    return used.map((n) => (type(n) ? `type ${n.id.text} = unknown;` : `const ${n.id.text} = ${this.stub(rw, n.id.text)};`));
  }
  private importTarget(gone: "package" | "auth-config" | LocalComponent, names: readonly string[]): string {
    if (gone === "auth-config") return "Convex's auth providers have no counterpart: ember/auth.config.ts is Better Auth's own configuration, and Ember verifies its tokens itself";
    if (gone === "package") {
      if (names.some((n) => /^require\w*Ctx$|^is\w*Ctx$/.test(n))) return "the ctx helpers of the component told a mutation from an action at run time; Ember's types do: take the `QueryCtx`, `MutationCtx` or `ActionCtx` the function needs (_generated/server)";
      return "Ember runs Better Auth itself, without the Convex component: configure it in ember/auth.config.ts, read its rows with `ctx.db.query(\"auth:<model>\")` or `ctx.authAdmin`, and write them with `ctx.authCommands`";
    }
    if (gone === this.local) return `the folder ${gone.dir}/ (Better Auth's local component) is not in the output. Its tables are Ember's: \`AuthDoc<"user">\` of authCompat.ts for a row's type, \`ctx.db.query("auth:<model>")\` or \`ctx.authAdmin\` for its rows. Move a constant or a type of the app's own out of the folder`;
    return `the local component \`${gone.name}\` (${gone.dir}/) is not converted: move what the app needs into the app, or port it as an Ember component`;
  }
  /** Every use of an imported name is as a type (`typeof x` needs a value). */
  private onlyType(id: ts.Identifier): boolean {
    const s = this.a.symbolOf(id);
    const inType = (n: ts.Node): boolean => {
      for (let p = n.parent; p && !ts.isStatement(p); p = p.parent) {
        if (ts.isTypeQueryNode(p)) return false;
        if (ts.isTypeNode(p) && !ts.isExpressionWithTypeArguments(p)) return true;
      }
      for (let p = n.parent; p; p = p.parent) if (ts.isTypeAliasDeclaration(p) || ts.isInterfaceDeclaration(p)) return true;
      return false;
    };
    let value = false;
    const visit = (n: ts.Node): void => {
      if (value || ts.isImportDeclaration(n)) return;
      if (ts.isIdentifier(n) && n.text === id.text && !inType(n) && (this.a.symbolOf(n) === s || ts.isShorthandPropertyAssignment(n.parent))) value = true;
      ts.forEachChild(n, visit);
    };
    visit(id.getSourceFile());
    return !value;
  }

  /** `Doc<"member">` and `Id<"member">` of the local component's data model. */
  private planComponentType(n: ts.TypeReferenceNode): void {
    const name = ts.isIdentifier(n.typeName) ? n.typeName : undefined;
    const arg = n.typeArguments?.[0];
    if (!name || !arg) return;
    const imp = this.a.importOf(name);
    if (!imp || !this.local || (imp.name !== "Doc" && imp.name !== "Id")) return;
    const sf = n.getSourceFile();
    if (this.goneModule(this.a.rel(sf.fileName), imp.module) !== this.local) return;
    this.edit(n, (rw) => {
      if (imp.name === "Id") rw.e.replace(n.getStart(sf), n.end, "string");
      else rw.e.replace(name.getStart(sf), name.end, this.compat(rw, "AuthDoc", true));
      rw.count(`${imp.name} of Better Auth's component → ${imp.name === "Id" ? "string" : "AuthDoc"}`);
    });
  }

  /** `export { x } from "./betterAuth/auth"` and `import("./betterAuth/auth")`, whose module goes. */
  private planReexport(n: ts.ExportDeclaration): void {
    const spec = n.moduleSpecifier && ts.isStringLiteral(n.moduleSpecifier) ? n.moduleSpecifier.text : undefined;
    const gone = spec && this.goneModule(this.a.rel(n.getSourceFile().fileName), spec);
    if (!gone) return;
    const names = n.exportClause && ts.isNamedExports(n.exportClause) ? n.exportClause.elements.map((s) => ({ name: s.name.text, type: n.isTypeOnly || s.isTypeOnly })) : [];
    this.find(n, "manual", gone === "package" || gone === "auth-config" || gone === this.local ? "auth-import" : "component-import", `\`${norm(n, 60)}\`: ${this.importTarget(gone, names.map((x) => x.name))}`);
    this.edit(n, (rw) => {
      if (!names.length) rw.deleteLine(n);
      else rw.e.replace(n.getStart(rw.sf), n.end, names.map((x) => (x.type ? `export type ${x.name} = unknown;` : `export const ${x.name} = ${this.stub(rw, x.name)};`)).join("\n"));
      rw.count("re-exports of Convex components removed");
    });
  }
  private planDynamicImport(n: ts.CallExpression): void {
    const a = n.arguments[0];
    const gone = a && ts.isStringLiteralLike(a) ? this.goneModule(this.a.rel(n.getSourceFile().fileName), a.text) : undefined;
    if (!gone) return;
    this.find(n, "manual", "auth-import", `\`${norm(n)}\`: ${this.importTarget(gone, [])}`);
    this.edit(n, (rw) => rw.e.replace(n.getStart(rw.sf), n.end, `Promise.resolve(${this.stub(rw, (a as ts.StringLiteralLike).text)})`));
  }
}
