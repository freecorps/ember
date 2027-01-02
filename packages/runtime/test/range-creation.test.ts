// #225. Production directory and owner rules with a symbolic catalog. Each transition is
// one durable turn. Messages can be delivered repeatedly, including after storage loss.
import { advanceOwner, advanceCreation, type CreationAck, type CreationJournal } from "@freecorps/ember-server";
import { expect, it } from "vitest";

type Claim = 1 | 2;
type Nonce = 1 | 2;
type Fault = "replace" | "upsert" | "skip-catalog" | "change-choice" | "ignore-nonce" | "early-map" | "duplicate-stage";
type Start = "fresh" | "existing" | "uncertain";
type Step = "claim" | "admit" | "stage" | "choose" | "activate" | "publish";
type Message = readonly [Step, Claim, Nonce | 0];

interface State {
  // Physical stores. A missing record is never a successful read.
  directory: { id: Claim; admitted: boolean; chosen: Nonce | 0; published: boolean } | null;
  catalog: Claim | Start;
  owner: { id: Claim; nonce: Nonce; serving: boolean } | null;
  // At most two independent attempts. A caller arriving after a durable begin joins it.
  callers: number;
  messages: Message[];
  // History for the oracle, never read as an authority. Fresh owner nonces are unique.
  lost: "directory" | "owner" | null;
  issued: number;
  served: Nonce | 0;
  exposed: Claim | 0;
}

function initial(catalog: Start): State {
  return { directory: null, catalog, owner: null, callers: 0, messages: [], lost: null, issued: 0, served: 0, exposed: 0 };
}

function send(s: State, msg: Message) {
  if (!s.messages.some(m => m.join() === msg.join())) s.messages = [...s.messages, msg].sort();
}

// Restart after an arbitrary cut. Reissue from durable facts alone, including a
// stage or activation whose reply never made it back. Published maps are read only.
function resume(s: State) {
  const d = s.directory;
  if (!d || d.published) return;
  if (!d.admitted) send(s, ["claim", d.id, 0]);
  else if (!d.chosen) send(s, ["stage", d.id, 0]);
  else send(s, ["activate", d.id, d.chosen]);
}

const key = (id: Claim) => ({ plan: "single-v1", shard: "org:a", schema: "c".repeat(64), id: uuid(id) }) as const;
const uuid = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;

// Encode the small state and apply the same decision as the guarded directory turn.
// A conflicting reply leaves durable state alone.
function acknowledge(s: State, ack: CreationAck) {
  const d = s.directory;
  if (!d) return;
  const before: CreationJournal = d.chosen
    ? { ...key(d.id), phase: d.published ? "published" : "activate", copy: uuid(d.chosen) }
    : { ...key(d.id), phase: d.admitted ? "stage" : "claim", copy: null };
  const next = advanceCreation(before, ack);
  if (!next) return;
  const chosen = next.copy === null ? 0 : next.copy === uuid(1) ? 1 : next.copy === uuid(2) ? 2 : null;
  if (chosen === null || next.id !== before.id) throw new Error("Unexpected creation identity");
  s.directory = { id: d.id, chosen, admitted: next.phase !== "claim", published: next.phase === "published" };
}

function ownerReply(s: State, id: Claim, nonce: Nonce | 0) {
  const o = s.owner;
  const next = advanceOwner(o ? { ...key(o.id), copy: uuid(o.nonce), state: o.serving ? "serving" : "staging" } : null,
    nonce ? { ...key(id), phase: "activate", copy: uuid(nonce) } : { ...key(id), phase: "stage", copy: null },
    () => {
      if (s.issued === 2) throw new Error("nonce space exceeded");
      return uuid(++s.issued);
    });
  if (!next) return;
  const copy = next.copy === uuid(1) ? 1 : next.copy === uuid(2) ? 2 : null;
  if (!copy || next.id !== key(id).id) throw new Error("Unexpected owner identity");
  s.owner = { id, nonce: copy, serving: next.state === "serving" };
  send(s, [nonce ? "publish" : "choose", id, copy]);
}

function deliver(s: State, [step, id, nonce]: Message, fault?: Fault) {
  const d = s.directory, o = s.owner;
  switch (step) {
    case "claim":
      // A catalog upsert alone cannot distinguish a replay from an existing tenant.
      if (s.catalog === "fresh") s.catalog = id;
      if (s.catalog === id || fault === "upsert") send(s, ["admit", id, 0]);
      break;
    case "admit":
      acknowledge(s, { ...key(id), ok: true, kind: "claimed" });
      break;
    case "stage":
      ownerReply(s, id, 0);
      break;
    case "choose":
      // Mistake an exact replay of the stage reply for an activation acknowledgement.
      if (fault === "duplicate-stage" && nonce && d?.id === id && d.chosen === nonce &&
          !d.published && o?.serving && o.id === id && o.nonce === nonce)
        s.directory = { ...d, published: true };
      else if (nonce && d?.id === id && d.admitted && fault === "change-choice")
        s.directory = { ...d, chosen: nonce };
      else if (nonce) acknowledge(s, { ...key(id), ok: true, kind: "staged", copy: uuid(nonce) });
      break;
    case "activate":
      if (nonce) ownerReply(s, id, fault === "ignore-nonce" && o ? o.nonce : nonce);
      break;
    case "publish":
      if (nonce) acknowledge(s, { ...key(id), ok: true, kind: "activated", copy: uuid(nonce) });
      break;
  }
}

function* successors(state: State, fault?: Fault): Generator<[string | Message, State]> {
  for (const id of [1, 2] as const) {
    if (state.callers & id) continue;
    const next = { ...state, callers: state.callers | id };
    if (!next.directory || fault === "replace")
      next.directory = { id, admitted: fault === "skip-catalog", chosen: 0, published: false };
    yield ["begin " + id, next];
  }
  for (const msg of state.messages) {
    const next = { ...state };
    deliver(next, msg, fault);
    if (fault === "early-map" && next.directory?.chosen) next.directory = { ...next.directory, published: true };
    yield [msg, next];
  }
  if (!state.lost) {
    if (state.directory) yield ["lose directory", { ...state, lost: "directory", directory: null }];
    if (state.owner) yield ["lose owner", { ...state, lost: "owner", owner: null }];
  }
}

function observe(prev: State, s: State, event: string | Message) {
  const d = s.directory, o = s.owner;
  if (prev.directory && d && prev.directory.id !== d.id) return "concurrent creator replaced the journal";
  if (prev.directory?.chosen && d && prev.directory.chosen !== d.chosen) return "changed selected owner";
  if (d?.admitted && d.id !== s.catalog) return "admission without a matching catalog claim";
  if (o && o.id !== s.catalog) return "staged without admission";
  if (o?.serving && s.served && o.nonce !== s.served) return "served replacement storage";
  if (o?.serving && !prev.owner?.serving && prev.owner?.nonce !== o.nonce) return "activated without staging";
  if (o?.serving && d?.id === o.id && d.chosen !== o.nonce) return "activated a different owner";
  if (d?.published && (!s.served || d.chosen !== s.served)) return "map before activation";
  if (d?.published && !prev.directory?.published &&
      (typeof event === "string" || event[0] !== "publish" || event[1] !== d.id || event[2] !== d.chosen))
    return "map without a matching acknowledgement";
  if (d?.published && s.exposed && d.id !== s.exposed) return "published a second tenant";
  if (o?.serving) s.served = o.nonce;
  if (d?.published) s.exposed = d.id;
}

// Drop ALL messages at each reachable healthy cut and check progress with no
// further loss. A failed recovery must not disappear into a self-loop in the graph.
function recover(state: State) {
  const s = { ...state };
  for (let i = 0; i < 3; i++) {
    s.messages = [];
    resume(s);
    if (!s.messages.length) break;
    const request = s.messages.pop()!;
    deliver(s, request);
    const reply = s.messages.pop();
    if (!reply) return false;
    deliver(s, reply);
  }
  return s.directory?.published && s.owner?.serving && s.directory.id === s.catalog && s.owner.id === s.catalog &&
    s.directory.chosen === s.owner.nonce;
}

function explore(start: Start, fault?: Fault) {
  const queue = [{ state: initial(start), trace: [] as string[] }];
  const visited = new Set<string>();
  let recovered = 0, published = 0, lostDirectory = 0, lostOwner = 0;
  for (const { state, trace } of queue) {
    resume(state);
    const key = JSON.stringify(state);
    if (visited.has(key)) continue;
    visited.add(key);
    if (state.directory && !state.lost && start === "fresh") {
      if (!recover(state)) throw new Error("No progress from " + trace.join(" → "));
      recovered++;
    }
    if (state.directory?.published) published++;
    if (state.lost === "directory") lostDirectory++;
    if (state.lost === "owner") lostOwner++;
    for (const [event, next] of successors(state, fault)) {
      const error = observe(state, next, event);
      const path = [...trace, typeof event === "string" ? event : event.join(" ")];
      if (error) return { error, trace: path };
      queue.push({ state: next, trace: path });
    }
  }
  return { states: visited.size, recovered, published, lostDirectory, lostOwner };
}

it("joins first creators, survives cuts and never reactivates lost storage", () => {
  const result = explore("fresh");
  expect(result).toEqual({ states: 127, recovered: 28, published: 18, lostDirectory: 54, lostOwner: 44 });
});
it.each(["existing", "uncertain"] as const)("the %s catalog result cannot create a tenant", start => {
  expect(explore(start)).toMatchObject({ states: 11, published: 0 });
});

it.each([
  ["replace", "fresh", "concurrent creator replaced the journal"],
  ["upsert", "existing", "admission without a matching catalog claim"],
  ["skip-catalog", "fresh", "admission without a matching catalog claim"],
  ["change-choice", "fresh", "changed selected owner"],
  ["ignore-nonce", "fresh", "activated a different owner"],
  ["early-map", "fresh", "map before activation"],
  ["duplicate-stage", "fresh", "map without a matching acknowledgement"],
] as const)("finds the %s fault", (fault, start, error) => {
  const result = explore(start, fault);
  expect(result, result.trace?.join(" → ")).toMatchObject({ error });
});

// Keep this particular counterexample independent of which violation the search
// reaches first. A second creator and a duplicate activation can intervene.
it.each([undefined, "duplicate-stage"] as const)("replays a stage reply after an intervening join and retry (%s)", fault => {
  let state = initial("fresh");
  const advance = (want: string | Message) => {
    resume(state);
    for (const [event, next] of successors(state, fault)) {
      if (JSON.stringify(event) !== JSON.stringify(want)) continue;
      const error = observe(state, next, event);
      state = next;
      return error;
    }
    throw new Error("Unreachable delivery " + JSON.stringify(want));
  };
  const choice = ["choose", 1, 1] as const;
  const activate = ["activate", 1, 1] as const;
  for (const event of ["begin 1", ["claim", 1, 0], ["admit", 1, 0], ["stage", 1, 0],
    choice, activate, "begin 2", activate] as const) {
    expect(advance(event), JSON.stringify(event)).toBeUndefined();
    expect(state.directory?.published).toBe(false);
  }
  if (fault) {
    expect(advance(choice)).toBe("map without a matching acknowledgement");
  } else {
    expect(advance(choice)).toBeUndefined();
    expect(state.directory?.published).toBe(false);
    expect(advance(["publish", 1, 1])).toBeUndefined();
    expect(state.directory?.published).toBe(true);
  }
});
