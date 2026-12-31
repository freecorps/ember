// Several tabs on one storage without `coordinateTabs`: each has a store of its own, and none hears of what another one
// writes. The shard says on the disk whose rows it holds, and every commit and every local run compares that.
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { afterEach, describe, expect, it } from "vitest";
import { stableStringify, unsafeRef, type LocalIdentity, type LocalQueryResult } from "@freecorps/ember-client";
import { defineSchema, defineTable, query, v } from "@freecorps/ember-server";
import { createNodeSqliteDriver } from "@freecorps/ember-server/testing";
import { follows, isBehind, ownerKey, recordKey, valueFingerprint, type OfflineBackend, type QueryLogEntry } from "../src/backend.ts";
import { MemoryBackend, memoryStorage, type OfflineOptions, type OfflineStore } from "../src/index.ts";
import { indexedDbStorage } from "../src/indexeddb.ts";
import { sqliteStorage } from "../src/sqlite.ts";
import { offlineQueries, schema } from "./app.ts";
import { backend, type BackendKind } from "./backends.ts";
import { cutDriver, cutIndexedDb, type Break } from "./cut.ts";

// (More of them, or others: WALKS=2000 FROM=1 bunx vitest run test/two-tabs.test.ts)
const WALKS = Number(process.env.WALKS ?? 120);
const FROM = Number(process.env.FROM ?? 1);
/** TinyBase is not one of them: each tab has a copy of its own, which the app keeps in step. */
const SHARED: BackendKind[] = ["memory", "sqlite", "indexeddb"];
type Who = string | null;
const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

const dice = (seed: number) => {
  let s = seed * 2_654_435_761;
  return (n: number) => {
    s = (Math.imul(s ^ (s >>> 15), 1_103_515_245) + 12_345) >>> 0;
    return (s >>> 8) % n;
  };
};
const id = (i: number) => `messages_01HZY3Q8W5ABCDEFGHJKMNPQ${String(i).padStart(2, "0")}`;
/** Not registered, and long: kept as it came, and its changes as diffs. */
const LONG = "unregistered";
const QUERIES: Array<[string, Record<string, unknown>]> = [[LONG, {}], ["list", { channel: "a" }], ["list", { channel: "b" }], ["latest", { channel: "a", n: 3 }], ["search", { q: "of" }], ["count", {}]];
const texts = (v: unknown): string[] => (typeof v === "string" ? (v.startsWith("of ") ? [v] : []) : v && typeof v === "object" ? Object.values(v).flatMap(texts) : []);
const io = (s: OfflineStore) => (s as unknown as { backend: OfflineBackend }).backend;
/** The texts of the rows on the disk, held by a record or not, and whose the shard says they are. */
async function onDisk(s: OfflineStore, shard = "s"): Promise<{ of: string; rows: string[] }> {
  const reader = io(s).reader(shard);
  for (;;) {
    try {
      const rows = reader.scan("messages", "by_creation_time", new Uint8Array(), new Uint8Array([255]), true, 1000).map((r) => String(r.doc.body));
      const tag = (await io(s).holder!(shard))?.tag;
      return { of: tag === undefined ? "" : tag.slice(tag.indexOf(" ") + 1).replace("u\0\0", ""), rows };
    } catch (e) {
      if (!reader.misses) throw e;
      await reader.fetch!();
    }
  }
}
/**
 * Before each query and value of somebody, `makeWay` leaves in the shard only what is theirs, or a visitor's: `told` gets
 * any other value with rows that is still there, and any that the shard's entry does not name.
 */
function watchTheWay(s: OfflineStore, told: (what: string) => void): { count: number } {
  type Inner = {
    makeWay(shard: string, me: string): Promise<boolean>;
    records: Map<string, { shard: string; ids: string[]; owner?: string; key: string }>;
    entries: Map<string, { tag: string } | null>;
  };
  const inner = s as unknown as Inner;
  const makeWay = inner.makeWay.bind(s);
  const seen = { count: 0 };
  inner.makeWay = async (shard, me) => {
    const free = await makeWay(shard, me);
    if (!free) return free;
    const tag = inner.entries.get(shard)?.tag;
    const of = tag?.slice(tag.indexOf(" ") + 1);
    for (const r of inner.records.values()) {
      if (r.shard !== shard || !r.ids.length || r.owner === "anon") continue;
      seen.count++;
      const named = r.owner !== undefined && r.owner !== "?";
      if (named ? r.owner !== me || r.owner !== of : !of) told(`${JSON.stringify(r.owner)} stays for ${JSON.stringify(me)}, and the shard is ${JSON.stringify(of)}'s: ${JSON.stringify(r.key)}`);
    }
    return free;
  };
  return seen;
}
const identityOf = (who: Who): LocalIdentity | null => (who === null ? null : { subject: who });

/**
 * Two or three tabs, people who sign in and out in one or in all of them, at once or one after the other. Every row says
 * who got it from the server; who reads it must be that one, or anybody if it was a visitor.
 */
async function walk(kind: BackendKind, seed: number) {
  const d = dice(seed);
  const pick = <T>(a: readonly T[]): T => a[d(a.length)]!;
  const b = backend(kind);
  const wrong: string[] = [];
  const trail: string[] = [];
  const seen = { shown: 0, stored: 0, failed: 0, kept: 0 };
  const ways: Array<{ count: number }> = [];
  const tabs: Tab[] = [];
  let version = 1;
  type Tab = { n: number; store: OfflineStore; who: Who; offs: Array<() => void> };
  const open = async (n: number): Promise<Tab> => {
    const store = b.make({ schema, queries: offlineQueries, maxQueries: 6 });
    await store.load();
    ways.push(watchTheWay(store, (what) => wrong.push(`tab ${n}: ${what} (after ${trail.join(", ")})`)));
    return { n, store, who: null, offs: [] };
  };
  const check = (tab: Tab, who: Who, what: string) => (r: LocalQueryResult | undefined) => {
    // One that the server sent to that very person, whole.
    if (what.endsWith(LONG) && r && !sent.has(`${who} ${texts(r.value).join()}`)) wrong.push(`tab ${tab.n}, ${what} as ${who}: no value of theirs: ${texts(r.value).join(", ")} (after ${trail.join(", ")})`);
    for (const t of texts(r?.value)) {
      seen.shown++;
      const of = t.split(" ")[1]!;
      if (of !== "visitor" && of !== who) wrong.push(`tab ${tab.n}, ${what} as ${who} (${r!.source}): ${t} (after ${trail.join(", ")})`);
    }
  };
  const waiting: Promise<unknown>[] = [];
  const settle = () => Promise.all(waiting.splice(0));
  // (Every other walk is mostly about the long list.)
  const some = () => (seed % 2 && d(5) ? QUERIES[0]! : pick(QUERIES));
  const read = (tab: Tab, [fn, args] = some()) => {
    const { who } = tab;
    trail.push(`${tab.n}: ${who} reads ${fn}`);
    waiting.push(tab.store.runQueryLocally({ shard: "s", fn: `messages:${fn}`, args, argsJson: stableStringify(args), identity: identityOf(who) }).then(check(tab, who, fn), () => void seen.failed++));
  };
  /** What the server has of the long list: documents of one person, or for all, that come and go one at a time. */
  let long = Array.from({ length: 6 }, (_, i) => ({ who: i % 3 ? "visitor" : pick(["ana", "bob"]), i }));
  const sent = new Set<string>();
  const store = (tab: Tab) => {
    const who = d(6) ? tab.who : null;
    const [fn, args] = some();
    if (fn === LONG) {
      if (d(4) === 0) long = long.filter((x) => x !== long[d(long.length)]);
      for (let n = d(3); n > 0; n--) long = [...long, { who: pick(["ana", "bob", "visitor"]), i: version * 10 + n }];
      const value = long.filter((x) => x.who === "visitor" || x.who === who).map((x) => ({ _id: `d${x.i}`, body: `of ${x.who} ${x.i}`, more: "x".repeat(300) }));
      sent.add(`${who} ${texts(value).join()}`);
      trail.push(`${tab.n}: ${who} gets the long list (${value.length})`);
      seen.stored++;
      // (In one tab, or in all that they are signed in in: each stores it.)
      const update = { shard: "s", fn: `messages:${fn}`, args, argsJson: stableStringify(args), value, version: version++, epoch: "E", ik: `tag of ${who}`, identity: identityOf(who) };
      for (const t of d(3) ? [tab] : tabs.filter((x) => x === tab || x.who === who)) waiting.push(t.store.applyPatch(structuredClone(update)).catch(() => void seen.failed++));
      return;
    }
    trail.push(`${tab.n}: ${who} gets ${fn}`);
    const text = `of ${who ?? "visitor"} ${version}`;
    const rows = [1, 2, 3, 4].filter(() => d(2)).map((i) => ({ _id: id(i), _creationTime: i, channel: (args.channel as string) ?? "a", body: text }));
    seen.stored++;
    waiting.push(
      tab.store
        .applyPatch({ shard: "s", fn: `messages:${fn}`, args, argsJson: stableStringify(args), value: fn === "count" ? text : rows, version: version++, epoch: "E", ik: `tag of ${who}`, identity: identityOf(who) })
        .catch(() => void seen.failed++),
    );
  };
  const signIn = (tab: Tab, who: Who) => {
    trail.push(`${tab.n}: ${who}`);
    tab.who = who;
    for (const off of tab.offs.splice(0)) off();
    waiting.push(tab.store.setIdentity(identityOf(who)));
  };

  tabs.push(await open(1), await open(2), ...(d(3) ? [] : [await open(3)]));
  for (const t of tabs) signIn(t, "bob");
  for (let i = 0; i < 40 && !wrong.length; i++) {
    const tab = pick(tabs);
    const what = d(100);
    if (what < 40) store(tab);
    else if (what < 70) read(tab);
    else if (what < 75) {
      const [fn, args] = pick(QUERIES);
      trail.push(`${tab.n}: watches ${fn}`);
      tab.offs.push(tab.store.watchQueryLocally({ shard: "s", fn: `messages:${fn}`, args, argsJson: stableStringify(args), identity: identityOf(tab.who) }, check(tab, tab.who, `the watch of ${fn}`), () => {}));
    } else if (what < 85) {
      const who = pick(["ana", "bob", null]);
      for (const t of d(4) ? tabs : [tab]) signIn(t, who);
    } else if (what < 88) trail.push(`${tab.n}: clear()`), waiting.push(tab.store.clear());
    else if (what < 94) {
      trail.push(`${tab.n}: reloaded`);
      await settle();
      for (const off of tab.offs.splice(0)) off();
      await tab.store.close();
      const { who } = tab;
      Object.assign(tab, await open(tab.n));
      signIn(tab, who);
    } else trail.push("all at rest"), await settle();
    if (d(3) === 0) await settle();
  }
  await settle();
  for (const t of tabs) {
    for (const off of t.offs) off();
    await t.store.close();
  }
  // The disk says whose it is: nobody else's row is there, but a visitor's.
  const at = await open(9);
  const disk = await onDisk(at.store);
  if (disk.rows.some((t) => t.split(" ")[1] !== "visitor" && t.split(" ")[1] !== disk.of)) wrong.push(`on the disk of ${disk.of}: ${disk.rows.join(", ")} (after ${trail.join(", ")})`);
  await at.store.close();
  // The next start as each of them, alone.
  for (const who of ["ana", "bob", "dan", null]) {
    if (wrong.length) break;
    const t = await open(9);
    trail.push(`next start as ${who}`);
    signIn(t, who);
    read(t, [LONG, {}]);
    for (let i = 0; i < 4; i++) read(t);
    await settle();
    await t.store.close();
  }
  b.cleanup();
  seen.kept = ways.reduce((n, w) => n + w.count, 0);
  return { wrong, seen };
}

describe.concurrent("several tabs without coordinateTabs", () => {
  it.each(SHARED)("whatever the order, nobody reads a row that somebody else got: %s", { timeout: 60_000 + WALKS * 200 }, async (kind) => {
    const wrong: string[] = [];
    const all: Record<string, number> = {};
    for (let seed = FROM; seed < FROM + WALKS; seed++) {
      const w = await walk(kind, seed);
      if (w.wrong.length) wrong.push(`seed ${seed}: ${w.wrong[0]}`);
      for (const [k, n] of Object.entries(w.seen)) all[k] = (all[k] ?? 0) + n;
    }
    if (process.env.WALKS) console.log(`${wrong.length} of ${WALKS} wrong | ${kind} | ${JSON.stringify(all)}${wrong.slice(0, 3).map((w) => `\n   ${w}`).join("")}`);
    expect(wrong).toEqual([]);
    // It came often, or this shows nothing.
    expect([all.shown! > WALKS * 10, all.stored! > WALKS * 10, all.kept! > WALKS * 5, all.failed]).toEqual([true, true, true, 0]);
  });
});

const [ana, bob] = [{ subject: "ana" }, { subject: "bob" }];
const row = (i: number, body: string) => ({ _id: id(i), _creationTime: i, channel: "a", body });
let version = 1;
const put = (s: OfflineStore, fn: string, args: Record<string, unknown>, value: unknown, identity: LocalIdentity | null) =>
  s.applyPatch({ shard: "s", fn: `messages:${fn}`, args, argsJson: stableStringify(args), value, version: ++version, epoch: "E", ik: `tag of ${identity?.subject}`, identity });
const request = (fn: string, args: Record<string, unknown>, identity: LocalIdentity | null) => ({ shard: "s", fn: `messages:${fn}`, args, argsJson: stableStringify(args), identity });
const reads = async (s: OfflineStore, who: LocalIdentity | null, n = 5) => texts((await s.runQueryLocally(request("latest", { channel: "a", n }, who)))?.value);
const list = { channel: "a" };
const TAKEN = /another tab keeps writing to shard "s"/;

describe.each(SHARED)("two tabs without coordinateTabs: %s", (kind) => {
  const tabs = () => {
    const b = backend(kind);
    cleanups.push(b.cleanup);
    return async (who: LocalIdentity | null) => {
      const s = b.make({ schema, queries: offlineQueries });
      cleanups.push(() => s.close().catch(() => undefined));
      await s.load();
      if (who) await s.setIdentity(who);
      return s;
    };
  };

  it("what one tab stored is gone once somebody else uses the shard in the other, and neither shows it to the other person", async () => {
    const open = tabs();
    const [one, two] = [await open(bob), await open(bob)];
    // Both know the shard, and none knows what the other one stores from here on.
    expect([await reads(one, bob), await reads(two, bob)]).toEqual([[], []]);
    await put(one, "list", list, [row(1, "of bob 1"), row(2, "of bob 2")], bob);
    expect(await reads(two, bob)).toEqual(["of bob 2", "of bob 1"]);
    await two.setIdentity(ana);
    expect(await reads(two, ana)).toEqual([]);
    expect((await onDisk(two)).rows).toEqual([]);
    await put(two, "list", list, [row(2, "of ana 2")], ana);
    // Tab 1 still has his values in its memory: her row is none of them.
    expect([await reads(one, bob), await reads(one, bob, 1)]).toEqual([[], []]);
    // (That was his turn, and hers is gone. A visitor waits for who has it.)
    expect(await onDisk(one)).toEqual({ of: "", rows: [] });
    await put(two, "list", list, [row(2, "of ana 2")], ana);
    expect((await one.runQueryLocally(request("latest", { channel: "a", n: 5 }, null)))?.value).toBeUndefined();
    expect(await onDisk(one)).toEqual({ of: "ana", rows: ["of ana 2"] });
    expect(await reads(two, ana)).toEqual(["of ana 2"]);
  });

  it("the same person in both: neither drops what the other one stored", async () => {
    const open = tabs();
    const [one, two] = [await open(bob), await open(bob)];
    await put(one, "list", list, [row(1, "of bob 1")], bob);
    await put(two, "latest", { channel: "a", n: 1 }, [row(2, "of bob 2")], bob);
    await put(one, "list", list, [row(1, "of bob 1"), row(3, "of bob 3")], bob);
    for (const s of [one, two, await open(bob)]) expect((await reads(s, bob)).sort()).toEqual(["of bob 1", "of bob 2", "of bob 3"]);
  });

  it("the next start goes by what the disk says: its first value is stored at the first attempt", async () => {
    const open = tabs();
    const one = await open(bob);
    await put(one, "list", list, [row(1, "of bob 1")], bob);
    await one.close();
    const next = await open(bob);
    const commit = io(next).commit.bind(io(next));
    let commits = 0;
    io(next).commit = (shard, c) => (commits++, commit(shard, c));
    await put(next, "list", list, [row(1, "of bob 1"), row(2, "of bob 2")], bob);
    expect([commits, (await onDisk(next)).rows]).toEqual([1, ["of bob 1", "of bob 2"]]);
  });

  it("clear() in one tab: the other one gives up what it knew, and its next value is stored whole", async () => {
    const open = tabs();
    const [one, two] = [await open(bob), await open(bob)];
    const long = Array.from({ length: 20 }, (_, i) => row(i + 1, `of bob ${i + 1}`));
    await put(two, "list", list, long, bob);
    await put(two, "count", {}, "of bob 20", bob);
    expect((await reads(two, bob, 20)).length).toBe(20);
    await one.clear();
    expect([await reads(two, bob, 20), await two.runQueryLocally(request("count", {}, bob))]).toEqual([[], undefined]);
    // (One row more would have been a diff in the log of a record that is gone.)
    await put(two, "list", list, long, bob);
    await one.clear();
    await put(two, "list", list, [...long, row(21, "of bob 21")], bob);
    await two.close();
    expect((await reads(await open(bob), bob, 30)).length).toBe(21);
  });
});

describe.each(SHARED)("a value that is stored as a diff, on what another tab has made of its record: %s", (kind) => {
  const PAGE = { page: 1 };
  /** (Long texts: a diff is only appended while it is much shorter than the value.) */
  const docs = (who: string, from: number, n: number) => Array.from({ length: n }, (_, i) => ({ ...row(from + i, `of ${who} ${from + i}`), more: "x".repeat(300) }));
  const setup = () => {
    const b = backend(kind);
    cleanups.push(b.cleanup);
    return async (who: LocalIdentity | null) => {
      const s = b.make({ schema, queries: offlineQueries });
      cleanups.push(() => s.close().catch(() => undefined));
      await s.load();
      await s.setIdentity(who);
      return s;
    };
  };
  /** A query that is not registered: its value is kept as it came, and holds no row of the replica. */
  const shown = async (s: OfflineStore, who: LocalIdentity | null) => {
    const r = await s.runQueryLocally(request("unregistered", PAGE, who));
    return r && { texts: texts(r.value).map((t) => t.replace("of ", "")), resumes: r.version !== undefined };
  };
  const [shared, secret] = [docs("team", 1, 8), docs("bob", 40, 12)];
  const expected = (value: Array<{ body: string }>) => ({ texts: value.map((d) => d.body.replace("of ", "")), resumes: true });
  const log = async (s: OfflineStore) => (await io(s).openShard!("s")).log!.length;

  it.each(["what the first one got is appended", "the same, the other way round"])("one person's list in both tabs, then the next one's: %s", async (which) => {
    const [first, next] = which.startsWith("the same") ? [ana, bob] : [bob, ana];
    const open = setup();
    const [one, two] = [await open(first), await open(first)];
    await put(one, "unregistered", PAGE, shared, first);
    expect((await shown(two, first))?.texts).toHaveLength(8);
    await put(two, "unregistered", PAGE, [...shared, ...secret], first);
    for (const who of [null, next]) for (const s of [one, two]) await s.setIdentity(who);
    const theirs = [...shared, ...docs(next.subject, 30, 1)];
    await put(one, "unregistered", PAGE, theirs, next);
    expect(await shown(one, next)).toEqual(expected(theirs));
    await Promise.all([one.close(), two.close()]);
    const start = await open(next);
    expect(await shown(start, next)).toEqual(expected(theirs));
    // Nothing of the first one is on the disk: not only not shown.
    expect(JSON.stringify(await io(start).openShard!("s"))).not.toContain("of bob 4");
    expect(await log(start)).toBe(0);
  });

  it("the same person in both: the last value is the whole one, whoever wrote in between, and one that both get is written once", async () => {
    const open = setup();
    const [one, two] = [await open(bob), await open(bob)];
    await put(one, "unregistered", PAGE, shared, bob);
    expect((await shown(two, bob))?.texts).toHaveLength(8);
    // Both get each value, as two pages with the same list do. The second one finds it there.
    const both = async (value: unknown) => {
      const v = ++version;
      for (const s of [one, two]) await s.applyPatch({ ...request("unregistered", PAGE, bob), value, version: v, epoch: "E", ik: "tag of bob" });
    };
    await both([...shared, ...docs("bob", 20, 1)]);
    await both([...shared, ...docs("bob", 20, 2)]);
    await both([...shared, ...docs("bob", 20, 3)]);
    expect(await log(one)).toBe(3);
    // The other one has stored something else: two values at once still follow the one that is there.
    await put(two, "count", {}, "of bob 0", bob);
    await Promise.all([4, 5].map((n) => put(one, "unregistered", PAGE, [...shared, ...docs("bob", 20, n)], bob)));
    expect(await log(one)).toBe(5);
    expect(await shown(await open(bob), bob)).toEqual(expected([...shared, ...docs("bob", 20, 5)]));
    // Tab 1 misses two of them. Its next diff is on a value that is no more there.
    await put(two, "unregistered", PAGE, [...shared.slice(1), ...docs("bob", 20, 3)], bob);
    await put(two, "unregistered", PAGE, [...shared.slice(2), ...docs("bob", 20, 4)], bob);
    const last = [...shared, ...docs("bob", 30, 2)];
    await put(one, "unregistered", PAGE, last, bob);
    expect(await log(one)).toBe(0);
    expect(await shown(await open(bob), bob)).toEqual(expected(last));
    // Its record was dropped by the other tab: the next diff has nothing to follow.
    await io(two).commit("s", { drop: [recordKey("s", "messages:unregistered", stableStringify(PAGE))], was: (await io(two).holder!("s"))!.tag });
    await put(one, "unregistered", PAGE, [...last, ...docs("bob", 35, 1)], bob);
    expect(await shown(await open(bob), bob)).toEqual(expected([...last, ...docs("bob", 35, 1)]));
  });

  it("another tab wrote between two commits of this one: that is not forgotten with the second one", async () => {
    const open = setup();
    const [one, two] = [await open(bob), await open(bob)];
    await put(one, "unregistered", PAGE, shared, bob);
    await put(two, "unregistered", PAGE, [...shared, ...secret], bob);
    await put(one, "count", {}, "of bob 0", bob);
    const last = [...shared, ...docs("bob", 30, 1)];
    await put(one, "unregistered", PAGE, last, bob);
    expect(await shown(await open(bob), bob)).toEqual(expected(last));
    // The same before the shard goes to somebody else: what the other tab stored goes with it. (The shard is his already, and
    // this tab knows it: only `n` tells.)
    await put(two, "latest", { channel: "a", n: 1 }, [row(2, "of bob 2")], bob);
    await put(one, "count", {}, "of bob 2", bob);
    await put(two, "list", list, [row(1, "of bob 1")], bob);
    await put(one, "count", {}, "of bob 1", bob);
    await one.setIdentity(ana);
    expect(await reads(one, ana)).toEqual([]);
    expect(await onDisk(one)).toEqual({ of: "", rows: [] });
  });

  it("a tab alone never asks what the record has on the disk; one asks from the first write of another one on", async () => {
    const open = setup();
    const [one, two] = [await open(bob), await open(bob)];
    const asked: boolean[] = [];
    const commit = io(one).commit.bind(io(one));
    io(one).commit = async (shard, c) => {
      if (c.append) asked.push(isBehind((await io(one).holder!(shard)) ?? null, c));
      return commit(shard, c);
    };
    for (const n of [0, 1, 2]) await put(one, "unregistered", PAGE, [...shared, ...docs("bob", 20, n)], bob);
    await put(two, "count", {}, "of bob 0", bob);
    await put(one, "unregistered", PAGE, [...shared, ...docs("bob", 20, 3)], bob);
    expect(asked).toEqual([false, false, true]);
  });

  it("a record that is no moment's value (an older version's tabs left it) is not shown", async () => {
    const open = setup();
    const one = await open(bob);
    await put(one, "unregistered", PAGE, shared, bob);
    await put(one, "unregistered", PAGE, [...shared, ...docs("bob", 20, 1)], bob);
    const stored = await io(one).openShard!("s");
    // Another tab's value under that diff.
    await io(one).commit("s", { put: [{ ...stored.queries[0]!, value: [...shared, ...secret] }], append: stored.log! });
    const start = await open(bob);
    expect(await shown(start, bob)).toBeUndefined();
    await put(start, "unregistered", PAGE, shared, bob);
    expect(await shown(await open(bob), bob)).toEqual(expected(shared));
  });
});

describe.each(["sqlite", "indexeddb"] as const)("two people at the same time in two tabs: %s", (kind) => {
  const two = async () => {
    const b = backend(kind);
    cleanups.push(b.cleanup);
    const open = async (who: LocalIdentity) => {
      const s = b.make({ schema, queries: offlineQueries });
      cleanups.push(() => s.close().catch(() => undefined));
      await s.load();
      await s.setIdentity(who);
      return s;
    };
    return { hers: await open(ana), his: await open(bob), open };
  };
  /** Counts the commits of a store, and does something before each. */
  const before = (s: OfflineStore, f: () => unknown = () => {}) => {
    const n = { commits: 0 };
    const be = io(s);
    const commit = be.commit.bind(be);
    be.commit = async (shard, c) => {
      n.commits++;
      await f();
      return commit(shard, c);
    };
    return n;
  };

  it("the other one writes before each of her commits: she gives up after six, with an error, and nothing of hers is stored; then all is well", async () => {
    const { hers, his } = await two();
    await put(his, "list", list, [row(1, "of bob 1")], bob);
    let busy = true;
    const n = before(hers, () => busy && put(his, "list", list, [row(1, "of bob 1")], bob));
    await expect(put(hers, "list", list, [row(2, "of ana 2")], ana)).rejects.toThrow(TAKEN);
    expect([n.commits, await onDisk(hers)]).toEqual([6, { of: "bob", rows: ["of bob 1"] }]);
    await expect(reads(hers, ana)).rejects.toThrow(TAKEN);
    expect(n.commits).toBe(12);
    const errors: string[] = [];
    const off = hers.watchQueryLocally(request("latest", { channel: "a", n: 5 }, ana), () => errors.push("a value"), (e) => errors.push(e.message));
    await hers.flush();
    await hers.flush();
    // (Once, and not again until something happens.)
    expect([n.commits, errors]).toEqual([18, [expect.stringMatching(TAKEN)]]);
    busy = false;
    await put(hers, "list", list, [row(2, "of ana 2")], ana);
    expect([await reads(hers, ana), await onDisk(hers)]).toEqual([["of ana 2"], { of: "ana", rows: ["of ana 2"] }]);
    off();
  });

  it("both store, read and watch: everybody gets an answer, only what is theirs, and it ends", async () => {
    const { hers, his } = await two();
    const counts = [before(hers), before(his)];
    const wrong: string[] = [];
    const got = { answers: 0, given: 0 };
    const people = [[hers, ana], [his, bob]] as const;
    const mine = (who: LocalIdentity) => (r: LocalQueryResult | undefined) => {
      for (const t of texts(r?.value)) if (t.split(" ")[1] !== who.subject) wrong.push(`${who.subject}: ${t}`);
    };
    const offs = people.flatMap(([s, who]) => [5, 2, 1].map((n) => s.watchQueryLocally(request("latest", { channel: "a", n }, who), mine(who), (e) => expect(e.message).toMatch(TAKEN))));
    for (let i = 0; i < 40; i++) {
      const all = people.flatMap(([s, who]) => [
        put(s, "list", list, [row(1 + (i % 3), `of ${who.subject} ${i}`), row(4, `of ${who.subject} ${i}`)], who),
        s.runQueryLocally(request("latest", { channel: "a", n: 5 }, who)).then(mine(who)),
      ]);
      got.given += all.length;
      for (const r of await Promise.allSettled(all)) {
        if (r.status === "fulfilled") got.answers++;
        else expect(String(r.reason)).toMatch(TAKEN);
      }
    }
    expect(wrong).toEqual([]);
    // Neither starves: most of it went through.
    expect(got.answers).toBeGreaterThan(got.given / 2);
    // At rest, with every watch still open, no tab goes on writing against the other.
    for (let i = 0; i < 5; i++) for (const [s] of people) await s.flush();
    const rest = counts.map((c) => c.commits);
    for (let i = 0; i < 20; i++) for (const [s] of people) await s.flush();
    expect(counts.map((c) => c.commits)).toEqual(rest);
    for (const off of offs) off();
  });
});

describe.each(["sqlite", "indexeddb"] as const)("the shard goes from one person to another, and the disk goes away at each write of it: %s", (kind) => {
  const device = () => {
    const o = { schema, queries: offlineQueries, name: "app" };
    const dir = mkdtempSync(join(tmpdir(), "ember-two-tabs-"));
    const indexedDB = new IDBFactory();
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    return async (cut: Break = { at: Infinity }) => {
      const s = kind === "sqlite" ? sqliteStorage({ ...o, open: (n) => cutDriver(createNodeSqliteDriver(join(dir, `${n}.db`)), cut) }) : indexedDbStorage({ ...o, indexedDB, IDBKeyRange });
      if (kind === "indexeddb") cutIndexedDb(s, cut);
      cleanups.push(() => s.close().catch(() => undefined));
      await s.load();
      return s;
    };
  };

  it.each(["she stores a value", "she runs a query", "a visitor runs one after her clear()", "a visitor stores a value"])("%s: rows and entry are in step after each cut, and it can be done again", async (what) => {
    const act = async (s: OfflineStore) => {
      if (what === "she stores a value") await put(s, "list", list, [row(1, "of ana 1"), row(3, "of ana 3")], ana);
      else if (what === "she runs a query") await reads(s, ana);
      else if (what === "a visitor stores a value") await put(s, "list", list, [row(1, "of visitor 1")], null);
      else {
        await s.clear();
        await reads(s, null);
      }
    };
    let cuts = 0;
    for (let at = 0; ; at++) {
      const open = device();
      const his = await open();
      await his.setIdentity(bob);
      // (A visitor's too: row 5 is in none of his.)
      await put(his, "latest", { channel: "a", n: 1 }, [row(5, "of visitor 5")], null);
      await put(his, "list", list, [row(1, "of bob 1"), row(2, "of bob 2")], bob);
      const cut: Break = { at: Infinity };
      const s = await open(cut);
      if (what.startsWith("she")) await s.setIdentity(ana);
      // What tab 2 does not know of when it takes the shard.
      await put(his, "latest", { channel: "a", n: 3 }, [row(3, "of bob 3")], bob);
      cut.at = at;
      const failed = await act(s).then(() => false, () => true);
      if (!failed && cut.at >= 0) break;
      cuts++;
      // (Once the rows are gone, `clear()` rewrites the file as far as the disk lets it.)
      expect([at, failed]).toEqual([at, !cut.sql?.includes("'rebuild'")]);
      await s.close().catch(() => undefined);
      for (const step of ["after the cut", "done again"]) {
        const t = await open();
        if (step === "done again") await act(t);
        const { of, rows } = await onDisk(t);
        expect([step, at, of, rows.filter((r) => !r.startsWith("of visitor") && !r.startsWith(`of ${of} `))]).toEqual([step, at, of, []]);
        await t.close();
      }
      // The next start, whoever it is.
      for (const who of [ana, null, bob]) {
        const t = await open();
        for (const text of await reads(t, who)) expect(["visitor", who?.subject]).toContain(text.split(" ")[1]);
        await t.close();
      }
    }
    expect(cuts).toBeGreaterThan(0);
  });
});

describe.each(SHARED)("what a shard's entry is compared for: %s", (kind) => {
  const DAY = 86_400_000;
  const strict = query({
    handler: (ctx) => {
      const bodies = (ctx.db.query("messages").collect() as unknown as Array<{ body: string }>).map((m) => m.body);
      if (bodies.some((t) => !t.startsWith("of ana"))) throw new Error("not one of hers");
      return bodies;
    },
  });
  const setup = () => {
    const b = backend(kind);
    cleanups.push(b.cleanup);
    const open = async (o: Partial<OfflineOptions> = {}, before?: (be: OfflineBackend) => void) => {
      const s = b.make({ schema, queries: offlineQueries, ...o });
      cleanups.push(() => s.close().catch(() => undefined));
      before?.(io(s));
      await s.load();
      return s;
    };
    return { open };
  };
  /** Stored a month ago, by a tab that knew nothing of what was in the shard. */
  const longAgo = { now: () => Date.now() - 40 * DAY };
  const latest = { channel: "a", n: 1 };
  /** As 0.12.3 writes: without `rules`, and without a look at the entry. */
  const old = (s: OfflineStore, fn: string, args: Record<string, unknown>, sent: Array<ReturnType<typeof row>>, who: LocalIdentity, onDisk = sent, drop: string[] = []) =>
    io(s).commit("s", {
      put: [{ key: recordKey("s", `messages:${fn}`, stableStringify(args)), shard: "s", fn: `messages:${fn}`, args, argsJson: stableStringify(args), value: sent.map((d) => ({ _id: d._id, $row: 1 })), refs: true, version: 1, epoch: "E", ik: "k", owner: ownerKey(who), updatedAt: Date.now(), ids: sent.map((d) => d._id), size: 10, fp: valueFingerprint(sent) }],
      upsert: onDisk.map((doc) => ({ table: "messages", doc })),
      ...(drop.length ? { drop } : {}),
    });

  it("his value is just as the server sent it, and shares no row with hers: it goes all the same, and the entry is hers only then", async () => {
    const { open } = setup();
    const [his, hers] = [await open(), await open()];
    await put(his, "list", list, [row(1, "of bob 1")], bob);
    await put(his, "latest", latest, [row(3, "of visitor 3")], null);
    // Her tab has read his value and the visitor's.
    await hers.runQueryLocally(request("unknown", {}, null));
    const wrong: string[] = [];
    watchTheWay(hers, (what) => wrong.push(what));
    expect(await onDisk(hers)).toEqual({ of: "bob", rows: ["of bob 1", "of visitor 3"] });
    expect(await reads(hers, ana)).toEqual(["of visitor 3"]);
    expect(await onDisk(hers)).toEqual({ of: "", rows: ["of visitor 3"] });
    await put(hers, "list", { channel: "b" }, [{ ...row(2, "of ana 2"), channel: "b" }], ana);
    expect(await onDisk(hers)).toEqual({ of: "ana", rows: ["of ana 2", "of visitor 3"] });
    expect(wrong).toEqual([]);
  });

  it("a query that fails on rows another tab has just stored for somebody else runs again without them", async () => {
    const { open } = setup();
    const o = { queries: { messages: { strict, list: offlineQueries.messages.list } } };
    const [hers, his] = [await open(o), await open(o)];
    await put(hers, "list", list, [row(1, "of ana 1")], ana);
    expect((await hers.runQueryLocally(request("strict", {}, ana)))?.value).toEqual(["of ana 1"]);
    await put(his, "list", list, [row(2, "of bob 2")], bob);
    expect((await hers.runQueryLocally(request("strict", {}, ana)))?.value).toEqual([]);
  });

  it("nothing of his is known here, and his tab has stored more since, or left a row that nothing holds: she gets none of it", async () => {
    for (const how of ["stored", "left"]) {
      const { open } = setup();
      const his = await open();
      await put(his, "list", list, [row(1, "of bob 1")], bob);
      await put(his, "list", list, [], bob);
      const hers = await open();
      if (how === "stored") await put(his, "list", list, [row(1, "of bob 1")], bob);
      else await io(his).commit("s", { upsert: [{ table: "messages", doc: row(1, "of bob 1") }] });
      expect([how, await reads(hers, ana), (await onDisk(hers)).rows]).toEqual([how, [], []]);
    }
  });

  it("a visitor's page with a row that a tab wrote over, unaware of it: it goes with the shard to the next person", async () => {
    for (const who of [ana, null]) {
      const { open } = setup();
      const his = await open();
      await put(his, "list", list, [row(6, "of bob 6")], bob);
      await put(await open(), "latest", latest, [row(5, "of visitor 5")], null);
      await put(his, "list", list, [row(5, "of bob 5"), row(6, "of bob 6")], bob);
      await put(await open(), "list", list, [], bob);
      expect((await onDisk(his)).rows).toEqual(["of bob 5"]);
      const next = await open();
      expect([who, await reads(next, who), (await onDisk(next)).rows]).toEqual([who, [], []]);
    }
  });

  it("the same page, of a query that does not run here: the visitor is not shown the row", async () => {
    const { open } = setup();
    const o = { queries: {}, sync: [{ query: unsafeRef("messages:latest"), args: latest }, { query: unsafeRef("messages:list"), args: list }] as never };
    const his = await open({ ...o, ...longAgo });
    await put(his, "list", list, [row(6, "of bob 6")], bob);
    await put(await open({ ...o, retentionMs: Infinity }), "latest", latest, [row(5, "of visitor 5")], null);
    await put(his, "list", list, [row(5, "of bob 5"), row(6, "of bob 6")], bob);
    // His list goes for its age, and the row stays, for the page holds it.
    const next = await open(o);
    expect(texts((await next.runQueryLocally(request("latest", latest, null)))?.value)).toEqual([]);
    expect((await onDisk(next)).rows).toEqual(["of bob 5"]);
  });

  it("values that do not say whose they are, beside a user's: what is left of that user's is still no visitor's", async () => {
    const { open } = setup();
    const his = await open(longAgo);
    await put(his, "list", list, [row(6, "of bob 6")], bob);
    await put(await open({ retentionMs: Infinity }), "latest", latest, [row(5, "of visitor 5")], null);
    await put(his, "list", list, [row(5, "of bob 5"), row(6, "of bob 6")], bob);
    const third = await open({ retentionMs: Infinity });
    await third.applyPatch({ shard: "s", fn: "messages:list", args: { channel: "b" }, argsJson: stableStringify({ channel: "b" }), value: [{ ...row(9, "of somebody 9"), channel: "b" }], version: 1, epoch: "E", ownerUnknown: true });
    expect((await onDisk(third)).of).toBe("*");
    const next = await open();
    expect((await onDisk(next)).rows).toContain("of bob 5");
    expect(await reads(next, null)).toEqual([]);
  });

  it("a value that does not say whose it is counts for who was signed in where it was stored", async () => {
    const { open } = setup();
    const [visitors, hers] = [await open(), await open()];
    await reads(visitors, null);
    await hers.setIdentity(ana);
    await hers.applyPatch({ shard: "s", fn: "messages:list", args: list, argsJson: stableStringify(list), value: [row(1, "of somebody 1")], version: 1, epoch: "E", ownerUnknown: true });
    expect((await onDisk(hers)).of).toBe("ana");
    expect((await visitors.runQueryLocally(request("latest", latest, null)))?.value).toBeUndefined();
    expect((await onDisk(hers)).rows).toEqual(["of somebody 1"]);
  });

  it("a tab of 0.12.3 beside: its list with a row of his is looked through as one where he was, and what his tab stores meanwhile is not lost sight of", async () => {
    const HIS = recordKey("s", "messages:list", stableStringify(list));
    // Her old list has a row that he wrote over. Nothing but the entry says that he was there.
    const one = setup();
    const his = await one.open();
    await put(his, "list", list, [row(6, "of bob 6")], bob);
    await old(his, "latest", latest, [row(1, "of ana 1")], ana, [row(1, "of bob 1")], [HIS]);
    expect((await reads(await one.open(), ana)).filter((t) => t.startsWith("of bob"))).toEqual([]);
    // Her list is whole (once she also has one that is not, and goes). His tab, open all along, stores another
    // list between the start of her tab and its first use.
    for (const more of [false, true]) {
      const two = setup();
      const busy = await two.open();
      await put(busy, "list", list, [row(6, "of bob 6")], bob);
      await old(busy, "latest", latest, [row(1, "of ana 1")], ana, [row(1, "of ana 1")], [HIS]);
      if (more) await old(busy, "one", { id: id(3) }, [row(3, "of ana 3")], ana, [row(3, "of ana, changed")]);
      const hers = await two.open();
      await io(busy).commit("s", { put: [{ key: HIS, shard: "s", fn: "messages:list", args: list, argsJson: stableStringify(list), value: [row(7, "of bob 7")], version: 9, epoch: "E", ik: "k", owner: ownerKey(bob), updatedAt: Date.now(), ids: [id(7)], fp: "s1", rules: 1 }], upsert: [{ table: "messages", doc: row(7, "of bob 7") }], was: (await io(busy).holder!("s"))!.tag });
      expect((await reads(hers, ana)).filter((t) => t.startsWith("of bob"))).toEqual([]);
    }
  });

  it("two people's old lists in one shard: it says that they are several's", async () => {
    const { open } = setup();
    const s = await open();
    await old(s, "list", list, [row(1, "of ana 1")], ana);
    await old(s, "latest", latest, [row(2, "of bob 2")], bob);
    const next = await open();
    // (Not registered: it only looks.)
    await next.runQueryLocally(request("unknown", {}, null));
    expect(await onDisk(next)).toEqual({ of: "*", rows: ["of ana 1", "of bob 2"] });
  });

  it("another tab takes a shard while this one opens and drops what is too old, or has too many lists: neither fails, and nothing of the other's shows", async () => {
    const { open } = setup();
    const [first, his] = [await open(longAgo), await open()];
    await put(first, "list", list, [row(1, "of ana 1")], ana);
    const hers = await open({}, (be) => {
      const read = be.open.bind(be);
      be.open = async () => {
        const out = await read();
        await put(his, "list", list, [row(2, "of bob 2")], bob);
        return out;
      };
    });
    expect(await reads(hers, ana)).toEqual([]);

    const two = setup();
    const [small, other] = [await two.open({ maxQueries: 1 }), await two.open()];
    const at = (shard: string, s: OfflineStore, who: LocalIdentity, text: string) => s.applyPatch({ shard, fn: "messages:list", args: list, argsJson: stableStringify(list), value: [row(1, text)], version: ++version, epoch: "E", ik: "k", identity: who });
    await at("t", small, ana, "of ana 1");
    await at("t", other, bob, "of bob 1");
    await at("s", small, ana, "of ana 1");
    expect([await onDisk(other, "t"), await onDisk(small, "s")]).toEqual([{ of: "bob", rows: ["of bob 1"] }, { of: "ana", rows: ["of ana 1"] }]);
  });
});

it("SQLite in WAL mode: another connection commits while a value is stored, and it is stored all the same", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ember-two-tabs-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  let between: (() => void) | null = null;
  const s = sqliteStorage({
    schema,
    queries: offlineQueries,
    name: "app",
    open: (name) => {
      const driver = createNodeSqliteDriver(join(dir, `${name}.db`));
      driver.exec("PRAGMA journal_mode = WAL");
      const exec = driver.exec.bind(driver);
      driver.exec = ((sql: string, ...params: never[]) => {
        const out = exec(sql, ...params);
        if (sql.startsWith(`SELECT "tag"`)) between?.();
        return out;
      }) as typeof driver.exec;
      return driver;
    },
  });
  cleanups.push(() => s.close());
  await s.load();
  await put(s, "list", list, [row(1, "of bob 1")], bob);
  const file = readdirSync(dir).find((f) => f.endsWith(".db") && f !== "app.db")!;
  const other = createNodeSqliteDriver(join(dir, file));
  let tried = 0;
  between = () => {
    tried++;
    // (It has to wait: it is told that the database is locked.)
    expect(() => other.exec(`UPDATE "_ember_local_holder" SET "n" = "n" + 1`)).toThrow("locked");
  };
  await put(s, "list", list, [row(1, "of bob 1"), row(2, "of bob 2")], bob);
  between = null;
  expect([tried, await onDisk(s)]).toEqual([1, { of: "bob", rows: ["of bob 1", "of bob 2"] }]);
});

it("a diff follows only the value it was made from, and is not written again where that very value is there", () => {
  const at = (version: number, more: Partial<QueryLogEntry> = {}): QueryLogEntry => ({ key: "k", seq: version, diff: { remove: [], upsert: [] }, version, epoch: "E", ik: "k", owner: "ana", updatedAt: 0, add: [], remove: [], fp: `s${version}`, ...more });
  const [from, diffs] = [at(2), [at(3), at(4)]];
  const what = (now: QueryLogEntry | null, seq = 2, base = from) => follows(diffs, base, now, seq);
  expect([what(from), what(at(2, { owner: "bob", ik: "b" })), what(at(4)), what(null)]).toEqual(["append", "append", "there", "whole"]);
  // The same version of another moment or value, a log that is longer, a value of before fingerprints.
  for (const other of [at(1), at(3), at(2, { fp: "s0" }), at(2, { epoch: "F" }), at(2, { version: 1 })]) expect(what(other)).toBe("whole");
  expect([what(from, 3), what(at(2, { fp: undefined as never }), 2, at(2, { fp: undefined as never }))]).toEqual(["whole", "whole"]);
  // The same value for another person, or with another tag.
  for (const other of [at(4, { owner: "bob" }), at(4, { ik: "b" }), at(4, { fp: "s0" }), at(4, { version: 5 }), at(4, { epoch: "F" })]) expect(what(other, 4)).toBe("whole");
});

it.each(["memory", "indexeddb"] as const)("a schema change empties the store, and no shard is anybody's: %s", async (kind) => {
  const b = backend(kind);
  cleanups.push(b.cleanup);
  const s = b.make({ schema, queries: offlineQueries });
  await put(s, "list", list, [row(1, "of ana 1")], ana);
  await s.close();
  const changed = b.make({ schema: defineSchema({ tables: { messages: defineTable({ channel: v.string(), body: v.string(), more: v.optional(v.string()) }).index("by_channel", ["channel"]) } }), queries: {} });
  cleanups.push(() => changed.close());
  await changed.load();
  expect(await io(changed).holder!("s")).toBe(null);
});

it("a backend that wraps another one and does not say what came of a commit: the store asks for the entry", async () => {
  class Silent extends MemoryBackend {
    override commit(shard: string, c: Parameters<MemoryBackend["commit"]>[1]): void {
      void super.commit(shard, c);
    }
  }
  const be = new Silent(schema);
  const open = async () => {
    const s = memoryStorage({ schema, queries: offlineQueries, backend: be });
    await s.load();
    return s;
  };
  const [hers, his] = [await open(), await open()];
  await put(hers, "list", list, [row(1, "of ana 1")], ana);
  await put(his, "list", list, [row(2, "of bob 2")], bob);
  expect([await onDisk(his), await reads(his, bob)]).toEqual([{ of: "bob", rows: ["of bob 2"] }, ["of bob 2"]]);
  await put(hers, "latest", { channel: "a", n: 1 }, [row(1, "of ana 1")], ana);
  expect([await onDisk(hers), await reads(his, bob), await reads(hers, ana)]).toEqual([{ of: "ana", rows: ["of ana 1"] }, [], []]);
});
