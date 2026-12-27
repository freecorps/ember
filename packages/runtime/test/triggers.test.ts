// Per-table triggers (PLAN §22 L2) through the runtime: `createEmberWorker({ triggers })` reaches every shard's engine,
// and they run in client mutations, scheduled jobs, actions' runMutation and the dashboard's data edits, in the same
// transaction (a throwing trigger fails only its own item of a group-committed batch).
import { env, runInDurableObject, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { setEmberConfig, type CronDef } from "../src/config.ts";
import type { ServerMessage } from "../src/protocol.ts";
import type { Shard } from "../src/shard.ts";
import { api, connect, hello, is, shardStub, sleep } from "./helpers.ts";
import { config } from "./worker.ts";

type Patch = Extract<ServerMessage, { t: "patch" }>;

const tally = async (shard: string, key: string) => (await api("query", { fn: "tallies:get", args: { key }, shard })).body.value as string[];

async function until<T>(fn: () => Promise<T>, ok: (x: T) => boolean, ms = 3000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const x = await fn();
    if (ok(x) || Date.now() > end) return x;
    await sleep(20);
  }
}

const admin = (path: string, body: unknown) =>
  SELF.fetch(`http://ember/api/_ember/${path}`, {
    method: "POST",
    headers: { authorization: "Bearer admin-secret", "content-type": "application/json" },
    body: JSON.stringify(body),
  }).then(async (r) => ({ status: r.status, body: (await r.json()) as any }));

describe("triggers", () => {
  it("run in client mutations, and subscribers see what they wrote", async () => {
    const shard = "trig:client";
    const c = await connect(shard);
    await hello(c);
    c.send({ t: "sub", qid: "t", fn: "tallies:get", args: { key: "a" } });
    await c.waitFor(is("snap"));
    expect((await api("mutation", { fn: "tallies:add", args: { key: "a" }, shard })).body.ok).toBe(true);
    const p = await c.waitFor<Patch>(is("patch"));
    expect(p.changes[0]).toMatchObject({ qid: "t", value: ["insert"] });
    c.close();
  });

  it("run in scheduled jobs and in an action's runMutation", async () => {
    const shard = "trig:jobs";
    expect((await api("mutation", { fn: "tallies:addLater", args: { key: "j" }, shard })).body.ok).toBe(true);
    expect(await until(() => tally(shard, "j"), (x) => x.length === 1)).toEqual(["insert"]);
    const r = await SELF.fetch("http://ember/api/action", { method: "POST", body: JSON.stringify({ fn: "tallies:addFromAction", args: { key: "act" }, shard }) });
    expect(r.status).toBe(200);
    expect(await tally(shard, "act")).toEqual(["insert"]);
  });

  it("run on the dashboard's insert / patch / delete", async () => {
    const shard = "trig:dash";
    const ins = await admin("data/insert", { shard, table: "tallied", doc: { key: "d" } });
    expect(ins.status).toBe(200);
    const id = ins.body.value as string;
    expect((await admin("data/patch", { shard, table: "tallied", id, fields: { fail: false } })).status).toBe(200);
    expect((await admin("data/delete", { shard, table: "tallied", ids: [id] })).status).toBe(200);
    expect(await tally(shard, "d")).toEqual(["insert", "update", "delete"]);
    // A throwing trigger refuses the dashboard's write too.
    const bad = await admin("data/insert", { shard, table: "tallied", doc: { key: "d", fail: true } });
    expect(bad.status).toBeGreaterThanOrEqual(400);
    expect(await tally(shard, "d")).toEqual(["insert", "update", "delete"]);
  });

  it("a throwing trigger fails only its own item of a group-committed batch", async () => {
    const shard = "trig:batch";
    const stub = shardStub(shard);
    await stub.warm(shard);
    const outcomes = await runInDurableObject(stub, (instance: Shard) =>
      Promise.all(Array.from({ length: 5 }, (_, i) => instance.mutation(shard, "tallies:add", { key: "b", ...(i === 2 ? { fail: true } : {}) }, null))),
    );
    expect(outcomes.map((o) => o.ok)).toEqual([true, true, false, true, true]);
    expect(outcomes[2]).toMatchObject({ ok: false, error: { message: expect.stringContaining("trigger refused") } });
    expect(await tally(shard, "b")).toEqual(["insert", "insert", "insert", "insert"]);
    expect((await stub.inspect()).stats).toMatchObject({ batches: 1 });
  });
});

// contracts.md "Transaction state": every path that runs a mutation flushes its state, in the mutation's own commit.
describe("transaction state (defineTxnState)", () => {
  const log = (shard: string) => tally(shard, "txn-log");

  it("is flushed in the client's mutation: subscribers get its rows in the same push, and a replay flushes nothing", async () => {
    const shard = "txn:client";
    const c = await connect(shard);
    await hello(c);
    c.send({ t: "sub", qid: "own", fn: "tallies:get", args: { key: "txn:1" } });
    c.send({ t: "sub", qid: "log", fn: "tallies:get", args: { key: "txn-log" } });
    for (const qid of ["own", "log"]) await c.waitFor(is("snap", (m) => m.qid === qid));
    const send = () => c.send({ t: "mut", mid: "m1", fn: "tallies:addAll", args: { keys: ["txn:1", "txn:2"] } });
    send();
    const p = await c.waitFor<Patch>(is("patch"));
    expect(p.changes.map((x) => [x.qid, x.value]).sort()).toEqual([["log", ["txn:1,txn:2"]], ["own", ["insert"]]]);
    const acks = () => c.frames.filter(is("mres", (m) => m.mid === "m1" && m.ok)).length;
    await until(async () => acks(), (n) => n === 1);
    send();
    await until(async () => acks(), (n) => n === 2);
    expect(await log(shard)).toEqual(["txn:1,txn:2"]);
    c.close();
  });

  it("is flushed for jobs, an action's runMutation and the dashboard's edits", async () => {
    const shard = "txn:paths";
    expect((await api("mutation", { fn: "tallies:addLater", args: { key: "txn:job" }, shard })).body.ok).toBe(true);
    expect(await until(() => log(shard), (x) => x.length === 1)).toEqual(["txn:job"]);
    await SELF.fetch("http://ember/api/action", { method: "POST", body: JSON.stringify({ fn: "tallies:addFromAction", args: { key: "txn:act" }, shard }) });
    expect((await admin("data/insert", { shard, table: "tallied", doc: { key: "txn:dash" } })).status).toBe(200);
    expect(await log(shard)).toEqual(["txn:job", "txn:act", "txn:dash"]);
    expect((await admin("data/insert", { shard, table: "tallied", doc: { key: "txn:bad" } })).status).toBeGreaterThanOrEqual(400);
    expect(await log(shard)).toEqual(["txn:job", "txn:act", "txn:dash"]);
  });

  it("is flushed for the dashboard's edit and delete of a row; a flush that throws keeps the row as it was", async () => {
    const shard = "txn:dash-edits";
    const edit = (id: string, fields: Record<string, unknown>) => admin("data/patch", { shard, table: "tallied", id, fields });
    const id = (await admin("data/insert", { shard, table: "tallied", doc: { key: "txn:a" } })).body.value as string;
    expect((await edit(id, { key: "txn:b" })).status).toBe(200);
    expect(await log(shard)).toEqual(["txn:a", "txn:b"]);
    expect((await edit(id, { key: "txn:bad" })).status).toBeGreaterThanOrEqual(400);
    expect(await log(shard)).toEqual(["txn:a", "txn:b"]);
    expect(await tally(shard, "txn:bad")).toEqual([]);
    // The trigger of a delete is given the row that goes: `txn:b`, not `txn:bad`.
    expect((await admin("data/delete", { shard, table: "tallied", ids: [id] })).status).toBe(200);
    expect(await log(shard)).toEqual(["txn:a", "txn:b", "txn:b"]);
    expect(await tally(shard, "txn:b")).toEqual(["update", "delete"]);
  });

  it("is flushed for a cron, in the commit of what the cron wrote", async () => {
    const shard = "txn:cron";
    const c = await connect(shard);
    await hello(c);
    c.send({ t: "sub", qid: "own", fn: "tallies:get", args: { key: "txn:cron" } });
    c.send({ t: "sub", qid: "log", fn: "tallies:get", args: { key: "txn-log" } });
    for (const qid of ["own", "log"]) await c.waitFor(is("snap", (m) => m.qid === qid));
    // A `System` of its own: the crons of the test app count what the shared one dispatches.
    const system = env.SYSTEM.get(env.SYSTEM.idFromName("system-txn"));
    try {
      setEmberConfig({ ...config, crons: [{ name: "tallies", schedule: "* * * * *", shard, fn: "tallies:add", args: { key: "txn:cron" } } as CronDef] });
      expect(await system.tick(Date.now())).toMatchObject({ dispatched: [{ name: "tallies", shard }], errors: [] });
      // One push has the trigger's row and the flush's: they were committed together.
      const p = await c.waitFor<Patch>(is("patch"));
      expect(p.changes.map((x) => [x.qid, x.value]).sort()).toEqual([["log", ["txn:cron"]], ["own", ["insert"]]]);
    } finally {
      setEmberConfig(config);
      c.close();
    }
  });

  it("is each mutation's own in a group commit; a flush that throws fails its item alone, rows and all", async () => {
    const shard = "txn:batch";
    const stub = shardStub(shard);
    await stub.warm(shard);
    const outcomes = await runInDurableObject(stub, (instance: Shard) =>
      Promise.all(["txn:1", "txn:2", "txn:bad", "txn:3"].map((key) => instance.mutation(shard, "tallies:add", { key }, null))),
    );
    expect(outcomes.map((o) => o.ok)).toEqual([true, true, false, true]);
    expect(outcomes[2]).toMatchObject({ error: { message: expect.stringContaining("flush refused") } });
    expect((await stub.inspect()).stats).toMatchObject({ batches: 1 });
    expect(await log(shard)).toEqual(["txn:1", "txn:2", "txn:3"]);
    expect(await tally(shard, "txn:bad")).toEqual([]);
  });
});
