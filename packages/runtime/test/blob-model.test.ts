// The copy of `v.blob()` bodies to R2 and their collection (#244, src/blobs.ts, docs/design/blob-fields.md §5) in random orders: the
// real mover, engine and SQLite, with a clock, a bucket and kills that the test decides. Every put and delete ends when the
// test says, in every way: done, refused, done but answered with an error, or long after its timeout, also after the shard died.
// After each step every body that a document holds, or held within the grace, is there with its content. The shard is restored too, to any
// state of the last 30 days, undone ones included, and the sweep of objects without a row (src/files.ts) goes over the bucket: after
// each step every such state has the object of each body that a document holds in it (§7). Bodies are imported again under their ids, too,
// alive, on their way out or long gone; documents come back without them; and mutations run between an import's documents and its end. What
// has no body may only be a document whose body the import did not bring, once the body's grace was over, and `finish` says each one (§7,
// "When a body is gone"). The grace itself changes from one start to the next, in histories of their own (a restore needs the 31 days).
import { runInDurableObject } from "cloudflare:test";
import { BLOB_GRACE_MS, BlobBodies, createEngine, defineSchema, defineTable, makeId, mutationGeneric as mutation, newImportKey, restoresPrefix, seededRandom, v, type BlobBacklog, type Engine, type ImportBody } from "@freecorps/ember-server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BlobMover, type BlobBucket } from "../src/blobs.ts";
import { IMPORT_OBJECT_MS, sweepOrphans, type FileRpc, type OrphanSweepPage } from "../src/files.ts";
import { DoSqlDriver } from "../src/sql-driver.ts";
import { shardStub } from "./helpers.ts";

const DAY = 24 * 3_600_000;
const GRACE = BLOB_GRACE_MS;
const GRACES = [0, 3_600_000, 10 * DAY, GRACE, 45 * DAY];
/** How far back a restore goes. */
const REACH = 30 * DAY;
const schema = defineSchema({ tables: { notes: defineTable({ body: v.optional(v.blob()), more: v.optional(v.blob()) }) } });
const m = (handler: (ctx: any, a: any) => unknown) => mutation({ args: { id: v.optional(v.string()), doc: v.optional(v.unsafeAny()) }, handler: handler as never });
const functions = {
  t: {
    insert: m((ctx, { doc }) => ctx.db.insert("notes", doc)),
    patch: m((ctx, { id, doc }) => ctx.db.patch(id, doc)),
    copy: m((ctx, { id }) => ctx.db.insert("notes", { body: ctx.db.get(id).body })),
    remove: m((ctx, { id }) => ctx.db.delete(id)),
    undone: m((ctx, { doc }) => {
      ctx.db.insert("notes", doc);
      throw new Error("undone");
    }),
  },
};

type Op = { kind: "put" | "delete" | "list"; keys: string[]; /** Of a shard that has died since. */ orphan: () => boolean; bytes?: Uint8Array; end: (apply: boolean, ok: boolean) => void };
type How = "done" | "refused" | "done, answered with an error";

/** The row that an import makes for the key a body had. */
const isOld = (r: Row) => r.id.startsWith("_old_");
type Row = { id: string; key: string; state: string; size: number; refcount: number; zero_since: number | null };
/** The database as it was from one moment to another. */
type Past = {
  until: number;
  tables: Array<{ sql: string; name: string; rows: Array<Record<string, SqlStorageValue>> }>;
  indexes: string[];
  /** The objects of the bodies that a document holds in it. */
  needs: string[];
};

const OURS = "name NOT LIKE '\\_cf\\_%' ESCAPE '\\' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\'";

class World {
  readonly objects = new Map<string, Uint8Array>();
  readonly uploaded = new Map<string, number>();
  /** What was ever put under each key. */
  private readonly bodyOf = new Map<string, string>();
  readonly ops: Op[] = [];
  /** What each body holds, by its id. */
  readonly written = new Map<string, string>();
  readonly docs: string[] = [];
  /** Objects that a put of a shard that died wrote when their body was already gone: nobody could wait for it. */
  readonly late = new Set<string>();
  driver!: DoSqlDriver;
  engine!: Engine;
  mover!: BlobMover;
  stats = { blobsCopied: 0, blobsCollected: 0, imported: 0, replaced: 0, bare: 0, missing: 0, refused: 0, revived: 0 };
  /** What the deploy that runs says. */
  grace = GRACE;
  /** Keys whose delete a shard has asked R2 for, whatever became of it: nothing may name them again. */
  private readonly sent = new Set<string>();
  /** Bodies whose documents came without them, or whose import did not end within the grace: these may be missing. */
  private readonly bare = new Set<string>();
  /** Since when a body that an import brought waits for its end. */
  private readonly waits = new Map<string, number>();
  alarmAt: number | null = null;
  private turn: symbol | null = null;
  /** R2 owes an answer, an alarm is set, or its turn goes on. */
  get busy(): boolean {
    return this.ops.length > 0 || this.alarmAt !== null || this.turn !== null;
  }
  private life = 0;
  /** The deploy that runs refuses this shard's migration. */
  refused = false;
  private n = 0;

  private made: { n: number; all: Array<{ type: string; name: string; sql: string }> } | null = null;
  /** The states of the last 30 days, the one of now last. */
  readonly past: Past[] = [];
  /** The restore that is reserved or scheduled, and where it goes. */
  restoring: string | null = null;
  scheduled: Past | null = null;
  /** Restores that were applied, and that nobody has finished. */
  readonly unfinished: string[] = [];
  restores = 0;
  restored = 0;
  /** R2's lists are operations too (else they are answered at once). */
  slowLists = false;
  readonly sweeps: Array<OrphanSweepPage | "failed"> = [];

  constructor(private readonly state: DurableObjectState, readonly random: () => number, private readonly graces = false) {
    const { sql } = state.storage;
    // The object is a real shard of the test's app: its tables are not wanted (a virtual one takes its own with it).
    const theirs = sql.exec(`SELECT name FROM sqlite_master WHERE type = 'table' AND ${OURS} ORDER BY sql LIKE 'CREATE VIRTUAL%' DESC`).toArray();
    for (const t of theirs) sql.exec(`DROP TABLE IF EXISTS "${String(t.name)}"`);
    sql.exec("CREATE TABLE test_meta (k TEXT PRIMARY KEY, v TEXT NOT NULL) STRICT");
    this.boot();
    // Imports find the table ready, in every state.
    this.engine.importer.begin({ tables: ["notes"] });
    this.keep();
  }

  // ---------------------------------------------------------------------------------- imports

  /** As `PUT import/body`: the Worker writes, whatever the shard does. */
  upload(id: string): string {
    const key = newImportKey("org:a", id);
    const text = this.written.get(id)!;
    this.bodyOf.set(key, text);
    this.objects.set(key, new TextEncoder().encode(text));
    this.uploaded.set(key, Date.now());
    return key;
  }
  /** As `POST import/bodies`, with the key of the upload of a large one. The ids that the shard asks for. */
  importRows(bodies: ReadonlyMap<string, string>): string[] {
    const rows = [...bodies].map(([id, key]): ImportBody => {
      const bytes = new TextEncoder().encode(this.written.get(id)!);
      return { id, size: bytes.byteLength, text: true, table: "notes", createdAt: 1, ...(bytes.byteLength > 16_384 ? { key } : { bytes }) };
    });
    const objects = new Map(rows.flatMap((r) => (r.key !== undefined && this.objects.has(r.key) ? [[r.key, { size: this.objects.get(r.key)!.byteLength, uploaded: this.uploaded.get(r.key)! }] as const] : [])));
    const old = this.rows().filter(isOld).length;
    const { need } = this.engine.importer.bodies(rows, { objects, maxAgeMs: IMPORT_OBJECT_MS });
    this.stats.replaced += this.rows().filter(isOld).length - old;
    this.stats.imported += bodies.size - need.length;
    this.mover.imported();
    this.arm();
    this.keep();
    return need;
  }
  /** A document for each body; `without`: whose body the import does not bring. */
  batch(ids: Iterable<string>, without = false): void {
    for (const id of ids) {
      if (without) this.bare.add(id);
      else this.waits.set(id, Date.now());
    }
    const docs = [...ids].map((id) => ({ _id: makeId("notes", Date.now(), this.random), _creationTime: Date.now(), body: { id, size: new TextEncoder().encode(this.written.get(id)!).byteLength } }));
    const before = new Map(this.rows().map((r) => [r.id, r]));
    expect(this.engine.importer.documents("notes", docs)).toEqual({ written: docs.length, invalid: [] });
    // A body that waited and is not gone waits no more: nobody collects it before the end of the import counts it.
    const after = new Map(this.rows().map((r) => [r.id, r]));
    for (const { body } of docs) {
      const was = before.get(body.id);
      if (!was) continue;
      expect(after.get(body.id), "what a batch does to a body it names").toMatchObject(this.gone(was) ? was : { ...was, zero_since: null });
      if (was.zero_since !== null && !this.gone(was)) this.stats.revived++;
    }
    this.docs.push(...docs.map((d) => d._id));
    if (without) this.stats.bare += docs.length;
    this.keep();
  }
  /** What the shard wrote down of the deletes it asked for. */
  private noted(): number {
    return Number(this.driver.exec(`SELECT "value" FROM "_ember_meta" WHERE "key" = 'blobs_gone'`).rows[0]?.value ?? -1);
  }
  /** Whether nothing may refer to this body again. */
  private gone(r: Row | undefined): boolean {
    return !r || (r.refcount === 0 && r.zero_since !== null && (this.sent.has(r.key) || r.zero_since <= Math.max(this.noted(), Date.now() - Math.min(this.grace, 30.5 * DAY))));
  }
  /** Refused only when the body is gone. */
  copy(doc: string): void {
    const { body } = this.read(doc);
    const row = body && this.rows().find((r) => r.id === body.id);
    const gone = body !== undefined && this.gone(row);
    let refused = false;
    try {
      this.docs.push(this.run("copy", { id: doc }));
    } catch (e) {
      if ((e as { code?: string }).code !== "BlobRefUnknown") throw e;
      refused = true;
      this.stats.refused++;
    }
    expect(refused, "whether a copy is refused").toBe(gone);
    if (!refused && row && row.zero_since !== null) this.stats.revived++;
  }
  /** The end of an import, or the count of one that nobody ended: every body that a document names has its references, or is gone, and then it is said. */
  endImport(by: "finish" | "settle" = "finish"): void {
    const before = new Map(this.rows().map((r) => [r.id, r]));
    const named = new Map<string, number>();
    for (const id of this.all()) named.set(id, (named.get(id) ?? 0) + 1);
    const settled = by === "settle" ? this.engine.importer.settle() : null;
    const missingFiles = settled ? settled.missing : this.engine.importer.finish().missingFiles;
    const missing = [...named.keys()].filter((id) => this.gone(before.get(id)));
    if (missingFiles || this.waits.size || missing.length) {
      expect(missingFiles?.count ?? 0, "what finish says is missing").toBe(missing.length);
      const after = new Map(this.rows().map((r) => [r.id, r]));
      for (const [id, n] of named) {
        if (missing.includes(id)) expect(after.get(id), "what is gone stays as it is").toEqual(before.get(id));
        else expect(after.get(id)).toMatchObject({ refcount: n, zero_since: null });
        if (before.get(id)?.zero_since != null && after.get(id)!.refcount) this.stats.revived++;
      }
    }
    for (const id of missing) {
      const since = this.waits.get(id);
      if (!this.bare.has(id) && !(since !== undefined && since + this.grace <= Date.now())) expect.fail(`finish: ${id} is missing, and the import brought it`);
      this.bare.add(id);
    }
    this.stats.missing += missing.length;
    this.waits.clear();
    this.mover.changed();
    this.arm();
    this.keep();
  }
  importDocs(ids: Iterable<string>): void {
    this.batch(ids);
    this.endImport();
    this.arm();
    this.keep();
  }

  // ---------------------------------------------------------------------------------- restores

  /** The state of now can be restored from now on. */
  keep(): void {
    const { sql } = this.state.storage;
    const last = this.past.at(-1);
    if (last) last.until = Date.now();
    const n = Number(sql.exec("SELECT count(*) AS n FROM sqlite_master").one().n);
    if (n !== this.made?.n) this.made = { n, all: sql.exec(`SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL AND ${OURS}`).toArray() as never };
    const tables = this.made.all.filter((t) => t.type === "table").map((t) => ({ sql: t.sql, name: t.name, rows: sql.exec(`SELECT * FROM "${t.name}"`).toArray() }));
    const files = (tables.find((t) => t.name === "_files")?.rows ?? []) as unknown as Row[];
    this.past.push({ until: Number.POSITIVE_INFINITY, tables, indexes: this.made.all.filter((t) => t.type === "index").map((t) => t.sql), needs: files.filter((f) => f.refcount > 0 && f.state === "stored").map((f) => f.key) });
  }
  reachable(): Past[] {
    while (this.past[0]!.until < Date.now() - REACH) this.past.shift();
    return this.past;
  }
  private load(p: Past): void {
    // (Its imports may have been under way for as long as it is old.)
    const files = (p.tables.find((t) => t.name === "_files")?.rows ?? []) as unknown as Row[];
    for (const f of files) if (f.refcount === 0 && f.zero_since === null) this.waits.set(f.id, 0);
    const { sql } = this.state.storage;
    this.state.storage.transactionSync(() => {
      for (const t of this.past.at(-1)!.tables) sql.exec(`DROP TABLE "${t.name}"`);
      for (const t of p.tables) {
        sql.exec(t.sql);
        for (const row of t.rows) {
          const cols = Object.keys(row);
          sql.exec(`INSERT INTO "${t.name}" (${cols.map((c) => `"${c}"`).join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`, ...Object.values(row));
        }
      }
      for (const i of p.indexes) sql.exec(i);
    });
  }
  /** As `restorePrepare`: the mark first, and with it in R2 the restore is scheduled. The object restarts when it is killed. */
  async askRestore(to: () => Past, mark = true): Promise<void> {
    if (this.restoring) return;
    const nonce = (this.restoring = `n${++this.restores}`);
    const { life } = this;
    void (mark ? this.mover.markRestore(nonce) : Promise.resolve()).then(
      () => void (life === this.life && (this.scheduled = to())),
      () => {
        if (life !== this.life) return;
        this.restoring = null;
        this.outcome(nonce, "failed");
      },
    );
    await this.settle();
  }
  private outcome(nonce: string, stage: string): void {
    this.driver.exec("INSERT OR REPLACE INTO test_meta VALUES (?, ?)", `restore:${nonce}`, JSON.stringify({ stage, at: Date.now() }));
    this.mover.restored();
  }
  /** As `restoreFinish`: whenever the caller, or the System object after it, comes to it. */
  finish(): void {
    this.outcome(this.unfinished.shift()!, "done");
    this.mover.changed();
    this.arm();
  }

  /** `ember files orphans --delete`, over the whole bucket. */
  async sweep(): Promise<void> {
    const worker = {
      list: async () => ({ objects: [...this.objects].map(([key, b]) => ({ key, size: b.byteLength, uploaded: new Date(this.uploaded.get(key)!) })), truncated: false }),
      delete: (keys: string[]) => this.op("delete", [...keys], undefined, () => true),
    } as unknown as R2Bucket;
    const rpc = {
      // As `Shard.blobOrphans`.
      blobOrphans: async (_shard: string, keys: string[]) => {
        const { mover } = this;
        try {
          if ((await mover.restoreHold(this.bucket(() => true))) > 0) return { ok: false, code: "restored", message: "" };
        } catch {
          return { ok: false, code: "StorageError", message: "" };
        }
        return mover === this.mover ? { ok: true, value: this.bodies().withoutRow(keys) } : { ok: false, code: "gone", message: "" };
      },
    } as unknown as FileRpc;
    void sweepOrphans(worker, () => rpc, () => true, { delete: true, graceMs: 0, now: Date.now() }).then((p) => this.sweeps.push(p), () => this.sweeps.push("failed"));
    await this.settle();
  }

  private bucket(alive: () => boolean): BlobBucket {
    return {
      put: (key, bytes) => this.op("put", [key], bytes.slice()),
      delete: (keys) => {
        for (const key of keys) this.sent.add(key);
        return this.op("delete", [...keys]);
      },
      list: async ({ prefix }) => {
        if (this.slowLists) await this.op("list", [prefix]);
        if (!alive()) throw new Error("dead");
        return { objects: [...this.objects.keys()].filter((key) => key.startsWith(prefix)).map((key) => ({ key })), truncated: false };
      },
    };
  }

  boot(): void {
    const life = ++this.life;
    if (this.graces) this.grace = GRACES[Math.floor(this.random() * GRACES.length)]!;
    this.driver = new DoSqlDriver(this.state.storage);
    const { driver } = this;
    const alive = () => this.life === life;
    const blobBacklog: BlobBacklog = { bytes: undefined };
    const options = { shard: () => "org:a", signer: null, blobGraceMs: this.grace, blobBacklog, onWrite: () => mover.changed() };
    const mover = new BlobMover({
      bodies: BlobBodies.ofDriver(this.driver, options),
      backlog: blobBacklog,
      bucket: () => (alive() ? this.bucket(alive) : null),
      // As shard.ts has them.
      restores: {
        prefix: () => restoresPrefix("org:a"),
        mayHaveBlobs: () => true,
        pending: () => this.restoring !== null,
        heard: (nonces, now) => {
          const has = (k: string) => driver.exec("SELECT 1 AS x FROM test_meta WHERE k = ?", k).rows.length > 0;
          for (const n of nonces) if (!has(`restore:${n}`) && !has(`blob_restored:${n}`)) driver.exec("INSERT INTO test_meta VALUES (?, ?)", `blob_restored:${n}`, JSON.stringify({ at: now }));
        },
        lastAt: () => {
          const at = driver.exec("SELECT v FROM test_meta").rows.map((x) => JSON.parse(String(x.v)) as { at: number; stage?: string }).filter((x) => x.stage !== "failed").map((x) => x.at);
          return at.length ? Math.max(...at) : null;
        },
      },
      mayWrite: () => !this.refused,
      transaction: (fn) => {
        if (!alive()) throw new Error("dead");
        return this.driver.transaction(fn);
      },
      arm: () => alive() && this.arm(),
      background: () => undefined,
      stats: this.stats,
    });
    this.mover = mover;
    this.engine = createEngine({ schema, functions, driver: this.driver, now: () => Date.now(), random: this.random, storage: options });
    this.engine.migrate();
  }

  /**
   * The shard dies: what is in memory is gone, the platform runs an alarm that did not end again, and what R2 was asked for goes on.
   * The next start sets no alarm: the one that is set has to do.
   */
  kill(refused = this.refused): void {
    this.refused = refused;
    if (this.turn) this.alarmAt = Date.now() + 2000;
    this.turn = null;
    this.restoring = null;
    if (this.scheduled) {
      // What the platform makes of the alarm is not known: none, until the restore is finished.
      this.keep();
      this.load(this.scheduled);
      this.scheduled = null;
      this.unfinished.push(`n${this.restores}`);
      this.restored++;
      this.alarmAt = null;
    }
    this.boot();
    this.keep();
    this.docs.splice(0, this.docs.length, ...this.inside((ctx) => ctx.db.query("notes").collect().map((d: any) => d._id as string)));
  }

  arm(): void {
    const at = this.mover.nextAt(Date.now());
    // (A refused shard's floor: shard.ts, REFUSED_ALARM_MS.)
    this.alarmAt = at.length ? Math.max(Math.min(...at), Date.now() + (this.refused ? 300_000 : 1)) : null;
  }

  async alarm(): Promise<void> {
    if (this.turn || this.alarmAt === null || this.alarmAt > Date.now()) return;
    const life = this.life;
    const turn = (this.turn = Symbol());
    this.alarmAt = null;
    this.mover.beginTurn(Date.now());
    if (this.refused) {
      this.turn = null;
      return this.arm();
    }
    const ended = this.mover.collect().then(() => {
      if (this.life !== life || this.turn !== turn) return;
      this.turn = null;
      this.arm();
    });
    void ended;
    await this.settle();
  }

  private op(kind: Op["kind"], keys: string[], bytes?: Uint8Array, orphan?: () => boolean): Promise<void> {
    const { life } = this;
    return new Promise((resolve, reject) => {
      this.ops.push({
        kind, keys, orphan: orphan ?? (() => life !== this.life),
        ...(bytes ? { bytes } : {}),
        end: (apply, ok) => {
          for (const key of apply && kind !== "list" ? keys : []) {
            if (kind === "delete") this.objects.delete(key);
            else {
              const text = new TextDecoder().decode(bytes);
              if ((this.bodyOf.get(key) ?? text) !== text) expect.fail(`another body under ${key}`);
              this.bodyOf.set(key, text);
              this.objects.set(key, bytes!);
              this.uploaded.set(key, Date.now());
              if (life !== this.life && !this.rows().some((r) => r.key === key)) this.late.add(key);
            }
          }
          if (ok) resolve();
          else reject(new Error("R2 failed (test)"));
        },
      });
    });
  }

  async end(i: number, how: How): Promise<void> {
    const [op] = this.ops.splice(i, 1);
    op?.end(how !== "refused", how === "done");
    await this.settle();
  }

  /** Everything that needs no clock and no answer. */
  async settle(): Promise<void> {
    for (let i = 0; i < 25; i++) await Promise.resolve();
  }
  async pass(ms: number): Promise<void> {
    await vi.advanceTimersByTimeAsync(ms);
    await this.settle();
  }

  run(fn: string, args: object): string {
    const { value } = this.engine.runMutation(`t:${fn}`, args);
    this.arm();
    this.keep();
    return value as string;
  }
  content(large: boolean): string {
    return `${++this.n} `.padEnd(large ? 17_000 + Math.floor(this.random() * 5) : 10, "x");
  }
  /** Notes what the bodies of `id` hold. */
  wrote(id: string, doc: Record<string, string>): void {
    const row = JSON.parse(JSON.stringify(this.read(id))) as Record<string, { id: string }>;
    for (const [f, text] of Object.entries(doc)) this.written.set(row[f]!.id, text);
  }
  inside<T>(f: (ctx: any) => T): T {
    let out: T;
    this.engine.runMutation(mutation({ handler: ((ctx: any) => void (out = f(ctx))) as never }) as never, {});
    return out!;
  }
  read(id: string): Record<string, { id: string }> {
    return this.inside((ctx) => ctx.db.get(id));
  }
  /** The bodies that the documents name. */
  all(): string[] {
    return this.inside((ctx) => ctx.db.query("notes").collect().flatMap((d: any) => [d.body, d.more].flatMap((x) => (x ? [x.id] : []))));
  }
  bodies(): BlobBodies {
    return BlobBodies.ofDriver(this.driver, { shard: () => "org:a" });
  }

  rows(): Row[] {
    return this.driver.exec(`SELECT "id", "key", "state", "size", "refcount", "zero_since" FROM "_files"`).rows as never;
  }

  check(where: string): void {
    const rows = this.rows();
    const byId = new Map(rows.map((r) => [r.id, r]));
    const late = (id: string) => (this.waits.get(id) ?? Number.POSITIVE_INFINITY) + this.grace <= Date.now();
    for (const x of this.all()) if (!byId.has(x) && !this.bare.has(x) && !late(x)) expect.fail(`${where}: the body ${x} of a document has no row`);
    let left = false;
    const noted = this.noted();
    for (const r of rows) {
      const old = r.refcount === 0 && r.zero_since !== null && r.zero_since <= Math.max(noted, Date.now() - this.grace);
      if (r.refcount > 0 && this.sent.has(r.key)) expect.fail(`${where}: ${r.id} has a reference, and the delete of its object was asked for`);
      left ||= old || (r.state === "local" && r.size > 16_384);
      // (The object of an old key may never have been written.)
      if (old || isOld(r)) continue;
      const bytes = this.bodies().read(r.id)?.bytes ?? this.objects.get(r.key);
      if (!bytes || new TextDecoder().decode(bytes) !== this.written.get(r.id)) expect.fail(`${where}: the body ${r.id} is ${bytes ? "another one" : "gone"} (${r.state}, ${r.refcount} references)`);
    }
    if (!this.graces) for (const p of [...this.reachable(), ...(this.scheduled ? [this.scheduled] : [])])
      for (const key of p.needs) if (!this.objects.has(key)) expect.fail(`${where}: a state that can be restored has the body of ${key} in a document, and its object is gone`);
    // Whoever restored it finishes that, and arms.
    if (left && !this.unfinished.length) expect(this.alarmAt !== null || this.turn !== null, `${where}: work is left, so an alarm is set`).toBe(true);
  }
}

const HOW: How[] = ["done", "done", "done", "refused", "done, answered with an error"];

async function play(state: DurableObjectState, seed: number, steps: number, graces = false) {
  const random = seededRandom(seed);
  const pick = (n: number) => Math.floor(random() * n);
  const w = new World(state, random, graces);
  w.slowLists = true;
  let kills = 0;
  for (let i = 0; i < steps; i++) {
    const x = random();
    const doc = () => w.docs[pick(w.docs.length)]!;
    let did: string;
    const y = random();
    if (y < 0.07 && graces) {
      w.kill();
      did = `a deploy with a grace of ${w.grace} ms`;
    } else if (y < 0.07) {
      await w.askRestore(() => w.reachable()[pick(w.past.length)]!);
      const mark = w.ops.findIndex((o) => o.keys[0]!.includes("/_restored/"));
      if (mark >= 0 && random() < 0.7) await w.end(mark, "done");
      did = "a restore is asked for";
    } else if (y < 0.15) {
      await w.sweep();
      // The shard may ask R2 for its restores first.
      const list = w.ops.findIndex((o) => o.kind === "list" && !o.orphan());
      if (list >= 0 && random() < 0.7) await w.end(list, "done");
      did = "sweep";
    } else if (y < 0.21 && !w.refused && w.written.size) {
      const known = [...w.written.keys()];
      const bodies = new Map([known.at(-1 - pick(Math.min(known.length, 6)))!, known[pick(known.length)]!].map((id) => [id, w.upload(id)]));
      did = "uploads that come to nothing";
      if (random() < 0.8) {
        expect(w.importRows(bodies)).toEqual([]);
        if (random() < 0.3) await w.end(pick(w.ops.length + 1), "done");
        w.batch(bodies.keys());
        did = "import";
        if (random() < 0.5) w.endImport(random() < 0.3 ? "settle" : "finish");
      }
    } else if (y < 0.26 && !w.refused && w.written.size) {
      // Most of them of a body that is leaving.
      const leaving = w.rows().filter((r) => r.zero_since !== null && !isOld(r)).map((r) => r.id);
      const known = leaving.length && random() < 0.8 ? leaving : [...w.written.keys()];
      const id = known[pick(known.length)]!;
      w.batch([id], true);
      did = "a document without its body";
      if (random() < 0.3) {
        w.run("remove", { id: w.docs.pop() });
        w.batch([id], true);
        did += ", deleted, and once more";
      }
      if (random() < 0.4) {
        w.copy(w.docs.at(-1)!);
        did += ", copied";
      }
      if (random() < 0.4) w.endImport(random() < 0.3 ? "settle" : "finish");
    } else if (y < 0.3 && !w.refused) {
      w.endImport();
      did = "the end of an import";
    } else if (y < 0.42 && w.unfinished.length) {
      w.finish();
      did = "a restore is finished";
    } else if (y < 0.6 && w.scheduled) {
      w.kill();
      did = "restored";
    } else if (w.refused && x < 0.44) {
      w.kill(false);
      did = "a good deploy";
    } else if (x < 0.02) {
      w.kill(true);
      kills++;
      did = "a deploy that refuses the migration";
    } else if (x < 0.2 || !w.docs.length) {
      const d: Record<string, string> = { body: w.content(random() < 0.8), ...(random() < 0.3 ? { more: w.content(true) } : {}) };
      const id = w.run("insert", { doc: d });
      w.docs.push(id);
      w.wrote(id, d);
      did = "insert";
    } else if (x < 0.27) {
      const id = doc();
      const d = { body: w.content(random() < 0.8) };
      w.run("patch", { id, doc: d });
      w.wrote(id, d);
      did = "replace";
    } else if (x < 0.32) {
      did = "copy";
      w.copy(doc());
    } else if (x < 0.42) {
      const [id] = w.docs.splice(pick(w.docs.length), 1);
      w.run("remove", { id });
      did = "remove";
    } else if (x < 0.44) {
      expect(() => w.run("undone", { doc: { body: w.content(true) } })).toThrow("undone");
      w.arm();
      did = "undone";
    } else if (x < 0.72 && w.ops.length) {
      const how = HOW[pick(HOW.length)]!;
      const at = pick(w.ops.length);
      did = `${w.ops[at]!.kind} ${how}`;
      // What a shard asked for before it died takes long to end, or it would never be late.
      if (w.ops[at]!.orphan() && random() < 0.8) did = "nothing";
      else await w.end(at, how);
    } else if (x < 0.78) {
      w.kill();
      kills++;
      did = "kill";
    } else {
      const ms = [100, 1500, 31_000, 70_000, DAY, 10 * DAY, GRACE / 2, GRACE][pick(8)]!;
      await w.pass(ms);
      await w.alarm();
      did = `${ms} ms`;
    }
    await w.settle();
    w.keep();
    w.check(`seed ${seed}, step ${i} (${did})`);
  }
  // R2 works from now on, and nobody writes: everything ends.
  w.slowLists = false;
  w.kill(false);
  const answer = async () => {
    while (w.ops.length) await w.end(0, "done");
    if (w.scheduled) w.kill();
    while (w.unfinished.length) w.finish();
  };
  await answer();
  w.endImport();
  let turns = 0;
  for (; turns < 60 && w.busy; turns++) {
    await answer();
    await w.pass(Math.max(1000, (w.alarmAt ?? 0) - Date.now()));
    await w.alarm();
    w.check(`seed ${seed}, the end ${turns}`);
  }
  expect(turns, `seed ${seed}: the alarm comes to rest`).toBeLessThan(20);
  const rows = w.rows();
  expect(rows.filter((r) => r.refcount === 0 || (r.state === "local" && r.size > 16_384)), `seed ${seed}: nothing is left`).toEqual([]);
  expect(w.driver.exec(`SELECT count(*) AS n FROM "_ember_blobs_new"`).rows[0]!.n).toBe(0);
  // What no row names any more is the sweep's.
  for (let i = 0; i < 2; i++) {
    await w.pass(Math.max(...GRACES) + DAY);
    await w.sweep();
    await answer();
    // The shard may hear only now of a restore that came to nothing, by a mark that landed late: it waits once more.
    const last = w.sweeps.at(-1)!;
    if (last === "failed" || !last.skipped.length) break;
  }
  expect([...w.objects.keys()].filter((k) => !k.startsWith(restoresPrefix("org:a"))).sort(), `seed ${seed}: the objects are those of the rows`).toEqual(w.rows().filter((r) => r.state === "stored").map((r) => r.key).sort());
  w.check(`seed ${seed}, after the last sweep`);
  const pages = w.sweeps.flatMap((p) => (p === "failed" ? [] : [p]));
  return { ...w.stats, kills, late: w.late.size, restored: w.restored, swept: pages.reduce((n, p) => n + p.deleted, 0), held: pages.filter((p) => p.skipped.some((x) => x.code === "restored")).length };
}

describe("a body is never lost", () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: 1_800_000_000_000 });
    vi.spyOn(crypto.subtle, "digest").mockImplementation(async () => new ArrayBuffer(32));
    vi.spyOn(console, "error").mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  const world = (f: (w: World) => Promise<void>) => runInDurableObject(shardStub(`blob-world-${crypto.randomUUID()}`), (_i, state) => f(new World(state, seededRandom(1))));
  const large = (w: World) => {
    const d = { body: w.content(true) };
    const id = w.run("insert", { doc: d });
    w.wrote(id, d);
    w.docs.push(id);
    return id;
  };

  it("a body whose put hangs does not hold back the others, and is not collected before that put has ended", () => world(async (w) => {
    const id = large(w);
    await w.settle();
    expect(w.ops.map((o) => o.kind)).toEqual(["put"]);
    // Past its 30 s: the next round puts it no second time (R2 has 4 of its connections at most), and others go on.
    await w.pass(32_000);
    large(w);
    await w.pass(2000);
    expect(w.ops.map((o) => o.keys[0])).toHaveLength(2);
    await w.end(1, "done");
    expect(w.rows().map((r) => r.state).sort()).toEqual(["local", "stored"]);
    w.run("remove", { id });
    w.docs.shift();
    for (let i = 0; i < 40; i++) {
      await w.pass(GRACE / 10);
      await w.alarm();
    }
    expect(w.rows(), "it waits for the put").toHaveLength(2);
    await w.end(0, "done");
    for (let i = 0; i < 400 && w.busy; i++) {
      await w.pass(60_000);
      await w.alarm();
      while (w.ops.length) await w.end(0, "done");
    }
    expect([w.rows().length, w.objects.size]).toEqual([1, 1]);
    w.check("the end");
  }));

  it("four puts that hang hold back the rest until one ends, and no fifth is made", () => world(async (w) => {
    for (let i = 0; i < 6; i++) large(w);
    await w.settle();
    for (let i = 0; i < 30; i++) {
      await w.pass(60_000);
      await w.alarm();
    }
    expect(w.ops).toHaveLength(4);
    await w.end(0, "done");
    expect(w.ops, "there is room again").toHaveLength(4);
    for (let i = 0; i < 100 && w.busy; i++) {
      while (w.ops.length) await w.end(0, "done");
      await w.pass(60_000);
      await w.alarm();
    }
    expect([w.rows().map((r) => r.state), w.objects.size]).toEqual([Array(6).fill("stored"), 6]);
  }));

  it("one body that R2 refuses does not hold back the others, and R2 is asked ever less often", () => world(async (w) => {
    const bad = w.read(large(w)).body!.id;
    for (let i = 0; i < 9; i++) large(w);
    let puts = 0;
    const answer = async () => {
      while (w.ops.length) {
        const isBad = w.ops[0]!.keys[0]!.endsWith(bad);
        if (isBad) puts++;
        await w.end(0, isBad ? "refused" : "done");
      }
    };
    await w.settle();
    await answer();
    for (let i = 0; i < 10; i++) {
      await w.pass(1000);
      await answer();
    }
    expect(w.rows().filter((r) => r.state === "local").map((r) => r.id)).toEqual([bad]);
    puts = 0;
    let turns = 0;
    for (let i = 0; i < 360; i++) {
      await w.pass(10_000);
      if (w.alarmAt !== null && w.alarmAt <= Date.now()) turns++;
      await w.alarm();
      await answer();
    }
    // An hour: every 4 to 5 minutes, after the first ones.
    expect(puts).toBeGreaterThan(10);
    expect(puts).toBeLessThan(22);
    expect(turns).toBeLessThan(22);
  }));

  it("one body that R2 refuses is put ever less often also while others go through all the time", () => world(async (w) => {
    const bad = w.read(large(w)).body!.id;
    let puts = 0;
    let good = 0;
    for (let i = 0; i < 600; i++) {
      large(w);
      await w.settle();
      while (w.ops.length) {
        const isBad = w.ops[0]!.keys[0]!.endsWith(bad);
        if (isBad) puts++;
        else good++;
        await w.end(0, isBad ? "refused" : "done");
      }
      await w.pass(1000);
      await w.alarm();
    }
    // Ten minutes, a body each second.
    expect(puts).toBeGreaterThan(5);
    expect(puts).toBeLessThan(15);
    expect(good).toBeGreaterThan(595);
  }));

  it("a put that hangs alone wakes the shard every five minutes, no more", () => world(async (w) => {
    large(w);
    await w.settle();
    let turns = 0;
    for (let i = 0; i < 360; i++) {
      await w.pass(10_000);
      if (w.alarmAt !== null && w.alarmAt <= Date.now()) turns++;
      await w.alarm();
    }
    expect(w.ops).toHaveLength(1);
    expect(turns).toBeGreaterThan(5);
    expect(turns).toBeLessThan(15);
    await w.end(0, "done");
    for (let i = 0; i < 40 && w.busy; i++) {
      while (w.ops.length) await w.end(0, "done");
      await w.pass(10_000);
      await w.alarm();
    }
    expect([w.rows().map((r) => r.state), w.busy]).toEqual([["stored"], false]);
  }));

  it("a put that hangs does not slow the collection of the others", () => world(async (w) => {
    large(w);
    await w.settle();
    for (let i = 0; i < 300; i++) w.docs.push(w.run("insert", { doc: { body: `${i}` } }));
    for (const id of w.docs) w.run("remove", { id });
    expect(w.rows()).toHaveLength(301);
    await w.pass(GRACE + 1000);
    const from = Date.now();
    for (let i = 0; i < 20 && w.rows().length > 1; i++) {
      await w.alarm();
      await w.pass(100);
    }
    expect(w.rows()).toHaveLength(1);
    expect(Date.now() - from, "one turn after the other").toBeLessThan(5000);
    // And the one that is left waits, without a turn each moment.
    let turns = 0;
    for (let i = 0; i < 600; i++) {
      if (w.alarmAt !== null && w.alarmAt <= Date.now()) turns++;
      await w.alarm();
      await w.pass(1000);
    }
    expect(turns).toBeLessThan(10);
  }));

  it("a delete that fails or hangs is tried again later, and the alarm waits for it", () => world(async (w) => {
    large(w);
    await w.settle();
    await w.end(0, "done");
    w.run("remove", { id: w.docs.pop() });
    await w.pass(GRACE + 60_000);
    let turns = 0;
    const deletes: string[] = [];
    for (let i = 0; i < 90; i++) {
      if (w.alarmAt !== null && w.alarmAt <= Date.now()) turns++;
      await w.alarm();
      for (const o of w.ops) deletes.push(o.kind);
      // Every other one hangs, for longer than it may.
      if (w.ops.length && deletes.length % 2) await w.end(0, "refused");
      else {
        await w.pass(31_000);
        if (w.ops.length) await w.end(0, "refused");
      }
      await w.pass(60_000);
    }
    expect(new Set(deletes)).toEqual(new Set(["delete"]));
    expect(turns, "in an hour and a half").toBeLessThan(10);
    expect([w.rows().length, w.objects.size]).toEqual([1, 1]);
    for (let i = 0; i < 5; i++) {
      await w.pass(3_600_000);
      await w.alarm();
      while (w.ops.length) await w.end(0, "done");
    }
    expect([w.rows().length, w.objects.size, w.alarmAt]).toEqual([0, 0, null]);
  }));

  describe("after a restore", () => {
    /** Time goes by, and R2 answers. */
    const days = async (w: World, n: number, how: (o: Op) => How = () => "done") => {
      const end = Date.now() + n * DAY;
      const answer = async () => {
        while (w.ops.length) await w.end(0, how(w.ops[0]!));
      };
      for (await answer(); Date.now() < end; await answer()) {
        await w.pass(Math.min(end - Date.now(), DAY / 2));
        await w.alarm();
        w.keep();
      }
      w.check(`day ${Math.round((Date.now() - 1_800_000_000_000) / DAY)}`);
    };
    /** Asked for, applied and finished at once. */
    const restore = async (w: World, to: Past, o: { mark?: boolean; finish?: boolean } = {}) => {
      await w.askRestore(() => to, o.mark ?? true);
      while (w.ops.length) await w.end(0, "done");
      w.kill();
      if (o.finish ?? true) w.finish();
      await w.settle();
    };
    const now = (w: World) => (w.keep(), w.past.at(-1)!);
    const objects = (w: World) => [...w.objects.keys()].filter((k) => !k.includes("/_restored/"));
    const last = (w: World) => w.sweeps.at(-1) as OrphanSweepPage;

    it("the sweep: restored to before the write, and that undone on day 33", () => world(async (w) => {
      const before = now(w);
      const id = large(w);
      await days(w, 29);
      await restore(w, before);
      const undo = w.past.at(-2)!;
      expect([w.rows(), objects(w).length]).toEqual([[], 1]);
      await days(w, 3);
      await w.sweep();
      expect([last(w).deleted, last(w).skipped.map((x) => x.code)]).toEqual([0, ["restored"]]);
      await days(w, 1);
      await restore(w, undo);
      expect(w.all()).toEqual([w.read(id).body!.id]);
      await days(w, 1);
      // Restored to before the write for good: 31 days later it goes.
      await restore(w, before);
      await days(w, 30.9);
      await w.sweep();
      expect(last(w).skipped).toHaveLength(1);
      await days(w, 0.2);
      await w.sweep();
      await days(w, 1);
      expect([last(w).deleted, objects(w)]).toEqual([1, []]);
    }));

    it("the collector: a delete undone, that undone, and on day 40 a restore to when the document was alive", () => world(async (w) => {
      const id = large(w);
      await days(w, 1);
      const alive = now(w);
      w.run("remove", { id });
      await days(w, 20);
      const deleted = now(w);
      await restore(w, alive);
      await days(w, 4);
      const alive2 = now(w);
      await days(w, 1);
      await restore(w, deleted);
      await days(w, 15);
      expect([w.rows().length, objects(w).length], "due since day 32").toEqual([1, 1]);
      await restore(w, alive2);
      expect(w.all()).toHaveLength(1);
      await days(w, 1);
      w.run("remove", { id });
      await days(w, 33);
      expect([w.rows(), objects(w)]).toEqual([[], []]);
    }));

    it("the restart comes 40 days after the restore was asked for, and its end days after that: the wait begins when the database hears of it", () => world(async (w) => {
      const id = large(w);
      await days(w, 1);
      w.run("remove", { id });
      await days(w, 1);
      const deleted = now(w);
      const other = large(w);
      await days(w, 1);
      await w.askRestore(() => deleted);
      while (w.ops.length) await w.end(0, "done");
      await days(w, 40);
      expect([w.rows().length, objects(w).length], "nothing goes while one is pending").toEqual([2, 2]);
      await w.sweep();
      expect(last(w).skipped).toMatchObject([{ code: "restored" }]);
      w.kill();
      const undo = w.past.at(-2)!;
      w.arm();
      await days(w, 5);
      expect([w.rows().length, objects(w).length], "nobody has finished it, and it has heard of it").toEqual([1, 2]);
      await restore(w, undo, { finish: false });
      expect(w.all()).toEqual([w.read(other).body!.id]);
      w.finish();
      w.finish();
      await days(w, 33);
      await w.sweep();
      await days(w, 1);
      expect(objects(w)).toHaveLength(1);
    }));

    it("without its mark in R2 it is not scheduled", () => world(async (w) => {
      const state = now(w);
      for (const how of ["refused", "done, answered with an error"] as const) {
        await w.askRestore(() => state);
        expect([w.ops[0]!.kind, w.scheduled]).toEqual(["put", null]);
        await w.end(0, how);
        expect([w.scheduled, w.restoring]).toEqual([null, null]);
      }
      // One that hangs, and lands when the restore was given up.
      await w.askRestore(() => state);
      await w.pass(31_000);
      expect([w.scheduled, w.restoring]).toEqual([null, null]);
      await w.end(0, "done");
      expect(w.scheduled).toBeNull();
      // None of them holds anything back.
      const id = large(w);
      await days(w, 1);
      w.run("remove", { id });
      await days(w, 32);
      expect(objects(w)).toEqual([]);
    }));

    it("R2 does not say which restores there were: nothing is deleted, and it is asked again", () => world(async (w) => {
      w.slowLists = true;
      const id = large(w);
      await days(w, 1);
      w.run("remove", { id });
      let lists = 0;
      const deaf = (o: Op): How => (o.kind === "list" ? (lists++, "refused") : "done");
      await days(w, 34, deaf);
      expect(lists).toBeGreaterThan(2);
      const sweep = async () => {
        await w.sweep();
        while (w.ops.length) await w.end(0, deaf(w.ops[0]!));
      };
      await sweep();
      expect([w.rows().length, objects(w).length, last(w).skipped]).toMatchObject([1, 1, [{ code: "StorageError" }]]);
      await days(w, 1);
      expect([w.rows(), objects(w)]).toEqual([[], []]);
    }));

    for (const kind of ["the sweep's answer", "the collector's list"] as const) {
      it(`one between ${kind} and the delete: no state it can bring back has the body in a document`, () => world(async (w) => {
        const before = now(w);
        const id = large(w);
        await days(w, 1);
        const sweeps = kind === "the sweep's answer";
        if (sweeps) await restore(w, before);
        else w.run("remove", { id });
        w.arm();
        await days(w, 30.9);
        await w.pass(0.2 * DAY);
        if (sweeps) await w.sweep();
        else await w.alarm();
        expect(w.ops.map((o) => o.kind)).toEqual(["delete"]);
        // Every state of the last 30 days, with the delete still under way, and then landed (`check` looks at all of them).
        w.check("under way");
        const states = [...w.reachable()];
        expect(states.length).toBeGreaterThan(1);
        for (const to of states) {
          await w.askRestore(() => to);
          await w.end(w.ops.findIndex((o) => o.kind === "put"), "done");
          w.kill();
          w.finish();
          expect(w.all()).toEqual([]);
        }
        await w.end(0, "done");
        expect(objects(w)).toEqual([]);
        w.check("landed");
        await days(w, 33);
      }));
    }

    it("one by a runtime that writes no mark: its outcome alone starts the wait", () => world(async (w) => {
      const id = large(w);
      await days(w, 1);
      w.run("remove", { id });
      await days(w, 25);
      const deleted = now(w);
      await days(w, 5);
      await restore(w, deleted, { mark: false });
      await days(w, 30);
      expect([w.rows().length, objects(w).length]).toEqual([1, 1]);
      await days(w, 2);
      expect([w.rows(), objects(w)]).toEqual([[], []]);
    }));

    it("the sweep leaves the object of a deleted document until the collector takes its row", () => world(async (w) => {
      const id = large(w);
      await days(w, 3);
      const before = now(w);
      w.run("remove", { id });
      await days(w, 5);
      await w.sweep();
      await days(w, 0.1);
      expect([last(w).deleted, last(w).skipped, objects(w).length]).toEqual([0, [], 1]);
      await restore(w, before);
      expect(w.all()).toHaveLength(1);
    }));

    describe("an import of a body that was deleted", () => {
      const bodyOf = (w: World, doc: string) => w.read(doc).body!.id;
      const again = (w: World, id: string) => {
        expect(w.importRows(new Map([[id, w.upload(id)]]))).toEqual([]);
        w.importDocs([id]);
      };
      const copied = async (w: World) => {
        await w.settle();
        await w.end(0, "done");
      };

      it("a put to its old key lands after it", () => world(async (w) => {
        const doc = large(w);
        const id = bodyOf(w, doc);
        await w.settle();
        w.kill();
        w.run("remove", { id: doc });
        await w.settle();
        const late = w.ops.find((o) => o.orphan())!;
        again(w, id);
        w.check("imported");
        await w.end(w.ops.indexOf(late), "done");
        // Its own shard's put has the old key, too, and does not count for the new one.
        await days(w, 2);
        expect(w.rows().map((r) => [r.state, r.refcount, isOld(r)]).sort()).toEqual([["stored", 0, true], ["stored", 1, false]]);
        expect(objects(w)).toHaveLength(2);
        await days(w, 32);
        expect(objects(w)).toEqual(w.rows().map((r) => r.key));
        w.check("the end");
      }));

      for (const dead of [false, true])
        it(`a delete of its object lands after it, ${dead ? "asked for by a shard that died" : "with its answer to the same shard"}`, () => world(async (w) => {
          const doc = large(w);
          const id = bodyOf(w, doc);
          await copied(w);
          await days(w, 1);
          w.run("remove", { id: doc });
          for (let i = 0; i < 80 && !w.ops.length; i++) {
            await w.pass(DAY / 2);
            await w.alarm();
          }
          expect(w.ops.map((o) => o.kind)).toEqual(["delete"]);
          if (dead) w.kill();
          again(w, id);
          await w.end(0, "done");
          w.check("landed");
          expect(objects(w)).toEqual(w.rows().filter((r) => !isOld(r)).map((r) => r.key));
          await days(w, 33);
          expect(w.rows()).toMatchObject([{ id, state: "stored", refcount: 1 }]);
          w.check("the end");
        }));

      for (const state of ["stored", "local"])
        it(`a restore to when the document was alive, its row ${state}`, () => world(async (w) => {
          const doc = large(w);
          const id = bodyOf(w, doc);
          if (state === "stored") await copied(w);
          const alive = now(w);
          expect(alive.needs).toHaveLength(state === "stored" ? 1 : 0);
          w.run("remove", { id: doc });
          again(w, id);
          await days(w, 5);
          await w.sweep();
          await days(w, 1);
          expect(last(w).skipped).toEqual([]);
          await restore(w, alive);
          expect(w.all()).toEqual([id]);
          await days(w, 40);
          await w.sweep();
          await days(w, 1);
          w.check("the end");
          expect(objects(w)).toEqual(w.rows().map((r) => r.key));
        }));

      it("a sweep between the upload and the row; an upload that is half a day old", () => world(async (w) => {
        const doc = large(w);
        const id = bodyOf(w, doc);
        await copied(w);
        w.run("remove", { id: doc });
        await days(w, 33);
        const key = w.upload(id);
        await w.pass(DAY / 2 - 1000);
        await w.sweep();
        expect([last(w).young, last(w).deleted]).toEqual([1, 0]);
        await w.pass(2000);
        expect(w.importRows(new Map([[id, key]]))).toEqual([id]);
        again(w, id);
        await days(w, 2);
        await w.sweep();
        await days(w, 0.1);
        expect(objects(w)).toEqual(w.rows().map((r) => r.key));
        w.check("the end");
      }));
    });

    it("a put that lands after its row was collected: the sweep takes the object, a day later", () => world(async (w) => {
      const id = large(w);
      await w.settle();
      w.kill();
      w.run("remove", { id });
      await w.settle();
      const orphan = w.ops.find((o) => o.orphan())!;
      for (let i = 0; i < 70; i++) {
        for (let j; (j = w.ops.findIndex((o) => o !== orphan)) >= 0; ) await w.end(j, "done");
        await w.pass(DAY / 2);
        await w.alarm();
      }
      expect([w.rows(), objects(w), w.ops]).toEqual([[], [], [orphan]]);
      await w.end(0, "done");
      await w.sweep();
      expect([last(w).young, objects(w).length]).toEqual([1, 1]);
      await days(w, 1.1);
      await w.sweep();
      await days(w, 0.1);
      expect(objects(w)).toEqual([]);
    }));
  });

  // (In three parts: each is some seconds here, and CI is slower.)
  for (const part of [0, 1, 2])
    it(`in random histories of writes, answers of R2, kills, restores, imports, sweeps and waits (${part + 1}/3)`, async () => {
      const sum = { blobsCopied: 0, blobsCollected: 0, imported: 0, replaced: 0, bare: 0, missing: 0, refused: 0, revived: 0, kills: 0, late: 0, restored: 0, swept: 0, held: 0 };
      for (let seed = 20 * part + 1; seed <= 20 * part + 20; seed++) {
        await runInDurableObject(shardStub(`blob-model-${seed}-${crypto.randomUUID()}`), async (_i, state) => {
          const r = await play(state, seed, 100);
          for (const k of Object.keys(sum) as Array<keyof typeof sum>) sum[k] += r[k];
        });
      }
      // It went everywhere.
      const least = { blobsCopied: 250, blobsCollected: 100, imported: 60, replaced: 5, bare: 40, missing: 10, refused: 5, revived: 5, kills: 80, late: 20, restored: 15, swept: 5, held: 10 };
      expect(Object.entries(least).filter(([k, n]) => sum[k as keyof typeof sum] < n), JSON.stringify(sum)).toEqual([]);
    }, 60_000);

  it("in random histories where each start may have another grace", async () => {
    const sum = { blobsCollected: 0, bare: 0, missing: 0, refused: 0, revived: 0 };
    for (let seed = 101; seed <= 125; seed++) {
      await runInDurableObject(shardStub(`blob-model-${seed}-${crypto.randomUUID()}`), async (_i, state) => {
        const r = await play(state, seed, 100, true);
        for (const k of Object.keys(sum) as Array<keyof typeof sum>) sum[k] += r[k];
      });
    }
    const least = { blobsCollected: 100, bare: 40, missing: 10, refused: 5, revived: 5 };
    expect(Object.entries(least).filter(([k, n]) => sum[k as keyof typeof sum] < n), JSON.stringify(sum)).toEqual([]);
  }, 60_000);
});
