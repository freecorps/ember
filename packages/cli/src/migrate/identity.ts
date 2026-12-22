// What an app reads of `ctx.auth.getUserIdentity()` (`ember migrate convex`). Convex puts every claim of the token on the
// identity (`identity.email`, `identity.banned`); Ember's is `{ subject, issuer?, claims? }`, so there the rest is
// `undefined`, and a check that denies on a claim (`if (identity.banned) throw`) lets everyone in, in silence.

import ts from "typescript";
import { isFnNode, outerOf, skipOuter, type Analysis, type FnNode } from "./analyze.ts";

export interface IdentityUse {
  /** Where: the member read, or what the identity is handed to. */
  node: ts.Node;
  /** The member read; none: the whole identity goes where it is not followed. */
  field?: string;
  /** Its value decides something: `if (who.banned)`, `who.role === "admin" ? … : …`. */
  tested?: boolean;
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

/** The claims of `SAME_CLAIM` that the `ember.claims` of an `ember/auth.config.ts` may return: in a JWT they are the app's, not the user's row's. */
export function replacedClaims(config: string): string[] {
  const sf = ts.createSourceFile("auth.config.ts", config, ts.ScriptTarget.Latest, true);
  const names = new Set<string>();
  const read = (value: ts.Node): void => {
    const body = isFnNode(value) ? value.body : undefined;
    const answers: ts.Expression[] = [];
    const visit = (n: ts.Node): void => {
      if (ts.isReturnStatement(n) && n.expression) answers.push(n.expression);
      if (!isFnNode(n)) ts.forEachChild(n, visit);
    };
    if (body && ts.isBlock(body)) visit(body);
    else if (body) answers.push(body as ts.Expression);
    // (What is not written out may be any of them.)
    const keys = answers.map((e) => {
      const o = skipOuter(e);
      return ts.isObjectLiteralExpression(o) ? o.properties.map((x) => (x.name && !ts.isComputedPropertyName(x.name) ? x.name.text : undefined)) : [undefined];
    });
    for (const k of body ? keys.flat() : [undefined]) for (const c of k === undefined ? SAME_CLAIM : [k]) names.add(c);
  };
  const find = (n: ts.Node): void => {
    if ((ts.isPropertyAssignment(n) || ts.isMethodDeclaration(n) || ts.isShorthandPropertyAssignment(n)) && n.name.getText(sf) === "claims") read(ts.isPropertyAssignment(n) ? skipOuter(n.initializer) : n);
    ts.forEachChild(n, find);
  };
  find(sf);
  return SAME_CLAIM.filter((c) => names.has(c));
}

/** Whether a value is what `getUserIdentity()` answered (or nothing), whatever way it comes: never an object of the app's. */
function isIdentity(a: Analysis, e: ts.Expression, seen = new Set<ts.Node>()): boolean {
  const x = skipOuter(e);
  if (ts.isAwaitExpression(x)) return isIdentity(a, x.expression, seen);
  if (isIdentityCall(x)) {
    // (Not a method of that name of the app's own.)
    const d = a.declOf((x.expression as ts.PropertyAccessExpression).name);
    return !d || !a.inProject(d);
  }
  if (x.kind === ts.SyntaxKind.NullKeyword || (ts.isIdentifier(x) && x.text === "undefined") || (ts.isObjectLiteralExpression(x) && !x.properties.length)) return true;
  if (seen.has(x) || seen.size > 40) return false;
  seen.add(x);
  if (ts.isConditionalExpression(x)) return isIdentity(a, x.whenTrue, seen) && isIdentity(a, x.whenFalse, seen);
  if (ts.isBinaryExpression(x)) {
    const op = x.operatorToken.kind;
    if (op === ts.SyntaxKind.AmpersandAmpersandToken) return isIdentity(a, x.right, seen);
    return (op === ts.SyntaxKind.QuestionQuestionToken || op === ts.SyntaxKind.BarBarToken) && isIdentity(a, x.left, seen) && isIdentity(a, x.right, seen);
  }
  if (ts.isCallExpression(x)) {
    const f = a.functionOf(x.expression);
    return !!f && !f.asteriskToken && a.returnsOf(f).every((r) => !r || isIdentity(a, r, seen));
  }
  const d = ts.isIdentifier(x) ? a.symbolOf(x)?.declarations : undefined;
  return d?.length === 1 && isIdentityName(a, d[0]!, seen);
}
/** The same of what a `const` or a parameter is given. */
function isIdentityName(a: Analysis, d: ts.Node, seen = new Set<ts.Node>()): boolean {
  if (ts.isVariableDeclaration(d)) return !!d.initializer && ts.isVariableDeclarationList(d.parent) && !!(d.parent.flags & ts.NodeFlags.Const) && isIdentity(a, d.initializer, seen);
  if (!ts.isParameter(d) || d.dotDotDotToken || d.initializer || !isFnNode(d.parent)) return false;
  const i = d.parent.parameters.indexOf(d);
  const ends = a.callers.records.ends(d.parent);
  return (
    !!ends.length &&
    ends.every(({ at, call }) => {
      const c = at.parent;
      if (!call || !ts.isCallExpression(c) || c.expression !== at || c.arguments.slice(0, i + 1).some(ts.isSpreadElement)) return false;
      const given = c.arguments[i];
      return !!given && isIdentity(a, given, seen);
    }) &&
    // (A parameter is a variable: `who = other`.)
    (!ts.isIdentifier(d.name) || !isAssigned(a, d.parent, d.name))
  );
}
function isAssigned(a: Analysis, fn: FnNode, name: ts.Identifier): boolean {
  const s = a.symbolOf(name);
  const visit = (n: ts.Node): boolean => (ts.isIdentifier(n) && n.text === name.text && n !== name && isWritten(outerOf(n)) && a.symbolOf(ts.isShorthandPropertyAssignment(n.parent) ? n.parent : n) === s) || !!ts.forEachChild(n, visit);
  return visit(fn);
}
/** `x = …`, `x++`, `[x] = …`, `({ x } = …)`, `for (x of …)`, `delete x`. */
function isWritten(x: ts.Node): boolean {
  const p = x.parent;
  if (ts.isBinaryExpression(p)) return p.left === x && p.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && p.operatorToken.kind <= ts.SyntaxKind.LastAssignment;
  if (ts.isPrefixUnaryExpression(p) || ts.isPostfixUnaryExpression(p)) return p.operator === ts.SyntaxKind.PlusPlusToken || p.operator === ts.SyntaxKind.MinusMinusToken;
  if (ts.isForOfStatement(p) || ts.isForInStatement(p)) return p.initializer === x;
  if (ts.isDeleteExpression(p)) return true;
  if (ts.isArrayLiteralExpression(p) || ts.isObjectLiteralExpression(p) || ts.isSpreadElement(p) || ts.isSpreadAssignment(p)) return isWritten(outerOf(p));
  return (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) && isWritten(outerOf(p.parent));
}
/**
 * Whether the codemod writes a read of a claim as Ember's: `who.email` → `who.claims?.email`, `const { email } = who` →
 * `const { claims: { email } = {} } = who`. The value is the identity and nothing else, and the claim is the same.
 */
export function movesClaim(a: Analysis, u: IdentityUse): boolean {
  const n = u.node;
  if (u.field === undefined || !SAME_CLAIM.includes(u.field) || a.replacedClaims.has(u.field)) return false;
  if (ts.isPropertyAccessExpression(n) || ts.isElementAccessExpression(n)) return !isWritten(outerOf(n)) && isIdentity(a, n.expression);
  if (!ts.isBindingElement(n) || (n.initializer && (acts(n.initializer) || isFnNode(skipOuter(n.initializer))))) return false;
  return ts.isObjectBindingPattern(n.parent) && !n.parent.elements.some((x) => (x.propertyName ?? x.name).getText() === "claims") && isIdentityName(a, n.parent.parent);
}

/** Whether `n` calls `….auth.getUserIdentity()`, or `auth.getUserIdentity()`. */
export const isIdentityCall = (n: ts.Node): n is ts.CallExpression => ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === "getUserIdentity";

/** What is done with the identity a call answers, through constants, parameters and functions of the app that return it (those `within`). */
export function identityUses(a: Analysis, call: ts.Node, within: (n: ts.Node) => boolean = () => true): IdentityUse[] {
  const out = new Map<ts.Node, IdentityUse>();
  const seen = new Set<ts.Node>();
  const add = (node: ts.Node, field?: string, value?: ts.Node) => void out.set(node, { node, ...(field === undefined ? {} : { field, tested: !!value && isTested(a, value) }) });
  const pattern = (p: ts.BindingPattern): void => {
    if (ts.isArrayBindingPattern(p)) return add(p);
    for (const x of p.elements) {
      const name = x.propertyName ?? x.name;
      if (x.dotDotDotToken || !(ts.isIdentifier(name) || ts.isStringLiteral(name))) add(x);
      else add(x, name.text, x);
    }
  };
  const named = (name: ts.BindingName): void => (ts.isIdentifier(name) ? usesIn(a, name).forEach(follow) : pattern(name));
  const follow = (value: ts.Node): void => {
    if (seen.has(value)) return;
    seen.add(value);
    const x = outerOf(value);
    const p = x.parent;
    if (ts.isAwaitExpression(p)) return follow(p);
    if (ts.isPropertyAccessExpression(p) && p.expression === x) return add(p, p.name.text, p);
    if (ts.isElementAccessExpression(p) && p.expression === x) return ts.isStringLiteralLike(p.argumentExpression) ? add(p, p.argumentExpression.text, p) : add(p);
    if (ts.isVariableDeclaration(p) && p.initializer === x) return named(p.name);
    // `"banned" in who`: it reads that claim.
    if (ts.isBinaryExpression(p) && p.operatorToken.kind === ts.SyntaxKind.InKeyword && p.right === x) return add(p, ts.isStringLiteralLike(skipOuter(p.left)) ? (skipOuter(p.left) as ts.StringLiteralLike).text : undefined, p);
    if (isPresence(p, x)) return;
    if (ts.isBinaryExpression(p)) {
      const op = p.operatorToken.kind;
      if (op === ts.SyntaxKind.AmpersandAmpersandToken || op === ts.SyntaxKind.BarBarToken || op === ts.SyntaxKind.QuestionQuestionToken) return op === ts.SyntaxKind.AmpersandAmpersandToken && p.left === x ? undefined : follow(p);
      if (op === ts.SyntaxKind.EqualsToken && p.right === x && ts.isIdentifier(p.left)) return usesIn(a, p.left).forEach(follow);
    }
    if (ts.isConditionalExpression(p)) return follow(p);
    const fn = ts.isReturnStatement(p) || (isFnNode(p) && p.body === x) ? enclosing(x) : undefined;
    if (fn) {
      const calls = callsOf(a, fn);
      if (!calls) return add(p);
      return calls.filter(within).forEach(follow);
    }
    if (ts.isCallExpression(p) && p.expression !== x) {
      const f = a.functionOf(p.expression);
      const i = p.arguments.indexOf(x as ts.Expression);
      const param = f?.parameters[i];
      if (param && !param.dotDotDotToken && !p.arguments.slice(0, i).some(ts.isSpreadElement)) return named(param.name);
    }
    add(p);
  };
  follow(call);
  return [...out.values()];
}

const all = new WeakMap<Analysis, Map<ts.Node, IdentityUse>>();
/** Those of every call in the app, by where they are. */
export function usesOfIdentities(a: Analysis): Map<ts.Node, IdentityUse> {
  let out = all.get(a);
  if (out) return out;
  all.set(a, (out = new Map()));
  const found = out;
  const visit = (n: ts.Node): void => {
    if (isIdentityCall(n)) for (const u of identityUses(a, n)) if (!found.get(u.node)?.tested) found.set(u.node, u);
    ts.forEachChild(n, visit);
  };
  for (const sf of a.program.getSourceFiles()) if (a.files.has(sf.fileName) && sf.text.includes("getUserIdentity")) visit(sf);
  return out;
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

/** Whether a value decides something, there or through a constant, a call it is part of, or the function that returns it. */
export function isTested(a: Analysis, value: ts.Node): boolean {
  const seen = new Set<ts.Node>();
  const visit = (n: ts.Node): boolean => {
    if (seen.has(n)) return false;
    seen.add(n);
    if (ts.isBindingElement(n)) return ts.isIdentifier(n.name) && usesIn(a, n.name).some(visit);
    const x = outerOf(n);
    const p = x.parent;
    if (isCondition(p, x)) return true;
    if (ts.isBinaryExpression(p)) {
      const op = p.operatorToken.kind;
      if (p.left === x && op === ts.SyntaxKind.AmpersandAmpersandToken) return true;
      // `who.name || ""` only falls back; `who.allowed || deny()` decides.
      if (p.left === x && (op === ts.SyntaxKind.BarBarToken || op === ts.SyntaxKind.QuestionQuestionToken) && acts(p.right)) return true;
      return visit(p);
    }
    if (ts.isVariableDeclaration(p) && p.initializer === x) return ts.isIdentifier(p.name) ? usesIn(a, p.name).some(visit) : p.name.elements.some((y) => ts.isBindingElement(y) && visit(y));
    if (ts.isReturnStatement(p) || (isFnNode(p) && p.body === x)) {
      const fn = enclosing(x);
      return !!fn && !!callsOf(a, fn)?.some(visit);
    }
    // `who.roles.includes("admin")`, `Boolean(who.banned)`, `await …`, `!…`, `a ? who.x : y`
    return (ts.isPropertyAccessExpression(p) || ts.isElementAccessExpression(p) || ts.isCallExpression(p) || ts.isPrefixUnaryExpression(p) || ts.isAwaitExpression(p) || ts.isConditionalExpression(p)) && visit(p);
  };
  return visit(value);
}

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
/** The calls of a function of the app; none that can be listed: undefined. */
function callsOf(a: Analysis, fn: FnNode): ts.Node[] | undefined {
  const refs = a.refsTo(fn);
  if (!refs?.length) return undefined;
  return refs.map((r) => outerOf(ts.isPropertyAccessExpression(r.parent) && r.parent.name === r ? r.parent : r)).flatMap((x) => (ts.isCallExpression(x.parent) && x.parent.expression === x ? [x.parent] : []));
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
