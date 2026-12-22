// Due indexes end to end in `ember dev` (#247 slice 2): the project's `.due()` through codegen and the Worker build that
// ships (no test flag), delivered by a real shard's alarm in Miniflare, and the runtime's own answer to `ember due arm`.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { loadProject } from "../src/config.ts";
import { dev, type DevSession } from "../src/dev.ts";
import { dueArmShard, dueLs, dueParked, dueRetry } from "../src/due.ts";
import { init } from "../src/init.ts";
import { TMP } from "./helpers.ts";

const dir = join(TMP, `dev-due-${process.pid}`);
let session: DevSession;

const call = async (kind: "query" | "mutation", fn: string, args: unknown = {}, shard = "global:main") => {
  const res = await fetch(new URL(`/api/${kind}`, session.url), { method: "POST", headers: { "content-type": "application/json", origin: session.url.origin }, body: JSON.stringify({ fn, args, shard }) });
  const body = (await res.json()) as { value?: unknown };
  if (res.status !== 200) throw new Error(JSON.stringify(body));
  return body.value;
};

/** The schema, with `due` on `tasks`' index. */
const schema = (due: string) => writeFileSync(join(dir, "ember/schema.ts"), `import { defineSchema, defineShard, defineTable, v } from "@freecorps/ember-server";
import { internal } from "./_generated/api";
export default defineSchema({
  shards: { room: defineShard({ key: v.string() }) },
  tables: {
    sessions: defineTable({ expiresAt: v.number() }).index("by_expiresAt", ["expiresAt"]).due("expiresAt", internal.sessions.expire),
    tasks: defineTable({ at: v.union(v.number(), v.null()), doneAt: v.optional(v.number()) }).index("by_at", ["at"])${due},
    stubborn: defineTable({ at: v.number() }).index("by_at", ["at"]).due("at", internal.stubborn.sweep, { maxAttempts: 1 }),
    fixes: defineTable({}),
  },
});
`);

beforeAll(async () => {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  init({ dir, project: "devdue" });
  schema("");
  for (const f of ["messages", "crons"]) rmSync(join(dir, `ember/${f}.ts`), { force: true });
  writeFileSync(join(dir, "ember/sessions.ts"), `import { v } from "@freecorps/ember-server";
import { dueArgs, internalMutation, mutation, query } from "./_generated/server";
export const add = mutation({ args: { ms: v.number() }, handler: (ctx, a) => void ctx.db.insert("sessions", { expiresAt: Date.now() + a.ms }) });
export const count = query({ args: {}, handler: (ctx) => ctx.db.query("sessions").collect().length });
export const expire = internalMutation({ args: dueArgs("sessions"), handler: (ctx, { ids }) => { for (const id of ids) ctx.db.delete(id); } });
`);
  writeFileSync(join(dir, "ember/tasks.ts"), `import { v } from "@freecorps/ember-server";
import { internalMutation, mutation, query } from "./_generated/server";
export const add = mutation({ args: { at: v.number() }, handler: (ctx, { at }) => void ctx.db.insert("tasks", { at }) });
export const all = query({ args: {}, handler: (ctx) => ctx.db.query("tasks").collect() });
export const done = internalMutation({ args: { ids: v.array(v.id("tasks")), now: v.number() }, handler: (ctx, { ids, now }) => { for (const id of ids) ctx.db.patch(id, { at: null, doneAt: now }); } });
`);
  writeFileSync(join(dir, "ember/stubborn.ts"), `import { v } from "@freecorps/ember-server";
import { dueArgs, internalMutation, mutation, query } from "./_generated/server";
export const add = mutation({ args: {}, handler: (ctx) => ctx.db.insert("stubborn", { at: Date.now() - 1 }) });
export const fix = mutation({ args: {}, handler: (ctx) => void ctx.db.insert("fixes", {}) });
export const count = query({ args: {}, handler: (ctx) => ctx.db.query("stubborn").collect().length });
export const sweep = internalMutation({
  args: dueArgs("stubborn"),
  handler: (ctx, { ids }) => {
    if (!ctx.db.query("fixes").collect().length) throw new Error("not fixed yet");
    for (const id of ids) ctx.db.delete(id);
  },
});
`);
  vi.stubEnv("EMBER_ADMIN_TOKEN", "admin-secret"); // `ember dev` opens the admin endpoints with the shell's token
  session = await dev(loadProject(dir), { port: 0, persist: false, log: () => {} });
});
afterAll(async () => {
  vi.unstubAllEnvs();
  await session?.close();
  rmSync(dir, { recursive: true, force: true });
});

it("delivers a row at its time and leaves a later one; ember due arm reads the shard's bindings and next time", async () => {
  const target = { url: session.url.origin, adminToken: "admin-secret" };
  expect(await dueArmShard(target, "global:main")).toMatchObject({ armed: null, refused: null, bindings: expect.arrayContaining([expect.stringMatching(/^sessions\.by_expiresAt#/)]) as string[] });
  const later = Date.now() + 3_600_000;
  await call("mutation", "sessions:add", { ms: 3_600_000 });
  await call("mutation", "sessions:add", { ms: 300 });
  expect(await call("query", "sessions:count")).toBe(2);
  for (const end = Date.now() + 10_000; (await call("query", "sessions:count")) !== 1; await new Promise((r) => setTimeout(r, 25))) if (Date.now() > end) throw new Error("the due row was not delivered within 10 s");
  const { armed } = await dueArmShard(target, "global:main");
  expect(armed).toBeGreaterThanOrEqual(later);
});

it("ember due ls, parked and retry against the real admin endpoints: a parked row with its error, delivered after the fix", async () => {
  const one = { target: { url: session.url.origin, adminToken: "admin-secret" }, shard: "room:ops", known: () => Promise.reject(new Error("--force asks no catalog")), force: true };
  const until = async (ok: () => Promise<boolean>) => {
    for (const end = Date.now() + 10_000; !(await ok()); await new Promise((r) => setTimeout(r, 25))) if (Date.now() > end) throw new Error("timed out after 10 s");
  };
  const stubborn = async () => (await dueLs(one)).find((d) => d.table === "stubborn")!;
  const id = (await call("mutation", "stubborn:add", {}, one.shard)) as string;
  await until(async () => (await stubborn()).parked === 1);
  expect(await stubborn()).toMatchObject({ index: "by_at", ready: true, dueNow: 0, retrying: 0, next: null });
  expect(await dueParked(one)).toEqual([{ table: "stubborn", index: "by_at", parked: 1, rows: [{ id, due: expect.any(Number) as number, attempts: 1, lastError: expect.stringContaining("not fixed yet") as string, parkedAt: expect.any(Number) as number }] }]);
  await call("mutation", "stubborn:fix", {}, one.shard);
  expect(await dueRetry({ ...one, index: "stubborn.by_at", ids: null })).toBe(1);
  await until(async () => (await call("query", "stubborn:count", {}, one.shard)) === 0);
  expect(await dueParked(one)).toEqual([]);
});

it("a reload that adds a binding wakes the local shards: a row already due in an idle one is delivered", async () => {
  await call("mutation", "tasks:add", { at: Date.now() - 1 }, "room:idle");
  schema('.due("at", internal.tasks.done)');
  await session.reload("code");
  // Nobody calls the shard until well after: its first call would boot it, and a boot arms.
  await new Promise((r) => setTimeout(r, 2_000));
  const asked = Date.now();
  const [task] = (await call("query", "tasks:all", {}, "room:idle")) as Array<{ at: number | null; doneAt?: number }>;
  expect(task).toMatchObject({ at: null, doneAt: expect.any(Number) as number });
  expect(task!.doneAt).toBeLessThan(asked - 500);
});
