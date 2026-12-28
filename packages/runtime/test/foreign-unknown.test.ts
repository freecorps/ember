// Convex ids whose table number a shard does not know (#803, docs/design/contracts.md "Convex IDs"), on real shards: a shard made after
// the import of `global:main` receives its copies and answers their ids, and a live query that found nothing hears of the document,
// whether a delivery brings it or an import does. The engine's part: packages/server/test/foreign-unknown.test.ts; the tries of a parked
// target: replicated.test.ts.
import { createExecutionContext, env, evictDurableObject, runInDurableObject, waitOnExecutionContext } from "cloudflare:test";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { defineSchema, defineShard, defineTable, makeConvexId, mutation, query, seededRandom, v, type MutationCtx, type QueryCtx } from "@freecorps/ember-server";
import { encodeJson } from "@freecorps/ember-values";
import { setEmberConfig } from "../src/config.ts";
import { createEmberWorker, type EmberConfig, type Shard } from "../src/index.ts";
import { runAlarm } from "./alarms.ts";
import { appWithoutScreens } from "./components-app.ts";
import { connect, hello, is, sleep } from "./helpers.ts";
import { config } from "./worker.ts";

const PLANS = 10_001;
const NOTES = 10_002;
const ORDERS = 10_003;
const rnd = seededRandom(803);
const T0 = 1_700_000_000_000;
const { crons: _noCrons, triggers: _noTriggers, ...base } = config;
const functions = {
  t: {
    plan: query({ args: { id: v.id("plans") }, handler: (ctx: QueryCtx, a: { id: string }) => (ctx.db as any).get(a.id)?.name ?? null }),
    note: query({ args: { id: v.id("notes") }, handler: (ctx: QueryCtx, a: { id: string }) => (ctx.db as any).get(a.id)?.body ?? null }),
    add: mutation({ args: { name: v.string(), note: v.optional(v.id("notes")) }, handler: (ctx: MutationCtx, a: { name: string }) => (ctx.db as any).insert("plans", a) }),
    asks: query({ args: { id: v.string() }, handler: (ctx: QueryCtx, a: { id: string }) => (ctx.db as any).normalizeId("notes", a.id) }),
    names: query({ args: {}, handler: (ctx: QueryCtx) => (ctx.db as any).query("plans").collect().map((p: { name: string }) => p.name) }),
    order: mutation({ args: { plan: v.id("plans") }, handler: (ctx: MutationCtx, a: { plan: string }) => (ctx.db as any).insert("orders", a) }),
    rename: mutation({ args: { id: v.id("plans"), name: v.string() }, handler: (ctx: MutationCtx, a: { id: string; name: string }) => (ctx.db as any).patch(a.id, { name: a.name }) }),
  },
};
const cfg: EmberConfig = {
  ...base,
  app: appWithoutScreens,
  schema: defineSchema({
    shards: { team: defineShard({ key: v.string() }) },
    tables: { plans: defineTable({ name: v.string(), note: v.optional(v.id("notes")) }).replicated(), notes: defineTable({ body: v.string() }), orders: defineTable({ plan: v.id("plans") }) },
  }),
  functions,
};

const byName = (name: string) => env.SHARD.get(env.SHARD.idFromName(name));
let worker: ReturnType<typeof createEmberWorker>;
async function call(path: string, body: unknown): Promise<any> {
  const ctx = createExecutionContext();
  const headers = { "content-type": "application/json", ...(path.startsWith("/api/_ember/") ? { authorization: "Bearer admin-secret" } : {}) };
  const res = await worker.fetch(new Request(`http://ember${path}`, { method: "POST", headers, body: encodeJson(body) }), env as never, ctx);
  await waitOnExecutionContext(ctx);
  return res.json();
}
const imports = async (shard: string, table: string, number: number, docs: Array<Record<string, unknown>>) => {
  expect(await call("/api/_ember/import/begin", { shard, foreignIds: { convex: { [number]: table } }, tables: [table] })).toMatchObject({ ok: true });
  expect(await call("/api/_ember/import/batch", { shard, table, docs })).toMatchObject({ ok: true, value: { written: docs.length } });
  expect(await call("/api/_ember/import/finish", { shard })).toMatchObject({ ok: true });
};
const foreignIds = (shard: string) =>
  runInDurableObject(byName(shard), (_i: Shard, s) => {
    const r = s.storage.sql.exec("SELECT value FROM _ember_meta WHERE key = 'foreign_ids'").toArray()[0];
    return r ? JSON.parse(String(r.value)) : null;
  });
/** Turns of `global:main`'s alarm until `ok`. */
async function pushUntil(ok: () => Promise<boolean>): Promise<void> {
  for (let n = 0; n < 300; n++) {
    if (await ok()) return;
    await runAlarm(byName("global:main"));
    await sleep(10);
  }
  throw new Error("the copy never arrived");
}

beforeAll(async () => {
  worker = createEmberWorker(cfg);
  await evictDurableObject(byName("global:main")).catch((e: unknown) => {
    if (!/not currently running/.test(String(e))) throw e;
  });
});
afterAll(() => setEmberConfig(config));

describe("ids of a table number the shard does not know", () => {
  it("a shard made after the import: a live query that found nothing gets the copy, and the next writes follow", async () => {
    const id = makeConvexId(PLANS, rnd);
    const later = makeConvexId(PLANS, rnd);
    const shard = "team:made-later";
    await imports("global:main", "plans", PLANS, [{ _id: id, _creationTime: T0, name: "pro" }]);
    // An id nobody sent here yet: accepted, stored, and watched.
    expect(await call("/api/mutation", { fn: "t:order", args: { plan: later }, shard })).toMatchObject({ ok: true });
    const c = await connect(shard);
    await hello(c);
    c.send({ t: "sub", qid: "p", fn: "t:plan", args: { id: later } });
    expect(await c.waitFor(is("snap", (m) => m.qid === "p"))).toMatchObject({ value: null });
    await pushUntil(async () => (await call("/api/query", { fn: "t:plan", args: { id }, shard })).value === "pro");
    expect(await foreignIds(shard)).toEqual({ convex: { [PLANS]: "plans" } });

    await imports("global:main", "plans", PLANS, [{ _id: later, _creationTime: T0 + 1, name: "team" }]);
    expect(await call("/api/_ember/replicas/resync", { all: true, source: "global:main" })).toMatchObject({ ok: true });
    let seen: unknown = null;
    void c.waitFor(is("patch", (m) => m.changes.some((x) => x.qid === "p")), 10_000).then((m) => (seen = m));
    await pushUntil(async () => seen !== null);
    expect(seen).toMatchObject({ changes: [{ qid: "p", value: "team" }] });
    // A write in `global:main` reaches it as a delta.
    expect(await call("/api/mutation", { fn: "t:rename", args: { id, name: "max" }, shard: "global:main" })).toMatchObject({ ok: true });
    await pushUntil(async () => (await call("/api/query", { fn: "t:plan", args: { id }, shard })).value === "max");
    c.close();
  });

  it("a wrong id that global:main took for a possible one does not stop the copies to a shard that knows its number", async () => {
    const shard = "team:tenant";
    expect(await call("/api/_ember/import/begin", { shard, foreignIds: { convex: { [NOTES]: "notes", [ORDERS]: "orders" } }, tables: ["notes"] })).toMatchObject({ ok: true });
    expect(await call("/api/_ember/import/finish", { shard })).toMatchObject({ ok: true });
    const add = (args: Record<string, unknown>) => call("/api/mutation", { fn: "t:add", args, shard: "global:main" });
    const names = async (): Promise<string[]> => (await call("/api/query", { fn: "t:names", args: {}, shard })).value;
    expect(await add({ name: "first" })).toMatchObject({ ok: true });
    await pushUntil(async () => (await names()).includes("first"));
    expect(await add({ name: "wrong", note: makeConvexId(ORDERS, rnd) })).toMatchObject({ ok: true });
    expect(await add({ name: "after" })).toMatchObject({ ok: true });
    await pushUntil(async () => (await names()).includes("after"));
    expect((await names()).filter((x) => ["first", "wrong", "after"].includes(x))).toEqual(["first", "wrong", "after"]);
  });

  it("a live query that asked whose table an id is hears it when another row tells the number", async () => {
    const shard = "team:asks";
    const c = await connect(shard);
    await hello(c);
    const id = makeConvexId(PLANS, rnd);
    c.send({ t: "sub", qid: "a", fn: "t:asks", args: { id } });
    expect(await c.waitFor(is("snap", (m) => m.qid === "a"))).toMatchObject({ value: id });
    let seen: unknown = null;
    void c.waitFor(is("patch", (m) => m.changes.some((x) => x.qid === "a")), 10_000).then((m) => (seen = m));
    await pushUntil(async () => seen !== null);
    expect(seen).toMatchObject({ changes: [{ qid: "a", value: null }] });
    c.close();
  });

  for (const evict of [false, true]) {
    it(`a client that was away while the shard learned the number gets the new answer when it resumes${evict ? ", also from a shard that started again" : ""}`, async () => {
      const shard = `team:resumes-${evict}`;
      // (A shard's first use: before the client's versions are of any.)
      const id = makeConvexId(PLANS, rnd);
      const clientId = `c-${evict}`;
      const ask = async (resume?: { version: number; epoch: string; ik?: string }) => {
        const c = await connect(shard);
        const { epoch } = (await hello(c, clientId)) as any;
        c.send({ t: "sub", qid: "a", fn: "t:asks", args: { id }, ...(resume && { resume }) });
        const snap = (await c.waitFor(is("snap", (m) => m.qid === "a"))) as any;
        c.close();
        return { snap, resume: { version: snap.version, epoch, ...(snap.ik ? { ik: snap.ik } : {}) } };
      };
      const first = await ask();
      expect(first.snap).toMatchObject({ value: id });
      await pushUntil(async () => (await foreignIds(shard))?.convex?.[PLANS] === "plans");
      if (evict) await evictDurableObject(byName(shard));
      const second = await ask(first.resume);
      expect(second.snap).toMatchObject({ value: null });
      expect(second.snap.unchanged).toBeUndefined();
      expect((await ask(second.resume)).snap).toMatchObject({ unchanged: true });
    });
  }

  it("an import brings the document: the socket that read null is closed, and no answer from before it is given again", async () => {
    const id = makeConvexId(NOTES, rnd);
    const shard = "team:imported-into";
    const c = await connect(shard);
    const ready = await hello(c);
    c.send({ t: "sub", qid: "p", fn: "t:note", args: { id } });
    const before = (await c.waitFor(is("snap", (m) => m.qid === "p"))) as any;
    expect(before.value).toBeNull();
    const closed = new Promise<number>((res) => c.ws.addEventListener("close", (e) => res(e.code)));
    await imports(shard, "notes", NOTES, [{ _id: id, _creationTime: T0, body: "here" }]);
    expect(await closed).toBe(1012);
    // As the client does: it comes back with the versions it had, which are of an epoch that is over.
    const again = await connect(shard);
    expect((await hello(again) as any).epoch).not.toBe((ready as any).epoch);
    again.send({ t: "sub", qid: "p", fn: "t:note", args: { id }, resume: { version: before.version, epoch: (ready as any).epoch, ...(before.ik ? { ik: before.ik } : {}) } });
    expect(await again.waitFor(is("snap", (m) => m.qid === "p"))).toMatchObject({ value: "here" });
    again.close();
  });
});
