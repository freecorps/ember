/**
 * The status fan-out's pieces (#217 c6a, docs/design/auth-sharding.md §7.2, §7.3, §9): `eachShard` bounds each call by
 * its deadline and lets it fail alone; `mergeStatus` never reports a partial tier as complete (`wrappedUnder` null and
 * `missingShards` when a shard is missing, an error when none answered); `WindowRate` counts in memory against the
 * clock it is given. No wall clock: deadlines are the test's promises.
 */
import { describe, expect, it } from "vitest";
import { eachShard, mergeStatus, WindowRate, type AuthShardStatus, type ShardAnswer } from "../../src/shards/admin.ts";

const line = (shard: number, o: Partial<AuthShardStatus> = {}): AuthShardStatus => ({
  shard,
  objectId: `id${shard}`,
  grantKey: "ok",
  wrappedUnder: 2,
  users: 0,
  directoryEntries: 0,
  countedAt: 0,
  directoryPending: 0,
  outboxDepth: 0,
  stuckQueues: [],
  sensitiveRate: 0,
  authBusy: 0,
  ...o,
});
const ok = (l: AuthShardStatus): ShardAnswer<AuthShardStatus> => ({ shard: l.shard, ok: true, value: l });
const cv = (o: { open: boolean; previousOpen: boolean; cv?: string }) => ({ cv: o.cv ?? "1", cvAt: 0, cvW: null, cv1: null, cvAt1: null, cvW1: null, cv2: null, open: o.open, previousOpen: o.previousOpen });

describe("eachShard", () => {
  it("asks every shard; one that throws or outlives its deadline is reported alone, the rest answer", async () => {
    const gate = Promise.resolve();
    const asked: number[] = [];
    const r = await eachShard(
      3,
      (k) => {
        asked.push(k);
        return k === 0 ? Promise.resolve("a") : k === 1 ? Promise.reject(new Error("down")) : new Promise<string>(() => undefined);
      },
      () => gate.then(() => gate),
    );
    expect(asked).toEqual([0, 1, 2]);
    expect(r).toEqual([
      { shard: 0, ok: true, value: "a" },
      { shard: 1, ok: false, error: "down" },
      { shard: 2, ok: false, error: "Auth shard 2 did not answer in time" },
    ]);
  });
});

describe("mergeStatus (§7.2, §7.3)", () => {
  it("sums the counts, keeps the oldest generation and the worst grant key, and lists the highest reconfirmation rate first", () => {
    const s = mergeStatus([
      ok(line(0, { wrappedUnder: 3, sessions: 5, reconfirmRate: 1, beyondSupportedScale: false, getSession: { on: true }, claimsVersion: cv({ open: false, previousOpen: false }) })),
      ok(line(1, { wrappedUnder: 2, grantKey: "absent", sessions: 7, reconfirmRate: 4, beyondSupportedScale: true, getSession: { on: false, why: "plugin" }, claimsVersion: cv({ open: true, previousOpen: false, cv: "1" }) })),
      ok(line(2, { wrappedUnder: 4, grantKey: "unreadable", sessions: 1, reconfirmRate: 1, beyondSupportedScale: false, getSession: { on: true }, claimsVersion: cv({ open: false, previousOpen: true }) })),
    ]);
    expect(s).toMatchObject({ grantKey: "unreadable", wrappedUnder: 2, sessions: 13, reconfirmRate: 6, beyondSupportedScale: true, getSession: { on: false, why: "plugin" }, claimsVersion: { cv: "1", open: true, previousOpen: true } });
    expect(s.shards.map((l) => l.shard)).toEqual([1, 0, 2]);
    expect(s.missingShards).toBeUndefined();
  });

  it("what is encrypted under older generations (#299): summed, as far as the shard furthest behind; nothing while a shard does not say", () => {
    const [done, waiting, counting] = [{ newest: 3, under: { 1: 2, 4: 1 }, unreadable: [1, 4] as number[], state: "done", countedAt: 9 }, { newest: 3, under: { 1: 5, 2: 1 }, state: "waiting", movesAt: 70, countedAt: 8 }, { newest: 2, under: {}, state: "counting" }] as const;
    expect(mergeStatus([ok(line(0, { encrypted: done })), ok(line(1, { encrypted: waiting }))]).encrypted).toEqual({ newest: 3, under: { 1: 7, 2: 1, 4: 1 }, unreadable: [4], state: "waiting", movesAt: 70, countedAt: 8 }); // (shard 1 can read what it has under 1);
    expect(mergeStatus([ok(line(0, { encrypted: done })), ok(line(1, { encrypted: counting }))]).encrypted).toEqual({ newest: 2, under: { 1: 2, 4: 1 }, state: "counting" });
    expect(mergeStatus([ok(line(0, { encrypted: done })), ok(line(1))]).encrypted).toBeUndefined();
    expect(mergeStatus([ok(line(0, { encrypted: done })), { shard: 1, ok: false, error: "late" }]).encrypted).toBeUndefined();
  });

  it("a missing shard: listed, wrappedUnder null (the CLI deletes no generation on a partial answer), and no partial sum presented as the tier's (Gitar 4904306740)", () => {
    const refresh = { sessions: 5, reconfirmRate: 1, beyondSupportedScale: true, getSession: { on: true }, claimsVersion: cv({ open: false, previousOpen: true }) };
    const s = mergeStatus([ok(line(0, { wrappedUnder: 5, ...refresh })), { shard: 1, ok: false, error: "late" }]);
    expect(s).toEqual({ grantKey: "ok", wrappedUnder: null, claimsVersion: refresh.claimsVersion, shards: [line(0, { wrappedUnder: 5, ...refresh })], missingShards: [{ shard: 1, error: "late" }] });
  });

  it("an answer is read for the shard it was asked of: another shard's, or one without lines (an older build), is missing; an unknown grant key is unreadable, a non-number generation null (review A m-2)", () => {
    const older = { grantKey: "ok", wrappedUnder: 3 } as unknown as AuthShardStatus;
    const s = mergeStatus([
      ok(line(0, { wrappedUnder: 2 })),
      { shard: 1, ok: true, value: line(2) },
      { shard: 2, ok: true, value: older },
      ok(line(3, { grantKey: "toString" as never, wrappedUnder: undefined as never })),
    ]);
    expect(s.missingShards).toEqual([
      { shard: 1, error: "AuthMisrouted: Auth shard 1 answered as shard 2" },
      { shard: 2, error: "Auth shard 2 answered without its shard lines (an older @freecorps/ember-auth)" },
    ]);
    expect(s.shards.map((l) => [l.shard, l.grantKey, l.wrappedUnder])).toEqual([
      [0, "ok", 2],
      [3, "unreadable", null],
    ]);
    expect(s).toMatchObject({ grantKey: "unreadable", wrappedUnder: null });
  });

  it("a shard with no key material makes wrappedUnder null; without the refresh fields none is invented", () => {
    const s = mergeStatus([ok(line(0, { wrappedUnder: 1 })), ok(line(1, { wrappedUnder: null, grantKey: "absent" }))]);
    expect(s.wrappedUnder).toBeNull();
    expect(Object.keys(s).sort()).toEqual(["grantKey", "shards", "wrappedUnder"]);
  });

  it("no shard answering is an error naming each, never an empty tier", () => {
    expect(() => mergeStatus([{ shard: 0, ok: false, error: "a" }, { shard: 1, ok: false, error: "b" }])).toThrow("AuthRemoteUnavailable: no Auth shard answered (0: a; 1: b)");
  });
});

describe("WindowRate", () => {
  it("counts per second over the last minute, the previous window weighted by its overlap", () => {
    const r = new WindowRate(60_000);
    expect(r.rate(1_000)).toBe(0);
    for (let i = 0; i < 120; i++) r.note(1_000 + i);
    expect(r.rate(30_000)).toBe(2);
    // Half of the next window gone: half of the 120 still counts.
    expect(r.rate(90_000)).toBe(1);
    r.note(90_000);
    expect(r.rate(90_000)).toBeCloseTo(61 / 60);
    // Two windows later nothing is left.
    expect(r.rate(200_000)).toBe(0);
  });

  it("an idle gap drops only what is older than a minute (Mira 4904320333): the windows are aligned, so two or more rolled at once end a minute before now", () => {
    const r = new WindowRate(60_000);
    r.note(59_000);
    // One window later the event is 59 s old: weighted by the previous window's overlap with the last minute.
    expect(r.rate(118_000)).toBeCloseTo((1 * (1 - 58_000 / 60_000)) / 60);
    const idle = new WindowRate(60_000);
    idle.note(59_000);
    // 62 s later (two windows rolled at once): nothing of the last minute is lost.
    expect(idle.rate(121_000)).toBe(0);
    idle.note(121_000);
    expect(idle.rate(121_000)).toBe(1 / 60);
  });
});
