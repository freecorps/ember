// Four `EmberClient`s on one real shard, by random walks: commits in flight, dropped sockets, evictions, changes of user,
// and reloads from a snapshot cache, over values whose equality is easy to get wrong (`-0`, NaN, int64 beside float64,
// absent beside null). Whenever a walk rests, every subscription must show what a fresh query of its caller answers;
// and each whole state shown on the way must be one that a commit left, never older than the one before it.
//
// The seed gives the steps, not when frames arrive: a failure may need its seed run more than once. Each client keeps to
// one kind of token: a write called under a JWT waits while an opaque token is in use (contracts.md).
// `EMBER_WALK=1001-1100` runs other seeds.
import { env, evictDurableObject, SELF } from "cloudflare:test";
import { afterAll, beforeAll, expect, it } from "vitest";
import { defineSchema, defineTable, mutation, query, v, type MutationCtx, type QueryCtx } from "@freecorps/ember-server";
import { getEmberConfig, setEmberConfig, type EmberConfig } from "../../../runtime/src/config.ts";
import { EmberClient, memorySnapshotCache, stableStringify, unsafeRef, type EmberClientOptions, type EmberError, type QuerySnapshot } from "../../src/index.ts";
import { SelfWebSocket } from "./socket.ts";

const [FIRST = 1, LAST = 15] = env.EMBER_WALK.split("-").filter(Boolean).map(Number);
const STEPS = 70;

// ------------------------------------------------------------------------------------------------ the app

type Fields = { g: string; v?: unknown; k: number };
type Row = Fields & { _id: string; by?: string };
type Op = { op: "insert" | "patch" | "replace" | "delete"; at: number; doc: Partial<Fields> };
type State = { seq: number; rows: Row[] };

const anyValue = v.union(v.null(), v.number(), v.int64(), v.string(), v.boolean(), v.bytes(), v.array(v.number()), v.object({ x: v.optional(v.number()), y: v.optional(v.array(v.string())) }));
const schema = defineSchema({
  tables: {
    rows: defineTable({ g: v.string(), v: v.optional(anyValue), k: v.number(), by: v.optional(v.string()) })
      .index("by_g", ["g"])
      .index("by_k", ["k"])
      .index("by_g_k", ["g", "k"]),
    seq: defineTable({ n: v.number() }),
  },
});

type Db = any;
const db = (ctx: QueryCtx | MutationCtx): Db => ctx.db;
const rowsOf = (ctx: QueryCtx | MutationCtx): Row[] => db(ctx).query("rows").collect();
const seqOf = (ctx: QueryCtx | MutationCtx): number => db(ctx).query("seq").first()?.n ?? 0;
const inGroup = (ctx: QueryCtx, g: string): Row[] => db(ctx).query("rows").withIndex("by_g", (q: Db) => q.eq("g", g)).collect();
const me = (ctx: QueryCtx | MutationCtx) => ctx.auth.getUserIdentity()?.subject ?? null;

const functions = {
  w: {
    all: query({ handler: (ctx: QueryCtx) => ({ seq: seqOf(ctx), rows: rowsOf(ctx) }) }),
    group: query({ args: { g: v.string() }, handler: (ctx: QueryCtx, { g }: { g: string }) => inGroup(ctx, g) }),
    top: query({ args: { n: v.number() }, handler: (ctx: QueryCtx, { n }: { n: number }) => db(ctx).query("rows").withIndex("by_k").order("desc").take(n) }),
    page: query({
      args: { g: v.string() },
      handler: (ctx: QueryCtx, { g }: { g: string }) => ({ g, p: db(ctx).query("rows").withIndex("by_g_k", (q: Db) => q.eq("g", g).gte("k", 2)).paginate({ numItems: 3, cursor: null }) }),
    }),
    nested: query({ handler: (ctx: QueryCtx) => ({ seq: seqOf(ctx), g: { a: ctx.runQuery(unsafeRef<"query">("w:group"), { g: "a" }), b: inGroup(ctx, "b") }, n: rowsOf(ctx).length }) }),
    mine: query({ handler: (ctx: QueryCtx) => ({ me: me(ctx), rows: rowsOf(ctx).filter((r) => (r.by ?? null) === me(ctx)) }) }),
    /** A bare value, no object around it. */
    bare: query({ handler: (ctx: QueryCtx) => rowsOf(ctx).at(0)?.v ?? null }),
    /** Reads the identity, or fails, as the data says. */
    maybe: query({
      handler: (ctx: QueryCtx) => {
        const first = db(ctx).query("rows").withIndex("by_k").first() as Row | null;
        if (first?.k === 0) throw new Error("zero");
        return first?.g === "a" ? { me: me(ctx), first } : first;
      },
    }),
    write: mutation({
      args: { ops: v.array(v.any()) },
      handler: (ctx: MutationCtx, { ops }: { ops: unknown[] }) => {
        for (const o of ops as Op[]) {
          const rows = rowsOf(ctx);
          const r = rows[o.at % Math.max(1, rows.length)];
          if (o.op === "insert") db(ctx).insert("rows", { ...o.doc, by: me(ctx) ?? undefined });
          else if (!r) continue;
          else if (o.op === "delete") db(ctx).delete(r._id);
          else db(ctx)[o.op](r._id, o.doc);
        }
        const s = db(ctx).query("seq").first();
        if (s) db(ctx).patch(s._id, { n: s.n + 1 });
        else db(ctx).insert("seq", { n: 1 });
        return { seq: seqOf(ctx), rows: rowsOf(ctx) };
      },
    }),
  },
};

let was: EmberConfig;
beforeAll(() => {
  was = getEmberConfig();
  setEmberConfig({ ...was, schema, functions } as unknown as EmberConfig);
});
afterAll(() => setEmberConfig(was));

// ------------------------------------------------------------------------------------------------ the walk

const QUERIES: Array<[string, Record<string, unknown>]> = [
  ["all", {}],
  ["all", {}],
  ["group", { g: "a" }],
  ["group", { g: "b" }],
  ["top", { n: 3 }],
  ["top", { n: 5 }],
  ["page", { g: "a" }],
  ["nested", {}],
  ["mine", {}],
  ["bare", {}],
  ["maybe", {}],
];
const jwt = (sub: string) => `x.${btoa(JSON.stringify({ sub }))}.good`;
const TOKENS = [
  [jwt("ana"), jwt("bob"), undefined],
  ["good:ana", "good:bob", undefined],
];

type Watch = { fn: string; args: Record<string, unknown>; off: () => void; last?: QuerySnapshot<unknown>; seen: Array<QuerySnapshot<unknown>> };
type Who = { client: EmberClient; tokens: Array<string | undefined>; token: string | undefined; watches: Watch[]; options: Partial<EmberClientOptions> };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** One text for equal values; `-0`, NaN and int64 told apart. */
const text = (x: unknown) => stableStringify(x);
const shows = (w: Watch) => (w.last?.status === "success" ? text(w.last.value) : (w.last?.status ?? "nothing"));

for (let seed = FIRST; seed <= LAST; seed++) {
  it(`walk ${seed}`, async () => {
    let x = Math.imul(seed, 2654435761);
    const int = (n: number) => {
      x = (Math.imul(x ^ (x >>> 15), 2246822507) + 0x9e3779b9) | 0;
      return ((x ^ (x >>> 13)) >>> 0) % n;
    };
    const pick = <T>(xs: readonly T[]): T => xs[int(xs.length)]!;
    const shard = `org:walk-${seed}`;
    const value = () => pick<unknown>([undefined, null, 0, -0, 0, -0, NaN, Infinity, 1, 1n, 5n, "1", "", "é\u0000", true, new Uint8Array([1, 2]), new Uint8Array([1, 3]), [1, 2], [0, -0], [], { x: 1 }, { x: -0 }, { x: 1, y: ["a"] }, {}]);
    const doc = (): Fields => {
      const some = value();
      return { g: pick(["a", "b", "c"]), k: int(9), ...(some === undefined ? {} : { v: some }) };
    };
    const newOp = (): Op => {
      const op = pick(["insert", "insert", "patch", "patch", "patch", "patch", "replace", "delete"] as const);
      return { op, at: int(50), doc: op === "patch" ? pick<Partial<Fields>>([{ v: pick([null, 0, -0, NaN, 1, 1n]) }, { v: pick([0, -0]) }, { g: pick(["a", "b"]) }, { k: int(9) }, {}]) : doc() };
    };

    const problems: string[] = [];
    const steps: string[] = [];
    /** What each commit left, by its number. */
    const committed = new Map<number, string>();
    const inFlight = new Set<Promise<void>>();

    const connect = (c: Who) => {
      c.client = new EmberClient({
        url: "http://ember",
        WebSocket: SelfWebSocket,
        fetch: ((input: RequestInfo | URL, init?: RequestInit) => SELF.fetch(input as string, init as RequestInit<RequestInitCfProperties>)) as typeof fetch,
        connectivity: null,
        defaultShard: shard,
        heartbeat: false,
        backoff: { initialMs: 2, maxMs: 15 },
        auth: () => c.token,
        onError: () => undefined,
        ...c.options,
      });
    };
    const watch = (c: Who, [fn, args]: [string, Record<string, unknown>]) => {
      const w: Watch = { fn, args, off: () => undefined, seen: [] };
      c.watches.push(w);
      w.off = c.client.subscribe(unsafeRef(`w:${fn}`), args, {}, (s: QuerySnapshot<unknown>) => {
        w.last = s;
        w.seen.push(s);
      });
    };
    const signIn = (c: Who, token: string | undefined) => {
      c.token = token;
      c.client.setAuth(() => c.token);
    };
    /** The states shown by the queries that say which commit they are of. */
    const checkSeen = (who: string, w: Watch) => {
      let newest = 0;
      for (const s of w.seen) {
        // A cached value is an earlier one, and says so.
        if ((w.fn !== "all" && w.fn !== "nested") || s.status !== "success" || s.source === "cache") continue;
        const { seq, rows } = s.value as State;
        if (seq < newest) problems.push(`${who} ${w.fn}: went back from commit ${newest} to ${seq}`);
        newest = Math.max(newest, seq);
        const left = committed.get(seq);
        if (w.fn === "all" && left !== undefined && left !== text(rows)) problems.push(`${who} showed as commit ${seq}\n  ${text(rows)}\nwhich left\n  ${left}`);
      }
    };

    // (The third has a snapshot cache, which outlives a reload.)
    const clients = [{ httpFirst: true }, { httpFirst: false, rowDiff: false }, { httpFirst: true, snapshotCache: memorySnapshotCache() }, { httpFirst: false }].map((options, i): Who => {
      const tokens = TOKENS[(i + seed) % 2]!;
      const c = { tokens, token: pick(tokens), watches: [], options: { ...options, unsubscribeGraceMs: pick([0, 5, 1000]) } } as unknown as Who;
      connect(c);
      return c;
    });
    for (const c of clients) for (let i = 0; i < 2; i++) watch(c, pick(QUERIES));

    const rest = async (when: string) => {
      // A write called signed in waits, signed out, for its user or another one.
      for (const c of clients) if (c.token === undefined && c.client.connectionState().pendingMutations) signIn(c, c.tokens[0]);
      const waiting = () => clients.map((c) => c.client.connectionState().pendingMutations);
      await expect.poll(() => inFlight.size, { message: `${when}: mutations never settled` }).toBe(0);
      expect(waiting()).toEqual([0, 0, 0, 0]);
      for (const [i, c] of clients.entries()) {
        for (const w of c.watches) {
          const truth = await c.client.query(unsafeRef(`w:${w.fn}`), w.args, { transport: "http" }).then(text, () => "error");
          for (let turn = 0; turn < 500 && shows(w) !== truth; turn++) await sleep(10);
          if (shows(w) !== truth) problems.push(`${when}, client ${i} (${c.token}) ${w.fn} ${text(w.args)} shows\n  ${shows(w)}\nfor\n  ${truth}`);
        }
      }
    };

    const write = (c: Who) => {
      const ops = Array.from({ length: 1 + int(3) }, newOp);
      const optimisticUpdate: NonNullable<Parameters<EmberClient["mutation"]>[2]>["optimisticUpdate"] = (store) => {
        const rows = store.getQuery(unsafeRef("w:group"), { g: "a" }) as Row[] | undefined;
        if (rows) store.setQuery(unsafeRef("w:group"), { g: "a" }, [...rows, { _id: "optimistic", g: "a", k: 0 }]);
      };
      const p: Promise<void> = c.client
        .mutation(unsafeRef("w:write"), { ops }, int(3) ? {} : { optimisticUpdate })
        .then(
          (r) => void committed.set((r as State).seq, text((r as State).rows)),
          (e: EmberError) => void (e.code === "identity_changed" || problems.push(`a mutation failed: ${e.code} ${e.message}`)),
        )
        .finally(() => inFlight.delete(p));
      inFlight.add(p);
    };

    for (let step = 0; step < STEPS && !problems.length; step++) {
      const i = int(clients.length);
      const c = clients[i]!;
      const what = int(21);
      steps.push(`${step}: client ${i} does ${what}`);
      if (what < 10) write(c);
      else if (what < 13) {
        if (c.watches.length < 6) watch(c, pick(QUERIES));
      } else if (what === 13) {
        const w = c.watches.pop();
        w?.off();
        if (w) checkSeen(`client ${i}`, w);
      } else if (what < 16) {
        const open = SelfWebSocket.log.filter((s) => s.readyState === 1);
        if (open.length) pick(open).drop();
      } else if (what === 16) {
        await evictDurableObject(env.SHARD.get(env.SHARD.idFromName(shard))).catch((e: Error) => {
          // (No frame has reached it yet.)
          if (!/not currently running/.test(e.message)) throw e;
        });
      } else if (what === 17) signIn(c, pick(c.tokens));
      else if (what === 18) await sleep(int(12));
      else if (what === 19) await rest(`step ${step}`);
      else if (!c.client.connectionState().pendingMutations) {
        // The page is loaded again: the same queries, by a new client.
        const before = c.watches.splice(0);
        for (const w of before) checkSeen(`client ${i}`, w);
        c.client.close();
        connect(c);
        for (const w of before) watch(c, [w.fn, w.args]);
      }
      if (int(3) === 0) await sleep(1);
    }
    if (!problems.length) await rest("the end");
    for (const [i, c] of clients.entries()) {
      for (const w of c.watches) checkSeen(`client ${i}`, w);
      c.client.close();
    }
    SelfWebSocket.log = [];
    expect(problems, `${steps.join("\n")}\n`).toEqual([]);
    expect(committed.size).toBeGreaterThan(5);
  }, 60_000);
}
