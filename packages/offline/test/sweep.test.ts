// A store of a version before "One user at a time" (store.ts) may hold a value whose rows have what somebody else got, who
// left no value behind: the first use of each shard drops what its rows no longer vouch for (`sweep`), once.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { encodeJson, stableStringify, type LocalIdentity } from "@freecorps/ember-client";
import { fingerprintOfJson, ownerKey, recordKey, valueFingerprint, type Commit, type OfflineBackend, type QueryRecord } from "../src/backend.ts";
import { expoSqliteStorage } from "../src/expo-sqlite.ts";
import type { OfflineStore } from "../src/index.ts";
import { sqliteStorage } from "../src/sqlite.ts";
import { offlineQueries, schema } from "./app.ts";
import { backend, BACKENDS, NodeExpoDatabase } from "./backends.ts";
import { createNodeSqliteDriver } from "@freecorps/ember-server/testing";

const SHARD = "org:acme";
const ana = { subject: "ana" };
const bob = { subject: "bob" };
/** With which 0.12.3 said that it had looked through a shard. */
const MARK: QueryRecord = { key: recordKey(SHARD, "", ""), shard: SHARD, fn: "", args: {}, argsJson: "", value: 0, version: 0, updatedAt: 0, ids: [] };
const VISITOR = ownerKey(null);
/** What every shard tags a value with for who is signed out. */
const VISITOR_TAG = "950fm1zb10";
const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

const row = (i: number, body: string, channel: string) => ({ _id: `messages_01HZY3Q8W5ABCDEFGHJKMNPQ${String(i).padStart(2, "0")}`, _creationTime: i, channel, body });
type Row = ReturnType<typeof row>;
const request = (channel: string, identity: LocalIdentity | null) => ({ shard: SHARD, fn: "messages:list", args: { channel }, argsJson: stableStringify({ channel }), identity });
const read = async (s: OfflineStore, channel: string, who: LocalIdentity | null) => ((await s.runQueryLocally(request(channel, who)))?.value as Row[] | undefined)?.map((d) => d.body);
const update = (channel: string, value: unknown, identity: LocalIdentity | null, version = 1) => ({ ...request(channel, null), value, version, epoch: "E", ik: "k", identity });
/** A value of an older store, as it was sent (`sent`); its rows are written apart, as they are by now. */
const stored = (channel: string, owner: string | undefined, sent: Row[], more: { [K in keyof QueryRecord]?: QueryRecord[K] | undefined } = {}): QueryRecord => {
  const value = sent.map((d) => ({ _id: d._id, $row: 1 }));
  const { identity: _, ...r } = request(channel, null);
  return { ...r, key: recordKey(SHARD, r.fn, r.argsJson), value, refs: true, version: 1, epoch: "E", ik: owner === VISITOR ? VISITOR_TAG : "k", ...(owner === undefined ? {} : { owner }), updatedAt: Date.now(), ids: sent.map((d) => d._id), size: encodeJson(value).length, fp: valueFingerprint(sent), ...more } as QueryRecord;
};
const io = (s: OfflineStore) => (s as unknown as { backend: OfflineBackend }).backend;
/** What is on the disk: the keys of the records (by channel), and whether each says that this version wrote it or looked at it. */
const disk = async (s: OfflineStore) => {
  const { queries, lazy } = await io(s).open();
  const all = lazy?.includes(SHARD) ? (await io(s).openShard!(SHARD)).queries : queries;
  return { marked: all.length > 0 && all.every((r) => r.rules !== undefined), of: all.map((r) => (r.fn ? String(r.args.channel) : "the mark")).sort() };
};
const watchCommits = (s: OfflineStore) => {
  const be = io(s);
  const commit = be.commit.bind(be);
  const made: Commit[] = [];
  be.commit = (shard, c) => (made.push(c), commit(shard, c));
  return made;
};

describe.each(BACKENDS)("a store of an older version, once: %s", (kind) => {
  /** An older store with these values, whose rows say `rows` now, and nobody (or `last`) known to be signed in. */
  const older = async (values: QueryRecord[], rows: Row[], last?: LocalIdentity) => {
    const b = backend(kind);
    cleanups.push(b.cleanup);
    const make = () => {
      const s = b.make({ schema, queries: offlineQueries });
      cleanups.push(() => s.close().catch(() => undefined));
      return s;
    };
    const s = make();
    await s.load();
    await io(s).commit(SHARD, { put: values, upsert: rows.map((doc) => ({ table: "messages", doc })) });
    if (last) await io(s).setMeta("identity", encodeJson(last));
    await s.close();
    return async () => {
      const s = make();
      await s.load();
      return s;
    };
  };
  const p1 = row(1, "public 1", "a");
  const p2 = row(2, "public 2", "b");
  const hers = row(1, "ana's", "a");
  const crossed = () => older([stored("a", VISITOR, [p1]), stored("b", VISITOR, [p2])], [hers, p2]);

  it("a value whose row says what somebody else got goes; a user's that matches stays", async () => {
    for (const who of [null, bob, ana]) {
      // (A value of hers without rows is left: so somebody else was here.)
      const make = await older([stored("a", ownerKey(bob), [p1]), stored("b", ownerKey(bob), [p2]), stored("c", ownerKey(ana), [])], [hers, p2]);
      const s = await make();
      expect(await read(s, "a", who) ?? []).toEqual([]);
      if (who === bob) expect(await read(s, "b", who)).toEqual(["public 2"]);
      await s.close();
      // (Ana's run drops what is bob's.)
      expect(await disk(await make())).toEqual({ marked: true, of: who !== ana ? ["b", "c"] : ["c"] });
    }
  });

  it("a visitor's value goes where somebody signed in left a trace, also one that matches: it may be that one's", async () => {
    // (What clients up to 0.12.2 made of a query that refused ana and allowed her later: hers, with a visitor's tag.)
    const values = () => [stored("a", VISITOR, [hers]), stored("v", VISITOR, [])];
    const traces: Array<[string, QueryRecord[], LocalIdentity | undefined, string[]]> = [
      ["none", [], undefined, ["a", "v"]],
      ["a value of hers", [stored("t", ownerKey(ana), [])], undefined, ["t"]],
      ["somebody's tag on a value that does not say whose it is", [stored("t", "?", [])], undefined, ["t"]],
      ["she is the last user", [], ana, []],
    ];
    for (const [name, more, last, left] of traces) {
      const make = await older([...values(), ...more], [hers], last);
      const s = await make();
      await read(s, "z", null);
      expect([name, (await disk(s)).of]).toEqual([name, left]);
      if (name !== "none") expect(await read(s, "a", null) ?? []).toEqual([]);
    }
  });

  it("a user's own values stay where nobody else signed in left a trace: their rows moved with others of theirs", async () => {
    const mine = () => [stored("a", ownerKey(ana), [p1]), stored("b", ownerKey(ana), [p2]), stored("v", VISITOR, [])];
    for (const [last, of] of [[undefined, ["a", "b"]], [ana, ["a", "b"]], [bob, ["b"]]] as const) {
      const s = await (await older(mine(), [hers, p2], last))();
      // (Signed out: nothing runs over her rows, and nothing else goes.)
      await read(s, "z", null);
      expect((await disk(s)).of).toEqual(of);
    }
  });

  it("a start that says that nobody is signed in is no trace of anybody", async () => {
    // (What `setAuth(undefined)` does at the start of an app.) Nobody ever signed in; then ana alone, signed out before the update.
    for (const [name, values, rows] of [
      ["a visitor's", [stored("a", VISITOR, [p1]), stored("b", VISITOR, [p2])], [p1, p2]],
      ["ana's", [stored("a", ownerKey(ana), [p1]), stored("b", ownerKey(ana), [p2])], [hers, p2]],
    ] as const) {
      const s = await (await older([...values], [...rows]))();
      await s.setIdentity(null);
      await read(s, "z", null);
      expect([name, (await disk(s)).of]).toEqual([name, ["a", "b"]]);
    }
  });

  it("a value that stays is shown, and resumed from only once the server has sent it again: its tag may be another one's", async () => {
    const make = await older([stored("a", ownerKey(ana), [p1], { ik: "bob's tag" })], [p1], ana);
    let s = await make();
    const got = async () => {
      const { value, ik, version } = (await s.runQueryLocally(request("a", ana)))!;
      return [(value as Row[])[0]!.body, version, ik];
    };
    expect(await got()).toEqual(["public 1", undefined, undefined]);
    await s.close();
    // (Also at the next start, which has nothing to sweep.)
    s = await make();
    expect(await got()).toEqual(["public 1", undefined, undefined]);
    await new Promise((r) => setTimeout(r, 2));
    const made = watchCommits(s);
    // The same value at the same version: written, for its tag. Once.
    await s.applyPatch(update("a", [p1], ana));
    expect([made.length, await got()]).toEqual([1, ["public 1", 1, "k"]]);
    await s.applyPatch(update("a", [p1], ana));
    expect(made.length).toBe(1);
    await s.close();
    s = await make();
    expect(await got()).toEqual(["public 1", 1, "k"]);
  });

  it("nothing is known of it: no fingerprint, a row that is not there, a value stored whole whose row moved", async () => {
    const values = [
      stored("a", VISITOR, [p1], { fp: undefined }),
      stored("b", VISITOR, [p2, row(9, "gone", "b")]),
      stored("c", VISITOR, [row(3, "public 3", "c")], { value: [row(3, "public 3", "c")], refs: undefined }),
      stored("d", VISITOR, [row(4, "public 4", "d")], { value: [row(4, "public 4", "d")], refs: undefined }),
      // (As versions before 0.9 told a value.)
      stored("e", VISITOR, [row(5, "public 5", "e")], { fp: fingerprintOfJson(encodeJson([row(5, "public 5", "e")])) }),
    ];
    const make = await older(values, [p1, p2, row(3, "ana's 3", "c"), row(4, "public 4", "d"), row(5, "public 5", "e")]);
    const s = await make();
    expect([await read(s, "a", null), await read(s, "b", null), await read(s, "c", null), await read(s, "d", null), await read(s, "e", null)]).toEqual([[], [], [], ["public 4"], ["public 5"]]);
    expect(await disk(s)).toEqual({ marked: true, of: ["d", "e"] });
  });

  it("a visitor's value with the tag of somebody signed in was never a visitor's (clients 0.12.0 to 0.12.2), and is a trace of them", async () => {
    const s = await (await older([stored("a", VISITOR, [p1], { ik: "ana's tag" }), stored("b", VISITOR, [p2]), stored("c", VISITOR, [], { ik: "ana's tag" })], [p1, p2]))();
    expect([await read(s, "a", null) ?? [], await read(s, "b", null) ?? []]).toEqual([[], []]);
    expect(await disk(s)).toEqual({ marked: false, of: [] });
  });

  it("pending mutations are not touched", async () => {
    const make = await crossed();
    const s = await make();
    const queued = { mid: "m1", shard: SHARD, fn: "messages:send", args: { body: "queued" }, identity: ana, createdAt: 1 } as never;
    await s.persistPending.put(queued);
    await s.close();
    const again = await make();
    await read(again, "a", null);
    expect((await disk(again)).of).toEqual(["b"]);
    expect(await again.persistPending.load()).toEqual([queued]);
  });

  it("a value that does not say whose it is stays if it matches and nobody is known, and goes if somebody is", async () => {
    for (const owner of [undefined, "?"]) {
      const values = () => [stored("a", owner, [p1]), stored("b", owner, [p2]), stored("c", owner, [])];
      for (const [last, left] of [[undefined, ["b", "c"]], [bob, []]] as const) {
        const s = await (await older(values(), [hers, p2], last))();
        await read(s, "z", last ?? null);
        expect((await disk(s)).of).toEqual(left);
      }
      // (Beside a value of ana's, who is not the last user: its row may have moved with hers.)
      const s = await (await older([...values(), stored("t", ownerKey(ana), [])], [hers, p2]))();
      await read(s, "z", null);
      expect((await disk(s)).of).toEqual(["b", "c", "t"]);
    }
  });

  it("a clean store loses nothing, and is read once: afterwards there is nothing to do", async () => {
    const make = await older([stored("a", ownerKey(ana), [p1]), stored("b", ownerKey(ana), [p2]), stored("c", ownerKey(ana), [])], [p1, p2], ana);
    const s = await make();
    const made = watchCommits(s);
    expect([await read(s, "a", ana), await read(s, "b", ana)]).toEqual([["public 1"], ["public 2"]]);
    expect(made.map((c) => [c.put?.map((r) => [r.args.channel, r.rules]), c.drop, c.delete])).toEqual([[[["a", 0], ["b", 0], ["c", 0]], undefined, undefined]]);
    await s.close();
    const again = await make();
    const more = watchCommits(again);
    expect([await read(again, "a", ana), await read(again, "b", ana)]).toEqual([["public 1"], ["public 2"]]);
    expect(more).toEqual([]);
    expect(await disk(again)).toEqual({ marked: true, of: ["a", "b", "c"] });
  });

  it("what stays of a query that is not registered (any more) is read whole at the next start, and gets no older by it", async () => {
    const DAY = 86_400_000;
    const age = 29 * DAY;
    const r = stored("a", ownerKey(ana), [p1], { updatedAt: Date.now() - age });
    const gone = { ...r, fn: "messages:gone", key: recordKey(SHARD, "messages:gone", r.argsJson) };
    const make = await older([gone], [p1], ana);
    const whole = async (s: OfflineStore) => (await s.runQueryLocally({ ...request("a", ana), fn: "messages:gone" }))?.value;
    let s = await make();
    expect(await whole(s)).toEqual([p1]);
    await s.close();
    s = await make();
    expect(await whole(s)).toEqual([p1]);
    expect(await disk(s)).toEqual({ marked: true, of: ["a"] });
    await s.close();
    // Two days later it is past the 30 days, as it would have been without the sweep.
    const now = Date.now;
    Date.now = () => now() + 2 * DAY;
    cleanups.push(() => (Date.now = now));
    s = await make();
    expect(await whole(s)).toBeUndefined();
    expect((await disk(s)).of).toEqual([]);
  });

  it("one that fails: nothing runs and nothing is marked, the next use tries again, also after a crash", async () => {
    const make = await crossed();
    for (const at of ["commit", "reader"] as const) {
      const s = await make();
      const be = io(s) as unknown as Record<string, unknown>;
      be[at] = () => {
        throw new Error("disk");
      };
      await expect(read(s, "a", null)).rejects.toThrow("disk");
      await expect(s.applyPatch(update("a", [p1], bob))).rejects.toThrow("disk");
      delete be[at];
      expect(await disk(s)).toEqual({ marked: false, of: ["a", "b"] });
      if (at === "commit") await s.close();
      else expect([await read(s, "a", null), await read(s, "b", null)]).toEqual([[], ["public 2"]]);
    }
    expect(await disk(await make())).toEqual({ marked: true, of: ["b"] });
  });

  it("the drop and the mark are one commit", async () => {
    const s = await (await crossed())();
    const made = watchCommits(s);
    await read(s, "b", null);
    expect(made).toHaveLength(1);
    expect([made[0]!.put!.map((r) => r.args.channel), made[0]!.drop, made[0]!.delete]).toEqual([["b"], [stored("a", VISITOR, [p1]).key], [{ table: "messages", id: p1._id }]]);
  });

  it("clear() needs no sweep, and takes the mark along", async () => {
    const make = await crossed();
    const s = await make();
    (io(s) as { reader: unknown }).reader = () => {
      throw new Error("disk");
    };
    await s.clear();
    expect(await disk(s)).toEqual({ marked: false, of: [] });
    // The next value brings it back.
    await s.applyPatch(update("a", [p1], null));
    expect(await disk(s)).toEqual({ marked: true, of: ["a"] });
    // The same once this one has seen the mark.
    await s.clear();
    expect(await disk(s)).toEqual({ marked: false, of: [] });
    await s.applyPatch(update("a", [p1], null));
    expect(await disk(s)).toEqual({ marked: true, of: ["a"] });
  });

  it("a store of this version has its mark from its first value on: a visitor's older page stays as it was", async () => {
    const make = await older([], []);
    const s = await make();
    await s.applyPatch(update("a", [p1], null));
    expect(await disk(s)).toEqual({ marked: true, of: ["a"] });
    // (Its row moved with another value of the visitor's: no reason to drop it.)
    await s.applyPatch({ ...update("a", [{ ...p1, body: "public 1, edited" }], null, 2), fn: "messages:latest", args: { channel: "a", n: 5 }, argsJson: stableStringify({ channel: "a", n: 5 }) });
    await s.close();
    const again = await make();
    const made = watchCommits(again);
    expect(await read(again, "a", null)).toEqual(["public 1, edited"]);
    expect(made).toEqual([]);
  });

  it("what an older version writes after a downgrade is swept again: to it the mark is past any retention", async () => {
    const make = await crossed();
    const s = await make();
    await read(s, "a", null);
    // (What it writes has no `rules`.)
    await io(s).commit(SHARD, { put: [stored("a", VISITOR, [p1])], upsert: [{ table: "messages", doc: hers }] });
    await s.close();
    const again = await make();
    expect([await read(again, "a", null), await read(again, "b", null)]).toEqual([[], ["public 2"]]);
  });

  it("a tab of an older version that stayed open, whatever its clock says: what it stores later is looked at too, and never resumed from", async () => {
    const secret = row(3, "ana's page", "b");
    for (const later of [-86_400_000, 0, 86_400_000]) {
      const make = await older([], []);
      let s = await make();
      await s.setIdentity(ana);
      await s.applyPatch(update("a", [p1], ana));
      await s.applyPatch(update("v", [], null));
      await s.applyPatch(update("w", [row(4, "public 4", "w")], null));
      await s.applyPatch({ ...update("x", [], null), identity: undefined, ownerUnknown: true } as never);
      const whole = async (channel: string, who: LocalIdentity | null) => {
        const r = await s.runQueryLocally(request(channel, who));
        return r && [(r.value as Row[]).map((d) => d.body), r.ik];
      };
      expect(await whole("a", ana)).toEqual([["public 1"], "k"]);
      const updatedAt = Date.now() + later;
      const { queries, lazy } = await io(s).open();
      const mine = (lazy?.includes(SHARD) ? (await io(s).openShard!(SHARD)).queries : queries).find((r) => r.args.channel === "a")!;
      expect(mine.rules).toBe(1);
      // Her page as a visitor's; and one more change of her own record, with another one's tag.
      await io(s).commit(SHARD, {
        put: [stored("b", VISITOR, [secret], { updatedAt })],
        // (A row of a visitor's page of this version has what she got by now.)
        upsert: [secret, row(4, "ana's 4", "w")].map((doc) => ({ table: "messages", doc })),
        append: [{ key: mine.key, seq: 1, diff: { remove: [], upsert: [] }, version: 2, epoch: "E", ik: "bob's tag", owner: ownerKey(ana), updatedAt, add: [], remove: [], ...(mine.fp ? { fp: mine.fp } : {}) }],
      });
      await s.close();
      s = await make();
      expect([later, (await read(s, "b", null)) ?? [], (await read(s, "w", null)) ?? []]).toEqual([later, [], []]);
      // (Of this version's own nothing else goes: neither a visitor's page, nor what does not say whose it is.)
      expect([later, await disk(s), await whole("a", ana)]).toEqual([later, { marked: true, of: ["a", "v", "x"] }, [["public 1"], undefined]]);
      await s.close();
    }
  });

  it("a store of 0.12.3, whose mark compared times: looked through once more, and the mark goes", async () => {
    for (const rows of [[hers, p2], [p1, p2]]) {
      const make = await older([MARK, stored("a", VISITOR, [p1]), stored("b", VISITOR, [p2])], rows);
      const s = await make();
      expect(await read(s, "b", null)).toEqual(["public 2"]);
      expect(await disk(s)).toEqual({ marked: true, of: rows[0] === hers ? ["b"] : ["a", "b"] });
      await s.close();
      const again = await make();
      const made = watchCommits(again);
      expect(await read(again, "b", null)).toEqual(["public 2"]);
      expect(made).toEqual([]);
    }
    // The mark alone, too.
    const s = await (await older([MARK], []))();
    expect(await read(s, "a", null) ?? []).toEqual([]);
    expect(await disk(s)).toEqual({ marked: false, of: [] });
  });
});

it("a SQLite shard left with its mark alone is deleted, as an empty one is", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ember-sweep-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const removed: string[] = [];
  const s = sqliteStorage({ schema, queries: offlineQueries, open: (n) => createNodeSqliteDriver(join(dir, `${n}.db`)), remove: (n) => void removed.push(n) });
  cleanups.push(() => s.close());
  await s.applyPatch(update("a", [row(1, "public 1", "a")], null));
  await s.clear();
  expect(removed).toHaveLength(1);
});

describe("a store that 0.12.2 wrote where it had happened (expo-sqlite)", () => {
  // `crossed` in test/fixtures/store-0.12.2.json, made with the code of that version: a visitor's pages a, b and c, and
  // bob's d. Then ana got a row of a and one of d with what is hers in it, which left her page again. A page of
  // hers, e, was stored as a visitor's (refused until she signed in).
  const fixture = JSON.parse(readFileSync(new URL("./fixtures/store-0.12.2.json", import.meta.url), "utf8")) as Record<"crossed" | "later", Record<string, string>>;
  const at = async (files: Record<string, string>, who: LocalIdentity | null) => {
    const dir = mkdtempSync(join(tmpdir(), "ember-0122-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    for (const [name, data] of Object.entries(files)) writeFileSync(join(dir, name), gunzipSync(Buffer.from(data, "base64")));
    const s = expoSqliteStorage({ schema, queries: offlineQueries, name: "app", openDatabaseSync: (n) => new NodeExpoDatabase(join(dir, n)) });
    cleanups.push(() => s.close());
    await s.load();
    if (who) await s.setIdentity(who);
    return s;
  };
  const { crossed, later } = fixture;
  it.each([["a visitor", null], ["bob", bob], ["ana", ana]] as const)("%s reads nothing of hers", async (_, who) => {
    const s = await at(crossed, who);
    for (const channel of ["a", "b", "c", "d", "e"]) expect([channel, (await read(s, channel, who)) ?? []]).toEqual([channel, []]);
  });

  // `later`: made with that version's client too. A visitor's pages a and b; then a refuses ana, who opens c, is allowed
  // a, and signs out. What she got of a is kept as a visitor's, with a visitor's tag and the very rows it had.
  it.each([["a visitor", null, []], ["bob", bob, []], ["ana", ana, ["ana's 3"]]] as const)("%s, where a public query had refused her and allowed her later", async (_, who, c) => {
    const s = await at(later, who);
    expect([(await read(s, "a", who)) ?? [], (await read(s, "b", who)) ?? [], (await read(s, "c", who)) ?? []]).toEqual([[], [], c]);
  });
});
