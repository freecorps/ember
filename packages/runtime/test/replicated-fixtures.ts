// Shared fixtures of the replicated tables' publisher and pull tests (#220): `global:main` over a plain DO's SQLite with
// the real engine (`world`), and a fake R2 whose etags are the body's MD5 and whose conditional PUTs are evaluated when
// they land (`FakeR2`). Moved from replicated-publish.test.ts (slice 1) unchanged, for replicated-pull.test.ts.
import { env } from "cloudflare:test";
import { createEngine, defineSchema, defineShard, defineTable, isReplicaKey, mutationGeneric, v, type RowChange } from "@freecorps/ember-server";
import { DoSqlDriver } from "../src/index.ts";
import { ensureBroadcastTables, logReplicated, replicatedSet } from "../src/replicated.ts";
import { decodeObject, HEAD_KEY, Publisher, type Head, type ObjectLine, type ReplicaBucket } from "../src/replicated-publish.ts";

export const box = () => env.OUTBOX.get(env.OUTBOX.idFromName(`publish-${crypto.randomUUID()}`));

export const schema = defineSchema({
  tables: {
    // Every kind; `big` and `raw` round-trip through the codec (int64, bytes).
    rates: defineTable({ base: v.string(), rate: v.number(), big: v.optional(v.int64()), raw: v.optional(v.bytes()) }).replicated(),
    plans: defineTable({ name: v.string() }).replicated({ to: ["org"] }),
    perks: defineTable({ name: v.string() }).replicated({ to: ["user"] }),
    notes: defineTable({ body: v.string() }),
  },
  shards: { org: defineShard({ key: v.string() }), user: defineShard({ key: v.string() }), room: defineShard({ key: v.string() }) },
});
type Db = { insert(t: string, d: unknown): string; patch(id: string, d: unknown): void; delete(id: string): void };
export const functions = {
  "w:put": mutationGeneric({ args: { table: v.string(), doc: v.any() }, handler: (ctx, a: { table: string; doc: unknown }) => (ctx.db as unknown as Db).insert(a.table, a.doc) }),
  "w:many": mutationGeneric({ args: { table: v.string(), n: v.number(), pad: v.optional(v.string()) }, handler: (ctx, a: { table: string; n: number; pad?: string }) => {
    for (let i = 0; i < a.n; i++) (ctx.db as unknown as Db).insert(a.table, { name: `${i}${a.pad ?? ""}` });
  } }),
  "w:patch": mutationGeneric({ args: { id: v.string(), doc: v.any() }, handler: (ctx, a: { id: string; doc: unknown }) => (ctx.db as unknown as Db).patch(a.id, a.doc) }),
  "w:del": mutationGeneric({ args: { id: v.string() }, handler: (ctx, a: { id: string }) => (ctx.db as unknown as Db).delete(a.id) }),
};

export const hex = (b: ArrayBuffer) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");

/** R2 as the publisher sees it: MD5 etags, `etagMatches` / `etagDoesNotMatch` (an etag or `"*"`) evaluated when the PUT lands. */
export class FakeR2 implements ReplicaBucket {
  readonly objects = new Map<string, { body: Uint8Array; etag: string }>();
  readonly ops = { put: 0, get: 0, head: 0, delete: 0 };
  /** The next head PUT is handed to this instead of landing (call `land` to apply it, CAS evaluated then). */
  holdHead: ((land: () => Promise<{ etag: string } | null>) => Promise<{ etag: string } | null>) | null = null;
  /** The next `failHead` head PUTs fail their condition without landing (another writer won). */
  failHead = 0;
  /** The next head PUT lands, then its caller gets an error (a response lost on the network). */
  loseHeadAck = false;
  /** The next head PUT fails with an error without landing (an R2 5xx). */
  throwHead = false;
  async get(key: string) {
    this.ops.get++;
    const o = this.objects.get(key);
    if (!o) return null;
    return { etag: o.etag, arrayBuffer: async () => o.body.slice().buffer as ArrayBuffer, text: async () => new TextDecoder().decode(o.body) };
  }
  async head(key: string) {
    this.ops.head++;
    const o = this.objects.get(key);
    return o ? { etag: o.etag, size: o.body.length } : null;
  }
  async put(key: string, value: string | Uint8Array, options?: { onlyIf?: { etagMatches?: string; etagDoesNotMatch?: string } }) {
    this.ops.put++;
    // `ember destroy` empties this bucket only when it knows every key in it.
    if (!isReplicaKey(key)) throw new Error(`the publisher wrote a key that isReplicaKey (server replica-keys.ts) does not know: ${key}`);
    const body = typeof value === "string" ? new TextEncoder().encode(value) : value;
    const land = async () => {
      const cur = this.objects.get(key);
      const c = options?.onlyIf;
      if (c?.etagMatches !== undefined && cur?.etag !== c.etagMatches) return null;
      if (c?.etagDoesNotMatch !== undefined && cur && (c.etagDoesNotMatch === "*" || cur.etag === c.etagDoesNotMatch)) return null;
      const etag = hex(await crypto.subtle.digest("MD5", body));
      this.objects.set(key, { body, etag });
      return { etag };
    };
    if (key === HEAD_KEY && this.holdHead) {
      const h = this.holdHead;
      this.holdHead = null;
      return h(land);
    }
    if (key === HEAD_KEY && this.failHead > 0) {
      this.failHead--;
      return null;
    }
    if (key === HEAD_KEY && this.throwHead) {
      this.throwHead = false;
      throw new Error("r2: 500 internal error");
    }
    if (key === HEAD_KEY && this.loseHeadAck) {
      this.loseHeadAck = false;
      await land();
      throw new Error("network: the head PUT's response was lost");
    }
    return land();
  }
  async delete(keys: string | string[]) {
    this.ops.delete++;
    for (const k of Array.isArray(keys) ? keys : [keys]) this.objects.delete(k);
  }
  head_(): Head {
    return JSON.parse(new TextDecoder().decode(this.objects.get(HEAD_KEY)!.body)) as Head;
  }
  async lines(key: string, sha: string): Promise<ObjectLine[]> {
    return decodeObject(this.objects.get(key)!.body, sha);
  }
}

export type World = Awaited<ReturnType<typeof world>>;

/** `global:main` over the DO's SQLite: the engine logs like the Shard's commit; `restore` rolls every table back. */
export async function world(storage: DurableObjectStorage) {
  const driver = new DoSqlDriver(storage);
  const engine = createEngine({ schema, functions, driver, shardName: () => "global:main" });
  engine.migrate();
  ensureBroadcastTables(driver);
  const tables = replicatedSet(schema.manifest);
  const bucket = new FakeR2();
  let clock = 1_000_000;
  const w = {
    driver,
    bucket,
    now: () => clock,
    tick: (ms: number) => void (clock += ms),
    run(fn: string, args: unknown): string {
      return driver.transaction(() => {
        const r = engine.runMutation(fn, args);
        logReplicated(driver, tables, r.changes as RowChange[]);
        return r.value as string;
      });
    },
    put: (table: string, doc: Record<string, unknown>) => w.run("w:put", { table, doc }),
    /** A publisher in the committed pull layout (D-73: marked heads, the log collected) unless `committed: false`. */
    publisher(o: { graceMs?: number; maxRows?: number; turnBytes?: number; hourly?: () => Promise<void>; committed?: boolean } = {}): Publisher {
      const p = new Publisher({ bucket, db: driver, manifest: () => schema.manifest, now: () => clock, graceMs: o.graceMs ?? 0, maxRows: o.maxRows, turnBytes: o.turnBytes, hourly: o.hourly });
      if (o.committed !== false && !p.committed) p.commitLayout();
      return p;
    },
    sql: (q: string, ...p: Array<string | number | null>) => driver.exec(q, ...p).rows,
    checkpoint(): Map<string, Array<Record<string, unknown>>> {
      const out = new Map<string, Array<Record<string, unknown>>>();
      for (const t of w.sql(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '_cf_%'`)) out.set(String(t.name), w.sql(`SELECT * FROM "${String(t.name)}"`));
      return out;
    },
    restore(cp: Map<string, Array<Record<string, unknown>>>): void {
      driver.transaction(() => {
        for (const t of w.sql(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '_cf_%'`)) {
          const name = String(t.name);
          driver.exec(`DELETE FROM "${name}"`);
          for (const r of cp.get(name) ?? []) {
            const cols = Object.keys(r);
            driver.exec(`INSERT INTO "${name}" (${cols.map((c) => `"${c}"`).join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`, ...(cols.map((c) => r[c]) as Array<string | number | null>));
          }
        }
      });
    },
  };
  return w;
}
