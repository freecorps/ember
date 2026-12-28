// A new leader tab and the calls of a tab that follows, whichever way their messages cross (remote.ts, "Whom a
// call is for"). Every tab reads one line of messages, in the order they were posted, as from a
// BroadcastChannel, and a step of a test is one message read by one tab: a leader may read what was posted before it led.
import { describe, expect, it } from "vitest";
import { MemoryPendingStorage, stableStringify, type PendingMutationRecord, type QueryUpdate } from "@freecorps/ember-client";
import { valueFingerprint, type SavedNotice } from "../src/backend.ts";
import { RemoteStorage, serveStorage, type Endpoint, type ServableStorage, type Served } from "../src/remote.ts";

type Wire = { k: string; id: number; from: string; to: string; op: string; a: any[]; l?: string; v?: any; e?: { code?: string }; m?: Wire[] };
const flat = (m: Wire): Wire[] => (m.k === "batch" ? m.m!.flatMap(flat) : [m]);
/** Runs what waits for no message: the walks take some 100,000 of these, and a turn of the event loop is slower. */
const turn = async () => {
  for (let i = 0; i < 40; i++) await null;
};

class Tab implements Endpoint {
  readonly inbox: Wire[] = [];
  private readonly listeners = new Set<(e: { data: unknown }) => void>();
  constructor(
    private readonly tabs: Tab[],
    private readonly post: (m: Wire) => Wire,
  ) {
    tabs.push(this);
  }
  postMessage(m: unknown) {
    const sent = this.post(structuredClone(m) as Wire);
    for (const t of this.tabs) if (t !== this) t.inbox.push(structuredClone(sent));
  }
  addEventListener(_: "message", l: (e: { data: unknown }) => void) {
    this.listeners.add(l);
  }
  removeEventListener(_: "message", l: (e: { data: unknown }) => void) {
    this.listeners.delete(l);
  }
  read() {
    const m = this.inbox.shift();
    if (m) for (const l of [...this.listeners]) l({ data: m });
    return m;
  }
}

/** What the tabs' storage holds: one disk, whoever leads. */
const disk = () => ({ values: new Map<string, { version: number; value: unknown }>(), pending: new Map<string, PendingMutationRecord>(), clientId: null as string | null, identity: null as unknown });
type Disk = ReturnType<typeof disk>;
const doc = (i: number, by = 0) => ({ _id: `id${i}`, _creationTime: i, by, body: "x".repeat(60) });
const KINDS = ["patch", "put", "remove", "has", "read", "clientId", "identity", "clear", "flush", "watch", "unwatch"] as const;
type Kind = (typeof KINDS)[number];

/**
 * `notices`: the storage says what it made durable. `old`: who is of a version from before servers had names: the tab that
 * follows, every leader, or every other one (a deploy). Such a side says no name, and reads none.
 */
type Options = { notices?: boolean; old?: "caller" | "leaders" | "some leaders" };
function world(o: Options = {}) {
  const old = (leader: number) => o.old === "leaders" || (o.old === "some leaders" && leader % 2 === 1);
  const tabs: Tab[] = [];
  const faults: string[] = [];
  const store = disk();
  /** What the calls leave on a disk, one after the other. */
  const expected = disk();
  const settled = new Map<number, string>();
  const given = new Map<number, unknown>();
  /** A call by what a leader sees of it; and by its request. */
  const byTag = new Map<string, number>();
  const byRequest = new Map<number, number>();
  const seen = { crossed: 0, applied: 0, changes: 0, away: 0 };
  let made = 0;
  const tagOf = (op: string, a: any[]) => (op === "applyPatch" || op === "applyDiff" ? `patch ${a[0].version}` : op === "putPending" ? `put ${a[0].mid}` : op === "watch" ? "" : `${op} ${JSON.stringify(a[0] ?? null)}`);

  /** The leader whose announcement the caller took last (1, 2, ...): with its next request it sends all again, to that one. */
  let told = 0;
  let first = 0;
  const starts = new Map<number, number>();
  const follower = new Tab(tabs, (m) => {
    for (const x of flat(m)) {
      if (x.k !== "req") continue;
      const n = byTag.get(tagOf(x.op, x.a));
      if (n !== undefined) byRequest.set(x.id, n);
      if (told) starts.set((first = x.id), told);
      told = 0;
      if (o.old === "caller") delete x.l;
    }
    return m;
  });
  const remote = new RemoteStorage(follower, { to: "leader" });

  // -------------------------------------------------------------------------------------------------- leaders
  const seats = [0, 1, 2].map(() => ({ leader: 0, last: undefined as number | undefined, refused: undefined as number | undefined, tab: undefined as unknown as Tab }));
  for (const seat of seats)
    seat.tab = new Tab(tabs, (m) => {
      for (const x of flat(m)) if (x.k === "res" && x.e?.code === "ember_offline_base") seat.refused = byRequest.get(x.id);
      if (old(seat.leader))
        for (const x of flat(m)) {
          if (x.k === "leader") delete x.l;
          if (x.k === "res" && x.v?.server) delete x.v.server;
        }
      return m;
    });
  /** Answers that the storage still owes, the oldest first, and may owe for ever once its leader went. */
  let owed: Array<() => void> = [];
  let late = false;
  let served: Served | undefined;
  let at = 0;

  const serve = (seat: (typeof seats)[number]): ServableStorage => {
    /**
     * Applied by a leader: nothing before what replaces a diff that it refused, and each call once and in the caller's
     * order, all of it from after the caller heard of it (or went away, and does not know who leads).
     */
    const applied = (tag: string) => {
      const n = byTag.get(tag);
      if (n === undefined) return void faults.push(`ran what nobody called: ${tag}`);
      seen.applied++;
      if (seat.refused !== undefined && n > seat.refused && !settled.has(seat.refused)) faults.push(`call ${n} ran before the refused ${seat.refused} came again`);
      seat.refused = undefined;
      if (seat.last === undefined) {
        if (!o.old && !seen.away) faults.push(`call ${n} ran before its caller had heard of the leader`);
        return;
      }
      if (n <= seat.last) faults.push(`call ${n} ran after ${seat.last}`);
      seat.last = n;
    };
    const answer = <T>(v: T): Promise<T> => (late || owed.length ? new Promise((r) => owed.push(() => r(v))) : Promise.resolve(v));
    const listeners = new Set<(n: SavedNotice) => void>();
    const notice = (n: SavedNotice) => o.notices && listeners.forEach((l) => l(n));
    return {
      load: () => answer({ identity: null }),
      applyPatch: (u) => {
        applied(`patch ${u.version}`);
        if (stableStringify(u.value as never) !== stableStringify(given.get(u.version!) as never)) faults.push(`patch ${u.version} ran with another value`);
        write(store, u);
        notice({ put: [[`${u.shard}\u0000${u.fn}\u0000${u.argsJson}`, u.version!, u.epoch ?? null, null, valueFingerprint(u.value), Infinity]], drop: [] });
        return answer(undefined);
      },
      runQueryLocally: (r) => {
        applied(`runQueryLocally ${JSON.stringify(r)}`);
        return answer({ value: 1, source: "local" as const });
      },
      setIdentity: (i) => {
        applied(`setIdentity ${JSON.stringify(i)}`);
        store.identity = i;
        return answer(undefined);
      },
      watchQueryLocally: (_r, on) => (on({ value: 1, source: "local" }), () => {}),
      flush: () => answer(undefined),
      clear: () => {
        const keys = [...store.values.keys()];
        store.values.clear();
        notice({ put: [], drop: keys });
        return answer(undefined);
      },
      onSaved: (l) => (listeners.add(l), () => listeners.delete(l)),
      persistPending: Object.assign(new MemoryPendingStorage(), {
        setClientId: (id: string) => (applied(`setClientId ${JSON.stringify(id)}`), (store.clientId = id), answer(undefined)),
        put: (r: PendingMutationRecord) => (applied(`put ${r.mid}`), store.pending.set(r.mid, r), answer(undefined)),
        remove: (mid: string) => (applied(`removePending ${JSON.stringify(mid)}`), store.pending.delete(mid), answer(undefined)),
        has: (mids: string[]) => (applied(`hasPending ${JSON.stringify(mids)}`), answer(mids.filter((m) => store.pending.has(m)))),
      }),
    };
  };
  function write(d: Disk, u: QueryUpdate) {
    const key = u.argsJson;
    if ((d.values.get(key)?.version ?? 0) < u.version!) d.values.set(key, { version: u.version!, value: u.value });
  }
  const w = {
    faults,
    seen,
    settled,
    follower,
    remote,
    store,
    expected,
    leader: () => seats[at]!.tab,
    tabs,
    /** The storage answers when `answers` lets it. */
    slow: (on: boolean) => void (late = on),
    answers: () => void owed.splice(0).forEach((f) => f()),
    /** The leader goes, and the next tab leads: it reads on in its line where it was. */
    change() {
      w.go();
      at = (at + 1) % seats.length;
      const seat = seats[at]!;
      seat.leader = ++seen.changes;
      seat.last = undefined;
      seat.refused = undefined;
      served = serveStorage(serve(seat), seat.tab, { address: "leader" });
      served.announce(String(seat.leader));
    },
    /** The leader has no base of this tab any more: it refuses the next diff, and this tab hears it. */
    forget() {
      if (seats[at]!.refused === undefined) served?.dropPeer(remote.id);
    },
    /** The leader reads and answers all, and so does this tab; the others' lines stay as they are. */
    async even() {
      late = false;
      await turn();
      for (let i = 0; i < 5_000 && (seats[at]!.tab.inbox.length || follower.inbox.length || owed.length); i++) {
        w.answers();
        w.read(seats[at]!.tab.inbox.length ? seats[at]!.tab : follower);
        await turn();
      }
    },
    go() {
      served?.stop();
      served = undefined;
      owed = [];
    },
    /** This tab's page was in a cache: what was said meanwhile is lost to it, and it sends all again to whoever leads. */
    away() {
      seen.away++;
      follower.inbox.length = 0;
      told = served ? seats[at]!.leader : 0;
      remote.setLocal(null);
    },
    read(t: Tab) {
      const m = t.inbox[0];
      if (!m) return;
      if (t === follower && m.k === "leader") told = Number(m.from);
      const seat = seats[at]!;
      if (t === seat.tab && served) {
        if (flat(m).some((x) => x.k === "req" && starts.get(x.id) === seat.leader)) seat.last = 0;
        for (const x of flat(m)) {
          if (old(seat.leader)) delete x.l;
          // A diff against what another leader has.
          if (x.op === "applyDiff" && seat.last === undefined) seen.crossed++;
        }
      }
      t.read();
    },
    /** Reads everything there is, oldest answers included. */
    async quiet() {
      late = false;
      for (let i = 0; i < 5_000; i++) {
        w.answers();
        const t = tabs.find((x) => x.inbox.length);
        if (t) w.read(t);
        await turn();
        if (!t && !owed.length && !tabs.some((x) => x.inbox.length)) return;
      }
      throw new Error("the tabs never stop");
    },
    values: new Map<string, ReturnType<typeof doc>[]>(),
    mids: [] as string[],
    watches: [] as Array<() => void>,
    call(kind: Kind, q = 0): void {
      const n = ++made;
      const told = (p: unknown) => void Promise.resolve(p).then(() => settled.set(n, "ok"), (e) => settled.set(n, String(e)));
      const tag = (t: string) => void byTag.set(t, n);
      if (kind === "patch") {
        const args = { q };
        const key = stableStringify(args);
        const before = w.values.get(key) ?? Array.from({ length: 20 }, (_, i) => doc(i));
        const value = before.map((d, i) => (i === n % 20 ? doc(i, n) : d));
        w.values.set(key, value);
        given.set(n, value);
        tag(`patch ${n}`);
        const u: QueryUpdate = { shard: "s", fn: "messages:list", args, argsJson: key, value, version: n, epoch: "E" };
        write(expected, u);
        told(remote.applyPatch(u));
      } else if (kind === "put") {
        const r = { mid: `m${n}`, shard: "s", fn: "messages:send", args: {}, createdAt: n } as unknown as PendingMutationRecord;
        tag(`put ${r.mid}`);
        w.mids.push(r.mid);
        expected.pending.set(r.mid, r);
        told(remote.persistPending.put(r));
      } else if (kind === "remove") {
        const mid = w.mids.shift() ?? `none${n}`;
        tag(`removePending ${JSON.stringify(mid)}`);
        expected.pending.delete(mid);
        told(remote.persistPending.remove(mid));
      } else if (kind === "has") {
        tag(`hasPending ${JSON.stringify([`h${n}`])}`);
        told(remote.persistPending.has!([`h${n}`]));
      } else if (kind === "read") {
        const r = { shard: "s", fn: "messages:list", args: { n }, argsJson: stableStringify({ n }), identity: null };
        tag(`runQueryLocally ${JSON.stringify(r)}`);
        told(remote.runQueryLocally(r));
      } else if (kind === "clientId") {
        tag(`setClientId ${JSON.stringify(`c${n}`)}`);
        expected.clientId = `c${n}`;
        told(remote.persistPending.setClientId(`c${n}`));
      } else if (kind === "identity") {
        expected.identity = { subject: `u${n}` };
        tag(`setIdentity ${JSON.stringify(expected.identity)}`);
        told(remote.setIdentity({ subject: `u${n}` }));
      } else if (kind === "clear") {
        expected.values.clear();
        told(remote.clear());
      } else if (kind === "flush") told(remote.flush());
      else if (kind === "watch") {
        // Settled once it gets a result.
        told(new Promise<void>((r) => w.watches.push(remote.watchQueryLocally({ shard: "s", fn: "messages:list", args: {}, argsJson: "{}", identity: null }, () => r()))));
        // (One that is stopped before it had one: nothing waits for it.)
        const off = w.watches.pop()!;
        w.watches.push(() => (off(), settled.has(n) || settled.set(n, "stopped")));
      } else {
        w.watches.shift()?.();
        settled.set(n, "ok");
      }
    },
    /** Calls that never got an answer. */
    open: () => Array.from({ length: made }, (_, i) => i + 1).filter((n) => !settled.has(n)),
    refusals: () => [...settled].filter(([, r]) => r !== "ok" && r !== "stopped"),
  };
  return w;
}

/** A follower with a leader that has a value of `queries` queries: the next ones go as diffs. */
async function following(o: Options = {}, queries = 1) {
  const w = world(o);
  w.change();
  await w.quiet();
  await Promise.all([w.remote.load(), w.quiet()]);
  for (let q = 0; q < queries; q++) w.call("patch", q);
  await w.quiet();
  expect(w.open()).toEqual([]);
  return w;
}
type World = ReturnType<typeof world>;
const allIsWell = (w: World) => {
  expect(w.faults).toEqual([]);
  expect(w.open()).toEqual([]);
  expect(w.refusals()).toEqual([]);
  expect(w.store).toEqual(w.expected);
};

describe("a changed value that crosses the next leader's announcement", () => {
  for (const kind of KINDS)
    it(`the calls after it are answered: ${kind}, made before the announcement is read, and after`, async () => {
      const w = await following({}, 2);
      w.call("put");
      w.call("watch");
      await w.quiet();
      w.change();
      // The leader is there and has said so; this tab has not read it.
      w.call("patch");
      w.call(kind);
      await turn();
      w.call(kind, 1);
      await w.quiet();
      expect(w.seen.crossed).toBeGreaterThan(0);
      w.call(kind);
      w.call("patch");
      await w.quiet();
      allIsWell(w);
    });

  it("two leaders in a row, each crossed", async () => {
    const w = await following();
    for (let i = 0; i < 2; i++) {
      w.change();
      w.call("patch");
      w.call("put");
      await turn();
      // The leader reads both before this tab reads anything.
      while (w.leader().inbox.length) w.read(w.leader());
      await turn();
      expect(w.seen.crossed).toBeGreaterThan(i);
      // (The second announcement comes with the first one's calls sent again, and not answered.)
      if (i === 0) while (w.follower.inbox.length) w.read(w.follower);
      await turn();
    }
    await w.quiet();
    allIsWell(w);
  });

  it("the leader before answered it, and the next one reads it too: nothing is without an answer then, and what comes later has one", async () => {
    const w = await following();
    w.call("patch");
    await turn();
    // Read and answered by the leader that goes; still in the line of the next one.
    while (w.leader().inbox.length) w.read(w.leader());
    await turn();
    w.change();
    while (w.follower.inbox.length) w.read(w.follower);
    await turn();
    expect(w.open()).toEqual([]);
    while (w.leader().inbox.length) w.read(w.leader());
    await turn();
    expect(w.seen.crossed).toBe(1);
    w.call("put");
    w.call("patch");
    await w.quiet();
    allIsWell(w);
  });

  it("the leader before answered a clear, and the next one finds in its line what was stored before it: it stays away", async () => {
    const w = await following();
    w.call("patch", 1); // (whole: this query's first)
    w.call("patch");
    w.call("clear");
    await w.even();
    expect([w.open(), w.store.values.size]).toEqual([[], 0]);
    w.change();
    await w.quiet();
    w.call("put");
    await w.quiet();
    allIsWell(w);
  });

  it("the page comes back from a cache and never hears of the new leader: that one runs its calls", async () => {
    const w = await following();
    w.call("patch");
    w.change();
    w.away();
    w.call("patch");
    w.call("put");
    await w.quiet();
    allIsWell(w);
    // Nor does it when it heard of nobody, and another one comes.
    w.call("patch");
    w.change();
    w.call("patch");
    await turn();
    while (w.leader().inbox.length) w.read(w.leader());
    w.call("read");
    await w.quiet();
    allIsWell(w);
  });

  it("the leader before was of an older version: a watch that was stopped behind the refused value is not kept by this one", async () => {
    const watched = { shard: "s", fn: "messages:list", args: {}, argsJson: "{}", identity: null };
    const tabs: Tab[] = [];
    const [one, two, tab] = [0, 1, 2].map((i) => new Tab(tabs, (m) => (i === 0 && flat(m).forEach((x) => delete x.v?.server), m))) as [Tab, Tab, Tab];
    const settle = async () => {
      for (let t: Tab | undefined = tab; t; t = tabs.find((x) => x.inbox.length)) {
        t.read();
        await turn();
      }
    };
    let live = 0;
    const s = (): ServableStorage => ({ load: async () => ({ identity: null }), applyPatch: async () => {}, runQueryLocally: async () => undefined, persistPending: new MemoryPendingStorage(), watchQueryLocally: () => (live++, () => void live--) });
    const first = serveStorage(s(), one, { address: "leader" });
    const remote = new RemoteStorage(tab, { to: "leader" });
    const patch = (version: number, value: unknown) => void remote.applyPatch({ shard: "s", fn: "f", args: {}, argsJson: "{}", value, version, epoch: "E" });
    const v1 = Array.from({ length: 20 }, (_, i) => doc(i));
    void remote.load();
    await settle();
    patch(1, v1);
    await settle();
    first.stop();
    const second = serveStorage(s(), two, { address: "leader" });
    second.announce("tab-2");
    const off = remote.watchQueryLocally(watched, () => {});
    await turn();
    patch(2, [doc(0, 1), ...v1.slice(1)]);
    off();
    await turn();
    // The leader watches, refuses the value, and holds the end of the watch.
    while (two.inbox.length) two.read();
    expect(live).toBe(1);
    await settle();
    expect(live).toBe(0);
    remote.close();
  });
});

/** A number from 0 to n - 1, the same ones for a seed. */
const dice = (seed: number) => {
  let s = seed * 2_654_435_761;
  return (n: number) => {
    s = (Math.imul(s ^ (s >>> 15), 1_103_515_245) + 12_345) >>> 0;
    return (s >>> 8) % n;
  };
};
async function walk(seed: number, o: Options & { away?: boolean } = {}) {
  const d = dice(seed);
  const w = await following({ ...o, notices: d(2) === 0 }, 2);
  for (let i = 0; i < 60; i++) {
    const what = d(100);
    if (what < 35) {
      w.call(d(2) ? "patch" : KINDS[d(KINDS.length)]!, d(3));
      // Else in one task with the next step: calls in one message.
      if (d(3) === 0) continue;
    } else if (what < 80) {
      const waiting = w.tabs.filter((t) => t.inbox.length);
      if (waiting.length) w.read(waiting[d(waiting.length)]!);
    } else if (what < 84) w.answers();
    else if (what < 87) w.slow(d(2) === 0);
    else if (what < 89) w.forget();
    else if (what < 91) await w.even();
    else if (what < 97) w.change();
    else if (what < 98) o.away && w.away();
    else w.go(); // (nobody leads for a while)
    await turn();
  }
  // Whoever leads in the end, also where every call had its answer before.
  if (d(2)) await w.even();
  w.change();
  if (o.old === "some leaders" && w.seen.changes % 2) w.change();
  await w.quiet();
  w.call("patch");
  w.call("put");
  await w.quiet();
  return w;
}

describe("walks over the orders of the messages", () => {
  const seeds = (n: number) => Array.from({ length: n }, (_, i) => i + 1);
  const said = (w: World) => ({ faults: w.faults, open: w.open(), refusals: w.refusals() });
  const WELL = { faults: [], open: [], refusals: [] };

  it("every call is answered, in order, with its own value, by a leader that its caller knows, and the storage ends as the calls say", async () => {
    let crossed = 0;
    for (const seed of seeds(400)) {
      const w = await walk(seed);
      expect({ seed, ...said(w) }).toEqual({ seed, ...WELL });
      expect(w.store, `seed ${seed}`).toEqual(w.expected);
      if (w.seen.crossed) crossed++;
    }
    // They cross often, or this shows nothing.
    expect(crossed).toBeGreaterThan(100);
  });

  it.each<[string, Options & { away?: boolean }]>([
    ["pages that miss announcements in a cache", { away: true }],
    ["every other leader of an older version", { old: "some leaders" }],
  ])("%s: every call is answered, and in order", async (_, o) => {
    let crossed = 0;
    for (const seed of seeds(200)) {
      const w = await walk(seed, o);
      expect({ seed, ...said(w) }).toEqual({ seed, ...WELL });
      if (w.seen.crossed) crossed++;
    }
    expect(crossed).toBeGreaterThan(50);
  });

  it.each<["caller" | "leaders"]>([["caller"], ["leaders"]])("%s of an older version: nothing runs out of order, and calls stay open only behind a value that crossed", async (old) => {
    let open = 0;
    for (const seed of seeds(200)) {
      const w = await walk(seed, { old });
      expect({ seed, ...said(w) }).toEqual({ seed, ...WELL, open: w.open() });
      if (!w.open().length) continue;
      open++;
      expect(w.seen.crossed, `seed ${seed}`).toBeGreaterThan(0);
    }
    // (As between any two tabs before servers had names.)
    expect(open).toBeGreaterThan(0);
  });
});
