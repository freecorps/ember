// Which tables may be `.within()` another (#224, docs/design/within.md): suggestions only, nothing is rewritten.
//
// The evidence is an insert whose document holds, in a required top-level `v.id("parent")`, the id that an insert into the
// parent gave: the two are written in one mutation. The id is followed through constants, through the parameter of a
// function to the calls of it, and through what a function returns. Anything else is not followed, and says nothing. A
// field that a patch changes is left out: `.within()` would refuse that patch.

import ts from "typescript";
import { type Analysis, isFnNode, lastOf, paramsOf } from "./analyze.ts";
import { isDb, methodOf, References, strip } from "./crons.ts";
import { dbTable } from "./db-call.ts";

export interface WithinCandidate {
  table: string;
  parent: string;
  field: string;
  /** Each insert that shows it, as `file:line`. */
  at: string[];
}

/** The candidates of the app, by table and field. */
export function withinCandidates(a: Analysis): WithinCandidate[] {
  const refs = new References(a);
  const inserts = new Map<ts.SourceFile, Array<{ call: ts.CallExpression; table: string; ids: ReadonlyMap<string, string>; doc: ts.ObjectLiteralExpression }>>();
  /** `table.field` that a patch changes; `*.field` when its table is not known. */
  const patched = new Set<string>();
  const literal = (e: ts.Expression | undefined): ts.ObjectLiteralExpression | undefined => {
    const x = e && refs.valueOf(e);
    return x && ts.isObjectLiteralExpression(x) ? x : undefined;
  };
  a.eachFile((sf) => {
    const own: NonNullable<ReturnType<typeof inserts.get>> = [];
    inserts.set(sf, own);
    if (!/\binsert\b|\bpatch\b/.test(sf.text)) return;
    const visit = (n: ts.Node): void => {
      ts.forEachChild(n, visit);
      const m = ts.isCallExpression(n) ? methodOf(n) : undefined;
      if (!m || !ts.isCallExpression(n) || !isDb(m.on)) return;
      if (m.name === "insert") {
        const table = dbTable(a.checker, "insert", n.arguments);
        const ids = table === undefined ? undefined : refs.table(table)?.ids;
        const doc = ids?.size ? literal(n.arguments[1]) : undefined;
        if (table !== undefined && ids && doc) own.push({ call: n, table, ids, doc });
      } else if (m.name === "patch") {
        const table = dbTable(a.checker, "patch", n.arguments) ?? "*";
        for (const p of literal(n.arguments.at(-1))?.properties ?? []) if (p.name && (ts.isIdentifier(p.name) || ts.isStringLiteralLike(p.name))) patched.add(`${table}.${p.name.text}`);
      }
    };
    visit(sf);
  });

  /**
   * Whether `e` may be the id that an insert into `parent` gave. `seen`: what was looked at, each expression once. That is
   * enough: where an expression comes from does not depend on how it was come to (a parameter: every call of its function).
   */
  const isNew = (e: ts.Expression, parent: string, seen = new Set<ts.Node>()): boolean => {
    const x = strip(e);
    if (seen.has(x)) return false;
    seen.add(x);
    if (ts.isCallExpression(x)) {
      const m = methodOf(x);
      if (m && isDb(m.on)) return m.name === "insert" && dbTable(a.checker, "insert", x.arguments) === parent;
      const fn = a.functionOf(x.expression);
      return !!fn && a.returnsOf(fn).some((r) => !!r && isNew(r, parent, seen));
    }
    if (!ts.isIdentifier(x)) return false;
    const init = a.constInit(x);
    if (init) return isNew(init, parent, seen);
    const d = a.declOf(x);
    if (!d || !ts.isParameter(d) || !ts.isIdentifier(d.name) || d.dotDotDotToken || !isFnNode(d.parent)) return false;
    const i = paramsOf(d.parent).indexOf(d);
    return (a.callsOf(d.parent) ?? []).some((c) => {
      const given = c.arguments.slice(0, i + 1);
      return given.length > i && !given.some(ts.isSpreadElement) && isNew(given[i]!, parent, seen);
    });
  };

  const out = new Map<string, WithinCandidate>();
  // (By file, so that a throw names the one it is about: left-out.ts.)
  a.eachFile((sf) => {
    for (const { call, table, ids, doc } of inserts.get(sf) ?? []) {
      for (const [field, parent] of ids) {
        if (parent === table || !refs.table(parent) || patched.has(`${table}.${field}`) || patched.has(`*.${field}`)) continue;
        const p = lastOf(doc, field);
        const value = p && (ts.isPropertyAssignment(p) ? p.initializer : ts.isShorthandPropertyAssignment(p) ? p.name : undefined);
        if (!value || !isNew(value, parent)) continue;
        const key = `${table}.${field}`;
        const c = out.get(key) ?? { table, parent, field, at: [] };
        c.at.push(`${a.name(call.getSourceFile().fileName)}:${a.line(call)}`);
        out.set(key, c);
      }
    }
  });
  return [...out.values()].sort((x, y) => x.table.localeCompare(y.table) || x.field.localeCompare(y.field));
}
