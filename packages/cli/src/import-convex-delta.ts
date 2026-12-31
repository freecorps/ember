// `ember import convex --from-deployment <url> --deploy-key-env VAR [--since <cursor>] [--watch]` (PLAN §22 L4,
// contracts.md "Importing from Convex", delta mode). Convex's streaming export API (the one its Fivetran and Airbyte
// connectors use, public HTTP API docs): `GET /api/list_snapshot` walks a consistent snapshot (`snapshot`, `cursor`,
// `hasMore`; one table at a time here, parents before `via` children), then `GET /api/document_deltas` walks the change
// log from the snapshot's timestamp (`cursor`, `hasMore`; deletions are `{_id, _ts, _deleted: true}`, every value has
// `_table`). Authorization: `Convex <deploy key>`. Timestamps are nanoseconds (above 2^53): kept as strings.
//
// What a run did is kept in a local SQLite file (`.ember/import/convex-stream-<hash>.sqlite`), so a run resumes where the last
// one stopped; `--watch` keeps tailing until it is stopped (cutover). It can stop at any point, and be resumed with another
// `route`, so nothing in the file says that something was done before it was, and nothing is sent before the file says where to:
// - `routes`: the shard of each document as `import.config.ts` last gave it; `via` children find their parent's here.
// - `held`: every shard that may have a document. Written before the document is sent there; a row goes only once the shard
//   has answered the document's deletion. So wherever a run stopped, the next one that sees the document deletes it from
//   every shard but the one it goes to now. `gen` is the `--fresh` it was last sent in: a `--fresh` keeps these rows, and
//   after its snapshot deletes what the snapshot did not send again (`sweep`), but for a table that would lose all it had.
// - `unfinished`: the shards written to since their last `import/finish`.
// - `meta`: the snapshot and the place in it, or the delta cursor, saved with what the page's sending left in `held`: a page
//   that a run did not get through is read again, and applying it again is idempotent.

import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { encodeJson } from "@freecorps/ember-values";
import { convexTableNumber, type ForeignIds, type ImportDoc, type SchemaManifest } from "@freecorps/ember-server";
import type { Project } from "./config.ts";
import { onlyRun, openSqlite } from "./import-files.ts";
import { sendBodies, takeBodies, type OutBody } from "./import-bodies.ts";
import { AdminClient, finishImport, isCopy, loadImport, makePipeline, refuseCopies, type ImportTarget, type Routed, type RouteStore } from "./import-convex.ts";
import { checkCredentialUrl } from "./secure-url.ts";
import { directFetch } from "./direct-fetch.ts";

export interface ConvexDeltaOptions {
  project: Project;
  target: ImportTarget;
  /** The Convex deployment URL (`https://<name>.convex.cloud`). */
  deployment: string;
  deployKey: string;
  /** Start from this delta cursor (skips the snapshot). */
  since?: string;
  /** Keep polling the deltas until stopped. */
  watch?: boolean;
  /** Pause between rounds with `watch` (default 5 s). */
  intervalMs?: number;
  /** Tests: stop after this many delta rounds. */
  maxRounds?: number;
  /** Stops the watch loop (SIGINT in the CLI). */
  signal?: AbortSignal;
  strict?: boolean;
  fresh?: boolean;
  /** After a `--fresh`: also delete the documents of a table that would lose every one an earlier run sent, or that the deployment does not list. */
  deleteEmptied?: boolean;
  log?: (line: string) => void;
  /** For the Convex calls (tests); the Ember calls use `target.fetch`. */
  convexFetch?: typeof fetch;
}

export interface ConvexDeltaReport {
  /** `moved`, `deletes`: after an earlier import (`--fresh`), the documents that left a shard for another, and those that the snapshot did not send again. */
  snapshot: { done: boolean; documents: number; skipped: number; orphans: number; moved: number; deletes: number };
  deltas: { upserts: number; deletes: number; moved: number; ignored: number; orphans: number; rounds: number };
  invalid: number;
  /** Shards whose documents name files that they do not have (no file comes this way), those of earlier runs included. */
  missing?: string[];
  /** Documents of the shards written to whose `_creationTime` another one had: they are a few steps of 0.24 µs later. */
  moved?: number;
  /** Tables of which a `--fresh` found nothing that earlier runs sent, and how many of those documents are still there (`deleteEmptied`). */
  kept?: Record<string, number>;
  cursor: string | null;
  shards: string[];
  foreignIds: ForeignIds;
  stateFile: string;
}

/** What a `--fresh` left where it was, in words; null: nothing. */
export function deltaKept(r: Pick<ConvexDeltaReport, "kept">): string | null {
  const all = Object.entries(r.kept ?? {}).map(([table, n]) => `${n} of ${table}`);
  return all.length ? `documents that earlier runs sent, and that the deployment did not have at the last --fresh, are still there (${all.join(", ")}): --delete-emptied-tables deletes them` : null;
}

type Page = { values: Record<string, unknown>[]; hasMore: boolean; cursor: string | null; snapshot?: string };

/**
 * JSON with the envelope's big integers kept as strings: the response's own `snapshot` and `cursor`, and `_ts` of
 * each entry of `values`. Nothing inside a document is touched (a user field named `cursor` keeps its number).
 */
export function parseBig(text: string): Record<string, unknown> {
  type Frame = { arr: boolean; key: string | null; wantKey: boolean };
  const stack: Frame[] = [];
  const out: string[] = [];
  let from = 0;
  const big = (): boolean => {
    const [top, values, doc] = stack;
    if (stack.length === 1) return !top!.arr && (top!.key === "snapshot" || top!.key === "cursor");
    return stack.length === 3 && !top!.arr && top!.key === "values" && values!.arr && !doc!.arr && doc!.key === "_ts";
  };
  for (let i = 0; i < text.length; ) {
    const c = text.charCodeAt(i);
    const f = stack[stack.length - 1];
    if (c === 0x22 /* " */) {
      let j = i + 1;
      for (;;) {
        const q = text.indexOf('"', j);
        if (q < 0) throw new SyntaxError("Unterminated string in JSON");
        let k = q - 1;
        while (text.charCodeAt(k) === 0x5c /* \\ */) k--;
        j = q + 1;
        if ((q - 1 - k) % 2 === 0) break;
      }
      if (f && !f.arr && f.wantKey) f.key = JSON.parse(text.slice(i, j)) as string;
      i = j;
    } else if (c === 0x7b /* { */ || c === 0x5b /* [ */) {
      stack.push({ arr: c === 0x5b, key: null, wantKey: c === 0x7b });
      i++;
    } else if (c === 0x7d /* } */ || c === 0x5d /* ] */) {
      stack.pop();
      i++;
    } else if (c === 0x3a /* : */) {
      if (f) f.wantKey = false;
      i++;
    } else if (c === 0x2c /* , */) {
      if (f && !f.arr) f.wantKey = true;
      i++;
    } else if (c === 0x2d /* - */ || (c >= 0x30 && c <= 0x39)) {
      let j = i + 1;
      while (j < text.length && /[0-9.eE+-]/.test(text[j]!)) j++;
      if (big() && /^-?\d+$/.test(text.slice(i, j))) {
        out.push(text.slice(from, i), '"', text.slice(i, j), '"');
        from = j;
      }
      i = j;
    } else i++;
  }
  out.push(text.slice(from));
  return JSON.parse(out.join("")) as Record<string, unknown>;
}

/** Waits `ms`, or less when `signal` aborts; the abort listener is removed either way (one `--watch` round each). */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(t);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const t = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });
}

/** `get` is what every read of it goes through. */
export class ConvexStream {
  private readonly base: string;
  private readonly key: string;
  private readonly fetchImpl: typeof fetch;
  constructor(base: string, key: string, fetchImpl?: typeof fetch) {
    checkCredentialUrl(base, { what: "the Convex deploy key" });
    this.base = base;
    this.key = key;
    this.fetchImpl = directFetch(fetchImpl, "Convex");
  }

  async get(path: string, params: Record<string, string | undefined>): Promise<Record<string, unknown>> {
    const url = new URL(path, this.base);
    for (const [k, v] of Object.entries(params)) if (v !== undefined) url.searchParams.set(k, v);
    url.searchParams.set("format", "json");
    let last: Error | null = null;
    for (let attempt = 0; attempt < 4; attempt++) {
      if (attempt) await new Promise((r) => setTimeout(r, 300 * 2 ** attempt));
      try {
        const res = await this.fetchImpl(url, { headers: { authorization: `Convex ${this.key}`, accept: "application/json" } });
        const text = await res.text();
        if (res.ok) return parseBig(text);
        last = new Error(`Convex ${url.pathname}: ${res.status} ${text.slice(0, 300)}`);
        if (res.status < 500 && res.status !== 429) throw last;
      } catch (e) {
        // (With a `status`: a redirect, which would be one again.)
        if (e === last || (e as { status?: unknown }).status !== undefined) throw e;
        last = e as Error;
      }
    }
    throw last!;
  }

  /** Table names (`GET /api/json_schemas`). */
  async tables(): Promise<string[] | null> {
    try {
      return Object.keys(await this.get("/api/json_schemas", { deltaSchema: "true" }));
    } catch {
      return null;
    }
  }

  async listSnapshot(o: { tableName: string; snapshot?: string; cursor?: string }): Promise<Page> {
    const r = await this.get("/api/list_snapshot", { tableName: o.tableName, snapshot: o.snapshot, cursor: o.cursor });
    return { values: (r.values as Record<string, unknown>[]) ?? [], hasMore: r.hasMore === true, cursor: (r.cursor as string | null) ?? null, snapshot: String(r.snapshot) };
  }

  async documentDeltas(cursor: string): Promise<Page> {
    const r = await this.get("/api/document_deltas", { cursor });
    return { values: (r.values as Record<string, unknown>[]) ?? [], hasMore: r.hasMore === true, cursor: r.cursor === undefined || r.cursor === null ? cursor : String(r.cursor) };
  }
}

const strip = (v: Record<string, unknown>): Record<string, unknown> => {
  const { _table: _t, _ts: _s, _deleted: _d, _component: _c, ...doc } = v;
  return doc;
};

/** Upserts and deletes per (shard, table), the last operation per id winning; sent page by page. */
class Uploader {
  private readonly ops = new Map<string, Map<string, { doc: string; time: number; bodies: OutBody[] } | null>>();
  private readonly begun = new Map<string, number>();
  /** Written to since their last `finish`, those of a run that stopped before it included. */
  readonly touched = new Set<string>();
  readonly shards = new Set<string>();
  invalid = 0;
  private version = 0;
  private readonly admin: AdminClient;
  private foreign: ForeignIds;
  private readonly strict: boolean;
  private readonly log: (l: string) => void;
  /** What each shard's last `finish` said of files it does not have. */
  private readonly missing = new Map<string, string | null>();
  /** How many documents each shard's last `finish` counted at another time than theirs. */
  readonly moved = new Map<string, number>();
  /** The shards that lack files, those of earlier runs included. */
  readonly lacking = new Set<string>();

  private readonly manifest: SchemaManifest;

  constructor(admin: AdminClient, manifest: SchemaManifest, foreign: ForeignIds, strict: boolean, log: (l: string) => void) {
    this.manifest = manifest;
    this.admin = admin;
    this.foreign = foreign;
    this.strict = strict;
    this.log = log;
  }

  setForeign(f: ForeignIds) {
    this.foreign = f;
    this.version++;
  }

  private key = (shard: string, table: string) => `${shard}\u0000${table}`;

  upsert(shard: string, table: string, doc: ImportDoc) {
    let m = this.ops.get(this.key(shard, table));
    if (!m) this.ops.set(this.key(shard, table), (m = new Map()));
    m.delete(doc._id);
    const taken = takeBodies(this.manifest, table, doc);
    if (typeof taken !== "string") return void m.set(doc._id, { doc: encodeJson(taken.doc), time: doc._creationTime, bodies: taken.bodies });
    if (this.strict) throw new Error(`invalid document ${doc._id} for ${table}: ${taken}`);
    this.refused(table, doc._id, shard, taken);
  }

  private refused(table: string, id: string | null, shard: string, message: string, quiet = false) {
    this.invalid++;
    if (!quiet) this.log(`invalid ${table} ${id ?? "?"} (${shard}): ${message}`);
  }

  delete(shard: string, table: string, id: string) {
    let m = this.ops.get(this.key(shard, table));
    if (!m) this.ops.set(this.key(shard, table), (m = new Map()));
    m.delete(id);
    m.set(id, null);
  }

  /** Before a (shard, table)'s first batch, and again when the id map grew: only that table is prepared for imported documents. */
  private async begin(shard: string, table: string) {
    const k = this.key(shard, table);
    if (this.begun.get(k) === this.version) return;
    await this.admin.call("POST", "/api/_ember/import/begin", { shard, foreignIds: this.foreign, tables: [table], blobs: true });
    this.begun.set(k, this.version);
  }

  /** The shards that the next `flush` writes to. */
  pending(): string[] {
    return [...new Set([...this.ops.keys()].map((k) => k.split("\u0000")[0]!))];
  }

  async flush(): Promise<void> {
    for (const [key, m] of [...this.ops]) {
      this.ops.delete(key);
      const [shard, table] = key.split("\u0000") as [string, string];
      await this.begin(shard, table);
      this.shards.add(shard);
      this.touched.add(shard);
      let docs: string[] = [];
      let deletes: string[] = [];
      let bodies: OutBody[] = [];
      let bytes = 0;
      const send = async () => {
        if (!docs.length && !deletes.length) return;
        // Before the documents that name them.
        await sendBodies(this.admin, shard, bodies);
        bodies = [];
        const body = `{"shard":${JSON.stringify(shard)},"table":${JSON.stringify(table)},${this.strict ? '"strict":true,' : ""}"docs":[${docs.join(",")}],"deletes":${JSON.stringify(deletes)}}`;
        const r = await this.admin.call<{ written: number; invalid: Array<{ id: string | null; message: string }> }>("POST", "/api/_ember/import/batch", new TextEncoder().encode(body), { "content-type": "application/json" });
        r.invalid.forEach((x, i) => this.refused(table, x.id, shard, x.message, i >= 5));
        docs = [];
        deletes = [];
        bytes = 0;
      };
      // In the order of time, as a table keeps them (docs/design/compact-import.md §4). Deletes first: they free their places.
      const order = [...m].sort(([a, x], [b, y]) => (x && y ? x.time - y.time || (a < b ? -1 : 1) : Number(!!x) - Number(!!y)));
      for (const [id, enc] of order) {
        if (enc === null) deletes.push(id);
        else {
          docs.push(enc.doc);
          bodies.push(...enc.bodies);
          bytes += enc.doc.length;
        }
        if (docs.length + deletes.length >= 500 || bytes >= 1_500_000) await send();
      }
      await send();
    }
  }

  /** `again`: also the shards that lacked something the last time, as a ZIP may have brought it since. `done`: after each shard. */
  async finish(again: boolean, done: (shard: string) => void): Promise<void> {
    for (const shard of [...new Set([...this.touched, ...(again ? this.lacking : [])])].sort()) {
      const { missing, moved } = await finishImport(this.admin, shard);
      this.moved.set(shard, moved);
      // With `--watch` each round ends here: said again only when it changed.
      if (missing && this.missing.get(shard) !== missing) this.log(`warning: ${missing}`);
      this.missing.set(shard, missing);
      if (missing) this.lacking.add(shard);
      else this.lacking.delete(shard);
      this.touched.delete(shard);
      done(shard);
    }
  }
}

export async function importConvexDeltas(o: ConvexDeltaOptions): Promise<ConvexDeltaReport> {
  const log = o.log ?? (() => {});
  const { manifest, config } = await loadImport(o.project);
  const convex = new ConvexStream(o.deployment, o.deployKey, o.convexFetch);
  const dir = join(o.project.stateDir, "import");
  mkdirSync(dir, { recursive: true });
  const stateFile = join(dir, `convex-stream-${createHash("sha256").update(`${o.deployment}\n${o.target.url}`).digest("hex").slice(0, 16)}.sqlite`);
  const release = onlyRun(stateFile.slice(0, -".sqlite".length), `this import (${o.deployment} into ${o.target.url})`);
  let db: DatabaseSync;
  try {
    db = openSqlite(stateFile);
  } catch (e) {
    release();
    throw e;
  }
  try {
    // Two transactions for each page, whose ids are all over the file: appended to a log (synced at each commit, as without one) and not
    // written in place, and the pages of a large table kept in memory.
    db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA cache_size = -65536");
    db.exec(
      `CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL); CREATE TABLE IF NOT EXISTS routes (id TEXT PRIMARY KEY, tbl TEXT NOT NULL, shard TEXT);
       CREATE TABLE IF NOT EXISTS held (id TEXT NOT NULL, tbl TEXT NOT NULL, shard TEXT NOT NULL, gen INTEGER NOT NULL, PRIMARY KEY (id, shard)) WITHOUT ROWID;
       CREATE TABLE IF NOT EXISTS unfinished (shard TEXT PRIMARY KEY)`,
    );
    const saved = (fn: () => void) => {
      db.exec("BEGIN");
      fn();
      db.exec("COMMIT");
    };
    const getMeta = (k: string) => (db.prepare(`SELECT value FROM meta WHERE key = ?`).get(k) as { value: string } | undefined)?.value;
    const setMeta = (k: string, v: string) => db.prepare(`INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value`).run(k, v);
    const getRoute = db.prepare(`SELECT shard FROM routes WHERE id = ?`);
    const putRoute = db.prepare(`INSERT INTO routes (id, tbl, shard) VALUES (?, ?, ?) ON CONFLICT (id) DO UPDATE SET tbl = excluded.tbl, shard = excluded.shard`);
    const delRoute = db.prepare(`DELETE FROM routes WHERE id = ?`);
    const getHeld = db.prepare(`SELECT tbl, shard, gen FROM held WHERE id = ?`);
    const putHeld = db.prepare(`INSERT INTO held (id, tbl, shard, gen) VALUES (?, ?, ?, ?) ON CONFLICT (id, shard) DO UPDATE SET gen = excluded.gen`);
    const delHeld = db.prepare(`DELETE FROM held WHERE id = ? AND shard = ?`);
    const putUnfinished = db.prepare(`INSERT OR IGNORE INTO unfinished (shard) VALUES (?)`);
    let gen = Number(getMeta("gen") ?? 0);
    // An earlier version keeps the routes alone: each names the shard its document was sent to.
    db.prepare(`INSERT INTO held (id, tbl, shard, gen) SELECT id, tbl, shard, ? FROM routes WHERE shard IS NOT NULL ON CONFLICT (id, shard) DO UPDATE SET gen = excluded.gen WHERE gen <> excluded.gen`).run(gen);
    const sent = db.prepare(`SELECT DISTINCT tbl AS "table", shard FROM held ORDER BY tbl, shard`).all() as Array<{ table: string; shard: string }>;
    // A `--fresh` that has not got through its snapshot: what it has not sent, and not deleted, is known in this file alone.
    // (An earlier version that went on with it has read the snapshot to its end, and knows nothing of the `sweep`: see below.)
    const partial = getMeta("fresh") !== undefined && getMeta("phase") !== "deltas";
    if (o.since && (partial || (o.fresh && sent.some((x) => isCopy(manifest, x.table, x.shard))))) {
      throw new Error(`--since skips the snapshot, and ${partial ? "the --fresh import that this state file records has not got through it" : "only the snapshot sends every document again"}: run it without --since${partial ? " (it resumes)" : ""} (${stateFile})`);
    }
    if (o.fresh) {
      gen++;
      saved(() => {
        // Rows of a copy are its source's to delete.
        for (const x of sent) if (isCopy(manifest, x.table, x.shard)) db.prepare(`DELETE FROM held WHERE tbl = ? AND shard = ?`).run(x.table, x.shard);
        db.exec(`DELETE FROM routes; DELETE FROM meta WHERE key NOT IN ('missing', 'kept')`);
        setMeta("gen", String(gen));
        if (!sent.length || o.since) return;
        setMeta("fresh", "1");
        setMeta("had", JSON.stringify(Object.fromEntries((db.prepare(`SELECT tbl, COUNT(DISTINCT id) AS n FROM held GROUP BY tbl`).all() as Array<{ tbl: string; n: number }>).map((x) => [x.tbl, x.n]))));
      });
    } else refuseCopies(manifest, sent);
    const store: RouteStore = {
      get: (id) => (getRoute.get(id) as { shard: string | null } | undefined)?.shard,
      set: (table, id, shard) => void putRoute.run(id, table, shard),
    };

    // Tables: the deployment's (json_schemas), the schema's, minus `skip`.
    const skip = new Set(config.skip ?? []);
    const remote = await convex.tables();
    const tables = Object.keys(manifest.tables).filter((t) => !t.includes("$") && !skip.has(t) && (!remote || remote.includes(t))).sort();
    for (const t of remote ?? []) if (!t.startsWith("_") && !manifest.tables[t] && !skip.has(t)) log(`warning: table ${t} of the deployment is not in ember/schema.ts: not imported`);
    const pipe = makePipeline(manifest, config, tables, store);
    const told = new Set<string>();
    const warnUnsure = (table: string) => {
      for (const w of pipe.unsure(table)) if (!told.has(w)) log(`warning: ${w}`), told.add(w);
    };
    const numbers: Record<string, string> = JSON.parse(getMeta("numbers") ?? "{}");
    const foreign = (): ForeignIds => ({ convex: { ...numbers } });
    const learn = (table: string, id: unknown): boolean => {
      const n = convexTableNumber(id);
      if (n === undefined || numbers[String(n)] === table) return false;
      numbers[String(n)] = table;
      setMeta("numbers", JSON.stringify(numbers));
      return true;
    };
    const up = new Uploader(new AdminClient(o.target), manifest, foreign(), !!o.strict, log);
    // Kept between runs: one that has nothing new for such a shard still says that it lacks files.
    for (const shard of JSON.parse(getMeta("missing") ?? "[]") as string[]) up.lacking.add(shard);
    for (const { shard } of db.prepare(`SELECT shard FROM unfinished`).all() as Array<{ shard: string }>) up.touched.add(shard);
    const finish = (again = false) =>
      up.finish(again, (shard) =>
        saved(() => {
          db.prepare(`DELETE FROM unfinished WHERE shard = ?`).run(shard);
          setMeta("missing", JSON.stringify([...up.lacking].sort()));
        }),
      );
    /** The shards that each document of a page is deleted from. */
    let placed = new Map<string, Set<string>>();
    /** A document's new place: deleted from every other shard that may have it. True: there was one. `swept`: a `sweep` follows. */
    const place = (table: string, id: string, r: Pick<Routed, "shard" | "why">, swept = false): boolean => {
      let gone = placed.get(id);
      if (!gone) placed.set(id, (gone = new Set()));
      let left = false;
      for (const h of getHeld.all(id) as Array<{ tbl: string; shard: string; gen: number }>) {
        // No route for want of its parent, which may be one that this state has not seen since a `--fresh`: not a reason to delete what was
        // sent before it. (The `sweep` does, once a whole snapshot has shown that there is none; so it does for each that has no shard
        // now, as it first says how many they are.)
        if (h.shard === r.shard || (h.gen < gen && (r.why === "orphan" || (swept && r.shard === null)))) continue;
        up.delete(h.shard, table, id);
        gone.add(h.shard);
        left = true;
      }
      if (r.shard !== null) {
        gone.delete(r.shard);
        putHeld.run(id, table, r.shard, gen);
      }
      return left;
    };
    /** `read` queues what a page asks for. In the file before it is sent: where to. After: where it no longer is, with `next`, the place after it. */
    const apply = async (read: () => void, next: () => void) => {
      placed = new Map();
      saved(() => {
        read();
        for (const shard of up.pending()) putUnfinished.run(shard);
      });
      await up.flush();
      saved(() => {
        for (const [id, gone] of placed) for (const shard of gone) delHeld.run(id, shard);
        next();
      });
    };
    const ours = (table: string) => !table.includes("$") && !!manifest.tables[table] && !skip.has(table);
    /** What a `--fresh` left in place: of each table, the documents last sent before that `gen`. */
    const kept: Record<string, number> = JSON.parse(getMeta("kept") ?? "{}");
    const older = (table: string, before: number) => (db.prepare(`SELECT COUNT(DISTINCT id) AS n FROM held WHERE tbl = ? AND gen < ?`).get(table, before) as { n: number }).n;
    /** Deletes the documents of `table` last sent before the `--fresh` `before`, from every shard that may have them. */
    const drop = async (table: string, before: number) => {
      for (let last = { id: "", shard: "" }; ; ) {
        const old = db.prepare(`SELECT id, shard FROM held WHERE (id, shard) > (?, ?) AND gen < ? AND tbl = ? ORDER BY id, shard LIMIT 5000`).all(last.id, last.shard, before, table) as Array<{ id: string; shard: string }>;
        if (!old.length) return;
        last = old.at(-1)!;
        await apply(
          () => {
            for (const h of old) up.delete(h.shard, table, h.id);
          },
          () => {
            for (const h of old) delHeld.run(h.id, h.shard);
          },
        );
        report.snapshot.deletes += old.length;
      }
    };
    /**
     * After the snapshot of a `--fresh`: what earlier runs sent, and the snapshot did not send again, goes from the shards that have it. Said
     * for every table before the first is deleted. A table that would lose all that it had keeps it, unless `deleteEmptied`: the deployment
     * may have been emptied since, or its list may lack the table.
     */
    const sweep = async () => {
      const had: Record<string, number> = JSON.parse(getMeta("had") ?? "{}");
      const go: string[] = [];
      for (const { tbl, n, now } of db.prepare(`SELECT tbl, COUNT(DISTINCT CASE WHEN gen < ? THEN id END) AS n, COUNT(DISTINCT CASE WHEN gen >= ? THEN id END) AS now FROM held GROUP BY tbl ORDER BY tbl`).all(gen, gen) as Array<{ tbl: string; n: number; now: number }>) {
        if (!n) {
          delete kept[tbl];
          continue;
        }
        if (!ours(tbl)) {
          log(`warning: ${tbl}: ${n} document(s) that an earlier run sent stay where they are: the table is not imported now`);
          continue;
        }
        const unlisted = !!remote && !remote.includes(tbl);
        const what = `${tbl}: ${n} of the ${had[tbl] ?? n + now} document(s) that earlier runs sent ${unlisted ? "are of a table that the deployment does not list" : `were not sent again (not in the new snapshot, or without a shard now); it sent ${now}`}`;
        if (!o.deleteEmptied && (unlisted || tbl in kept || n >= (had[tbl] ?? n + now))) {
          kept[tbl] = gen;
          log(`warning: ${what}: kept. --delete-emptied-tables deletes them`);
        } else {
          delete kept[tbl];
          go.push(tbl);
          log(`${what}: deleting them`);
        }
      }
      for (const tbl of go) await drop(tbl, gen);
    };
    const twice = db.prepare(`SELECT id, tbl, group_concat(shard, ', ') AS shards FROM held WHERE tbl NOT IN (SELECT value FROM json_each(?)) GROUP BY id, tbl HAVING COUNT(*) > 1`).all(JSON.stringify(tables)) as Array<{ id: string; tbl: string; shards: string }>;
    if (twice.length) log(`warning: a run that stopped may have left ${twice.length} document(s) of tables that are not imported now in more than one shard (${twice.slice(0, 5).map((x) => `${x.tbl} ${x.id}: ${x.shards}`).join("; ")}${twice.length > 5 ? "; ..." : ""})`);
    const report: ConvexDeltaReport = {
      snapshot: { done: false, documents: 0, skipped: 0, orphans: 0, moved: 0, deletes: 0 },
      deltas: { upserts: 0, deletes: 0, moved: 0, ignored: 0, orphans: 0, rounds: 0 },
      invalid: 0,
      cursor: null,
      shards: [],
      foreignIds: foreign(),
      stateFile,
    };

    // Table numbers before any document is sent: a reference to a table not seen yet would be "no table". Saved all together, with the
    // snapshot they were read in: a run that stops before starts over.
    let snapshot = getMeta("snapshot");
    if (getMeta("numbers") === undefined || (!snapshot && getMeta("phase") !== "deltas")) {
      for (const t of tables) {
        const p = await convex.listSnapshot({ tableName: t, ...(snapshot ? { snapshot } : {}) });
        snapshot ??= p.snapshot;
        const n = convexTableNumber(p.values[0]?._id);
        if (n !== undefined) numbers[String(n)] = t;
      }
      saved(() => {
        setMeta("numbers", JSON.stringify(numbers));
        if (snapshot) setMeta("snapshot", snapshot);
      });
    }
    up.setForeign(foreign());

    if (o.since) {
      // An explicit cursor wins over the saved one (replaying deltas is idempotent).
      const { since } = o;
      saved(() => {
        setMeta("cursor", since);
        setMeta("phase", "deltas");
      });
    }
    if (getMeta("phase") !== "deltas") {
      if (!snapshot) throw new Error("list_snapshot gave no snapshot timestamp");
      let i = Number(getMeta("table_index") ?? 0);
      for (; i < pipe.order.length; i++) {
        const table = pipe.order[i]!;
        let cursor = getMeta("table_cursor") ?? undefined;
        for (;;) {
          const page = await convex.listSnapshot({ tableName: table, snapshot, ...(cursor ? { cursor } : {}) });
          const more = page.hasMore && page.cursor ? page.cursor : undefined;
          await apply(
            () => {
              for (const v of page.values) {
                if (learn(table, v._id)) up.setForeign(foreign());
                const r = pipe.route(table, strip(v));
                if (place(table, r.doc._id, r, true)) report.snapshot[r.shard ? "moved" : "deletes"]++;
                if (r.shard) {
                  up.upsert(r.shard, table, r.doc);
                  report.snapshot.documents++;
                } else if (r.why === "orphan") report.snapshot.orphans++;
                else report.snapshot.skipped++;
              }
            },
            () => {
              if (more) return void setMeta("table_cursor", more);
              db.exec(`DELETE FROM meta WHERE key = 'table_cursor'`);
              setMeta("table_index", String(i + 1));
            },
          );
          if (!more) break;
          cursor = more;
        }
        log(`${table}: snapshot imported`);
        warnUnsure(table);
      }
    }
    // `fresh` with the phase already `deltas`: an earlier version read the rest of the snapshot, and its routes are in `held` by now.
    if (getMeta("phase") !== "deltas" || getMeta("fresh") !== undefined) {
      await sweep();
      await finish();
      saved(() => {
        if (getMeta("phase") !== "deltas") setMeta("cursor", snapshot!);
        setMeta("phase", "deltas");
        setMeta("kept", JSON.stringify(kept));
        db.exec(`DELETE FROM meta WHERE key IN ('fresh', 'had')`);
      });
    } else if (o.deleteEmptied) {
      for (const [table, before] of Object.entries(kept)) {
        if (!ours(table)) continue;
        log(`${table}: ${older(table, before)} document(s) that a --fresh kept: deleting them`);
        await drop(table, before);
        delete kept[table];
        setMeta("kept", JSON.stringify(kept));
      }
    }
    report.snapshot.done = true;

    let cursor = getMeta("cursor")!;
    for (;;) {
      for (;;) {
        const page = await convex.documentDeltas(cursor);
        const next = page.cursor ?? cursor;
        await apply(
          () => {
            for (const v of page.values) {
              const table = String(v._table ?? "");
              if (!tables.includes(table)) {
                report.deltas.ignored++;
                continue;
              }
              const id = String(v._id);
              if (v._deleted === true) {
                place(table, id, { shard: null });
                delRoute.run(id);
                report.deltas.deletes++;
                continue;
              }
              if (learn(table, id)) up.setForeign(foreign());
              const r = pipe.route(table, strip(v));
              // The route changed (tenant field edited, parent moved): out of the old shard.
              if (place(table, id, r)) report.deltas.moved++;
              if (r.shard) {
                up.upsert(r.shard, table, r.doc);
                report.deltas.upserts++;
              } else if (r.why === "orphan") report.deltas.orphans++;
            }
          },
          () => void setMeta("cursor", next),
        );
        cursor = next;
        if (!page.hasMore) break;
      }
      await finish(!o.watch);
      report.deltas.rounds++;
      log(`deltas: round ${report.deltas.rounds}, cursor ${cursor}`);
      for (const table of pipe.order) warnUnsure(table);
      if (!o.watch || o.signal?.aborted || (o.maxRounds !== undefined && report.deltas.rounds >= o.maxRounds)) break;
      await sleep(o.intervalMs ?? 5000, o.signal);
      if (o.signal?.aborted) break;
    }
    if (o.watch) await finish(true);
    const moved = [...up.moved.values()].reduce((a, b) => a + b, 0);
    if (moved) report.moved = moved;
    if (up.lacking.size) report.missing = [...up.lacking].sort();
    const still = Object.entries(kept).map(([table, before]) => [table, ours(table) ? older(table, before) : 0] as const).filter(([, n]) => n);
    if (still.length) report.kept = Object.fromEntries(still);
    report.cursor = cursor;
    report.invalid = up.invalid;
    report.shards = [...up.shards].sort();
    report.foreignIds = foreign();
    return report;
  } finally {
    db.close();
    release();
  }
}
