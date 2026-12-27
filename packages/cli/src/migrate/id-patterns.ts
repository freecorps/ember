// Code that knows what an id looks like (`ember migrate convex`, `ember migrate convex-client`): `z.string().regex(/^[a-z0-9]{32}$/)`,
// `id.length === 32`, `key.split("_")`. An id of Convex is 32 small letters and digits. One of Ember is `notes_01KB3V9QZT8MWXE5R7C2HJNPDF`:
// the name of its table, `_`, and 26 capitals and digits. So such a check refuses every id of the converted app, or takes one apart.
//
// Each pattern is tried on ids of both: it has an item where all of Convex's get one answer and one of Ember's gets another. That alone says
// little (`/^[a-z0-9-]+$/` is what a slug is), so what is checked has to be called an id (`noteId`, `idSchema`, `isValidId`) or be one by
// its type. A class of all letters and digits with `{32}` is enough by itself: nothing else is written so often in that way.
import { Script } from "node:vm";
import ts from "typescript";
import { keyOf, skipOuter } from "./analyze.ts";

const CONVEX = ["j57c2m0xq8r4t6v9ahd3e5gk7npwbyzs", "k9742v8hqmx0ars5ytd6ebgj3wcnpz1f", "m1736hs0zvq9tc4xwe8rjy2ngbk5apd6", "n5746f2ytr8zq0mh1xdvw9gcsk3bjepa"];
/** Of tables with a short, a usual and a long name, and of a file. */
const EMBER = ["tag_01KB3V9QZT8MWXE5R7C2HJNPDF", "notes_01KB3V9QZT0AGXE5R7C2HJNPDS", "subscriptions_01KB3V9QZTC9WXE5R7C2HJNPD4", "_storage_01KB3V9QZTK3WXE5R7C2HJNPDB"];

export interface IdPattern {
  node: ts.Node;
  message: string;
}
/** What more is known where the app is read with its types. */
export interface Known {
  /** Whether it is an id by its type (`Id<"notes">`). */
  isId?(e: ts.Expression): boolean;
  /** The uses of a constant, in other files too. */
  usesOf?(name: ts.Identifier): readonly ts.Identifier[] | undefined;
}

const SHAPE = "An id of Convex is 32 small letters and digits. One of Ember has the name of its table, `_`, and 26 capitals and digits (`notes_01KB3V9QZT8MWXE5R7C2HJNPDF`)";
const FIX = "Leave the check to the validator of the function that is called (`v.id(\"notes\")`), or take `/^\\w+_[0-9A-Z]{26}$/`";

/** Whether a name says that it is an id: `noteId`, `ids`, `ID_PATTERN`, `isValidId`; not `valid`, `width`, `uuid`. */
export const saysId = (name: string): boolean => name.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/([A-Z])([A-Z][a-z])/g, "$1 $2").split(/[^A-Za-z]+/).some((w) => /^ids?$/i.test(w));

const IDS = [...CONVEX, ...EMBER];
/** All of Convex's get one answer, and one of Ember's another. `takes`: the answer for each of `IDS`. */
const differs = (takes: readonly boolean[]): boolean => takes.slice(0, CONVEX.length).every((x) => x === takes[0]) && takes.some((x) => x !== takes[0]);
const each = (takes: (id: string) => boolean): boolean[] => IDS.map(takes);

// A pattern of the app may take years for a text that it does not fit (`/^(\w+)*@/` tries each way to cut it). No look at how it is written
// tells them all, so each is run once, in a context whose timeout stops a pattern too, and only where it is asked of an id.
const ASK = new Script("ids.map((id) => (new RegExp(source, flags).test(id) ? 1 : 0)).join('')");
const LONGEST_MS = 1000;
const asked = new Map<string, boolean[] | undefined>();
/** What `re` says of each of `IDS`; undefined: it does not come to an end in time. */
function answers(re: RegExp): boolean[] | undefined {
  const key = String(re);
  if (!asked.has(key)) {
    let said: boolean[] | undefined;
    try {
      said = [...(ASK.runInNewContext({ ids: IDS, source: re.source, flags: re.flags }, { timeout: LONGEST_MS }) as string)].map((x) => x === "1");
    } catch {
      // (Stopped.)
    }
    asked.set(key, said);
  }
  return asked.get(key);
}

/** The regular expression that `e` is, written there: `/…/`, `new RegExp("…", "i")`. */
function patternOf(e: ts.Expression): RegExp | undefined {
  try {
    if (ts.isRegularExpressionLiteral(e)) {
      const end = e.text.lastIndexOf("/");
      return new RegExp(e.text.slice(1, end), e.text.slice(end + 1).replace(/[gy]/g, "")); // (those keep where they were)
    }
    if ((ts.isNewExpression(e) || ts.isCallExpression(e)) && ts.isIdentifier(e.expression) && e.expression.text === "RegExp") {
      const [source, flags] = [e.arguments?.[0], e.arguments?.[1]].map((x) => x && skipOuter(x));
      if (source && ts.isStringLiteralLike(source) && (!flags || ts.isStringLiteralLike(flags))) return new RegExp(source.text, flags ? (flags as ts.StringLiteralLike).text.replace(/[gy]/g, "") : "");
    }
  } catch {
    // (No regular expression of this Node's.)
  }
  return undefined;
}
/** `[a-z0-9]{32}`, wherever it is in the pattern: a path that has an id, `/^\/notes\/([a-z0-9]{32})$/`. */
function hasConvexId(source: string): boolean {
  for (const m of source.matchAll(/\[([^\]^]+)\]\{(?:31|32)(?:,\d*)?\}|\\w\{32\}/g)) {
    if (m[1] !== undefined && differs(each((id) => new RegExp(`^[${m[1]}]+$`).test(id)))) return true;
  }
  return false;
}

/** The last name of what is read: `noteId` of `args.noteId!`, `ids` of `ids[0]`, `id` of `String(id)`. */
function lastName(e: ts.Expression): string | undefined {
  const x = skipOuter(e);
  if (ts.isIdentifier(x)) return x.text;
  if (ts.isPropertyAccessExpression(x)) return x.name.text;
  if (ts.isElementAccessExpression(x)) return ts.isStringLiteralLike(x.argumentExpression) ? x.argumentExpression.text : lastName(x.expression);
  if (ts.isCallExpression(x)) return x.arguments[0] ? lastName(x.arguments[0]) : ts.isPropertyAccessExpression(x.expression) ? lastName(x.expression.expression) : undefined;
  if (ts.isAwaitExpression(x)) return lastName(x.expression);
  if (ts.isBinaryExpression(x)) return lastName(x.left);
  return undefined;
}
const NUMBER = new Map<string, (n: number, x: number) => boolean>([
  ["length", (n, x) => n === x],
  ["min", (n, x) => n >= x],
  ["max", (n, x) => n <= x],
]);
const COMPARES = new Map<ts.SyntaxKind, (a: number, b: number) => boolean>([
  [ts.SyntaxKind.EqualsEqualsEqualsToken, (a, b) => a === b],
  [ts.SyntaxKind.EqualsEqualsToken, (a, b) => a === b],
  [ts.SyntaxKind.ExclamationEqualsEqualsToken, (a, b) => a !== b],
  [ts.SyntaxKind.ExclamationEqualsToken, (a, b) => a !== b],
  [ts.SyntaxKind.LessThanToken, (a, b) => a < b],
  [ts.SyntaxKind.LessThanEqualsToken, (a, b) => a <= b],
  [ts.SyntaxKind.GreaterThanToken, (a, b) => a > b],
  [ts.SyntaxKind.GreaterThanEqualsToken, (a, b) => a >= b],
]);
const TESTS = new Set(["test", "exec"]);
const TESTED = new Set(["match", "matchAll", "search"]);
const CUTS = new Set(["split", "indexOf", "lastIndexOf", "includes"]);

export function idPatterns(sf: ts.SourceFile, known: Known = {}): IdPattern[] {
  const out: IdPattern[] = [];
  const quiet = (n: ts.Node) => {
    const t = n.getText(sf).replace(/\s+/g, " ");
    return `\`${t.length > 80 ? `${t.slice(0, 80)}…` : t}\``;
  };
  const isId = (e: ts.Expression): boolean => saysId(lastName(e) ?? "") || !!known.isId?.(e);
  /** Whether what `n` is written in has the name of an id: the property or constant that it is the value of, or the function that it is in. */
  const isNamedId = (n: ts.Node): boolean => {
    for (let p = n.parent; p; p = p.parent) {
      if (ts.isVariableDeclaration(p) || ts.isPropertyAssignment(p) || ts.isPropertyDeclaration(p) || ts.isParameter(p) || ts.isBindingElement(p)) {
        if (!ts.isIdentifier(p.name) && keyOf(p.name as ts.PropertyName) === undefined) return false;
        return saysId(ts.isIdentifier(p.name) ? p.name.text : keyOf(p.name as ts.PropertyName)!);
      }
      if ((ts.isFunctionDeclaration(p) || ts.isMethodDeclaration(p) || ts.isFunctionExpression(p)) && p.name) return saysId(p.name.getText(sf));
      if (ts.isStatement(p) && !ts.isBlock(p) && !ts.isReturnStatement(p) && !ts.isIfStatement(p) && !ts.isExpressionStatement(p) && !ts.isThrowStatement(p)) return false;
    }
    return false;
  };
  /** Whether the pattern at `at` is asked of an id. */
  const isAsked = (at: ts.Expression): boolean => {
    let x: ts.Node = at;
    while (ts.isParenthesizedExpression(x.parent) || ts.isAsExpression(x.parent) || ts.isNonNullExpression(x.parent) || ts.isSatisfiesExpression(x.parent)) x = x.parent;
    const p = x.parent;
    const call = ts.isPropertyAccessExpression(p) && p.expression === x && TESTS.has(p.name.text) && ts.isCallExpression(p.parent) ? p.parent : undefined;
    if (call?.arguments[0] && isId(call.arguments[0])) return true;
    if (ts.isCallExpression(p) && p.arguments[0] === x && ts.isPropertyAccessExpression(p.expression) && TESTED.has(p.expression.name.text) && isId(p.expression.expression)) return true;
    return isNamedId(x);
  };
  /** The same, of a pattern in a constant: each place that uses it. */
  const isAskedByName = (at: ts.Expression): boolean => {
    const d = at.parent;
    if (!ts.isVariableDeclaration(d) || !ts.isIdentifier(d.name) || d.initializer !== at) return false;
    const name = d.name;
    const uses = known.usesOf?.(name) ?? usesHere(sf, name);
    return uses.some((u) => isAsked(u));
  };
  const find = (node: ts.Node, message: string): void => void out.push({ node, message });
  const slow = (n: ts.Node) => find(n, `${quiet(n)} is asked of an id, and was not tried here: it takes more than ${LONGEST_MS / 1000} s to refuse one (a repeat in a repeat, as \`(\\w+)*\`). See whether it takes Ember's. ${SHAPE}. ${FIX}`);
  const visit = (n: ts.Node): void => {
    // `z.string().min(10).max(64).regex(/…/)`: all that it asks, together.
    const chain = ts.isCallExpression(n) ? textChain(n) : undefined;
    if (chain && isNamedId(n)) {
      const all = chain.map((f) => f());
      if (all.includes(undefined)) return slow(n);
      if (differs(IDS.map((_, i) => all.every((x) => x![i])))) return find(n, `${quiet(n)} takes every id of Convex and refuses Ember's. ${SHAPE}. ${FIX}`);
    }
    if (ts.isExpression(n)) {
      const re = patternOf(n);
      if (re) {
        const isShape = hasConvexId(re.source);
        const said = !isShape && (isAsked(n) || isAskedByName(n)) ? answers(re) : [];
        if (!said) slow(n);
        else if (isShape || differs(said)) find(n, `${quiet(n)} tells an id of Convex from another text, and is wrong about Ember's. ${SHAPE}. ${FIX}`);
        return;
      }
    }
    if (ts.isBinaryExpression(n)) {
      const by = COMPARES.get(n.operatorToken.kind);
      const [l, r] = [skipOuter(n.left), skipOuter(n.right)];
      const of = ts.isPropertyAccessExpression(l) && l.name.text === "length" && ts.isNumericLiteral(r) ? l : undefined;
      if (by && of && differs(each((id) => by(id.length, Number((r as ts.NumericLiteral).text)))) && isId(of.expression)) find(n, `${quiet(n)} counts the characters of an id. ${SHAPE}, so its length depends on the table. ${FIX}`);
    }
    if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression) && CUTS.has(n.expression.name.text) && n.arguments[0] && ts.isStringLiteralLike(n.arguments[0]) && n.arguments[0].text === "_") {
      const to = n.parent && ts.isVariableDeclaration(n.parent) ? n.parent.name : undefined;
      const names = to && ts.isArrayBindingPattern(to) ? to.elements.some((e) => !ts.isOmittedExpression(e) && ts.isIdentifier(e.name) && saysId(e.name.text)) : false;
      if (names || isId(n.expression.expression)) find(n, `${quiet(n)} looks for \`_\` in a text that has an id. Convex's have none, and each of Ember's has: \`notes_01KB3V9QZT8MWXE5R7C2HJNPDF\`. Put another character between ids (\`:\` is in none)`);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

/** What `z.string()…` asks of a text, by the calls that are read here; undefined: it is no such chain, or asks nothing of the kind. */
function textChain(n: ts.CallExpression): Array<() => boolean[] | undefined> | undefined {
  const asks: Array<() => boolean[] | undefined> = [];
  let e: ts.Expression = n;
  while (ts.isCallExpression(e) && ts.isPropertyAccessExpression(e.expression)) {
    const [name, arg] = [e.expression.name.text, e.arguments[0] && skipOuter(e.arguments[0])];
    const on = e.expression.expression;
    if (name === "string" && ts.isIdentifier(skipOuter(on))) return asks.length ? asks : undefined;
    const num = arg && ts.isNumericLiteral(arg) ? Number(arg.text) : undefined;
    const by = NUMBER.get(name);
    const re = name === "regex" && arg ? patternOf(arg) : undefined;
    if (by && num !== undefined) asks.push(() => each((id) => by(id.length, num)));
    else if (re) asks.push(() => answers(re));
    e = skipOuter(on);
  }
  return undefined;
}

/** The uses of a name in its own file. */
function usesHere(sf: ts.SourceFile, name: ts.Identifier): ts.Identifier[] {
  const out: ts.Identifier[] = [];
  const visit = (n: ts.Node): void => {
    if (ts.isIdentifier(n) && n !== name && n.text === name.text && !(ts.isPropertyAccessExpression(n.parent) && n.parent.name === n)) out.push(n);
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}
