// An app whose schema 0.11.2 and this version say in the same words, so that its shards are not migrated by a deploy of this one. What
// 0.11.2 leaves of it in a shard's SQLite is test/older-shard.ts; test/older.test.ts starts from there.
import { defineApp, defineSchema, defineTable, fileKey, internalMutation, mutation, query, unsafeRef, v } from "@freecorps/ember-server";
import type { EmberConfig } from "../src/index.ts";
import older from "./older-shard.ts";
import { config } from "./worker.ts";

type Ctx = {
  db: { insert(table: string, doc: Record<string, unknown>): string; delete(id: string): void; query(table: string): { collect(): Array<Record<string, unknown> & { _id: string }> } };
  sql: { exec(q: string, ...p: unknown[]): unknown };
  scheduler: { runAfter(ms: number, fn: unknown, args: unknown): string };
  storage: { generateUploadUrl(): unknown; delete(id: string): void };
};
const app = (ctx: unknown) => ctx as Ctx;
const { crons: _c, triggers: _t, auth: _a, ...base } = config;

export const olderApp: EmberConfig = {
  ...base,
  app: defineApp({}),
  schema: defineSchema({
    tables: {
      notes: defineTable({ text: v.string(), file: v.optional(v.file()) }).index("by_text", ["text"]),
      shared: defineTable({ v: v.number() }).replicated(),
      vecs: defineTable({ vec: v.array(v.number()) }).vectorIndex("by_vec", { vectorField: "vec", dimensions: 32 }),
    },
    privateSql: { tables: ["log"], ddl: ["CREATE TABLE IF NOT EXISTS log (v INTEGER NOT NULL)"] },
  }) as never,
  functions: {
    o: {
      add: mutation({ args: { text: v.string(), file: v.optional(v.string()) }, handler: (ctx, a) => app(ctx).db.insert("notes", a) }),
      vec: mutation({ args: {}, handler: (ctx) => app(ctx).db.insert("vecs", { vec: Array.from({ length: 32 }, () => 1) }) }),
      remove: mutation({ args: { id: v.string() }, handler: (ctx, a) => (app(ctx).storage.delete(a.id), null) }),
      log: mutation({ args: { v: v.number() }, handler: (ctx, a) => void app(ctx).sql.exec("INSERT INTO log (v) VALUES (?)", a.v) }),
      fail: internalMutation({
        args: {},
        handler: (ctx) => {
          app(ctx).db.insert("notes", { text: "never" });
          throw new Error("the job failed");
        },
      }),
      job: internalMutation({ args: {}, handler: (ctx) => app(ctx).db.insert("notes", { text: "by a job" }) }),
      plan: mutation({ args: {}, handler: (ctx) => app(ctx).scheduler.runAfter(3_600_000, unsafeRef<"mutation">("o:job"), {}) }),
      all: query({ args: {}, handler: (ctx) => app(ctx).db.query("notes").collect() }),
    },
  } as never,
  files: { gcGraceMs: 1000 },
};

/** Makes the storage what 0.11.2 left of `shard` (this app's; made by running that version's own code on it), instead of what is there. */
export async function asOlder(s: DurableObjectState, shard: string): Promise<void> {
  await s.storage.deleteAll();
  await s.storage.deleteAlarm();
  const encoded = fileKey(shard, "").split("/")[1]!;
  for (const sql of older) s.storage.sql.exec(sql.replaceAll("{{shard}}", shard).replaceAll("{{encoded}}", encoded));
  // Another deploy than the one that runs now.
  s.storage.sql.exec("UPDATE _ember_rt_meta SET v = 'older-version' WHERE k = 'deploy_version'");
}
/** What is Ember's own, and 0.11.2 does not have. */
export const NEWER = ["_files_collect", "_files_deleted", "_files_gone"];
export const newerOf = (s: DurableObjectState): string[] => s.storage.sql.exec(`SELECT name FROM sqlite_master WHERE name IN (${NEWER.map(() => "?").join(", ")}) ORDER BY name`, ...NEWER).toArray().map((r) => String(r.name));
/** Takes it away from a shard of this version. */
export const withoutNewer = (s: DurableObjectState): void => {
  s.storage.sql.exec("DROP INDEX _files_gone");
  for (const t of ["_files_collect", "_files_deleted"]) s.storage.sql.exec(`DROP TABLE ${t}`);
};
