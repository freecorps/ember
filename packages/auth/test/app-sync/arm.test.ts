/**
 * #217 c5c review A m6: the app shard's alarm is armed for its auth inbox. `Shard` runs only in workerd, where no test
 * may decide anything from the alarm's state (#372), and the e2e tests (runtime `test/auth-inbox.test.ts`) only see
 * rows apply. So the wiring is pinned here, in Node, over `shard.ts`'s syntax tree (TypeScript's parser, as
 * `scripts/check-singletons.ts` reads the sources):
 *
 * - `armAlarm` reads the inbox's next time (`this.nextInboxAt = this.inboxAlarmAt()`) and pushes it as a candidate;
 * - every method that changes what that time depends on (a delivery, a skip, an inbox turn, an owed audit) drops the
 *   cached value (`this.nextInboxAt = undefined`), and the RPCs arm again after it.
 *
 * The walk's "alarm candidate" invariant checks the time itself (`inboxNextAt`). Seeds: the same check over the source
 * with one piece of the wiring removed (the candidate, a reset, an arm) reports it. A structural pin, not behaviour.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const SHARD = join(dirname(fileURLToPath(import.meta.url)), "../../../runtime/src/shard.ts");
/** What drops the cached time, and (RPCs) arms again. */
const RESETS: Record<string, { arms: boolean }> = { authInbox: { arms: true }, authInboxSkip: { arms: true }, authInboxTurn: { arms: false }, oweInboxAudit: { arms: false } };

/** The wiring's problems in `src` (empty: armed as above). */
function wiring(src: string): string[] {
  const file = ts.createSourceFile("shard.ts", src, ts.ScriptTarget.Latest, true);
  const methods = new Map<string, ts.Node>();
  const visit = (n: ts.Node): void => {
    if (ts.isClassDeclaration(n) && n.name?.text === "Shard") {
      for (const m of n.members) if (ts.isMethodDeclaration(m) && m.body && ts.isIdentifier(m.name)) methods.set(m.name.text, m.body);
      return;
    }
    ts.forEachChild(n, visit);
  };
  visit(file);
  const all = (n: ts.Node | undefined, ok: (x: ts.Node) => boolean): ts.Node[] => {
    const out: ts.Node[] = [];
    const walk = (x: ts.Node): void => {
      if (ok(x)) out.push(x);
      ts.forEachChild(x, walk);
    };
    if (n) walk(n);
    return out;
  };
  const text = (n: ts.Node) => n.getText(file).replace(/\s+/g, "");
  const assigns = (body: ts.Node | undefined, rhs: string) => all(body, (x) => ts.isBinaryExpression(x) && x.operatorToken.kind === ts.SyntaxKind.EqualsToken && text(x.left) === "this.nextInboxAt" && text(x.right) === rhs).length > 0;
  const calls = (body: ts.Node | undefined, callee: string) => all(body, (x) => ts.isCallExpression(x) && text(x.expression) === callee);
  const problems: string[] = [];
  const arm = methods.get("armAlarm");
  if (!arm) return ["no Shard.armAlarm"];
  if (!assigns(arm, "this.inboxAlarmAt()")) problems.push("armAlarm does not read the inbox's next time");
  if (!calls(arm, "candidates.push").some((c) => text(c).includes("this.nextInboxAt"))) problems.push("armAlarm does not push the inbox's time as a candidate");
  for (const [name, o] of Object.entries(RESETS)) {
    const body = methods.get(name);
    if (!body) problems.push(`no Shard.${name}`);
    else {
      if (!assigns(body, "undefined")) problems.push(`${name} keeps the inbox's cached time`);
      if (o.arms && !calls(body, "this.armAlarm").length) problems.push(`${name} does not arm again`);
    }
  }
  return problems;
}

describe("the auth inbox's alarm wiring in Shard (review A m6)", () => {
  const src = readFileSync(SHARD, "utf8");

  it("armAlarm reads and pushes the inbox's time; deliveries, skips, inbox turns and owed audits drop it, the RPCs arm again", () => {
    expect(wiring(src)).toEqual([]);
  });

  /** The source with `from` replaced once (the seed must apply). */
  const seeded = (from: string, to: string) => {
    expect(src.includes(from), from).toBe(true);
    return src.replace(from, to);
  };

  it("seeded: the candidate removed from armAlarm (the manual seed of round 1)", () => {
    expect(wiring(seeded("if (this.nextInboxAt !== null) candidates.push(Math.max(this.nextInboxAt, now));", ""))).toEqual(["armAlarm does not push the inbox's time as a candidate"]);
  });

  it("seeded: a delivery keeps the cached time", () => {
    const at = src.indexOf("async authInbox(");
    const reset = src.indexOf("this.nextInboxAt = undefined;", at);
    expect(wiring(src.slice(0, reset) + src.slice(reset + "this.nextInboxAt = undefined;".length))).toEqual(["authInbox keeps the inbox's cached time"]);
  });

  it("seeded: a delivery does not arm", () => {
    const at = src.indexOf("async authInbox(");
    const arm = src.indexOf("this.armAlarm();", at);
    expect(wiring(src.slice(0, arm) + src.slice(arm + "this.armAlarm();".length))).toEqual(["authInbox does not arm again"]);
  });
});
