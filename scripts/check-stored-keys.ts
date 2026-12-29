// `bun run lint:stored-keys` (docs/design/key-format-4.md §5): the column of a row that holds an index's key is named in
// one place, `packages/server/src/storage.ts` (`keyColumn`, `indexOfKeyColumn`). What a column holds depends on the storage
// of its table, so code that writes the name itself would read or write another table's form. The check fails on a string,
// template or regular expression that names one (`_k_`, `_t_`, `_s_`, `_own_`, or `_k` and `_t` by themselves, to be put together), in packages/*/src, apps/*/src
// and bench/*, anywhere else. It sees names, against an accident: not one that is put together in another way, nor code that asks for the
// column and then takes it for the whole key (#1027 had one, in the due indexes). Comments and tests may name it: a test says what a format is.
//
// It also keeps the way from a time or an id to a `_rowid` in that file (`rowidOf`, `rowidOfId`, `rowidSql`, ...): a table counts µs or
// 1/4096 ms (docs/design/compact-import.md §3), and code that multiplies by 1000 itself would look in the wrong place of the other kind.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript";

export interface Violation {
  file: string;
  line: number;
  message: string;
}

/** Files that may name a key column, and why. */
export const KEY_COLUMN_FILES: Record<string, string> = {
  "packages/server/src/storage.ts": "keyColumn and indexOfKeyColumn: the one place",
  "packages/offline/src/indexeddb.ts": "a property of its own IndexedDB records, which hold the whole key in every format",
};

/** Files that may ask an id for its µs (`idMicros`), and why. */
export const ID_MICROS_FILES: Record<string, string> = {
  "packages/server/src/storage.ts": "rowidOfId: the one place that makes a `_rowid` of it",
  "packages/server/src/ids.ts": "defines it",
  "packages/server/src/engine.ts": "the time of an id of the caller's, checked against the clock; its place is rowidAt",
  "packages/server/src/local-mutation.ts": "the same on a client, whose documents have no `_rowid`",
};
const ROWIDS = "packages/server/src/storage.ts";

/** `_k_by_org`, `_t_by_org`, and `_k` alone (`"_k" + "_"`, `LIKE '\\_k\\_%'`, `/^_k[_]/`); not `top_k_results`. */
const NAME = /(?<![A-Za-z0-9])_(?:[kt](?![A-Za-z0-9])|(?:s|own)_)/;

const holdsName = (node: ts.Node): boolean => {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateHead(node) || ts.isTemplateMiddleOrTemplateTail(node)) return NAME.test(node.text);
  if (ts.isRegularExpressionLiteral(node) || ts.isJsxText(node)) return NAME.test(node.text);
  // (`_k` or `_t` is what a destructuring calls a name it throws away.)
  return ts.isIdentifier(node) && /^_(?:[kts]|own)_/.test(node.text);
};

/** The places of one file (`path` relative to the repo root) that name a key column, or make a `_rowid`, where it may not. */
export const checkFile = (path: string, text: string): Violation[] => [...(path in KEY_COLUMN_FILES ? [] : namesIn(path, text)), ...rowidsIn(path, text)];

const parse = (path: string, text: string) => ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, path.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);

/** In SQL: a creation time that is multiplied, or a `_rowid` that is divided. */
const SCALED = /_creationTime\\?["'`]?\)?\s*\*(?!\/)|_rowid\\?["'`]?\)?\s*\/(?![*/])/;
/** The same in code: `doc._creationTime * 1000`, `Number(r._rowid) / 1000`. */
const scales = (node: ts.Node, sf: ts.SourceFile): boolean =>
  ts.isBinaryExpression(node) &&
  ((node.operatorToken.kind === ts.SyntaxKind.AsteriskToken && [node.left, node.right].some((x) => /\b_creationTime\)*$/.test(x.getText(sf)))) ||
    (node.operatorToken.kind === ts.SyntaxKind.SlashToken && /\b_rowid\)*$/.test(node.left.getText(sf))));

/** Every place in the code of a file that turns a time or an id into a `_rowid`, or back, by itself. */
export function rowidsIn(path: string, text: string): Violation[] {
  if (path === ROWIDS || !/idMicros|_creationTime|_rowid/.test(text)) return [];
  const sf = parse(path, text);
  const out: Violation[] = [];
  const say = (node: ts.Node, what: string) => out.push({ file: path, line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1, message: `${what} (${node.getText(sf).slice(0, 80)}): a table's _rowid counts µs or 1/4096 ms, ask ${ROWIDS} (rowidOf, timeOf, rowidOfId, rowidSql, timeSql) with the table's storage` });
  const visit = (node: ts.Node): void => {
    if (!(path in ID_MICROS_FILES) && ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "idMicros") say(node, "asks an id for its µs");
    if (scales(node, sf)) say(node, "makes a _rowid of a time, or a time of a _rowid");
    if ((ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateHead(node) || ts.isTemplateMiddleOrTemplateTail(node)) && SCALED.test(node.text)) say(node, "makes a _rowid of a time, or a time of a _rowid, in SQL");
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

/** Every place in the code of a file that names a key column. */
export function namesIn(path: string, text: string): Violation[] {
  if (!NAME.test(text)) return [];
  const sf = parse(path, text);
  const out: Violation[] = [];
  const visit = (node: ts.Node): void => {
    if (holdsName(node)) {
      out.push({ file: path, line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1, message: `names an index key's column (${node.getText(sf).slice(0, 80)}): ask keyColumn (packages/server/src/storage.ts), or storedKeys (ddl.ts) when the fields matter too, with the table's storage` });
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return out;
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    if (name === "node_modules" || name === "test") return [];
    const p = join(dir, name);
    if (statSync(p).isDirectory()) return sourceFiles(p);
    return /\.(tsx?|mts|jsx?|mjs|cjs)$/.test(name) && !name.endsWith(".d.ts") ? [p] : [];
  });
}

/** Every violation in packages/*\/src, apps/*\/src and bench/* of the repo at `root`. */
export function checkRepo(root: string): Violation[] {
  return ["packages", "apps", "bench"].flatMap((group) =>
    readdirSync(join(root, group)).flatMap((name) => {
      const src = group === "bench" ? join(root, group, name) : join(root, group, name, "src");
      if (!existsSync(src) || !statSync(src).isDirectory()) return [];
      return sourceFiles(src).flatMap((f) => checkFile(relative(root, f).split("\\").join("/"), readFileSync(f, "utf8")));
    }),
  );
}

if (import.meta.main) {
  const violations = checkRepo(join(import.meta.dir, ".."));
  if (violations.length) {
    for (const v of violations) console.error(`${v.file}:${v.line}: ${v.message}`);
    console.error(`\nlint:stored-keys: ${violations.length} problem(s) (scripts/check-stored-keys.ts).`);
    process.exit(1);
  }
  console.log("lint:stored-keys: the columns of index keys are named, and rowids made, in one place.");
}
