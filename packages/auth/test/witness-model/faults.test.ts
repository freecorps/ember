/** #1011's model (`model.ts`), its larger jobs: a restore of an object that also dies anywhere, and a witness that stops answering. */
import { describe, expect, it } from "vitest";
import { explore, type Options } from "./model.ts";

describe("#1011 model: the witness, with faults", () => {
  it.each<[string, Options, string]>([
    ["the object dies once, anywhere", { shards: ["A", "B"], writes: ["B", "A"], restore: true, deaths: 1 }, "restored: step"],
    ["the witness stops answering", { shards: ["A", "B"], writes: ["B", "B"], restore: true, down: "A" }, "restored: no answer"],
    ["the same, of three shards", { shards: ["A", "B", "C"], writes: ["B"], restore: true, down: "A" }, "restored: no answer"],
  ])("a restore, %s: every shard ends with the object's rows", (_n, o, seen) => {
    const r = explore(o);
    expect(r.failing).toBeNull();
    expect(r.counts[seen]).toBeGreaterThan(0);
    expect(r.counts["restored: its mark is above"]).toBeGreaterThan(0);
  }, 300_000);
});
