import { expect, it } from "vitest";
import { bucketOf } from "../src/directory.ts";
import { catalogIdentity, readCatalogRecords, ordinaryCatalogWrite, canEnableCatalog, type CatalogScope, catalogClaim, type ClaimEvidence, advanceOwner, advanceCreation, creationJournal, type CreationAck, type CreationJournal } from "../src/range-creation.ts";

const key = { plan: "single-v1", shard: "org:a", schema: "a".repeat(64), id: "00000000-0000-4000-8000-000000000001" } as const;
const copy = "00000000-0000-4000-8000-000000000002";
const claim = creationJournal({ ...key, phase: "claim", copy: null });
const claimed = { ...key, ok: true, kind: "claimed" } as const;
const staged = { ...key, ok: true, kind: "staged", copy } as const;
const activated = { ...staged, kind: "activated" } as const;

it("only a matching reply can advance each step and replays are read-only", () => {
  const stage = advanceCreation(claim, claimed)!;
  const activate = advanceCreation(stage, staged)!;
  const done = advanceCreation(activate, activated)!;
  expect([stage.phase, activate.phase, done.phase]).toEqual(["stage", "activate", "published"]);
  expect(advanceCreation(claim, staged)).toBeNull();
  expect(advanceCreation(claim, activated)).toBeNull();
  expect(advanceCreation(stage, activated)).toBeNull();
  for (const j of [stage, activate, done]) {
    expect(advanceCreation(j, claimed)).toBe(j);
    if (j !== stage) expect(advanceCreation(j, staged)).toBe(j);
    for (const patch of [{ id: copy }, { shard: "org:b" }, { schema: "b".repeat(64) }, { plan: "old" },
      { ok: false }, { kind: "unknown" }, { copy: key.id }, { copy: "" }])
      expect(advanceCreation(j, { ...activated, ...patch } as CreationAck)).toBeNull();
  }
  expect(advanceCreation(done, activated)).toBe(done);
});

it("rejects invalid combinations and malformed persisted fields", () => {
  for (const patch of [{ plan: "many" }, { shard: "" }, { schema: "short" }, { id: "bad" }, { phase: "other" },
    { copy }, { phase: "activate" }, { phase: "published", copy: "bad" }])
    expect(() => creationJournal({ ...claim, ...patch } as CreationJournal)).toThrow(/Invalid range creation/);
});

it("only stage draws a storage identity and only that copy can activate", () => {
  const noDraw = (): never => { throw new Error("unexpected copy"); };
  const stage = advanceCreation(claim, claimed)!;
  const activate = advanceCreation(stage, staged)!;
  expect(advanceOwner(null, claim, noDraw)).toBeNull();
  expect(advanceOwner(null, activate, noDraw)).toBeNull();
  expect(() => advanceOwner(null, stage, () => "bad")).toThrow(/Invalid/);
  const pending = advanceOwner(null, stage, () => copy)!;
  expect(pending).toEqual({ ...key, copy, state: "staging" });
  expect(advanceOwner(pending, stage, noDraw)).toBe(pending);
  for (const patch of [{ copy: key.id }, { id: copy }, { shard: "org:b" }, { schema: "b".repeat(64) }])
    expect(advanceOwner(pending, { ...activate, ...patch } as CreationJournal, noDraw)).toBeNull();
  const serving = advanceOwner(pending, activate, noDraw)!;
  expect(serving.state).toBe("serving");
  expect(advanceOwner(serving, stage, noDraw)).toBe(serving);
  expect(advanceOwner(serving, activate, noDraw)).toBe(serving);
  expect(advanceOwner(serving, advanceCreation(activate, activated)!, noDraw)).toBeNull();
});

const local = { layout: "buckets", n: 32, incarnation: "test", environment: "test", bucket: bucketOf(key.shard, 32),
  storage: copy, kind: "org", schema: key.schema } as const;
const probe = { ...key, scope: local, pristine: true } as const;
const evidence = { local, permit: local, probe, registration: null, reservation: null } as const;

it("enables only a valid prepared scope with its own pinned target", () => {
  expect(canEnableCatalog(local, { ...local }, { ...local })).toBe(true);
  expect(canEnableCatalog(local, null, local)).toBe(false);
  for (const patch of [{ bucket: -1 }, { bucket: 32 }, { bucket: 1.5 }, { kind: "org:a" }, { kind: "global" },
    { kind: "auth" }, { kind: "" }, { schema: "bad" }, { storage: "" }, { environment: "" }, { n: 5 }]) {
    const bad = { ...local, ...patch };
    expect(canEnableCatalog(bad, bad, bad)).toBe(false);
  }
  for (const patch of [{ environment: "new" }, { kind: "other" }, { schema: "b".repeat(64) }, { storage: key.id },
    { bucket: (local.bucket + 1) % 32 }, { incarnation: "changed" }, { n: 64 }, { layout: "other" }]) {
    const other = { ...local, ...patch } as CatalogScope;
    expect(canEnableCatalog(local, other, local)).toBe(false);
    expect(canEnableCatalog(local, local, other)).toBe(false);
  }
});

it("inserts only on two explicit absences and replays only a matching pair", () => {
  const records = [null, key, "ordinary", { ...key, id: copy }, { ...key, schema: "b".repeat(64) },
    { ...key, shard: "org:b" }, { ...key, plan: "other" }, undefined] as const;
  for (const registration of records) for (const reservation of records) {
    const decision = catalogClaim(claim, { ...evidence, registration, reservation } as ClaimEvidence);
    expect(decision).toBe(registration === null && reservation === null ? "insert"
      : registration === key && reservation === key ? "replay" : null);
  }
  expect(catalogClaim({ ...claim, phase: "stage", copy: null }, evidence)).toBeNull();
});

it("binds the permit and probe to the receiving bucket lifetime and exact attempt", () => {
  for (const record of [null, key]) {
    const state = { ...evidence, registration: record, reservation: record };
    for (const patch of [{ environment: "other" }, { storage: key.id }, { kind: "other" }, { schema: "b".repeat(64) },
        { layout: "global" }, { n: 64 }, { incarnation: "new" }, { bucket: (local.bucket + 1) % 32 }]) {
      const scope = { ...local, ...patch };
      for (const changed of [{ permit: scope }, { probe: { ...probe, scope } }, { local: scope }])
        expect(catalogClaim(claim, { ...state, ...changed } as ClaimEvidence)).toBeNull();
    }
    for (const changed of [{ permit: null }, { probe: null }, { probe: { ...probe, pristine: false } },
        { probe: { ...probe, id: copy } }, { probe: { ...probe, shard: "org:b" } }])
      expect(catalogClaim(claim, { ...state, ...changed } as ClaimEvidence)).toBeNull();
  }
});

it("even matching evidence cannot authorize a malformed scope or misrouted claim", () => {
  for (const patch of [{ layout: "global" }, { storage: "bad" }, { n: 1 }, { incarnation: "" }, { environment: "" },
      { bucket: (local.bucket + 1) % 32 }, { kind: "o" }, { schema: "b".repeat(64) }]) {
    const scope = { ...local, ...patch };
    expect(catalogClaim(claim, { ...evidence, local: scope, permit: scope, probe: { ...probe, scope } } as ClaimEvidence)).toBeNull();
  }
});

const example = { ...key, id: "01234567-89ab-4cde-bf01-23456789abcd", schema: "0123456789abcdef".repeat(4) };
const encoded = "010123456789ab4cdebf0123456789abcd" + "0123456789abcdef".repeat(4);
const bytesOf = (s: string) => Uint8Array.from(Buffer.from(s, "hex")).buffer;

it("stores the initial identity in fixed byte order, separate from the primary key", () => {
  expect(Buffer.from(catalogIdentity(example)).toString("hex")).toBe(encoded);
  expect(Buffer.from(catalogIdentity("ordinary")).toString("hex")).toBe("00");
  const shard = "org:a:b\0c";
  const pair = readCatalogRecords(shard, "present", bytesOf(encoded), bytesOf(encoded));
  expect(pair).toEqual({ registration: { ...example, shard }, reservation: { ...example, shard } });
  expect(ordinaryCatalogWrite(pair!)).toBeNull();
  for (const shard of ["org:\ud800", "org:", ":key", "no-kind", "global:main", "auth:one"]) {
    expect(readCatalogRecords(shard, "present", bytesOf(encoded), bytesOf(encoded))).toBeNull();
    expect(() => catalogIdentity({ ...example, shard })).toThrow(/Invalid range catalog name/);
  }
  for (const bad of [{ id: "bad" }, { id: example.id.toUpperCase() }, { schema: "g".repeat(64) }, { schema: "a" }])
    expect(() => catalogIdentity({ ...example, ...bad })).toThrow(/Invalid range creation identity/);
});

it("refuses malformed storage in either copy without treating it as an absent row", () => {
  const good = bytesOf(encoded);
  for (const bad of [bytesOf(""), bytesOf("01"), bytesOf("0000"), bytesOf("00" + encoded.slice(2)),
    bytesOf("02" + encoded.slice(2)), bytesOf(encoded.slice(2)), bytesOf(encoded.slice(0, -2)), bytesOf(encoded + "ff"),
    bytesOf(encoded.replace("4cde", "3cde")), bytesOf(encoded.replace("bf01", "cf01")), undefined, "00", 0]) {
    expect(readCatalogRecords(key.shard, "present", bad as ArrayBuffer, good)).toBeNull();
    expect(readCatalogRecords(key.shard, "present", good, bad as ArrayBuffer)).toBeNull();
  }
  expect(readCatalogRecords(key.shard, "absent", null, null)).toEqual({ registration: null, reservation: null });
  expect(readCatalogRecords(key.shard, "present", null, null)).toBeNull();
  expect(readCatalogRecords(key.shard, "absent", good, good)).toBeNull();
  expect(readCatalogRecords(key.shard, "malformed", good, good)).toBeNull();
});

it("requires two explicit ordinary markers and never fills a missing record on replay", () => {
  const ordinary = bytesOf("00"), split = bytesOf(encoded);
  for (const a of [null, ordinary, split]) for (const b of [null, ordinary, split]) {
    const pair = readCatalogRecords(key.shard, a ? "present" : "absent", a, b)!;
    expect(ordinaryCatalogWrite(pair)).toBe(!a && !b ? "insert" : a === ordinary && b === ordinary ? "replay" : null);
    expect(catalogClaim({ ...claim, id: example.id, schema: example.schema }, {
      local: { ...local, schema: example.schema }, permit: { ...local, schema: example.schema },
      probe: { ...example, scope: { ...local, schema: example.schema }, pristine: true }, ...pair,
    })).toBe(!a && !b ? "insert" : a === split && b === split ? "replay" : null);
  }
});
