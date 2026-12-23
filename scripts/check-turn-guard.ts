// `bun run lint:turn-guard` (docs/design/partial-writes.md §4, #493): nothing in packages/*/src switches the guard against
// half-saved transactions off, or goes around it. The files are parsed with the TypeScript compiler, and the check fails on
//   - `foreign_keys` or `defer_foreign_keys` in a string or template literal outside packages/runtime/src/turn-guard.ts:
//     the first pragma set to OFF disables the guard, the second forgets that it is open, and a transaction that was
//     cut then commits;
//   - `transactionSync` (called, read as a value or destructured) in a file that RAW_TRANSACTIONS does not list, or more
//     often than it lists there: a shard's writes go through `DoSqlDriver.transaction`, every other object's through
//     `guarded` (packages/server/src/turn-guard.ts), which open and close the guard;
//   - a write through a storage's `.sql.exec` outside those files: a write that goes around the driver neither opens the
//     guard nor is counted. Only one literal `SELECT` passes, and the `SqlStorage` itself is handed to the readers of
//     SQL_READERS alone (an alias or a parameter would hide what runs on it). A storage is known by its name (`storage`), by
//     its written type (`DurableObjectStorage`), or as another name of one (`const s = this.ctx.storage`), in the whole
//     file. Not followed: a storage from a function's return value, one typed by an alias or an interface of another
//     name, and `any`.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript";

export interface Violation {
  file: string;
  line: number;
  message: string;
}

const GUARD_FILE = "packages/runtime/src/turn-guard.ts";
/** Files that name `transactionSync` in code, and how many times. */
export const RAW_TRANSACTIONS: Record<string, { uses: number; why: string }> = {
  "packages/runtime/src/sql-driver.ts": { uses: 1, why: "DoSqlDriver.transaction: the guarded one" },
  "packages/runtime/src/admin-sql.ts": { uses: 1, why: "a read that always rolls back" },
  "packages/server/src/turn-guard.ts": { uses: 2, why: "`guarded`: the guarded one of every object that is not an app shard" },
  "packages/e2ee/src/kt/witness.ts": { uses: 1, why: "the caller's own, handed to `guarded`" },
};

/** The functions that may take a shard's `SqlStorage`: they read (`guardAtBoot`, before the driver may write; `dumpTables`, tests only). */
export const SQL_READERS: readonly string[] = ["allStoredMeta", "guardAtBoot", "dumpTables"];

const PRAGMA = /\b(?:defer_)?foreign_keys\b/i;
/** A file that matches none of these cannot break a rule. `\\u` and `\\x` keep files with escaped names. */
export const MENTIONS = /transactionSync|foreign_keys|storage\b[\s\S]*\bsql\b|\bsql\b[\s\S]*storage\b|\\[ux]/i;

/** The object of an access is a storage: `storage`, `ctx.storage`, `this.#storage`, or a name the file gives to one (`storageNames`). */
const isStorage = (e: ts.Expression, names: ReadonlySet<string>): boolean => {
  if (ts.isNonNullExpression(e) || ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isSatisfiesExpression(e)) return isStorage(e.expression, names);
  if (ts.isConditionalExpression(e)) return isStorage(e.whenTrue, names) || isStorage(e.whenFalse, names);
  if (ts.isBinaryExpression(e) && [ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.AmpersandAmpersandToken].includes(e.operatorToken.kind)) return isStorage(e.left, names) || isStorage(e.right, names);
  const name = ts.isPropertyAccessExpression(e) ? e.name.text : ts.isIdentifier(e) ? e.text : ts.isElementAccessExpression(e) && ts.isStringLiteralLike(e.argumentExpression) ? e.argumentExpression.text : "";
  return /^#?storage$/.test(name) || names.has(name);
};
/** The other names one file has for a storage: `const st = ctx.storage`, `const { storage: st } = ctx`, `this.st = ctx.storage`, `(st: DurableObjectStorage)`. By name, in the whole file. */
function storageNames(sf: ts.SourceFile): Set<string> {
  const names = new Set<string>();
  const add = (n: ts.Node): void => {
    if (ts.isIdentifier(n) || ts.isPrivateIdentifier(n)) names.add(n.text);
    else if (ts.isPropertyAccessExpression(n)) names.add(n.name.text);
  };
  const visit = (node: ts.Node): void => {
    if ((ts.isVariableDeclaration(node) || ts.isParameter(node) || ts.isPropertyDeclaration(node) || ts.isPropertySignature(node)) && ((node.type && /\bDurableObjectStorage\b/.test(node.type.getText(sf))) || ("initializer" in node && node.initializer && isStorage(node.initializer as ts.Expression, names)))) add(node.name);
    if (ts.isBindingElement(node) && node.propertyName && /^["']?storage["']?$/.test(node.propertyName.getText(sf))) add(node.name);
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && isStorage(node.right, names)) add(node.left);
    ts.forEachChild(node, visit);
  };
  // Again while a pass finds more: a name given to a name.
  for (let n = -1; n < names.size; ) {
    n = names.size;
    visit(sf);
  }
  return names;
}
/** The elements that take a storage's `sql` out: `{ sql }` of a storage, `{ storage: { sql } }` of anything. */
function sqlTaken(p: ts.BindingName, ofStorage: boolean): ts.BindingElement[] {
  if (!ts.isObjectBindingPattern(p)) return [];
  return p.elements.flatMap((e) => {
    const key = (e.propertyName ?? e.name).getText().replace(/^["']|["']$/g, "");
    return ofStorage && key === "sql" ? [e] : sqlTaken(e.name, key === "storage");
  });
}
/** What the storage's `sql` at `node` is used for: null when it cannot write. */
function directSql(node: ts.Node): string | null {
  const p = node.parent;
  if (ts.isPropertyAccessExpression(p) && p.expression === node) {
    if (p.name.text === "databaseSize") return null;
    const call = p.parent;
    const sql = p.name.text === "exec" && ts.isCallExpression(call) && call.expression === p ? call.arguments[0] : undefined;
    // One whole literal: a template's or a sum's other parts could hold a second statement.
    if (sql && ts.isStringLiteralLike(sql) && /^\s*SELECT\b[^;]*;?\s*$/i.test(sql.text)) return null;
    return "runs SQL that is not one literal SELECT on the storage";
  }
  if (ts.isCallExpression(p) && ts.isIdentifier(p.expression) && SQL_READERS.includes(p.expression.text)) return null;
  return "hands the storage's SQL out";
}

/**
 * Every use of `transactionSync` in the code of one file (declarations of a type's member included), its uses of a
 * storage's SQL that may write, and its violations of the pragma rule.
 */
export function scanFile(path: string, text: string): { raw: number[]; direct: Array<{ line: number; what: string }>; violations: Violation[] } {
  const sf = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, path.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const raw: number[] = [];
  const direct: Array<{ line: number; what: string }> = [];
  const violations: Violation[] = [];
  const names = storageNames(sf);
  const line = (node: ts.Node) => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
  const visit = (node: ts.Node): void => {
    // The name anywhere in code: `s.transactionSync(…)`, `const { transactionSync } = s`, `{ transactionSync: … }`.
    if (ts.isIdentifier(node) && node.text === "transactionSync") raw.push(line(node));
    // `storage.sql`, `storage["sql"]`, `const { sql } = storage` and `({ sql }: DurableObjectStorage) =>`.
    const access = (ts.isPropertyAccessExpression(node) && node.name.text === "sql") || (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression) && node.argumentExpression.text === "sql");
    if (access && isStorage((node as ts.PropertyAccessExpression | ts.ElementAccessExpression).expression, names)) {
      const what = directSql(node);
      if (what) direct.push({ line: line(node), what });
    }
    if ((ts.isVariableDeclaration(node) || ts.isParameter(node)) && ts.isObjectBindingPattern(node.name)) for (const e of sqlTaken(node.name, (node.type !== undefined && /\bDurableObjectStorage\b/.test(node.type.getText(sf))) || (node.initializer !== undefined && isStorage(node.initializer, names)))) direct.push({ line: line(e), what: "hands the storage's SQL out" });
    if (ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) {
      // `s["transactionSync"]`; the name in a type (`Pick<…, "transactionSync">`) calls nothing.
      if (node.text === "transactionSync" && !ts.isLiteralTypeNode(node.parent)) raw.push(line(node));
      if (path !== GUARD_FILE && PRAGMA.test(node.text)) {
        violations.push({ file: path, line: line(node), message: `${PRAGMA.exec(node.text)![0]} in SQL: turning it off disables the guard against half-saved transactions (${GUARD_FILE})` });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return { raw, direct, violations };
}

/** The violations of one file, against the count it is allowed. */
export function checkFile(path: string, text: string, allowed: Record<string, { uses: number }> = RAW_TRANSACTIONS): Violation[] {
  const { raw, direct, violations } = scanFile(path, text);
  if (!allowed[path]) for (const d of direct) violations.push({ file: path, line: d.line, message: `${d.what}: a write there goes around the guard. Use the DoSqlDriver, or guarded (@freecorps/ember-server/turn-guard) in another object, or a literal SELECT` });
  const max = allowed[path]?.uses ?? 0;
  if (raw.length > max) {
    for (const line of max ? raw.slice(-1) : raw) {
      violations.push({
        file: path,
        line,
        message: `names transactionSync${max ? ` ${raw.length} times, ${max} are listed` : ""}: a raw transaction can be saved halfway when the memory limit stops it. Use DoSqlDriver.transaction, or guarded (@freecorps/ember-server/turn-guard) in another object`,
      });
    }
  } else if (raw.length < max) violations.push({ file: path, line: 1, message: `names transactionSync ${raw.length} times and ${max} are listed: lower its count in scripts/check-turn-guard.ts` });
  return violations;
}

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) return sourceFiles(p);
    return /\.(ts|tsx|mts|js|mjs)$/.test(name) && !name.endsWith(".d.ts") ? [p] : [];
  });
}

/** Every violation in packages/*\/src of the repo at `root`. */
export function checkRepo(root: string): Violation[] {
  const out: Violation[] = [];
  const seen = new Set<string>();
  for (const pkg of readdirSync(join(root, "packages"))) {
    const src = join(root, "packages", pkg, "src");
    if (!statSync(src, { throwIfNoEntry: false })?.isDirectory()) continue;
    for (const f of sourceFiles(src)) {
      const path = relative(root, f).split("\\").join("/");
      const text = readFileSync(f, "utf8");
      if (!MENTIONS.test(text)) continue;
      seen.add(path);
      out.push(...checkFile(path, text));
    }
  }
  for (const path of Object.keys(RAW_TRANSACTIONS)) if (!seen.has(path)) out.push({ file: path, line: 1, message: "is listed in scripts/check-turn-guard.ts and names no transactionSync: remove its entry" });
  return out;
}

if (import.meta.main) {
  const violations = checkRepo(join(import.meta.dir, ".."));
  if (violations.length) {
    for (const v of violations) console.error(`${v.file}:${v.line}: ${v.message}`);
    console.error(`\nlint:turn-guard: ${violations.length} problem(s) (docs/design/partial-writes.md §4, scripts/check-turn-guard.ts).`);
    process.exit(1);
  }
  console.log("lint:turn-guard: no pragma switches the transaction guard off, and no new raw transaction goes around it.");
}
