// #225. One independently initialized issuer slot and one bucket, fixed
// deployment. A crash drops local work. Messages can outlive either store.
import { advanceCatalogIssue, catalogIssueTarget, canEnableCatalog, type CatalogIssue, type CatalogScope } from "@freecorps/ember-server";
import { expect, it } from "vitest";

type Lifetime = 1 | 2;
type Evidence = "verified" | "unknown" | "old-writers";
type Fault = "send-first" | "trust-prepare" | "ignore-writers" | "layout-only" | "refresh" |
  "wrong-receiver" | "forget-pin" | "assume-ack" | "accept-foreign";
interface State {
  bucket: Lifetime;
  prepared: boolean;
  enabled: boolean;
  // The external slot is initialized once. A missing slot cannot issue.
  slot: "open" | "missing" | Lifetime;
  received: boolean;
  // Sets of messages that may be delivered any number of times.
  offers: number;
  sends: number;
  replies: number;
  // History for the oracle only. Neither store can recover it after loss.
  committed: number;
  activated: number;
}

const initial: State = {
  bucket: 1, prepared: false, enabled: false, slot: "open", received: false,
  offers: 0, sends: 0, replies: 0, committed: 0, activated: 0,
};
const scope = (id: Lifetime): CatalogScope => ({
  layout: "buckets", n: 32, incarnation: "fixed", environment: "test", bucket: 3,
  kind: "org", schema: "a".repeat(64), storage: "00000000-0000-4000-8000-00000000000" + id,
});
const lifetimes = [1, 2] as const;

function* steps(s: State, evidence: Evidence, fault?: Fault): Generator<[string, State]> {
  const { storage: _, ...deployment } = scope(1);
  const slot: CatalogIssue | null = typeof s.slot === "number"
    ? { deployment, phase: s.received ? "confirmed" : "pinned", target: scope(s.slot) }
    : s.slot === "open" || fault === "forget-pin" ? { deployment, phase: "open", target: null } : null;
  const proof = {
    inventory: evidence === "unknown" && fault !== "trust-prepare" ? null : scope(1),
    writersExcluded: evidence !== "old-writers" || fault === "ignore-writers",
  };
  // An old prepare may still reach the bucket after a pin or a loss.
  yield ["prepare", { ...s, prepared: true, offers: s.offers | s.bucket }];
  const target = catalogIssueTarget(slot, proof);
  for (const id of lifetimes) {
    if (s.offers & id) {
      const checked = fault === "layout-only" ? { ...proof, inventory: scope(id) } : proof;
      const next = advanceCatalogIssue(slot, checked, { kind: "prepared", scope: scope(id) });
      if (next && next !== slot) {
        if (next.phase !== "pinned" || next.target.storage !== scope(id).storage) throw new Error("Wrong pin");
        if (fault === "send-first") yield ["send before pin", { ...s, sends: s.sends | id }];
        yield ["pin " + id, { ...s, slot: id, committed: s.committed | id }];
      }
      if (fault === "refresh" && typeof s.slot === "number" && s.slot !== id)
        yield ["refresh pin", { ...s, slot: id, committed: s.committed | id }];
    }
    if (target?.storage === scope(id).storage) yield ["send " + id, { ...s, sends: s.sends | id }];
    if (s.slot === id) {
      // A reply for another kind can have the same storage UUID.
      const pin = scope(id);
      const reply = s.replies & id ? pin : { ...pin, kind: "team" };
      const accepted = advanceCatalogIssue(slot, proof, { kind: "enabled", scope: reply });
      if ((fault === "assume-ack" && (s.sends & id)) ||
          (fault === "accept-foreign" ? reply.storage === pin.storage : accepted?.phase === "confirmed"))
        yield ["record receipt " + id, { ...s, received: true }];
    }
    if (s.sends & id) {
      const local = scope(s.bucket);
      if (canEnableCatalog(local, s.prepared ? local : null, fault === "wrong-receiver" ? local : scope(id)))
        yield ["enable " + id, { ...s, enabled: true, activated: s.activated | s.bucket, replies: s.replies | id }];
    }
  }
  if (s.bucket === 1) yield ["reset bucket", { ...s, bucket: 2, prepared: false, enabled: false }];
  if (s.slot !== "missing") yield ["lose issuer", { ...s, slot: "missing", received: false }];
}

function* violations(before: State, s: State, evidence: Evidence) {
  if (before.slot === "missing" && s.slot !== "missing") yield "reopened missing slot";
  if (s.committed === 3) yield "changed target";
  if (s.committed && (s.committed !== 1 || evidence !== "verified")) yield "uncertified pin";
  if (s.sends & ~s.committed) yield "sent without pin";
  if (s.activated & ~s.committed) yield "enabled unpinned storage";
  if (s.enabled && !s.prepared) yield "enabled without preparation";
  if (s.received && (typeof s.slot !== "number" || !(s.activated & s.slot))) yield "receipt without activation";
}

// Lose every outstanding reply and retry from just the durable records.
// Follow the same transitions used by the search, without further failures.
function retry(state: State) {
  let s = { ...state, offers: 0, sends: 0, replies: 0 };
  const begin = s.slot === "open" ? ["prepare", "pin 1"] : [];
  for (const action of [...begin, "send 1", "enable 1", "record receipt 1"]) {
    const next = [...steps(s, "verified")].find(([name]) => name === action);
    if (next) s = next[1];
  }
  return s.enabled && s.received && s.slot === 1;
}

function explore(evidence: Evidence, fault?: Fault) {
  const queue = [{ state: initial, path: [] as string[] }];
  const seen = new Set<string>();
  const witnesses = new Map<string, string[]>();
  let retries = 0, late = 0, orphan = 0;
  for (const { state, path } of queue) {
    const key = JSON.stringify(state);
    if (seen.has(key)) continue;
    seen.add(key);
    if (!fault && evidence === "verified" && state.bucket === 1 && state.slot !== "missing") {
      if (!retry(state)) throw new Error("Cannot resume after " + path.join(" / "));
      retries++;
    }
    for (const [event, next] of steps(state, evidence, fault)) {
      // Check every rule on every edge from a valid state. Keep a shortest
      // witness per violation and explore the other branches independently.
      const errors = [...violations(state, next, evidence)];
      for (const error of errors) {
        if (!witnesses.has(error)) witnesses.set(error, [...path, event]);
      }
      if (errors.length) continue;
      if (state.bucket === 2 && !state.received && next.received) late++;
      if (state.slot === "missing" && !state.enabled && next.enabled) orphan++;
      if (!seen.has(JSON.stringify(next))) queue.push({ state: next, path: [...path, event] });
    }
  }
  return { states: seen.size, retries, late, orphan, witnesses };
}

it("resumes intact enrollment and never transfers a delayed grant to replacement storage", () => {
  expect(explore("verified")).toEqual({ states: 33, retries: 6, late: 2, orphan: 1, witnesses: new Map() });
});

it.each(["unknown", "old-writers"] as const)("cannot pin with %s evidence", evidence => {
  expect(explore(evidence)).toEqual({ states: 12, retries: 0, late: 0, orphan: 0, witnesses: new Map() });
});

it.each([
  ["send-first", "verified", "sent without pin"],
  ["trust-prepare", "unknown", "uncertified pin"],
  ["ignore-writers", "old-writers", "uncertified pin"],
  ["layout-only", "verified", "uncertified pin"],
  ["refresh", "verified", "changed target", "uncertified pin", "receipt without activation"],
  ["wrong-receiver", "verified", "enabled unpinned storage"],
  ["forget-pin", "verified", "reopened missing slot"],
  ["assume-ack", "verified", "receipt without activation"],
  ["accept-foreign", "verified", "receipt without activation"],
] as const)("detects %s", (fault, evidence, ...errors) => {
  const { witnesses } = explore(evidence, fault);
  expect(new Set(witnesses.keys()), JSON.stringify([...witnesses])).toEqual(new Set(errors));
});
