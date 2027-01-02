// #225. A planned upgrade, one immutable request inside its retention window.
// A durable turn survives restart. Delivery and the update it admits are distinct.
import { frozenRangeMarker, frozenRangePrior, verifyRangeHistory, rangeRetry, rangeRetryKey } from "@freecorps/ember-server";

type Fault = "skip-drain" | "early-publish" | "forget-fence" | "late-ack" | "unknown-miss" | "lose-history" |
  "one-receipt" | "stuck-probe" | "trust-foreign";
type Probe = "hit" | "miss" | "unknown" | "foreign";
type State = {
  source: "open" | "draining" | "frozen";
  pending: boolean;
  legacy: boolean;
  receipt: boolean;
  published: boolean;
  probe: Probe | null;
  retained: boolean;
  // Independent oracle. The protocol never reads effects or first.
  effects: number;
  first: string | null;
};

const initial: State = { source: "open", pending: false, legacy: false, receipt: false,
  published: false, probe: null, retained: false, effects: 0, first: null };
const pin = { shard: "org:upgrade", generation: 1, activation: "00000000-0000-4000-8000-000000000001",
  sealer: "00000000-0000-4000-8000-000000000003",
  epoch: "00000000-0000-4000-8000-000000000002", schema: "a".repeat(64), version: 1, dedup: 1, previous: false, ringRows: 0 };
const other = { ...pin, activation: pin.epoch };
const route = { ...pin, token: 17 };
const request = { identity: "user", clientId: "tab", mid: "1" };
const key = rangeRetryKey(route, request);
const old = '{"ok":true,"value":"old","version":1}';
const apply = (s: State, result: string) => ({ ...s, effects: s.effects + 1, first: s.first ?? result });

function retry(s: State, probe: Probe, fault?: Fault) {
  const stored = s.retained ? { ...key, result: "new" } : null;
  // An earlier activation can have a valid miss for the very same request.
  const source = probe === "foreign" ? other : pin;
  const reply = frozenRangePrior(source, frozenRangeMarker(source), route, request, probe === "hit" ? [old] : []);
  const prior = probe === "unknown" && fault !== "unknown-miss" ? null
    : fault === "trust-foreign" ? reply : verifyRangeHistory(pin, route, request, reply);
  return rangeRetry(key, stored, prior, () => true);
}

type Step = [event: string, next: State, reply?: string | undefined, failure?: true];
function* steps(s: State, fault?: Fault): Generator<Step> {
  if (s.source === "open") {
    if (!s.pending && !s.legacy) yield ["admit old", { ...s, pending: true }];
    yield ["stop admissions", { ...s, source: "draining" }];
  }
  if (s.pending) {
    yield ["commit old", { ...apply(s, "old"), pending: false, legacy: true }, "old"];
    yield ["abort old", { ...s, pending: false }, undefined, true];
  }
  if (s.source === "draining" && (!s.pending || fault === "skip-drain"))
    yield ["freeze", { ...s, source: "frozen", receipt: fault === "one-receipt",
      legacy: fault === "lose-history" ? false : s.legacy }];
  if (s.source === "frozen") {
    if (fault !== "one-receipt") yield ["confirm frozen", { ...s, receipt: true }];
    if (s.legacy) yield ["late ack", { ...s, legacy: fault !== "late-ack" }];
  }
  // Reboot the two sides independently. A delayed proof can outlive the source.
  // Losing a reply after commit leaves exactly the same stores as delivery.
  yield ["restart caller", { ...s, receipt: false, probe: null }, undefined, true];
  yield ["restart source", { ...s, pending: false,
    source: fault === "forget-fence" && s.source === "frozen" ? "open" : s.source }, undefined, true];
  if (!s.published && (s.receipt || fault === "early-publish"))
    yield ["publish", { ...s, published: true }];
  if (!s.published) return;
  if (!s.probe) {
    yield ["read history", { ...s, probe: s.legacy ? "hit" : "miss" }];
    yield ["delayed foreign miss", { ...s, probe: "foreign" }, undefined, true];
    yield ["lose lookup", { ...s, probe: "unknown" }, undefined, true];
    return;
  }
  const decision = retry(s, s.probe, fault);
  const next = { ...s, probe: null };
  if (decision.kind === "execute") yield ["commit new", { ...apply(next, "new"), retained: true }, "new"];
  else if (decision.kind === "replay") yield ["replay", next, decision.result === old ? "old" : decision.result];
  else yield ["refuse", fault === "stuck-probe" && s.probe === "unknown" ? s : next];
}

export function exploreFreeze(fault?: Fault) {
  const queue = [{ state: initial, trace: [] as string[] }];
  const seen = new Map<string, State>();
  let refusals = 0;
  const witnesses = new Map<string, string[]>();
  const recovered = new Set<string>();
  const predecessors = new Map<string, Set<string>>();
  const canFinish = new Set<string>();
  for (const { state, trace } of queue) {
    const id = JSON.stringify(state);
    if (seen.has(id)) continue;
    seen.set(id, state);
    for (const [event, next, reply, failure] of steps(state, fault)) {
      const record = (why: string) => {
        if (!witnesses.has(why)) witnesses.set(why, [...trace, event]);
      };
      if (next.published && (next.source !== "frozen" || next.pending)) record("unsafe publication");
      if (next.effects > 1) record("duplicate effect");
      if (reply && reply !== next.first) record("changed answer");
      const uncertain = state.probe === "unknown" || state.probe === "foreign";
      if (uncertain && (event === "commit new" || event === "replay")) record("served without lookup");
      if (event === "refuse") {
        refusals++;
        if (!uncertain) record("lost retry");
      }
      if (event === "replay" && reply) recovered.add(reply);
      if (next.effects > 1) continue;
      if (event === "replay" && reply === state.first) canFinish.add(id);
      queue.push({ state: next, trace: [...trace, event] });
      // Reach every fault state, but never rely on another fault to recover.
      if (failure) continue;
      const target = JSON.stringify(next);
      if (!predecessors.has(target)) predecessors.set(target, new Set());
      predecessors.get(target)!.add(id);
    }
  }
  // From every reachable state there must be a path to a correct replay.
  // This checks possibility of recovery, not progress under endless loss.
  for (const id of canFinish)
    for (const prior of predecessors.get(id) ?? []) canFinish.add(prior);
  const stranded = [...seen].filter(([id]) => !canFinish.has(id)).map(([, state]) => state);
  return { states: seen.size, recoverable: canFinish.size, recovered, witnesses, stranded, refusals };
}
