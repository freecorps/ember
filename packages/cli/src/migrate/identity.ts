// What an app reads of `ctx.auth.getUserIdentity()` (`ember migrate convex`). Convex puts every claim of the token on the
// identity (`identity.email`, `identity.banned`); Ember's is `{ subject, issuer?, claims? }`, so there the rest is
// `undefined`, and a check that denies on a claim (`if (identity.banned) throw`) lets everyone in, in silence.

import ts from "typescript";
import { isFnNode, norm, outerOf, paramsOf, skipOuter, usesArguments, type Analysis, type FnNode } from "./analyze.ts";
import { classesOf } from "./classes.ts";
import { isOwn, isTest } from "./references.ts";
import { argumentAt, isAssigned, isRealAuth, isWritten } from "./real-ctx.ts";

export interface IdentityUse {
  /** Where: the member read, or what the identity is handed to. */
  node: ts.Node;
  /** The member read; none: the whole identity goes where it is not followed. */
  field?: string;
  /** Its value decides something: `if (who.banned)`, `who.role === "admin" ? … : …`. */
  tested?: boolean;
  /** It is `getUserIdentity` itself: what it answers is not followed. */
  taken?: boolean;
}

/** The claims every token of Ember has (`SessionClaims` of `@freecorps/ember-auth`). */
const IN_TOKEN = new Set(["sid", "email", "name", "emailVerified"]);
/**
 * Of those, the ones that Convex has under the same name. Every credential of Ember has them from the user's row: a JWT, a
 * session token, a session cookie and its cache (`definePayload` and `sessionIdentity` of `@freecorps/ember-auth`).
 */
const SAME_CLAIM: readonly string[] = ["email", "name", "emailVerified"];
/** Those Ember sets itself or drops from what `ember.claims` returns (`REGISTERED_CLAIMS` there). */
const RESERVED = new Set(["iss", "sub", "aud", "exp", "nbf", "iat", "jti"]);

/** How a claim is read in Ember. */
export const claimRead = (field: string): string => (field === "tokenIdentifier" ? "`${identity.issuer}|${identity.subject}`" : /^[A-Za-z_$][\w$]*$/.test(field) ? `identity.claims?.${field}` : `identity.claims?.[${JSON.stringify(field)}]`);

/** What to do about a claim that decides something. */
export function claimAdvice(field: string): string {
  const read = claimRead(field);
  if (field === "tokenIdentifier") return `use ${read}`;
  if (IN_TOKEN.has(field)) return `read it as \`${read}\` (Ember's tokens have it already)`;
  if (field === "org") return `read it as \`${read}\` (Ember's tokens have the active organization there with Better Auth's \`organization()\` plugin)`;
  if (RESERVED.has(field)) return `an Ember identity has no \`${field}\`, and \`ember.claims\` cannot add that name: check something else, or return the value from \`ember.claims\` in ember/auth.config.ts under another name`;
  return `add \`${field}\` to what \`ember.claims\` returns in ember/auth.config.ts, then read it as \`${read}\`. Only a JWT has it, not a session cookie or a session token, so refuse when it is missing`;
}

/**
 * The claims of `SAME_CLAIM` that the `ember.claims` of an `ember/auth.config.ts` may return: in a JWT they are the app's, not
 * the user's row's. All of them, unless what `defineAuth` is given, its `ember` and what `claims` returns are written out there.
 */
export function replacedClaims(config: string): string[] {
  const sf = ts.createSourceFile("auth.config.ts", config, ts.ScriptTarget.Latest, true);
  const names = new Set<string>();
  const keepAll = () => SAME_CLAIM.forEach((c) => names.add(c));
  /** The members of an object literal by name; undefined: one of them may be any. */
  const members = (e: ts.Node | undefined): Map<string, ts.ObjectLiteralElementLike> | undefined => {
    const o = e && ts.isExpression(e) ? skipOuter(e) : undefined;
    if (!o || !ts.isObjectLiteralExpression(o) || !o.properties.every((p) => p.name && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)))) return undefined;
    return new Map(o.properties.map((p) => [(p.name as ts.Identifier).text, p]));
  };
  /** What a function answers, each time. */
  const answers = (fn: FnNode): Array<ts.Expression | undefined> => {
    if (!fn.body || !ts.isBlock(fn.body)) return [fn.body];
    const out: Array<ts.Expression | undefined> = [];
    const visit = (n: ts.Node): void => {
      if (ts.isReturnStatement(n)) out.push(n.expression);
      if (!isFnNode(n)) ts.forEachChild(n, visit);
    };
    visit(fn.body);
    return out;
  };
  const read = (options: ts.Expression | undefined): void => {
    const own = members(options);
    const ember = own?.get("ember");
    if (own && !ember) return;
    const settings = ember && ts.isPropertyAssignment(ember) ? members(ember.initializer) : undefined;
    const claims = settings?.get("claims");
    if (settings && !claims) return;
    const fn = claims && (ts.isMethodDeclaration(claims) ? claims : ts.isPropertyAssignment(claims) ? skipOuter(claims.initializer) : undefined);
    const returned = fn && isFnNode(fn) ? answers(fn).map(members) : [undefined];
    for (const r of returned) for (const c of r ? r.keys() : SAME_CLAIM) names.add(c);
  };
  let made = false;
  const find = (n: ts.Node): void => {
    if (ts.isCallExpression(n) && n.expression.getText(sf) === "defineAuth") {
      made = true;
      const given = n.arguments[0] && skipOuter(n.arguments[0]);
      if (given && isFnNode(given)) answers(given).forEach(read);
      else read(given);
    }
    ts.forEachChild(n, find);
  };
  find(sf);
  if (!made) keepAll();
  return SAME_CLAIM.filter((c) => names.has(c));
}

/** What a value is: who asks, `null` or `undefined`, or an object literal without members. Anything else: undefined. */
type What = "identity" | "nothing" | "empty";
/** What one of several values is: `(await ctx.auth.getUserIdentity()) ?? {}` is an identity, and all its uses are followed as one's. */
const oneOf = (xs: ReadonlyArray<What | undefined>): What | undefined => (xs.includes(undefined) ? undefined : (["identity", "empty"] as const).find((x) => xs.includes(x)) ?? "nothing");

/** Whether a value is what `getUserIdentity()` answered (or nothing), whatever way it comes: never an object of the app's. */
const isIdentity = (a: Analysis, e: ts.Expression): boolean => whatIs(a, e, new Set()) !== undefined;
function whatIs(a: Analysis, e: ts.Expression, seen: Set<ts.Node>): What | undefined {
  const x = skipOuter(e);
  const of = (y: ts.Expression) => whatIs(a, y, seen);
  if (ts.isAwaitExpression(x)) return of(x.expression);
  // (Not of a `ctx` the app made: `need({ ...ctx, auth: { getUserIdentity: … } })`.)
  if (isIdentityCall(x)) return isRealAuth(a, (skipOuter(x.expression) as WhoAsks).expression) ? "identity" : undefined;
  if (x.kind === ts.SyntaxKind.NullKeyword || (ts.isIdentifier(x) && x.text === "undefined")) return "nothing";
  if (ts.isObjectLiteralExpression(x)) return x.properties.length ? undefined : "empty";
  if (seen.has(x) || seen.size > 40) return undefined;
  seen.add(x);
  if (ts.isConditionalExpression(x)) return oneOf([of(x.whenTrue), of(x.whenFalse)]);
  if (ts.isBinaryExpression(x)) {
    const op = x.operatorToken.kind;
    if (op === ts.SyntaxKind.AmpersandAmpersandToken) return of(x.right);
    return op === ts.SyntaxKind.QuestionQuestionToken || op === ts.SyntaxKind.BarBarToken ? oneOf([of(x.left), of(x.right)]) : undefined;
  }
  if (ts.isCallExpression(x)) {
    const fns = calledBy(a, x.expression);
    return fns?.every((f) => !f.asteriskToken) ? named(oneOf(fns.flatMap((f) => a.returnsOf(f).map((r) => (r ? of(r) : "nothing"))))) : undefined;
  }
  const d = ts.isIdentifier(x) ? a.symbolOf(x)?.declarations : undefined;
  return d?.length === 1 ? whatIsNamed(a, d[0]!, seen) : undefined;
}
/** (An object without members that has a name may be filled later: `const guest: any = {}; guest.email = …`.) */
const named = (w: What | undefined): What | undefined => (w === "empty" ? undefined : w);
/** The same of what a `const` or a parameter is given. */
function whatIsNamed(a: Analysis, d: ts.Node, seen = new Set<ts.Node>()): What | undefined {
  if (ts.isVariableDeclaration(d)) return d.initializer && isConstant(d) ? named(whatIs(a, d.initializer, seen)) : undefined;
  if (ts.isBindingElement(d)) {
    const given = d.dotDotDotToken || d.initializer ? undefined : itemOf(a, d);
    return given && named(whatIs(a, given, seen));
  }
  if (!ts.isParameter(d) || d.dotDotDotToken || d.initializer || !isFnNode(d.parent)) return undefined;
  const i = paramsOf(d.parent).indexOf(d);
  const ends = a.callers.records.ends(d.parent);
  // (A parameter is a variable: `who = other`.)
  if (!ends.length || !classesOf(a).isSeen(d.parent) || (ts.isIdentifier(d.name) && isAssigned(a, d.parent, d.name))) return undefined;
  return named(
    oneOf(
      ends.map(({ at, call }) => {
        const given = call ? argumentAt(at, i) : undefined;
        return given && whatIs(a, given, seen);
      }),
    ),
  );
}
const isConstant = (d: ts.VariableDeclaration): boolean => ts.isVariableDeclarationList(d.parent) && !!(d.parent.flags & ts.NodeFlags.Const);
/** `const [who] = await Promise.all([ctx.auth.getUserIdentity(), …])`, `const [who] = [await …]`: what the list has there. */
function itemOf(a: Analysis, d: ts.BindingElement): ts.Expression | undefined {
  const v = d.parent.parent;
  if (!ts.isArrayBindingPattern(d.parent) || !ts.isVariableDeclaration(v) || !v.initializer || !isConstant(v)) return undefined;
  const i = d.parent.elements.indexOf(d);
  let x = skipOuter(v.initializer);
  if (ts.isAwaitExpression(x)) x = skipOuter(x.expression);
  if (ts.isCallExpression(x) && promiseStatic(a, x) === "all" && x.arguments[0]) x = skipOuter(x.arguments[0]);
  return ts.isArrayLiteralExpression(x) && !x.elements.slice(0, i + 1).some(ts.isSpreadElement) ? x.elements[i] : undefined;
}
/** `Promise.all(…)` → `all`. */
const promiseStatic = (a: Analysis, c: ts.CallExpression): string | undefined => {
  const f = skipOuter(c.expression);
  return ts.isPropertyAccessExpression(f) && ts.isIdentifier(f.expression) && f.expression.text === "Promise" && !a.inProjectDecl(f.expression) ? f.name.text : undefined;
};
/** Every function a call may run, each of the app: none of a name that is written to, nor a method that may be another's (classes.ts). */
function calledBy(a: Analysis, callee: ts.Expression): readonly FnNode[] | undefined {
  const fns = a.callers.records.calledAt(callee);
  if (fns) return fns;
  const m = classesOf(a).methodAt(callee);
  return m && [m];
}
/**
 * Whether the codemod writes a read of a claim as Ember's: `who.email` → `who.claims?.email`, `const { email } = who` →
 * `const { claims: { email } = {} } = who`. The value is the identity and nothing else, the claim is the same, and all that is
 * done with the identity, under any of its names, is to read a member by name or to ask whether there is one: what is written
 * to it, or by what it is handed to, would be under the name it had.
 */
export function movesClaim(a: Analysis, u: IdentityUse): boolean {
  const n = u.node;
  if (u.field === undefined || !SAME_CLAIM.includes(u.field) || a.replacedClaims.has(u.field)) return false;
  if (!identitiesOf(a).named.has(n) || tellsNull(a, n)) return false;
  if (ts.isPropertyAccessExpression(n) || ts.isElementAccessExpression(n)) return isIdentity(a, n.expression);
  if (!ts.isBindingElement(n) || (n.initializer && (acts(n.initializer) || isFnNode(skipOuter(n.initializer))))) return false;
  return ts.isObjectBindingPattern(n.parent) && !n.parent.elements.some((x) => (x.propertyName ?? x.name).getText() === "claims") && whatIsNamed(a, n.parent.parent) !== undefined;
}

/** The item about the claims that moved, one for the app. */
export function claimsItem(a: Analysis): void {
  const u = [...usesOfIdentities(a).values()].find((x) => movesClaim(a, x));
  if (u) a.find(u.node, "review", "identity-claims", `\`${u.field}\` of an identity is read as \`${claimRead(u.field!)}\`, and so are \`email\`, \`name\` and \`emailVerified\` wherever the identity is only read: every Ember token has the user's. Do not return one of the three from \`ember.claims\` in ember/auth.config.ts: a JWT would then have the app's value, and a session the user's`);
}

/**
 * What reads an identity in code of the app that was not converted: a module beside the functions directory with nothing of
 * Convex's in it (`async (ctx: any) => …`, outside.ts), also one of another package of the workspace. One item for each module;
 * of one that has its types only, one for each function that gets a `ctx`.
 */
export function unconvertedItems(a: Analysis): void {
  const isBeside = (sf: ts.SourceFile) => a.rel(sf.fileName).startsWith("../") && !/\/node_modules\//.test(sf.fileName);
  const why = "What it reads of an identity besides `subject` and `issuer` is `undefined` in Ember, where the other claims are in `claims`, so a check of one may let everyone through";
  for (const sf of a.program.getSourceFiles()) {
    if (a.files.has(sf.fileName) || !isOwn(sf) || !isBeside(sf) || isTest(a.program, sf) || !sf.text.includes("getUserIdentity")) continue;
    const at: ts.Node[] = [];
    const visit = (n: ts.Node): void => {
      if (isIdentityCall(n) ? followIdentity(a, n).uses.some((u) => u.field !== "subject" && u.field !== "issuer") : isTaken(n)) at.push(n);
      ts.forEachChild(n, visit);
    };
    visit(sf);
    if (at.length) a.find(at[0]!, "manual", "outside-identity", `\`${norm(at[0]!, 60)}\` (${at.length === 1 ? "line" : "lines"} ${[...new Set(at.map((n) => a.line(n)))].join(", ")}): this module is outside the functions folder and was not converted, since it imports nothing of Convex's. ${why}. Give its \`ctx\` its type from \`_generated/server\` and run the codemod again, or port it by hand`);
  }
  const said = new Set<ts.Node>();
  const isCtx = (e: ts.Expression): boolean => {
    const t = a.checker.getTypeAtLocation(e);
    return !!(t.flags & ts.TypeFlags.Any) || ["auth", "getUserIdentity"].some((m) => t.getProperty(m));
  };
  const visit = (n: ts.Node): void => {
    if (ts.isCallExpression(n) && n.arguments.length) {
      const c = skipOuter(n.expression);
      const d = a.declOf(ts.isPropertyAccessExpression(c) ? c.name : c);
      const sf = d?.getSourceFile();
      if (d && sf?.isDeclarationFile && !said.has(d) && isBeside(sf) && n.arguments.some((x) => isCtx(ts.isSpreadElement(x) ? x.expression : x))) {
        said.add(d);
        a.find(n, "manual", "outside-identity", `\`${norm(n, 60)}\`: only the types of \`${norm(c, 40)}\` are here (${a.where(d)}), so what it does with a \`ctx\` is not known, and it was not converted. ${why}. Port what it asks of the \`ctx\` by hand`);
      }
    }
    ts.forEachChild(n, visit);
  };
  for (const sf of a.program.getSourceFiles()) if (a.files.has(sf.fileName)) visit(sf);
}

/** `….getUserIdentity`, `…["getUserIdentity"]` */
type WhoAsks = ts.PropertyAccessExpression | ts.ElementAccessExpression;
const isWhoAsks = (n: ts.Node): n is WhoAsks => (ts.isPropertyAccessExpression(n) ? n.name.text : ts.isElementAccessExpression(n) && ts.isStringLiteralLike(n.argumentExpression) ? n.argumentExpression.text : undefined) === "getUserIdentity";
/** Whether `n` calls `….auth.getUserIdentity()`, or `auth.getUserIdentity()`. */
export const isIdentityCall = (n: ts.Node): n is ts.CallExpression => ts.isCallExpression(n) && isWhoAsks(skipOuter(n.expression));
/** `getUserIdentity` itself, taken and not called: `const { getUserIdentity } = ctx.auth`. */
function isTaken(n: ts.Node): boolean {
  if (ts.isBindingElement(n)) return (n.propertyName ?? n.name).getText() === "getUserIdentity" && ts.isObjectBindingPattern(n.parent);
  if (!isWhoAsks(n)) return false;
  const x = outerOf(n);
  return !isWritten(x) && !isPresence(x.parent, x) && !(ts.isCallExpression(x.parent) && x.parent.expression === x);
}

/** What is done with the identity a call answers, through constants, parameters and functions of the app that return it (those `within`). */
export const identityUses = (a: Analysis, call: ts.Node, within?: (n: ts.Node) => boolean): IdentityUse[] => followIdentity(a, call, within).uses;
/** The same, and whether these are all, each a read of a member by its name. */
function followIdentity(a: Analysis, call: ts.Node, within: (n: ts.Node) => boolean = () => true): { uses: IdentityUse[]; named: boolean } {
  const out = new Map<ts.Node, IdentityUse>();
  const seen = new Map<ts.Node, Set<string>>();
  let all = true;
  const add = (node: ts.Node, field?: string, value?: ts.Node) => {
    out.set(node, { node, ...(field === undefined ? {} : { field, tested: !!value && isTested(a, value) }) });
    const x = outerOf(node);
    // (Not `who.email = …`, nor a method on it, which has it as `this`.)
    all &&= field !== undefined && (ts.isBindingElement(node) || ((ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) && !isWritten(x) && !(ts.isCallExpression(x.parent) && x.parent.expression === x)));
  };
  /** It is read there: of a copy (`{ ...who, desk }`), not a member that is the copy's own. */
  const read = (node: ts.Node, field: string, own: Own) => (own?.has(field) ? undefined : add(node, field, node));
  const pattern = (p: ts.BindingPattern, path: Path, own: Own): void => {
    const [key, ...rest] = path;
    if (ts.isArrayBindingPattern(p)) {
      if (key === undefined) return add(p);
      const i = Number(key);
      const x = p.elements.find((y, n) => ts.isBindingElement(y) && (n === i || (n < i && y.dotDotDotToken)));
      if (x && ts.isBindingElement(x)) name(x.name, x.dotDotDotToken ? [String(i - p.elements.indexOf(x)), ...rest] : rest, own);
      return;
    }
    let taken = false;
    for (const x of p.elements) {
      const n = x.propertyName ?? x.name;
      const text = !x.dotDotDotToken && (ts.isIdentifier(n) || ts.isStringLiteral(n)) ? n.text : undefined;
      if (key === undefined) text === undefined ? add(x) : read(x, text, own);
      else if (text === key) {
        taken = true;
        name(x.name, rest, own);
      } else if (x.dotDotDotToken) taken || name(x.name, path, own);
      else if (text === undefined) add(x);
    }
  };
  const name = (n: ts.BindingName, path: Path, own: Own): void => (ts.isIdentifier(n) ? usesIn(a, n).forEach((u) => follow(u, path, own)) : pattern(n, path, own));
  /** From `value`, that has the identity at `path`; none: that is it, or a copy of it with members of its `own`. */
  const follow = (value: ts.Node, path: Path = [], own?: Own): void => {
    const [key, ...rest] = path;
    const id = [...path, "", ...(own ?? [])].join("\n");
    if (seen.get(value)?.has(id)) return;
    seen.set(value, (seen.get(value) ?? new Set()).add(id));
    if (key !== undefined || own) all = false;
    const x = outerOf(value);
    const p = x.parent;
    const on = (n: ts.Node) => follow(n, path, own);
    if (isWritten(x)) return void (all = false);
    if (ts.isAwaitExpression(p)) return on(p);
    if ((ts.isPropertyAccessExpression(p) || ts.isElementAccessExpression(p)) && p.expression === x) {
      const text = ts.isPropertyAccessExpression(p) ? p.name.text : ts.isStringLiteralLike(p.argumentExpression) || ts.isNumericLiteral(p.argumentExpression) ? p.argumentExpression.text : undefined;
      const called = ts.isCallExpression(outerOf(p).parent) && (outerOf(p).parent as ts.CallExpression).expression === outerOf(p) ? (outerOf(p).parent as ts.CallExpression) : undefined;
      // `ctx.auth.getUserIdentity().then((who) => …)`
      if (called && key === undefined && (text === "then" || text === "catch" || text === "finally")) {
        all = false;
        if (text !== "then" || !called.arguments[0]) return on(called);
        return given(called.arguments[0], 0, called, path, own);
      }
      if (text === undefined) return add(p);
      // (`who.desk = 1` reads nothing.)
      const set = outerOf(p).parent;
      if (key === undefined && ts.isBinaryExpression(set) && set.left === outerOf(p) && set.operatorToken.kind === ts.SyntaxKind.EqualsToken) return void (all = false);
      if (key === undefined) return read(p, text, own);
      if (text === key) return isWritten(outerOf(p)) ? undefined : follow(p, rest, own);
      // (A method of the object, or of a list, has it all.)
      return called ? add(called) : undefined;
    }
    if (ts.isVariableDeclaration(p) && p.initializer === x) return name(p.name, path, own);
    // `"banned" in who`: it reads that claim.
    if (key === undefined && ts.isBinaryExpression(p) && p.operatorToken.kind === ts.SyntaxKind.InKeyword && p.right === x) return add(p, ts.isStringLiteralLike(skipOuter(p.left)) ? (skipOuter(p.left) as ts.StringLiteralLike).text : undefined, p);
    if (isPresence(p, x)) return;
    if (ts.isBinaryExpression(p)) {
      const op = p.operatorToken.kind;
      if (op === ts.SyntaxKind.AmpersandAmpersandToken || op === ts.SyntaxKind.BarBarToken || op === ts.SyntaxKind.QuestionQuestionToken) return op === ts.SyntaxKind.AmpersandAmpersandToken && p.left === x ? undefined : on(p);
      if (op === ts.SyntaxKind.CommaToken) return p.right === x ? on(p) : undefined;
      if (GIVES.has(op) && p.right === x && ts.isIdentifier(p.left)) {
        const d = a.symbolOf(p.left)?.declarations?.[0];
        const local = !!d && !!enclosing(d);
        all &&= local;
        // (One of the module may be read in another.)
        if (!d || (!local && (a.references.exposed(d) || a.references.of(d).some((u) => u.getSourceFile() !== d.getSourceFile())))) add(p);
        usesIn(a, p.left).forEach(on);
        return on(p);
      }
    }
    if (ts.isConditionalExpression(p)) return on(p);
    // `{ who }`, `{ by: who }`, `{ ...who, desk: 1 }`, `[who]`
    if (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p) || ts.isSpreadAssignment(p)) {
      const o = p.parent;
      const after = o.properties.slice(o.properties.indexOf(p) + 1).flatMap((m) => (m.name && (ts.isIdentifier(m.name) || ts.isStringLiteral(m.name)) ? [m.name.text] : []));
      const at = ts.isSpreadAssignment(p) ? undefined : ts.isIdentifier(p.name) || ts.isStringLiteral(p.name) || ts.isNumericLiteral(p.name) ? p.name.text : null;
      // (Its own functions have it as `this`.)
      if (at === null || o.properties.some((m) => ts.isMethodDeclaration(m) || ts.isAccessor(m) || (ts.isPropertyAssignment(m) && ts.isFunctionExpression(skipOuter(m.initializer))))) return add(p);
      all = false;
      if (at === undefined && key === undefined) return follow(o, [], new Set([...(own ?? []), ...after]));
      if (after.includes(at ?? key!)) return;
      return follow(o, at === undefined ? path : [at, ...path], own);
    }
    if (ts.isArrayLiteralExpression(p)) {
      const i = p.elements.indexOf(x as ts.Expression);
      return p.elements.slice(0, i).some(ts.isSpreadElement) ? add(p) : listed(p, String(i), path, own);
    }
    const fn = ts.isReturnStatement(p) || (isFnNode(p) && p.body === x) ? enclosing(x) : undefined;
    if (fn) {
      const calls = fn.asteriskToken ? undefined : callsOf(a, fn);
      if (!calls?.all) add(ts.isReturnStatement(p) ? p : x);
      return calls?.some.filter(within).forEach(on);
    }
    if (ts.isCallExpression(p) && p.expression !== x) {
      if (isConsole(a, p.expression)) return;
      // `console.log("read by", JSON.stringify(who))`
      const to = outerOf(p).parent;
      if (p.expression.getText() === "JSON.stringify" && ts.isCallExpression(to) && to.expression !== outerOf(p) && isConsole(a, to.expression)) return void (all = false);
      const how = promiseStatic(a, p);
      if ((how === "all" && key !== undefined) || how === "resolve") return on(p);
      const i = p.arguments.indexOf(x as ts.Expression);
      if (!p.arguments.slice(0, i).some(ts.isSpreadElement)) return given(p.expression, i, p, path, own);
    }
    add(p);
  };
  /** An element of a list: `const [who] = await Promise.all([…])` is as good as a name of its own. */
  const listed = (list: ts.ArrayLiteralExpression, i: string, path: Path, own: Own): void => {
    let y = outerOf(list);
    const call = y.parent;
    if (ts.isCallExpression(call) && call.arguments[0] === y && promiseStatic(a, call) === "all") y = outerOf(call);
    if (ts.isAwaitExpression(y.parent)) y = outerOf(y.parent);
    const v = y.parent;
    const to = ts.isVariableDeclaration(v) && v.initializer === y && ts.isArrayBindingPattern(v.name) ? v.name.elements.slice(0, Number(i) + 1) : [];
    const x = to[Number(i)];
    if (x && ts.isBindingElement(x) && !to.some((z) => ts.isBindingElement(z) && z.dotDotDotToken)) return name(x.name, path, own);
    follow(list, [i, ...path], own);
  };
  /** `callee` is given it as its argument `i`, at `at`. */
  const given = (callee: ts.Expression, i: number, at: ts.Node, path: Path, own: Own): void => {
    const fns = calledBy(a, callee);
    if (!fns) return add(at);
    for (const f of fns) {
      if (usesArguments(f)) add(at);
      const last = paramsOf(f).length - 1;
      const param = paramsOf(f)[Math.min(i, last)];
      if (param?.dotDotDotToken) name(param.name, [String(i - last), ...path], own);
      else if (param && i <= last) name(param.name, path, own);
    }
  };
  follow(call);
  return { uses: [...out.values()], named: all };
}
/** The members from a value to the identity in it. */
type Path = readonly string[];
/** The members that a copy of it was given after. */
type Own = ReadonlySet<string> | undefined;
const GIVES = new Set([ts.SyntaxKind.EqualsToken, ts.SyntaxKind.QuestionQuestionEqualsToken, ts.SyntaxKind.BarBarEqualsToken, ts.SyntaxKind.AmpersandAmpersandEqualsToken]);
/** `console.error(…)`, of the global `console`: it reads what it is given, and writes nothing to it. */
const isConsole = (a: Analysis, callee: ts.Expression): boolean => {
  const c = skipOuter(callee);
  return ts.isPropertyAccessExpression(c) && ts.isIdentifier(c.expression) && c.expression.text === "console" && !a.inProjectDecl(c.expression);
};

interface Identities {
  uses: Map<ts.Node, IdentityUse>;
  /** The uses of an identity that is only read, by names, in all of them. */
  named: Set<ts.Node>;
}
const all = new WeakMap<Analysis, Identities>();
function identitiesOf(a: Analysis): Identities {
  let out = all.get(a);
  if (out) return out;
  const uses = new Map<ts.Node, IdentityUse>();
  const named = new Set<ts.Node>();
  const other = new Set<ts.Node>();
  all.set(a, (out = { uses, named }));
  const visit = (n: ts.Node): void => {
    const got = isIdentityCall(n) ? followIdentity(a, n) : undefined;
    for (const u of got?.uses ?? []) {
      if (!uses.get(u.node)?.tested) uses.set(u.node, u);
      (got!.named ? named : other).add(u.node);
    }
    if (isTaken(n)) uses.set(n, { node: n, taken: true });
    ts.forEachChild(n, visit);
  };
  for (const sf of a.program.getSourceFiles()) if (a.files.has(sf.fileName) && sf.text.includes("getUserIdentity")) visit(sf);
  for (const n of other) named.delete(n);
  return out;
}
/** Those of every call in the app, by where they are. */
export const usesOfIdentities = (a: Analysis): Map<ts.Node, IdentityUse> => identitiesOf(a).uses;

/**
 * Whether code tells a claim that is `null` from one that is not there: `=== null`, `!== undefined`, `typeof`, a default. A row
 * without a name is `null` in Ember's JWT and cookie cache, and has no `name` with a session token (or in a token of Convex's).
 */
function tellsNull(a: Analysis, value: ts.Node): boolean {
  const seen = new Set<ts.Node>();
  const isNothing = (e: ts.Expression): boolean => {
    const x = skipOuter(e);
    return x.kind === ts.SyntaxKind.NullKeyword || (ts.isIdentifier(x) && x.text === "undefined") || ts.isVoidExpression(x);
  };
  const named = (name: ts.BindingName): boolean => ts.isIdentifier(name) && usesIn(a, name).some(visit);
  const visit = (n: ts.Node): boolean => {
    if (seen.has(n)) return false;
    seen.add(n);
    if (ts.isBindingElement(n)) return !!n.initializer || named(n.name);
    const x = outerOf(n);
    const p = x.parent;
    if (ts.isTypeOfExpression(p)) return true;
    if (ts.isBinaryExpression(p)) {
      const op = p.operatorToken.kind;
      if (op === ts.SyntaxKind.EqualsEqualsEqualsToken || op === ts.SyntaxKind.ExclamationEqualsEqualsToken) return isNothing(p.left === x ? p.right : p.left);
      if (op === ts.SyntaxKind.EqualsToken && p.right === x) return ts.isIdentifier(p.left) && usesIn(a, p.left).some(visit);
      const passes = p.right === x ? [ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.AmpersandAmpersandToken] : [ts.SyntaxKind.AmpersandAmpersandToken];
      return passes.includes(op) && visit(p);
    }
    if (ts.isCaseClause(p) || ts.isSwitchStatement(p)) return true;
    if (ts.isVariableDeclaration(p) && p.initializer === x) return named(p.name);
    if (ts.isAwaitExpression(p) || (ts.isConditionalExpression(p) && p.condition !== x)) return visit(p);
    if (ts.isReturnStatement(p) || (isFnNode(p) && p.body === x)) {
      const fn = enclosing(x);
      return !!fn && callsOf(a, fn).some.some(visit);
    }
    if (ts.isCallExpression(p) && p.expression !== x) {
      const fns = calledBy(a, p.expression);
      const i = p.arguments.indexOf(x as ts.Expression);
      // (One of the app that may be another: nothing is known of it.)
      if (!fns) return !!a.functionOf(p.expression);
      return fns.some((f) => {
        const param = paramsOf(f)[i];
        return !!param && (!!param.initializer || named(param.name));
      });
    }
    return false;
  };
  return visit(value);
}

/** Only whether there is one: `!who`, `if (who)`, `who === null`, `typeof who`. */
function isPresence(p: ts.Node, x: ts.Node): boolean {
  if (ts.isPrefixUnaryExpression(p) || ts.isExpressionStatement(p) || ts.isVoidExpression(p) || ts.isTypeOfExpression(p)) return true;
  if (ts.isBinaryExpression(p)) return isComparison(p.operatorToken.kind);
  return isCondition(p, x);
}
const isCondition = (p: ts.Node, x: ts.Node): boolean =>
  ((ts.isIfStatement(p) || ts.isWhileStatement(p) || ts.isDoStatement(p) || ts.isSwitchStatement(p)) && p.expression === x) || ((ts.isConditionalExpression(p) || ts.isForStatement(p)) && p.condition === x) || (ts.isCaseClause(p) && p.expression === x);
const isComparison = (op: ts.SyntaxKind): boolean =>
  [ts.SyntaxKind.EqualsEqualsToken, ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken, ts.SyntaxKind.LessThanToken, ts.SyntaxKind.LessThanEqualsToken, ts.SyntaxKind.GreaterThanToken, ts.SyntaxKind.GreaterThanEqualsToken, ts.SyntaxKind.InKeyword, ts.SyntaxKind.InstanceOfKeyword].includes(op);

/**
 * Whether a value decides something, there or through constants, objects, a callback's answer, and the functions of the app it is
 * given to or that return it. Not where it goes out of sight, nor by what a row is looked up with: the item it has then says
 * what to read instead, and asks for a look.
 */
export function isTested(a: Analysis, value: ts.Node): boolean {
  const seen = new Map<ts.Node, Set<string>>();
  const named = (n: ts.BindingName, path: Path): boolean => {
    if (ts.isIdentifier(n)) return usesIn(a, n).some((u) => visit(u, path));
    const [key, ...rest] = path;
    // (Of a list, or by a computed name: any of them may have it.)
    return n.elements.some((x) => {
      if (!ts.isBindingElement(x)) return false;
      if (x.dotDotDotToken) return named(x.name, path);
      const of = x.propertyName ?? x.name;
      const text = ts.isObjectBindingPattern(n) && (ts.isIdentifier(of) || ts.isStringLiteralLike(of)) ? of.text : undefined;
      return key === undefined || text === undefined || text === key ? named(x.name, rest) : false;
    });
  };
  /** From `n`, that has the value at `path`; none: that is it, or made of it. */
  const visit = (n: ts.Node, path: Path = []): boolean => {
    const id = path.join("\n");
    if (seen.get(n)?.has(id)) return false;
    seen.set(n, (seen.get(n) ?? new Set()).add(id));
    if (ts.isBindingElement(n)) return named(n.name, path);
    const x = outerOf(n);
    const p = x.parent;
    const on = (m: ts.Node, to: Path = path) => visit(m, to);
    if (isCondition(p, x)) return !path.length;
    if (ts.isExpressionStatement(p) || ts.isVoidExpression(p) || ts.isThrowStatement(p)) return false;
    if (ts.isBinaryExpression(p)) {
      const op = p.operatorToken.kind;
      if (op === ts.SyntaxKind.CommaToken && p.left === x) return false;
      if (p.left === x && op === ts.SyntaxKind.AmpersandAmpersandToken) return !path.length;
      // `who.name || ""` only falls back; `who.allowed || deny()` decides.
      if (p.left === x && (op === ts.SyntaxKind.BarBarToken || op === ts.SyntaxKind.QuestionQuestionToken) && acts(p.right)) return true;
      if (GIVES.has(op) && p.right === x) return (ts.isIdentifier(p.left) && named(p.left, path)) || on(p);
      return isComparison(op) && path.length ? false : on(p);
    }
    if (ts.isVariableDeclaration(p) && p.initializer === x) return named(p.name, path);
    if (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) return (ts.isIdentifier(p.name) || ts.isStringLiteralLike(p.name)) && on(p.parent, [p.name.text, ...path]);
    if (ts.isSpreadAssignment(p)) return on(p.parent);
    if (ts.isArrayLiteralExpression(p) || ts.isSpreadElement(p) || ts.isPrefixUnaryExpression(p) || ts.isAwaitExpression(p) || ts.isConditionalExpression(p)) return on(p, ts.isArrayLiteralExpression(p) ? [] : path);
    if (ts.isTemplateSpan(p)) return on(p.parent);
    if (ts.isPropertyAccessExpression(p) || ts.isElementAccessExpression(p)) {
      const [key, ...rest] = path;
      const text = ts.isPropertyAccessExpression(p) ? p.name.text : ts.isStringLiteralLike(p.argumentExpression) ? p.argumentExpression.text : undefined;
      return key === undefined || text === undefined ? on(p) : text === key && on(p, rest);
    }
    if (ts.isReturnStatement(p) || (isFnNode(p) && p.body === x)) {
      const fn = enclosing(x);
      const to = fn && outerOf(fn).parent;
      // `….then((who) => who.email)`, `roles.some((role) => role === who.role)`
      const by = !!to && ts.isCallExpression(to) && to.expression !== outerOf(fn!) && !isLookup(to) && on(to, calledThen(to) ? path : []);
      return by || (!!fn && callsOf(a, fn).some.some((c) => on(c)));
    }
    if (ts.isCallExpression(p) || ts.isNewExpression(p)) {
      // `who.roles.includes("admin")`
      if (p.expression === x) return on(p, []);
      const i = p.arguments!.indexOf(x as ts.Expression);
      if (ts.isCallExpression(p)) {
        if (isConsole(a, p.expression)) return false;
        const fns = calledBy(a, p.expression);
        if (fns)
          return fns.some((f) => {
            const last = paramsOf(f).length - 1;
            const param = paramsOf(f)[Math.min(i, last)];
            return usesArguments(f) || (!!param && (param.dotDotDotToken ? named(param.name, [String(i - last), ...path]) : i <= last && named(param.name, path)));
          });
      }
      // `Boolean(who.banned)`, `await fetch(who.url)`
      return on(p, []);
    }
    return false;
  };
  return visit(value);
}
/** `.withIndex("by_token", (q) => …)`, `.filter((q) => …)` of a query. */
const isLookup = (call: ts.CallExpression): boolean => {
  const c = skipOuter(call.expression);
  return ts.isPropertyAccessExpression(c) && (["withIndex", "withSearchIndex"].includes(c.name.text) || (c.name.text === "filter" && /\.query\b/.test(c.expression.getText())));
};
/** `….then(…)`: it answers what its function does. */
const calledThen = (call: ts.CallExpression): boolean => {
  const c = skipOuter(call.expression);
  return ts.isPropertyAccessExpression(c) && c.name.text === "then";
};

/** Whether an expression does something besides giving a value. */
function acts(e: ts.Node): boolean {
  if (ts.isCallExpression(e) || ts.isNewExpression(e) || ts.isAwaitExpression(e) || ts.isYieldExpression(e) || ts.isTaggedTemplateExpression(e) || ts.isDeleteExpression(e) || ts.isPostfixUnaryExpression(e)) return true;
  if (ts.isBinaryExpression(e) && e.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && e.operatorToken.kind <= ts.SyntaxKind.LastAssignment) return true;
  return !isFnNode(e) && !!ts.forEachChild(e, (x) => acts(x) || undefined);
}
function enclosing(n: ts.Node): FnNode | undefined {
  let p = n.parent;
  while (p && !isFnNode(p)) p = p.parent;
  return p && isFnNode(p) ? p : undefined;
}
/** The calls of a function of the app, and whether these are `all`. */
function callsOf(a: Analysis, fn: FnNode): { some: ts.CallExpression[]; all: boolean } {
  const ends = a.callers.records.ends(fn);
  const some = ends.flatMap(({ at, call }) => (call && ts.isCallExpression(at.parent) && at.parent.expression === at ? [at.parent] : []));
  // (`x.whoIs()`, of an `x` whose type is not the class: found by no index.)
  const isSeen = classesOf(a).isSeen(fn) && (!(ts.isMethodDeclaration(fn) && ts.isClassLike(fn.parent)) || (ts.isIdentifier(fn.name) && a.references.named(fn.name.text).every((n) => some.some((c) => c.pos <= n.pos && n.end <= c.end))));
  // (One without a name that nothing calls is what the app registers.)
  return { some, all: some.length === ends.length && isSeen && (ends.length > 0 || !!a.declName(fn)) };
}
/** The uses of a local name. */
function usesIn(a: Analysis, name: ts.Identifier): ts.Identifier[] {
  const s = a.symbolOf(name);
  const d = s?.declarations?.[0];
  if (!s || !d) return [];
  const out: ts.Identifier[] = [];
  const visit = (n: ts.Node): void => {
    if (ts.isIdentifier(n) && n.text === name.text && n !== (d as ts.VariableDeclaration).name && a.symbolOf(ts.isShorthandPropertyAssignment(n.parent) ? n.parent : n) === s && !(ts.isBinaryExpression(n.parent) && n.parent.left === n && n.parent.operatorToken.kind === ts.SyntaxKind.EqualsToken)) out.push(n);
    ts.forEachChild(n, visit);
  };
  visit(enclosing(d) ?? d.getSourceFile());
  return out;
}
