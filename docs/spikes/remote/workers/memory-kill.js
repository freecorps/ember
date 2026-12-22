// R22 (#247): what is left of a turn's writes when the isolate dies in the middle of them. No Ember: one SQLite Durable
// Object class. The plan and the pass rule are in ../memory-kill-r22.md; the driver is ../scripts/memory-kill.ts.
//
// `arm` prepares an object (a row `base` with k = 1) and either sets the alarm that runs the case or leaves it to `go` (a
// request). The case writes, in this order, and dies between A and B:
//   pre   a row made durable by `storage.sync()` (only with `sync`)
//   by    a row of its own `transactionSync` that completed, in the same turn (due indexes' "other batch")
//   A     an inserted row, and `base.k` from 1 to null (which moves it in the index)
//   B     a row, never reached
// A repeat runs once: the platform's retry of a killed alarm, and the alarm the case sets, do nothing.
import { DurableObject } from "cloudflare:workers";

function die(how, abort) {
  if (how === "cpu") for (let x = 0; ; ) x = (x + 1) | 0;
  if (how === "heap") for (const keep = []; ; ) keep.push({ n: keep.length, a: [keep.length, keep.length + 0.5], s: `x${keep.length}` });
  if (how === "buffer") for (const keep = []; ; ) keep.push(new Uint8Array(new ArrayBuffer(8 << 20)).fill(keep.length + 1));
  if (how === "range") return new ArrayBuffer(Number.MAX_SAFE_INTEGER); // a failed allocation: a RangeError, no kill
  if (how === "abort") abort(); // Miniflare's stand-in for a kill
  throw new Error(`unknown: ${how}`);
}

export class Probe extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.boot = crypto.randomUUID().slice(0, 8);
    this.ran = false;
  }
  q(sql, ...p) {
    return this.ctx.storage.sql.exec(sql, ...p).toArray();
  }
  async arm(cfg) {
    this.q("CREATE TABLE t (id TEXT PRIMARY KEY, k INTEGER, v TEXT)");
    this.q("CREATE INDEX t_k ON t (k)");
    this.q("CREATE TABLE cfg (v TEXT)");
    this.q("INSERT INTO t VALUES ('base', 1, '')");
    const at = Date.now() + 250;
    this.q("INSERT INTO cfg VALUES (?)", JSON.stringify({ ...cfg, at }));
    if (cfg.event === "alarm") await this.ctx.storage.setAlarm(at);
    await this.ctx.storage.sync();
    return { boot: this.boot, at };
  }
  async alarm(info) {
    const cfg = JSON.parse(this.q("SELECT v FROM cfg")[0].v);
    // Its own alarm only: not a retry, not the one the case set, not a new instance's.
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
    if (cfg.alarm) void storage.setAlarm(Date.now() + 120_000);
    if (cfg.sync) {
      put("pre", 2);
      await storage.sync();
    }
    storage.transactionSync(() => put("by", 3));
    let inside = null;
    /** The killed part, with a `catch` where the code of a mutation would have one. */
    const fatal = () => {
      // Read from the tail: without it, a repeat whose isolate went before A was written would look atomic.
      console.log(`r22 dying ${cfg.o}`);
      try {
        this.sink = die(cfg.how, () => this.ctx.abort("r22"));
      } catch (e) {
        inside = `${e?.name}: ${e?.message}`;
        put("caught-inside", 6, inside);
        throw e;
      }
    };
    const insertA = () => put("A", 4);
    const updateA = () => this.q("UPDATE t SET k = NULL WHERE id = 'base'");
    const B = () => put("B", 5);
    try {
      if (cfg.where === "one") storage.transactionSync(() => (insertA(), updateA(), fatal(), B()));
      else if (cfg.where === "nested") {
        storage.transactionSync(() => {
          insertA();
          storage.transactionSync(() => (updateA(), fatal()));
          B();
        });
      } else (insertA(), updateA(), fatal(), B());
    } catch (e) {
      put("caught-outside", 7, `${e?.name}: ${e?.message} (inside: ${inside})`);
    }
    return { boot: this.boot };
  }
  /** Every row, by primary key and through the index, and each row looked up both ways. */
  async read() {
    const byPk = this.q("SELECT id, k, v FROM t NOT INDEXED ORDER BY rowid");
    const byIndex = this.q("SELECT id, k FROM t INDEXED BY t_k WHERE k IS NULL UNION ALL SELECT id, k FROM t INDEXED BY t_k WHERE k >= 0");
    const key = (r) => `${r.id}:${r.k}`;
    const one = byPk.every((r) => {
      const pk = this.q("SELECT k FROM t WHERE id = ?", r.id);
      const ix = this.q("SELECT id FROM t INDEXED BY t_k WHERE k IS ?", r.k);
      return pk.length === 1 && pk[0].k === r.k && ix.some((x) => x.id === r.id);
    });
    const consistent = one && byPk.map(key).sort().join() === byIndex.map(key).sort().join();
    return { boot: this.boot, ran: this.ran, rows: byPk, consistent, alarm: await this.ctx.storage.getAlarm() };
  }
  async end() {
    await this.ctx.storage.deleteAlarm();
    return {};
  }
}

export default {
  async fetch(req, env) {
    if (req.headers.get("authorization") !== `Bearer ${env.TOKEN}`) return new Response("no", { status: 404 });
    const url = new URL(req.url);
    const op = url.pathname.slice(1);
    if (!op) return Response.json({ ok: true });
    const o = url.searchParams.get("o");
    const stub = env.PROBE.get(env.PROBE.idFromName(o), { locationHint: "enam" });
    if (!["arm", "go", "read", "end"].includes(op)) return new Response("no", { status: 404 });
    try {
      return Response.json(await stub[op](op === "arm" ? await req.json() : undefined));
    } catch (e) {
      return Response.json({ error: `${e?.name}: ${e?.message}` });
    }
  },
};
