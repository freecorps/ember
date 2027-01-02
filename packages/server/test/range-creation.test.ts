import { expect, it } from "vitest";
import { advanceCreation, creationJournal, type CreationAck, type CreationJournal } from "../src/range-creation.ts";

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
