// Bytes per document and the cost of a read and a write, per storage format, on one index-heavy table (#251). The formats
// hold the same documents (`storage-shape.ts`), written by the real engine over `node:sqlite`. SQLite's file format is the
// same as in a Durable Object's, so the bytes carry over; the times are the engine's on this machine, in memory: compare
// them with each other, not with production's.
//
//   (cd bench/megatenant && bun run bench:storage)      writes evidence/storage.{json,md} (storage-run.ts)
//
//   FORMATS=compact4,classicNative bun run bench:storage   writes evidence/storage-native.{json,md} (#225)
//
//   FORMATS=compact4,classicNative,classicToken bun run bench:storage   writes evidence/storage-roots.{json,md} (#225)
//
//   Add classicGuard to that comparison to isolate range SQL refusal (evidence/storage-guard.{json,md}).
//
// Environment: ROWS=50000 RUNS=5 SEED=251 FORMATS=compact4,compact4tied,upgraded,upgradedtied,compact3,compact2,imported,importedtied,classic,classicNative. Run it alone, under the heavy lock (AGENTS.md).
// The bytes are deterministic: two runs that differ in them are an error. The times are a median over RUNS, each with
// a database of its own, the formats taking turns.

import { createEngine, DocSetHash, indexOfKeyColumn, makeConvexId, mutationGeneric, queryGeneric, seededRandom, type Engine } from "@freecorps/ember-server";
import { createNodeSqliteDriver, type NodeSqliteDriver } from "@freecorps/ember-server/testing";
import { RANGE_ENGINE } from "../../packages/server/src/range-sql.ts";
import { rootRangeEngine } from "../../packages/server/src/range-storage.ts";
import { verifyRootTokens } from "./storage-token.ts";
import { percentile, spread } from "./stats.ts";
import { ORG, storageData, storageSchema, TABLE } from "./storage-shape.ts";

/** Cloudflare's limit for one Durable Object's SQLite, read as decimal: the smaller of the two readings of "10 GB". */
export const SHARD_LIMIT_BYTES = 10e9;

export const FORMATS = {
  /** New `.shard()` tables: compact format 4, whose keys leave out `_creationTime` and `_id`, and the shard key that leads them (`_s_*` columns). */
  compact4: "compact format 4 (new tables)",
  /** The same for a table without `.shard()`: only the first two are left out (`_t_*`). Here, a shard that does not know its name. */
  compact4tied: "compact format 4, without `.shard()`",
  /** A table of format 3 that `ember shards upgrade` took to each of those two: its rows were copied in the order of their creation. */
  upgraded: "format 3 upgraded to 4",
  upgradedtied: "format 3 upgraded to 4, without `.shard()`",
  /** Tables made before format 4, and with `compactFormat: 3`. */
  compact3: "compact format 3 (older tables)",
  /** Tables made before format 3: the `_k_by_creation_time` column is kept. */
  compact2: "compact format 2 (older still)",
  /** What `ember import convex` makes: Convex's ids, in a compact table that counts 1/4096 ms (#216), with `.shard()` and without. */
  imported: "imported from Convex",
  importedtied: "imported from Convex, without `.shard()`",
  /** What it made before that. */
  classic: "classic with Convex ids (older imports)",
  /** The full logical keys of #225 with the same native ids and insert path as compact4. No range metadata. */
  classicNative: "classic with native ids",
  classicGuard: "classic with native ids and range SQL refusal",
  /** Internal root engine only. Excluded from the default survey. */
  classicToken: "classic with native ids and an indexed root token",
} as const;
export type Format = keyof typeof FORMATS;

/** What is timed, and what each one does. */
export const OPS = {
  get: "`db.get`",
  unique: "`withIndex` on 2 fields, `.unique()`",
  take: "`withIndex` on 2 of 3 fields, `.take(50)`",
  page: "`paginate`, 50 per page, newest first",
  live: "the same page again, by its `endCursor`, as a list on screen reads it after a change",
  patch: "`patch` that moves the row in 4 indexes",
} as const;
export type Op = keyof typeof OPS;
const OP_NAMES = Object.keys(OPS) as Op[];
export type Timing = { n: number; p50: number; p99: number };

export type IndexBytes = { name: string; /** The B-tree, per document of the table. */ tree: number; /** The key's column in the row. */ column: number };
export interface StorageSize {
  rows: number;
  /** Everything the table takes: its B-tree and every index. */
  bytes: number;
  bytesPerDoc: number;
  /** The table's own B-tree, index key columns included. */
  tablePerDoc: number;
  /** What SQLite left empty in the table's pages: a row that does not fit goes to the next page, so this moves in steps. */
  tableUnusedPerDoc: number;
  /** The rows themselves (the table's payload), index key columns included. */
  rowPerDoc: number;
  /** Table and indexes without the empty space in their pages: what a format saves, whatever the rows' size. */
  usedPerDoc: number;
  /** Keys kept a second time, in the row. */
  keyColumnsPerDoc: number;
  indexesPerDoc: number;
  /** (indexes + key columns) over the rest of the row. */
  indexToDocument: number;
  docsIn10GB: number;
  indexes: IndexBytes[];
}
export interface StorageRun {
  format: Format;
  /** `DocSetHash` of the documents read back: equal over formats that keep the ids. */
  hash: string;
  indexedRoots?: { before: number; after: number };
  size: StorageSize;
  /** µs per document, in batches of `BATCH`. */
  insertUs: number;
  /** µs per call. */
  times: Record<Op, Timing>;
  upgrade?: Upgrade;
}
/** An upgrade of a table that exists (docs/design/key-format-4.md §6). */
export interface Upgrade {
  /** Per document, µs: the copy, what verifies it and the deletion of the old table. */
  us: number;
  /** The longest step, in ms. */
  stepMs: number;
  steps: number;
  /** What the dry run said over what `dbstat` says, before and after. */
  estimate: { before: number; after: number };
  /** The most that the database took, over what it took before. */
  peak: number;
  /** Rows written that it said, per document. */
  writes: number;
}

const BATCH = 100;
const PAGE = 50;
type Row = Record<string, unknown> & { _id: string; _creationTime: number };
// The benchmark names functions, tables and indexes at run time: there is no generated `api` to type them with.
type Ctx = { db: any };

const round = (x: number, d = 1) => Math.round(x * 10 ** d) / 10 ** d;

/** The size of `table`, from SQLite's own page accounting (`dbstat`). */
export function sizeOf(driver: NodeSqliteDriver, table: string): StorageSize {
  const all = (sql: string, ...p: string[]) => driver.db.prepare(sql).all(...p) as Array<Record<string, unknown>>;
  const rows = Number(all(`SELECT count(*) AS n FROM "${table}"`)[0]!.n);
  // `tbl_name`: the table's own B-tree, its indexes and the UNIQUE autoindex of classic storage.
  const objects = all(
    `SELECT m.name AS name, m.type AS type, sum(s.pgsize) AS bytes, sum(s.unused) AS unused, sum(s.payload) AS payload FROM dbstat s JOIN sqlite_master m ON m.name = s.name WHERE m.tbl_name = ? GROUP BY m.name, m.type ORDER BY m.name`,
    table,
  );
  const columns = all(`SELECT name FROM pragma_table_info(?)`, table).map((c) => String(c.name)).filter((c) => indexOfKeyColumn(c) !== undefined);
  const lengths = columns.length ? all(`SELECT ${columns.map((c) => `sum(length("${c}")) AS "${c}"`).join(", ")} FROM "${table}"`)[0]! : {};
  const per = (bytes: unknown) => Number(bytes ?? 0) / rows;
  const own = per(objects.find((o) => o.type === "table")?.bytes);
  const row = per(objects.find((o) => o.type === "table")?.payload);
  const unused = objects.reduce((n, o) => n + per(o.unused), 0);
  const trees = objects.filter((o) => o.type === "index");
  // (An upgraded table's indexes end in `__b`: storage.ts of the server.)
  const nameOf = (o: Record<string, unknown>) => String(o.name).replace(`${table}__`, "").replace(/__b$/, "");
  const names = new Set([...trees.map(nameOf), ...columns.map((c) => indexOfKeyColumn(c)!)]);
  const indexes = [...names].map((name) => ({
    name,
    tree: round(per(trees.find((o) => nameOf(o) === name)?.bytes)),
    column: round(columns.reduce((n, c) => n + (indexOfKeyColumn(c) === name ? per(lengths[c]) : 0), 0)),
  }));
  const indexesPerDoc = trees.reduce((n, o) => n + per(o.bytes), 0);
  const keyColumns = columns.reduce((n, c) => n + per(lengths[c]), 0);
  const bytesPerDoc = own + indexesPerDoc;
  return {
    rows,
    bytes: Math.round(bytesPerDoc * rows),
    bytesPerDoc: round(bytesPerDoc),
    tablePerDoc: round(own),
    tableUnusedPerDoc: round(per(objects.find((o) => o.type === "table")?.unused)),
    rowPerDoc: round(row),
    usedPerDoc: round(bytesPerDoc - unused),
    keyColumnsPerDoc: round(keyColumns),
    indexesPerDoc: round(indexesPerDoc),
    indexToDocument: round((indexesPerDoc + keyColumns) / (row - keyColumns), 2),
    docsIn10GB: Math.floor(SHARD_LIMIT_BYTES / bytesPerDoc),
    indexes: indexes.sort((a, b) => b.tree + b.column - (a.tree + a.column) || (a.name < b.name ? -1 : 1)),
  };
}

function open(format: Format, now: number, driver = createNodeSqliteDriver()): { engine: Engine; driver: NodeSqliteDriver } {
  const common = { schema: storageSchema, driver, now: () => now, random: seededRandom(1) };
  if (format === "classicToken") return { engine: rootRangeEngine(common, `org:${ORG}`, "create"), driver };
  const engine = createEngine({
    ...common,
    ...(format === "classicGuard" ? { [RANGE_ENGINE]: true as const } : {}),
    tableStorage: format === "classicNative" || format === "classicGuard" ? "classic" : "compact",
    compactFormat: format === "compact2" ? 2 : format === "compact3" || format === "classic" ? 3 : 4,
    shardName: () => (format.endsWith("tied") ? null : `org:${ORG}`),
  });
  engine.migrate();
  return { engine, driver };
}

/** The whole upgrade of `TABLE`, step by step as a shard's alarm does it. */
function upgrade(engine: Engine, driver: NodeSqliteDriver): Upgrade {
  const pages = () => Number((driver.db.prepare("SELECT page_count - freelist_count AS n FROM pragma_page_count(), pragma_freelist_count()").get() as { n: number }).n);
  const [before, was] = [sizeOf(driver, TABLE), pages()];
  const [plan] = engine.upgrade.queue([TABLE]);
  let [ms, stepMs, steps, peak] = [0, 0, 0, was];
  for (let done = false; !done; steps++) {
    const t = performance.now();
    done = engine.upgrade.step().done;
    const took = performance.now() - t;
    ms += took;
    stepMs = Math.max(stepMs, took);
    peak = Math.max(peak, pages());
  }
  const after = sizeOf(driver, TABLE);
  return { us: round((ms * 1000) / before.rows), stepMs: round(stepMs), steps, estimate: { before: round(plan!.bytes! / before.bytes, 2), after: round(plan!.after! / after.bytes, 2) }, peak: round(peak / was, 2), writes: plan!.writes! / before.rows };
}

/** One format, from an empty database: load, size, then the timed reads and writes. */
export function runStorage(format: Format, o: { rows: number; seed: number; samples?: number }): StorageRun {
  const data = storageData(o.rows, o.seed);
  const docs: Row[] = [];
  for (const r of data.rows({ tables: ["entries"], check: true })) docs.push(r.doc as Row);
  // The engine's clock is just after the newest document: ids are taken as they are, and no run depends on today.
  const now = docs.reduce((t, d) => Math.max(t, d._creationTime), 0) + 1000;
  const upgrades = format === "upgraded" || format === "upgradedtied";
  const { engine: first, driver } = open(upgrades ? "compact3" : format, now);
  let engine = first;
  try {
    const mutate = (fn: (ctx: Ctx) => unknown) => engine.runMutation(mutationGeneric({ handler: fn as never }) as never, {}).value;
    const query = (fn: (ctx: Ctx) => unknown) => engine.runQuery(queryGeneric({ handler: fn as never }) as never, {}).value;

    const imports = format === "classic" || format === "imported" || format === "importedtied";
    if (imports) {
      const random = seededRandom(o.seed);
      for (const d of docs) d._id = makeConvexId(10_001, random);
      engine.importer.begin({ foreignIds: { convex: { "10001": TABLE } }, tables: [TABLE] });
    }
    const indexed = format === "classicToken";
    const t0 = performance.now();
    for (let i = 0; i < docs.length; i += BATCH) {
      const batch = docs.slice(i, i + BATCH);
      if (imports) engine.importer.documents(TABLE, batch, { strict: true });
      else
        mutate((ctx) => {
          for (const { _id, _creationTime, ...fields } of batch) ctx.db.insert(TABLE, fields, { id: _id });
        });
    }
    const insertUs = round(((performance.now() - t0) * 1000) / docs.length);
    const before = indexed ? verifyRootTokens(driver, o.rows) : undefined;
    if (upgrades) ({ engine } = open(format, now, driver));
    const upgraded = upgrades ? upgrade(engine, driver) : undefined;
    const size = sizeOf(driver, TABLE);
    if (size.rows !== o.rows) throw new Error(`${format}: expected ${o.rows} rows, found ${size.rows}`);
    if (indexed || format === "classicGuard" || format === "classicNative" || format === "compact4") {
      const trees = new Set(size.indexes.filter((i) => i.tree > 0).map((i) => i.name));
      for (const name of ["by_creation_time", `sqlite_autoindex_${TABLE}_1`, "by_org"]) {
        if (trees.has(name) !== (format !== "compact4")) throw new Error(`${format}: unexpected layout for ${name}`);
      }
    }

    // Read back through the engine: a format that lost or changed a document is not a cheaper one.
    const hash = new DocSetHash();
    for (let cursor: string | null = null, done = false; !done; ) {
      // In pages: one query reads at most 16,384 documents.
      const r = query((ctx) => ctx.db.query(TABLE).paginate({ numItems: 1_000, cursor })) as { page: Row[]; isDone: boolean; continueCursor: string };
      for (const d of r.page) hash.add(d);
      cursor = r.continueCursor;
      done = r.isDone;
    }
    const want = new DocSetHash();
    for (const d of docs) want.add(d);
    if (hash.sum !== want.sum || hash.count !== docs.length) throw new Error(`${format}: ${hash.count} documents read back do not hash as the ${docs.length} written`);

    const samples = o.samples ?? 2_000;
    const pick = seededRandom(o.seed + 1);
    const any = () => docs[Math.floor(pick() * docs.length)]!;
    const time = (n: number, fn: () => unknown): Timing => {
      const us: number[] = [];
      // The first tenth warms the statements and the JIT up, and is not counted.
      for (let i = -Math.ceil(n / 10); i < n; i++) {
        const t = performance.now();
        fn();
        if (i >= 0) us.push((performance.now() - t) * 1000);
      }
      const sorted = Float64Array.from(us).sort();
      return { n, p50: round(percentile(sorted, 0.5)), p99: round(percentile(sorted, 0.99)) };
    };
    const get = time(samples, () => { const d = any(); return query((ctx) => ctx.db.get(d._id)); });
    const unique = time(samples, () => { const d = any(); return query((ctx) => ctx.db.query(TABLE).withIndex("by_org_number", (q: any) => q.eq("orgId", ORG).eq("number", d.number)).unique()); });
    const take = time(samples, () => { const d = any(); return query((ctx) => ctx.db.query(TABLE).withIndex("by_org_customer_issued", (q: any) => q.eq("orgId", ORG).eq("customerId", d.customerId)).take(PAGE)); });
    let cursor: string | null = null;
    const page = time(Math.ceil(samples / 4), () => {
      const r = query((ctx) => ctx.db.query(TABLE).withIndex("by_org_status_issued", (q: any) => q.eq("orgId", ORG).eq("status", "paid")).order("desc").paginate({ numItems: PAGE, cursor })) as { isDone: boolean; continueCursor: string };
      cursor = r.isDone ? null : r.continueCursor;
    });
    // (Every page has rows on both sides, so both ends are cursors.)
    const pages: Array<[string, string]> = [];
    for (let at: string | null = null; pages.length < 200; ) {
      const r = query((ctx) => ctx.db.query(TABLE).withIndex("by_org_status_issued", (q: any) => q.eq("orgId", ORG).eq("status", "paid")).order("desc").paginate({ numItems: PAGE, cursor: at })) as { isDone: boolean; continueCursor: string };
      if (r.isDone) break;
      if (at !== null) pages.push([at, r.continueCursor]);
      at = r.continueCursor;
    }
    if (!pages.length) throw new Error(`${o.rows} rows give no page with rows on both sides: set more ROWS`);
    let turn = 0;
    const live = time(Math.ceil(samples / 4), () => {
      const [from, to] = pages[turn++ % pages.length]!;
      return query((ctx) => ctx.db.query(TABLE).withIndex("by_org_status_issued", (q: any) => q.eq("orgId", ORG).eq("status", "paid")).order("desc").paginate({ numItems: PAGE, cursor: from, endCursor: to }));
    });
    // Moves the row in the four indexes on `status` and `issuedAt`. Last: it changes the data.
    const patch = time(samples, () => { const d = any(); return mutate((ctx) => ctx.db.patch(d._id, { status: pick() < 0.5 ? "open" : "paid", issuedAt: d.issuedAt as number + 1 })); });
    const tokens = before === undefined ? {} : { indexedRoots: { before, after: verifyRootTokens(driver, o.rows) } };
    return { format, hash: hash.sum, size, insertUs, ...tokens, times: { get, unique, take, page, live, patch }, ...(upgraded ? { upgrade: upgraded } : {}) };
  } finally {
    driver.close();
  }
}

export interface StorageSummary {
  format: Format;
  hash: string;
  size: StorageSize;
  insertUs: ReturnType<typeof spread>;
  /** Medians, in µs. */
  p50: Record<Op, ReturnType<typeof spread>>;
  /** The times are medians too. */
  upgrade?: Upgrade;
}

/** Folds the runs of each format: the bytes have to agree, the times are medians. */
export function summarizeStorage(runs: readonly StorageRun[]): StorageSummary[] {
  const out: StorageSummary[] = [];
  const baseline = runs.find((r) => r.format === "compact4");
  const classic = runs.find((r) => r.format === "classicNative");
  for (const r of runs) {
    if (classic && r.format === "classicGuard" && JSON.stringify(r.size) !== JSON.stringify(classic.size))
      throw new Error("Range SQL refusal changed classic storage");
    if (!baseline || (r.format !== "classicGuard" && r.format !== "classicNative" && r.format !== "classicToken" && r.format !== "compact4")) continue;
    if (r.hash !== baseline.hash || r.size.rows !== baseline.size.rows) throw new Error(`${r.format} and compact4 have different documents`);
    for (const op of OP_NAMES) {
      if (!(r.times[op].n > 0) || r.times[op].n !== baseline.times[op].n) throw new Error(`${r.format} and compact4 need matching ${op} samples`);
    }
  }
  for (const format of [...new Set(runs.map((r) => r.format))]) {
    const of = runs.filter((r) => r.format === format);
    const first = of[0]!;
    for (const r of of) if (r.hash !== first.hash || JSON.stringify(r.size) !== JSON.stringify(first.size)) throw new Error(`${format}: two runs differ in their documents or bytes`);
    const p50 = Object.fromEntries(OP_NAMES.map((op) => [op, spread(of.map((r) => r.times[op].p50))])) as StorageSummary["p50"];
    const median = (k: "us" | "stepMs") => spread(of.map((r) => r.upgrade![k]))!.median;
    out.push({ format, hash: first.hash, size: first.size, insertUs: spread(of.map((r) => r.insertUs)), p50, ...(first.upgrade ? { upgrade: { ...first.upgrade, us: median("us"), stepMs: median("stepMs") } } : {}) });
  }
  return out;
}
