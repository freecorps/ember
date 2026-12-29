// Dashboard data editing (admin-data.ts): writes go through the engine (schema validation, indexes, change log,
// subscribers), reads filter and order by index, internal tables stay read-only, and the `_ember` functions are not
// callable by clients.
import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { defineApp, defineSchema, defineShard, defineTable, v } from "@freecorps/ember-server";
import { ADMIN_MODULE, adminDataFunctions } from "../src/admin-data.ts";
import { setEmberConfig } from "../src/config.ts";
import type { ServerMessage } from "../src/protocol.ts";
import { api, connect, hello, is } from "./helpers.ts";
import { config } from "./worker.ts";

type Patch = Extract<ServerMessage, { t: "patch" }>;

const admin = (path: string, body?: unknown, token: string | null = "admin-secret") =>
  SELF.fetch(`http://ember/api/_ember/${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body !== undefined ? { "content-type": "application/json" } : {}) },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  }).then(async (r) => ({ status: r.status, body: (await r.json()) as any }));

describe("dashboard data endpoints", () => {
  it("schema: the app's tables with their fields and indexes; internal and component tables are left out", async () => {
    const r = await admin("schema");
    expect(r.status).toBe(200);
    const messages = r.body.tables.find((t: { name: string }) => t.name === "messages");
    expect(messages.document).toBeTypeOf("object");
    expect(messages.indexes).toEqual(expect.arrayContaining([{ name: "by_channel", kind: "db", fields: ["channel"] }]));
    expect(r.body.tables.every((t: { name: string }) => !t.name.startsWith("_") && !t.name.includes("$"))).toBe(true);
    expect((await admin("schema", undefined, null)).status).toBe(401);
  });

  it("insert / patch / replace / delete run as mutations: validated, indexed, and seen by subscribers", async () => {
    const shard = "dash:edit";
    const sub = await connect(shard);
    await hello(sub);
    sub.send({ t: "sub", qid: "l", fn: "messages:list", args: { channel: "ops" } });
    await sub.waitFor(is("snap"));

    const ins = await admin("data/insert", { shard, table: "messages", doc: { channel: "ops", body: "from the dashboard", _id: "forged", _creationTime: 1 } });
    expect(ins.status).toBe(200);
    const id = ins.body.value as string;
    expect(id).not.toBe("forged");
    const p = await sub.waitFor<Patch>(is("patch"));
    expect(p.changes.map((c) => c.qid)).toEqual(["l"]);

    // The index sees it: a list through by_channel finds it, newest first.
    const list = await admin(`data/list?shard=${shard}&table=messages&index=by_channel&eq=${encodeURIComponent(JSON.stringify(["ops"]))}&order=desc`);
    expect(list.status).toBe(200);
    expect(list.body.value.page.map((d: { _id: string }) => d._id)).toEqual([id]);
    expect((await admin(`data/list?shard=${shard}&table=messages&index=by_channel&eq=${encodeURIComponent(JSON.stringify(["other"]))}`)).body.value.page).toEqual([]);

    // Schema validation: a wrong type or a missing required field is refused, nothing written.
    const bad = await admin("data/insert", { shard, table: "messages", doc: { channel: 1, body: "x" } });
    expect([bad.status, bad.body.error.code]).toEqual([400, "ValidationError"]);
    const missing = await admin("data/patch", { shard, table: "messages", id, fields: { body: undefined, channel: 5 } });
    expect(missing.status).toBe(400);

    const patched = await admin("data/patch", { shard, table: "messages", id, fields: { body: "edited" } });
    expect(patched.body.value).toMatchObject({ _id: id, channel: "ops", body: "edited" });
    await sub.waitFor<Patch>(is("patch"));
    const replaced = await admin("data/replace", { shard, table: "messages", id, doc: { channel: "moved", body: "replaced" } });
    expect(replaced.body.value).toMatchObject({ _id: id, channel: "moved", body: "replaced" });
    // The index follows the replace.
    expect((await admin(`data/list?shard=${shard}&table=messages&index=by_channel&eq=${encodeURIComponent(JSON.stringify(["moved"]))}`)).body.value.page).toHaveLength(1);

    // An id of another table, or a missing one, is refused before anything changes (all or nothing).
    const other = await admin("data/insert", { shard, table: "runs", doc: { label: "r", at: 1 } });
    const mixed = await admin("data/delete", { shard, table: "messages", ids: [id, other.body.value] });
    expect([mixed.status, mixed.body.error.code]).toEqual([404, "NotFound"]);
    expect((await admin(`data/list?shard=${shard}&table=messages`)).body.value.page).toHaveLength(1);
    const del = await admin("data/delete", { shard, table: "messages", ids: [id, id] });
    expect(del.body.value).toEqual({ deleted: 1 });
    expect((await admin(`data/list?shard=${shard}&table=messages`)).body.value.page).toEqual([]);
    sub.close();
  });

  it("a row in another shard than its key's, or away from its parent, is the caller's mistake; a parent with children is a conflict; too many are over a limit", async () => {
    const { crons: _c, triggers: _t, ...base } = config;
    const org = { org: v.string() };
    const tables = {
      orders: defineTable(org).shard("org", "org"),
      lines: defineTable({ ...org, order: v.id("orders") }).shard("org", "org").within("orders", "order", { onDelete: "restrict" }),
      parts: defineTable({ ...org, line: v.id("lines") }).shard("org", "org").within("lines", "line", { onDelete: "cascade" }),
      bills: defineTable({ ...org, paidAt: v.number() }).shard("org", "org").index("by_paid", ["paidAt"]).retain({ hot: "1d", by: "paidAt" }),
    };
    const schema = defineSchema({ shards: { org: defineShard({ key: v.string() }) }, tables });
    // (`createEmberWorker` adds these to an app's own.)
    setEmberConfig({ ...base, app: defineApp({ limits: { documentsRead: 9 } }), schema, functions: { [ADMIN_MODULE]: adminDataFunctions(() => schema.manifest) } } as never);
    try {
      const shard = "org:dash";
      const insert = (table: string, doc: object) => admin("data/insert", { shard, table, doc: { org: "dash", ...doc } });
      const remove = async (table: string, id: string) => ((r) => [r.status, r.body.error?.code])(await admin("data/delete", { shard, table, ids: [id] }));
      const [order, gone] = [(await insert("orders", {})).body.value, (await insert("orders", {})).body.value];
      expect(await remove("orders", gone)).toEqual([200, undefined]);
      const wrong = await insert("orders", { org: "other" });
      expect([wrong.status, wrong.body.error.code]).toEqual([400, "WrongShard"]);
      const orphan = await insert("lines", { order: gone });
      expect([orphan.status, orphan.body.error.code]).toEqual([400, "ParentNotFound"]);
      const line = (await insert("lines", { order })).body.value;
      for (let i = 0; i < 3; i++) await insert("parts", { line });
      expect(await remove("orders", order)).toEqual([409, "ChildrenExist"]);
      const parts = async () => (await admin(`data/list?shard=${shard}&table=parts`)).body.value.page.length;
      expect(await parts()).toBe(3);
      expect([await remove("lines", line), await parts(), await remove("orders", order)]).toEqual([[200, undefined], 0, [200, undefined]]);
      // Too many children for one transaction: the caller's too, and no failure of the server.
      const long = (await insert("lines", { order: (await insert("orders", {})).body.value })).body.value;
      for (let i = 0; i < 9; i++) await insert("parts", { line: long });
      expect([await remove("lines", long), await parts()]).toEqual([[400, "TooManyDocumentsRead"], 9]);
      // An operator does not change a row that is old enough to leave the shard either (`.retain()`).
      const paid = (await insert("bills", { paidAt: 1 })).body.value;
      const patched = await admin("data/patch", { shard, table: "bills", id: paid, fields: { paidAt: 2 } });
      expect([patched.status, patched.body.error?.code, await remove("bills", paid)]).toEqual([409, "RetainedRowImmutable", [409, "RetainedRowImmutable"]]);
    } finally {
      setEmberConfig(config);
    }
  });

  it("internal tables, unknown tables and non-db indexes are refused; the functions are not callable by clients", async () => {
    const shard = "dash:guard";
    expect((await admin("data/insert", { shard, table: "_jobs", doc: {} })).body.error.code).toBe("Forbidden");
    expect((await admin("data/insert", { shard, table: "_jobs", doc: {} })).status).toBe(403);
    expect((await admin("data/delete", { shard, table: "nope", ids: [] })).status).toBe(404);
    expect((await admin(`data/list?shard=${shard}&table=messages&index=search_body`)).status).toBe(404);
    expect((await admin(`data/list?shard=${shard}&table=messages&eq=notjson`)).status).toBe(400);
    expect((await admin("data/insert", { shard: "no colon", table: "messages", doc: {} })).status).toBe(400);
    expect((await admin("data/insert", { shard, table: "messages", doc: { channel: "x", body: "y" } }, "wrong")).status).toBe(401);
    // A client calling the internal functions directly is refused.
    const q = await api("query", { fn: "_ember:dataList", args: { table: "messages" }, shard });
    expect(q.status).toBeGreaterThanOrEqual(400);
    const m = await api("mutation", { fn: "_ember:dataInsert", args: { table: "messages", doc: { channel: "x", body: "y" } }, shard });
    expect(m.status).toBeGreaterThanOrEqual(400);
    expect((await admin(`data/list?shard=${shard}&table=messages`)).body.value.page).toEqual([]);
  });

  it("pages with a cursor in either order", async () => {
    const shard = "dash:page";
    for (let i = 0; i < 5; i++) await admin("data/insert", { shard, table: "runs", doc: { label: `r${i}`, at: i } });
    const first = await admin(`data/list?shard=${shard}&table=runs&limit=2&order=desc`);
    expect(first.body.value.page.map((d: { label: string }) => d.label)).toEqual(["r4", "r3"]);
    const second = await admin(`data/list?shard=${shard}&table=runs&limit=2&order=desc&cursor=${encodeURIComponent(first.body.value.continueCursor)}`);
    expect(second.body.value.page.map((d: { label: string }) => d.label)).toEqual(["r2", "r1"]);
  });

  it("level 16: a direct get by _id, range bounds on the next index field, full-text search, bulk delete", async () => {
    const shard = "dash:v2";
    const ids: string[] = [];
    for (let i = 1; i <= 5; i++) ids.push((await admin("data/insert", { shard, table: "wide", doc: { a: i % 2 ? "odd" : "even", b: i, c: `c${i}` } })).body.value);
    const list = (qs: string) => admin(`data/list?shard=${shard}&table=wide&${qs}`);
    const bs = (r: { body: { value: { page: Array<{ b: number }> } } }) => r.body.value.page.map((d) => d.b);

    // `id`: that document, or nothing (another table's id, a malformed one).
    expect((await list(`id=${ids[2]}`)).body.value).toMatchObject({ page: [{ _id: ids[2], b: 3 }], isDone: true });
    expect((await list("id=nope")).body.value.page).toEqual([]);
    // An empty id is a get that finds nothing, not the whole table.
    expect((await list("id=")).body.value).toMatchObject({ page: [], isDone: true });
    const other = (await admin("data/insert", { shard, table: "runs", doc: { label: "r", at: 1 } })).body.value as string;
    expect((await list(`id=${other}`)).body.value.page).toEqual([]);

    // Bounds after the eq prefix: on by_b itself, then on _creationTime after a full prefix.
    const j = (x: unknown) => encodeURIComponent(JSON.stringify(x));
    expect(bs(await list(`index=by_b&gte=${j(2)}&lt=${j(4)}`))).toEqual([2, 3]);
    expect(bs(await list(`index=by_b&gt=${j(3)}&order=desc`))).toEqual([5, 4]);
    expect(bs(await list(`index=by_b&lte=${j(1)}`))).toEqual([1]);
    // A text bound as the Data Browser sends it (JSON.stringify of the typed value: `"odd"` with its quotes).
    expect(bs(await list(`index=by_a&gte=${encodeURIComponent(JSON.stringify("odd"))}`))).toEqual([1, 3, 5]);
    expect(bs(await list(`index=by_a&lt=${encodeURIComponent('"odd"')}`))).toEqual([2, 4]);
    const all = (await list("limit=10")).body.value.page as Array<{ _creationTime: number; b: number }>;
    expect(bs(await list(`gt=${j(all[2]!._creationTime)}`))).toEqual([4, 5]);
    expect(bs(await list(`index=by_a&eq=${j(["odd"])}&gte=${j(all[1]!._creationTime)}`))).toEqual([3, 5]);
    // Refused: two lower bounds, an unknown bound, a value no index key holds, a bound past the index's fields.
    expect((await list(`index=by_b&gt=${j(1)}&gte=${j(1)}`)).status).toBe(400);
    expect((await list(`index=by_b&lt=${j(5)}&lte=${j(5)}`)).status).toBe(400);
    expect((await list(`index=by_b&eq=${j([1, 2])}`)).status).toBe(400);
    expect((await admin(`data/list?shard=${shard}&table=wide&index=by_b&gt=notjson`)).status).toBe(400);
    expect((await list(`index=by_b&gt=${j({ $int64: "5" })}`)).status).toBe(200);
    expect((await list(`index=nope&gt=${j(1)}`)).status).toBe(404);

    // Full-text search through messages.search_body (FTS5).
    await admin("data/insert", { shard, table: "messages", doc: { channel: "ops", body: "the deploy finished" } });
    await admin("data/insert", { shard, table: "messages", doc: { channel: "ops", body: "lunch at noon" } });
    const found = await admin(`data/list?shard=${shard}&table=messages&index=search_body&search=deploy`);
    expect(found.body.value.page.map((d: { body: string }) => d.body)).toEqual(["the deploy finished"]);
    expect((await admin(`data/list?shard=${shard}&table=messages&index=by_channel&search=deploy`)).status).toBe(404);
    expect((await admin(`data/list?shard=${shard}&table=messages&index=search_body&search=${"a".repeat(1001)}`)).status).toBe(400);

    // Bulk delete: one call, all or nothing.
    expect((await admin("data/delete", { shard, table: "wide", ids: ids.slice(0, 3) })).body.value).toEqual({ deleted: 3 });
    expect(bs(await list("limit=10"))).toEqual([4, 5]);
  });
});
