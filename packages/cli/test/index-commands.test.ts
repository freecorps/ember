// `ember index status | lookup | ready | rebuild | forget` (docs/design/routing.md §3.7 to §3.9, #248 slice 2c3), over the world
// of the walk's own tests (index-world.ts). A rebuild through `ember deploy` is in deploy-global-indexes.test.ts.
import { describe, expect, it } from "vitest";
import { type IndexCommand, indexForget, indexLookup, indexReady, indexRebuild, indexStatus, keyOf, lookupLines, statusLines } from "../src/index-commands.ts";
import { servedVersions } from "../src/global-indexes.ts";
import { A, B, building, map, WORKER, type world } from "./index-world.ts";

type World = Awaited<ReturnType<typeof world>>;
const deps = (w: World): IndexCommand => ({ exec: w.exec, project: "chat", env: "prod", target: w.target, served: (since) => servedVersions(w.cf.client, WORKER, since), sleep: w.sleep, now: w.now, log: (l) => w.lines.push(l) });
const status = async (w: World) => {
  const s = await indexStatus(deps(w));
  return { ...s, first: s.indexes[0]!, text: statusLines(s, "prod").join("\n") };
};
/** An index whose build every shard is done with. */
const complete = async (...names: string[]) => {
  const w = await building(...(names.length ? names : ["room:a", "room:b"]));
  expect(await w.finish(w.builds)).toMatchObject({ state: "ready" });
  w.lines.length = 0;
  return w;
};
const back = (w: World & { builds: Parameters<typeof map>[0] }) => (w.goLive(null), w.goLive(map(w.builds)));

describe("ember index status", () => {
  it("complete, and writes nothing in the buckets", async () => {
    const w = await complete();
    w.buckets.calls.length = 0;
    const s = await status(w);
    expect(s.first).toEqual({ index: A.name, id: A.id, state: "complete", build: w.build, why: [], stale: 0, holding: [], accepted: [], next: null });
    expect(s.text).toBe(`orders.by_ref: complete (build ${w.build})`);
    expect(new Set(w.buckets.calls.flatMap((c) => c.ops.map((o: { op: string }) => o.op)))).toEqual(new Set(["inspect"]));
  });

  it("a build under way: how far it is, the shards that are not done, and what goes on with it", async () => {
    const w = await building("room:a", "room:b");
    expect((await status(w)).text).toBe(`orders.by_ref: building (build ${w.build}): its shards were not asked yet\n    next: ember index ready orders.by_ref --env prod`);
    w.live.done["room:a"] = () => ({ done: { [A.id]: 0 } });
    await w.finish(w.builds, { workingMs: 0 });
    expect((await status(w)).first).toMatchObject({ state: "building", why: ["the shards were asked up to room:b; 1 not done: room:a"] });
  });

  it("an index that no version had a build of yet, and none at all", async () => {
    const w = await complete();
    w.live.indexes = [A, B];
    expect((await status(w)).text).toContain(`${B.name}: not complete: it is new\n    next: ember deploy --env prod`);
    w.live.indexes = [];
    await w.exec("DELETE FROM gidx_builds");
    expect((await status(w)).text).toBe("no global index");
  });

  it("after a rollback outside the CLI: why, and that a deploy builds it again", async () => {
    const w = await complete();
    w.goLive(null);
    w.live.indexes = [];
    expect((await status(w)).first).toMatchObject({ state: "incomplete", why: [expect.stringContaining("the version in service does not have it: a rollback")], next: "ember deploy --env prod" });
    // Undone: lookups of the version in service are called complete, and rows may be missing.
    w.goLive(map(w.builds));
    w.live.indexes = [A];
    const s = await status(w);
    expect(s.first).toMatchObject({ state: "incomplete", stale: s.buckets, why: [expect.stringMatching(/the version that was in service since its last build \(.*\) has no build of it: a rollback/)], next: "ember deploy --env prod" });
    expect(s.text).toContain("still call its lookups complete, although rows may be missing. To end that now: ember index ready orders.by_ref --env prod");
  });

  it("a bucket that lost its data needs a rebuild, which no deploy would begin", async () => {
    const w = await complete();
    w.lose(7);
    expect((await status(w)).first).toMatchObject({ state: "incomplete", why: [expect.stringContaining("1 index bucket does not have the build")], next: "ember index rebuild orders.by_ref --env prod --yes" });
  });

  it("the shards that hold it back, a bucket that refused a delivery, and one that does not answer", async () => {
    const w = await complete();
    w.bucket(3).receive({ kind: "open", shard: "room:slow", check: "check", index: A.id, build: w.build, was: null, nonce: "n", v: 1, more: true, pairs: [] } as never);
    w.bucket(4).refused(A.id, w.clock.now + 1_000, 60_000);
    let s = await status(w);
    expect(s.first).toMatchObject({ state: "incomplete", holding: ["room:slow"], next: "ember shards inspect room:slow --env prod" });
    expect(s.text).toContain("shards that are still sending: room:slow");
    expect(s.text).toContain(`also: an index bucket refused a delivery; complete again at ${new Date(w.clock.now + 61_000).toISOString()}`);
    const other = await complete();
    other.buckets.dead.add(9);
    s = await status(other);
    expect(s.first).toMatchObject({ state: "incomplete", why: ["not every index bucket answered"] });
    expect(s.warnings).toEqual([expect.stringContaining("1 of 128 index buckets did not answer (9)")]);
  });

  it("says when global:main has no layout secret, the directory secret is gone or another one, and a deploy holds the lock", async () => {
    const w = await complete();
    w.live.done["global:main"] = () => ({ done: { [A.id]: 0 }, blocked: "layout_secret" });
    const s = await status(w);
    expect(s.warnings).toEqual([expect.stringContaining("global:main runs without EMBER_DIR_LAYOUT")]);
    expect(s.first).toMatchObject({ state: "incomplete", why: ["global:main sends nothing (above)"] });
    delete w.live.done["global:main"];
    w.live.check = "another";
    expect((await status(w)).first.why).toEqual([expect.stringContaining("EMBER_DIRECTORY_SECRET changed")]);
    w.live.check = "check";
    const l = await w.lease();
    expect((await status(w)).warnings).toEqual([expect.stringContaining("holds the deploy lock")]);
    await l.release();
  });

  it("Cloudflare's list that cannot be read is said, and is no proof", async () => {
    const w = await complete();
    const s = await indexStatus({ ...deps(w), served: (since) => (since.length ? Promise.reject(new Error("the list is down")) : servedVersions(w.cf.client, WORKER, [])) });
    expect(s.indexes[0]).toMatchObject({ state: "incomplete", why: ["the list is down"] });
  });

  it("a removed index is named only while buckets have to be told", async () => {
    const w = await complete();
    const removed = await w.remove(A);
    w.live.indexes = [];
    expect((await status(w)).first).toMatchObject({ state: "removed", next: "ember deploy --env prod" });
    await w.exec("UPDATE gidx_builds SET erased = ?", removed);
    expect((await status(w)).indexes).toEqual([]);
  });

  it("a runtime from before the operation is named", async () => {
    const w = await complete();
    const old = { ...w.target, fetch: (async (u: string | URL | Request, i?: RequestInit) => (String(i?.body).includes("inspect") ? Response.json({ ok: false, error: { code: "bad_request", message: "ops: up to 100 of" } }, { status: 400 }) : w.target.fetch(u, i))) as typeof fetch };
    await expect(indexStatus({ ...deps(w), target: old })).rejects.toThrow("needs admin API level 44");
  });
});

describe("ember index ready", () => {
  it("goes on with a build where the walk stopped, without a deploy; then there is nothing to do", async () => {
    const w = await building("room:a", "room:b");
    w.live.done["room:b"] = () => ({ done: { [A.id]: 0 } });
    expect(await indexReady({ ...deps(w), workingMs: 0 })).toBe(false);
    expect(w.lines.join("\n")).toContain("or go on without the rows of it: ember index ready orders.by_ref --env prod --accept-missing --yes");
    delete w.live.done["room:b"];
    w.live.asked.length = 0;
    expect(await indexReady(deps(w))).toBe(true);
    expect(w.live.asked).toEqual(["global:main", "room:b"]);
    w.live.asked.length = 0;
    expect(await indexReady({ ...deps(w), index: A.name })).toBe(true);
    expect(w.lines.at(-1)).toBe(`orders.by_ref: the build ${w.build} is complete already`);
    expect(w.live.asked).toEqual([]);
  });

  it("does not call an index complete whose bucket lost its data or does not answer", async () => {
    const w = await complete();
    w.buckets.dead.add(9);
    expect(await indexReady(deps(w))).toBe(false);
    expect(w.lines).toEqual([expect.stringMatching(/orders\.by_ref: 1 index bucket did not answer \(9\).*Run this again/)]);
    w.buckets.dead.clear();
    w.lose(7);
    expect(await indexReady(deps(w))).toBe(false);
    expect(w.lines.at(-1)).toBe(`orders.by_ref: not complete: 1 index bucket does not have the build ${w.build} any more: it lost its data\n    next: ember index rebuild orders.by_ref --env prod --yes`);
  });

  it("--accept-missing lists the shards and accepts none without --yes; with it the index is complete, and says without whom", async () => {
    const w = await building("room:a", "room:b");
    w.live.done["room:b"] = () => ({ refused: { code: "MigrationRefused", message: "no" } });
    const o = { ...deps(w), index: A.name, acceptMissing: true, workingMs: 0 };
    expect(await indexReady(o)).toBe(false);
    // Nor does --yes alone.
    expect(await indexReady({ ...o, acceptMissing: false, yes: true })).toBe(false);
    expect(w.lines.join("\n")).toMatch(/room:b: MigrationRefused: no\n +nothing was accepted\. With --yes/);
    expect(w.ready(A.id, w.build)).toBe(0);
    expect(await indexReady({ ...o, yes: true })).toBe(true);
    expect(w.lines.join("\n")).toMatch(/complete \(\d shards? asked\), without the rows of 1 shard:\n +room:b: MigrationRefused: no\n +A lookup may say that nobody has a key/);
    expect(w.ready(A.id, w.build)).toBe(128);
    const s = await status(w);
    expect(s.first).toMatchObject({ state: "complete", accepted: ["room:b"] });
    expect(s.text).toContain("without the rows of 1 shard that was accepted as missing: room:b");
    await expect(indexReady({ ...deps(w), acceptMissing: true, yes: true })).rejects.toThrow("--accept-missing takes one index");
  });

  it("accepts no catalog that may miss shards, and no version without the index", async () => {
    const w = await building("room:a");
    w.live.done["room:a"] = () => ({ done: { [A.id]: 0 } });
    w.live.features = ["shards", "shards-kinds-all", "shards-losses", "shards-migration", "shards-occupancy-cross-check"];
    w.live.api.shards = () => ({ ok: true, shards: [{ shard: "global:main" }, { shard: "room:a" }], next: null });
    w.live.api["shards/migration"] = () => ({ ok: true, layout: "buckets", root: "decided", n: 128, incarnation: "i1", dirDoId: "d", maxRowid: 0, losses: { since: 1, acked: 0, rows: [] } });
    w.live.api["shards/buckets"] = () => ({ ok: true, missing: [], errors: [], next: null });
    const o = { ...deps(w), index: A.name, acceptMissing: true, yes: true, workingMs: 0 };
    expect(await indexReady(o)).toBe(false);
    expect(w.lines.join("\n")).toContain("the shard catalog may miss shards");
    const gone = await building("room:a");
    gone.live.done["room:a"] = () => ({ done: { [A.id]: 0 } });
    back(gone);
    expect(await indexReady({ ...deps(gone), index: A.name, acceptMissing: true, yes: true, workingMs: 0 })).toBe(false);
    expect([w.ready(A.id, w.build), gone.ready(A.id, gone.build)]).toEqual([0, 0]);
  });

  it("takes `ready` back after a rollback that was undone, and sends the operator to a deploy", async () => {
    const w = await complete();
    back(w);
    expect(await indexReady({ ...deps(w), index: A.name })).toBe(false);
    expect(w.ready(A.id, w.build)).toBe(0);
    expect(w.lines.join("\n")).toMatch(/served traffic without orders\.by_ref\. Lookups of orders\.by_ref are incomplete until the next deploy builds it again\n +next: ember deploy --env prod/);
    expect((await status(w)).first).toMatchObject({ state: "incomplete", stale: 0 });
  });

  it("does nothing while a deploy is between its announcement and its version", async () => {
    const w = await building("room:a");
    const l = await w.lease();
    await expect(indexReady(deps(w))).rejects.toThrow("holds the deploy lock");
    await l.release();
    expect(await w.record()).toMatchObject({ build: w.build, removed: 0 });
    // Nor does it walk for minutes, to be refused at the end.
    expect(w.live.asked).toEqual([]);
    await expect(indexReady({ ...deps(w), index: "x.y" })).rejects.toThrow("chat/prod has no build of x.y (it has orders.by_ref)");
  });
});

describe("ember index lookup", () => {
  it("sends the key in the body, and says what an answer that is not complete means", async () => {
    const w = await complete();
    w.live.lookup = (b) => (expect(b).toEqual({ index: A.name, key: ["r-1", null], cursor: "c" }), { claimants: [{ shard: "room:a", ids: ["1", "2"], more: true }], cursor: "next", complete: false });
    const p = await indexLookup(w.target, A.name, keyOf('["r-1", null]'), "c");
    expect(lookupLines(A.name, p)).toEqual(["room:a  1, 2, ...", "not complete: a shard may have the key and not be here. ember index status orders.by_ref says why", "more shards: --cursor next"]);
    expect(lookupLines(A.name, { claimants: [], cursor: null, complete: true })[0]).toBe("no shard says that it has this key");
    expect(lookupLines(A.name, { claimants: [], cursor: null, complete: false })[0]).toBe("no shard that is known of has this key");
  });

  it("a key that is no JSON array is not repeated in the error", () => {
    for (const bad of ["secret@example.com", '"secret@example.com"', "{}"]) {
      expect(() => keyOf(bad)).toThrow("the key is a JSON array");
      try { keyOf(bad); } catch (e) { expect(String(e)).not.toContain("secret@"); }
    }
  });
});

describe("ember index forget", () => {
  const opened = async () => {
    const w = await complete();
    w.bucket(3).receive({ kind: "open", shard: "room:gone", check: "check", index: A.id, build: w.build, was: null, nonce: "n", v: 1, more: false, pairs: [{ dk: new Uint8Array(16), id: "1", present: true }] } as never);
    return w;
  };
  it("needs --yes, then waits until every bucket deleted the entries and the name", async () => {
    const w = await opened();
    await expect(indexForget(deps(w), "room:gone", false)).rejects.toThrow("Run it with --yes");
    expect(w.bucket(3).erasing()).toBe(false);
    expect(await indexForget(deps(w), "room:gone", true)).toBe(true);
    expect(w.lines[0]).toBe("room:gone: 1 index bucket knew it, and no lookup finds it there any more");
    expect(w.lines[1]).toContain("deleted from every index bucket");
    expect(w.bucket(3).erasing()).toBe(false);
    expect(await indexForget(deps(w), "room:gone", true)).toBe(true);
    expect(w.lines.at(-1)).toBe("room:gone: no index bucket knew it");
  });

  it("does not say that it ended while a bucket deletes or did not answer", async () => {
    const w = await opened();
    w.buckets.sweeps = false;
    expect(await indexForget(deps(w), "room:gone", true)).toBe(false);
    expect(w.lines.at(-1)).toContain("1 index bucket is still deleting");
    // Run again: no bucket knows the shard any more, and its entries are there all the same.
    expect(await indexForget(deps(w), "room:gone", true)).toBe(false);
    expect(w.lines.at(-1)).toContain("1 index bucket is still deleting");
    // One that stops answering while the command waits may still have them.
    w.buckets.sweeps = true;
    w.buckets.before = (c) => void (c.ops.length || c.limit === 1 || w.buckets.dead.add(3));
    expect(await indexForget(deps(w), "room:gone", true)).toBe(false);
    expect(w.lines.at(-1)).toContain("1 index bucket is still deleting");
    w.buckets.before = null;
    expect(await indexForget(deps(w), "room:gone", true)).toBe(false);
    expect(w.lines.at(-1)).toMatch(/1 index bucket did not answer \(3\).*Run this again/);
  });
});

describe("ember index rebuild", () => {
  const run = async (w: World, version: string[], index = A.name, yes = true) => {
    const asked: unknown[] = [];
    await indexRebuild({ ...deps(w), active: async () => version, deploy: async (o) => void asked.push(o) }, index, yes);
    return asked;
  };
  it("deploys the bundle in service, or the last deploy's under a version that a secret made, and nothing it cannot tell", async () => {
    const w = await complete();
    await expect(run(w, ["v1"])).rejects.toThrow("cannot tell which code is in service");
    const deployed = (version: string, hash: string) => w.exec("INSERT INTO deployments (project, env, worker, version_id, schema_version, strategy, at, bundle_hash) VALUES ('chat', 'prod', ?, ?, 's', 'x', 0, ?)", WORKER, version, hash);
    await deployed("v1", "one");
    await deployed("v2", "two");
    expect(await run(w, ["v1"])).toEqual([{ names: [A.name], bundleHash: "one", version: "v1" }]);
    expect(w.lines).toEqual([]);
    expect(await run(w, ["v9"])).toEqual([{ names: [A.name], bundleHash: "two", version: "v9" }]);
    expect(w.lines).toEqual([expect.stringContaining("is not one that this CLI uploaded")]);
    await expect(run(w, ["v1", "v2"])).rejects.toThrow("split between versions");
    await expect(run(w, ["v1"], "x.y")).rejects.toThrow("never had a build of x.y");
    await expect(run(w, ["v1"], A.name, false)).rejects.toThrow("restarts every Durable Object");
  });
});
