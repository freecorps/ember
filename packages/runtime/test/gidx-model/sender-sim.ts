// The sender of the global indexes (src/index-sender.ts, docs/design/routing.md §3.3) on a clock of its own: a minute of buckets that
// hang, refuse or are slow takes well under a second. The sender, its tables and the buckets are the real ones; the network is not. In it
// an object has 6 connections, as Cloudflare documents, and a call that finds none waits for one. A call that the shard gave up holds its
// connection until it ends by itself, which nobody has measured: it is the worse of the two cases.
import { createEngine, GIDX_BUCKET_DDL, GidxBucket, gidxBucketOf, gidxKeyOf, globalIndexesOf, defineSchema, defineTable, mutationGeneric, v, type GidxReply, type RowChange } from "../../../server/src/index.ts";
import { createNodeSqliteDriver } from "../../../server/src/testing.ts";
import { IndexSender, type IndexSenderHost } from "../../src/index-sender.ts";

const N = 256;
const schema = defineSchema({ tables: { boxes: defineTable({ address: v.string() }).index("by_address", ["address"], { global: true }) } });
const { id: IX } = globalIndexesOf(schema.manifest)[0]!;
type Db = { insert(t: string, d: unknown): string };
const functions = { put: { all: mutationGeneric({ args: { addresses: v.array(v.string()) }, handler: (ctx, a) => a.addresses.map((address: string) => (ctx.db as unknown as Db).insert("boxes", { address })) }) } };
/** Addresses of each bucket. */
const PER_BUCKET = Array.from({ length: N }, (): string[] => []);
for (let i = 0; i < 40_000; i++) {
  const a = `m${i}@example.test`;
  PER_BUCKET[gidxBucketOf(IX, gidxKeyOf([a]), N)]!.push(a);
}

/** What a bucket does with a call: after `ms`, apply it, refuse it, or never answer (the call then ends by itself, with an error). */
export type Does = { ms: number; what: "apply" | "shed" | "lose" };
export type Arrival = { at: number; b: number; what: Does["what"] };
type Timer = { at: number; n: number; fn: () => void };

/** A clock and what waits on it, in place of the global ones while `run` runs. */
async function onClock<T>(run: (clock: { now(): number; until(ms: number): Promise<void> }) => Promise<T>): Promise<T> {
  const real = { now: Date.now, set: globalThis.setTimeout, clear: globalThis.clearTimeout, import: crypto.subtle.importKey, sign: crypto.subtle.sign, random: Math.random };
  const START = 1_000_000;
  let [now, n] = [START, 0];
  const timers = new Map<number, Timer>();
  Date.now = () => now;
  // Half of what each wait may be shorter by.
  Math.random = () => 0.5;
  globalThis.setTimeout = ((fn: () => void, ms = 0) => (timers.set(++n, { at: now + Math.max(0, ms), n, fn }), n)) as never;
  globalThis.clearTimeout = ((id: number) => void timers.delete(id)) as never;
  // The digests in the turn that asks for them: the clock does not wait for another thread. Who holds a key is not what is tested.
  Object.assign(crypto.subtle, { importKey: async () => ({}), sign: async (_a: unknown, _k: unknown, x: Uint8Array) => new Uint8Array(32).map((_, i) => x.reduce((h, y) => Math.imul(h ^ y, 16777619) >>> 0, 2166136261 + i) & 255).buffer });
  const settle = () => new Promise<void>((r) => setImmediate(r));
  try {
    return await run({
      now: () => now - START,
      async until(ms) {
        for (await settle(); ; await settle()) {
          const next = [...timers.values()].reduce<Timer | null>((x, y) => (!x || y.at < x.at || (y.at === x.at && y.n < x.n) ? y : x), null);
          if (!next || next.at > START + ms) break;
          timers.delete(next.n);
          now = Math.max(now, next.at);
          next.fn();
        }
        now = START + ms;
      },
    });
  } finally {
    Date.now = real.now;
    Math.random = real.random;
    globalThis.setTimeout = real.set;
    globalThis.clearTimeout = real.clear;
    Object.assign(crypto.subtle, { importKey: real.import, sign: real.sign });
  }
}

export type World = {
  now(): number;
  until(ms: number): Promise<void>;
  /** A commit with a key of each of these buckets. */
  commit(...buckets: number[]): void;
  /** The isolate goes, with what it had in memory and its calls. */
  restart(): void;
  /** Each call of the shard as it reached its bucket. */
  arrivals: Arrival[];
  /** How long each commit's key took to its bucket, by bucket; those that did not arrive yet are not in it. */
  took(b: number): number[];
  /** The calls the shard made. */
  calls(): number;
};

/** One shard and 256 buckets. `connections`: how many calls may be open at once. */
export function world<T>(o: { does: (b: number, nth: number, at: number) => Does; connections?: number }, run: (w: World) => Promise<T>): Promise<T> {
  return onClock(async (clock) => {
    const driver = createNodeSqliteDriver();
    const engine = createEngine({ schema, functions, driver, compactFormat: 3 });
    engine.migrate();
    const buckets = new Map<number, { receive: GidxBucket["receive"]; close(): void }>();
    const bucket = (b: number) => {
      let x = buckets.get(b);
      if (!x) {
        const own = createNodeSqliteDriver();
        for (const s of GIDX_BUCKET_DDL) own.exec(s);
        const real = new GidxBucket(own, () => "i", undefined, clock.now);
        buckets.set(b, (x = { receive: (m) => own.transaction(() => real.receive(m)), close: () => own.close() }));
      }
      return x;
    };
    const meta = new Map<string, string>();
    const arrivals: Arrival[] = [];
    const nth = new Map<number, number>();
    const waits = new Map<number, Array<{ since: number; took?: number }>>();
    const sent = new Map<number, number>();
    let [version, made, life, open, nextKey] = [0, 0, 0, 0, 0];
    let alarm: { at: number; id: unknown } | null = null;
    const queue: Array<() => void> = [];
    const free = () => (open--, queue.shift()?.());
    let sender!: IndexSender;
    const arm = () => {
      const at = sender.nextAt(Date.now());
      if (at === null || (alarm && alarm.at <= at)) return;
      if (alarm) clearTimeout(alarm.id as never);
      const mine = life;
      alarm = { at, id: setTimeout(() => void (mine === life && ((alarm = null), sender.beginTurn(), sender.endTurn(), arm())), at - Date.now()) };
    };
    const send: IndexSenderHost["send"] = (b, a) => {
      made++;
      const mine = life;
      return new Promise((yes, no) => {
        const go = () => {
          open++;
          const n = (nth.get(b) ?? 0) + 1;
          nth.set(b, n);
          const does = o.does(b, n, clock.now());
          arrivals.push({ at: clock.now(), b, what: does.what });
          setTimeout(() => {
            free();
            if (does.what === "lose") return no(new Error("the connection was lost"));
            const replies: GidxReply[] = does.what === "apply" ? a.calls.map((c) => bucket(b).receive(c)) : [];
            if (does.what === "apply" && replies.every((r) => r.ok)) for (const w of (waits.get(b) ?? []).slice(0, sent.get(b))) w.took ??= clock.now() - w.since;
            // An instance that is gone hears of nothing.
            if (mine === life) yes((does.what === "apply" ? { ok: true, replies } : { ok: false, code: "DirectoryBusy", reason: "deliveries", message: "busy", retryAfterMs: 1000 }) as never);
          }, does.ms);
        };
        // What the call carries is read as it is made: a commit after it is of the next one.
        sent.set(b, (waits.get(b) ?? []).length);
        if (open < (o.connections ?? Infinity)) go();
        else queue.push(go);
      });
    };
    const host = {
      driver, manifest: schema.manifest, env: { EMBER_GIDX: JSON.stringify({ [IX]: 1 }), EMBER_DIRECTORY_SECRET: "s" },
      sendsAs: () => "org:sim", version: () => version, epoch: () => "e", layout: () => ({ layout: "buckets", n: N, incarnation: "i" }),
      getMeta: (k: string) => meta.get(k) ?? null, setMeta: (k: string, x: string) => void meta.set(k, x), deleteMeta: (k: string) => void meta.delete(k),
      armedAt: () => alarm?.at ?? null, arm, send, keepAlive: () => {},
    } as unknown as IndexSenderHost;
    const boot = () => {
      const mine = ++life;
      // One that is gone writes nothing any more.
      sender = new IndexSender({ ...host, sendsAs: () => (mine === life ? "org:sim" : null) });
      sender.boot(mine === 1);
    };
    boot();
    try {
      return await run({
        ...clock, arrivals, calls: () => made,
        took: (b) => (waits.get(b) ?? []).flatMap((w) => (w.took === undefined ? [] : [w.took])),
        commit(...bs) {
          for (const b of bs) waits.set(b, [...(waits.get(b) ?? []), { since: clock.now() }]);
          const addresses = bs.map((b) => PER_BUCKET[b]![nextKey++ % PER_BUCKET[b]!.length]!);
          driver.transaction(() => {
            const r = engine.runMutation("put:all", { addresses });
            sender.onChanges((r as unknown as { changes: RowChange[] }).changes, ++version, Date.now());
          });
        },
        restart() {
          if (alarm) clearTimeout(alarm.id as never);
          alarm = null;
          boot();
          arm();
        },
      });
    } finally {
      life++;
      driver.close();
      for (const b of buckets.values()) b.close();
    }
  });
}
