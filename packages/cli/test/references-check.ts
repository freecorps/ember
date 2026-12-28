// Holds the index of `ember migrate convex` (src/migrate/references.ts) to TypeScript's own: for every function of an app
// that has a name, each use that the `findReferences` of the language service gives is in the index too, or the function is
// already one whose callers are not all seen. What is returned is what the index misses.
//
// `findReferences` is asked of a program that is there already, as the language service itself does it (`FindAllReferences`, which
// TypeScript has no types for): of the conversion's own (`missedIn`), so that no app is read, checked and analyzed twice, and that it
// is the index of that conversion that is held to it.
import { readdirSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript";
import { Analysis, isFnNode, outerOf } from "../src/migrate/analyze.ts";
import { isTest } from "../src/migrate/references.ts";
import { shareDeclarations } from "../src/shared-sources.ts";

const OPTIONS: ts.CompilerOptions = { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler, allowJs: true, strict: true, noEmit: true, skipLibCheck: true, types: [] };
const filesIn = (dir: string): string[] => (readdirSync(dir, { recursive: true }) as string[]).filter((f) => /\.[cm]?[jt]sx?$/.test(f) && !/\.d\.ts$|(^|\/)(_generated|node_modules)\//.test(f)).map((f) => join(dir, f));

type References = readonly ts.ReferencedSymbol[] | undefined;
const { FindAllReferences } = ts as unknown as { FindAllReferences: { findReferencedSymbols(program: ts.Program, cancel: ts.CancellationToken, sources: readonly ts.SourceFile[], file: ts.SourceFile, pos: number): References } };
const never: ts.CancellationToken = { isCancellationRequested: () => false, throwIfCancellationRequested: () => {} };
/** `service.findReferences`, of the program: in what the app may be named in, which no package's declarations are, nor TypeScript's own. */
function finder(program: ts.Program): (name: ts.Node) => NonNullable<References> {
  const sources = program.getSourceFiles().filter((sf) => !(sf.isDeclarationFile && (program.isSourceFileDefaultLibrary(sf) || sf.fileName.includes("/node_modules/"))));
  return (name) => FindAllReferences.findReferencedSymbols(program, never, sources, name.getSourceFile(), name.getStart()) ?? [];
}

/** A program over the files of `dir`, and what the codemod makes of them. */
function open(dir: string): Analysis {
  const files = filesIn(dir);
  const program = ts.createProgram(files, OPTIONS, shareDeclarations(ts.createCompilerHost(OPTIONS, true), OPTIONS));
  const a = new Analysis(program, new Set(files), (f) => relative(dir, f));
  a.run();
  return a;
}

/** What `run` answers, and the analysis that the conversion in it made. */
export function analysisOf<T>(run: () => T): { r: T; a: Analysis } {
  const own = Analysis.prototype.run;
  let a: Analysis | undefined;
  Analysis.prototype.run = function (this: Analysis): void {
    a = this;
    own.call(this);
  };
  try {
    const r = run();
    if (!a) throw new Error("no conversion ran");
    return { r, a };
  } finally {
    Analysis.prototype.run = own;
  }
}

interface Missed {
  missed: string[];
  checked: number;
  found: number;
}
export const missedReferences = (dir: string): Missed => missedIn(dir, open(dir));

/** The same of a conversion of `dir` that is done (`analysisOf`). */
export function missedIn(dir: string, a: Analysis): Missed {
  const { program } = a;
  const find = finder(program);
  const missed: string[] = [];
  let [checked, found] = [0, 0];
  const visit = (n: ts.Node): void => {
    const at = isFnNode(n) ? nameOf(n) : undefined;
    if (isFnNode(n) && at) {
      checked++;
      const index = new Set<ts.Node>([...a.callers.references.of(at.of), ...a.callers.references.ofKin(at.of)]);
      const unseen = a.callers.unseen(n);
      // (`o.run`, by the type of a parameter that is given the object: found by its value, records.ts.)
      // (Or handed to what calls it, `each(ids, o.run)`: the call that hands it over is part of what was found.)
      const isIn = (u: ts.Node, x: ts.Node) => x.getSourceFile() === u.getSourceFile() && x.pos <= u.pos && u.end <= x.end;
      // (Or it is on the way there: `const run = isOn ? o.run : null`.)
      const way = a.callers.records.way(n);
      const isOnWay = (u: ts.Node) => way.has(outerOf(ts.isPropertyAccessExpression(u.parent) && u.parent.name === u ? u.parent : u));
      const followed = (u: ts.Node) => a.callers.records.ends(n).some((e) => e.call && (isIn(u, e.at) || !!e.by?.arguments.some((x) => isIn(u, x))));
      // (Objects typed by one interface have one `run` there: this one is the other's.)
      const anothers = (u: ts.Node) => ts.isPropertyAccessExpression(u.parent) && a.callers.records.calledAt(u.parent)?.includes(n) === false;
      for (const s of find(at.name))
        for (const r of s.references) {
          const sf = program.getSourceFile(r.fileName)!;
          const u = tokenAt(sf, r.textSpan.start);
          if (sf.isDeclarationFile || isTest(program, sf) || !isUse(u)) continue;
          // (`{ handler }` declares another member of that name: a use of the variable `handler` only.)
          if (ts.isShorthandPropertyAssignment(u.parent) && !ts.isVariableDeclaration(at.of) && !ts.isFunctionDeclaration(at.of)) continue;
          found++;
          if (!index.has(u) && !unseen && !followed(u) && !isOnWay(u) && !anothers(u)) missed.push(`${at.name.text}: ${relative(dir, r.fileName)}:${sf.getLineAndCharacterOfPosition(r.textSpan.start).line + 1} \`${u.parent.getText().slice(0, 60)}\``);
        }
    }
    ts.forEachChild(n, visit);
  };
  // (A conversion leaves the tests, and what only they use, out of its program.)
  const tests = new Set(a.tests?.files.map((f) => join(dir, f.file)));
  for (const f of filesIn(dir)) {
    const sf = tests.has(f) ? undefined : program.getSourceFile(f);
    if (!sf && !tests.has(f)) throw new Error(`${f} is not in the program`);
    if (sf && !isTest(program, sf)) visit(sf);
  }
  return { missed: [...new Set(missed)], checked, found };
}

/**
 * The same of each name that code declares: a variable, a parameter, what a pattern takes, a function. (`Uses` asks the index for all uses
 * of one. `put` of `{ put }` is a member too: a use of that, `own.put`, is not one of the variable.)
 */
export function missedNames(dir: string): Missed {
  const a = open(dir);
  const { program } = a;
  const find = finder(program);
  const missed = new Set<string>();
  let [checked, found] = [0, 0];
  const isMember = (u: ts.Node): boolean => {
    const p = u.parent;
    return (ts.isPropertyAccessExpression(p) && p.name === u) || (ts.isPropertyAssignment(p) && p.name === u) || (ts.isBindingElement(p) && p.propertyName === u) || ts.isElementAccessExpression(p) && ts.isStringLiteralLike(u);
  };
  // (`{ f }` of a call, for what a pattern `({ f })` takes: the `f` there is another variable.)
  const isAnothers = (u: ts.Node, n: ts.Declaration): boolean => ts.isShorthandPropertyAssignment(u.parent) && !program.getTypeChecker().getShorthandAssignmentValueSymbol(u.parent)?.declarations?.includes(n);
  const visit = (n: ts.Node): void => {
    if ((ts.isVariableDeclaration(n) || ts.isParameter(n) || ts.isBindingElement(n) || ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n)) && n.name && ts.isIdentifier(n.name) && n.name.text !== "this" && !inTypes(n)) {
      checked++;
      const index = new Set<ts.Node>(a.references.of(n));
      for (const s of find(n.name))
        for (const r of s.references) {
          const sf = program.getSourceFile(r.fileName)!;
          const u = tokenAt(sf, r.textSpan.start);
          if (sf.isDeclarationFile || !isUse(u) || isMember(u) || isAnothers(u, n)) continue;
          found++;
          if (!index.has(u)) missed.add(`${n.name.text}: ${relative(dir, r.fileName)}:${sf.getLineAndCharacterOfPosition(r.textSpan.start).line + 1} \`${u.parent.getText().slice(0, 60)}\``);
        }
    }
    ts.forEachChild(n, visit);
  };
  for (const f of filesIn(dir)) visit(program.getSourceFile(f)!);
  return { missed: [...missed], checked, found };
}
const inTypes = (n: ts.Node): boolean => ts.isParameter(n) && (ts.isTypeNode(n.parent) || ts.isTypeElement(n.parent) || !(n.parent as ts.FunctionLikeDeclaration).body);

/** The declaration that names a function, and its name. */
function nameOf(fn: ts.Node): { of: ts.Node; name: ts.Identifier } | undefined {
  let at: ts.Node = fn;
  if (!ts.isFunctionDeclaration(fn) && !ts.isMethodDeclaration(fn)) do at = at.parent; while (ts.isParenthesizedExpression(at) || ts.isAsExpression(at) || ts.isSatisfiesExpression(at));
  const { name } = at as ts.FunctionDeclaration;
  return (ts.isFunctionDeclaration(at) || ts.isMethodDeclaration(at) || ts.isVariableDeclaration(at) || ts.isPropertyAssignment(at) || ts.isPropertyDeclaration(at)) && name && ts.isIdentifier(name) ? { of: at, name } : undefined;
}
const starts = new WeakMap<ts.SourceFile, Map<number, ts.Node>>();
/** The innermost node that `pos` is in. */
export function tokenAt(sf: ts.SourceFile, pos: number): ts.Node {
  let at = starts.get(sf);
  if (!at) {
    // (Each file is gone through once: the innermost node that starts at a place is the last one met there.)
    const known = (at = new Map<number, ts.Node>());
    const visit = (n: ts.Node): void => {
      const start = n.getStart(sf);
      if (start < n.end) known.set(start, n);
      ts.forEachChild(n, visit);
    };
    ts.forEachChild(sf, visit);
    starts.set(sf, at);
  }
  return at.get(pos) ?? within(sf, pos);
}
/** The same of a place where no node starts: in a text (`o["run"]`). */
export function within(sf: ts.SourceFile, pos: number): ts.Node {
  let n: ts.Node = sf;
  for (;;) {
    const next: ts.Node | undefined = ts.forEachChild(n, (c) => (c.getStart(sf) <= pos && pos < c.end ? c : undefined));
    if (!next) return n;
    n = next;
  }
}
/** Not a type, an import or an export (what they name is followed), nor the name of a declaration. */
function isUse(n: ts.Node): boolean {
  // (A type in a comment of a JavaScript file.)
  if (!n.parent) return false;
  if ((n.parent as ts.VariableDeclaration).name === n && !ts.isPropertyAccessExpression(n.parent) && !ts.isShorthandPropertyAssignment(n.parent)) return false;
  for (let p: ts.Node | undefined = n; p; p = p.parent) {
    if (ts.isImportDeclaration(p) || ts.isExportDeclaration(p) || ts.isImportEqualsDeclaration(p)) return false;
    if (ts.isTypeNode(p) && !ts.isExpressionWithTypeArguments(p)) return false;
  }
  return true;
}
