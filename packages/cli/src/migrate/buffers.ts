// What a function answers that has an `ArrayBuffer` in it (`ember migrate convex`). On Convex that is a value (`v.bytes()`). On Ember bytes are a
// `Uint8Array`, and an answer with an `ArrayBuffer` fails as it is sent: "Cannot convert ArrayBuffer to JSON". With `returns`, `tsc` names the
// place. Without, nobody does before it runs.
//
// What a document holds is a `Uint8Array` already when Ember reads it, though the types of Convex say `ArrayBuffer`: a row, and a field that is
// read of one, have no item.
import ts from "typescript";
import { type Analysis, isFnNode, keyOf, skipOuter } from "./analyze.ts";

/** What gives one, where the app has no types for it: `file.arrayBuffer()`, `crypto.subtle.digest(…)`. */
const GIVES = new Set(["arrayBuffer", "digest", "encrypt", "decrypt", "deriveBits", "sign", "wrapKey"]);
const DEEP = 5;

export function bufferItems(a: Analysis): void {
  const { checker } = a;
  const isRow = (t: ts.Type): boolean => !!checker.getPropertyOfType(t, "_id") && !!checker.getPropertyOfType(t, "_creationTime");
  const isOfRow = (t: ts.Type): boolean => (t.isUnion() ? t.types.some(isRow) : isRow(t));
  const memo = new Map<ts.Type, boolean>();
  const has = (t: ts.Type, depth = 0): boolean => {
    if (t.isUnionOrIntersection()) return isOfRow(t) ? false : t.types.some((x) => has(x, depth));
    if (!(t.flags & ts.TypeFlags.Object) || depth > DEEP || isRow(t)) return false;
    if (t.symbol?.name === "ArrayBuffer") return true;
    const hit = memo.get(t);
    if (hit !== undefined) return hit;
    memo.set(t, false);
    const args = (t as ts.ObjectType).objectFlags & ts.ObjectFlags.Reference ? checker.getTypeArguments(t as ts.TypeReference) : [];
    // (A `Uint8Array` has its `buffer`, and a class of a package anything: only what is written as an object of data.)
    const isData = !!(t.symbol?.flags & (ts.SymbolFlags.TypeLiteral | ts.SymbolFlags.ObjectLiteral)) || !!t.symbol?.declarations?.every((d) => ts.isInterfaceDeclaration(d) && a.inProject(d));
    const isList = checker.isArrayType(t) || checker.isTupleType(t) || t.symbol?.name === "Promise";
    const out = (isList && args.some((x) => has(x, depth + 1))) || (isData && !t.getCallSignatures().length && [...checker.getPropertiesOfType(t).map((p) => checker.getTypeOfSymbol(p)), ...checker.getIndexInfosOfType(t).map((i) => i.type)].some((x) => has(x, depth + 1)));
    memo.set(t, out);
    return out;
  };
  /** Where in `e` it is, as near as it can be told. */
  const placeOf = (e: ts.Expression | undefined, depth = 0): ts.Node | undefined => {
    if (!e || depth > 12) return undefined;
    const x = skipOuter(e);
    const to = (y: ts.Expression | undefined) => placeOf(y, depth + 1);
    if (ts.isAwaitExpression(x) || ts.isSpreadElement(x)) return to(x.expression);
    if (ts.isConditionalExpression(x)) return to(x.whenTrue) ?? to(x.whenFalse);
    if (ts.isBinaryExpression(x)) return x.operatorToken.kind === ts.SyntaxKind.CommaToken ? to(x.right) : (to(x.left) ?? to(x.right));
    if (ts.isArrayLiteralExpression(x)) return x.elements.map(to).find((y) => y);
    if (ts.isObjectLiteralExpression(x)) return x.properties.map((p) => to(ts.isPropertyAssignment(p) ? p.initializer : ts.isShorthandPropertyAssignment(p) ? p.name : ts.isSpreadAssignment(p) ? p.expression : undefined)).find((y) => y);
    if (ts.isIdentifier(x)) {
      const init = a.constInit(x);
      if (init) return to(init) && x;
    }
    if (ts.isPropertyAccessExpression(x) && isOfRow(checker.getTypeAtLocation(x.expression))) return undefined;
    if (ts.isCallExpression(x)) {
      const on = skipOuter(x.expression);
      if (ts.isPropertyAccessExpression(on) && GIVES.has(on.name.text) && (on.name.text === "arrayBuffer" || /\bsubtle$/.test(on.expression.getText()))) return x;
    }
    return has(checker.getTypeAtLocation(x)) ? x : undefined;
  };
  a.eachFile((sf) => {
    const visit = (n: ts.Node): void => {
      const kind = ts.isCallExpression(n) ? a.builderKind(n.expression) : undefined;
      const call = kind && !a.builderKind(n as ts.CallExpression) ? (n as ts.CallExpression) : undefined;
      const def = call?.arguments[0] && skipOuter(call.arguments[0]);
      const isChecked = !!def && ts.isObjectLiteralExpression(def) && def.properties.some((p) => keyOf(p.name) === "returns");
      const f = call && !isChecked ? a.handlerOf(call) : undefined;
      if (f?.body) for (const at of answersOf(f.body)) {
        const x = placeOf(at);
        if (x) a.find(x, "review", "bytes-answer", `${kind === "action" ? "an" : "a"} ${kind} answers with an \`ArrayBuffer\`, which Ember cannot send: it fails when it runs ("Cannot convert ArrayBuffer to JSON"). Bytes are a \`Uint8Array\` on Ember, here and for who calls it: give \`new Uint8Array(buffer)\`. (What comes out of the database is one already.) With \`returns\`, \`tsc\` names such places`);
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  });
}

/** What a body gives back. */
function answersOf(body: ts.ConciseBody): ts.Expression[] {
  if (!ts.isBlock(body)) return [body];
  const out: ts.Expression[] = [];
  const visit = (n: ts.Node): void => {
    if (isFnNode(n) || ts.isClassLike(n)) return;
    if (ts.isReturnStatement(n) && n.expression) out.push(n.expression);
    ts.forEachChild(n, visit);
  };
  visit(body);
  return out;
}
