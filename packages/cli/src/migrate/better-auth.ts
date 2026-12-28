// `ember migrate convex` and an app's Better Auth (#238 item 1, docs/migrate-from-convex.md "Better Auth"): what used
// `@convex-dev/better-auth`, the packaged component or a "local install" (its own component folder), becomes Ember's.
//
// - The options (`createAuthOptions(ctx)`) become `ember/auth.config.ts` (auth-config.ts), with the organization tables
//   copied into the organization shards and the indexes the converted reads need. Whatever the app adds to them on the
//   way to `betterAuth()` and the codemod cannot carry over makes that file throw as it loads (`close`).
// - `authComponent.getAuthUser(ctx)`, `safeGetAuthUser` and `getAnyUserById` keep their names, over `ctx.auth.user()`
//   (or the token's claims in an app without organizations): functions of the generated `authCompat.ts`
//   (auth-compat.ts), synchronous in queries and mutations, so what awaited them can be synchronous too.
// - `ctx.runQuery(components.betterAuth.adapter.findOne | findMany, ...)` becomes `authCopyFindOne`/`authCopyFindPage`, a
//   read of the copied table, when its `where` is a literal list of equalities that names one organization's rows (it
//   throws in any shard that cannot answer); in an action, `ctx.authAdmin`. Everything else stays as it is and is
//   reported with the call that replaces it.
// - Its writes become `ctx.authCommands` in a mutation and `ctx.authAdmin` in an action, through helpers that throw where
//   Convex's component did or where Better Auth would refuse the write after the mutation committed (auth-fields.ts, component-version.ts).
// - `createClient`, `createAuth`, `registerRoutes`, `clientApi` and `triggersApi` go. A use of them with no target
//   keeps the name, bound to `notConverted("...")`: the module still loads, the use throws, and the report has it.
//   Where a function only tests, compares or passes such a name, `throwNotConverted("...")` takes its place.
//
// The component and its client are followed through constants, destructuring and exports; `planComponent` and
// `planClient` go over every reference, so one that nothing converted is a manual item.
//
// The rules of the analysis hold: nothing that does I/O becomes synchronous, and a rewritten read never sees a row
// Convex's call did not.

import { posix } from "node:path";
import { authCommandRoute, placedBy, type AuthAdminReadModelName, type AuthCommandModelName, type AuthCommandOp, type AuthCommandWhere } from "@freecorps/ember-server";
import ts from "typescript";
import { isFnNode, isTypeOnly, keyOf, norm, skipOuter, type Analysis, type AuthHooks, type FnNode, type Klass, type Severity, paramsOf } from "./analyze.ts";
import type { CompatPart } from "./auth-compat.ts";
import { AuthConfigWriter, BETTER_AUTH_PKG, HARMLESS, nameOf, OTHER_ORIGIN, OWNED, plainModule, resolveModule, returned, type AuthConfigResult } from "./auth-config.ts";
import { OptionsPath, quiet, type Problem } from "./auth-path.ts";
import { authFields, declaredFields, TENANT_MODELS, type AuthFields } from "./auth-fields.ts";
import { PROVIDER_TOKEN_TARGET, VERIFICATION_TARGET, type AuthComponent, type LocalComponent } from "./components.ts";
import { onlyReturns, type AuthRoutes } from "./routes.ts";
import type { FileRewriter } from "./rewrite.ts";

/** What follows for who reads what such a trigger writes. */
const READ_THERE =
  "What the trigger writes with `ctx.db` is in that shard too. A converted function reads `global:main` unless it has a `shard`, so it does not see those rows, which looks as if the trigger never ran: give the functions that read them `shard: { org: fromAuth(\"org\") }`";
/** The Better Auth models whose rows Ember copies into the organization shards (`REPLICATED_MODELS` of ember-auth, without the one an app asks for: `subscription`). */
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
 * copy answers exactly what Convex's table did (`authCopy` of auth-compat.ts checks that it is the one it runs in).
 * Without one the call reads rows of every organization, which no shard holds; nor can a shard tell whether a `slug` or
 * an `email` it does not have is another organization's.
 */
const PLACED: Readonly<Record<string, readonly string[]>> = {
  organization: ["id"],
  member: ["id", "organizationId"],
  invitation: ["id", "organizationId"],
  team: ["id", "organizationId"],
  teamMember: ["id", "teamId"],
  user: ["id"],
};
/** Models `ctx.authAdmin` pages by `createdAt`. */
const DATED = new Set(["user", "session", "organization", "member", "invitation", "team"]);
/** The fields that name one row: `findOne` over them has one answer, whatever order the rows are in. */
const UNIQUE: Readonly<Record<string, readonly string[]>> = {
  organization: ["slug"],
  member: ["organizationId", "userId"],
  teamMember: ["teamId", "userId"],
  user: ["email"],
};
/** The models `ctx.authAdmin` reads (the type holds the list complete). */
const AUTH_READ_MODELS: Record<AuthCommandModelName | AuthAdminReadModelName, true> = {
  user: true, session: true, organization: true, member: true, invitation: true, team: true, teamMember: true, organizationRole: true, subscription: true,
  account: true, verification: true, twoFactor: true, jwks: true, passkey: true, apikey: true, walletAddress: true, ssoProvider: true, deviceCode: true,
  oauthClient: true, oauthAccessToken: true, oauthRefreshToken: true, oauthConsent: true,
};
/** The fields Ember keeps in the Auth Durable Object (`HIDDEN_FIELDS` of ember-auth's hidden.ts; a test holds them equal). */
export const SECRET: Readonly<Record<string, readonly string[]>> = {
  account: ["password", "accessToken", "refreshToken", "idToken"],
  verification: ["value", "identifier"],
  twoFactor: ["secret", "backupCodes"],
  jwks: ["privateKey"],
  apikey: ["key"],
  passkey: ["publicKey"],
  session: ["token"],
  ssoProvider: ["oidcConfig", "samlConfig"],
  oauthClient: ["clientSecret"],
  oauthAccessToken: ["token"],
  oauthRefreshToken: ["token", "rotationReplayResponse"],
  deviceCode: ["deviceCode", "userCode"],
};
/** The models Auth commands write (docs/design/auth-commands.md §7.3): the others carry credentials. */
const AUTH_WRITE_MODELS: Record<AuthCommandModelName, true> = { user: true, session: true, organization: true, member: true, invitation: true, team: true, teamMember: true, organizationRole: true, subscription: true };
/** The adapter's writes, by the operation of `ctx.authCommands` and `ctx.authAdmin` that replaces each. */
const WRITES: Readonly<Record<string, AuthCommandOp>> = { create: "create", updateOne: "update", deleteOne: "delete", deleteMany: "deleteMany" };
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
/** Something given to Better Auth beside the options in ember/auth.config.ts. */
interface Gap {
  node: ts.Node;
  what: string;
  /** Left out without closing the app (`HARMLESS`). */
  harmless?: true;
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

const HOOKS = "The `databaseHooks` of ember/auth.config.ts run on it, and the triggers of its model once you wire them, where Convex's component ran neither";
/** The models whose rows other rows belong to (`onDelete: cascade` in Better Auth's tables): Convex's component left those. */
const CASCADES: Readonly<Record<string, string>> = { user: "sessions, accounts, memberships and invitations", organization: "members, invitations, teams and roles", team: "members" };
const ALL_ROWS = "It deletes every row that matches, as Convex's page did: it had room for 100 or more, and a user has one row there. None is a success";
/** The fields an update may take access away with. (So does a delete, but of a subscription.) */
const ACCESS = ["role", "permission", "status", "banned", "banExpires", "expiresAt"];
const takesAccess = (model: string, op: AuthCommandOp, fields: ReadonlySet<string>): boolean => (op === "update" ? ACCESS.some((f) => fields.has(f)) : op !== "create" && model !== "subscription");
/** A page of `deleteMany` with room for every row of one user in one organization or team (one, or a few after a race). */
const WHOLE_PAGE = 100;
/** Array methods and Promise combinators that call what they are given and hide none of its errors. */
const PASSES_ERRORS = /^(map|forEach|flatMap|filter|reduce|reduceRight|find|findIndex|findLast|findLastIndex|sort|some|every|all|race|then|finally)$/;
const propOf = (o: ts.ObjectLiteralExpression, name: string): ts.Expression | undefined => {
  for (const p of o.properties) {
    if (ts.isPropertyAssignment(p) && nameOf(p) === name) return p.initializer;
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
  /** Each `betterAuth(...)` call. */
  private readonly created: ts.CallExpression[] = [];
  /** Functions that make an instance to use it themselves (`await auth.handler(request)`), by that use. */
  private readonly runners = new Map<FnNode, ts.Node>();
  /** What the app adds to the options on the way to `betterAuth()`. */
  private readonly gaps: Gap[] = [];
  /** Constants that hold the component or a part of it (`const ba = components.betterAuth`), and the client's aliases. */
  private readonly aliases = new Set<ts.VariableDeclaration>();
  private readonly usedAliases = new Set<ts.Node>();
  /** Whether `updateOne` on a missing row threw in the component's version (component-version.ts). */
  updateThrew = true;
  /** What the generated `authCommands` checks: the fields of each model a command writes that Better Auth has here. */
  writable(): Map<string, AuthFields> {
    return new Map(Object.keys(AUTH_WRITE_MODELS).flatMap((m) => ((fields) => (fields ? [[m, fields] as const] : []))(this.fieldsIn(m))));
  }
  /** The handlers of the component's `triggers`. */
  private readonly triggers = new Set<ts.Node>();
  readonly triggerCalls = new Map<FnNode, ts.CallExpression>();
  /** Component calls that were converted: other code is written in their place. */
  readonly converted = new Set<ts.Node>();
  /** References to the component this class reports or removes itself (components.ts skips them). */
  private readonly followed = new Set<ts.Node>();
  /** Declarations the output does not have. */
  private readonly removed = new Set<ts.Node>();
  /** Declarations bound to `notConverted(name)` in the output. */
  private readonly stubbed = new Map<ts.Node, string>();
  /** Imported names with a use replaced by `throwNotConverted`. */
  private readonly thrown = new Set<ts.Symbol>();
  /** Option objects after the first one with `database: authComponent.adapter(ctx)`. */
  private readonly otherOptions: ts.ObjectLiteralExpression[] = [];
  private options: { node: ts.ObjectLiteralExpression; fn: FnNode | undefined } | undefined;
  /** What else may change the options, a plugin or the instance (auth-path.ts). */
  readonly path: OptionsPath;
  private readonly edits = new Map<ts.SourceFile, Array<(rw: FileRewriter) => void>>();
  private readonly lastEdits = new Map<ts.SourceFile, Array<(rw: FileRewriter) => void>>();
  private readonly sources: ts.SourceFile[];
  private readonly components: readonly LocalComponent[];
  private readonly linked: ReadonlySet<string>;
  private readonly all: ReadonlySet<string>;
  /** The files being converted (relative). */
  private readonly app: ReadonlySet<string>;
  private readonly read: (f: string) => string;

  constructor(a: Analysis, all: readonly string[], components: readonly LocalComponent[], packaged: readonly string[], read: (f: string) => string, linked: ReadonlySet<string> = new Set()) {
    this.a = a;
    this.all = new Set(all);
    this.components = components;
    this.linked = linked;
    this.read = read;
    this.sources = a.program.getSourceFiles().filter((sf) => a.files.has(sf.fileName));
    // (A plain module outside the folder is the app's too: it may change what it exports.)
    const every = a.program.getSourceFiles().filter((sf) => !sf.isDeclarationFile && !/\/(node_modules|_generated)\//.test(sf.fileName));
    this.path = new OptionsPath(a, {
      refs: (d, name) => this.refs(d, name, every),
      sources: () => every,
      inOptions: (n) => this.inOptions(n),
      clientMethod: (call) => this.clientMethod(call),
      builds: (fn) => this.own.has(fn),
      imported: (n) => !!this.options && n.getSourceFile() !== this.options.node.getSourceFile(),
    });
    this.app = new Set(this.sources.map((sf) => a.rel(sf.fileName)));
    for (const n of packaged) this.names.add(n);
    this.local = components.find((c) => isBetterAuth(c, read));
    // (A name that cannot be read has its own finding; `createClient(components.x)` may still say it.)
    if (this.local && !this.local.unreadName) this.names.add(this.local.name);
    for (const sf of this.sources) if (sf.text.includes("better-auth")) this.detect(sf);
  }

  /** Better Auth's options object, when it was found. */
  get optionsNode(): ts.ObjectLiteralExpression | undefined {
    return this.options?.node;
  }
  /** The app uses the component. */
  get active(): boolean {
    return this.clients.length > 0 || this.names.size > 0;
  }
  /** `auth:*` tables exist in the output: the generated config copies the organization tables. */
  get copies(): boolean {
    return this.organizations;
  }
  private organizations = false;
  /** Whether some file of the app imports the `organization()` plugin. */
  private usesOrganizations(): boolean {
    return [...this.all].some((f) => /\.(ts|js)$/.test(f) && /import\s*\{[^}]*\borganization\b[^}]*\}\s*from\s*["']better-auth\/plugins/.test(this.read(f)));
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
          const c = n.arguments[0] && this.componentPath(n.arguments[0]);
          if (c?.[0]) this.names.add(c[0]);
        }
        if (imp?.name === "betterAuth" && /^better-auth(\/|$)/.test(imp.module)) {
          const fn = this.topFunction(n);
          if (fn) this.own.add(fn);
          this.created.push(n);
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
        if (ts.isPropertyAssignment(n) && nameOf(n) === "database" && this.clientMethod(skipOuter(n.initializer)) === "adapter") {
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
  /** The client an expression names, through constants and `ns.authComponent`. */
  private clientOf(e: ts.Expression, depth = 0): AuthClient | undefined {
    const o = skipOuter(e);
    const x = ts.isPropertyAccessExpression(o) && ts.isIdentifier(o.expression) && this.isNamespace(o.expression) ? o.name : o;
    if (!ts.isIdentifier(x) || !this.clients.length) return undefined;
    const d = this.a.declOf(x);
    const own = this.clients.find((c) => c.decl === d);
    if (own || depth > 8) return own;
    const init = this.a.constInit(x);
    return init && this.clientOf(init, depth + 1);
  }
  private isNamespace(id: ts.Identifier): boolean {
    const d = this.a.symbolOf(id)?.declarations?.[0];
    return !!d && ts.isNamespaceImport(d);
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
    if (this.options) {
      for (const call of this.created) {
        const arg = call.arguments[0];
        this.findRunner(call);
        if (arg && !this.isOptions(arg)) this.gap({ node: arg, what: `what \`${quiet(call)}\` is given` });
        const other = this.path.instance(call);
        if (other) this.gap({ node: other, what: `\`${quiet(other)}\`, which has the instance \`betterAuth(…)\` made, or what makes it, and may change what it does` });
      }
      for (const d of this.holders) this.touched(this.path.holds(d, (n) => this.taken.has(n)));
      for (const fn of this.makers) {
        const d = ts.isFunctionDeclaration(fn) ? fn : this.up(fn);
        const name = (d as ts.NamedDeclaration).name;
        const other = name && ts.isIdentifier(name) ? this.path.factory(d as ts.Declaration, name.text, (call) => (this.taken.has(call) ? undefined : call)) : undefined;
        if (other) this.touched({ node: other, kind: "touch" });
      }
      for (const fn of this.path.wrappers) this.own.add(fn);
      if (!this.created.length) this.gaps.push({ node: this.options.node, what: "what is done with these options: no `betterAuth(…)` call that takes them was found, so they may be changed before Better Auth gets them" });
    }
    this.findAliases();
    for (const c of this.clients) {
      const triggers = c.options && propOf(c.options, "triggers");
      const t = triggers && skipOuter(triggers);
      if (!t || !ts.isObjectLiteralExpression(t)) continue;
      for (const m of t.properties) {
        const h = ts.isPropertyAssignment(m) ? skipOuter(m.initializer) : undefined;
        if (!h || !ts.isObjectLiteralExpression(h)) continue;
        for (const p of h.properties) {
          const fn = ts.isMethodDeclaration(p) ? p : ts.isPropertyAssignment(p) ? this.a.writtenFn(p.initializer) : undefined;
          if (!fn) continue;
          this.triggers.add(fn);
          this.triggerCalls.set(fn, c.call);
          this.a.add(fn, "mutation", "trigger", `Better Auth trigger ${m.name!.getText()}.${p.name!.getText()}`);
          const ctx = paramsOf(fn)[0];
          if (ctx) this.a.bind(ctx.name, ["ctx"]);
        }
      }
    }
  }
  /** Whether `n` is in one of the options objects, but in what Ember sets itself or a plugin that is left out. */
  private inOptions(n: ts.Node): boolean {
    for (let x: ts.Node = n; x.parent; x = x.parent) {
      const imp = ts.isCallExpression(x) ? this.a.importOf(x.expression) : undefined;
      if (imp && (BETTER_AUTH_PKG.test(imp.module) || imp.name === "jwt")) return false;
      if (![this.options?.node, ...this.otherOptions].includes(x.parent as ts.ObjectLiteralExpression)) continue;
      const name = ts.isObjectLiteralElementLike(x) ? nameOf(x) : undefined;
      return name === undefined || !Object.hasOwn(OWNED, name);
    }
    return false;
  }
  private gap(g: Gap): void {
    if (!this.gaps.some((x) => x.node === g.node)) this.gaps.push(g);
  }
  /**
   * Whether the function around a `betterAuth(...)` call only uses the instance, by calls on it: its options come from
   * somewhere else, and its other statements have nothing to do with them. A change it makes to them is a gap.
   */
  private findRunner(call: ts.CallExpression): void {
    const fn = this.topFunction(call);
    if (!fn || [this.options!.node, ...this.otherOptions].some((o) => o.getSourceFile() === fn.getSourceFile() && o.pos >= fn.pos && o.end <= fn.end)) return;
    const used: ts.Node[] = [];
    /** `x.api.getSession(…)`, `x.handler(…)`: the callee; undefined when the instance goes anywhere else. */
    const calledOn = (e: ts.Node): ts.Node | undefined => {
      let n = e;
      while (ts.isParenthesizedExpression(n.parent) || ts.isNonNullExpression(n.parent) || ts.isAsExpression(n.parent)) n = n.parent;
      const from = n;
      while (ts.isPropertyAccessExpression(n.parent) && n.parent.expression === n) n = n.parent;
      return n !== from && ts.isCallExpression(n.parent) && n.parent.expression === n ? n : undefined;
    };
    const holder = this.up(call);
    const held = ts.isVariableDeclaration(holder) && ts.isIdentifier(holder.name) && this.a.constInit(holder.name) ? holder : undefined;
    for (const x of held ? this.refs(held, (held.name as ts.Identifier).text) : [call]) {
      const use = calledOn(x);
      if (!use) return;
      used.push(use);
    }
    if (!used.length) return;
    this.own.delete(fn);
    if (!this.runners.has(fn)) this.runners.set(fn, used.find((n) => ts.isPropertyAccessExpression(n) && n.name.text === "handler") ?? used[0]!);
  }
  /** Constants that hold the options, functions that return them, and each use of one that is on the way to `betterAuth(...)`. */
  private readonly holders = new Set<ts.VariableDeclaration>();
  private readonly makers = new Set<FnNode>();
  private readonly taken = new Set<ts.Node>();
  private touched(p: Problem | undefined): void {
    if (p) this.gap({ node: p.node, what: `\`${quiet(p.node)}\`, which ${p.kind === "change" ? "changes" : "may change"} the options before Better Auth gets them` });
  }
  /**
   * Whether `e` is the options ember/auth.config.ts has: the object itself, through constants and the functions that
   * return it, or a literal that spreads it, whose other properties are gaps. Anything else may change them.
   */
  private isOptions(e: ts.Expression, depth = 0): boolean {
    const x = skipOuter(e);
    if (x === this.options!.node || (ts.isObjectLiteralExpression(x) && this.otherOptions.includes(x))) return true;
    if (depth > 8) return false;
    if (ts.isIdentifier(x)) {
      const init = this.a.constInit(x);
      if (!init || !this.isOptions(init, depth + 1)) return false;
      this.holders.add(this.a.declOf(x) as ts.VariableDeclaration);
      this.taken.add(x);
      return true;
    }
    if (ts.isCallExpression(x)) {
      const fn = this.a.writtenFn(x.expression);
      const results = fn && returned(fn);
      if (!fn || !results?.length || !results.every((r) => this.isOptions(r, depth + 1))) return false;
      this.own.add(fn);
      this.makers.add(fn);
      this.taken.add(x);
      return true;
    }
    if (!ts.isObjectLiteralExpression(x)) return false;
    const base = x.properties.filter((p) => ts.isSpreadAssignment(p) && this.isOptions(p.expression, depth + 1));
    if (base.length !== 1) return false;
    for (const p of x.properties) {
      const name = nameOf(p);
      if (p === base[0] || this.gaps.some((g) => g.node === p)) continue;
      this.gaps.push({ node: p, what: `\`${name ?? quiet(p, 40)}\`, given beside the other options in \`${quiet(x)}\``, ...(name !== undefined && HARMLESS.has(name) && ts.isPropertyAssignment(p) && this.path.pure(p.initializer) ? { harmless: true as const } : {}) });
    }
    return true;
  }
  /** Whether `e` is what `betterAuth(...)` returned. */
  private isInstance(e: ts.Expression, depth = 0): boolean {
    const x = skipOuter(e);
    if (depth > 8) return false;
    if (ts.isIdentifier(x)) {
      const init = this.a.constInit(x);
      return !!init && this.isInstance(init, depth + 1);
    }
    if (!ts.isCallExpression(x)) return false;
    if (this.created.includes(x)) return true;
    const fn = this.a.writtenFn(x.expression);
    const results = fn && this.own.has(fn) ? returned(fn) : [];
    return results.length > 0 && results.every((r) => this.isInstance(r, depth + 1));
  }
  /** The statements of a function that makes the options which have nothing in ember/auth.config.ts: one thing to port. */
  private lostStatements(fn: FnNode): Gap[] {
    if (!fn.body) return [];
    const acts = fn.parameters.filter((p) => p.initializer && !this.path.pure(p.initializer));
    const checks = acts.map((p) => ({ node: p, what: `\`${quiet(p)}\`, which runs before Better Auth gets its options` }));
    if (!ts.isBlock(fn.body)) return checks;
    const lost: ts.Statement[] = [];
    for (const st of fn.body.statements) {
      if (ts.isFunctionDeclaration(st) || ts.isInterfaceDeclaration(st) || ts.isTypeAliasDeclaration(st) || this.config!.carried(st)) continue;
      if (ts.isReturnStatement(st) && (!st.expression || this.isOptions(st.expression) || this.isInstance(st.expression))) continue;
      if (ts.isExpressionStatement(st) && ts.isCallExpression(st.expression) && /^console\./.test(st.expression.expression.getText()) && this.path.pure(st.expression)) continue;
      // (Said already, and the file is closed for it: a gap that adds no `todo()` hides nothing.)
      if (this.gaps.some((g) => !g.harmless && g.node.getSourceFile() === st.getSourceFile() && g.node.pos >= st.pos && g.node.end <= st.end)) continue;
      if (ts.isVariableStatement(st) && st.declarationList.declarations.every((d) => this.spent(d))) continue;
      lost.push(st);
    }
    if (lost.length < 2) return [...checks, ...lost.map((st) => ({ node: st, what: `\`${quiet(st)}\`, which runs before Better Auth gets its options` }))];
    const name = this.nameOfFn(fn);
    return [...checks, { node: lost[0]!, what: `${lost.length} statements${name ? ` of \`${name}\`` : ""} that run before Better Auth gets its options (${lost.map((st) => `line ${this.a.line(st)}: \`${quiet(st)}\``).join("; ")})` }];
  }
  /** A local of the options' functions with nothing left to carry: the options, or used only by what was replaced. */
  private spent(d: ts.VariableDeclaration): boolean {
    if (!d.initializer) return false;
    if (ts.isIdentifier(d.name) && (this.isOptions(d.initializer) || this.isInstance(d.initializer))) return true;
    const names = ts.isIdentifier(d.name) ? [d.name] : d.name.elements.flatMap((x) => (ts.isBindingElement(x) && ts.isIdentifier(x.name) ? [x.name] : []));
    const uses = names.flatMap((n) => this.refs(n.parent as ts.VariableDeclaration, n.text));
    const inGap = (u: ts.Node, closes = false) => this.gaps.some((g) => !(closes && g.harmless) && g.node.getSourceFile() === u.getSourceFile() && u.pos >= g.node.pos && u.end <= g.node.end);
    if (!uses.every((u) => this.config!.replaced(u) || inGap(u))) return false;
    // What it does besides giving the value is lost with it, unless something that closes the file has its place.
    return this.path.pure(d.initializer) || uses.some((u) => inGap(u, true) || this.config!.closes(u));
  }

  // ---------------------------------------------------------------------------------- the component's path

  /**
   * What `e` is of `components` (`["betterAuth", "adapter", "findOne"]`; `[]`: the object itself), through constants
   * and destructuring; undefined when it is not known to be a part of it.
   */
  private componentPath(e: ts.Expression): string[] | undefined {
    return this.pathFrom(/^components$/, e);
  }
  /** The same for a function of the app: `internal.users.check` is `["users", "check"]`. */
  private functionPath(e: ts.Expression): string[] | undefined {
    return this.pathFrom(/^(internal|api)$/, e);
  }
  private pathFrom(root: RegExp, e: ts.Expression, depth = 0): string[] | undefined {
    const x = skipOuter(e);
    if (depth > 12) return undefined;
    const imp = this.a.importOf(x);
    if (imp && root.test(imp.name) && /(^|\/)_generated\/(api|server)(\.js)?$/.test(imp.module)) return [];
    if (ts.isPropertyAccessExpression(x)) {
      const base = this.pathFrom(root, x.expression, depth + 1);
      return base && [...base, x.name.text];
    }
    if (ts.isElementAccessExpression(x)) {
      const base = ts.isStringLiteralLike(x.argumentExpression) ? this.pathFrom(root, x.expression, depth + 1) : undefined;
      return base && [...base, (x.argumentExpression as ts.StringLiteralLike).text];
    }
    if (!ts.isIdentifier(x) || (imp && !imp.module.startsWith("."))) return undefined;
    const keys: string[] = [];
    let d: ts.Node | undefined = this.a.declOf(x);
    while (d && ts.isBindingElement(d)) {
      const key = keyOf(d.propertyName ?? d.name);
      if (d.dotDotDotToken || d.initializer || !ts.isObjectBindingPattern(d.parent) || key === undefined) return undefined;
      keys.unshift(key);
      d = d.parent.parent;
    }
    if (!d || !ts.isVariableDeclaration(d) || !d.initializer || !this.a.inProject(d) || !ts.isVariableDeclarationList(d.parent) || !(d.parent.flags & ts.NodeFlags.Const)) return undefined;
    const base = this.pathFrom(root, d.initializer, depth + 1);
    return base && [...base, ...keys];
  }
  /** Whether a path is Better Auth's component, or an object that holds it. */
  private reaches(path: readonly string[] | undefined): boolean {
    return !!path && (path.length === 0 || this.names.has(path[0]!));
  }
  private findAliases(): void {
    for (const sf of this.sources) {
      const visit = (n: ts.Node): void => {
        if (ts.isVariableDeclaration(n) && n.initializer) {
          const x = skipOuter(n.initializer);
          if ((ts.isIdentifier(x) || ts.isPropertyAccessExpression(x) || ts.isElementAccessExpression(x)) && this.reaches(this.componentPath(x))) this.aliases.add(n);
        }
        ts.forEachChild(n, visit);
      };
      visit(sf);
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
        const f = this.a.writtenFn(x.expression);
        if ((f && this.own.has(f)) || this.created.includes(x)) return true;
        x = skipOuter(x.expression);
      } else if (ts.isIdentifier(x)) {
        const init = this.a.constInit(x);
        const call = init && skipOuter(init);
        if (!call || !ts.isCallExpression(call)) return false;
        const f = this.a.writtenFn(call.expression);
        return this.created.includes(call) || (!!f && this.own.has(f));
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
  /** For what may be inside something that another edit takes away: runs after all the others. */
  private editLast(n: ts.Node, fn: (rw: FileRewriter) => void): void {
    const sf = n.getSourceFile();
    this.lastEdits.set(sf, [...(this.lastEdits.get(sf) ?? []), fn]);
  }
  /** This file's edits (FileRewriter.run calls it after the synchronous ones). */
  apply(rw: FileRewriter): void {
    for (const fn of [...(this.edits.get(rw.sf) ?? []), ...(this.lastEdits.get(rw.sf) ?? [])]) fn(rw);
  }
  /** Whether this file has edits of Better Auth's. */
  edited(sf: ts.SourceFile): boolean {
    return this.edits.has(sf) || this.lastEdits.has(sf);
  }
  /** Imports a part of authCompat.ts; the local name. */
  private compat(rw: FileRewriter, part: CompatPart, type = false): string {
    this.parts.add(part);
    return rw.importHere(this.compatModule, part, type);
  }
  /** `notConverted("name")` (or, in a function, `throwNotConverted("name")`), imported. */
  private stub(rw: FileRewriter, name: string, how: "notConverted" | "throwNotConverted" = "notConverted"): string {
    this.placeholders = true;
    return `${rw.importHere(this.placeholderModule, how, false)}(${JSON.stringify(name)})`;
  }
  /** Modules of the generated files, relative to the root, without extension. */
  compatModule = "authCompat";
  placeholderModule = "notConverted";

  /** After the analysis: decides every rewrite and reports what has none. */
  plan(): void {
    if (!this.importsGone) return;
    if (this.options) {
      const sf = this.options.node.getSourceFile();
      const config = new AuthConfigWriter(this.a, this.options.fn, sf, this.all, this.read, this.path, this.linked).write(this.options.node);
      this.config = config;
      const guessed = !config.organization && config.unknownPlugins.length > 0;
      this.organizations = config.organization || (guessed && this.usesOrganizations());
      if (guessed) {
        this.find(config.unknownPlugins[0]!, "manual", "auth-config", `\`${quiet(config.unknownPlugins[0]!)}\`: whether \`organization()\` is among these plugins is not known here. ${this.organizations ? "The app imports it, so ember/auth.config.ts copies its tables into the organization shards (`ember.replicate.organization`): remove that if the plugin is not on" : "Nothing in the app imports it, so ember/auth.config.ts copies no tables: with the plugin on, set `ember: { replicate: { organization: true } }` there and run the codemod again"}`);
      }
      for (const x of config.manual) this.find(x.node, "manual", "auth-config", x.message);
      for (const x of config.review) this.find(x.node, "review", "auth-config", x.message);
      for (const x of config.dropped) this.find(x.node, "info", "auth-config", x.message);
      for (const f of [...config.modules, ...config.later]) this.carry(f);
      for (const o of this.otherOptions) {
        this.find(o, "manual", "auth-config", `a second set of Better Auth options: ember/auth.config.ts has those of ${this.a.where(this.options.node)}. Ember has one Better Auth: add what differs here to it by hand. A \`todo(…)\` there makes \`ember deploy\` refuse until you do`);
        config.close(`the second set of options of ${this.a.where(o)}`, "tables");
      }
      const gaps = [...this.gaps, ...[...this.own].flatMap((fn) => this.lostStatements(fn))];
      for (const g of gaps) {
        this.find(g.node, "manual", "auth-config", `${g.what}: not in ember/auth.config.ts, which has the options object of ${this.a.where(this.options.node)}. Add what it does there by hand${g.harmless ? "" : ": a `todo(…)` there makes `ember deploy` refuse until you do, since it may be what restricts who signs in"}`);
        if (!g.harmless) config.close(`${g.what.replaceAll("`", "")} (${this.a.where(g.node)})`, "tables");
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
        } else if (ts.isTypeReferenceNode(n)) {
          this.planComponentType(n);
          const name = ts.isIdentifier(n.typeName) ? n.typeName : undefined;
          if (name && this.isGenericCtx(name)) {
            this.editLast(n, (rw) => {
              // In a statement that went away, as `export const options = createAuthOptions({} as GenericCtx<DataModel>)`.
              if (rw.e.consumed(n.getStart(sf), n.end)) return;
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
    this.planComponent();
    for (const c of this.clients) this.planClient(c);
    this.planOwn();
    this.planRunners();
    this.planCopied();
    this.planExports();
    this.planPlaceholders();
  }

  /**
   * Every reference to the component the calls above did not settle: a part of it handed to other code, tested, or
   * read by a computed name. Its constants go once nothing uses them.
   */
  private planComponent(): void {
    const left = new Set<ts.VariableDeclaration>();
    for (const sf of this.sources) {
      const visit = (n: ts.Node): void => {
        if (ts.isImportDeclaration(n) || ts.isExportDeclaration(n) || (isFnNode(n) && this.own.has(n))) return;
        if (ts.isIdentifier(n) && !(ts.isPropertyAccessExpression(n.parent) && n.parent.name === n) && !(ts.isBindingElement(n.parent) || (ts.isVariableDeclaration(n.parent) && n.parent.name === n) || (ts.isPropertyAssignment(n.parent) && n.parent.name === n))) this.planComponentRef(n, left);
        ts.forEachChild(n, visit);
      };
      visit(sf);
    }
    // An alias of an alias that stays, stays.
    for (let more = true; more; ) {
      more = false;
      for (const d of this.aliases) {
        if (left.has(d)) continue;
        const list = d.parent as ts.VariableDeclarationList;
        const used = [...this.aliases].some((x) => left.has(x) && this.aliasOf(x.initializer!) === d);
        if (used || list.declarations.length > 1 || !ts.isVariableStatement(list.parent)) more = !!left.add(d);
      }
    }
    for (const d of this.aliases) {
      const st = d.parent.parent as ts.Statement;
      if (!left.has(d)) {
        this.removed.add(d);
        if (!this.usedAliases.has(d) && (this.exported(st) || this.exportsOf(d).length)) {
          this.find(d, "manual", "auth-adapter", `\`${norm(d, 60)}\` is exported and nothing here uses it, so it was removed: a file outside this folder that imports it must use \`ctx.db.query("auth:<model>")\`, \`ctx.authCommands\` or \`ctx.authAdmin\` instead`);
        }
        this.edit(st, (rw) => {
          rw.deleteLine(st);
          rw.count("constants of the Better Auth component removed");
        });
        continue;
      }
      // What it holds does not exist in Ember: reading a part of it would give `undefined`, or fail as the module loads.
      const what = norm(d.initializer!);
      if (!this.reaches(this.componentPath(d.initializer!)) || this.componentPath(d.initializer!)!.length === 0) continue;
      if (this.moduleStatement(d)) {
        if (d.parent.parent && ts.isVariableStatement(d.parent.parent)) this.stubStatement(d.parent.parent, what);
      } else this.edit(d, (rw) => rw.e.replace(d.initializer!.getStart(rw.sf), d.initializer!.end, this.stub(rw, what, "throwNotConverted")));
    }
  }
  /** The alias (or undefined) an alias' initializer starts from. */
  private aliasOf(e: ts.Expression): ts.Node | undefined {
    let x = skipOuter(e);
    while (ts.isPropertyAccessExpression(x) || ts.isElementAccessExpression(x)) x = skipOuter(x.expression);
    if (!ts.isIdentifier(x)) return undefined;
    let d: ts.Node | undefined = this.a.declOf(x);
    while (d && ts.isBindingElement(d)) d = d.parent.parent;
    return d;
  }
  private planComponentRef(id: ts.Identifier, left: Set<ts.VariableDeclaration>): void {
    if (!this.names.size) return;
    const direct = this.a.importOf(id)?.name === "components";
    const alias = direct ? undefined : this.aliasOf(id);
    if (!direct && !(alias && this.aliases.has(alias as ts.VariableDeclaration))) return;
    if (!this.reaches(this.componentPath(id)) || this.gone(id)) return;
    if (alias) this.usedAliases.add(alias);
    // The whole chain: `components.betterAuth.adapter.findOne`.
    let top: ts.Expression = id;
    const outer = (n: ts.Node) => ts.isParenthesizedExpression(n) || ts.isNonNullExpression(n) || ts.isAsExpression(n) || ts.isSatisfiesExpression(n);
    while (((ts.isPropertyAccessExpression(top.parent) || ts.isElementAccessExpression(top.parent)) && top.parent.expression === top && this.componentPath(top.parent)) || outer(top.parent)) top = top.parent as ts.Expression;
    const path = this.componentPath(top)!;
    if (!this.reaches(path)) return; // another component
    const p = top.parent;
    if (ts.isVariableDeclaration(p) && p.initializer === top && this.aliases.has(p)) {
      this.followed.add(skipOuter(top));
      return;
    }
    for (let n: ts.Node | undefined = id; n; n = n.parent) if (this.converted.has(n)) return;
    if (alias) left.add(alias as ts.VariableDeclaration);
    if (ts.isCallExpression(p) && this.adapterCall(p)?.call.arguments[0] === top) return; // planAdapter reported it
    // A function of the app's own in its local install: components.ts has what it does.
    if (direct && this.local && path[0] === this.local.name && path.length > 2 && path[1] !== "adapter") return;
    this.followed.add(skipOuter(top));
    const message = path.length === 0 || path.length === 1 ? "so which of Better Auth's rows it reads or writes is unknown" : "so what it reads or writes is unknown";
    this.find(top, "manual", "auth-adapter", `\`${norm(path.length ? top : top.parent)}\` hands the Better Auth component to other code, ${message}. The targets are \`ctx.db.query("auth:<model>")\` in a query or a mutation, \`ctx.authCommands.<model>\` for a mutation's writes and \`ctx.authAdmin.<model>\` in an action`);
  }

  /** `[from, to]` of every import and export specifier, `"default"` standing for a default export. */
  private get renames(): ReadonlyArray<readonly [string, string]> {
    return (this.renamesCache ??= this.a.program.getSourceFiles().filter((sf) => !sf.isDeclarationFile && !/\/node_modules\//.test(sf.fileName)).flatMap((sf) =>
      sf.statements.flatMap((st): Array<readonly [string, string]> => {
        if (ts.isImportDeclaration(st)) {
          const c = st.importClause;
          const named = c?.namedBindings && ts.isNamedImports(c.namedBindings) ? c.namedBindings.elements : [];
          return [...(c?.name ? [["default", c.name.text] as const] : []), ...named.map((s) => [(s.propertyName ?? s.name).text, s.name.text] as const)];
        }
        if (ts.isExportDeclaration(st)) return st.exportClause && ts.isNamedExports(st.exportClause) ? st.exportClause.elements.map((s) => [(s.propertyName ?? s.name).text, s.name.text] as const) : [];
        if (ts.isExportAssignment(st) && ts.isIdentifier(st.expression)) return [[st.expression.text, "default"]];
        return ts.isFunctionDeclaration(st) && st.name && ts.getModifiers(st)?.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword) ? [[st.name.text, "default"]] : [];
      }),
    ));
  }
  private renamesCache: ReadonlyArray<readonly [string, string]> | undefined;
  /** The names these may have in some file, through imports and exports. */
  private namesOf(start: Iterable<string>): Set<string> {
    const names = new Set(start);
    for (let size = 0; size !== names.size; ) {
      size = names.size;
      for (const [from, to] of this.renames) if (from !== to && names.has(from)) names.add(to);
    }
    return names;
  }
  /** The references to a declaration across the project (its name, and import and export specifiers, left out). */
  private refs(d: ts.Declaration, name: string, sources: readonly ts.SourceFile[] = this.sources): ts.Identifier[] {
    const out: ts.Identifier[] = [];
    const names = this.namesOf([name]);
    for (const sf of sources) {
      if (![...names].some((n) => sf.text.includes(n))) continue;
      const visit = (n: ts.Node): void => {
        if (ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) return;
        if (ts.isIdentifier(n) && names.has(n.text) && n !== (d as ts.NamedDeclaration).name && this.a.declOf(n) === d) out.push(n);
        ts.forEachChild(n, visit);
      };
      visit(sf);
    }
    return out;
  }
  /** The expression a reference is: `x`, or `ns.x`. */
  private whole(id: ts.Identifier): ts.Identifier | ts.PropertyAccessExpression {
    return ts.isPropertyAccessExpression(id.parent) && id.parent.name === id ? id.parent : id;
  }
  /** Code another part of the codemod leaves out (routes.ts). */
  leftOut: (n: ts.Node) => boolean = () => false;
  /**
   * `(ctx, request) => createAuth(ctx).handler(request)`: a function that only hands the request to Better Auth. Exactly
   * that: its own two parameters, each as it came. Anything else may be a check (`createAuth(await onlyInternal(ctx))`).
   */
  isHandler(fn: FnNode): boolean {
    const [ctx, request] = fn.parameters.map((p) => (ts.isIdentifier(p.name) && !p.initializer && !p.dotDotDotToken ? p.name.text : undefined));
    if (fn.parameters.length !== 2 || !ctx || !request) return false;
    const x = onlyReturns(fn);
    const is = (e: ts.Expression | undefined, name: string) => !!e && ts.isIdentifier(skipOuter(e)) && (skipOuter(e) as ts.Identifier).text === name;
    const callee = x && ts.isCallExpression(x) && x.arguments.length === 1 && is(x.arguments[0], request) ? skipOuter(x.expression) : undefined;
    if (!callee || !ts.isPropertyAccessExpression(callee) || callee.name.text !== "handler" || !this.isInstance(callee.expression)) return false;
    let auth = skipOuter(callee.expression);
    if (ts.isIdentifier(auth)) {
      const init = this.a.constInit(auth)!;
      // (One the module made has nothing of the request.)
      if (init.pos < fn.pos || init.end > fn.end || init.getSourceFile() !== fn.getSourceFile()) return true;
      auth = skipOuter(init);
    }
    return ts.isCallExpression(auth) && !this.created.includes(auth) && auth.arguments.length === 1 && is(auth.arguments[0], ctx);
  }
  /** Whether code is in what `authComponent.registerRoutes(…)` is given. */
  private inRegister(n: ts.Node): boolean {
    for (let x = n; x.parent; x = x.parent) if (ts.isCallExpression(x.parent) && x.parent.arguments.includes(x as ts.Expression) && /^registerRoutes(Lazy)?$/.test(this.clientMethod(x.parent) ?? "")) return true;
    return false;
  }
  /** What routes.ts asks. */
  get routes(): AuthRoutes {
    const base = this.options && propOf(this.options.node, "basePath");
    const x = base && skipOuter(base);
    const text = x && (ts.isIdentifier(x) ? this.a.constInit(x) : x);
    const calls: ts.CallExpression[] = [];
    for (const sf of this.sources) {
      if (!sf.text.includes("registerRoutes")) continue;
      const visit = (n: ts.Node): void => {
        if (ts.isCallExpression(n) && /^registerRoutes(Lazy)?$/.test(this.clientMethod(n) ?? "")) calls.push(n);
        ts.forEachChild(n, visit);
      };
      visit(sf);
    }
    return { active: this.active, base: text && ts.isStringLiteralLike(skipOuter(text)) ? (skipOuter(text) as ts.StringLiteralLike).text.replace(/\/$/, "") : "/api/auth", registered: calls, options: this.options?.node, isHandler: (fn) => this.isHandler(fn) };
  }
  /** The files that make Better Auth: its client, its options, its instance. */
  get modules(): string[] {
    return [...new Set([...(this.options ? [this.options.node] : []), ...this.otherOptions, ...this.created, ...this.clients.map((c) => c.call)].map((n) => this.a.rel(n.getSourceFile().fileName)))];
  }
  /** Code that goes with the component: the option builders' own statements. */
  private gone(n: ts.Node): boolean {
    return this.owns(n) || this.leftOut(n) || this.clients.some((c) => c.decl.getSourceFile() === n.getSourceFile() && n.pos >= c.stmt.pos && n.end <= c.stmt.end);
  }

  // ---------------------------------------------------------------------------------------- authComponent

  private planClient(c: AuthClient): void {
    const users: ts.Node[] = [];
    let left = 0;
    // Constants and default exports that only name it.
    const plumbing: ts.Statement[] = [];
    const ids = this.refs(c.decl, c.decl.name.text);
    for (let i = 0; i < ids.length; i++) {
      const id = ids[i]!;
      if (this.gone(id)) continue;
      const self = this.whole(id);
      const holder = this.up(self);
      if (ts.isVariableDeclaration(holder) && ts.isIdentifier(holder.name) && ts.isVariableDeclarationList(holder.parent) && holder.parent.declarations.length === 1 && holder.parent.flags & ts.NodeFlags.Const && ts.isVariableStatement(holder.parent.parent)) {
        plumbing.push(holder.parent.parent);
        ids.push(...this.refs(holder, holder.name.text));
        continue;
      }
      if (ts.isExportAssignment(holder)) {
        plumbing.push(holder);
        continue;
      }
      const access = self.parent;
      const call = ts.isPropertyAccessExpression(access) && access.expression === self && ts.isCallExpression(access.parent) && access.parent.expression === access ? access.parent : undefined;
      const method = call && ts.isPropertyAccessExpression(access) ? access.name.text : undefined;
      if (call && method && CLIENT_READS.has(method)) {
        if (method === "getAuthUser") this.unauthenticated.push(this.a.where(call));
        if (method !== "getAnyUserById") users.push(call);
        this.edit(call, (rw) => {
          rw.e.replace(access.getStart(rw.sf), access.end, this.compat(rw, method as CompatPart));
          rw.count(`authComponent.${method} → ${method === "getAnyUserById" ? "auth:user" : this.copies ? "ctx.auth.user()" : "the identity's claims"}`);
        });
        if (method === "getAnyUserById" && (this.copies || this.kindOf(call) === "action")) {
          this.find(call, "review", "auth-read", `\`${norm(call)}\` reads any user in Convex. ${this.kindOf(call) === "action" ? "In an action it is `ctx.authAdmin.user.findOne`: any user from `global:main`, only the organization's own from its shard (another is an error)" : "It now reads the shard's copy (`auth:user`), which has only the users of that shard's organization. For anyone else (a member who left, a deleted user) it throws `WrongShard`, since the shard cannot tell whether that user exists, and in `global:main` it always throws. Where `null` is a fine answer (the author of an old message), read `ctx.db.query(\"auth:user\")` yourself"}`);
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
        this.find(call, "info", "auth-routes", `\`registerRoutes\` removed: Ember's Worker serves Better Auth's routes itself (\`/api/auth/*\`, or the \`basePath\` of ember/auth.config.ts). ${OTHER_ORIGIN}`);
        continue;
      }
      if (call && stmt && ts.isVariableStatement(stmt) && (method === "clientApi" || method === "triggersApi")) {
        const pattern = (call.parent as ts.VariableDeclaration).name;
        const names = ts.isObjectBindingPattern(pattern) ? pattern.elements.map((el) => ({ from: keyOf(el.propertyName ?? el.name), to: el.name.getText() })) : undefined;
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
    if (left) this.stubbed.set(c.decl, c.decl.name.text);
    else {
      this.removed.add(c.decl);
      for (const st of plumbing) {
        if (ts.isVariableStatement(st)) this.removed.add(st.declarationList.declarations[0]!);
        this.edit(st, (rw) => rw.deleteLine(st));
      }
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
      const same =
        "`_id` is still the Better Auth id. Convex also read the session row on every call, so a revoked session was refused at once. Ember trusts the token until it expires (5 minutes by default, `ember.jwtTtl`), a banned or removed user's included: only a mutation or an action with `sensitive: true` checks the session at each call, and a query cannot. In an action, `ctx.authAdmin.session` reads it from `global:main` alone, so no check was added there";
      const what = this.copies
        ? `through \`ctx.auth.user()\`, which reads the shard's copy of \`auth:user\`: ${lines.length === 1 ? "run it" : "run them"} in the organization's shard (\`shard: { org: fromAuth("org") }\`), since \`global:main\` has no copy and \`ctx.auth.user()\` throws there. A caller who is not a member of that shard's organization reads as signed out, so do not take "no user" for "anonymous" there, and a profile change arrives moments after Better Auth's own write`
        : "the token's claims (`email`, `name`, `emailVerified`), since an app without organizations has no copy of Better Auth's users in its shards: a claim is as old as the token, and any other field throws when read, until you return it from `ember.claims` in ember/auth.config.ts and add it to `AuthUser` in authCompat.ts";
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
      this.config?.close(`the triggers of ${name} (${this.a.where(triggers)}): in Convex one that throws undoes Better Auth's write`);
      this.find(triggers, "manual", "auth-trigger", `the triggers of \`${name}\` are not an inline object: they were left out. Better Auth's organization tables have triggers in ember/triggers.ts (\`"auth:member": (ctx, change) => …\`), its users \`internal.users.sync\` (contracts.md "Auth")`);
      return;
    }
    for (const p of inline.properties) {
      const model = nameOf(p);
      if (!model) {
        this.find(p, "manual", "auth-trigger", `\`${norm(p, 40)}\`: the model of these triggers is not a literal name; port them by hand`);
        continue;
      }
      if (this.copies && COPIED.has(model)) this.parts.add("authTrigger");
      const refuses = this.refusing(p);
      if (refuses) this.config?.close(`the ${model} trigger that throws (${this.a.where(refuses)}), which undid Better Auth's write in Convex`);
      this.find(p, "manual", "auth-trigger", `${this.triggerTarget(model)}${refuses ? `. It can throw (${this.a.where(refuses)}), and in Convex that undid Better Auth's write: a sign-up it refused did not happen. Nothing in Ember's trigger can, so put the check in a \`before\` hook (\`databaseHooks.${model}\`, a plugin's own) in ember/auth.config.ts, where a \`todo(…)\` makes \`ember deploy\` refuse until you do` : ""}`);
    }
  }
  private exported(st: ts.Statement): string {
    return ts.canHaveModifiers(st) && ts.getModifiers(st)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ? "export " : "";
  }
  /** A `throw` a trigger can reach, in its own code or in the app's functions it calls. */
  private refusing(p: ts.Node): ts.Node | undefined {
    const seen = new Set<ts.Node>();
    const find = (n: ts.Node): ts.Node | undefined => {
      if (ts.isThrowStatement(n)) return n;
      if (ts.isTryStatement(n) && n.catchClause) {
        // Its `catch` answers for the block.
        return find(n.catchClause) ?? (n.finallyBlock && find(n.finallyBlock));
      }
      if (ts.isCallExpression(n)) {
        const fns = this.a.mayRun(n.expression);
        if (!fns) return n; // (not seen: it may)
        const by = fns.length ? undefined : this.calledBy(n);
        for (const through of by ? [by] : fns) {
          if (seen.has(through)) continue;
          seen.add(through);
          const t = find(through);
          if (t) return t;
        }
      }
      return ts.forEachChild(n, find);
    };
    if (ts.isPropertyAssignment(p) && ts.isObjectLiteralExpression(skipOuter(p.initializer))) {
      for (const h of (skipOuter(p.initializer) as ts.ObjectLiteralExpression).properties) {
        const fn = ts.isPropertyAssignment(h) ? this.a.writtenFn(h.initializer) : undefined;
        const t = find(fn ?? h);
        if (t) return t;
      }
      return undefined;
    }
    return find(p);
  }
  /** The handler `ctx.runMutation(internal.users.check, …)` runs. */
  private calledBy(n: ts.CallExpression): FnNode | undefined {
    const run = this.runs(n);
    return run && !run.later ? this.registered(run.ref) : undefined;
  }
  /** The function reference a call gives `ctx.run*` (`later`: `ctx.scheduler.runAfter` and `runAt`, after the commit). */
  private runs(n: ts.CallExpression): { ref: ts.Expression; later: boolean } | undefined {
    const callee = skipOuter(n.expression);
    const name = ts.isPropertyAccessExpression(callee) ? callee.name.text : undefined;
    const later = name === "runAfter" || name === "runAt";
    const ref = later ? n.arguments[1] : name !== undefined && /^run(Query|Mutation|Action)$/.test(name) ? n.arguments[0] : undefined;
    return ref && { ref, later };
  }
  /** The handler of the app's function a reference names, through constants and destructuring. */
  private registered(ref: ts.Expression): FnNode | undefined {
    const path = this.functionPath(ref);
    const name = path?.at(-1);
    const sf = path && this.sources.find((x) => this.a.rel(x.fileName).replace(/\.[a-z]+$/, "") === path.slice(0, -1).join("/"));
    for (const st of sf?.statements ?? []) {
      let def: ts.Expression | undefined;
      if (ts.isExportAssignment(st) && name === "default") def = skipOuter(st.expression);
      else if (ts.isVariableStatement(st)) def = st.declarationList.declarations.find((x) => x.name.getText() === name)?.initializer;
      const call = def && skipOuter(def);
      if (call && ts.isCallExpression(call)) return this.a.handlerOf(call);
    }
    return undefined;
  }
  private isDefault(st: ts.Statement): boolean {
    return ts.canHaveModifiers(st) && !!ts.getModifiers(st)?.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword);
  }
  /** Where the triggers of `model` go. */
  private triggerTarget(model: string): string {
    const kept = `kept in \`authTriggers.${model}\`, which nothing calls yet`;
    if (model === "user") {
      return `the \`user\` triggers are ${kept}: Ember calls the internal mutation \`internal.users.sync({ event, user, key })\` (\`sync\` in ember/users.ts, on \`global:main\`) once for each user created, updated or deleted, after Better Auth committed it. Call \`onCreate\`, \`onUpdate\` or \`onDelete\` from it with \`{ ...user, _id: user.id }\`; it has no old document, and an error there cannot undo the sign-up${this.copies ? ". Work that belongs to an organization's shard goes in ember/triggers.ts, on `\"auth:user\"`, which runs in every organization the user is in" : ""}`;
    }
    if (COPIED.has(model)) {
      return this.copies
        ? `the \`${model}\` triggers are ${kept}: in ember/triggers.ts, \`export default defineTriggers({ "auth:${model}": authTrigger<"auth:${model}">(authTriggers.${model}) })\` (\`authTrigger\` of authCompat.ts). It is not wired for you because it runs elsewhere and later: in the organization's shard (its \`ctx.db\` is that shard's), when the change is copied there, so an error cannot undo Better Auth's write, and once for each row that already exists when the organization is first copied. ${READ_THERE}`
        : `the \`${model}\` triggers are ${kept}: they need Better Auth's organization tables in the shards (\`ember.replicate.organization\` in ember/auth.config.ts), then \`"auth:${model}"\` in ember/triggers.ts`;
    }
    if (model === "session") {
      return `the \`session\` triggers are ${kept}: \`ember.replicate.events.session\` in ember/auth.config.ts sends each session created or deleted to an internal mutation of yours, in the app shard you name (contracts.md "Session events"). It runs after Better Auth's write and cannot undo it. Better Auth's \`databaseHooks.session\` run in the Auth Durable Object, without \`ctx.db\``;
    }
    if (model === "subscription") {
      return `the \`subscription\` triggers are ${kept}: ${this.copies ? "" : "with Better Auth's organization tables in the shards (`ember.replicate.organization` in ember/auth.config.ts), "}\`ember.replicate.subscription: true\` copies an organization's subscriptions into its shard, and \`"auth:subscription"\` in ember/triggers.ts runs there when one changes, after Better Auth's write. ${READ_THERE}. A user's subscriptions are not copied: for those, the plugin's own callbacks (\`onSubscriptionUpdate\`, …) run in the Auth Durable Object, without \`ctx.db\``;
    }
    return `the \`${model}\` triggers are ${kept}: \`auth:${model}\` is not copied into the app's shards. Better Auth's own hooks (\`databaseHooks\`, a plugin's callbacks) in ember/auth.config.ts run in the Auth Durable Object, without \`ctx.db\``;
  }

  /** A use of the component's client or of `createAuth` with no target: reported, its module still loads. */
  private leftover(id: ts.Identifier, use: ts.Node, method: string | undefined): void {
    if (this.inTypeQuery(id)) {
      this.find(id, "manual", "auth-api", `\`${quiet(id.parent.parent ?? id.parent)}\`: the type of Better Auth's Convex client. Use \`AuthDoc<"user">\`, \`AuthDoc<"session">\`… of authCompat.ts (\`AuthDocuments\` of _generated/dataModel), or \`Identity\` of _generated/server for the caller`);
      this.parts.add("AuthDoc");
      return;
    }
    // At module scope it would run while codegen loads the module.
    const stmt = this.moduleStatement(id);
    if (stmt) this.stubStatement(stmt, id.text);
    // A query or mutation that waits on it stays async, and its own finding names the call.
    if ((method === "getAuth" || method === "getHeaders" || method === undefined) && this.blockedCandidate(id)) return;
    const target =
      method === "setUserId"
        ? "Ember has no user id of the app on Better Auth's user (deprecated since 0.9): keep the Better Auth id in your own table"
        : method === "getHeaders"
          ? "Ember has no request headers for the session: use `ctx.auth.getUserIdentity()`"
          : "Better Auth's server API runs in the Auth Durable Object: read and write its rows from an action with `ctx.authAdmin.<model>`, or call the endpoint from the client (`authClient`)";
    this.find(use, "manual", "auth-api", `\`${quiet(use)}\` has no automatic target. ${target}`);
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
  /** A top-level statement that cannot run: what it declares becomes placeholders, an expression goes. */
  private stubStatement(st: ts.Statement, what: string): void {
    const bound = (n: ts.BindingName): ts.Identifier[] => (ts.isIdentifier(n) ? [n] : n.elements.flatMap((x) => (ts.isBindingElement(x) ? bound(x.name) : [])));
    const names = ts.isVariableStatement(st) ? st.declarationList.declarations.flatMap((d) => bound(d.name)) : [];
    for (const n of names) this.stubbed.set(n.parent, n.text);
    this.edit(st, (rw) => {
      if (rw.e.consumed(st.getStart(rw.sf), st.end)) return;
      if (names.length) rw.e.replace(st.getStart(rw.sf), st.end, names.map((n) => `${this.exported(st)}const ${n.text} = ${this.stub(rw, n.text)};`).join("\n"));
      else if (ts.isExpressionStatement(st)) rw.deleteLine(st);
      rw.count(`module-level use of ${what} removed`);
    });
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
    // What a statement that stays uses stays with it.
    const going = new Set(this.config?.copied ?? []);
    const inGoing = (n: ts.Node) => [...going].some((st) => st.getSourceFile() === n.getSourceFile() && n.pos >= st.pos && n.end <= st.end);
    for (let size = -1; size !== going.size; ) {
      size = going.size;
      for (const st of going) {
        const decls: readonly ts.NamedDeclaration[] = ts.isVariableStatement(st) ? st.declarationList.declarations : [st as ts.FunctionDeclaration];
        if (this.exported(st) || decls.some((d) => this.exportsOf(d).length) || !decls.every((d) => d.name && ts.isIdentifier(d.name) && this.refs(d, d.name.text).every((r) => this.gone(r) || inGoing(r)))) going.delete(st);
      }
    }
    for (const st of going) {
      this.edit(st, (rw) => {
        rw.deleteLine(st);
        rw.count("constants of Better Auth's options → ember/auth.config.ts");
      });
    }
  }
  /** A function that runs Better Auth itself: one thing to port, whatever it does around it. */
  private planRunners(): void {
    for (const [fn, use] of this.runners) {
      if (this.gone(fn) || this.blockedCandidate(use)) continue;
      const name = this.nameOfFn(fn);
      const who = name ? `\`${name}\`` : "this function";
      this.find(use, "manual", "auth-api", ts.isPropertyAccessExpression(use) && use.name.text === "handler"
        ? `${who} makes a Better Auth of its own and runs its handler (\`${quiet(use)}\`). In Ember only the Worker runs it, on \`/api/auth/*\`: send the request there (\`authClient\`, or \`fetch\` of the app's URL from an action). What the function does around the handler (headers, timings, a check of its own) is not part of that route: a check belongs in a hook of ember/auth.config.ts. It throws there until you port it`
        : `${who} makes a Better Auth of its own and calls it (\`${quiet(use)}\`). Better Auth's server API runs in the Auth Durable Object: read and write its rows from an action with \`ctx.authAdmin.<model>\`, or call the endpoint from the client (\`authClient\`). It throws there until you port it`);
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
        this.config?.close(`what ${this.a.where(fn)} does with Better Auth's options`);
        continue;
      }
      let left = 0;
      const defaults: ts.Statement[] = [];
      for (const id of this.refs(decl, name.text)) {
        if (this.gone(id)) continue;
        const holder = this.up(this.whole(id));
        if (ts.isExportAssignment(holder)) {
          defaults.push(holder);
          continue;
        }
        // An argument of `authComponent.registerRoutes(http, createAuth)` or `getAuth(createAuth, ctx)` goes with the call.
        // So does a function written there, `(ctx) => createAuth(ctx)`: what else it does is a gap already (auth-path.ts).
        if (this.inRegister(id)) continue;
        const made = ts.isIdentifier(this.whole(id)) ? this.staticInstance(id) : undefined;
        if (made) {
          this.edit(made, (rw) => rw.deleteLine(made));
          this.find(made, "info", "auth-config", `\`${quiet(made)}\` removed: a static instance for Better Auth's CLI, which generated the component's schema. Ember creates Better Auth's tables from ember/auth.config.ts`);
          continue;
        }
        left++;
        if (ts.isCallExpression(id.parent) && id.parent.arguments.includes(id) && this.clientMethod(id.parent) === "getAuth") continue;
        if ([...this.runners.keys()].some((f) => f.getSourceFile() === id.getSourceFile() && id.pos >= f.pos && id.end <= f.end)) continue; // planRunners reports the function
        this.leftover(id, this.apiUse(id), undefined);
      }
      if (left) this.stubbed.set(decl, name.text);
      else {
        this.removed.add(decl);
        for (const st of defaults) this.edit(st, (rw) => rw.deleteLine(st));
      }
      this.edit(stmt, (rw) => {
        if (left) rw.e.replace(stmt.getStart(rw.sf), stmt.end, this.isDefault(stmt) ? `const ${name.text} = ${this.stub(rw, name.text)};\nexport default ${name.text};` : `${this.exported(stmt)}const ${name.text} = ${this.stub(rw, name.text)};`);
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
    return ts.isIdentifier(d.name) && !this.refs(d, d.name.text).length && !this.exportsOf(d).length ? st : undefined;
  }
  private up(n: ts.Node): ts.Node {
    let p = n.parent;
    while (ts.isParenthesizedExpression(p) || ts.isAsExpression(p) || ts.isSatisfiesExpression(p)) p = p.parent;
    return p;
  }
  /** `f` of `const f = () => …` and `function f() {…}`; undefined for one without a name. */
  private nameOfFn(fn: FnNode): string | undefined {
    const p = this.up(fn);
    const name = fn.name ?? (ts.isVariableDeclaration(p) || ts.isPropertyAssignment(p) ? p.name : undefined);
    return name && ts.isIdentifier(name) ? name.text : undefined;
  }
  /** The export specifiers that name a declaration (`export { authComponent as ac }`, also from another file). */
  private exportsOf(d: ts.Declaration): ts.ExportSpecifier[] {
    return this.sources.flatMap((sf) => sf.statements.flatMap((st) => (ts.isExportDeclaration(st) && st.exportClause && ts.isNamedExports(st.exportClause) ? st.exportClause.elements.filter((s) => this.a.declOf(s.name) === d) : [])));
  }
  /** Export specifiers of what the output does not have. */
  private planExports(): void {
    const gone = new Map<ts.ExportDeclaration, Set<ts.ExportSpecifier>>();
    for (const d of this.removed) {
      for (const s of this.exportsOf(d as ts.Declaration)) gone.set(s.parent.parent, (gone.get(s.parent.parent) ?? new Set()).add(s));
    }
    for (const [st, specs] of gone) {
      const rest = (st.exportClause as ts.NamedExports).elements.filter((s) => !specs.has(s));
      this.edit(st, (rw) => {
        if (rest.length) rw.e.replace(st.exportClause!.getStart(rw.sf), st.exportClause!.end, `{ ${rest.map((s) => s.getText(rw.sf)).join(", ")} }`);
        else rw.deleteLine(st);
        rw.count("exports of Better Auth's Convex setup removed");
      });
    }
  }
  /** Whether an imported name is something the output does not have. */
  gonePart(name: ts.Identifier): boolean {
    const d = this.a.declOf(name);
    return !!d && this.removed.has(d);
  }

  // ----------------------------------------------------------------------------------------- placeholders

  /** The placeholder a name stands for in the output, through imports and exports: its name (undefined: it is not one). */
  private placeholderOf(id: ts.Identifier): string | undefined {
    let s = this.a.symbolOf(id);
    const checker = this.a.checker;
    for (let i = 0; i < 10 && s; i++) {
      const d: ts.Declaration | undefined = s.declarations?.[0];
      if (!d) return undefined;
      const name = this.stubbed.get(d);
      if (name !== undefined) return name;
      if (ts.isExportAssignment(d)) {
        s = this.a.symbolOf(d.expression);
        continue;
      }
      let from: ts.Node | undefined = d;
      while (from && !ts.isImportDeclaration(from) && !ts.isExportDeclaration(from)) from = ts.isSourceFile(from) || ts.isStatement(from) ? undefined : from.parent;
      if (!from) return undefined;
      const spec = (from as ts.ImportDeclaration | ts.ExportDeclaration).moduleSpecifier;
      if (!spec) {
        s = ts.isExportSpecifier(d) ? checker.getExportSpecifierLocalTargetSymbol(d) : undefined;
        continue;
      }
      if (this.goneModule(this.a.rel(d.getSourceFile().fileName), (spec as ts.StringLiteral).text)) return ts.isImportSpecifier(d) || ts.isExportSpecifier(d) ? d.name.text : id.text;
      const module = checker.getSymbolAtLocation(spec);
      const imported = ts.isImportSpecifier(d) || ts.isExportSpecifier(d) ? (d.propertyName ?? d.name).text : ts.isImportClause(d) ? "default" : undefined;
      s = module && imported !== undefined ? checker.tryGetMemberInModuleExports(imported, module) : undefined;
    }
    return undefined;
  }
  /**
   * A placeholder throws when it is called or read into. Tested, compared, passed or spread it would only be a value
   * (`if (!SKIP_CHECKS)` passes), so in a function such a use becomes a call that throws, and a module's constant made
   * from one becomes a placeholder too.
   */
  private planPlaceholders(): void {
    const done = new Set<ts.Node>();
    for (let more = true; more; ) {
      more = false;
      const names = this.namesOf([...this.stubbed.values(), ...this.goneNames()]);
      if (!names.size) return;
      for (const sf of this.sources) {
        const visit = (n: ts.Node): void => {
          if (ts.isImportDeclaration(n) || ts.isExportDeclaration(n) || ts.isExportAssignment(n) || isTypeOnly(n) || (isFnNode(n) && this.own.has(n))) return;
          if (ts.isIdentifier(n) && names.has(n.text) && !done.has(n) && this.isUse(n)) {
            const name = this.placeholderOf(n);
            if (name !== undefined && !this.gone(n)) {
              done.add(n);
              if (this.planPlaceholderUse(n, name)) more = true;
            }
          }
          ts.forEachChild(n, visit);
        };
        visit(sf);
      }
    }
  }
  /** The local names of imports whose module the output does not have. */
  private goneNames(): string[] {
    return this.sources.flatMap((sf) =>
      sf.statements.flatMap((st) => {
        if (!(ts.isImportDeclaration(st) || ts.isExportDeclaration(st)) || !st.moduleSpecifier || !this.goneModule(this.a.rel(sf.fileName), (st.moduleSpecifier as ts.StringLiteral).text)) return [];
        if (ts.isExportDeclaration(st)) return st.exportClause && ts.isNamedExports(st.exportClause) ? st.exportClause.elements.map((s) => s.name.text) : [];
        const b = st.importClause?.namedBindings;
        return [...(st.importClause?.name ? [st.importClause.name.text] : []), ...(b ? (ts.isNamespaceImport(b) ? [b.name.text] : b.elements.map((s) => s.name.text)) : [])];
      }),
    );
  }
  /** Not the name of a declaration or of a property. */
  private isUse(id: ts.Identifier): boolean {
    const p = id.parent;
    if (ts.isPropertyAccessExpression(p)) return p.expression === id || (ts.isIdentifier(p.expression) && this.isNamespace(p.expression));
    if (ts.isShorthandPropertyAssignment(p)) return true;
    return !(ts.isBindingElement(p) && p.initializer !== id) && (p as { name?: ts.Node }).name !== id;
  }
  /** Settles one use of a placeholder; true when it made another one. */
  private planPlaceholderUse(id: ts.Identifier, name: string): boolean {
    const self = this.whole(id);
    let n: ts.Node = self;
    while (ts.isParenthesizedExpression(n.parent) || ts.isAsExpression(n.parent) || ts.isSatisfiesExpression(n.parent) || ts.isNonNullExpression(n.parent)) n = n.parent;
    const p = n.parent;
    // Called or read into: it throws by itself.
    if (((ts.isCallExpression(p) || ts.isNewExpression(p) || ts.isPropertyAccessExpression(p) || ts.isElementAccessExpression(p)) && p.expression === n) || (ts.isTaggedTemplateExpression(p) && p.tag === n)) return false;
    if (ts.isExpressionStatement(p) || ts.isExpressionWithTypeArguments(p)) return false;
    let fn: ts.Node | undefined = p;
    while (fn && !ts.isFunctionLike(fn) && !ts.isPropertyDeclaration(fn)) fn = fn.parent;
    const tested =
      ts.isBinaryExpression(p) || ts.isPrefixUnaryExpression(p) || ts.isTypeOfExpression(p) || ts.isTemplateSpan(p) || ((ts.isIfStatement(p) || ts.isSwitchStatement(p) || ts.isWhileStatement(p) || ts.isDoStatement(p)) && p.expression === n) || (ts.isConditionalExpression(p) && p.condition === n);
    const st = fn ? undefined : this.moduleStatement(id);
    if (st && ts.isVariableStatement(st) && !st.declarationList.declarations.every((d) => d.initializer && this.registers(d.initializer))) {
      if (st.declarationList.declarations.every((d) => (ts.isIdentifier(d.name) ? this.stubbed.has(d) : false))) return false;
      this.find(st, "manual", "auth-import", `\`${quiet(st)}\` is made from \`${name}\`, which was not converted: what it declares throws when used (notConverted.ts) until you port \`${name}\``);
      this.stubStatement(st, name);
      return true;
    }
    if (st && !tested) return false; // handed to a definition: the placeholder itself, which throws when it is read
    // An argument of a call that throws before it is made.
    if (ts.isCallExpression(p)) {
      let root: ts.Expression = skipOuter(p.expression);
      while (ts.isPropertyAccessExpression(root) || ts.isCallExpression(root)) root = skipOuter(root.expression);
      if (ts.isIdentifier(root) && this.placeholderOf(root) !== undefined) return false;
    }
    this.edit(id, (rw) => {
      if (rw.e.consumed(self.getStart(rw.sf), self.end)) return;
      const throws = this.stub(rw, name, "throwNotConverted");
      rw.e.replace(self.getStart(rw.sf), self.end, ts.isShorthandPropertyAssignment(id.parent) ? `${id.text}: ${throws}` : throws);
      rw.count("uses of placeholders that now throw");
    });
    const s = this.a.symbolOf(ts.isShorthandPropertyAssignment(id.parent) ? id.parent : ts.isPropertyAccessExpression(self) ? self.expression : id);
    if (s) this.thrown.add(s);
    return false;
  }
  /** `query({ ... })`, `defineTable(...)`: a definition the loader reads, so a placeholder in it stops the load. */
  private registers(e: ts.Expression): boolean {
    const x = skipOuter(e);
    if (!ts.isCallExpression(x)) return false;
    return this.a.builderKind(x.expression) !== undefined || /^define[A-Z]/.test(x.expression.getText());
  }

  /** `createAuth(ctx).api.signUpEmail` around a reference to `createAuth`. */
  private apiUse(id: ts.Identifier): ts.Node {
    let n: ts.Node = this.whole(id);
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
  /** `components.<betterAuth>.adapter.<op>`, however it is written: the op. */
  adapterRef(e: ts.Expression): string | undefined {
    if (!this.names.size) return undefined;
    const path = this.componentPath(e);
    return path?.length === 3 && this.names.has(path[0]!) && path[1] === "adapter" ? path[2] : undefined;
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
      const why = this.write(c, kind);
      if (why) no("auth-write", `${why}. ${this.writeTarget(c, /write it in an action/i.test(why) ? "action" : kind)}`);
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
    if (c.model !== undefined && !Object.hasOwn(AUTH_WRITE_MODELS, c.model)) return "Better Auth's own endpoints write it, called from the client (`authClient`)";
    const op = Object.hasOwn(WRITES, c.op) ? WRITES[c.op] : undefined;
    if (!op) return `Write the rows one by one (\`ctx.authCommands.${m}\` in a mutation, \`ctx.authAdmin.${m}\` in an action)`;
    return kind === "action" ? `The target is \`ctx.authAdmin.${m}.${op}(…)\`` : `The target is \`ctx.authCommands.${m}.${op}(…)\`, applied after the mutation commits (docs/design/auth-commands.md)`;
  }

  /**
   * A write → `ctx.authCommands` in a mutation, `ctx.authAdmin` in an action (docs/design/auth-commands.md §13); the
   * reason when it cannot be shown to be the same.
   */
  private write(c: AdapterCall, kind: string): string | undefined {
    if (!Object.hasOwn(WRITES, c.op)) return `Ember has no \`${c.op}\` for Better Auth's rows`;
    const op = WRITES[c.op]!;
    if (!c.args) return "its `input` is not an inline object";
    if (c.model === undefined) return "its `model` is not a literal name, so what it writes is unknown";
    const model = c.model;
    if (!Object.hasOwn(AUTH_WRITE_MODELS, model)) return `no command writes \`${model}\` rows (they carry credentials, or are not a model of Better Auth's own)`;
    if (model === "session" && op === "create") return "no command creates a session: signing in does";
    if (kind === "mixed") return "it is in a helper of queries, mutations and actions, which write Better Auth's rows in different ways: split it";
    if (kind === "unknown") return "the function it is in is not a mutation, an action or a helper the codemod knows";
    if (this.triggered(c.call)) return "a Better Auth trigger of the app reaches it. Convex's component ran no trigger for a write of the app's own; Ember's run for every change of the table, so once wired it could set itself off again and again";
    const outer = skipOuter(c.call.arguments[1]!) as ts.ObjectLiteralExpression;
    const extra = outer.properties.find((p) => !["input", "paginationOpts"].includes(p.name?.getText() ?? "..."));
    if (extra) return `it passes \`${norm(extra, 40)}\`, which Ember's write does not have`;

    // The data: every field must be known, since a row's id and its owner decide where a command goes.
    const dataExpr = op === "create" ? propOf(c.args, "data") : op === "update" ? propOf(c.args, "update") : undefined;
    let fields: ReadonlySet<string> = new Set();
    if (op === "create" || op === "update") {
      const known = dataExpr && this.fieldsOf(dataExpr);
      if (!known) return `the fields of its \`${op === "create" ? "data" : "update"}\` are not all known`;
      fields = known;
      if (!fields.size) return `its \`${op === "create" ? "data" : "update"}\` has no field`;
      if (fields.has("id") || fields.has("_id")) return op === "create" ? "it gives the row its id, which Ember draws (`rowId`)" : "it changes the row's id";
      const owner = op === "update" ? placedBy(model).find((f) => fields.has(f)) : undefined;
      if (owner) return `it changes \`${owner}\`, which places the row: a row never moves, so create the new one and delete this`;
    }
    if (kind === "db" && op === "update" && (model === "member" || model === "teamMember") && fields.has("userId")) return "it gives a membership to another user, which Better Auth refuses: delete it and create the other's";
    const where = op === "create" ? [] : this.clauses(c.args);
    if (typeof where === "string") return `${where}, so the row it writes is unknown`;
    const wrong = this.wrongFields(model, op, kind, fields, where);
    if (wrong) return wrong;
    if (op !== "create") {
      if (!where.length) return "it has no `where`";
      if (where.some((w) => !w.eq || skipOuter(w.value).kind === ts.SyntaxKind.NullKeyword)) return "its `where` has more than equalities, so the row it writes cannot be shown to be the same";
      if (where.some((w) => w.name === "_creationTime")) return "its `where` names `_creationTime`, which Better Auth's rows do not have (`createdAt`)";
      if (where.some((w) => SECRET[model]?.includes(w.name))) return "its `where` names a secret field, which no command looks a row up by";
    }
    // §4.2's own rules decide what is routable. Each clause gets a value of its own: two that name an owner may name two.
    const clauses: AuthCommandWhere[] = where.map((w, i) => ({ field: w.name, value: this.notText(w.value) ? i : `e00${i.toString(36)}${"0".repeat(29)}` }));
    const route = authCommandRoute(model, op, clauses, op === "create" ? Object.fromEntries([...fields].map((f) => [f, "x"])) : null);
    if (route.rule === "none") return `it cannot be routed when Better Auth has several shards: ${route.why}${op === "create" ? "" : ". Read the row first and name it by its id"}`;
    if (op === "deleteMany") {
      const page = this.onePage(outer, model, where);
      if (page) return `it deletes one page of the rows that match${page}, and Ember's \`deleteMany\` all of them. If the app means them all (a loop that ends with \`isDone\`), the one call replaces the loop; if not, read the rows, then delete each by its id`;
    }

    const statement = this.discarded(c.call);
    if (kind === "action") {
      if (!statement && (op === "delete" || op === "deleteMany")) return "its result is used, and `ctx.authAdmin` answers another (nothing for `delete`, `{ count }` for `deleteMany`)";
      this.editWrite(c, op, where, dataExpr, undefined);
      this.find(c.call, "review", "auth-write", `\`${this.label(c)}\` became \`ctx.authAdmin.${model}.${op}\` (through authCompat.ts)${op === "update" ? (this.updateThrew ? ", which throws when no row matches, as Convex's did" : ", which answers null when no row matches, as Convex's did") : ""}: it writes with the authority of the shard the action runs in. \`global:main\`, where a converted function runs by default, writes any row; an organization's shard only its own organization's, and the rest throws there. ${this.copies && COPIED.has(model) && !(model === "user" && op === "update") && takesAccess(model, op, fields) ? "The shards' copies of Better Auth's rows follow a moment later: until then the old access still holds there. " : ""}${HOOKS}${op.startsWith("delete") && CASCADES[model] ? `. Better Auth deletes the row's ${CASCADES[model]} with it, which Convex's component left behind` : ""}${op === "deleteMany" ? `. ${ALL_ROWS}` : ""}`);
      return undefined;
    }
    if (this.caught(c.call)) return "its failure would be caught (a `try`, a `.catch`, or a call it is handed to), in its function or in one that calls it. A command fails after the mutation committed: handle it in `onComplete`";
    if (!statement) return `its result is used, and a command answers only its \`id\`${op === "create" ? " and the new row's `rowId`" : ""}: the row arrives in \`onComplete\``;
    const later = this.readAfter(c.call, op === "delete" || op === "deleteMany" ? undefined : model);
    if (later) return `the app reads Better Auth's rows after it (${this.a.where(later)}: in the same mutation, in what called it, in a function it schedules, or in one the codemod cannot tell), and would still see them as they were: the command is applied after the mutation commits, and what the mutation schedules may run first. Read them, or schedule that, in \`onComplete\``;
    if (model === "session" && [...fields].some((f) => f === "activeOrganizationId" || f === "activeTeamId")) return "Better Auth checks that the session's user is a member of the organization or team it makes active, which Convex's component did not do, and a command finds out after the mutation committed. Write it in an action, which answers in the call";
    const hook = this.hookOf(model, op);
    if (hook) return `the app's \`databaseHooks\` (${this.a.where(hook)}) run on it in Ember, which Convex's component did not do, and one that refuses it does so after the mutation committed`;
    if (op === "create" && this.mentions("generateId")) return "Better Auth's `generateId` is set in the app's options, and a command draws the new row's id itself";
    if (op === "update" && this.updateThrew) {
      const missing = "Convex's `updateOne` threw when no row matched, and undid the mutation (up to version 0.12.7 of the component)";
      if (!COPIED.has(model) || model === "user" || !this.copies || ((model === "team" || model === "teamMember") && this.config && !this.config.teams)) return `${missing}. A mutation has no copy of \`${model}\` rows that it may write, so it cannot tell: write it in an action`;
      if (!where.some((w) => w.name === "id")) return `${missing}. A mutation can tell only for a row named by its \`_id\``;
    }
    this.editWrite(c, op, where, dataExpr, statement);
    this.find(c.call, "review", "auth-write", `\`${this.label(c)}\` became \`ctx.authCommands.${model}.${op}\`: Better Auth's shard applies it once, after this mutation commits (one that throws sends nothing). A failure there no longer throws here: it is logged (\`AuthCommandFailed\`), or goes to the internal mutation you pass as \`onComplete\`. ${takesAccess(model, op, fields) ? "Until it is applied the old access still holds, and if it fails for good it stays: pass \`onComplete\` if the app must know. " : ""}${op === "delete" ? "No matching row is logged the same way (`NotFound`), where Convex did nothing. " : op === "update" ? (this.updateThrew ? "No such row in this shard's copy throws here, as in Convex: so it runs only in the organization's shard, and `global:main`, which has no copy, throws. " : "No matching row is logged the same way (`NotFound`), where Convex did nothing. ") : ""}It writes with this shard's authority: \`global:main\`, where a converted function runs by default, any row; an organization's shard only its own organization's, and a write that shard may not make throws here (\`WrongShard\`), as does a value its field does not hold. ${HOOKS}${op.startsWith("delete") && CASCADES[model] ? `. Better Auth deletes the row's ${CASCADES[model]} with it, which Convex's component left behind` : ""}${op === "deleteMany" ? `. ${ALL_ROWS}` : ""}`);
    return undefined;
  }
  /** Why one page of `deleteMany` may leave rows that match, as words after "the rows that match"; undefined: it holds them all. */
  private onePage(outer: ts.ObjectLiteralExpression, model: string, where: readonly Clause[]): string | undefined {
    const given = propOf(outer, "paginationOpts");
    const page = given && skipOuter(given);
    if (!page || !ts.isObjectLiteralExpression(page)) return " (`numItems` is not in sight)";
    const more = this.pageExtra(page);
    if (more) return `, and the page has ${more}, which may make it smaller`;
    const [cursor, n] = ["cursor", "numItems"].map((name) => ((x) => x && skipOuter(x))(propOf(page, name)));
    if (cursor?.kind !== ts.SyntaxKind.NullKeyword) return ", from a cursor";
    const one = UNIQUE[model]?.every((f) => where.some((w) => w.name === f));
    return one && n && ts.isNumericLiteral(n) && Number(n.text) >= WHOLE_PAGE ? undefined : ` (\`numItems\` is ${n ? `\`${norm(n, 30)}\`` : "not in sight"})`;
  }
  /** The field names of an object expression, or undefined when they are not all known. */
  private fieldsOf(e: ts.Expression): Set<string> | undefined {
    const x = skipOuter(e);
    const out = new Set<string>();
    if (ts.isObjectLiteralExpression(x)) {
      for (const p of x.properties) {
        if (ts.isSpreadAssignment(p)) {
          const inner = this.fieldsOf(p.expression);
          if (!inner) return undefined;
          for (const f of inner) out.add(f);
        } else if (p.name && (ts.isIdentifier(p.name) || ts.isStringLiteralLike(p.name))) out.add(p.name.text);
        else return undefined;
      }
      return out;
    }
    // Of a conditional spread, every field it may give. (A static type is not enough: the value may have more fields.)
    const parts = ts.isConditionalExpression(x) ? [x.whenTrue, x.whenFalse] : ts.isBinaryExpression(x) && x.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ? [x.right] : undefined;
    if (!parts) return undefined;
    for (const part of parts) {
      const inner = this.fieldsOf(part);
      if (!inner) return undefined;
      for (const f of inner) out.add(f);
    }
    return out;
  }
  /** A value that is plainly not text: a number or a boolean. */
  private notText(e: ts.Expression): boolean {
    const x = skipOuter(e);
    return ts.isNumericLiteral(x) || x.kind === ts.SyntaxKind.TrueKeyword || x.kind === ts.SyntaxKind.FalseKeyword;
  }
  /** The statement that runs `call` and drops its result (`await call;`, `call;`), if one does. */
  private discarded(call: ts.CallExpression): ts.ExpressionStatement | undefined {
    let p: ts.Node = call.parent;
    while (ts.isParenthesizedExpression(p) || ts.isAwaitExpression(p) || ts.isVoidExpression(p)) p = p.parent;
    return ts.isExpressionStatement(p) ? p : undefined;
  }
  /** The fields of a model of Better Auth with the app's options; undefined: it has no such model there. */
  private fieldsIn(model: string): AuthFields | undefined {
    const plugins = new Set(this.config?.plugins.keys() ?? []);
    if (this.organizations) plugins.add("organization");
    if (this.config?.teams) plugins.add("teams");
    if (this.config?.roles) plugins.add("dynamicAccessControl");
    const declared = model === "user" || model === "session" ? declaredFields(this.a, this.options?.node, [model]) : declaredFields(this.a, this.config?.plugins.get("organization")?.arguments[0], ["schema", model]);
    return authFields(model, plugins, declared);
  }
  /** Why a write with these fields is not one Better Auth takes, or not before the mutation commits. */
  private wrongFields(model: string, op: AuthCommandOp, kind: string, set: ReadonlySet<string>, where: readonly Clause[]): string | undefined {
    const fields = this.fieldsIn(model);
    if (!fields) return `\`${model}\` is not a model of Better Auth with the options in sight (the plugin that has it is not on)`;
    const named = [...set, ...where.map((w) => w.name).filter((f) => f !== "id" && f !== "_creationTime")];
    const unknown = named.find((f) => !fields.has(f));
    if (unknown !== undefined) return `\`${unknown}\` is not a field Better Auth's \`${model}\` is known to have here (one only the component's table had, one of a plugin that is not on, or an \`additionalFields\` entry that is not all literal)`;
    const sealed = TENANT_MODELS.has(model) ? [...set].find((f) => !fields.get(f)!.input) : undefined;
    if (sealed !== undefined) return `it sets \`${sealed}\`, which Better Auth sets itself (\`input: false\`) and refuses from an organization's shard`;
    const missing = op === "create" ? [...fields].find(([f, x]) => x.need === "!" && !set.has(f)) : undefined;
    // (A row without its owner has a reason of its own: it cannot be routed.)
    if (missing && !placedBy(model).includes(missing[0])) return `its \`data\` has no \`${missing[0]}\`, which a new row needs`;
    const unique = kind === "action" ? undefined : [...set].find((f) => fields.get(f)!.unique);
    if (unique !== undefined) return `it sets \`${unique}\`, which must be unique. Convex checked that in the mutation, which a value already taken undid; a command finds out after the mutation committed. Write it in an action, which answers in the call`;
    return undefined;
  }
  /** The app's own database hook that would run on a write (Convex's component ran none for it). */
  private hookOf(model: string, op: AuthCommandOp): ts.Node | undefined {
    const at = this.options && propOf(this.options.node, "databaseHooks");
    // Not among the options as written, but somewhere in the app: a spread or a plugin of its own may have them.
    if (!at) return this.mentions("databaseHooks");
    let o: ts.Expression = at;
    for (const key of [model, op === "deleteMany" ? "delete" : op]) {
      const x = skipOuter(o);
      if (!ts.isObjectLiteralExpression(x) || x.properties.some((p) => ts.isSpreadAssignment(p) || nameOf(p) === undefined)) return o;
      const p = x.properties.find((y) => nameOf(y) === key);
      if (!p) return undefined;
      if (!ts.isPropertyAssignment(p)) return p;
      o = p.initializer;
    }
    return o;
  }

  /** The first place the app's code names an option of Better Auth's. */
  private mentions(option: string): ts.Node | undefined {
    const find = (n: ts.Node): ts.Node | undefined => ((ts.isIdentifier(n) || ts.isStringLiteralLike(n)) && n.text === option ? n : ts.forEachChild(n, find));
    for (const sf of this.sources) {
      const at = sf.text.includes(option) ? find(sf) : undefined;
      if (at) return at;
    }
    return undefined;
  }

  // ------------------------------------------------------------------------------------ what runs around a write

  /** Whether something that runs `n` hides its failure: in its function, in the functions around it, or in their callers. */
  private caught(n: ts.Node, seen = new Set<ts.Node>()): boolean {
    let top: FnNode | undefined;
    for (let p = n; p.parent; p = p.parent) {
      const up = p.parent;
      if (isFnNode(p)) top = p;
      // (A `finally` can `return` over the failure, and its work would stay when the mutation is no longer undone.)
      if (ts.isTryStatement(up) && up.tryBlock === p) return true;
      if (ts.isPropertyAccessExpression(up) && up.expression === p && ts.isCallExpression(up.parent) && up.parent.expression === up) {
        if (up.name.text === "catch" || (up.name.text === "then" && up.parent.arguments.length > 1)) return true;
      }
      // Handed to a function that may catch, or not even wait: only the array's and Promise's own are known not to.
      if (ts.isCallExpression(up) && up.expression !== p && (isFnNode(p) || p === n || ts.isArrayLiteralExpression(p) || ts.isCallExpression(p))) {
        const callee = skipOuter(up.expression);
        const method = ts.isPropertyAccessExpression(callee) ? callee.name.text : undefined;
        const passes = this.topFunction(up) ? method !== undefined && PASSES_ERRORS.test(method) && !this.a.writtenFn(callee) : this.a.builderKind(callee) !== undefined;
        if (!passes) return true;
      }
    }
    if (!top || seen.has(top)) return false;
    seen.add(top);
    return this.usesOf(top).some((u) => !u.later && this.caught(u.node, seen));
  }
  /** Whether a trigger of the component's client can run `n`, directly, through the app's functions or a job. */
  private triggered(n: ts.Node, seen = new Set<ts.Node>()): boolean {
    for (let p: ts.Node | undefined = n; p; p = p.parent) if (this.triggers.has(p)) return true;
    const fn = this.topFunction(n);
    if (!fn || seen.has(fn)) return false;
    seen.add(fn);
    return this.usesOf(fn).some((u) => this.triggered(u.node, seen));
  }
  /**
   * What reads Better Auth's rows after `write`, or may: later in its function, in a loop around it, in what called that
   * function, or in a function the same mutation schedules (before the write too: it runs after the commit, and may run
   * before the command is sent). `model`: only of these rows (undefined: any, since a delete cascades).
   */
  private readAfter(write: ts.Node, model: string | undefined, seen = new Set<ts.Node>()): ts.Node | undefined {
    const fn = this.topFunction(write);
    if (!fn || seen.has(fn)) return undefined;
    seen.add(fn);
    let again: ts.Node | undefined;
    for (let p = write.parent; p !== fn; p = p.parent) if (isFnNode(p) || ts.isIterationStatement(p, false)) again = p;
    const inMutation = this.kindOf(write) !== "action";
    const visit = (n: ts.Node): ts.Node | undefined => {
      if (n === write || (n.pos <= write.pos && n.end >= write.end)) return ts.forEachChild(n, visit);
      const after = n.pos >= write.end || (!!again && n.pos >= again.pos && n.end <= again.end);
      return (after || inMutation) && this.reads(n, model, after ? "now" : "later", new Set()) ? n : ts.forEachChild(n, visit);
    };
    const here = visit(fn);
    if (here) return here;
    for (const u of this.usesOf(fn)) {
      const later = u.later ? undefined : this.readAfter(u.node, model, seen);
      if (later) return later;
    }
    return undefined;
  }
  /**
   * Whether the node itself (not what is inside it) reads Better Auth's rows, in the app's functions it runs too. `when`:
   * `now`, in this transaction or after it; `later`, only in a function it schedules or hands to something that may.
   */
  private reads(n: ts.Node, model: string | undefined, when: "now" | "later", seen: Set<string>): boolean {
    const inside = (fn: FnNode, w: "now" | "later"): boolean => {
      const key = `${w}:${fn.getSourceFile().fileName}:${fn.pos}`;
      if (seen.has(key)) return false;
      seen.add(key);
      const visit = (x: ts.Node): boolean => this.reads(x, model, w, seen) || !!ts.forEachChild(x, visit);
      return visit(fn);
    };
    if (!ts.isCallExpression(n)) {
      // A reference to a function of the app, handed to something that runs it when it will (a pool, a workflow, a handle).
      if (!(ts.isPropertyAccessExpression(n) || ts.isElementAccessExpression(n) || (ts.isIdentifier(n) && this.isUse(n))) || (ts.isPropertyAccessExpression(n.parent) && n.parent.expression === n)) return false;
      const path = this.functionPath(n);
      if (!path || path.length < 2 || ts.isVariableDeclaration(n.parent)) return false;
      const call = ts.isCallExpression(n.parent) ? this.runs(n.parent) : undefined;
      if (call?.ref === n) return false; // that call's own
      const fn = this.registered(n as ts.Expression);
      return !fn || inside(fn, "now");
    }
    if (when === "now") {
      const adapter = this.adapterCall(n);
      // (An `updateOne` that threw on a missing row read it: after a delete, it undid both.)
      if (adapter) return (/^find/.test(adapter.op) || (model === undefined && adapter.op === "updateOne" && this.updateThrew)) && (model === undefined || adapter.model === undefined || adapter.model === model);
      const method = this.clientMethod(n);
      if (method !== undefined) return model === undefined || model === "user" || method === "getAuth" || method === "getHeaders";
    }
    const run = this.runs(n);
    if (run) {
      const part = this.componentPath(run.ref);
      if (part) return (run.later || when === "now") && this.reaches(part) && !this.adapterRef(run.ref); // a function the app added to Better Auth's component
      const fn = this.registered(run.ref);
      return fn ? inside(fn, run.later ? "now" : when) : run.later || when === "now";
    }
    const fn = this.a.writtenFn(n.expression);
    return !!fn && inside(fn, when);
  }
  /** Where the app runs a function: its calls, its references (`ids.map(drop)`), and those by `internal.x.y` (`later`: scheduled, or handed on). */
  private usesOf(fn: FnNode): ReadonlyArray<{ node: ts.Node; later: boolean }> {
    if (!this.uses) {
      const uses = new Map<ts.Node, Array<{ node: ts.Node; later: boolean }>>();
      const add = (to: FnNode | undefined, node: ts.Node, later: boolean) => void (to && uses.set(to, [...(uses.get(to) ?? []), { node, later }]));
      const visit = (n: ts.Node): void => {
        if (ts.isImportDeclaration(n) || ts.isExportDeclaration(n) || isTypeOnly(n)) return;
        if (ts.isCallExpression(n)) {
          const run = this.runs(n);
          if (run) add(this.registered(run.ref), n, run.later);
          else add(this.a.writtenFn(n.expression), n, false);
        } else if ((ts.isIdentifier(n) && this.isUse(n)) || ts.isPropertyAccessExpression(n)) {
          const p = n.parent;
          const part = (ts.isPropertyAccessExpression(p) && (p.expression === n || p.name === n)) || (ts.isCallExpression(p) && (p.expression === n || this.runs(p)?.ref === n));
          // A handler given to its builder is the function itself.
          if (!part && !(ts.isPropertyAssignment(p) && nameOf(p) === "handler") && !ts.isVariableDeclaration(p)) {
            const path = this.functionPath(n);
            if (path && path.length > 1) add(this.registered(n), n, true);
            else add(this.a.writtenFn(n), n, false);
          }
        }
        ts.forEachChild(n, visit);
      };
      for (const sf of this.sources) visit(sf);
      this.uses = uses;
    }
    return this.uses.get(fn) ?? [];
  }
  private uses: Map<ts.Node, Array<{ node: ts.Node; later: boolean }>> | undefined;
  /** `statement`: in a mutation, the statement the command replaces. */
  private editWrite(c: AdapterCall, op: AuthCommandOp, where: readonly Clause[], data: ts.Expression | undefined, statement: ts.ExpressionStatement | undefined): void {
    const w = propOf(c.args!, "where");
    this.converted.add(c.call);
    this.edit(c.call, (rw) => {
      const range = (n: ts.Node) => [n.getStart(rw.sf), n.end] as const;
      for (const x of where) if (x.field.text === "_id") rw.e.replace(x.field.getStart(rw.sf), x.field.end, '"id"');
      const args: Parts = [];
      for (const n of [op === "create" ? undefined : w, data]) if (n) args.push(...(args.length ? [", "] : []), range(n));
      if (statement) {
        const start = statement.getStart(rw.sf);
        const indent = /(?:^|\n)([ \t]*)$/.exec(rw.sf.text.slice(0, start));
        const todo = "TODO(ember): onComplete, if the app must know how it ended: this runs after the mutation commits.";
        // With code before it on its line, a line comment would take what follows the statement too.
        const note = indent ? `// ${todo}\n${indent[1]}` : `/* ${todo} */ `;
        rw.e.rearrange(start, c.call.end, [note, `${this.compat(rw, "authCommands")}(`, range(c.ctx), `, "${c.model}").${op}(`, ...args, ")"]);
        if (statement.expression.end > c.call.end) rw.e.delete(c.call.end, statement.expression.end);
      } else {
        const helper = ({ create: "authCreate", update: "authUpdateOne", delete: "authDeleteOne", deleteMany: "authDeleteMany" } as const)[op];
        rw.e.rearrange(c.call.getStart(rw.sf), c.call.end, [`${this.compat(rw, helper)}(`, range(c.ctx), `, "${c.model}", `, ...args, ")"]);
      }
      rw.count(statement ? "adapter writes → ctx.authCommands" : "adapter writes in an action → ctx.authAdmin");
    });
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
      if (operator === null || connector === null) return "a clause of its `where` has an operator that is not a literal";
      if (mode !== undefined) return "a clause of its `where` has a `mode`, which Ember's `where` does not take (it compares text exactly)";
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
    if (new Set(where.map((w) => w.name)).size !== where.length) return "its `where` names a field twice";
    if (!where.some((w) => PLACED[model]!.includes(w.name))) {
      return `it reads \`${model}\` rows of every organization, or by a value another organization's row may have (its \`where\` has no ${PLACED[model]!.map((f) => `\`${f === "id" ? "_id" : f}\``).join(" or ")}), and a shard holds only its own organization's: it cannot say that no such row exists`;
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
    this.converted.add(c.call);
    this.edit(c.call, (rw) => {
      const range = (n: ts.Node) => [n.getStart(rw.sf), n.end] as const;
      const fields = (list: readonly Clause[]): Parts => (list.length ? ["{ ", ...list.flatMap((w, i): Parts => [`${i ? ", " : ""}${w.name}: `, range(w.value)]), " }"] : ["{}"]);
      const parts: Parts = [`${this.compat(rw, c.op === "findOne" ? "authCopyFindOne" : "authCopyFindPage")}(`, range(c.ctx), `, "${model}", `, ...fields(eq)];
      if (rest.length || page) parts.push(", ", ...fields(rest));
      if (page) parts.push(", ", range(page));
      rw.e.rearrange(c.call.getStart(rw.sf), c.call.end, [...parts, ")"]);
      rw.count(`adapter.${c.op} → the shard's copy (authCompat.ts)`);
    });
    const declared = automatic ? "" : `. It needs the index \`${index}\`, declared in ember/auth.config.ts (\`ember.replicate.${model}.indexes\`): it is there from the start in a new environment, but in a shard that already had rows the read throws \`IndexNotReady\` while the index is being built`;
    const role = where.some((w) => w.name === "role") ? ". As in Convex, `role` equals the whole text: a member with several roles has them comma-separated (`admin,owner`) and does not match one of them" : "";
    const shard = model === "user" ? "an organization the user is in" : "that organization";
    const unknown = byId && !where.some((w) => w.name === "organizationId") && model !== "organization" ? ", and for an id it does not have (a deleted one included: it cannot tell)" : "";
    this.find(c.call, "review", "auth-read", `\`${this.label(c)}\` became a read of the shard's copy (\`auth:${model}\`, index \`${index}\`): run it in the shard of ${shard}. In any other, \`global:main\` included, it throws (\`WrongShard\`, or \`Unavailable\` until the first copy arrives)${unknown}, instead of answering that there is no such row. The copy follows Better Auth's write by moments, leaves out secret and empty fields (\`null\` in Convex reads as \`undefined\`)${c.op === "findMany" ? ", and lists rows in the order they reached the shard" : ""}; \`_id\` is still the Better Auth id${c.op === "findOne" ? this.several(model, where) : ""}${declared}${role}`);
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

  /** What `paginationOpts` has besides `numItems` and `cursor`: another limit, or a spread that may give either. */
  private pageExtra(page: ts.ObjectLiteralExpression): string | undefined {
    const p = page.properties.find((x) => !["numItems", "cursor"].includes(keyOf(x.name) ?? ""));
    return p && `\`${keyOf(p.name) ?? norm(p, 40)}\``;
  }
  /** A read in an action → `ctx.authAdmin`; the reason when it cannot be shown to be the same. */
  private actionRead(c: AdapterCall, args: ts.ObjectLiteralExpression, model: string): string | undefined {
    if (!Object.hasOwn(AUTH_READ_MODELS, model)) return `\`ctx.authAdmin\` has no model \`${model}\``;
    for (const k of ["select", "sortBy", "offset", "join"]) if (propOf(args, k)) return `its \`${k}\` is left to you (\`ctx.authAdmin\` has options for it, with a form of their own)`;
    const where = this.clauses(args);
    if (typeof where === "string") return where;
    if (where.some((x) => !x.eq || skipOuter(x.value).kind === ts.SyntaxKind.NullKeyword)) return "its `where` has more than equalities, which the component's own adapter and Ember's SQL one may answer differently";
    if (new Set(where.map((x) => x.name)).size !== where.length) return "its `where` names a field twice";
    const secret = where.find((x) => SECRET[model]?.includes(x.name));
    if (secret) return `its \`where\` names \`${secret.name}\`, a secret no read of \`ctx.authAdmin\` takes or answers`;
    if (!where.length && c.op === "findOne") return "it has no `where`";
    let items: ts.Expression | undefined;
    if (c.op === "findMany") {
      if (!DATED.has(model)) return `\`${model}\` has no order to page by`;
      const page = propOf(args, "paginationOpts");
      const o = page && skipOuter(page);
      const cursor = o && ts.isObjectLiteralExpression(o) ? propOf(o, "cursor") : undefined;
      const more = o && ts.isObjectLiteralExpression(o) ? this.pageExtra(o) : undefined;
      if (more) return `its page has ${more}, which \`ctx.authAdmin\` has no counterpart for: it takes \`limit\`, \`offset\` and \`sortBy\``;
      items = o && ts.isObjectLiteralExpression(o) ? propOf(o, "numItems") : undefined;
      if (!cursor || skipOuter(cursor).kind !== ts.SyntaxKind.NullKeyword || !items) return "it pages with a cursor, and `ctx.authAdmin` pages with `offset` and `sortBy`";
      const count = skipOuter(items);
      if (ts.isNumericLiteral(count) && Number(count.text) > 999) return `it reads ${count.text} rows at once, and \`ctx.authAdmin\` answers at most 1000: page through them`;
    }
    const w = propOf(args, "where");
    this.converted.add(c.call);
    this.edit(c.call, (rw) => {
      const range = (n: ts.Node) => [n.getStart(rw.sf), n.end] as const;
      for (const x of where) if (x.field.text === "_id") rw.e.replace(x.field.getStart(rw.sf), x.field.end, '"id"');
      const parts: Parts = [`${this.compat(rw, c.op === "findOne" ? "authFindOne" : "authFindPage")}(`, range(c.ctx), `, "${model}", `, w ? range(w) : "[]"];
      if (items) parts.push(", ", range(items));
      rw.e.rearrange(c.call.getStart(rw.sf), c.call.end, [...parts, ")"]);
      rw.count(`adapter.${c.op} in an action → ctx.authAdmin`);
    });
    this.find(c.call, "review", "auth-read", `\`${this.label(c)}\` became \`ctx.authAdmin.${model}.${c.op}\`: it reads with the authority of the shard the action runs in: \`global:main\`, where a converted function runs by default, reads any row; in an organization's shard it throws (\`WrongShard\`) unless it can answer from that organization's rows. It never answers a secret field${items && !ts.isNumericLiteral(skipOuter(items)) ? ". It takes at most 999 rows a call and throws for more" : ""}${c.op === "findOne" ? this.several(model, where) : ""}`);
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
    if (!plainModule(this.all, file!, this.read, null)) return comp;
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
    return this.followed.has(n) || (ts.isPropertyAccessExpression(n) && this.adapterRef(n) !== undefined) || this.clients.some((c) => c.call.arguments[0] === n);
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
    const left = (id: ts.Identifier) => {
      const s = this.a.symbolOf(id);
      return !!s && rw.refsOutside(s);
    };
    const used = names.filter(({ id }) => {
      const s = this.a.symbolOf(id);
      return left(id) || (!!s && this.thrown.has(s));
    });
    rw.count("imports of Convex components removed");
    if (!used.length) return [];
    const type = (n: { id: ts.Identifier; type: boolean }) => this.onlyType(n.id);
    this.find(d, "manual", gone === "package" || gone === "auth-config" || gone === this.local ? "auth-import" : "component-import", `${used.map((n) => `\`${n.id.text}\``).join(", ")} (${spec}): ${this.importTarget(gone, used.map((n) => n.id.text))}. ${used.some((n) => !type(n)) ? "Until then the name stands for a value that throws when used (notConverted.ts)" : "Until then the type is `unknown`"}`);
    return used.filter((n) => left(n.id)).map((n) => (type(n) ? `type ${n.id.text} = unknown;` : `const ${n.id.text} = ${this.stub(rw, n.id.text)};`));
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
