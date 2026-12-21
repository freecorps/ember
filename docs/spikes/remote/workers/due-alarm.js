// R20 (#247 slice 0, docs/spikes/remote/due-alarm-r20.md): what a failed alarm invocation keeps of its own
// `setAlarm`, how that meets the platform's alarm retries, and what one `storage.sync()` per alarm turn costs.
// One throwaway Worker `ember-bench-due-r20-<random>`, one SQLite Durable Object class `Probe`, uploaded and deleted by
// ../scripts/due-alarm.ts; every case runs on fresh objects. Every route needs `authorization: Bearer <TOKEN>`.
//
// A failure case (`arm` with `{ kind: "fail", how, fail, set, sync }`): each invocation records its start (time,
// `getAlarm()`, `AlarmInvocationInfo`, the instance's boot id) and makes it durable with `sync()` before acting, so a
// kill keeps the record. The first `fail` invocations write a marker, optionally `setAlarm(start + set)` and `sync()`,
// then fail: `throw`, `cpu` (loop until the CPU limit kills it) or `oom` (allocate until the memory limit does).
// Later invocations record `ok` and set nothing.
//
// A turn chain (`arm` with `{ kind: "turns", order, turns }`): each alarm turn of variant `turn-sync` writes a ~100 B
// marker, `setAlarm(start + 60 s)` and awaits `sync()`, timed (the design's step 2), then one `transactionSync`
// (the sample, the marker deleted) and `setAlarm(Date.now())`; `turn-nosync` does only the latter two. `gap` is the
// start-to-start period. `req` times the same write + `sync()` from a request (X2's method).
import { DurableObject } from "cloudflare:workers";

const MARKER = JSON.stringify({ b: "tasks.by_lease#0f3a9c1e", ids: ["k57c4d1e0a9b8c7d6e5f4a3b2c1d0e9f8", "k57c4d1e0a9b8c7d6e5f4a3b2c1d0e9f9"] });

export class Probe extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.boot = crypto.randomUUID().slice(0, 8);
    const sql = ctx.storage.sql;
    sql.exec(`CREATE TABLE IF NOT EXISTS runs(n INTEGER PRIMARY KEY, boot TEXT NOT NULL, at INTEGER NOT NULL, alarm_at_start INTEGER, is_retry INTEGER, retry_count INTEGER, outcome TEXT);
      CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY, v TEXT);
      CREATE TABLE IF NOT EXISTS samples(variant TEXT NOT NULL, n INTEGER NOT NULL, ms REAL, gap REAL, PRIMARY KEY(variant, n));
      CREATE TABLE IF NOT EXISTS boots(boot TEXT PRIMARY KEY, at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS sets(n INTEGER NOT NULL, at INTEGER NOT NULL, target INTEGER NOT NULL);`);
    sql.exec("INSERT INTO boots VALUES(?, ?)", this.boot, Date.now());
  }

  meta(k, v) {
    const sql = this.ctx.storage.sql;
    if (v === undefined) return sql.exec("SELECT v FROM meta WHERE k = ?", k).toArray()[0]?.v ?? null;
    if (v === null) sql.exec("DELETE FROM meta WHERE k = ?", k);
    else sql.exec("INSERT INTO meta VALUES(?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v", k, String(v));
  }

  async arm(cfg) {
    this.meta("cfg", JSON.stringify({ ...cfg, idx: 0 }));
    const at = Date.now();
    await this.ctx.storage.setAlarm(at);
    return { boot: this.boot, at };
  }

  async alarm(info) {
    const start = Date.now();
    const cfg = JSON.parse(this.meta("cfg") ?? "{}");
    if (cfg.kind === "turns") return this.turn(cfg, start);
    const sql = this.ctx.storage.sql;
    const alarmAtStart = await this.ctx.storage.getAlarm();
    const n = sql.exec("SELECT COUNT(*) AS c FROM runs").one().c + 1;
    sql.exec("INSERT INTO runs VALUES(?, ?, ?, ?, ?, ?, NULL)", n, this.boot, start, alarmAtStart, info?.isRetry ? 1 : 0, info?.retryCount ?? null);
    await this.ctx.storage.sync(); // the start record survives whatever follows
    if (n > cfg.fail) {
      sql.exec("UPDATE runs SET outcome = 'ok' WHERE n = ?", n);
      return;
    }
    this.meta("marker", MARKER);
    if (cfg.set != null) {
      const target = start + cfg.set;
      sql.exec("INSERT INTO sets VALUES(?, ?, ?)", n, Date.now(), target);
      await this.ctx.storage.setAlarm(target);
    }
    if (cfg.sync) await this.ctx.storage.sync();
    if (cfg.how === "throw") throw new Error("due-r20: the invocation fails");
    if (cfg.how === "cpu") {
      let x = 0;
      for (;;) x = (x + 1) | 0;
    }
    if (cfg.how === "oom") {
      const keep = [];
      for (;;) keep.push(new Float64Array(1 << 20).fill(n));
    }
  }

  async turn(cfg, start) {
    const sql = this.ctx.storage.sql;
    const variant = cfg.order[cfg.idx];
    const prev = this.meta("lastStart");
    let ms = null;
    if (variant === "turn-sync") {
      this.meta("marker", MARKER);
      await this.ctx.storage.setAlarm(start + 60_000);
      await this.ctx.storage.sync();
      ms = Date.now() - start;
    }
    const k = sql.exec("SELECT COUNT(*) AS c FROM samples WHERE variant = ?", variant).one().c + 1;
    const last = k >= cfg.turns;
    this.ctx.storage.transactionSync(() => {
      sql.exec("INSERT INTO samples VALUES(?, ?, ?, ?)", variant, k, ms, prev === null ? null : start - Number(prev));
      this.meta("marker", null);
      this.meta("lastStart", last ? null : start);
      if (last) this.meta("cfg", JSON.stringify({ ...cfg, idx: cfg.idx + 1 }));
    });
    if (!last || cfg.idx + 1 < cfg.order.length) await this.ctx.storage.setAlarm(Date.now());
    else await this.ctx.storage.deleteAlarm();
  }

  /** X2's method on this object: `count` timed write + `sync()` pairs inside one request. */
  async req(variant, count) {
    const sql = this.ctx.storage.sql;
    for (let i = 1; i <= count; i++) {
      const t0 = Date.now();
      this.meta("marker", MARKER);
      if (variant === "req-meta-alarm") await this.ctx.storage.setAlarm(t0 + 60_000);
      await this.ctx.storage.sync();
      sql.exec("INSERT INTO samples VALUES(?, ?, ?, NULL)", variant, i, Date.now() - t0);
    }
    this.meta("marker", null);
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.sync();
    return { done: count };
  }

  async state() {
    const sql = this.ctx.storage.sql;
    return {
      now: Date.now(),
      boot: this.boot,
      alarm: await this.ctx.storage.getAlarm(),
      cfg: JSON.parse(this.meta("cfg") ?? "null"),
      marker: this.meta("marker") !== null,
      runs: sql.exec("SELECT * FROM runs ORDER BY n").toArray(),
      sets: sql.exec("SELECT * FROM sets ORDER BY n").toArray(),
      boots: sql.exec("SELECT * FROM boots ORDER BY at").toArray(),
      samples: sql.exec("SELECT variant, COUNT(*) AS c FROM samples GROUP BY variant").toArray(),
    };
  }

  async samples() {
    return this.ctx.storage.sql.exec("SELECT * FROM samples ORDER BY variant, n").toArray();
  }

  async where() {
    const t = await (await fetch("https://www.cloudflare.com/cdn-cgi/trace")).text();
    const m = Object.fromEntries(t.trim().split("\n").map((l) => l.split("=")));
    return { colo: m.colo ?? null, boot: this.boot };
  }
}

export default {
  async fetch(request, env) {
    if (request.headers.get("authorization") !== `Bearer ${env.TOKEN}`) return new Response("forbidden", { status: 403 });
    const u = new URL(request.url);
    const o = u.searchParams.get("o");
    if (!o) return Response.json({ ok: true, colo: request.cf?.colo ?? null });
    const stub = env.PROBE.get(env.PROBE.idFromName(o));
    switch (u.pathname) {
      case "/arm": return Response.json(await stub.arm(await request.json()));
      case "/state": return Response.json(await stub.state());
      case "/samples": return Response.json(await stub.samples());
      case "/where": return Response.json(await stub.where());
      case "/req": return Response.json(await stub.req(u.searchParams.get("variant"), Number(u.searchParams.get("n"))));
      default: return new Response("not found", { status: 404 });
    }
  },
};
