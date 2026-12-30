// The actions that the app gives the scheduler, or a cron (`ember migrate convex`, #1042). Convex runs a scheduled action at most once: one
// that fails, or is lost, is not tried again. Ember runs it at least once, so what it does outside (an email, a charge) may be done twice.
// Whether that matters only the app knows, and an app that schedules one mostly schedules many: they are one item, to review.
import ts from "typescript";
import type { Analysis } from "./analyze.ts";
import { methodOf, References } from "./crons.ts";

const CRONS = new Set(["interval", "hourly", "daily", "weekly", "monthly", "cron"]);
/** How many are named: the report is read by people. */
const NAMED = 12;

export function runOnceItem(a: Analysis): void {
  const refs = new References(a);
  const found = new Map<string, ts.CallExpression>();
  /** `ctx.scheduler`, `scheduler`, or a `const` that holds it. */
  const isScheduler = (on: ts.Expression): boolean => {
    if ((ts.isPropertyAccessExpression(on) ? on.name : on).getText() === "scheduler") return true;
    const held = ts.isIdentifier(on) ? a.constInit(on) : undefined;
    return !!held && ts.isPropertyAccessExpression(held) && held.name.text === "scheduler";
  };
  /** Both of `late ? internal.a : internal.b`. */
  const each = (ref: ts.Expression): ts.Expression[] =>
    ts.isParenthesizedExpression(ref) ? each(ref.expression) : ts.isConditionalExpression(ref) ? [...each(ref.whenTrue), ...each(ref.whenFalse)] : [ref];
  /** What the call gives the scheduler: `ctx.scheduler.runAfter(0, ref, args)`, `crons.daily("name", { hourUTC: 9 }, ref)`. */
  const given = (n: ts.CallExpression): ts.Expression | undefined => {
    const m = methodOf(n);
    if (!m) return undefined;
    if ((m.name === "runAfter" || m.name === "runAt") && isScheduler(m.on)) return n.arguments[1];
    if (!CRONS.has(m.name) || !ts.isIdentifier(m.on)) return undefined;
    const made = a.constInit(m.on);
    return made && ts.isCallExpression(made) && a.importOf(made.expression)?.name === "cronJobs" ? n.arguments[2] : undefined;
  };
  a.eachFile((sf) => {
    const visit = (n: ts.Node): void => {
      const args = ts.isCallExpression(n) ? given(n) : undefined;
      for (const ref of args ? each(args) : []) {
        if (!isAction(a, refs, ref)) continue;
        const name = refs.nameOf(ref) ?? ref.getText();
        if (!found.has(name)) found.set(name, n as ts.CallExpression);
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  });
  const [first] = found.values();
  if (!first) return;
  const names = [...found].slice(0, NAMED).map(([name, at]) => `\`${name}\` (${a.where(at)})`);
  const more = found.size > NAMED ? ` and ${found.size - NAMED} more` : "";
  a.find(first, "review", "scheduled-actions", `${found.size === 1 ? "an action is" : `${found.size} actions are`} run by the scheduler or a cron: ${names.join(", ")}${more}. Convex runs such an action at most once. Ember runs it at least once: one that throws is tried again, and so is one whose run was lost. For each that must not do its work twice (an email, a charge), write \`action({ atMostOnce: true, ... })\`, or give the service an idempotency key`);
}

/** By its definition, or by the type of the reference (one that a function is given, or a builder that is not known). */
function isAction(a: Analysis, refs: References, ref: ts.Expression): boolean {
  const h = refs.handler(ref);
  if (h) return h.kind === "action";
  const kind = a.checker.getTypeAtLocation(ref).getProperty("_type");
  const type = kind && a.checker.getTypeOfSymbolAtLocation(kind, ref);
  return !!type && type.isStringLiteral() && type.value === "action";
}
