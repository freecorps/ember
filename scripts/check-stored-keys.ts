// `bun run lint:stored-keys` (docs/design/key-format-4.md §5): the column of a row that holds an index's key is named in
// one place, `packages/server/src/storage.ts` (`keyColumn`, `indexOfKeyColumn`). What a column holds depends on the storage
// of its table, so code that writes the name itself would read or write another table's form. The check fails on a string,
// template or regular expression with `_k_` in it, in packages/*/src and apps/*/src, anywhere else. Comments may name it.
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

const NAME = "_k_";

const holdsName = (node: ts.Node): boolean => {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateHead(node) || ts.isTemplateMiddleOrTemplateTail(node)) return node.text.includes(NAME);
  if (ts.isRegularExpressionLiteral(node) || ts.isJsxText(node)) return node.text.includes(NAME);
  return ts.isIdentifier(node) && node.text.startsWith(NAME);
};

/** The places of one file (`path` relative to the repo root) that name a key column. */
export function checkFile(path: string, text: string): Violation[] {
  if (path in KEY_COLUMN_FILES || !text.includes(NAME)) return [];
  const sf = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, path.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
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
    const p = join(dir, name);
    if (statSync(p).isDirectory()) return sourceFiles(p);
    return /\.(tsx?|mts|jsx?|mjs|cjs)$/.test(name) && !name.endsWith(".d.ts") ? [p] : [];
  });
}

/** Every violation in packages/*\/src and apps/*\/src of the repo at `root`. */
export function checkRepo(root: string): Violation[] {
  return ["packages", "apps"].flatMap((group) =>
    readdirSync(join(root, group)).flatMap((name) => {
      const src = join(root, group, name, "src");
      if (!existsSync(src)) return [];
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
  console.log("lint:stored-keys: the columns of index keys are named in one place.");
}
