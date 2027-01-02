// #225. Refine "freeze" after admission and drain. One resident effect-free
// answer, one durable effect, two activation ids. The upgrade pause is external.
// Model the storage sync boundary explicitly. A failed sync discards the instance.
import { frozenRangeMarker, verifyRangeRestart } from "@freecorps/ember-server";
import { catalogMarker, runtimeSchemaAhead } from "../src/shard.ts";
import { sealedSchema } from "../src/range-history.ts";

const pin = { shard: "org:upgrade", generation: 1, activation: "00000000-0000-4000-8000-000000000001",
  epoch: "00000000-0000-4000-8000-000000000002", sealer: "00000000-0000-4000-8000-000000000003",
  schema: "a".repeat(64), version: 1, dedup: 1, previous: false, ringRows: 0 };
const observer = "00000000-0000-4000-8000-000000000004";
const marker = frozenRangeMarker(pin);
const receipts = {
  current: { marker, observer },
  foreign: { marker: frozenRangeMarker({ ...pin, activation: pin.epoch }), observer },
  reused: { marker, observer: pin.sealer },
  replaced: { marker: frozenRangeMarker({ ...pin, sealer: pin.epoch }), observer },
};

type Fault = "reused" | "replaced" | "warm-receipt" | "before-sync" | "skip-copy" | "lose-commit" | "no-stop" | "foreign" | "once";
type State = {
  resident: boolean;
  staging: boolean;
  schema: string;
  pin: boolean;
  copy: boolean;
  committed: boolean;
  stopped: boolean;
  receipt: keyof typeof receipts | null;
  published: boolean;
  // Oracle only. An eviction BEFORE durable commit can lose a no-effect answer.
  owed: boolean;
};
const initial: State = { resident: true, staging: false, schema: "5", pin: false, copy: false, committed: true,
  stopped: false, receipt: null, published: false, owed: false };

function reboot(s: State): State {
  const stored = catalogMarker(s.schema, "org:upgrade") ?? s.schema;
  return { ...s, staging: false, resident: false, stopped: runtimeSchemaAhead(stored) };
}

type Step = [event: string, next: State, failure?: true];
function* steps(s: State, fault?: Fault): Generator<Step> {
  if (!s.pin && !s.staging) yield ["stage", { ...s, staging: true }];
  if (s.staging) {
    if (fault === "before-sync") yield ["reply before sync", { ...s, receipt: "current" }];
    yield ["durable commit", { ...s, staging: false, pin: true, schema: fault === "no-stop" ? "5" : sealedSchema,
      copy: s.resident && fault !== "skip-copy", committed: fault !== "lose-commit", owed: s.resident }];
  }
  // The sender can lose its receipt independently of the old object's reboot.
  yield ["lose receipt", { ...s, receipt: null }, true];
  yield ["crash source", reboot(s), true];
  if (s.pin && !s.stopped) {
    const next = reboot(s);
    yield ["restart under pause", fault === "once" && next.stopped ? { ...next, receipt: "current" } : next];
    if (fault === "warm-receipt") yield ["confirm on warm instance", { ...s, receipt: "current" }];
  }
  if (s.pin && s.stopped && s.schema === sealedSchema && fault !== "once")
    yield ["confirm after boot", { ...s, receipt: "current" }];
  yield ["delayed other activation", { ...s, receipt: "foreign" }, true];
  yield ["same instance", { ...s, receipt: "reused" }, true];
  yield ["other sealing instance", { ...s, receipt: "replaced" }, true];
  if (!s.published && s.receipt && (verifyRangeRestart(pin, receipts[s.receipt]) || fault === s.receipt))
    yield ["publish", { ...s, published: true }];
}

// Keep both sides of each edge so the test can check what a crash discarded.
type Transition = { event: string; before: State; after: State };

export function exploreSeal(fault?: Fault) {
  const queue = [{ state: initial, path: [] as Transition[] }];
  const seen = new Set<string>();
  const witnesses = new Map<string, Transition[]>();
  const copies = new Set<boolean>();
  const predecessors = new Map<string, Set<string>>();
  const complete = new Set<string>();
  for (const { state, path } of queue) {
    const id = JSON.stringify(state);
    if (seen.has(id)) continue;
    seen.add(id);
    const record = (reason: string) => {
      if (!witnesses.has(reason)) witnesses.set(reason, path);
    };
    if (!state.committed) record("lost durable answer");
    if (state.owed && !state.copy) record("lost resident answer");
    if (state.published) {
      if (!state.pin) record("missing pin");
      if (!state.stopped) record("legacy writer");
      copies.add(state.copy);
      complete.add(id);
    }
    for (const [event, next, failure] of steps(state, fault)) {
      // Only a crash can end staging without a pin while preserving the
      // current receipt. Check the publication edge before merging paths:
      // a foreign receipt or a crash after publication cannot prove rollback.
      const trace = [...path, { event, before: state, after: next }];
      if (!state.published && next.published && state.receipt !== "current" && !witnesses.has("invalid receipt"))
        witnesses.set("invalid receipt", trace);
      if (!state.published && next.published && state.receipt === "current" && !state.pin && !state.staging &&
          !witnesses.has("published after rollback"))
        witnesses.set("published after rollback", trace);
      queue.push({ state: next, path: trace });
      if (failure) continue;
      const target = JSON.stringify(next);
      if (!predecessors.has(target)) predecessors.set(target, new Set());
      predecessors.get(target)!.add(id);
    }
  }
  // Include every interrupted attempt but require a path without another failure.
  for (const id of complete)
    for (const prior of predecessors.get(id) ?? []) complete.add(prior);
  return { states: seen.size, stranded: seen.size - complete.size, witnesses, copies };
}
