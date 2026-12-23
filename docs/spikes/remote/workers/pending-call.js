// R27 (#597, docs/spikes/remote/pending-call-r27.md): what becomes of a call that an alarm starts and does not await, once
// the alarm has returned. Throwaway Workers `ember-bench-pend-r27-<random>-<old|new>`, two SQLite Durable Object classes,
// uploaded and deleted by ../scripts/pending-call.ts. Every route needs `authorization: Bearer <TOKEN>`.
//
// `arm` sets one alarm. Its first turn sends `Slow.wait(ms)` without awaiting it (`floating`), under `ctx.waitUntil`
// (`waitUntil`), or awaited (`awaited`, the control), arms a second turn one second later and returns. The answer is
// written by whoever is there to get it. Nothing else reaches the object before its one read: a request would keep it.
import { DurableObject } from "cloudflare:workers";

export class Probe extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.boot = crypto.randomUUID().slice(0, 8);
    ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS log(what TEXT NOT NULL, boot TEXT NOT NULL, at INTEGER NOT NULL, note TEXT)`);
    this.log("boot");
  }
  log(what, note = null) {
    this.ctx.storage.sql.exec("INSERT INTO log VALUES(?, ?, ?, ?)", what, this.boot, Date.now(), note);
  }
  async arm(cfg) {
    await this.ctx.storage.put("cfg", cfg);
    await this.ctx.storage.setAlarm(Date.now());
    return { ok: true };
  }
  async alarm() {
    const cfg = await this.ctx.storage.get("cfg");
    if (cfg.sent) return this.log("second turn");
    await this.ctx.storage.put("cfg", { ...cfg, sent: true });
    this.log("sent");
    const call = this.env.SLOW.get(this.env.SLOW.idFromName(cfg.name)).wait(cfg.ms).then(
      (r) => this.log("answered", r),
      (e) => this.log("failed", String(e && e.message)),
    );
    await this.ctx.storage.setAlarm(Date.now() + 1_000);
    if (cfg.how === "awaited") await call;
    else if (cfg.how === "waitUntil") this.ctx.waitUntil(call);
    this.log("alarm returned");
  }
  read() {
    return this.ctx.storage.sql.exec("SELECT * FROM log ORDER BY at, rowid").toArray();
  }
}

export class Slow extends DurableObject {
  async wait(ms) {
    await new Promise((r) => setTimeout(r, ms));
    await this.ctx.storage.put("ended", Date.now());
    return "ok";
  }
  async ended() {
    return (await this.ctx.storage.get("ended")) ?? null;
  }
}

export default {
  async fetch(request, env) {
    if (request.headers.get("authorization") !== `Bearer ${env.TOKEN}`) return new Response("forbidden", { status: 403 });
    const u = new URL(request.url);
    const o = u.searchParams.get("o");
    if (!o) return Response.json({ ok: true });
    const probe = env.PROBE.get(env.PROBE.idFromName(o));
    if (u.pathname === "/arm") return Response.json(await probe.arm({ ...(await request.json()), name: o }));
    if (u.pathname === "/read") return Response.json({ log: await probe.read(), ended: await env.SLOW.get(env.SLOW.idFromName(o)).ended() });
    return new Response("not found", { status: 404 });
  },
};
