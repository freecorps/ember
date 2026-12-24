// The walk and `ember index` for projections (#249, docs/design/projections.md), whose builds go by the rules of the global
// indexes'. What a deploy does with them is in deploy-global-indexes.test.ts.
import { describe, expect, it } from "vitest";
import type { IndexBuild, IndexRef } from "../src/global-indexes.ts";
import { indexForget, indexReady, indexStatus, statusLines } from "../src/index-commands.ts";
import { A, map, N, world } from "./index-world.ts";

const P: IndexRef = { id: "c".repeat(16), name: "summary", projection: { version: 1, shard: "org", digest: "d1" } };
type World = Awaited<ReturnType<typeof world>>;
const shards = (w: World, ...names: string[]) => Promise.all(names.map((s) => w.exec("INSERT INTO shards (project, env, shard, kind, key, reported_at) VALUES ('chat', 'prod', ?, ?, ?, 0)", s, ...s.split(":"))));
/** A build of each of `refs` whose version is live. */
const building = async (refs: IndexRef[] = [P], ...names: string[]) => {
  const w = await world();
  await shards(w, ...names);
  const builds = await w.start(...refs);
  await w.deployed(builds);
  w.live.indexes = refs.filter((r) => !r.projection);
  w.live.projections = refs.flatMap((r) => (r.projection ? [{ id: r.id, name: r.name, shard: r.projection.shard, version: r.projection.version }] : []));
  return { ...w, builds };
};
const o = (w: World) => ({ exec: w.exec, project: "chat", env: "prod", target: w.target, served: w.listed(100), sleep: w.sleep, now: w.now, log: (l: string) => void w.lines.push(l) });
const status = async (w: World) => statusLines(await indexStatus(o(w)), "prod").join("\n");
let calls = 0;
/** `shard`'s row in a bucket, or that its `map` fails. */
const says = (w: World, { build }: IndexBuild, shard: string, n: number | null, version = 1) => {
  const at = w.buckets.projections(3);
  const call = { proj: P.id, shard, build, version, v: ++calls, ...(n === null ? { says: "failing" as const } : { says: "value" as const, value: { n }, order: {} }) };
  // A shard's first call learns the bucket's own nonce.
  const r = at.receive({ ...call, nonce: "a", was: null }, w.now());
  if (!r.ok && r.why === "held") expect(at.receive({ ...call, nonce: "b", was: r.nonce }, w.now())).toEqual({ ok: true });
};

describe("the walk", () => {
  it("asks the shards of the projection's kind, and every shard when an index is built with it", async () => {
    const names = ["org:a", "org:b", "user:x"];
    const alone = await building([P], ...names);
    expect(await alone.finish(alone.builds)).toMatchObject({ state: "ready" });
    expect(alone.live.asked.sort()).toEqual(["global:main", "org:a", "org:b"]);
    expect(alone.buckets.calls.flatMap((c) => c.ops.map((x: { op: string }) => x.op))).toContain("inspect");
    expect(await alone.record(P as never)).toMatchObject({ check: null, ready: alone.builds[0]!.build });
    const both = await building([A, P], ...names);
    expect(await both.finish(both.builds)).toMatchObject({ state: "ready" });
    expect(both.live.asked.sort()).toEqual(["global:main", ...names]);
  });

  it("paces its calls by the shards that it asks, and stops when none of the first ones answers, whatever else the environment has", async () => {
    const users = Array.from({ length: 300 }, (_, i) => `a:${i}`);
    const w = await building([P], "org:a", ...users);
    const began = w.now();
    expect(await w.finish(w.builds)).toMatchObject({ state: "ready", shards: 2 });
    expect(w.now() - began).toBeLessThan(2_000);
    const bad = await building([P], ...users, ...Array.from({ length: 150 }, (_, i) => `org:${i}`));
    const main = bad.live.others;
    bad.live.done["global:main"] = main;
    bad.live.others = () => ({ refused: { code: "MigrationRefused", message: "no" } });
    expect(await bad.finish(bad.builds, { workingMs: 0 })).toMatchObject({ state: "incomplete", why: expect.stringMatching(/none of the first \d+ shards asked was done/) });
  });

  it("needs no directory secret, unless an index is built with it", async () => {
    const w = await building([P], "org:a");
    w.live.done["global:main"] = w.live.done["org:a"] = () => ({ done: map(w.builds), blocked: "directory_secret" });
    expect(await indexReady({ ...o(w), index: "summary" })).toBe(true);
    const both = await building([A, P], "org:a");
    both.live.done["global:main"] = () => ({ done: { ...map(both.builds), [A.id]: 0 }, blocked: "directory_secret" });
    expect(await both.finish(both.builds)).toMatchObject({ state: "incomplete", why: expect.stringContaining("EMBER_DIRECTORY_SECRET") });
  });

  it("an operator's walk of the projection alone ends before the deploy's of an index with it", async () => {
    const w = await building([A, P], "a:x", "org:a");
    w.live.done["a:x"] = () => ({ done: { [A.id]: 0 } });
    expect(await w.finish(w.builds, { workingMs: 0 })).toMatchObject({ state: "incomplete" });
    expect(await indexReady({ ...o(w), index: "summary", workingMs: 0 })).toBe(true);
    expect(await status(w)).toMatch(/orders\.by_ref: building.*summary: complete/s);
  });

  it("a build that did not end is gone on with by `ready`, which says it of the projection", async () => {
    const w = await building([P], "org:a");
    w.live.done["org:a"] = () => ({ done: { [P.id]: 0 } });
    expect(await indexReady({ ...o(w), index: "summary", workingMs: 0 })).toBe(false);
    expect(w.lines.join("\n")).toContain("summary: not complete: 1 shard is not done. Until then every answer says complete: false");
    expect(await status(w)).toContain("1 not done: org:a\n    next: ember index ready summary --env prod");
    w.live.done = {};
    expect(await indexReady({ ...o(w), index: "summary" })).toBe(true);
    expect(await status(w)).toBe(`summary: complete (build ${w.builds[0]!.build})`);
  });
});

describe("ember index status", () => {
  it("shows the table of `global:main` of a projection that has one: how full it is, whether shards were left out, and that it cannot say", async () => {
    const w = await building([P], "org:a");
    await w.finish(w.builds);
    const line = "projection:summary in global:main";
    // Without `to` nobody asks global:main.
    w.live.down.add("global:main");
    expect(await status(w)).not.toContain(line);
    w.live.projections = w.live.projections.map((p) => ({ ...p, to: "global:main" }));
    expect(await status(w)).toMatch(/^summary: complete .*\n    projection:summary in global:main: global:main does not answer \(/);
    w.live.down.clear();
    expect(await status(w)).toContain(`${line}: global:main has not read an index bucket yet`);
    const t = { proj: P.id, rows: 3, maxRows: 5, short: false, waiting: 0, invalid: { n: 0, shards: [] }, failing: [], complete: true };
    w.live.targets = [t];
    expect((await status(w)).split("\n").slice(1)).toEqual([`    ${line}: 3 of at most 5 rows`]);
    w.live.targets = [{ ...t, rows: 5, short: true, waiting: 1, complete: false }];
    const full = await status(w);
    expect(full).toContain(`${line}: 5 of at most 5 rows, and 1 index bucket still to be read: not complete\n    shards are missing there, since it was full`);
    // What `ctx.directory.projection` answers does not depend on it.
    expect(full).toMatch(/^summary: complete/);
    expect((await indexStatus(o(w))).indexes[0]!.projection).toMatchObject({ target: { rows: 5, maxRows: 5, short: true, waiting: 1, complete: false } });
    w.live.targets = [{ ...t, invalid: { n: 2, shards: ["org:a"] }, failing: [{ b: 7, error: "no answer" }], complete: false }];
    expect((await status(w)).split("\n").slice(1)).toEqual([
      `    ${line}: 3 of at most 5 rows: not complete`,
      "    global:main could not read index bucket 7 (no answer): it tries again by itself",
      expect.stringMatching(/^    the table cannot take the row of 2 shards, .*: org:a, \.\.\.\. Raise the projection's `version`/),
    ]);
  });

  it("names the shards whose `map` fails: one without a row keeps it from being complete", async () => {
    const w = await building([P], "org:a", "org:b");
    await w.finish(w.builds);
    const [build] = w.builds as [IndexBuild];
    says(w, build, "org:a", 5);
    says(w, build, "org:b", null);
    expect(await status(w)).toBe(`summary: not complete (build ${build.build}): map fails in shards that have no row of version 1: org:b\n    next: ember shards inspect org:b --env prod`);
    says(w, build, "org:b", 1);
    expect(await status(w)).toBe(`summary: complete (build ${build.build})`);
  });

  it("one that keeps a row of the `version` before counts as one without a row, and comes before those that keep a row of this one", async () => {
    const w = await building([P], "org:a", "org:b", "org:c");
    const [{ build }] = w.builds as [IndexBuild];
    says(w, w.builds[0]!, "org:a", 5, 0);
    says(w, w.builds[0]!, "org:a", null, 1);
    for (let i = 0; i < 8; i++) says(w, w.builds[0]!, `org:0${i}`, 5), says(w, w.builds[0]!, `org:0${i}`, null);
    expect(await indexReady({ ...o(w), index: "summary" })).toBe(false);
    expect(w.lines).toContainEqual(expect.stringMatching(/^summary: built \(4 shards asked\)$/));
    expect(w.lines.join("\n")).not.toContain("summary: complete");
    const all = await status(w);
    expect(all).toContain(`summary: not complete (build ${build}): map fails in shards that have no row of version 1: org:a\n`);
    expect(all).toContain("map fails in shards that keep a row of before: org:00, org:01, ");
    expect(all).toContain("next: ember shards inspect org:a --env prod");
    expect((await indexStatus(o(w))).indexes[0]!.projection).toMatchObject({ version: 1, without: ["org:a"], failing: { length: 6 } });
  });

  it("the version in service has another `version` than the last build: a deploy builds it", async () => {
    const w = await building([P]);
    await w.finish(w.builds);
    w.live.projections[0]!.version = 2;
    expect(await status(w)).toContain("its version is 2, and its last build is of version 1\n");
    // The secret of the indexes changes nothing.
    w.live.projections[0]!.version = 1;
    w.live.check = "another";
    expect(await status(w)).toContain("summary: complete");
  });
});

describe("ember index forget", () => {
  const known = { known: async () => ["org:a", "user:x"] };
  it("sees a projection's row in an app without a global index, and deletes it; a shard with rows, or one that has something to send, is refused", async () => {
    const w = await building([P], "org:a");
    says(w, w.builds[0]!, "org:a", 5);
    const run = () => indexForget({ ...o(w), ...known }, "org:a", true);
    let owed = { projection: "summary", rows: true, due: null as number | null };
    w.live.owed = () => [owed];
    await expect(run()).rejects.toThrow("org:a answers and has rows of summary: if the index buckets forgot it, the projection would have no row of it. Delete its rows, which deletes that row, and");
    owed = { ...owed, rows: false, due: 5 };
    await expect(run()).rejects.toThrow("1 change that it has not sent");
    owed = { ...owed, due: null };
    expect(await run()).toBe(true);
    expect(w.lines.join("\n")).toMatch(/1 index bucket knew it.*keeps the name for an hour/s);
    expect(w.buckets.projections(3).knows("org:a")).toBe(false);
    // One of another kind says nothing of it, and need not.
    w.live.owed = () => [];
    expect(await indexForget({ ...o(w), ...known }, "user:x", true)).toBe(true);
    expect(w.lines.join("\n")).not.toContain("does not say");
  });
});

it("an empty registry record of the version is no version: the next deploy builds it", async () => {
  const w = await building([P]);
  await w.finish(w.builds);
  await w.exec("DELETE FROM proj_versions");
  expect(await status(w)).toContain("its version is 1, and its last build is of none that is known");
  expect(map(w.builds)).toEqual({ [P.id]: w.builds[0]!.build });
  expect(w.buckets.ready(P.id, w.builds[0]!.build)).toBe(N);
});
