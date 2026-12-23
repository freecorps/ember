/**
 * #561: no alarm is set to the present millisecond, which may be the time of the alarm that is firing (runtime
 * `src/alarm-time.ts`). What the rule does is tested in workerd (runtime `test/alarm-time.test.ts`); that every alarm
 * write of every package goes through it is pinned here, over the syntax tree of every package's `src`, as #482 pins
 * `Shard.writeAlarm` (`arm.test.ts`).
 *
 * A write is `<storage>.setAlarm(<time>, …)`, whose time is one of: `alarmTime(…)`; its own formula, `Math.max(…,
 * Date.now() + 1)`, for a package that cannot import it; a `const` made of those (or of null, in a conditional); or a field
 * that the statement right before assigned one of those. Any other way to name `setAlarm` (taken out of its object, bound,
 * by a string, in an optional call, with spread arguments) is refused, since nothing here can follow it. A name put
 * together at run time is not seen.
 */
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const PACKAGES = join(dirname(fileURLToPath(import.meta.url)), "../../..");
/** The outbox's wrap of an app's storage hands on what the app's own code gave it: the time is the app's. */
const FORWARDS = `if (p === "setAlarm") return (...a: Parameters<DurableObjectStorage["setAlarm"]>) => (noticed(), target.setAlarm(...a));`;

const bare = (e: ts.Expression): ts.Expression => (ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isNonNullExpression(e) || ts.isSatisfiesExpression(e) ? bare(e.expression) : e);
const isCallTo = (e: ts.Expression, text: string): e is ts.CallExpression => ts.isCallExpression(e) && !e.questionDotToken && e.expression.getText() === text;

/** `Date.now() + 1`. */
function nextMs(e: ts.Expression): boolean {
  const x = bare(e);
  return ts.isBinaryExpression(x) && x.operatorToken.kind === ts.SyntaxKind.PlusToken && isCallTo(bare(x.left), "Date.now") && x.right.getText() === "1";
}
/** The `const` that `name` is where `at` reads it: the nearest declaration around it. */
function constOf(at: ts.Node, name: string): ts.Expression | undefined {
  for (let n: ts.Node | undefined = at.parent; n; n = n.parent) {
    if (ts.isFunctionLike(n) && n.parameters.some((p) => p.name.getText() === name)) return undefined;
    if (!ts.isBlock(n) && !ts.isSourceFile(n)) continue;
    for (const s of n.statements) {
      if (!ts.isVariableStatement(s)) continue;
      const d = s.declarationList.declarations.find((x) => x.name.getText() === name);
      if (d) return s.declarationList.flags & ts.NodeFlags.Const ? d.initializer : undefined;
    }
  }
  return undefined;
}
/** What the statement right before `at`'s assigned to the field `text`. */
function assignedBefore(at: ts.Node, text: string): ts.Expression | undefined {
  let s: ts.Node = at;
  while (s.parent && !ts.isBlock(s.parent)) s = s.parent;
  if (!s.parent) return undefined;
  const all = (s.parent as ts.Block).statements;
  const before = all[all.indexOf(s as ts.Statement) - 1];
  const e = before && ts.isExpressionStatement(before) ? before.expression : undefined;
  return e && ts.isBinaryExpression(e) && e.operatorToken.kind === ts.SyntaxKind.EqualsToken && e.left.getText() === text ? e.right : undefined;
}
/** Whether `e` is a time the rule gave. `orNull`: null too (a conditional that then sets no alarm). */
function ruled(e: ts.Expression, orNull = false): boolean {
  const x = bare(e);
  if (x.kind === ts.SyntaxKind.NullKeyword) return orNull;
  if (ts.isConditionalExpression(x)) return ruled(x.whenTrue, orNull) && ruled(x.whenFalse, orNull);
  if (isCallTo(x, "alarmTime")) return true;
  if (isCallTo(x, "Math.max")) return !x.arguments.some(ts.isSpreadElement) && x.arguments.some(nextMs);
  if (ts.isIdentifier(x)) {
    const c = constOf(x, x.text);
    return c !== undefined && ruled(c, true);
  }
  if (ts.isPropertyAccessExpression(x)) {
    const v = assignedBefore(x, x.getText());
    return v !== undefined && ruled(v);
  }
  return false;
}

/** The alarm writes of `src`: how many go through the rule, how many are the wrap's, and the line of each other mention. */
function alarmWrites(src: string, name = "x.ts"): { ruled: number; forwards: number; others: string[] } {
  const file = ts.createSourceFile(name, src, ts.ScriptTarget.Latest, true);
  const out = { ruled: 0, forwards: 0, others: [] as string[] };
  // A file read in the wrong language gives a tree with pieces missing, not an error.
  if ((file as unknown as { parseDiagnostics: unknown[] }).parseDiagnostics.length) out.others.push("does not parse");
  const visit = (n: ts.Node): void => {
    if (ts.isTypeNode(n) && !ts.isExpressionWithTypeArguments(n)) return;
    if (ts.isIfStatement(n) && n.getText() === FORWARDS) return void out.forwards++;
    if ((ts.isIdentifier(n) || ts.isStringLiteralLike(n)) && n.text === "setAlarm") {
      const line = file.getLineAndCharacterOfPosition(n.getStart(file)).line;
      const access = n.parent;
      const call = access.parent;
      const plain = ts.isPropertyAccessExpression(access) && access.name === n && !access.questionDotToken && ts.isCallExpression(call) && call.expression === access && !call.questionDotToken;
      const time = plain ? call.arguments[0] : undefined;
      if (time && !ts.isSpreadElement(time) && ruled(time)) out.ruled++;
      else out.others.push(`${line + 1}: ${src.split("\n")[line]!.trim()}`);
    }
    ts.forEachChild(n, visit);
  };
  visit(file);
  return out;
}

describe("every alarm write of every package goes through the rule (#561)", () => {
  it("packages/*/src", () => {
    const seen = new Map<string, ReturnType<typeof alarmWrites>>();
    for (const p of readdirSync(PACKAGES, { withFileTypes: true })) {
      if (!p.isDirectory()) continue;
      let files: string[] = [];
      try {
        files = readdirSync(join(PACKAGES, p.name, "src"), { recursive: true, encoding: "utf8" });
      } catch {
        continue; // no src
      }
      for (const f of files) {
        if (!/\.[cm]?[jt]sx?$/.test(f)) continue;
        const path = join(PACKAGES, p.name, "src", f);
        const src = readFileSync(path, "utf8");
        if (src.includes("setAlarm")) seen.set(relative(PACKAGES, path).replaceAll("\\", "/"), alarmWrites(src, f));
      }
    }
    const all = [...seen];
    expect(all.flatMap(([f, r]) => r.others.map((o) => `${f}:${o}`))).toEqual([]);
    expect(all.flatMap(([f, r]) => (r.forwards ? [[f, r.forwards]] : []))).toEqual([["runtime/src/auth-outbox.ts", 1]]);
    expect(all.filter(([, r]) => r.ruled).map(([f]) => f).sort()).toEqual(["auth/src/worker.ts", "runtime/src/auth-outbox.ts", "runtime/src/directory.ts", "runtime/src/shard.ts", "runtime/src/system.ts"]);
  });

  it.each([
    "storage.setAlarm(alarmTime(at));",
    "storage.setAlarm (alarmTime(at), { allowConcurrency: true });",
    "storage.setAlarm(Math.max(at, Date.now() + 1));",
    "const time = at === null ? null : alarmTime(at); void (time === null ? storage.deleteAlarm() : storage.setAlarm(time));",
    "{ this.at = alarmTime(at); void storage.setAlarm(this.at); }",
    "type S = Pick<DurableObjectStorage, 'setAlarm'>; // storage.setAlarm(at)",
  ])("taken: %s", (src) => expect(alarmWrites(src).others).toEqual([]));

  it.each([
    "storage.setAlarm(at);",
    "storage.setAlarm(Date.now());",
    "storage.setAlarm(Math.max(at, Date.now()));",
    "storage.setAlarm(Math.max(...times, Date.now() + 1));",
    "storage.setAlarm();",
    "storage.setAlarm (at);",
    "storage\n  .setAlarm(at);",
    "storage.setAlarm(alarmTime(at)); storage.setAlarm(at);",
    "const { setAlarm } = storage;",
    "const { setAlarm: arm } = storage;",
    "const arm = storage.setAlarm;",
    "storage.setAlarm.bind(storage);",
    "storage.setAlarm.call(storage, alarmTime(at));",
    'storage["setAlarm"](alarmTime(at));',
    'const { ["setAlarm"]: arm } = storage;',
    "storage.setAlarm?.(alarmTime(at));",
    "storage?.setAlarm(alarmTime(at));",
    "storage.setAlarm(...args);",
    "storage.setAlarm(...[alarmTime(at)]);",
    "storage.setAlarm(time);",
    "const time = Date.now(); storage.setAlarm(time);",
    "let time = alarmTime(at); time = at; storage.setAlarm(time);",
    "const time = alarmTime(at); const arm = (time: number) => storage.setAlarm(time);",
    "const time = alarmTime(at); { const time = at; storage.setAlarm(time); }",
    "storage.setAlarm(this.at);",
    "{ this.at = alarmTime(at); this.at = at; storage.setAlarm(this.at); }",
    "storage.setAlarm(late ? alarmTime(at) : at);",
    "storage.setAlarm(null);",
    "storage.setAlarm(alarmTime(at);",
    FORWARDS.replace("...a));", "a[0]));"),
  ])("refused: %s", (src) => expect(alarmWrites(src).others.length).toBeGreaterThan(0));
});
