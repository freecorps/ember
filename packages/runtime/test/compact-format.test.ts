// `compactFormat` reaches every shard's engine (contracts.md "Compact storage", "Which format"): set by the app
// (`defineApp({ storage: { compactFormat } })`) or by the Worker entry (`createEmberWorker({ compactFormat })`), it decides
// the format of the tables a shard's migration creates. Default 4 (keys without `_creationTime` and `_id` in `_t_*` columns, marker "4").
import { runInDurableObject } from "cloudflare:test";
import { defineApp, defineSchema, defineShard, defineTable, v, type SchemaManifest } from "@freecorps/ember-server";
import { afterEach, describe, expect, it } from "vitest";
import { compactFormatOf, setEmberConfig, type EmberConfig } from "../src/config.ts";
import { createEmberWorker } from "../src/index.ts";
import type { ShardPreflight } from "../src/admin-api.ts";
import { api, shardStub } from "./helpers.ts";
import { config, input } from "./worker.ts";

/** What a shard's boot wrote: the CREATE TABLE of `messages` and `_ember_meta.storage`. */
async function storageOf(shard: string) {
  expect((await api("mutation", { fn: "messages:send", args: { channel: "c", body: "hi" }, shard })).body.ok).toBe(true);
  return runInDurableObject(shardStub(shard), (_i, state) => {
    const sql = state.storage.sql.exec("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'messages'").one().sql as string;
    const marker = state.storage.sql.exec("SELECT value FROM _ember_meta WHERE key = 'storage'").toArray()[0]?.value ?? null;
    return { keys: [...sql.matchAll(/"(_(?:[kts]|own)_\w+)"/g)].map((m) => m[1]), marker };
  });
}

/** The config with the app's `defineApp({ storage })` (components, env and limits kept). */
const withAppStorage = (compactFormat: 2 | 3 | 4): EmberConfig => ({ ...config, app: { ...config.app!, storage: defineApp({ storage: { compactFormat } }).storage } });

describe("compactFormat", () => {
  afterEach(() => setEmberConfig(config));

  it("default: new tables are format 4, marker 4", async () => {
    expect(await storageOf("cf:default")).toEqual({ keys: ["_t_by_channel"], marker: "4" });
  });

  // A shard learns its name from its first request, and makes its tables before that: from the object's own name.
  it("a `.shard()` table of a new shard leaves its key out of the index keys, and only in a shard of its kind", async () => {
    const messages = defineTable({ channel: v.string(), body: v.string() }).shard("cf", "channel").index("by_channel", ["channel"]).index("by_body", ["channel", "body"]);
    // (The test Worker's triggers are for other tables.)
    const { triggers: _, ...rest } = config;
    setEmberConfig({ ...rest, schema: defineSchema({ shards: { cf: defineShard({ key: v.string() }) }, tables: { messages } }) as unknown as EmberConfig["schema"] });
    expect(await storageOf("cf:c")).toEqual({ keys: ["_s_by_body", "_own_channel"], marker: "4" });
    const rows = await runInDurableObject(shardStub("cf:c"), (_i, state) => state.storage.sql.exec(`SELECT channel, hex(_own_channel) AS own FROM messages`).toArray());
    expect(rows).toEqual([{ channel: "c", own: "076300" }]);
    expect(await runInDurableObject(shardStub("other:c"), (_i, state) => state.storage.sql.exec("SELECT name FROM pragma_table_xinfo('messages') WHERE name GLOB '_[a-z]*_*'").toArray().map((r) => r.name))).toEqual(["_t_by_channel", "_t_by_body"]);
  });

  it("createEmberWorker({ compactFormat: 3 }): new tables are format 3, marker 3: a runtime before format 4 reads the shard", async () => {
    setEmberConfig({ ...config, compactFormat: 3 });
    expect(await storageOf("cf:config3")).toEqual({ keys: ["_k_by_channel"], marker: "3" });
  });

  it("createEmberWorker({ compactFormat: 2 }): new tables are format 2 (key column), marker 2", async () => {
    setEmberConfig({ ...config, compactFormat: 2 });
    expect(await storageOf("cf:config2")).toEqual({ keys: ["_k_by_creation_time", "_k_by_channel"], marker: "2" });
  });

  it("defineApp({ storage: { compactFormat: 2 } }): the same, from the app", async () => {
    setEmberConfig(withAppStorage(2));
    expect(await storageOf("cf:app2")).toEqual({ keys: ["_k_by_creation_time", "_k_by_channel"], marker: "2" });
  });

  it("preflight plans new tables in the configured format", async () => {
    setEmberConfig({ ...config, compactFormat: 2 });
    const shard = "cf:preflight";
    await storageOf(shard);
    const m = config.schema.manifest;
    const next: SchemaManifest = { ...m, version: `${m.version}-cf`, hash: `${m.hash}-cf`, tables: { ...m.tables, cfExtra: { ...m.tables.runs!, idPrefix: "cfx" } } };
    const pre = (await shardStub(shard).preflight(shard, next)) as ShardPreflight;
    const step = pre.result.status !== "unchecked" ? pre.result.steps.find((s) => s.op === "createTable" && s.table === "cfExtra") : undefined;
    expect(step).toMatchObject({ op: "createTable", compact: 2 });
  });

  it("precedence and validation: config over app, refused when they differ or out of range", () => {
    expect(compactFormatOf({})).toBeUndefined();
    expect(compactFormatOf({ compactFormat: 2 })).toBe(2);
    expect(compactFormatOf(withAppStorage(2))).toBe(2);
    expect(compactFormatOf({ ...withAppStorage(3), compactFormat: 3 })).toBe(3);
    // Checked by createEmberWorker before it installs the config.
    expect(() => createEmberWorker({ ...input, app: { ...input.app!, storage: { compactFormat: 3 } }, compactFormat: 2 })).toThrow(/compactFormat 2 differs/);
    expect(() => createEmberWorker({ ...input, compactFormat: 5 as 2 })).toThrow(/compactFormat must be 2, 3 or 4/);
    // a BigInt is shown, not a TypeError from JSON.stringify
    expect(() => compactFormatOf({ compactFormat: 2n as unknown as 2 })).toThrow(/compactFormat must be 2, 3 or 4 \(got 2\)/);
  });
});
