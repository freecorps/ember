// `bun run lint:turn-guard` (docs/design/partial-writes.md §4, #493): nothing in packages/*/src switches the guard against
// half-saved transactions off, or goes around it. The files are parsed with the TypeScript compiler, and the check fails on
//   - `foreign_keys` or `defer_foreign_keys` in a string or template literal outside packages/runtime/src/turn-guard.ts:
//     the first pragma set to OFF disables the guard, the second forgets that it is open, and a transaction that was
//     cut then commits;
//   - `transactionSync` (called, read as a value or destructured) in a file that RAW_TRANSACTIONS does not list, or more
//     often than it lists there: a shard's writes go through `DoSqlDriver.transaction`, which opens and closes the guard.
//     The counts only go down (slice 5 of the design moves those objects to the guard);
//   - a write through a storage's `.sql.exec` outside those files: a write that goes around the driver neither opens the
//     guard nor is counted. Only one literal `SELECT` passes, and the `SqlStorage` itself is handed to the readers of
//     SQL_READERS alone (an alias or a parameter would hide what runs on it).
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
  "packages/runtime/src/directory.ts": { uses: 34, why: "the shard catalog's buckets and root (slice 5)" },
  "packages/runtime/src/auth-outbox.ts": { uses: 9, why: "the Auth shards' outbox to the app shards (slice 5)" },
  "packages/runtime/src/replication.ts": { uses: 3, why: "the outbox of a replication source with its own storage (slice 5)" },
  "packages/runtime/src/system.ts": { uses: 1, why: "the System object (slice 5)" },
  "packages/auth/src/commands.ts": { uses: 5, why: "the Auth object's commands (slice 5)" },
  "packages/auth/src/worker.ts": { uses: 21, why: "the Auth object (slice 5)" },
  "packages/e2ee/src/kt/witness.ts": { uses: 3, why: "the KT witness's own object: the caller passes its transactionSync (slice 5)" },
};

/** The functions that may take a shard's `SqlStorage`: they read (`guardAtBoot`, before the driver may write; `dumpTables`, tests only). */
export const SQL_READERS: readonly string[] = ["allStoredMeta", "guardAtBoot", "dumpTables"];

const PRAGMA = /\b(?:defer_)?foreign_keys\b/i;
/** A file that matches none of these cannot break a rule. `\\u` and `\\x` keep files with escaped names. */
export const MENTIONS = /transactionSync|foreign_keys|storage\b[\s\S]{0,40}\bsql\b|\bsql\b[\s\S]{0,60}storage\b|\\[ux]/i;

/** The object of an access is a storage: `storage`, `ctx.storage`, `this.#storage`. */
const isStorage = (e: ts.Expression): boolean => {
  const name = ts.isPropertyAccessExpression(e) ? e.name.text : ts.isIdentifier(e) ? e.text : ts.isNonNullExpression(e) || ts.isParenthesizedExpression(e) ? null : "";
  return name === null ? isStorage((e as ts.NonNullExpression).expression) : /^#?storage$/.test(name);
};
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
  const line = (node: ts.Node) => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
  const visit = (node: ts.Node): void => {
    // The name anywhere in code: `s.transactionSync(…)`, `const { transactionSync } = s`, `{ transactionSync: … }`.
    if (ts.isIdentifier(node) && node.text === "transactionSync") raw.push(line(node));
    // `storage.sql`, `storage["sql"]` and `const { sql } = storage`.
    const access = (ts.isPropertyAccessExpression(node) && node.name.text === "sql") || (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression) && node.argumentExpression.text === "sql");
    if (access && isStorage((node as ts.PropertyAccessExpression | ts.ElementAccessExpression).expression)) {
      const what = directSql(node);
      if (what) direct.push({ line: line(node), what });
    }
    if (ts.isVariableDeclaration(node) && ts.isObjectBindingPattern(node.name) && node.initializer && isStorage(node.initializer) && node.name.elements.some((e) => (e.propertyName ?? e.name).getText(sf) === "sql")) {
      direct.push({ line: line(node), what: "hands the storage's SQL out" });
    }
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
  if (!allowed[path]) for (const d of direct) violations.push({ file: path, line: d.line, message: `${d.what}: a write there goes around the guard. Use the DoSqlDriver, or a literal SELECT` });
  const max = allowed[path]?.uses ?? 0;
  if (raw.length > max) {
    for (const line of max ? raw.slice(-1) : raw) {
      violations.push({
        file: path,
        line,
        message: `names transactionSync${max ? ` ${raw.length} times, ${max} are listed` : ""}: a raw transaction can be saved halfway when the memory limit stops it. Use DoSqlDriver.transaction, which guards it`,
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
