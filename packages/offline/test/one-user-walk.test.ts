// Random walks over one storage that several people use: each row says whom the server sent it to, and nothing that a
// local query shows may have been sent to somebody else (store.ts, "One user at a time"). Two tabs, bursts, watches,
// commits that fail, tabs that die, eviction, retention, `clear`, and two people whose names differ by issuer only.
import { describe, expect, it } from "vitest";
import { stableStringify, type LocalIdentity, type LocalQueryResult } from "@freecorps/ember-client";
import type { OfflineBackend } from "../src/backend.ts";
import type { OfflineStore } from "../src/index.ts";
import { RemoteStorage, serveStorage, type Endpoint, type Served } from "../src/remote.ts";
import { offlineQueries, schema } from "./app.ts";
import { backend } from "./backends.ts";

const SEEDS = { memory: 100, sqlite: 12 };
type Who = "ana" | "bob" | "ana elsewhere" | null;
const WHO: Who[] = ["ana", "bob", "ana elsewhere", null];
const identityOf = (w: Who): LocalIdentity | null => (w === null ? null : w === "ana elsewhere" ? { subject: "ana", issuer: "elsewhere" } : { subject: w });
const id = (i: number) => `messages_01HZY3Q8W5ABCDEFGHJKMNPQ${String(i).padStart(2, "0")}`;
const QUERIES: Array<[string, Record<string, unknown>]> = [["list", { channel: "a" }], ["list", { channel: "b" }], ["latest", { channel: "a", n: 3 }], ["search", { q: "to " }], ["one", { id: id(1) }], ["count", {}]];
const dice = (seed: number) => {
  let s = seed * 2_654_435_761;
  return (n: number) => {
    s = (Math.imul(s ^ (s >>> 15), 1_103_515_245) + 12_345) >>> 0;
    return (s >>> 8) % n;
  };
};
const texts = (v: unknown): string[] => (typeof v === "string" ? (v.startsWith("to ") ? [v] : []) : v && typeof v === "object" ? Object.values(v).flatMap(texts) : []);

interface Options {
  /** Also values that do not say whose they are: they are who is signed in's as they are stored, or nobody's that is known. */
  nameless?: boolean;
  tabs?: boolean;
}
async function walk(kind: "memory" | "sqlite", seed: number, o: Options) {
  const d = dice(seed);
  const pick = <T>(a: readonly T[]): T => a[d(a.length)]!;
  const { make, cleanup } = backend(kind);
  const maxQueries = pick([3, 6, 500]);
  let now = 1_000;
  let n = 0;
  let version = 1;
  /** Who the storage was last told is signed in; and how often somebody left whom nobody knew. */
  let signedIn: Who = null;
  let left = 0;
  const wrong: string[] = [];
  const seen = { shown: 0, dead: 0 };
  let died = false;

  const text = (who: Who | undefined) => `to ${JSON.stringify(who === undefined ? (signedIn ?? `nobody known ${left}`) : who)} ${n++}`;
  const check = (me: Who, how: string, r: LocalQueryResult | undefined) => {
    if (died) return;
    for (const t of texts(r?.value)) {
      seen.shown++;
      const to = JSON.parse(t.slice(3, t.lastIndexOf(" "))) as string | null;
      if (to !== null && to !== me && !(me === null && to === `nobody known ${left}`)) wrong.push(`${how} as ${me}: ${t}`);
    }
  };

  let store!: OfflineStore;
  let served: Served | undefined;
  let tabs: Array<OfflineStore | RemoteStorage> = [];
  const lines = new Set<Set<(e: { data: unknown }) => void>>();
  const end = (): Endpoint => {
    const mine = new Set<(e: { data: unknown }) => void>();
    lines.add(mine);
    return {
      postMessage: (m) => {
        const data = structuredClone(m);
        for (const l of lines) if (l !== mine) queueMicrotask(() => l.forEach((f) => f({ data })));
      },
      addEventListener: (_, f) => void mine.add(f),
      removeEventListener: (_, f) => void mine.delete(f),
    };
  };
  const start = async () => {
    store = make({ schema, queries: offlineQueries, maxQueries, retentionMs: 5_000, now: () => now });
    await store.load();
    lines.clear();
    tabs = [store];
    if (!o.tabs) return;
    served = serveStorage(store, end(), { address: "leader" });
    tabs = [0, 1].map(() => new RemoteStorage(end(), { to: "leader" }));
    for (const t of tabs) await (t as RemoteStorage).load();
  };
  const io = () => (store as unknown as { backend: OfflineBackend }).backend;
  let waiting: Array<Promise<unknown>> = [];
  const watches: Array<() => void> = [];
  const answered = () => Promise.all(waiting.splice(0));
  const stop = async () => {
    for (const off of watches.splice(0)) off();
    served?.stop();
    // (Where a leader went, nobody answers.)
    await Promise.race([answered(), new Promise((r) => setTimeout(r, 0))]);
    waiting = [];
    delete (io() as Partial<OfflineBackend>).commit;
    delete (io() as Partial<OfflineBackend>).setMeta;
    await store.close().catch(() => {});
  };

  const value = (fn: string, args: Record<string, unknown>, who: Who | undefined) => {
    const row = (i: number) => ({ _id: id(i), _creationTime: i, channel: i > 4 ? "b" : "a", body: text(who) });
    if (fn === "count") return text(who);
    if (fn === "one") return d(5) ? row(1) : null;
    const rows = [1, 2, 3, 4, 5, 6].filter((i) => d(5) < 2 && (!args.channel || (args.channel === "a") === i <= 4)).map(row);
    return fn === "search" ? rows.map((r) => r.body) : rows;
  };

  await start();
  for (let i = 0; i < 40; i++) {
    now += d(20) ? 10 : 3_000;
    const tab = pick(tabs);
    const someone = pick(WHO);
    const me = d(10) < 7 ? signedIn : someone;
    const what = d(100);
    const [fn, args] = pick(QUERIES);
    const request = { shard: d(7) ? "s1" : "s2", fn: `messages:${fn}`, args, argsJson: stableStringify(args), identity: identityOf(me) };
    if (what < 40) {
      for (let k = d(3); k >= 0; k--) {
        const [fn, args] = pick(QUERIES);
        const nameless = o.nameless === true && d(4) === 0;
        const who = d(5) ? me : someone;
        if (d(5)) version++;
        const said = nameless ? (d(2) ? { ownerUnknown: true as const } : {}) : { identity: identityOf(who) };
        const u = { shard: d(7) ? "s1" : "s2", fn: `messages:${fn}`, args, argsJson: stableStringify(args), value: value(fn, args, nameless ? undefined : who), version: d(10) ? version : Math.max(1, version - 2), epoch: d(4) ? "E" : "F", ik: "k", ...said };
        waiting.push(tab.applyPatch(u).catch(() => {}));
        if (d(3) === 0) await null;
      }
      if (d(5) < 2) await answered();
    } else if (what < 62) {
      const p = tab.runQueryLocally(request).then((r) => check(me, `${fn} run`, r), () => {});
      if (d(5) < 3) await p;
      else waiting.push(p);
    } else if (what < 72) {
      watches.push(tab.watchQueryLocally(request, (r) => check(me, `${fn} watched`, r), () => {}));
      if (watches.length > 4) watches.shift()!();
    } else if (what < 86) {
      // (What a watch still has to say was for whoever was here.)
      await Promise.all([answered(), tab.flush()]);
      await new Promise((r) => setTimeout(r, 0));
      if (someone === null && signedIn === null) left++;
      signedIn = someone;
      await tab.setIdentity(identityOf(someone)).catch(() => {});
    } else if (what < 88) await tab.clear().catch(() => {});
    else if (what < 94) {
      // The next commits fail; or one is made, and the tab dies before it hears of it.
      const be = io();
      if (Object.hasOwn(be, "commit")) continue;
      const commit = be.commit.bind(be);
      const setMeta = be.setMeta.bind(be);
      be.setMeta = async (k, v) => {
        if (died) throw new Error("dead");
        return setMeta(k, v);
      };
      let times = 1 + d(2);
      const dies = d(5) < 2;
      be.commit = async (shard, c) => {
        if (died) throw new Error("dead");
        if (times-- <= 0) return commit(shard, c);
        if (dies) await commit(shard, c);
        died = dies;
        throw new Error("disk full");
      };
    } else {
      await stop();
      await start();
    }
    if (died) {
      await stop();
      died = false;
      seen.dead++;
      await start();
      // (It may have died before it was told; the next one is told again.)
      await tabs[0]!.setIdentity(identityOf(signedIn));
    }
    if (wrong.length) break;
  }
  await answered();
  await stop();
  cleanup();
  return { wrong, seen };
}

describe.each(["memory", "sqlite"] as const)("nobody is shown what somebody else got: %s", (kind) => {
  it.each<[string, Options]>([
    ["one tab", {}],
    ["two tabs", { tabs: true }],
    ["one tab, and values that do not say whose they are", { nameless: true }],
    ["two tabs, and values that do not say whose they are", { nameless: true, tabs: true }],
  ])("%s", { timeout: 60_000 }, async (_, o) => {
    const wrong: string[] = [];
    let shown = 0;
    let dead = 0;
    for (let seed = 1; seed <= SEEDS[kind]; seed++) {
      const w = await walk(kind, seed, o);
      if (w.wrong.length) wrong.push(`seed ${seed}: ${w.wrong[0]}`);
      shown += w.seen.shown;
      dead += w.seen.dead;
    }
    expect(wrong).toEqual([]);
    // They read a lot, and tabs died, or this shows nothing.
    expect([shown > SEEDS[kind] * 5, dead > SEEDS[kind] / 10]).toEqual([true, true]);
  });
});
