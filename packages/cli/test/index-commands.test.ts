// `ember index status | lookup | ready | forget` (docs/design/routing.md §3.7 to §3.9, #248 slice 2c3), over the world
// of the walk's own tests (index-world.ts). `ember deploy --rebuild-index` is in deploy-global-indexes.test.ts.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type ForgetCommand, type IndexCommand, indexForget, indexLookup, indexReady, indexStatus, keyOf, lookupLines, statusLines } from "../src/index-commands.ts";
import { ACCEPT_MAX, servedVersions } from "../src/global-indexes.ts";
import { main } from "../src/main.ts";
import { TMP } from "./helpers.ts";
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
/** A Worker that refuses the operations that read a bucket, as those from before admin API level 44 do. */
const before44 = (w: World, level = 43) => ({ ...w.target, fetch: (async (u: string | URL | Request, i?: RequestInit) => (String(u).endsWith("/capabilities") ? Response.json({ ok: true, level }) : /"op":"(inspect|known)"/.test(String(i?.body)) ? Response.json({ ok: false, error: { code: "bad_request", message: "ops: up to 100 of" } }, { status: 400 }) : w.target.fetch(u, i))) as typeof fetch });
const back = (w: World & { builds: Parameters<typeof map>[0] }) => (w.goLive(null), w.goLive(map(w.builds)));

describe("ember index status", () => {
  it("complete, and writes nothing in the buckets", async () => {
    const w = await complete();
    w.buckets.calls.length = 0;
    const s = await status(w);
    expect(s.first).toEqual({ index: A.name, id: A.id, state: "complete", build: w.build, why: [], stale: 0, holding: [], accepted: [], offered: [], next: null });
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
    expect((await status(w)).text).toBe("no global index, and no projection");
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
    expect((await status(w)).first).toMatchObject({ state: "incomplete", why: [expect.stringContaining("1 index bucket does not have the build")], next: "ember deploy --env prod --rebuild-index orders.by_ref" });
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
    expect(s.first).toMatchObject({ index: A.name, state: "incomplete", why: [expect.stringContaining("does not reach the index buckets (above)")], next: "ember deploy --env prod" });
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
    expect(s.indexes[0]).toMatchObject({ state: "incomplete", why: [expect.stringContaining("the list is down")] });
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
    await expect(indexStatus({ ...deps(w), target: before44(w) })).rejects.toThrow("needs admin API level 44");
    await expect(indexStatus({ ...deps(w), target: before44(w, 44) })).rejects.toThrow("ops: up to 100 of");
  });
});

describe("ember index ready", () => {
  /** `room:b`, or the shards given, refuses its data. */
  const refusing = async (...names: string[]) => {
    const w = await building(...(names.length ? names : ["room:a", "room:b"]));
    for (const s of names.length ? names : ["room:b"]) w.live.done[s] = () => ({ refused: { code: "MigrationRefused", message: "no" } });
    return w;
  };
  const accept = (w: World, yes = false) => indexReady({ ...deps(w), index: A.name, acceptMissing: true, yes, workingMs: 0 });

  it("goes on with a build where the walk stopped, without a deploy; then there is nothing to do", async () => {
    const w = await building("room:a", "room:b");
    w.live.done["room:b"] = () => ({ done: { [A.id]: 0 } });
    expect(await indexReady({ ...deps(w), workingMs: 0 })).toBe(false);
    expect(w.lines.at(-1)).toContain("or go on without the rows of it: ember index ready orders.by_ref --env prod --accept-missing lists it to be accepted");
    delete w.live.done["room:b"];
    w.live.asked.length = 0;
    expect(await indexReady(deps(w))).toBe(true);
    expect(w.live.asked).toEqual(["global:main", "room:b", "global:main"]);
    w.live.asked.length = 0;
    expect(await indexReady({ ...deps(w), index: A.name })).toBe(true);
    expect(w.lines.at(-1)).toBe(`orders.by_ref: the build ${w.build} is complete already`);
    expect(w.live.asked).toEqual(["global:main"]);
  });

  it("says what `status` says of an index whose build is over: a lost bucket, one that does not answer, a shard that still sends, a blocked global:main, another secret", async () => {
    const ready = async (w: World) => ((w.lines.length = 0), [await indexReady(deps(w)), w.lines.join("\n")]);
    const w = await complete();
    w.buckets.dead.add(9);
    expect(await ready(w)).toEqual([false, expect.stringMatching(/1 of 128 index buckets did not answer \(9\)[^]*orders\.by_ref: not complete \(build \d+\): not every index bucket answered/)]);
    w.buckets.dead.clear();
    w.lose(7);
    expect(await ready(w)).toEqual([false, `orders.by_ref: not complete (build ${w.build}): 1 index bucket does not have the build ${w.build} any more: it lost its data\n    next: ember deploy --env prod --rebuild-index orders.by_ref`]);
    const slow = await complete();
    slow.bucket(3).receive({ kind: "open", shard: "room:slow", check: "check", index: A.id, build: slow.build, was: null, nonce: "n", v: 1, more: true, pairs: [] } as never);
    expect(await ready(slow)).toEqual([false, expect.stringContaining("shards that are still sending: room:slow")]);
    const blocked = await complete();
    blocked.live.done["global:main"] = () => ({ done: map(blocked.builds), blocked: "directory_secret" });
    expect(await ready(blocked)).toEqual([false, expect.stringContaining("the Worker has no EMBER_DIRECTORY_SECRET")]);
    const other = await complete();
    other.live.check = "another";
    expect(await ready(other)).toEqual([false, expect.stringContaining("EMBER_DIRECTORY_SECRET changed")]);
    expect(other.lines.join("\n")).not.toContain("lost");
  });

  it("--accept-missing lists the shards and accepts none; --yes accepts those and completes the index, which says without whom", async () => {
    const w = await refusing();
    await expect(accept(w, true)).rejects.toThrow("nothing was accepted: --yes takes the shards that ember index ready orders.by_ref --env prod --accept-missing listed");
    expect(await accept(w)).toBe(false);
    expect(w.lines.join("\n")).toMatch(/room:b: MigrationRefused: no\n +nothing was accepted\. ember index ready orders\.by_ref --env prod --accept-missing --yes completes the index without the rows of it/);
    expect((await status(w)).text).toContain("listed by the last --accept-missing: room:b");
    // Nor does --yes alone.
    expect(await indexReady({ ...deps(w), index: A.name, yes: true, workingMs: 0 })).toBe(false);
    expect(w.ready(A.id, w.build)).toBe(0);
    expect(await accept(w, true)).toBe(true);
    expect(w.lines.join("\n")).toMatch(/complete \(\d shards? asked\), without the rows of 1 shard: room:b\n +A lookup may say that nobody has a key/);
    expect(w.ready(A.id, w.build)).toBe(128);
    const s = await status(w);
    expect(s.first).toMatchObject({ state: "complete", accepted: ["room:b"] });
    expect(s.text).toContain("without the rows of 1 shard that was accepted as missing: room:b");
    await expect(indexReady({ ...deps(w), acceptMissing: true, yes: true })).rejects.toThrow("--accept-missing takes one index");
  });

  it("--yes accepts only what was listed: a shard that fails since is named, and nothing is accepted", async () => {
    const w = await refusing();
    await accept(w);
    w.live.done["room:a"] = () => ({ refused: { code: "MigrationRefused", message: "no" } });
    // Asked again, as after a new shard: the walk's progress has the names of the last run.
    await w.exec("UPDATE gidx_builds SET walk = NULL");
    expect(await accept(w, true)).toBe(false);
    expect(w.lines.join("\n")).toContain("nothing was accepted, because 1 of them was not in the list that --accept-missing showed: room:a");
    expect([w.ready(A.id, w.build), (await w.record()).accepted]).toEqual([0, []]);
    expect(await accept(w)).toBe(false);
    expect(await accept(w, true)).toBe(true);
    expect((await status(w)).first.accepted).toEqual(["room:a", "room:b"]);
  });

  it("more shards than a list can have are not accepted, and all of a long one are in --json", async () => {
    const names = Array.from({ length: ACCEPT_MAX + 1 }, (_, i) => `room:${String(i).padStart(4, "0")}`);
    const w = await refusing(...names);
    // One that is done, so that the walk does not take the version for a broken one.
    await w.shards("room:!");
    expect(await accept(w)).toBe(false);
    expect(w.lines.join("\n")).toContain(`${ACCEPT_MAX + 1} shards are not done, and at most ${ACCEPT_MAX} can be accepted as missing`);
    await expect(accept(w, true)).rejects.toThrow("nothing was accepted");
    delete w.live.done[names[0]!];
    w.lines.length = 0;
    expect(await accept(w)).toBe(false);
    expect(w.lines.join("\n")).toContain(`and ${ACCEPT_MAX - 20} more: ember index status --json has all of them`);
    const s = await status(w);
    expect(s.first.offered).toEqual(names.slice(1));
    expect(s.text).toContain(`and ${ACCEPT_MAX - 5} more (all of them: ember index status --json)`);
  });

  it("an acceptance that reached only some buckets is said by the command and by `status`, and running again finishes it", async () => {
    const w = await refusing();
    await accept(w);
    w.lines.length = 0;
    // One bucket does not answer to its `ready`.
    const seen = w.buckets.before;
    w.buckets.before = (c) => (c.ops[0]?.op === "ready" ? w.buckets.dead.add(9) : w.buckets.dead.clear());
    expect(await accept(w, true)).toBe(false);
    w.buckets.before = seen;
    const said = "1 shard was accepted as missing (room:b), and `ready` was given in 127 of 128 index buckets: there a lookup of orders.by_ref may say that nobody has a key that one of them has";
    expect(w.lines.join("\n")).toContain(said);
    expect(w.lines.join("\n")).not.toContain("nothing was accepted");
    w.buckets.dead.clear();
    expect((await status(w)).first).toMatchObject({ state: "building", stale: 127, accepted: ["room:b"], why: [said, expect.anything()] });
    // Without any flag: what was accepted is recorded.
    expect(await indexReady({ ...deps(w), workingMs: 0 })).toBe(true);
    expect(w.ready(A.id, w.build)).toBe(128);
    expect((await status(w)).first).toMatchObject({ state: "complete", accepted: ["room:b"] });
  });

  /** `room:b` was accepted, and every bucket but 9 has the `ready`. */
  const partial = async () => {
    const w = await refusing();
    await accept(w);
    w.buckets.before = (c) => (c.ops[0]?.op === "ready" ? w.buckets.dead.add(9) : w.buckets.dead.clear());
    expect(await accept(w, true)).toBe(false);
    w.buckets.before = null;
    w.buckets.dead.clear();
    expect(w.ready(A.id, w.build)).toBe(127);
    w.lines.length = 0;
    return w;
  };

  it("an acceptance whose build is spent, because a bucket lost its data, is taken back in every other bucket", async () => {
    const w = await partial();
    w.lose(9);
    expect(await indexReady({ ...deps(w), workingMs: 0 })).toBe(false);
    expect(w.lines.join("\n")).toContain("Lookups of orders.by_ref are incomplete until the next deploy builds it again\n    next: ember deploy --env prod");
    expect(w.ready(A.id, w.build)).toBe(0);
    expect((await status(w)).first).toMatchObject({ state: "incomplete", stale: 0, accepted: ["room:b"], next: "ember deploy --env prod" });
    // The same between the acceptance and its first \`ready\`.
    const one = await refusing();
    await accept(one);
    one.buckets.before = (c) => void (c.ops[0]?.op === "ready" && c.from === 0 && one.lose(9));
    expect(await accept(one, true)).toBe(false);
    expect([one.ready(A.id, one.build), (await one.record()).accepted]).toEqual([0, ["room:b"]]);
    expect(one.lines.at(-2)).toContain("are incomplete until the next deploy");
  });

  it("so is one of which a bucket knows a later build: `status` still has it, and says how many buckets could not be told", async () => {
    const w = await partial();
    const later = w.clock.now / 1000 + 1_000;
    w.bucket(9).announce(A.id, later, "check");
    w.buckets.before = (c) => void (c.ops[0]?.op === "withdraw" && w.buckets.dead.add(20));
    expect(await indexReady({ ...deps(w), workingMs: 0 })).toBe(false);
    expect(w.lines.join("\n")).toContain("may say until the next deploy that nobody has a key when somebody has");
    w.buckets.before = null;
    w.buckets.dead.clear();
    expect((await status(w)).first).toMatchObject({ state: "incomplete", build: w.build, stale: 1, accepted: ["room:b"] });
    expect((await w.record()).removed).toBeGreaterThan(later);
    expect(await indexReady({ ...deps(w), index: A.name, workingMs: 0 })).toBe(false);
    expect((await status(w)).first).toMatchObject({ stale: 0, accepted: ["room:b"] });
  });

  it("nothing is accepted for a build that another run found spent meanwhile", async () => {
    const w = await refusing();
    await accept(w);
    const exec: typeof w.exec = async (sql, ...p) => (sql.startsWith("UPDATE gidx_accepted SET accepted") && (await w.exec("UPDATE gidx_builds SET incs = NULL")), w.exec(sql, ...p));
    await expect(indexReady({ ...deps(w), exec, index: A.name, acceptMissing: true, yes: true, workingMs: 0 })).rejects.toThrow("nothing was accepted");
    expect([w.ready(A.id, w.build), (await w.record()).accepted]).toEqual([0, []]);
  });

  it("a walk that another deploy overtook says that the later build is complete, once it is", async () => {
    for (const ended of [true, false]) {
      const w = await building("room:a", "room:b");
      let next = 0;
      w.live.done["room:a"] = async () => {
        if (!next) {
          const builds = await w.start(A);
          next = builds[0]!.build;
          await w.deployed(builds);
          if (ended) expect(await w.finish(builds)).toMatchObject({ state: "ready" });
        }
        return { done: { [A.id]: next } };
      };
      w.lines.length = 0;
      expect(await indexReady({ ...deps(w), workingMs: 0 })).toBe(ended);
      expect(w.lines.join("\n")).toContain(ended ? "orders.by_ref: another run completed it (" : "orders.by_ref: not complete: ");
      expect(w.lines.join("\n")).toContain(`orders.by_ref: its build is ${next} now, not ${w.build}`);
      expect(w.lines.join("\n").includes("not complete")).toBe(!ended);
    }
  });

  it("so does one whose build another run finished meanwhile, although it saw a shard that was not done", async () => {
    const other = async (indexes: Array<typeof A>) => {
      const w = await refusing();
      const builds = indexes.length > 1 ? await w.start(...indexes) : w.builds;
      if (indexes.length > 1) w.live.indexes = indexes, await w.deployed(builds);
      let asked = 0;
      w.live.done["room:b"] = async () => {
        // It fails here, and is done when the other run asks.
        if (asked++) return { done: map(builds) };
        expect(await w.finish([builds[0]!])).toMatchObject({ state: "ready" });
        return { refused: { code: "MigrationRefused", message: "no" } };
      };
      const ok = await indexReady({ ...deps(w), workingMs: 0 });
      return { ok, text: w.lines.join("\n"), state: (await status(w)).indexes.map((x) => x.state) };
    };
    const one = await other([A]);
    expect([one.ok, one.state]).toEqual([true, ["complete"]]);
    expect(one.text).toContain("orders.by_ref: complete (");
    expect(one.text).not.toMatch(/not complete|accept-missing/);
    // Of two builds, the command that goes on is for the one that is left.
    const two = await other([A, B]);
    expect([two.ok, two.state]).toEqual([false, ["complete", "building"]]);
    expect(two.text).toMatch(/orders\.by_ref: another run completed it\nusers\.by_email: not complete: 1 shard is not done[^]*ember index ready users\.by_email --env prod --accept-missing lists it/);
  });

  it("without a name it also speaks of an index in service whose build was removed, and says when there is nothing", async () => {
    const w = await partial();
    w.lose(9);
    await indexReady({ ...deps(w), workingMs: 0 });
    for (const index of [undefined, A.name]) {
      w.lines.length = 0;
      expect(await indexReady({ ...deps(w), ...(index ? { index } : {}), workingMs: 0 })).toBe(false);
      expect(w.lines.join("\n")).toMatch(/orders\.by_ref: not complete: .*are incomplete until the next deploy builds it again\n    next: ember deploy --env prod$/);
    }
    // One that the version in service does not have is over; and an index without any build is not this command's.
    for (const [indexes, ok, said] of [[[], true, "no global index"], [[B], false, "no build to go on with. ember index status --env prod says"]] as const) {
      w.live.indexes = [...indexes];
      w.lines.length = 0;
      expect(await indexReady(deps(w))).toBe(ok);
      expect(w.lines).toEqual([expect.stringContaining(said)]);
    }
  });

  it("so is one whose command died between the buckets and the registry", async () => {
    const w = await refusing();
    await accept(w);
    const exec: typeof w.exec = (sql, ...p) => (sql.includes("ready = build,") ? Promise.reject(new Error("killed")) : w.exec(sql, ...p));
    await expect(indexReady({ ...deps(w), exec, index: A.name, acceptMissing: true, yes: true, workingMs: 0 })).rejects.toThrow(/killed\. 1 shard was accepted as missing \(room:b\), and `ready` was given in 128 of 128/);
    expect((await status(w)).first).toMatchObject({ state: "building", stale: 128, accepted: ["room:b"] });
    expect(await indexReady({ ...deps(w), workingMs: 0 })).toBe(true);
  });

  it("the progress of a walk that another one overtook does not erase what was accepted; a new build does", async () => {
    const w = await refusing();
    await accept(w);
    let late: (() => Promise<unknown>) | null = null;
    const exec: typeof w.exec = async (sql, ...p) => (/^UPDATE gidx_builds SET live_since = \?, walk = \? /.test(sql) && p[1] && !late ? ((late = () => w.exec(sql, ...p)), []) : w.exec(sql, ...p));
    await indexReady({ ...deps(w), exec, index: A.name, workingMs: 0 });
    expect(await accept(w, true)).toBe(true);
    expect(late).not.toBeNull();
    await late!();
    expect(await w.record()).toMatchObject({ accepted: ["room:b"], walk: null, ready: w.build });
    const next = await w.start(A);
    expect(next[0]!.build).toBeGreaterThan(w.build);
    expect(await w.record()).toMatchObject({ accepted: [], offered: null });
  });

  it("accepts no catalog that may miss shards, and no version without the index", async () => {
    const w = await refusing();
    await accept(w);
    w.live.features = ["shards", "shards-kinds-all", "shards-losses", "shards-migration", "shards-occupancy-cross-check"];
    w.live.api.shards = () => ({ ok: true, shards: [{ shard: "global:main" }, { shard: "room:a" }, { shard: "room:b" }], next: null });
    w.live.api["shards/migration"] = () => ({ ok: true, layout: "buckets", root: "decided", n: 128, incarnation: "i1", dirDoId: "d", maxRowid: 0, losses: { since: 1, acked: 0, rows: [] } });
    w.live.api["shards/buckets"] = () => ({ ok: true, missing: [], errors: [], next: null });
    expect(await accept(w, true)).toBe(false);
    expect(w.lines.join("\n")).toContain("the shard catalog may miss shards");
    const gone = await refusing();
    await accept(gone);
    back(gone);
    expect(await accept(gone, true)).toBe(false);
    expect([w.ready(A.id, w.build), gone.ready(A.id, gone.build)]).toEqual([0, 0]);
  });

  it("takes `ready` back after a rollback that was undone, and where Cloudflare's list does not go back far enough to say, and sends the operator to a deploy", async () => {
    const w = await complete();
    back(w);
    expect(await indexReady({ ...deps(w), index: A.name })).toBe(false);
    expect(w.ready(A.id, w.build)).toBe(0);
    expect(w.lines.join("\n")).toMatch(/served traffic without orders\.by_ref\. Lookups of orders\.by_ref are incomplete until the next deploy builds it again\n +next: ember deploy --env prod/);
    expect((await status(w)).first).toMatchObject({ state: "incomplete", stale: 0 });
    const cut = await complete();
    for (let i = 0; i < 3; i++) cut.goLive(map(cut.builds));
    expect(await indexReady({ ...deps(cut), served: cut.listed(2) })).toBe(false);
    expect(cut.ready(A.id, cut.build)).toBe(0);
    expect(cut.lines.join("\n")).toMatch(/does not go back to its last build[^]*incomplete until the next deploy builds it again\n +next: ember deploy --env prod/);
  });

  it("an index whose fields changed is the one in service: the other has the name and another identity", async () => {
    const w = await building("room:a");
    await w.exec("INSERT INTO gidx_builds (project, env, index_id, name, build, removed) VALUES ('chat', 'prod', ?, ?, 1, 2)", "c".repeat(16), A.name);
    expect(await indexReady({ ...deps(w), index: A.name })).toBe(true);
    expect(await accept(w)).toBe(true);
    // Both removed from the version in service: the later one is meant.
    w.live.indexes = [];
    expect(await indexReady({ ...deps(w), index: A.name })).toBe(false);
    expect(w.lines.join("\n")).toContain("the version in service does not have it");
  });

  it("goes on with the open builds before it says that a runtime cannot show the others", async () => {
    const w = await complete();
    w.live.indexes = [A, B];
    const builds = [...w.builds, ...(await w.start(B))];
    await w.deployed(builds);
    await w.exec("UPDATE gidx_builds SET live_since = ?", w.deployment());
    expect(await indexReady({ ...deps(w), target: before44(w) })).toBe(false);
    expect(w.lines).toEqual([expect.stringContaining("users.by_email: complete"), expect.stringMatching(/^orders\.by_ref: not checked: .*admin API level 44/)]);
    expect(w.ready(B.id, builds[1]!.build)).toBe(128);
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
    expect(lookupLines(p, "prod")).toEqual(["room:a  1, 2, ...", "not complete: a shard may have the key and not be here. ember index status --env prod says why", "more shards: --cursor next"]);
    // Every entry of the page was void: that says nothing of the next one.
    expect(lookupLines({ claimants: [], cursor: "next", complete: true }, null)[0]).toBe("no shard on this page has the key; there are more pages");
    expect(lookupLines({ claimants: [], cursor: null, complete: true }, null)[0]).toBe("no shard says that it has this key");
    expect(lookupLines({ claimants: [], cursor: null, complete: false }, null)[0]).toBe("no shard that is known of has this key");
  });

  it("a key that is no JSON array is not repeated in the error", () => {
    for (const bad of ["secret@example.com", '"secret@example.com"', "{}"]) {
      expect(() => keyOf(bad)).toThrow("the key is a JSON array");
      try { keyOf(bad); } catch (e) { expect(String(e)).not.toContain("secret@"); }
    }
  });
});

describe("ember index forget", () => {
  const G = "room:gone";
  /** A shard with an entry in bucket 3; it is in the catalog and says that it has no rows, but for what a test changes. */
  const opened = async () => {
    const w = await complete();
    w.bucket(3).receive({ kind: "open", shard: G, check: "check", index: A.id, build: w.build, was: null, nonce: "n", v: 1, more: false, pairs: [{ dk: new Uint8Array(16), id: "1", present: true }] } as never);
    return w;
  };
  const o = (w: World, known = [G]): ForgetCommand => ({ ...deps(w), known: async () => known });

  it("needs --yes, then waits until every bucket deleted the entries and the name", async () => {
    const w = await opened();
    await expect(indexForget(o(w), G, false)).rejects.toThrow("Run it with --yes");
    expect(w.bucket(3).erasing()).toBe(false);
    expect(await indexForget(o(w), G, true)).toBe(true);
    expect(w.lines[0]).toBe("room:gone: 1 index bucket knew it, and no lookup finds it there any more");
    expect(w.lines[1]).toContain("deleted from every index bucket");
    expect(w.bucket(3).erasing()).toBe(false);
    expect(await indexForget(o(w), G, true)).toBe(true);
    expect(w.lines.at(-1)).toBe("room:gone: no index bucket knew it");
  });

  it("refuses a shard that answers and has rows, and says the risk for one that does not say", async () => {
    const w = await opened();
    w.live.rows.add(G);
    for (const yes of [false, true]) await expect(indexForget(o(w), G, yes)).rejects.toThrow("room:gone answers and has rows of orders.by_ref: if the index buckets forgot it, a lookup would say that nobody has a key that is there");
    expect(w.bucket(3).known(G)).toBe(true);
    const risk = /If it has rows, a lookup may then say that nobody has a key that is there, until [^]*ember deploy --env prod --rebuild-index/;
    w.live.down.add(G);
    await expect(indexForget(o(w), G, false)).rejects.toThrow(risk);
    w.live.down.clear();
    w.live.mute.add(G);
    await expect(indexForget(o(w), G, false)).rejects.toThrow(risk);
    // One that the catalog does not have is not asked: the call would create it.
    await expect(indexForget(o(w, []), G, false)).rejects.toThrow("the shard catalog does not have it, so it was not asked");
    expect(await indexForget(o(w), G, true)).toBe(true);
    expect(w.lines[0]).toMatch(risk);
  });

  it("a row that a bucket heard of before it forgot is missed from then on: said, with what repairs it", async () => {
    const w = await opened();
    w.buckets.before = (c) => void (c.ops[0]?.op === "forget" && w.live.rows.add(G));
    expect(await indexForget(o(w), G, true)).toBe(false);
    expect(w.lines.at(-1)).toMatch(/room:gone has rows of orders\.by_ref now.*lookups may miss them.*ember deploy --env prod --rebuild-index orders\.by_ref$/);
    expect(w.lines.join("\n")).not.toContain("are deleted from every index bucket");
    await expect(indexForget(o(w), G, true)).rejects.toThrow("No index bucket knows it now, so lookups miss those rows already");
    // Also when the command ends early.
    const early = await opened();
    early.buckets.before = (c) => void (c.ops[0]?.op === "forget" && (early.live.rows.add(G), early.buckets.dead.add(9)));
    expect(await indexForget(o(early), G, true)).toBe(false);
    expect(early.lines.at(-1)).toContain("--rebuild-index orders.by_ref");
    // And a shard that stops answering cannot say that it has none.
    const mute = await opened();
    mute.buckets.before = (c) => void (c.ops[0]?.op === "forget" && mute.live.down.add(G));
    expect(await indexForget(o(mute), G, true)).toBe(false);
    expect(mute.lines.at(-1)).toContain("had no rows before, and now nobody can say: it does not answer");
  });

  it("does not forget a shard whose deletions are still to be sent, nor say that it ended when there are some since", async () => {
    const w = await opened();
    w.live.waiting = 40;
    await expect(indexForget(o(w), G, true)).rejects.toThrow("room:gone has no rows, and 40 changes that it has not sent to the index buckets yet");
    expect(w.bucket(3).known(G)).toBe(true);
    w.live.waiting = 0;
    w.buckets.before = (c) => void (c.ops[0]?.op === "forget" && (w.live.waiting = 2));
    expect(await indexForget(o(w), G, true)).toBe(false);
    expect(w.lines.at(-1)).toContain("has 2 changes to send: the index buckets will know it again");
  });

  it("does not say that it ended while a bucket deletes or did not answer, or knows the shard again", async () => {
    const w = await opened();
    w.buckets.sweeps = false;
    expect(await indexForget(o(w), G, true)).toBe(false);
    expect(w.lines.at(-1)).toContain("1 index bucket is still deleting");
    // Run again: no bucket knows the shard any more, and its entries are there all the same.
    expect(await indexForget(o(w), G, true)).toBe(false);
    expect(w.lines.at(-1)).toContain("1 index bucket is still deleting");
    // One that stops answering while the command waits may still have them.
    w.buckets.sweeps = true;
    w.buckets.before = (c) => void (c.ops.length || c.limit === 1 || w.buckets.dead.add(3));
    expect(await indexForget(o(w), G, true)).toBe(false);
    expect(w.lines.at(-1)).toContain("1 index bucket is still deleting");
    w.buckets.before = null;
    expect(await indexForget(o(w), G, true)).toBe(false);
    expect(w.lines.at(-1)).toMatch(/1 index bucket did not answer \(3\).*Run this again/);
    w.buckets.dead.clear();
    const again = await opened();
    // It writes to the index between the deletion and the command's last question.
    let asked = 0;
    again.buckets.before = (c) => void (c.from === 0 && c.ops[0]?.op === "known" && ++asked === 2 && again.bucket(5).receive({ kind: "open", shard: G, check: "check", index: A.id, build: again.build, was: null, nonce: "m", v: 1, more: false, pairs: [] } as never));
    expect(await indexForget(o(again), G, true)).toBe(false);
    expect(again.lines.at(-1)).toContain("1 index bucket knows it again");
  });

  it("forgets nothing under a runtime that cannot say who is known", async () => {
    const w = await opened();
    await expect(indexForget({ ...o(w), target: before44(w) }, G, true)).rejects.toThrow("needs admin API level 44");
    expect(w.bucket(3).known(G)).toBe(true);
    await expect(indexForget({ ...o(w), target: before44(w, 44) }, G, true)).rejects.toThrow("ops: up to 100 of");
  });
});

describe("the command line", () => {
  const dir = join(TMP, `index-commands-${process.pid}`);
  const cwd = process.cwd();
  afterEach(() => {
    process.chdir(cwd);
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });
  const there = (answer: object) => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "ember.json"), JSON.stringify({ project: "chat", compatibilityDate: "2026-10-01", environments: { prod: {}, preview: {} } }));
    process.chdir(dir);
    const bodies: unknown[] = [];
    const out: string[] = [];
    vi.spyOn(console, "log").mockImplementation((x: string) => void out.push(x));
    vi.stubGlobal("fetch", async (_: string, init?: RequestInit) => (bodies.push(JSON.parse(String(init?.body))), Response.json({ ok: true, claimants: [], cursor: null, ...answer })));
    return { bodies, out };
  };
  const at = ["--url", "https://app.example.test", "--admin-token", "adm"];

  it("lookup reads the key from stdin, and exits 1 when the answer is not complete", async () => {
    const w = there({ complete: false });
    vi.spyOn(process, "stdin", "get").mockReturnValue(Readable.from(['["a@example.test"]\n']) as never);
    expect(await main(["index", "lookup", A.name, "--stdin", ...at])).toBe(1);
    expect(w.bodies).toEqual([{ index: A.name, key: ["a@example.test"] }]);
    vi.unstubAllGlobals();
    there({ complete: true });
    expect(await main(["index", "lookup", A.name, '["a@example.test"]', ...at])).toBe(0);
    for (const bad of [["lookup", A.name, '["a"]', "--stdin"], ["lookup", A.name], ["rebuild", A.name], ["ready", A.name, "--stdin"]]) await expect(main(["index", ...bad, ...at])).rejects.toThrow("usage: ember index");
  });

  it("--rebuild-index belongs to a deploy: what uploads nothing does not take it", async () => {
    there({});
    await expect(main(["deploy", "--preflight", "--rebuild-index", A.name])).rejects.toThrow("--preflight uploads nothing: it does not take --rebuild-index");
    await expect(main(["deploy", "--preview", "x", "--destroy", "--rebuild-index", A.name])).rejects.toThrow("it does not take --rebuild-index");
    // And a deploy has it before anything is sent anywhere.
    const calls = vi.fn(async () => Response.json({ success: false, errors: [], result: null }, { status: 500 }));
    vi.stubGlobal("fetch", calls);
    mkdirSync(join(dir, "ember"), { recursive: true });
    writeFileSync(join(dir, "ember/schema.ts"), 'import { defineSchema, defineTable, v } from "@freecorps/ember-server";\nexport default defineSchema({ tables: { orders: defineTable({ ref: v.string() }).index("by_ref", ["ref"], { global: true }) } });\n');
    vi.stubEnv("CLOUDFLARE_API_TOKEN", "t");
    vi.stubEnv("CLOUDFLARE_ACCOUNT_ID", "acc");
    await expect(main(["deploy", "--env", "prod", "--no-dashboard", "--rebuild-index", "orders.by_red"])).rejects.toThrow("--rebuild-index: the schema has no global index orders.by_red (it has orders.by_ref); nothing was uploaded");
    expect(calls).not.toHaveBeenCalled();
  });
});
