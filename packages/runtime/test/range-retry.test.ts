// #225. One immutable mutation with two indistinguishable deliveries at the
// original owner. Each would produce a different version if allowed to run.
// Stay inside retention. An old socket or restored queue may still deliver.
import { rangeRetry, type RangePrior } from "@freecorps/ember-server";
import { expect, it } from "vitest";
import { exploreFreeze } from "./range-frozen.ts";
import { exploreSeal } from "./range-seal.ts";

type History = "fresh" | "miss" | "hit" | "unavailable" | "foreign";
type Fault = "early-answer" | "drop-result" | "skip-dedup" | "retire-on-ack" |
  "placement-first" | "unknown-miss" | "foreign-hit" | "cross-owner";
type State = {
  pending: string | null;
  stored: string | null;
  remote: boolean;
  answer: string | null;
  // Oracle only. Never used to decide whether to execute.
  effects: number;
  first: string | null;
};
const initial: State = { pending: null, stored: null, remote: false, answer: null, effects: 0, first: null };
const old = "legacy v7";
const key = { key: "request", token: 3 };

function decide(s: State, history: History, fault?: Fault) {
  if (fault === "placement-first" && s.remote) return null;
  const prior: RangePrior = history === "fresh" ? "fresh"
    : history === "unavailable" ? (fault === "unknown-miss" ? "fresh" : null)
    : history === "foreign" ? { ...key, key: fault === "foreign-hit" ? key.key : "another", result: "other" }
    : { ...key, result: history === "hit" ? old : null };
  const stored = s.stored && fault !== "skip-dedup" ? { ...key, result: s.stored } : null;
  const decision = rangeRetry(key, stored, prior, () => !s.remote || fault === "cross-owner");
  return decision.kind === "replay" ? decision.result : decision.kind === "execute" ? "execute" : null;
}

function* steps(s: State, history: History, fault?: Fault): Generator<[string, State]> {
  if (s.pending) {
    yield ["crash before flush", { ...s, pending: null }];
    if (fault === "early-answer") yield ["reply before flush", { ...s, answer: s.pending }];
    const committed = { ...s, pending: null, stored: fault === "drop-result" ? null : s.pending,
      effects: s.effects + 1, first: s.first ?? s.pending };
    yield ["commit and lose reply", committed];
    yield ["commit and reply", { ...committed, answer: s.pending }];
    return;
  }
  // Placement changes independently of the decision. This is a fact at
  // lookup, not a protocol for moving the row.
  yield ["change placement", { ...s, remote: !s.remote }];
  if (s.answer) {
    yield ["lose response", { ...s, answer: null }];
    yield ["late ack", { ...s, stored: fault === "retire-on-ack" ? null : s.stored }];
  }
  const action = decide(s, history, fault);
  if (action === "execute") {
    for (const version of ["A v8", "B v9"]) yield ["deliver " + version, { ...s, pending: version }];
  } else if (action !== null) yield ["replay", { ...s, answer: action }];
  else yield ["refuse", s];
}

function explore(history: History, fault?: Fault) {
  const queue = [{ state: initial, path: [] as string[] }];
  const visited = new Set<string>();
  const witnesses = new Map<string, string[]>();
  let recovered = 0;
  for (const { state, path } of queue) {
    const id = JSON.stringify(state);
    if (visited.has(id)) continue;
    visited.add(id);
    const expected = history === "hit" ? old : state.first;
    const blocked = history === "unavailable" || history === "foreign" || state.remote;
    for (const [event, next] of steps(state, history, fault)) {
      const record = (error: string) => {
        if (!witnesses.has(error)) witnesses.set(error, [...path, event]);
      };
      const answer = history === "hit" ? old : next.first;
      if (next.answer && next.answer !== answer) record("wrong answer");
      if (next.stored !== next.first) record("lost decision");
      if (next.effects > 1) record("duplicate effect");
      if (!state.pending && next.pending && (blocked || expected)) record("unexpected execution");
      if (event === "refuse" && (expected || !blocked)) record("lost retry");
      if (event === "replay" && expected && next.answer === expected && !state.answer) recovered++;
      if (next.effects <= 1 && !visited.has(JSON.stringify(next))) queue.push({ state: next, path: [...path, event] });
    }
  }
  return { states: visited.size, witnesses, recovered };
}

it("preserves the first outcome through crashes, lost replies and a change of placement", () => {
  for (const history of ["fresh", "miss", "hit", "unavailable", "foreign"] as const) {
    const result = explore(history);
    expect([...result.witnesses], history).toEqual([]);
    const counts = { fresh: [12, 4], miss: [12, 4], hit: [4, 2], unavailable: [2, 0], foreign: [2, 0] };
    expect([result.states, result.recovered], history).toEqual(counts[history]);
  }
});

it.each([
  ["fresh", "early-answer", "wrong answer"], ["fresh", "drop-result", "duplicate effect"],
  ["miss", "skip-dedup", "duplicate effect"], ["fresh", "retire-on-ack", "duplicate effect"],
  ["fresh", "placement-first", "lost retry"], ["unavailable", "unknown-miss", "unexpected execution"],
  ["foreign", "foreign-hit", "wrong answer"], ["miss", "cross-owner", "unexpected execution"],
] as const)("detects %s / %s", (history, fault, symptom) => {
  expect(explore(history, fault).witnesses.get(symptom)).toBeDefined();
});

it("drains before freezing and preserves the first effect after publication and restart", () => {
  const result = exploreFreeze();
  expect([...result.witnesses]).toEqual([]);
  expect(result.recovered).toEqual(new Set(["old", "new"]));
  expect(result.states).toBe(34);
  expect(result.refusals).toBe(12);
  expect(result.recoverable).toBe(result.states);
  expect(result.stranded).toEqual([]);
});

it.each(["skip-drain", "early-publish", "forget-fence", "late-ack", "unknown-miss", "lose-history", "trust-foreign"] as const)(
  "exposes a duplicate across activation with %s", fault => {
    expect(exploreFreeze(fault).witnesses.get("duplicate effect")).toBeDefined();
  },
);

it.each(["one-receipt", "stuck-probe"] as const)("detects stranded retries without further faults (%s)", fault => {
  const result = exploreFreeze(fault);
  expect([...result.witnesses]).toEqual([]);
  // Refusal on an unknown lookup is safe. Check progress independently:
  // losing the receipt blocks publication, a stuck probe blocks a later read.
  expect(result.refusals).toBe(12);
  expect(result.stranded).toHaveLength(fault === "one-receipt" ? 2 : 6);
  for (const state of result.stranded) {
    if (fault === "one-receipt")
      expect(state).toMatchObject({ source: "frozen", published: false, receipt: false });
    else expect(state).toMatchObject({ published: true, probe: "unknown" });
  }
  expect(result.recoverable).toBeGreaterThan(0);
  expect(result.recoverable).toBeLessThan(result.states);
});

it("can finish the upgrade after every interrupted seal, with or without a resident result", () => {
  const result = exploreSeal();
  expect([...result.witnesses]).toEqual([]);
  expect(result.stranded).toBe(0);
  expect(result.copies).toEqual(new Set([true, false]));
  expect(result.states).toBe(44);
});

it.each([
  ["reused", "invalid receipt"], ["replaced", "invalid receipt"],
  ["warm-receipt", "legacy writer"], ["foreign", "missing pin"],
  ["skip-copy", "lost resident answer"], ["lose-commit", "lost durable answer"],
] as const)("detects a broken upgrade seal with %s", (fault, symptom) => {
  expect(exploreSeal(fault).witnesses.get(symptom)).toBeDefined();
});

it("distinguishes publication after a rolled-back seal from a foreign receipt", () => {
  const early = exploreSeal("before-sync").witnesses;
  // An early publication can lack a pin even without a crash.
  expect(early.get("missing pin")?.at(-1)?.after).toMatchObject({ published: true, pin: false });

  const trace = early.get("published after rollback") ?? [];
  const reply = trace.findLastIndex(step => step.event === "reply before sync");
  expect(reply).toBeGreaterThanOrEqual(0);
  expect(trace[reply]?.after).toMatchObject({ staging: true, pin: false, receipt: "current", published: false });
  const crash = trace.slice(reply + 1).find(step => step.event === "crash source");
  expect(crash).toMatchObject({
    before: { staging: true, pin: false, receipt: "current", published: false },
    after: { staging: false, pin: false, receipt: "current", published: false },
  });
  expect(trace.at(-1)).toMatchObject({
    event: "publish",
    before: { staging: false, pin: false, receipt: "current", published: false },
    after: { staging: false, pin: false, published: true },
  });
  expect(exploreSeal("foreign").witnesses.has("published after rollback")).toBe(false);
});

it.each(["no-stop", "once"] as const)("cannot always finish the seal with %s", fault => {
  const result = exploreSeal(fault);
  expect([...result.witnesses]).toEqual([]);
  expect(result.stranded).toBeGreaterThan(0);
});
