// The e2ee dashboard screen's counters (dashboard.ts) over the real engine: review of PR 8 (N6 and Mira's threads).
// A counter is a capped read shown as "1000+" above the cap, never a page of 200 rows filtered after, and per log /
// per user through the tables' indexes; every read of one screen query shares one budget (DASHBOARD_READ_BUDGET), so a
// busy shard never makes the screen throw TooManyDocumentsRead (second fix round, N6).
import { defineSchema, defineTable, queryGeneric, v, anyApi } from "@freecorps/ember-server";
import { emberTest } from "@freecorps/ember-testing";
import { expect, it } from "vitest";
import { DASHBOARD_READ_BUDGET, directory, kt, overview, revocations } from "../../src/dashboard.ts";

const any = v.any();
const schema = defineSchema({
  tables: {
    org_state: defineTable({ orgId: v.string() }),
    scopes: defineTable({ scope: v.string() }),
    org_members: defineTable({ userId: v.string() }),
    e2ee_grants: defineTable({ gid: v.string() }),
    migration_jobs: defineTable({ state: v.string() }),
    pending_revocations: defineTable({ orgId: v.string(), userId: v.string(), reason: v.string(), at: v.number(), resolvedSeq: v.optional(v.number()) }),
    users: defineTable({ userId: v.string(), chainGen: v.number(), seq: v.number() }),
    user_devices: defineTable({ userId: v.string(), deviceId: v.string(), revoked: v.optional(v.boolean()) }).index("by_user", ["userId", "deviceId"]),
    dir_users: defineTable({ userId: v.string(), chainGen: v.number(), seq: v.number() }),
    dir_user_devices: defineTable({ userId: v.string(), deviceId: v.string(), revoked: v.optional(v.boolean()) }).index("by_user", ["userId", "deviceId"]),
    kt_log: defineTable({ logId: v.string(), treeSize: v.number(), timestamp: v.number(), extra: v.optional(any) }),
    kt_pending: defineTable({ logId: v.string(), chain: v.string(), entity: v.string(), prio: v.number() }).index("by_order", ["logId", "prio"]),
    kt_blocked: defineTable({ logId: v.string(), chain: v.string(), entity: v.string() }).index("by_entity", ["logId", "chain", "entity"]),
  },
});
const modules = {
  d: {
    overview: queryGeneric({ args: {}, handler: (ctx: any) => overview(ctx) }),
    directory: queryGeneric({ args: {}, handler: (ctx: any) => directory(ctx) }),
    revocations: queryGeneric({ args: {}, handler: (ctx: any) => revocations(ctx) }),
    kt: queryGeneric({ args: {}, handler: (ctx: any) => kt(ctx) }),
  },
};
const api = anyApi as any;

it("pending revocations are counted past a page (the filter runs in the read, the table agrees)", async () => {
  const t = emberTest({ schema, modules });
  await t.run(async (ctx: any) => {
    for (let i = 0; i < 260; i++) ctx.db.insert("pending_revocations", { orgId: "acme", userId: `u${i}`, reason: "removed", at: i, ...(i < 250 ? { resolvedSeq: i + 1 } : {}) });
  });
  // 250 resolved first, then 10 pending: a page of 200 rows filtered after would say 0.
  expect((await t.query(api.d.overview, {})).pendingRevocations).toBe(10);
  expect((await t.query(api.d.revocations, {})).every((r: { resolved: boolean }) => r.resolved)).toBe(true);
});

it("device counts per user come from the user's own mode's table, past 2000 devices in the shard", async () => {
  const t = emberTest({ schema, modules });
  await t.run(async (ctx: any) => {
    ctx.db.insert("users", { userId: "zed", chainGen: 0, seq: 1 });
    for (let i = 0; i < 2100; i++) ctx.db.insert("user_devices", { userId: i < 2050 ? "aaa" : "zed", deviceId: `d${String(i).padStart(5, "0")}`, ...(i % 10 === 0 ? { revoked: true } : {}) });
    ctx.db.insert("dir_users", { userId: "dan", chainGen: 0, seq: 1 });
    ctx.db.insert("dir_user_devices", { userId: "dan", deviceId: "x", revoked: true });
    // A device row of a replicated user in the sharded table is not his.
    ctx.db.insert("dir_user_devices", { userId: "zed", deviceId: "y" });
  });
  const dir = await t.query(api.d.directory, {});
  expect(dir.map((u: any) => [u.userId, u.devices, u.revoked])).toEqual([["zed", 50, 5], ["dan", 1, 1]]);
});

it("KT pending and blocked are counted per log, each capped on its own", async () => {
  const t = emberTest({ schema, modules });
  await t.run(async (ctx: any) => {
    ctx.db.insert("kt_log", { logId: "busy", treeSize: 1, timestamp: 1 });
    ctx.db.insert("kt_log", { logId: "quiet", treeSize: 1, timestamp: 1 });
    for (let i = 0; i < 3; i++) ctx.db.insert("kt_pending", { logId: "quiet", chain: "u", entity: `q${i}`, prio: 1 });
    ctx.db.insert("kt_blocked", { logId: "quiet", chain: "u", entity: "b" });
  });
  await t.run(async (ctx: any) => {
    for (let i = 0; i < 1001; i++) ctx.db.insert("kt_pending", { logId: "busy", chain: "u", entity: `e${i}`, prio: 1 });
  });
  const logs = await t.query(api.d.kt, {});
  expect(logs.map((l: any) => [l.logId, l.pending, l.blocked])).toEqual([["busy", "1000+", 0], ["quiet", 3, 1]]);
});

const insertMany = async (t: ReturnType<typeof emberTest>, n: number, row: (i: number) => [string, Record<string, unknown>]) => {
  for (let at = 0; at < n; at += 3000) {
    await t.run(async (ctx: any) => {
      for (let i = at; i < Math.min(n, at + 3000); i++) ctx.db.insert(...row(i));
    });
  }
};

it("overview on a busy shard (9,000 grants and 9,000 members) stays below the read limit", async () => {
  const t = emberTest({ schema, modules });
  await insertMany(t, 9000, (i) => ["e2ee_grants", { gid: `g${i}` }]);
  await insertMany(t, 9000, (i) => ["org_members", { userId: `u${i}` }]);
  // Used to read up to 10,001 rows per counter: 18,002 here, above the 16,384 documents of one transaction.
  expect(await t.query(api.d.overview, {})).toMatchObject({ grants: "1000+", members: "1000+", scopes: 0, orgs: 0 });
}, 120_000);

it("KT with two busy logs (9,000 pending each) stays below the read limit", async () => {
  const t = emberTest({ schema, modules });
  await t.run(async (ctx: any) => {
    ctx.db.insert("kt_log", { logId: "a", treeSize: 1, timestamp: 1 });
    ctx.db.insert("kt_log", { logId: "b", treeSize: 1, timestamp: 1 });
  });
  for (const logId of ["a", "b"]) await insertMany(t, 9000, (i) => ["kt_pending", { logId, chain: "u", entity: `e${i}`, prio: 1 }]);
  const logs = await t.query(api.d.kt, {});
  expect(logs.map((l: any) => [l.logId, l.pending])).toEqual([["a", "1000+"], ["b", "1000+"]]);
}, 120_000);

it("many busy users share one read budget: the ones past it read as a lower bound (n+), never a throw", async () => {
  const t = emberTest({ schema, modules });
  const users = Math.ceil(DASHBOARD_READ_BUDGET / 1001) + 2; // 14 users of 1,001 devices: 14,014 rows to count
  await t.run(async (ctx: any) => {
    for (let u = 0; u < users; u++) ctx.db.insert("users", { userId: `u${String(u).padStart(2, "0")}`, chainGen: 0, seq: 1 });
  });
  await insertMany(t, users * 1001, (i) => ["user_devices", { userId: `u${String(Math.floor(i / 1001)).padStart(2, "0")}`, deviceId: `d${i}` }]);
  const dir = await t.query(api.d.directory, {});
  expect(dir).toHaveLength(users);
  expect(dir.slice(0, 11).every((u: any) => u.devices === "1000+")).toBe(true);
  // The budget ran out in the 12th user: what it read, with a +, then "0+" (not counted), never an exact-looking 0.
  expect(dir.slice(11).map((u: any) => u.devices)).toEqual([`${DASHBOARD_READ_BUDGET - 14 - 11 * 1001}+`, "0+", "0+"]);
  expect(dir.slice(11).every((u: any) => String(u.revoked).endsWith("+"))).toBe(true);
}, 120_000);
