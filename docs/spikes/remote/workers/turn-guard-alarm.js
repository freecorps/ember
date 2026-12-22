// R24 (#493), question 2: is an alarm set or deleted in a killed transaction rolled back with it, and does a new alarm fire
// on an object whose alarm the platform gave up on? No Ember. Plan: ../turn-guard-r24.md; driver: ../scripts/turn-guard.ts.
import { DurableObject } from "cloudflare:workers";

const MIN = 60_000;

function die(how) {
  if (how === "cpu") for (let x = 0; ; ) x = (x + 1) | 0;
  if (how === "heap") for (const keep = []; ; ) keep.push({ n: keep.length, a: [keep.length, keep.length + 0.5], s: `x${keep.length}` });
  throw new Error("thrown");
}

export class Probe extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.boot = crypto.randomUUID().slice(0, 8);
    this.sql = ctx.storage.sql;
    ctx.blockConcurrencyWhile(async () => void (this.bootAlarm = await ctx.storage.getAlarm()));
  }
  /** `prior`: the alarm before the transaction, in minutes (0: none). */
  async arm({ prior }) {
    this.sql.exec("CREATE TABLE never (id INTEGER PRIMARY KEY); CREATE TABLE guard (one INTEGER PRIMARY KEY, open INTEGER REFERENCES never(id) DEFERRABLE INITIALLY DEFERRED); CREATE TABLE t (v TEXT); CREATE TABLE free (at INTEGER)");
    const at = prior ? Date.now() + prior * MIN : null;
    if (at) await this.ctx.storage.setAlarm(at);
    await this.ctx.storage.sync();
    return { boot: this.boot, alarm: await this.ctx.storage.getAlarm() };
  }
  /** One transaction: the key (or not), a row, the alarm, the kill. */
  async go({ o, op, how, key }) {
    const { storage } = this.ctx;
    let thrown = null;
    try {
      storage.transactionSync(() => {
        if (key) this.sql.exec("INSERT INTO guard VALUES (1, 1)");
        this.sql.exec("INSERT INTO t VALUES ('killed')");
        if (op === "set") void storage.setAlarm(Date.now() + 10 * MIN);
        else void storage.deleteAlarm();
        console.log(`r24 probe ${o}`);
        die(how);
      });
    } catch (e) {
      thrown = String(e?.message);
    }
    return { boot: this.boot, thrown };
  }
  async read() {
    return { boot: this.boot, bootAlarm: this.bootAlarm, alarm: await this.ctx.storage.getAlarm(), rows: this.sql.exec("SELECT v FROM t").toArray().map((r) => r.v), guard: this.sql.exec("SELECT open FROM guard").toArray().length };
  }
  /** An alarm whose handler is killed on every try, until `free`. */
  async spend() {
    await this.arm({ prior: 0 });
    await this.ctx.storage.setAlarm(Date.now() + 500);
    return { at: await this.ctx.storage.getAlarm() };
  }
  async alarm(info) {
    const o = this.ctx.id.name ?? "?";
    if (this.sql.exec("SELECT 1 FROM free").toArray().length) {
      this.sql.exec("INSERT INTO t VALUES ('fired')");
      return;
    }
    this.ctx.storage.transactionSync(() => {
      this.sql.exec("INSERT INTO guard VALUES (1, 1)");
      this.sql.exec("INSERT INTO t VALUES ('killed')");
      console.log(`r24 try ${o} ${info?.retryCount ?? 0}`);
      die("heap");
    });
  }
  async free() {
    this.sql.exec("INSERT INTO free VALUES (?)", Date.now());
    await this.ctx.storage.setAlarm(Date.now());
    return { at: Date.now() };
  }
  async end() {
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
    return {};
  }
}

export default {
  async fetch(req, env) {
    if (req.headers.get("authorization") !== `Bearer ${env.TOKEN}`) return new Response("no", { status: 401 });
    const url = new URL(req.url);
    const op = url.pathname.slice(1);
    if (!op) return new Response("ok");
    if (!["arm", "go", "read", "spend", "free", "end"].includes(op)) return new Response("no such call", { status: 404 });
    try {
      return Response.json(await env.PROBE.get(env.PROBE.idFromName(url.searchParams.get("o")))[op](req.method === "POST" ? await req.json() : {}));
    } catch (e) {
      return Response.json({ error: String(e?.message ?? e) });
    }
  },
};
