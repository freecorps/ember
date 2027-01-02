// #225. Refine the first-creation model's catalog step. One logical name, fixed
// layout and schema. The permit issuer and legacy probe are assumptions, not RPCs.
import { advanceCreation, bucketOf, canEnableCatalog, catalogClaim, catalogIdentity, ordinaryCatalogWrite, readCatalogRecords, type CreationJournal } from "@freecorps/ember-server";
import { expect, it, vi } from "vitest";

type Start = "fresh" | "registered" | "legacy" | "unknown" | "old-writers" | "uncertified";
type Fault = "rearm" | "assume-empty" | "old-fleet" | "trust-layout" | "upsert" | "early-check" | "replace" | "forget" | "reply-first" | "row-only";
type Attempt = 1 | 2;
type Row = "absent" | "ordinary" | Attempt;

interface State {
  // The two stores can disappear independently. Only the first bucket lifetime
  // is named by a trusted activation. A directory replacement gets a new UUID.
  reset: boolean;
  permit: boolean;
  row: Row;
  reservation: Row;
  loss: "row" | "reservation" | null;
  directory: Attempt;
  admitted: boolean;
  // Bit sets of messages still deliverable, even after a sender or recipient dies.
  ready: number;
  replies: number;
}

const key = (id: Attempt) => ({
  plan: "single-v1", shard: "org:a", schema: "c".repeat(64), id: "00000000-0000-4000-8000-00000000000" + id,
} as const);

function initial(start: Start): State {
  const row = start === "registered" ? "ordinary" : "absent";
  return { reset: false, permit: false, row, reservation: row, loss: null,
    directory: 1, admitted: false, ready: 0, replies: 0 };
}

// A trusted rollout pins a bucket storage UUID once, before sending the permit.
// Repeating that message cannot initialize a different lifetime.
function enable(s: State, start: Start, fault?: Fault) {
  if (start === "old-writers" && fault !== "old-fleet") return;
  if (start === "uncertified" && fault !== "trust-layout") return;
  const local = s.reset ? { ...scope, storage: "00000000-0000-4000-8000-000000000011" } : scope;
  if (canEnableCatalog(local, local, fault === "rearm" ? local : scope)) s.permit = true;
}

// End of the RPCs to probe the old physical name and establish occupancy.
// Deliberately allow an ordinary registration or a reset before the commit.
function prepare(s: State, start: Start, fault?: Fault) {
  if (!s.permit || s.admitted) return;
  if (fault === "early-check" && (s.row !== s.reservation || (s.row !== "absent" && s.row !== s.directory))) return;
  if ((start === "legacy" || start === "unknown") && fault !== "assume-empty") return;
  s.ready |= s.directory;
}

const scope = { layout: "buckets", n: 32, incarnation: "fixed", bucket: bucketOf("org:a", 32), environment: "test",
  storage: "00000000-0000-4000-8000-000000000010", kind: "org", schema: key(1).schema } as const;
const record = (row: Row) => row === "absent" ? null : row === "ordinary" ? row : key(row);

function commit(s: State, id: Attempt, fault?: Fault) {
  if (!(s.ready & id)) return;
  // Translate the symbolic reads into the inputs of the bucket decision.
  // Faults supply stale, incomplete or deliberately incorrect observations.
  const stale = fault === "early-check";
  const fresh = stale || (fault === "upsert" && s.row === "ordinary") ||
    (fault === "replace" && typeof s.row === "number" && s.row !== id);
  const registration = fresh ? null : record(s.row);
  const reservation = fresh ? null : record(fault === "row-only" ? s.row : s.reservation);
  const decision = catalogClaim({ ...key(id), phase: "claim", copy: null }, {
    local: scope, permit: stale || s.permit ? scope : null,
    probe: { ...key(id), scope, pristine: true }, registration, reservation,
  });
  if (!decision) return;
  if (decision === "insert" && fault !== "reply-first") s.row = s.reservation = id;
  s.replies |= id;
}

function deliver(s: State, id: Attempt) {
  if (!(s.replies & id)) return;
  const j: CreationJournal = { ...key(s.directory), phase: "claim", copy: null };
  if (advanceCreation(j, { ...key(id), ok: true, kind: "claimed" })?.phase === "stage") s.admitted = true;
}

function* steps(s: State, start: Start, fault?: Fault): Generator<[string, State]> {
  let next = { ...s };
  enable(next, start, fault);
  yield ["enable", next];
  next = { ...s };
  prepare(next, start, fault);
  yield ["prepare " + s.directory, next];
  for (const id of [1, 2] as const) {
    next = { ...s };
    commit(next, id, fault);
    yield ["commit " + id, next];
    next = { ...s };
    deliver(next, id);
    yield ["reply " + id, next];
  }
  // A delayed ordinary upsert includes registration, generation bump and
  // recovery. It can fill a hole but must never clear an existing claim.
  yield ["register", { ...s, row: s.row === "absent" ? "ordinary" : s.row,
    reservation: s.reservation === "absent" || fault === "forget" ? "ordinary" : s.reservation }];
  // A lost catalog row need not imply loss of the bucket's storage UUID.
  if (!s.reset && !s.loss && s.row !== "absent") {
    yield ["lose row", { ...s, row: "absent", loss: "row" }];
    yield ["lose reservation", { ...s, reservation: "absent", loss: "reservation" }];
  }
  if (s.directory === 1) yield ["replace directory", { ...s, directory: 2, admitted: false }];
  if (!s.reset) yield ["lose bucket", { ...s, reset: true, permit: false, row: "absent", reservation: "absent" }];
}

function violation(before: State, s: State, start: Start) {
  // An already committed reply may arrive after a reset. Only *new* grants
  // after loss are illegal. The message history outlives both stores.
  if (s.replies === 3) return "two distinct grants";
  if (s.reset && (typeof s.row === "number" || s.replies !== before.replies)) return "new grant after loss";
  if (s.replies !== before.replies) {
    if (before.row === "ordinary") return "adopted an ordinary registration";
    if (start !== "fresh") return "tenant not proven new";
    if (s.row !== s.replies || s.reservation !== s.replies) return "reply without a durable claim";
  }
  if (!s.reset && before.loss === s.loss && typeof before.reservation === "number" && before.reservation !== s.reservation)
    return "lost claim on registration";
  if (s.admitted && !(s.replies & s.directory)) return "wrong directory admitted";
}

// Crash at each healthy cut and lose every message. A retry of the current
// journal must make progress if that name is still free or this id already won.
function retry(s: State) {
  const next = { ...s, ready: 0, replies: 0 };
  enable(next, "fresh");
  prepare(next, "fresh");
  commit(next, next.directory);
  deliver(next, next.directory);
  return next.admitted && next.row === next.directory && next.reservation === next.directory;
}

function explore(start: Start, fault?: Fault) {
  const queue = [{ state: initial(start), path: [] as string[] }];
  const seen = new Set<string>();
  let retries = 0, late = 0, attempts = 0;
  for (const { state: s, path } of queue) {
    const k = JSON.stringify(s);
    if (seen.has(k)) continue;
    seen.add(k);
    if (s.admitted) attempts |= s.directory;
    if (!fault && start === "fresh" && !s.reset && !s.loss && !s.admitted && (s.row === "absent" || s.row === s.directory)) {
      if (!retry(s)) throw new Error("Retry failed after " + path.join(" → "));
      retries++;
    }
    for (const [event, next] of steps(s, start, fault)) {
      const error = violation(s, next, start);
      if (error) return { error, trace: [...path, event] };
      if (s.reset && !s.admitted && next.admitted) late++;
      if (!seen.has(JSON.stringify(next))) queue.push({ state: next, path: [...path, event] });
    }
  }
  return { states: seen.size, retries, late, attempts };
}

it("admits either first creator, preserves the winner and can replay every healthy cut", () => {
  expect(explore("fresh")).toEqual({ states: 172, retries: 11, late: 18, attempts: 3 });
});

it.each(["registered", "legacy", "unknown", "old-writers", "uncertified"] as const)(
  "never grants an initial claim with %s evidence", start => {
    expect(explore(start)).toMatchObject({ attempts: 0 });
  });

it.each([
  ["reply-first", "fresh", "reply without a durable claim"],
  ["assume-empty", "legacy", "tenant not proven new"],
  ["assume-empty", "unknown", "tenant not proven new"],
  ["old-fleet", "old-writers", "tenant not proven new"],
  ["trust-layout", "uncertified", "tenant not proven new"],
  ["upsert", "registered", "adopted an ordinary registration"],
  ["replace", "fresh", "two distinct grants"],
  ["forget", "fresh", "lost claim on registration"],
] as const)("finds %s with %s membership", (fault, start, error) => {
  const result = explore(start, fault);
  expect(result, result.trace?.join(" → ")).toMatchObject({ error });
});

// Pin each race separately. The exhaustive search may hit any of them first.
it.each([undefined, "early-check"] as const)("rechecks the row and permit after occupancy (%s)", fault => {
  const pending = initial("fresh");
  enable(pending, "fresh");
  prepare(pending, "fresh", fault);
  const winner: State = { ...pending, directory: 2 };
  prepare(winner, "fresh", fault);
  commit(winner, 2, fault);
  expect(winner.row).toBe(2);
  for (const [before, error] of [
    [{ ...pending, row: "ordinary", reservation: "ordinary" }, "adopted an ordinary registration"],
    [{ ...pending, reset: true, permit: false }, "new grant after loss"],
    [winner, "two distinct grants"],
  ] as const) {
    const next = { ...before };
    commit(next, 1, fault);
    expect(violation(before, next, "fresh")).toBe(fault ? error : undefined);
    if (!fault) expect(next).toEqual(before);
  }
});

it.each([undefined, "rearm"] as const)("a replayed rollout cannot authorize a replacement bucket (%s)", fault => {
  const s = initial("fresh");
  enable(s, "fresh", fault);
  prepare(s, "fresh", fault);
  commit(s, 1, fault);
  // Directory and bucket both disappear. A lost permit reply is retried.
  const next: State = { ...s, reset: true, permit: false, row: "absent", reservation: "absent", directory: 2 };
  enable(next, "fresh", fault);
  prepare(next, "fresh", fault);
  commit(next, 2, fault);
  expect(violation(s, next, "fresh")).toBe(fault ? "two distinct grants" : undefined);
  expect(next.replies).toBe(fault ? 3 : 1);
});

it.each([undefined, "row-only"] as const)("a missing registration leaves its reservation intact (%s)", fault => {
  const s = initial("fresh");
  enable(s, "fresh");
  prepare(s, "fresh");
  commit(s, 1);
  const missing: State = { ...s, row: "absent", loss: "row", directory: 2 };
  prepare(missing, "fresh");
  const next = { ...missing };
  commit(next, 2, fault);
  expect(violation(missing, next, "fresh")).toBe(fault ? "two distinct grants" : undefined);
  if (!fault) expect(next).toEqual(missing);
});

it.each(["row", "reservation"] as const)("even the winner cannot repair a lost %s by retrying", field => {
  const s = initial("fresh");
  enable(s, "fresh");
  prepare(s, "fresh");
  commit(s, 1);
  s[field] = "absent";
  s.loss = field;
  s.replies = 0;
  const before = { ...s };
  commit(s, 1);
  expect(s).toEqual(before);
});

// Physical refinement for an enrolled kind. The registration is still #218's.
// Model the immutable claim and reservation separately, after checking the
// physical keys. "old" is creator 1 under a different initial schema.
type Cell = Row | "old" | "invalid";
type Name = Readonly<{
  registration: "absent" | "present" | "malformed";
  claim: Cell;
  reservation: Cell;
}>;
type Writer = Attempt | "ordinary";
type Damage = "infer-row" | "infer-claim" | "infer-reservation" | "ignore-malformed" | "current-schema" |
  "repair-ordinary" | "discard-orphans" | "torn" | "early-ack";
const writers = [1, 2, "ordinary"] as const;
const cells = ["absent", "ordinary", 1, 2, "old", "invalid"] as const;
const vacant: Name = { registration: "absent", claim: "absent", reservation: "absent" };
const occupied = (writer: Writer): Name => ({ registration: "present", claim: writer, reservation: writer });

// Project a physical snapshot onto the two records of the admission model.
// The ordinary writer represents the identity effect of register, fence or
// import. Their mutable report fields and counters are outside this model.
function decide(name: Name, writer: Writer, damage?: Damage, split = catalogClaim) {
  let { registration, claim, reservation } = name;
  // Corrupt the physical observation before projecting it. catalogClaim only
  // sees the logical pair and cannot recover the registration's presence or
  // malformed flag from that pair.
  if (damage === "infer-row") registration = claim === "absent" ? "absent" : "present";
  if (damage === "ignore-malformed" && registration === "malformed") registration = "present";
  if (damage === "discard-orphans" && registration === "absent") claim = reservation = "absent";
  if (damage === "infer-claim") claim = reservation;
  if (damage === "infer-reservation") reservation = claim;
  if (damage === "repair-ordinary" && writer === "ordinary" && registration === "present" &&
      claim === "ordinary" && reservation === "absent") return "replay";
  const blob = (cell: Cell) => {
    if (cell === "absent") return null;
    if (cell === "invalid") return new Uint8Array([1]).buffer;
    if (cell === "ordinary") return catalogIdentity(cell);
    if (cell === "old") return catalogIdentity(damage === "current-schema" ? key(1) : { ...key(1), schema: "d".repeat(64) });
    return catalogIdentity(key(cell));
  };
  const pair = readCatalogRecords(key(1).shard, registration, blob(claim), blob(reservation));
  if (!pair) return null;
  if (writer === "ordinary") return ordinaryCatalogWrite(pair);
  return split({ ...key(writer), phase: "claim", copy: null }, {
    local: scope, permit: scope, probe: { ...key(writer), scope, pristine: true }, ...pair,
  });
}

// The oracle names all valid images directly. One free name, one ordinary
// owner or one of two creators. Every other image must stop every writer.
function sameImage(a: Name, b: Name) {
  return a.registration === b.registration && a.claim === b.claim && a.reservation === b.reservation;
}

function checkImages(damage?: Damage) {
  const split = vi.fn(catalogClaim);
  let checked = 0, inserts = 0, replays = 0;
  for (const registration of ["absent", "present", "malformed"] as const)
    for (const claim of cells) for (const reservation of cells) for (const writer of writers) {
      const name = { registration, claim, reservation };
      const want = sameImage(name, vacant) ? "insert" : sameImage(name, occupied(writer)) ? "replay" : null;
      const got = decide(name, writer, damage, split);
      if (got !== want) return { name, writer, want, got };
      checked++;
      if (got === "insert") inserts++;
      if (got === "replay") replays++;
    }
  return { checked, inserts, replays, logicalCalls: split.mock.calls.length };
}

it("refines three physical records into one logical winner", () => {
  expect(checkImages()).toEqual({ checked: 324, inserts: 3, replays: 3, logicalCalls: 50 });
});

it.each([["absent", "infer-row"], ["malformed", "ignore-malformed"]] as const)(
  "the server projection rejects a %s registration before the logical rule sees a matching pair", (registration, fault) => {
    const name = { ...occupied(1), registration };
    const split = vi.fn(catalogClaim);
    expect(decide(name, 1, undefined, split)).toBeNull();
    expect(split).not.toHaveBeenCalled();
    expect(decide(name, 1, fault, split)).toBe("replay");
    expect(split).toHaveBeenCalledTimes(1);
  });

it.each(["infer-row", "infer-claim", "infer-reservation", "ignore-malformed", "current-schema",
  "repair-ordinary", "discard-orphans"] as const)("detects unsafe catalog interpretation %s", damage => {
  const result = checkImages(damage);
  expect(result).toMatchObject({ want: null, got: expect.stringMatching(/^(insert|replay)$/) });
});

// Standalone ordinary reports do not run through the registration upsert.
// Even a newer (epoch, seq) cannot authorize a report over a split name.
function checkReports(rowOnly = false) {
  let checked = 0, allowed = 0;
  for (const registration of ["absent", "present", "malformed"] as const)
    for (const claim of cells) for (const reservation of cells) {
      const name = { registration, claim, reservation };
      const accept = rowOnly ? registration === "present" : decide(name, "ordinary") === "replay";
      if (accept !== sameImage(name, occupied("ordinary"))) return { error: "wrong report authority", name };
      if (accept) allowed++;
      checked++;
    }
  return { checked, allowed };
}

it("allows an ordinary report to update only a complete ordinary registration", () => {
  expect(checkReports()).toEqual({ checked: 108, allowed: 1 });
  expect(checkReports(true)).toMatchObject({ error: "wrong report authority" });
});

// Cut a first insertion at each prefix, then race a retry against a different
// writer. An interrupted guard rolls back even the last write until commit.
function interrupted(writer: Writer, prefix: number, damage?: Damage) {
  const staged = { ...vacant };
  if (prefix >= 1) staged.registration = "present";
  if (prefix >= 2) staged.claim = writer;
  if (prefix >= 3) staged.reservation = writer;
  const committed = prefix === 4;
  return { disk: committed || damage === "torn" ? staged : vacant, ack: committed || damage === "early-ack" };
}

function checkCuts(damage?: Damage) {
  let checked = 0;
  for (const first of writers) for (let prefix = 0; prefix <= 4; prefix++) {
    const { disk, ack } = interrupted(first, prefix, damage);
    if (ack && decide(disk, first) !== "replay") return { error: "unbacked reply", first, prefix };
    for (const next of writers) {
      // Discard the first reply even on success. The next caller has only
      // the durable state. Either the first commit or the next one must win.
      const winner = prefix === 4 ? first : next;
      const decision = decide(disk, next);
      if (decision !== (prefix < 4 ? "insert" : first === next ? "replay" : null))
        return { error: "wrong decision after crash", first, prefix, next };
      const after = decision === "insert" ? interrupted(next, 4).disk : disk;
      for (const retry of writers) {
        if (decide(after, retry) !== (retry === winner ? "replay" : null))
          return { error: "wrong winner after retry", first, prefix, next, retry };
        checked++;
      }
    }
  }
  return { checked };
}

it("loses an uncommitted prefix or a committed reply and preserves the first durable writer", () => {
  expect(checkCuts()).toEqual({ checked: 135 });
  expect(checkCuts("torn")).toMatchObject({ error: "wrong decision after crash" });
  expect(checkCuts("early-ack")).toMatchObject({ error: "unbacked reply" });
});
