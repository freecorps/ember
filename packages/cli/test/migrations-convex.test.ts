// `@freecorps/ember-migrations/convex` (#239) on a local runtime (Miniflare): its runner, the shard's real scheduler, and
// `ember migrations` over the same rows.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import type { Miniflare } from "miniflare";
import { buildWorker } from "../src/build.ts";
import { codegen } from "../src/codegen/index.ts";
import type { Project } from "../src/config.ts";
import { startLocal } from "../src/local.ts";
import { adminRun, cancelMigration, migrationStatus, runMigration, type MigrationsOptions } from "../src/migrations.ts";
import { cleanup, sampleProject } from "./helpers.ts";

const APP_CONFIG = `import { defineApp } from "@freecorps/ember-server";
import { migrations } from "@freecorps/ember-migrations/convex";

export default defineApp().use(migrations);
`;

const BACKFILL = `import { Migrations, type MigrationStatus } from "@freecorps/ember-migrations/convex";
import { internal } from "./_generated/api";
import { components, internalMutation, internalQuery } from "./_generated/server";
import schema from "./schema";

export const migrations = new Migrations(components.migrations, { internalMutation, schema, defaultBatchSize: 2 });

export const setEdited = migrations.define({ table: "messages", migrateOne: () => ({ edited: false }) });
export const andAgain = migrations.define({ table: "messages", migrateOne: () => ({ edited: true }) });
export const runAll = migrations.runner([internal.backfill.setEdited, internal.backfill.andAgain]);
export const status = internalQuery({ args: {}, handler: (ctx): MigrationStatus[] => migrations.getStatus(ctx, {}) });
`;

let project: Project;
let mf: Miniflare;
let o: MigrationsOptions;

beforeAll(async () => {
  project = sampleProject("migrations-convex");
  writeFileSync(join(project.dir, "ember.config.ts"), APP_CONFIG);
  writeFileSync(join(project.dir, "backfill.ts"), BACKFILL);
  expect((await codegen(project)).warnings).toEqual([]);
  const local = await startLocal(project, await buildWorker(project), { persist: false, vars: { EMBER_ADMIN_TOKEN: "local-admin" } });
  mf = local.mf;
  const fetchImpl = ((input: RequestInfo | URL, init?: RequestInit) => mf.dispatchFetch(String(input), init as any)) as unknown as typeof fetch;
  o = { url: local.url.href, adminToken: "local-admin", project, fetch: fetchImpl, log: () => {} };
  for (let i = 0; i < 5; i++) await run("messages:send", { channel: "general", author: "ada", body: `m${i}` });
}, 120_000);
afterAll(async () => {
  await mf?.dispose();
  cleanup(project);
});

const run = <T>(fn: string, args: Record<string, unknown> = {}) => adminRun<T>(o, fn, args, "global:main");
/** Newest first. */
const edited = async () => (await run<Array<{ edited?: boolean }>>("messages:list", { channel: "general" })).map((m) => m.edited ?? null);

it("a runner's first batch is in its call, the rest of the series on the scheduler", async () => {
  expect(await run("backfill:runAll", { oneBatchOnly: true })).toMatchObject({ Name: "backfill:setEdited", processed: 2 });
  expect(await edited()).toEqual([null, null, null, false, false]);
  expect(await run("backfill:status")).toMatchObject([{ name: "backfill:setEdited", state: "unknown", processed: 2 }]);

  expect(await run("backfill:runAll")).toMatchObject({ Status: "Migration running.", processed: 4, nextUp: ["backfill:andAgain"] });
  await expect.poll(() => edited(), { timeout: 20_000 }).toEqual([true, true, true, true, true]);
  expect(await run("backfill:status")).toMatchObject([
    { name: "backfill:setEdited", state: "success", processed: 5 },
    { name: "backfill:andAgain", state: "success", processed: 5 },
  ]);
}, 60_000);

it("ember migrations runs, reads and cancels them, and a runner is none", async () => {
  const outs = await runMigration({ ...o, reset: true, wait: true, pollMs: 100, waitTimeoutMs: 30_000 }, "setEdited");
  expect(outs).toMatchObject([{ status: { name: "backfill:setEdited", status: "done", processed: 5, batches: 3 } }]);
  expect((await migrationStatus(o)).map((x) => x.status?.name)).toEqual(["backfill:andAgain", "backfill:setEdited"]);
  expect(await cancelMigration(o, "setEdited")).toEqual([{ shard: "global:main", canceled: false }]);
  await run("backfill:runAll", { reset: true, batchSize: 1, oneBatchOnly: true });
  expect(await cancelMigration(o, "setEdited")).toEqual([{ shard: "global:main", canceled: false }]);
  await expect(runMigration(o, "runAll")).rejects.toThrow(/No migration named "runAll"/);
  await expect(runMigration(o, "backfill:runAll")).rejects.toThrow(/is not a migration/);
}, 60_000);
