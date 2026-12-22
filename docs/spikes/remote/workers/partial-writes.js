// R23 (#493): what is left of a killed turn by the shape of its writes, and whether a bookmark brings the turn's start back.
// No Ember: one SQLite Durable Object class. Plan and rules: ../partial-writes-r23.md; driver: ../scripts/partial-writes.ts.
//
// Every case writes, in one transaction: `first` (the version), `n` rows, then dies before `last` (the change record of that
// version). The shapes differ in what surrounds that:
//   order     nothing: which of the writes are found
//   tx        the asynchronous `storage.transaction()`; `txwait`: also with an `await` between the rows and the kill
//   fkrow     a deferred foreign key is violated by a row of its own before `first` and satisfied after `last`
//   fkring    the same through the change record's own row, written twice
//   bmidle    a bookmark read before the turn and kept in the transaction's first row; everything before it synced
//   bmbusy    the same, right after a write that was not synced
import { DurableObject } from "cloudflare:workers";

const SCHEMA = [
  "CREATE TABLE t (id TEXT PRIMARY KEY, k INTEGER, v TEXT)",
  "CREATE INDEX t_k ON t (k)",
  "CREATE TABLE never (id INTEGER PRIMARY KEY)", // stays empty: any reference to it is a violation
  "CREATE TABLE ver (one INTEGER PRIMARY KEY, v INTEGER)",
  "CREATE TABLE ring (slot INTEGER PRIMARY KEY, version INTEGER, changes TEXT)",
  // Added later, as an existing shard would get it.
  "ALTER TABLE ring ADD COLUMN open INTEGER REFERENCES never(id) DEFERRABLE INITIALLY DEFERRED",
  "CREATE TABLE guard (one INTEGER PRIMARY KEY, open INTEGER REFERENCES never(id) DEFERRABLE INITIALLY DEFERRED)",
  "CREATE TABLE turn (one INTEGER PRIMARY KEY, bookmark TEXT, before TEXT)",
  "CREATE TABLE cfg (v TEXT)",
  "INSERT INTO ver VALUES (1, 1)",
  "INSERT INTO ring (slot, version, changes) VALUES (1, 1, '[]')",
  "INSERT INTO guard VALUES (1, NULL)",
  "INSERT INTO t VALUES ('base', 1, '')",
];
const LEFT = { left: true };

function die(how) {
  if (how === "cpu") for (let x = 0; ; ) x = (x + 1) | 0;
  if (how === "heap") for (const keep = []; ; ) keep.push({ n: keep.length, a: [keep.length, keep.length + 0.5], s: `x${keep.length}` });
  if (how === "buffer") for (const keep = []; ; ) keep.push(new Uint8Array(new ArrayBuffer(8 << 20)).fill(keep.length + 1));
  if (how === "leave") throw LEFT; // local: the transaction ends here as if it had succeeded, then the object is aborted
  throw new Error(`unknown: ${how}`);
}

export class Probe extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.boot = crypto.randomUUID().slice(0, 8);
    this.ran = false;
    this.written = 0;
  }
  q(sql, ...p) {
    const c = this.ctx.storage.sql.exec(sql, ...p);
    const rows = c.toArray();
    this.written += c.rowsWritten;
    return rows;
  }
  async arm(cfg) {
    for (const s of SCHEMA) this.q(s);
    const at = Date.now() + 250;
    this.q("INSERT INTO cfg VALUES (?)", JSON.stringify({ ...cfg, at }));
    if (cfg.event === "alarm") await this.ctx.storage.setAlarm(at);
    await this.ctx.storage.sync();
    return { boot: this.boot, at };
  }
  async alarm(info) {
    const cfg = JSON.parse(this.q("SELECT v FROM cfg")[0].v);
    if (cfg.event !== "alarm" || info?.isRetry || this.ran || Date.now() > cfg.at + 30_000) return;
    await this.run(cfg);
  }
  async go() {
    return this.run(JSON.parse(this.q("SELECT v FROM cfg")[0].v));
  }
  async run(cfg) {
    this.ran = true;
    const { storage } = this.ctx;
    const put = (id, k, v = "") => this.q("INSERT INTO t VALUES (?, ?, ?)", id, k, v);
    if (cfg.event === "alarm") void storage.setAlarm(Date.now() + 120_000);
    put("pre", 2);
    await storage.sync();
    const marked = cfg.shape.startsWith("bm");
    if (!marked || cfg.shape === "bmbusy") storage.transactionSync(() => put("by", 3));
    const bookmark = marked ? await storage.getCurrentBookmark() : null;
    const before = marked ? await this.digest() : null;
    let left = false;
    const open = () => {
      if (marked) this.q("INSERT INTO turn VALUES (1, ?, ?)", bookmark, before);
      if (cfg.shape === "fkrow") this.q("UPDATE guard SET open = 1 WHERE one = 1");
      if (cfg.shape === "fkring") this.q("INSERT INTO ring (slot, version, changes, open) VALUES (2, 2, '', 1) ON CONFLICT(slot) DO UPDATE SET open = 1");
      this.q("UPDATE ver SET v = 2 WHERE one = 1");
      this.q("UPDATE t SET k = NULL WHERE id = 'base'");
      const pad = cfg.n > 10 ? "x".repeat(16_000) : "";
      for (let i = 0; i < cfg.n; i++) put(`A${i}`, 10 + i, pad);
    };
    const fatal = () => {
      console.log(`r23 dying ${cfg.o}`);
      this.sink = die(cfg.how);
    };
    const close = () => {
      this.q("INSERT INTO ring (slot, version, changes, open) VALUES (2, 2, '[2]', NULL) ON CONFLICT(slot) DO UPDATE SET version = excluded.version, changes = excluded.changes, open = NULL");
      if (cfg.shape === "fkrow") this.q("UPDATE guard SET open = NULL WHERE one = 1");
      if (marked) this.q("DELETE FROM turn");
    };
    /** `leave` only: the kill's exception ends the transaction without rolling it back. */
    const keep = (f) => () => {
      try {
        f();
      } catch (e) {
        if (e !== LEFT) throw e;
        left = true;
      }
    };
    try {
      if (cfg.shape === "tx") {
        const inner = cfg.where === "nested" ? () => storage.transactionSync(keep(fatal)) : fatal;
        await storage.transaction(async () => keep(() => (open(), inner(), left || close()))());
      } else if (cfg.shape === "txwait") {
        await storage.transaction(async () => {
          open();
          await scheduler.wait(50);
          keep(() => (fatal(), close()))();
        });
      } else if (cfg.where === "nested") storage.transactionSync(keep(() => (open(), storage.transactionSync(keep(fatal)), left || close())));
      else storage.transactionSync(keep(() => (open(), fatal(), close())));
    } catch (e) {
      put("caught", 7, `${e?.name}: ${e?.message}`);
    }
    if (left) {
      await storage.sync();
      this.ctx.abort("r23");
    }
    return { boot: this.boot };
  }
  /** Everything but the case's own configuration, as one string. */
  async digest() {
    const rows = [
      ...this.q("SELECT id, k, length(v) AS n FROM t NOT INDEXED ORDER BY id").map((r) => `${r.id}:${r.k}:${r.n}`),
      ...this.q("SELECT v FROM ver").map((r) => `ver:${r.v}`),
      ...this.q("SELECT * FROM ring ORDER BY slot").map((r) => `ring:${r.slot}:${r.version}:${r.changes}:${r.open}`),
      ...this.q("SELECT open FROM guard").map((r) => `guard:${r.open}`),
      ...this.q("SELECT one FROM turn").map(() => "turn"),
    ].join(" ");
    const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(rows));
    return [...new Uint8Array(hash)].slice(0, 8).map((b) => b.toString(16).padStart(2, "0")).join("");
  }
  async read() {
    const ids = this.q("SELECT id, k, v FROM t NOT INDEXED WHERE id NOT LIKE 'A%' ORDER BY rowid");
    const kept = this.q("SELECT count(*) AS n FROM t WHERE id LIKE 'A%'")[0].n;
    return {
      boot: this.boot,
      ran: this.ran,
      pre: ids.some((r) => r.id === "pre"),
      by: ids.some((r) => r.id === "by"),
      update: ids.find((r) => r.id === "base")?.k === null,
      caught: ids.find((r) => r.id === "caught")?.v ?? null,
      first: this.q("SELECT v FROM ver")[0].v === 2,
      kept,
      last: this.q("SELECT 1 FROM ring WHERE version = 2 AND changes = '[2]'").length === 1,
      open: this.q("SELECT 1 FROM guard WHERE open IS NOT NULL UNION ALL SELECT 1 FROM ring WHERE open IS NOT NULL").length,
      turn: this.q("SELECT bookmark, before FROM turn")[0] ?? null,
      check: this.q("PRAGMA foreign_key_check").length,
      digest: await this.digest(),
      alarm: await this.ctx.storage.getAlarm(),
    };
  }
  /** What a boot that found the marker would do. */
  async restore() {
    const { bookmark } = this.q("SELECT bookmark FROM turn")[0];
    try {
      await this.ctx.storage.onNextSessionRestoreBookmark(bookmark);
    } catch (e) {
      return { failed: `${e?.name}: ${e?.message}` };
    }
    this.ctx.abort("r23 restore");
  }
  /** `n` small commits per shape, each its own transaction: rows written per commit, and the time to the sync. */
  async cost({ shape, n }) {
    for (const s of SCHEMA) this.q(s);
    for (let i = 0; i < 256; i++) this.q("INSERT INTO ring (slot, version, changes) VALUES (?, 0, '[]') ON CONFLICT(slot) DO NOTHING", i);
    await this.ctx.storage.sync();
    this.written = 0;
    const t0 = Date.now();
    for (let i = 0; i < n; i++) {
      const v = 1000 + i;
      const commit = () => {
        if (shape === "marker") this.q("INSERT INTO turn VALUES (1, NULL, NULL)");
        if (shape === "fkrow") this.q("UPDATE guard SET open = 1 WHERE one = 1");
        if (shape === "fkring") this.q("INSERT INTO ring (slot, version, changes, open) VALUES (?, ?, '', 1) ON CONFLICT(slot) DO UPDATE SET open = 1", v % 256, v);
        this.q("INSERT INTO cfg VALUES (?)", `row ${v}`); // one row, no index: Ember's cheapest mutation
        this.q("INSERT INTO ring (slot, version, changes, open) VALUES (?, ?, '[1]', NULL) ON CONFLICT(slot) DO UPDATE SET version = excluded.version, changes = excluded.changes, open = NULL", v % 256, v);
        if (shape === "fkrow") this.q("UPDATE guard SET open = NULL WHERE one = 1");
        if (shape === "marker") this.q("DELETE FROM turn WHERE one = 1");
      };
      if (shape === "tx") await this.ctx.storage.transaction(async () => commit());
      else this.ctx.storage.transactionSync(commit);
    }
    await this.ctx.storage.sync();
    return { rows: this.written / n, ms: Date.now() - t0, clean: this.q("SELECT 1 FROM ring WHERE open IS NOT NULL UNION ALL SELECT 1 FROM guard WHERE open IS NOT NULL").length === 0 };
  }
  /** `getCurrentBookmark()` one after another: with nothing written, and right after an unsynced write. */
  async bookmarks({ n }) {
    for (const s of SCHEMA) this.q(s);
    await this.ctx.storage.sync();
    const out = { idle: [], busy: [], sync: [] };
    for (let i = 0; i < n; i++) {
      let t = Date.now();
      await this.ctx.storage.getCurrentBookmark();
      out.idle.push(Date.now() - t);
      this.q("UPDATE ver SET v = v + 1");
      t = Date.now();
      await this.ctx.storage.getCurrentBookmark();
      out.busy.push(Date.now() - t);
      await this.ctx.storage.sync();
      this.q("UPDATE ver SET v = v + 1");
      t = Date.now();
      await this.ctx.storage.sync();
      out.sync.push(Date.now() - t);
    }
    return out;
  }
  async end() {
    await this.ctx.storage.deleteAlarm();
    return {};
  }
}

const OPS = ["arm", "go", "read", "restore", "cost", "bookmarks", "end"];
export default {
  async fetch(req, env) {
    if (req.headers.get("authorization") !== `Bearer ${env.TOKEN}`) return new Response("no", { status: 404 });
    const url = new URL(req.url);
    const op = url.pathname.slice(1);
    if (!op) return Response.json({ ok: true });
    if (!OPS.includes(op)) return new Response("no", { status: 404 });
    const stub = env.PROBE.get(env.PROBE.idFromName(url.searchParams.get("o")), { locationHint: "enam" });
    const body = await req.text();
    try {
      return Response.json((await stub[op](body ? JSON.parse(body) : undefined)) ?? {});
    } catch (e) {
      return Response.json({ error: `${e?.name}: ${e?.message}` });
    }
  },
};
