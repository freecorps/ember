/**
 * #1011's model (`model.ts`): the Auth object asks one organization's shard whether it was restored. Every state of each job,
 * and each part of the rule taken out, which a job then finds. The larger jobs are in `faults.test.ts`.
 */
import { describe, expect, it } from "vitest";
import { explore, type Options, type Seed } from "./model.ts";

const AB = ["A", "B"];

describe("#1011 model: the witness", () => {
  it("no restore: however often the object sleeps, nothing is asked for again, and every change arrives", () => {
    const r = explore({ shards: AB, writes: ["A", "B", "B"], sleeps: 2, quiet: true });
    expect(r.failing).toBeNull();
    expect(r.counts["no restore"]).toBeGreaterThan(0);
  });

  it.each<[string, Options]>([
    ["changes of both shards", { shards: AB, writes: ["B", "A", "B"], restore: true }],
    ["after a sleep", { shards: AB, writes: ["B", "A"], restore: true, sleeps: 1 }],
    ["the witness asks for its rows", { shards: AB, writes: ["A", "B"], restore: true, asks: "A" }],
    ["no shard can be told", { shards: AB, writes: ["B", "B"], restore: true, down: "A", noOther: true }],
  ])("a restore, %s: every shard ends with the object's rows, with no further write", (_n, o) => {
    const r = explore(o);
    expect(r.failing).toBeNull();
    expect(Object.keys(r.counts)).toEqual(expect.arrayContaining(["late", "no restore"]));
    expect(Object.keys(r.counts).filter((k) => k.startsWith("restored: ")).length).toBeGreaterThan(0);
  }, 120_000);

  it.each<[keyof Seed, Options]>([
    ["noRule", { shards: AB, writes: ["B"], restore: true }],
    ["noOwnNumber", { shards: AB, writes: ["B"], restore: true, asks: "B" }],
    ["noOwnNumber", { shards: AB, writes: ["A"], restore: true, asks: "A" }],
    ["noFarewell", { shards: AB, writes: ["B", "B"], restore: true, down: "A" }],
    ["keepsName", { shards: AB, writes: ["B", "B"], restore: true, down: "A", noOther: true }],
    ["skipsWaiting", { shards: AB, writes: ["A"], deaths: 1 }],
    ["noLift", { shards: AB, writes: ["A"], restore: true }],
  ])("without a part of the rule (%s) a shard keeps what it should not", (seed, o) => {
    expect(explore(o, { [seed]: true }).failing?.violations[0]).toMatch(/^shard [AB] has/);
  }, 120_000);

  it("the known hole: a restore while the witness before, which did not answer, is still owed its last number", () => {
    const r = explore({ shards: AB, writes: ["B", "B"], restore: true, down: "A", hole: true });
    expect(r.failing?.path).toEqual(["bookmark", "write B", "number", "down", "tell another", "send B", "restore"]);
  });
});
