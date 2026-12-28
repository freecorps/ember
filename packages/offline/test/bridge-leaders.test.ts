// A new leader tab and the calls of a tab that follows, whichever way their messages cross (remote.ts, "Whom a
// call is for"). Every tab reads one line of messages, in the order they were posted, as from a
// BroadcastChannel, and a step of a test is one message read by one tab: a leader may read what was posted before it led.
import { describe, expect, it } from "vitest";
import { MemoryPendingStorage, stableStringify, type PendingMutationRecord, type QueryUpdate } from "@freecorps/ember-client";
import { valueFingerprint, type SavedNotice } from "../src/backend.ts";
import { RemoteStorage, serveStorage, type Endpoint, type ServableStorage, type Served } from "../src/remote.ts";

/** In place of an older caller's `bye`, which it does not say. */
const SILENT = "(says nothing)";
type Wire = { k: string; id: number; from: string; to: string; op: string; a: any[]; l?: string; r?: any; v?: any; e?: { code?: string }; m?: Wire[] };
const flat = (m: Wire): Wire[] => (m.k === "batch" ? m.m!.flatMap(flat) : [m]);
/** Runs what waits for no message: the walks take some 100,000 of these, and a turn of the event loop is slower. */
const turn = async () => {
  for (let i = 0; i < 40; i++) await null;
};

class Tab implements Endpoint {
  readonly inbox: Wire[] = [];
  /** Who posted what is in the line. */
  readonly by = new WeakMap<Wire, Tab>();
  private readonly listeners = new Set<(e: { data: unknown }) => void>();
  constructor(
    private readonly tabs: Tab[],
    private readonly post: (m: Wire) => Wire,
  ) {
    tabs.push(this);
  }
  postMessage(m: unknown) {
    const sent = this.post(structuredClone(m) as Wire);
    for (const t of this.tabs) {
      if (t === this) continue;
      const m = structuredClone(sent);
      t.by.set(m, this);
      t.inbox.push(m);
    }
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
const KINDS = ["patch", "put", "remove", "has", "read", "clientId", "identity", "clear", "flush", "load", "watch", "unwatch"] as const;
type Kind = (typeof KINDS)[number];

/**
 * `notices`: the storage says what it made durable. `old`: who is of a version from before servers had names: the tab that
 * follows, every leader, or every other one (a deploy). Such a side says no name, and reads none; such a caller says no `bye`.
 * `early`: the tab that follows opened after the leader had said so, and calls before its `load` is answered. `away`: its page
 * is in a cache now and then. `misses`: it misses what was said without knowing (a Worker has no page events): only the
 * announcements, or all. `anyOrder`: only what one tab posts is read in its order.
 */
type Options = { notices?: boolean; old?: "caller" | "leaders" | "some leaders"; early?: boolean; away?: boolean; misses?: "announcements" | "all"; anyOrder?: boolean };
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
  const seen = { crossed: 0, applied: 0, changes: 0, answersMissed: 0, misdirected: 0, watches: 0 };
  let made = 0;
  const tagOf = (op: string, a: any[]) => (op === "applyPatch" || op === "applyDiff" ? `patch ${a[0].version}` : op === "putPending" ? `put ${a[0].mid}` : op === "watch" ? "" : `${op} ${JSON.stringify(a[0] ?? null)}`);

  const follower = new Tab(tabs, (m) => {
    for (const x of flat(m)) {
      if (x.k === "bye" && o.old === "caller") x.k = SILENT;
      if (x.k !== "req") continue;
      const n = byTag.get(tagOf(x.op, x.a));
      if (n !== undefined) byRequest.set(x.id, n);
      if (o.old === "caller") delete x.l;
    }
    return m;
  });
  const remote = new RemoteStorage(follower, { to: "leader" });

  // -------------------------------------------------------------------------------------------------- leaders
  const seats = [0, 1, 2].map(() => ({ leader: 0, last: 0, heard: false, forgot: false, name: undefined as string | undefined, again: undefined as number | undefined, refused: undefined as number | undefined, tab: undefined as unknown as Tab }));
  for (const seat of seats)
    seat.tab = new Tab(tabs, (m) => {
      for (const x of flat(m)) {
        if (x.e?.code === "ember_offline_base") seat.refused = byRequest.get(x.id);
        if (x.e?.code === "ember_offline_server") seen.misdirected++;
        if (x.k === "leader") seat.name = x.l;
      }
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
     * Applied by a leader: nothing before what replaces a diff that it refused; nothing that changes something for a caller
     * that has not said whom it knows; and each call once and in the caller's order. (Not so beside an older version.)
     */
    const applied = (tag: string, changes = true) => {
      const n = byTag.get(tag);
      if (n === undefined) return void faults.push(`ran what nobody called: ${tag}`);
      seen.applied++;
      w.ran.push(tag.split(" ")[0]!);
      if (seat.refused !== undefined && n > seat.refused && !settled.has(seat.refused)) faults.push(`call ${n} ran before the refused ${seat.refused} came again`);
      seat.refused = undefined;
      if (changes && !seat.heard && !o.old) faults.push(`call ${n} ran for a caller that does not know this leader`);
      // (A leader that runs an old line again has the value that another one refused, and then gets it once more.)
      if (n === seat.again && o.old) return;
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
        applied(`runQueryLocally ${JSON.stringify(r)}`, false);
        return answer({ value: 1, source: "local" as const });
      },
      setIdentity: (i) => {
        applied(`setIdentity ${JSON.stringify(i)}`);
        store.identity = i;
        return answer(undefined);
      },
      watchQueryLocally: (_r, on) => (seen.watches++, on({ value: 1, source: "local" }), () => void seen.watches--),
      flush: () => answer(undefined),
      clear: () => {
        w.ran.push("clear");
        const keys = [...store.values.keys()];
        store.values.clear();
        notice({ put: [], drop: keys });
        return answer(undefined);
      },
      close: () => (w.closes.push([...w.ran]), answer(undefined)),
      onSaved: (l) => (listeners.add(l), () => listeners.delete(l)),
      persistPending: Object.assign(new MemoryPendingStorage(), {
        setClientId: (id: string) => (applied(`setClientId ${JSON.stringify(id)}`), (store.clientId = id), answer(undefined)),
        put: (r: PendingMutationRecord) => (applied(`put ${r.mid}`), store.pending.set(r.mid, r), answer(undefined)),
        remove: (mid: string) => (applied(`removePending ${JSON.stringify(mid)}`), store.pending.delete(mid), answer(undefined)),
        has: (mids: string[]) => (applied(`hasPending ${JSON.stringify(mids)}`, false), answer(mids.filter((m) => store.pending.has(m)))),
      }),
    };
  };
  function write(d: Disk, u: QueryUpdate) {
    const key = u.argsJson;
    if ((d.values.get(key)?.version ?? 0) < u.version!) d.values.set(key, { version: u.version!, value: u.value });
  }
  const w = {
    /** Which tab's message is read first, where the order is not one. */
    pick: (_n: number) => 0,
    faults,
    seen,
    settled,
    /** What the leader ran since the caller sent all again, in order. */
    ran: [] as string[],
    /** What of that had run when a leader was told to close the storage, each time. */
    closes: [] as string[][],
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
      seat.last = 0;
      seat.heard = seat.forgot = false;
      seat.refused = undefined;
      served = serveStorage(serve(seat), seat.tab, { address: "leader" });
      served.announce(String(seat.leader));
    },
    /** The leader has no base of this tab any more (it keeps some of each): it refuses the next diff. */
    forget: () => void (seats[at]!.forgot = true),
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
      w.miss();
      remote.setLocal(null);
    },
    /** What was said to this tab, or only the announcements, is lost to it, and it does not know. */
    miss(only?: "announcements") {
      for (const m of follower.inbox.splice(0)) {
        if (only && m.k !== "leader") follower.inbox.push(m);
        else for (const x of flat(m)) if (x.k === "res" && !settled.has(byRequest.get(x.id) ?? 0)) seen.answersMissed++;
      }
    },
    leads: () => served !== undefined,
    read(t: Tab) {
      if (o.anyOrder && t.inbox.length) {
        const from = [...new Set(t.inbox.map((x) => t.by.get(x)))];
        const next = from[w.pick(from.length)];
        const i = t.inbox.findIndex((x) => t.by.get(x) === next);
        t.inbox.unshift(...t.inbox.splice(i, 1));
      }
      const m = t.inbox[0];
      if (!m) return;
      const seat = seats[at]!;
      if (t === seat.tab && served) {
        for (const x of flat(m)) {
          // All that has no answer comes again from here on.
          if (x.k === "bye") seat.refused = undefined;
          if (x.k === "bye" || x.k === SILENT) [seat.last, w.ran] = [0, []];
          if (x.k === "req" && x.l && x.l === seat.name) seat.heard = true;
          if (x.op === "applyDiff" && seat.forgot) [x.a[2], seat.forgot] = [-1, false];
          if (x.r !== undefined) seat.again = byRequest.get(x.id);
          if (old(seat.leader)) delete x.l;
          // A diff against what another leader has.
          if (x.op === "applyDiff" && !seat.heard) seen.crossed++;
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
      else if (kind === "load") told(remote.load());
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
  // (Opened after that: `load` says who leads.)
  w.miss();
  if (o.early) return w;
  await Promise.all([w.remote.load(), w.quiet()]);
  for (let q = 0; q < queries; q++) w.call("patch", q);
  await w.quiet();
  expect(w.open()).toEqual([]);
  // `load` said whom the calls are for.
  expect(w.seen.misdirected).toBe(0);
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
    // The announcement said whom the next ones are for.
    w.seen.misdirected = 0;
    w.call("patch");
    w.call("put");
    await w.quiet();
    expect(w.seen.misdirected).toBe(0);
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

  it("the answer to a stored value was lost, and a clear after it was answered: the next leader does not get the value", async () => {
    const w = await following();
    w.call("patch");
    await turn();
    while (w.leader().inbox.length) w.read(w.leader());
    await turn();
    w.miss();
    expect([w.seen.answersMissed, w.open().length]).toEqual([1, 1]);
    w.call("clear");
    await turn();
    while (w.leader().inbox.length) w.read(w.leader());
    await turn();
    // Called after the clear, and not answered yet: it stays.
    w.call("patch", 1);
    w.read(w.follower);
    await turn();
    expect(w.open().length).toBe(1);
    w.change();
    await w.quiet();
    allIsWell(w);
    expect([...w.store.values.keys()]).toEqual([stableStringify({ q: 1 })]);
  });

  /** The answer to `older` was lost, the one to `newer` was not, and another tab leads: what that one runs for this tab. */
  const lostThenAnswered = async (older: Kind, newer: Kind) => {
    const w = await following();
    w.call(older);
    await turn();
    while (w.leader().inbox.length) w.read(w.leader());
    await turn();
    w.miss();
    expect([w.seen.answersMissed, w.open().length]).toEqual([1, 1]);
    w.call(newer);
    await w.even();
    const open = w.open().length;
    w.change();
    await w.quiet();
    allIsWell(w);
    return { open, ran: w.ran };
  };

  it.each<[Kind, Kind]>([
    ["identity", "identity"],
    ["clientId", "clientId"],
    ["put", "remove"],
    ["patch", "patch"],
    ["patch", "clear"],
  ])("the answer to a call was lost (%s), and a later one that replaces it was answered (%s): the next leader does not get it", async (older, newer) => {
    expect(await lostThenAnswered(older, newer)).toEqual({ open: 0, ran: [] });
  });

  it.each<[Kind, Kind, string]>([
    ["put", "patch", "put"],
    ["put", "put", "put"],
    ["put", "flush", "put"],
    ["identity", "clientId", "setIdentity"],
    ["clear", "put", "clear"],
  ])("the answer to a call was lost (%s), and a later one about something else was answered (%s): the next leader runs it", async (older, newer, ran) => {
    expect(await lostThenAnswered(older, newer)).toEqual({ open: 1, ran: [ran] });
  });

  it("the answer to a call was lost, and a later one that would replace it was refused: the next leader runs it", async () => {
    const sent: any[] = [];
    let hear!: (e: { data: unknown }) => void;
    const remote = new RemoteStorage({ postMessage: (m) => void sent.push(...flat(m as Wire)), addEventListener: (_t, l) => void (hear = l), removeEventListener: () => {} });
    const say = (m: object) => hear({ data: { ember: "offline/1", to: remote.id, ...m } });
    void remote.setIdentity({ subject: "ana" });
    const refused = expect(remote.setIdentity({ subject: "bia" })).rejects.toThrow("disk full");
    say({ k: "res", id: sent[1].id, ok: false, e: { name: "Error", message: "disk full" } });
    await refused;
    sent.length = 0;
    say({ k: "leader", from: "tab", f: [], l: "next" });
    expect(sent.filter((m) => m.k === "req").map((m) => [m.op, m.a])).toEqual([["setIdentity", [{ subject: "ana" }]]]);
  });

  it("the answer to a clear was lost, and a value after it was answered: the next leader clears again", async () => {
    const w = await following();
    w.call("clear");
    await turn();
    while (w.leader().inbox.length) w.read(w.leader());
    await turn();
    w.miss();
    w.call("patch");
    await w.even();
    w.change();
    await w.quiet();
    expect([w.ran, w.open(), w.store.values.size]).toEqual([["clear"], [], 0]);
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

  it("a value refused, and the page in a cache before it hears of that: what was held behind it runs, and a watch stopped there is not kept", async () => {
    const w = await following();
    w.call("watch");
    await w.quiet();
    expect(w.seen.watches).toBe(1);
    w.forget();
    w.call("patch");
    w.call("put");
    w.call("unwatch");
    await turn();
    while (w.leader().inbox.length) w.read(w.leader());
    await turn();
    // Held: the end of the watch too.
    expect(w.seen.watches).toBe(1);
    w.away();
    await w.quiet();
    expect(w.seen.watches).toBe(0);
    w.call("read");
    await w.quiet();
    allIsWell(w);
  });
});

describe("a caller that does not know who leads", () => {
  it("missed the announcement: every call is answered, and the mutation is stored", async () => {
    for (const kind of KINDS) {
      const w = await following({}, 2);
      w.call("watch");
      await w.quiet();
      w.change();
      w.miss("announcements");
      w.call("patch");
      w.call("put");
      w.call(kind);
      w.call("read");
      await w.quiet();
      allIsWell(w);
      expect(w.seen.misdirected, kind).toBeGreaterThan(0);
      // It knows now.
      w.seen.misdirected = 0;
      w.call(kind);
      w.call("patch");
      w.call("clear");
      await w.quiet();
      allIsWell(w);
      expect(w.seen.misdirected, kind).toBe(0);
    }
  });

  it("read two announcements in the other order: every call is answered", async () => {
    const w = await following();
    w.change();
    w.change();
    w.follower.inbox.reverse();
    w.call("patch");
    await w.quiet();
    w.call("put");
    w.call("patch");
    w.call("read");
    await w.quiet();
    allIsWell(w);
  });

  it("called before `load` was answered: the next leader finds it all in its line, and what was undone stays so", async () => {
    const w = await following({ early: true });
    w.call("load");
    w.call("patch");
    w.call("put");
    await w.even();
    expect(w.store.pending.size).toBe(1);
    w.call("remove");
    w.call("clear");
    await w.even();
    expect([w.open(), w.store.pending.size, w.store.values.size]).toEqual([[], 0, 0]);
    w.change();
    await w.quiet();
    w.call("read");
    await w.quiet();
    allIsWell(w);
    expect([w.store.pending.size, w.store.values.size]).toEqual([0, 0]);
  });

  it("called before `load` was answered: what is refused keeps its place among the caller's other calls", async () => {
    const w = await following({ early: true });
    for (const kind of ["read", "put", "patch", "has", "clear", "patch", "read", "remove", "clientId"] as const) w.call(kind);
    await w.quiet();
    allIsWell(w);
    expect(w.seen.misdirected).toBe(6);
    // (The first read had its answer before the first refusal.)
    expect(w.ran).toEqual(["put", "patch", "hasPending", "clear", "patch", "runQueryLocally", "removePending", "setClientId"]);
    // The mutation went after it came, and the second value came after the clear.
    expect([w.store.pending.size, w.store.values.size]).toEqual([0, 1]);
  });

  it("missed six announcements, with answers in between: it still says whom its calls are for", async () => {
    const w = await following();
    for (let i = 1; i <= 6; i++) {
      w.change();
      w.miss("announcements");
      w.call("put");
      await w.quiet();
      // (Without a name, the call would have run at once.)
      expect(w.seen.misdirected).toBe(i);
    }
    allIsWell(w);
  });

  it("closes the storage before `load` was answered: not before what it called earlier ran", async () => {
    const w = await following({ early: true });
    w.call("put");
    const closed = w.remote.shutdown();
    await w.quiet();
    await closed;
    expect(w.closes).toEqual([["put"]]);
    allIsWell(w);
  });

  it("a read for the leader before does not run at the next one: it would not see the write before it", async () => {
    const w = await following();
    w.change();
    w.call("put");
    w.call("read");
    w.call("has");
    await turn();
    w.ran = [];
    // The leader reads all of it, and this tab nothing yet.
    while (w.leader().inbox.length) w.read(w.leader());
    await turn();
    expect([w.ran, w.seen.misdirected]).toEqual([[], 3]);
    await w.quiet();
    expect(w.ran).toEqual(["put", "runQueryLocally", "hasPending"]);
    allIsWell(w);
  });

  it("two servers at once, which the lock rules out: refused more than four times in a row it names none, and nobody sends for ever", async () => {
    const tabs: Tab[] = [];
    const named: Array<string | undefined> = [];
    const [one, two, tab] = [0, 1, 2].map(() => new Tab(tabs, (m) => (flat(m).forEach((x) => x.op === "putPending" && named.push(x.l)), m))) as [Tab, Tab, Tab];
    // Its storage is slower than the other one's refusal.
    const put = async () => {
      for (let i = 0; i < 100; i++) await turn();
    };
    const storage = (): ServableStorage => ({ load: async () => ({ identity: null }), applyPatch: async () => {}, runQueryLocally: async () => undefined, persistPending: Object.assign(new MemoryPendingStorage(), { put }) });
    const [first] = [one, two].map((end) => serveStorage(storage(), end, { address: "leader" }));
    const remote = new RemoteStorage(tab, { to: "leader" });
    const settle = async () => {
      for (let i = 0; i < 1_000; i++) {
        for (const t of tabs) t.read();
        await turn();
      }
      expect(tabs.some((t) => t.inbox.length)).toBe(false);
    };
    let answered = 0;
    const call = (mid: string) => void Promise.resolve(remote.persistPending.put({ mid } as PendingMutationRecord)).then(() => answered++);
    call("m1");
    await settle();
    expect(answered).toBe(1);
    // Without a name, then four times with the one that refused it last, then for whoever reads it.
    expect(named.map((l) => (l ? "named" : l))).toEqual(["", "named", "named", "named", "named", undefined]);
    // The next one that says who it is gets its calls by name again.
    first!.announce("tab-1");
    await settle();
    named.length = 0;
    call("m2");
    await turn();
    expect(named).toEqual([expect.stringMatching(/./)]);
    await settle();
    expect(answered).toBe(2);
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
async function walk(seed: number, o: Options = {}) {
  const d = dice(seed);
  const w = await following({ ...o, notices: d(2) === 0 }, 2);
  w.pick = d;
  if (o.early) for (const kind of ["load", "patch", "put", "patch", "clear"] as const) if (d(3)) w.call(kind);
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
    else if (what < 99 && o.misses) w.miss(o.misses === "all" ? undefined : o.misses);
    else w.go(); // (nobody leads for a while)
    await turn();
  }
  // Whoever leads in the end, also where every call had its answer before; and mostly the one that does already, since
  // an announcement ends a wait that would last.
  if (d(2)) await w.even();
  if (!w.leads() || d(3) === 0) w.change();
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

  /** Every mutation that waits is on the disk: whatever else a walk lost, not this. */
  const kept = (w: World) => [...w.expected.pending.keys()].filter((mid) => !w.store.pending.has(mid));

  it.each<[string, Options]>([
    ["calls before `load` is answered", { early: true }],
    ["pages in a cache now and then", { away: true, early: true }],
    ["announcements missed", { misses: "announcements", early: true }],
    ["messages of two tabs in any order", { anyOrder: true, early: true }],
  ])("%s: the same", async (_, o) => {
    let misdirected = 0;
    for (const seed of seeds(150)) {
      const w = await walk(seed, o);
      expect({ seed, ...said(w) }).toEqual({ seed, ...WELL });
      expect(w.store, `seed ${seed}`).toEqual(w.expected);
      if (w.seen.misdirected) misdirected++;
    }
    expect(misdirected).toBeGreaterThan(50);
  });

  it("messages of any kind missed: a call stays open only where its answer was", async () => {
    let missed = 0;
    for (const seed of seeds(150)) {
      const w = await walk(seed, { misses: "all" });
      expect({ seed, ...said(w) }).toEqual({ seed, ...WELL, open: w.seen.answersMissed ? w.open() : [] });
      expect(kept(w).filter((mid) => !w.open().includes(Number(mid.slice(1)))), `seed ${seed}`).toEqual([]);
      if (w.seen.answersMissed) missed++;
    }
    expect(missed).toBeLessThan(75);
  });

  it("answers lost often, and leaders that go: once all was sent again, nothing old is back", async () => {
    const WRITES = ["patch", "put", "remove", "clientId", "identity", "clear"] as const;
    let again = 0;
    for (const seed of seeds(150)) {
      const d = dice(seed);
      const w = await following({}, 2);
      for (let i = 0; i < 40; i++) {
        const what = d(100);
        if (what < 40) w.call(WRITES[d(WRITES.length)]!, d(3));
        else if (what < 80) {
          const waiting = w.tabs.filter((t) => t.inbox.length);
          if (waiting.length) w.read(waiting[d(waiting.length)]!);
        } else if (what < 90) w.miss();
        else if (what < 95) await w.even();
        else w.change();
        await turn();
      }
      await w.even();
      // Some more, whose answers are lost, and some after them, which are answered.
      for (let i = 0; i < 4; i++) w.call(WRITES[d(WRITES.length)]!, d(3));
      await turn();
      while (w.leader().inbox.length) w.read(w.leader());
      await turn();
      w.miss();
      for (let i = 0; i < 2; i++) w.call(WRITES[d(WRITES.length)]!, d(3));
      await w.even();
      if (w.open().length) again++;
      w.change();
      await w.quiet();
      expect({ seed, ...said(w) }).toEqual({ seed, ...WELL });
      const { values, ...rest } = w.store;
      const { values: last, ...expected } = w.expected;
      expect(rest, `seed ${seed}`).toEqual(expected);
      // (A clear that ran again took some with it.)
      for (const [key, value] of values) expect(value, `seed ${seed}`).toEqual(last.get(key));
    }
    // Calls without an answer until the end, or this shows nothing.
    expect(again).toBeGreaterThan(50);
  });

  // (A leader of an older version runs what is in its line, so what was undone may come back there, as before.)
  it.each<["leaders" | "some leaders"]>([["leaders"], ["some leaders"]])("%s of an older version: every call is answered, in order, and no mutation that waits is lost", async (old) => {
    let crossed = 0;
    for (const seed of seeds(150)) {
      const w = await walk(seed, { old });
      expect({ seed, ...said(w) }).toEqual({ seed, ...WELL });
      expect(kept(w), `seed ${seed}`).toEqual([]);
      if (w.seen.crossed) crossed++;
    }
    expect(crossed).toBeGreaterThan(50);
  });

  it("a caller of an older version: nothing runs out of order, and calls stay open only behind a value that crossed", async () => {
    let open = 0;
    for (const seed of seeds(150)) {
      const w = await walk(seed, { old: "caller" });
      expect({ seed, ...said(w) }).toEqual({ seed, ...WELL, open: w.open() });
      // It does not know that error.
      expect(w.seen.misdirected, `seed ${seed}`).toBe(0);
      if (!w.open().length) continue;
      open++;
      expect(w.seen.crossed, `seed ${seed}`).toBeGreaterThan(0);
    }
    // (As between any two tabs before servers had names.)
    expect(open).toBeGreaterThan(0);
  });
});
