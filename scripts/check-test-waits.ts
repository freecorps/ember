// `bun run lint:test-waits` (docs/TESTING.md §2 and §3): the fixed waits in tests may only go down. A fixed wait is a pause
// of 100 ms or more whose length is written in the code: `await sleep(500)`, `new Promise((r) => setTimeout(r, 500))`. It is too long on
// a fast machine and too short on a slow one; wait for the event, or move the time.
//
// Each file has a budget in scripts/test-waits.json, the sum of its waits in ms when this check came. A file over its
// budget, or a new file with a wait, fails. A wait that has to be there is not counted when a comment on its line, or on
// the line above, says why: `// real time: <reason>`. `--update` lowers the budgets to what is there now; it never
// raises one.
//
// Not seen: a length that comes from a variable, and a pause made by a helper of another name.
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";

const LONG = 100;
const PAUSES = new Set(["sleep", "delay", "pause", "settle", "wait"]);
const REJECTS = /^(?:rej|fail|abort)/;
const REASON = /real time: *\S/;
const MENTIONS = /\b(?:setTimeout|sleep|delay|pause|settle|wait)\s*\(/;

export interface Wait {
  line: number;
  ms: number;
}

/** The number that `node` is as written: a literal, or literals multiplied. */
function numberOf(node: ts.Expression | undefined): number | null {
  if (!node) return null;
  if (ts.isParenthesizedExpression(node)) return numberOf(node.expression);
  if (ts.isNumericLiteral(node)) return Number(node.text);
  if (!ts.isBinaryExpression(node) || node.operatorToken.kind !== ts.SyntaxKind.AsteriskToken) return null;
  const [a, b] = [numberOf(node.left), numberOf(node.right)];
  return a === null || b === null ? null : a * b;
}

/** Whether a timer of `callback` only ends a pause: `r`, `() => r()`, `() => r(value)`. A guard that rejects is none: nobody waits for it. */
function onlyResolves(callback: ts.Expression): boolean {
  if (ts.isIdentifier(callback)) return !REJECTS.test(callback.text);
  if (!ts.isArrowFunction(callback)) return false;
  const body = ts.isVoidExpression(callback.body as ts.Node) ? (callback.body as ts.VoidExpression).expression : callback.body;
  return ts.isCallExpression(body) && ts.isIdentifier(body.expression) && !REJECTS.test(body.expression.text) && body.arguments.length <= 1;
}

export function waitsIn(path: string, text: string): Wait[] {
  if (!MENTIONS.test(text)) return [];
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, path.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const lines = text.split("\n");
  const waits: Wait[] = [];
  const visit = (node: ts.Node): void => {
    ts.forEachChild(node, visit);
    if (!ts.isCallExpression(node)) return;
    const callee = node.expression;
    const name = ts.isIdentifier(callee) ? callee.text : ts.isPropertyAccessExpression(callee) ? callee.name.text : "";
    const [first, second] = node.arguments;
    let ms: number | null = null;
    if (name === "setTimeout" && first && onlyResolves(first)) ms = numberOf(second);
    else if (PAUSES.has(name)) ms = numberOf(first);
    if (ms === null || ms < LONG) return;
    const line = source.getLineAndCharacterOfPosition(node.getStart(source)).line;
    const said = (n: number) => /\/\/|\/\*|^\s*\*/.test(lines[n] ?? "") && REASON.test(lines[n]!);
    if (!said(line) && !(/^\s*(?:\/\/|\/?\*)/.test(lines[line - 1] ?? "") && said(line - 1))) waits.push({ line: line + 1, ms });
  };
  visit(source);
  return waits;
}

export const isTest = (file: string): boolean => /^(?:packages|examples|apps|bench)\/(?:.*\/)?test\/.*\.tsx?$/.test(file) && !file.endsWith(".d.ts");

/** What is wrong with the files whose waits are `found`, given their budgets. */
export function overBudget(found: Record<string, Wait[]>, budgets: Record<string, number>): string[] {
  return Object.entries(found).flatMap(([file, waits]) => {
    const total = waits.reduce((sum, wait) => sum + wait.ms, 0);
    const budget = budgets[file] ?? 0;
    return total <= budget ? [] : [`${file}: ${total} ms of fixed waits, ${budget} are allowed (${waits.map((wait) => `line ${wait.line}: ${wait.ms}`).join(", ")})`];
  });
}

/** The budgets that `--update` writes: today's sums, never above what was allowed. */
export function lowered(found: Record<string, Wait[]>, budgets: Record<string, number>): Record<string, number> {
  return Object.fromEntries(
    Object.keys(budgets).sort().flatMap((file) => {
      const total = (found[file] ?? []).reduce((sum, wait) => sum + wait.ms, 0);
      return total ? [[file, Math.min(total, budgets[file]!)]] : [];
    }),
  );
}

export function scan(root: string): Record<string, Wait[]> {
  const files = execFileSync("git", ["ls-files", "--cached", "--others", "--exclude-standard", "packages", "examples", "apps", "bench"], { cwd: root, encoding: "utf8", maxBuffer: 1 << 26 }).split("\n");
  const found: Record<string, Wait[]> = {};
  for (const file of new Set(files.filter(isTest))) {
    let text: string;
    try {
      text = readFileSync(join(root, file), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue; // Deleted, and git does not know yet.
      throw error;
    }
    const waits = waitsIn(file, text);
    if (waits.length) found[file] = waits;
  }
  return found;
}

if (import.meta.main) {
  const root = join(import.meta.dir, "..");
  const path = join(root, "scripts", "test-waits.json");
  const budgets = JSON.parse(readFileSync(path, "utf8")) as Record<string, number>;
  const found = scan(root);
  if (process.argv.includes("--update")) writeFileSync(path, `${JSON.stringify(lowered(found, budgets), null, 2)}\n`);
  const problems = overBudget(found, budgets);
  if (problems.length) {
    console.error(problems.join("\n"));
    console.error("\nlint:test-waits: wait for the event, or move the stored time (docs/TESTING.md §2 and §3). A wait that has to be there says why, on its line or the one above: `// real time: <reason>`.");
    process.exit(1);
  }
  const total = Object.values(found).flat().reduce((sum, wait) => sum + wait.ms, 0);
  console.log(`lint:test-waits: no new fixed waits (${Math.round(total / 1000)} s are left from before).`);
}
