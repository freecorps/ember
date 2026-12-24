// `ember migrate convex-client --native`: which imports of the compat package can come from Ember's own ones, and what
// holds the others. An import is split where only some of its names move. A name moves only in the forms listed here, and
// where nothing else in the app counts on the module it comes from (a mock).

import ts from "typescript";
import { COMPAT, HOLDS, MODULES, NATIVE } from "./names.ts";
import type { Edit, FileResult } from "./rewrite.ts";

/** Convex's module that an entry of the compat package stands for. */
const FROM = new Map(Object.entries(MODULES).flatMap(([from, { to }]) => (to.startsWith(COMPAT) ? [[to, from] as const] : [])));
/** Convex's name of a module, whichever of the two the file imports; undefined: neither. */
export const compatModule = (specifier: string): string | undefined => FROM.get(specifier) ?? (FROM.get(MODULES[specifier]?.to ?? "") && specifier);

export interface Name {
  /** Convex's module. */
  from: string;
  name: string;
  /** Why it stays; undefined: it can move. */
  reason?: string;
}
export interface Native {
  /** `import { … } from`: what it takes, in order. */
  imports: { node: ts.ImportDeclaration; from: string; names: Name[]; fromConvex: boolean }[];
  /** What the file takes of the compat package in another form. */
  others: Name[];
  /** Mocks: the module's names that are not its own any more (undefined: all of them). */
  mocks: { from: string; names?: string[] }[];
  /** Packages for the forms that are not split. */
  needs: Set<string>;
}

const FORM = "imported in a form that is not split (`export … from`, `import()`, a namespace; a mock is not counted here)";
const MOCKED = "mocked in the app's tests: a mock gives its names to the module that it is written for, so they move with the mock";
const DIRECT: Readonly<Record<string, string>> = {
  useQuery: "not just called with a function of an imported `api`: Ember's `useQuery` takes other arguments over a type parameter",
  useMutation: "its result is handed on, or has an optimistic update: Ember's `useMutation` gives another type. It moves where the result is just called",
};
const reasonFor = (name: string): string => HOLDS.find(([names]) => names.has(name))?.[1] ?? "";

/** What the uses of one file say. `names` undefined: it takes the module as a whole. */
export function nativeOf(sf: ts.SourceFile, uses: readonly { node: ts.Node; from: string; names: string[] | undefined; mock: boolean; fromConvex: boolean }[]): Native {
  const r: Native = { imports: [], others: [], mocks: [], needs: new Set() };
  const called = callsOf(sf);
  for (const { node, from, names, mock, fromConvex } of uses) {
    if (mock) r.mocks.push({ from, ...(names?.length && { names }) });
    const s = node.parent;
    const bindings = ts.isImportDeclaration(s) && s.parent === sf && !s.importClause?.name ? s.importClause?.namedBindings : undefined;
    if (!bindings || !ts.isNamedImports(bindings)) {
      if (fromConvex) for (const n of MODULES[from]!.needs) r.needs.add(n);
      if (!mock) for (const name of names ?? ["*"]) r.others.push({ from, name, reason: NATIVE[from]?.names.has(name) || name === "*" ? FORM : reasonFor(name) });
      continue;
    }
    r.imports.push({
      node: s as ts.ImportDeclaration,
      from,
      fromConvex,
      names: bindings.elements.map((e) => {
        const name = (e.propertyName ?? e.name).text;
        const reason = !NATIVE[from]?.names.has(name) ? reasonFor(name) : DIRECT[name] && !called(e.name.text, name === "useMutation") ? DIRECT[name] : undefined;
        return { from, name, ...(reason !== undefined && { reason }) };
      }),
    });
  }
  return r;
}

/** Whether every use of the hook `local` is `local(api.a.b, …)`, and for a mutation, whether its result is just called. */
function callsOf(sf: ts.SourceFile): (local: string, mutation: boolean) => boolean {
  const imported = new Set<string>();
  const uses = new Map<string, ts.Identifier[]>();
  const visit = (n: ts.Node): void => {
    if (ts.isImportClause(n) && n.name) imported.add(n.name.text);
    if (ts.isImportSpecifier(n) || ts.isNamespaceImport(n)) imported.add(n.name.text);
    else if (ts.isIdentifier(n) && !isLabel(n)) uses.set(n.text, [...(uses.get(n.text) ?? []), n]);
    ts.forEachChild(n, visit);
  };
  visit(sf);
  const ofApi = (n: ts.Expression | undefined): boolean => !!n && ts.isPropertyAccessExpression(n) && (ofApi(n.expression) || (ts.isIdentifier(n.expression) && imported.has(n.expression.text)));
  const call = (n: ts.Node, args: number): ts.CallExpression | undefined => {
    const up = n.parent;
    return ts.isCallExpression(up) && up.expression === n && !up.typeArguments && up.arguments.length <= args && !up.arguments.some(ts.isSpreadElement) ? up : undefined;
  };
  /** `send(…)`, or `[send]` as the last argument of a hook. */
  const justCalled = (n: ts.Identifier) => {
    const list = n.parent;
    return !!call(n, 1) || (ts.isArrayLiteralExpression(list) && ts.isCallExpression(list.parent) && list.parent.arguments.length > 1 && list.parent.arguments.at(-1) === list && /^(React\.)?use[A-Z]\w*$/.test(list.parent.expression.getText(sf)));
  };
  return (local, mutation) =>
    (uses.get(local) ?? []).every((n) => {
      if (ts.isImportSpecifier(n.parent)) return true;
      const made = call(n, mutation ? 1 : 2);
      if (!made || !ofApi(made.arguments[0])) return false;
      if (!mutation) return true;
      const to = made.parent;
      return ts.isVariableDeclaration(to) && to.initializer === made && ts.isIdentifier(to.name) && uses.get(to.name.text)!.every((u) => u.parent === to || (ts.isVariableDeclaration(u.parent) && u.parent.name === u) || justCalled(u));
    });
}
/** The name of a member, of a property or of an attribute: no use of a variable. */
const isLabel = (n: ts.Identifier): boolean => {
  const up = n.parent;
  return ((ts.isPropertyAccessExpression(up) || ts.isPropertyAssignment(up) || ts.isJsxAttribute(up) || ts.isPropertySignature(up)) && up.name === n) || (ts.isQualifiedName(up) && up.right === n) || (ts.isBindingElement(up) && up.propertyName === n);
};

/** What `moves` of the names of an import make of it. `edits`: beside the module's own name, which `renamed` replaces. */
export function splitImport({ node, from, names }: Native["imports"][number], moves: ReadonlySet<Name>): { edits: Edit[]; renamed?: string } {
  const sf = node.getSourceFile();
  const to = NATIVE[from]?.to;
  if (!moves.size || !to) return { edits: [] };
  if (moves.size === names.length) return { edits: [], renamed: to };
  const { elements } = node.importClause!.namedBindings as ts.NamedImports;
  const stays = (i: number) => !moves.has(names[i]!);
  const last = names.findLastIndex((_, i) => stays(i));
  const edits: Edit[] = [];
  for (const [i, e] of elements.entries()) {
    // (Each with the comma after it; the last one that stays gives its own up when there was none at the end.)
    const end = i + 1 < elements.length ? elements[i + 1]!.getFullStart() : elements.end;
    if (!stays(i)) edits.push({ start: e.getFullStart(), end, text: "" });
    else if (i === last && end !== elements.end && !elements.hasTrailingComma) edits.push({ start: e.getEnd(), end, text: "" });
  }
  const source = sf.text;
  const quote = source[node.moduleSpecifier.getStart(sf)]!;
  const line = /^[ \t]*(\/\/.*)?(?=\r?\n|$)/.exec(source.slice(node.getEnd()))?.[0].length ?? 0;
  const at = node.getEnd() + line;
  const taken = elements.filter((_, i) => !stays(i)).map((e) => e.getText(sf));
  const eol = source.includes("\r\n") ? "\r\n" : "\n";
  edits.push({ start: at, end: at, text: `${eol}import ${node.importClause!.isTypeOnly ? "type " : ""}{ ${taken.join(", ")} } from ${quote}${to}${quote}${source[node.getEnd() - 1] === ";" ? ";" : ""}` });
  return { edits };
}

/** A comment between the names of an import: whose it is cannot be told, and the import stays whole. */
export const COMMENTED = "a comment stands among the names of the import: split it by hand";
export const commented = ({ node }: Native["imports"][number]): boolean => /\/[/*]/.test((node.importClause!.namedBindings as ts.NamedImports).getText());

export interface Plan {
  edits: Edit[];
  /** Import statements that change. */
  imports: number;
  needs: Set<string>;
}
export type Counted = { module: string; name: string; files: number }[];
/** What holds the app on the compat package: the names by the reason, each with the number of its files. `tests`: the files with the mocks that hold them, and how many files each one holds. */
export type Holds = { reason: string; names: Counted; tests?: { file: string; files: number }[] }[];

/** `name`: a path as the report writes it. */
export function planNative(files: readonly { path: string; r: FileResult }[], name: (path: string) => string): { plans: Map<string, Plan>; holds: Holds; moved: Counted } {
  const by = new Map(files.map((f) => [f.path, f.r]));
  const uses = (path: string, from: string, names: string[] | undefined) => by.get(path)!.native!.imports.some((i) => i.names.some((n) => n.from === from && (!names || names.includes(n.name))));
  /** By file, the mocks that its imports may meet. */
  const mocked = new Map<string, { from: string; names?: string[]; by: string }[]>();
  for (const { path, r } of files) {
    if (!r.native!.mocks.length) continue;
    const reached = new Set([path]);
    for (const f of reached) for (const i of by.get(f)!.imports) if (by.has(i)) reached.add(i);
    reached.delete(path);
    for (const m of r.native!.mocks) {
      // (A setup file imports nothing of what it mocks for: then it is for all of them.)
      const met = [...reached].filter((f) => uses(f, m.from, m.names));
      for (const f of [path, ...(met.length ? met : by.keys())]) mocked.set(f, [...(mocked.get(f) ?? []), { ...m, by: path }]);
    }
  }
  const plans = new Map<string, Plan>();
  type Counts = Map<string, { module: string; name: string; files: Set<string> }>;
  const count = (names: Counts, path: string, n: Name) => {
    const key = `${n.from}\0${n.name}`;
    let h = names.get(key);
    if (!h) names.set(key, (h = { module: n.from, name: n.name, files: new Set() }));
    h.files.add(path);
  };
  const counted = (names: Counts): Counted => [...names.values()].map((h) => ({ module: h.module, name: h.name, files: h.files.size })).sort((a, b) => b.files - a.files || (a.name < b.name ? -1 : 1));
  const held = new Map<string, Counts>();
  const moved: Counts = new Map();
  /** By file with a mock, the files that it holds a name of. */
  const tests = new Map(files.flatMap(({ path, r }) => (r.native!.mocks.length ? [[path, new Set<string>()] as const] : [])));
  if (tests.size) held.set(MOCKED, new Map());
  const hold = (path: string, n: Name, reason: string) => {
    // (Not in the compat package either: an item of its own.)
    if (n.name !== "*" && !MODULES[n.from]!.names.has(n.name)) return;
    let names = held.get(reason);
    if (!names) held.set(reason, (names = new Map()));
    count(names, path, n);
  };
  for (const { path, r } of files) {
    const { imports, others, needs } = r.native!;
    const plan: Plan = { edits: [...r.edits], imports: r.edits.length, needs: new Set([...r.needs, ...needs]) };
    for (const i of imports) {
      const byMock = (n: Name) => {
        const by = (mocked.get(path) ?? []).filter((m) => m.from === n.from && (!m.names || m.names.includes(n.name)));
        for (const m of by) tests.get(m.by)!.add(path);
        return by.length ? MOCKED : undefined;
      };
      const reasons = new Map(i.names.map((n) => [n, n.reason ?? byMock(n)]));
      if ([...reasons.values()].some((x) => x !== undefined) && commented(i)) for (const [n, x] of reasons) reasons.set(n, x ?? COMMENTED);
      for (const [n, reason] of reasons) {
        if (reason === undefined) count(moved, path, n);
        else hold(path, n, reason);
      }
      const { edits, renamed } = splitImport(i, new Set([...reasons].flatMap(([n, reason]) => (reason === undefined ? [n] : []))));
      const start = i.node.moduleSpecifier.getStart() + 1;
      if (renamed) {
        plan.edits = plan.edits.filter((e) => e.start !== start);
        plan.edits.push({ start, end: i.node.moduleSpecifier.getEnd() - 1, text: renamed });
      }
      plan.edits.push(...edits);
      if (!i.fromConvex && (renamed || edits.length)) plan.imports++;
      if (i.fromConvex && !renamed) for (const n of MODULES[i.from]!.needs) plan.needs.add(n);
      if (renamed || edits.length) plan.needs.add(NATIVE[i.from]!.to);
    }
    for (const n of others) hold(path, n, n.reason!);
    plans.set(path, plan);
  }
  const holds = [...held].map(([reason, names]) => ({
    reason,
    names: counted(names),
    ...(reason === MOCKED && { tests: [...tests].map(([path, held]) => ({ file: name(path), files: held.size })).sort((a, b) => b.files - a.files || (a.file < b.file ? -1 : 1)) }),
  }));
  const total = (h: Holds[number]) => h.names.reduce((n, x) => n + x.files, 0);
  return { plans, moved: counted(moved), holds: holds.sort((a, b) => total(b) - total(a) || (a.reason < b.reason ? -1 : 1)) };
}
