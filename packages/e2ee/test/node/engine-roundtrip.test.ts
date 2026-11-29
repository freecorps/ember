// PR 1 + PR 2 end to end, in Node: a client seals with the id it pre-generated, the engine stores the envelope through
// `insert(table, doc, { id })` (its structural checks, no crypto), and the document read back opens. Moving the stored
// `_e2ee` to another document (or changing its `files`) fails the open, as the AAD promises.
import { describe, expect, it } from "vitest";
import { createEngine, defineSchema, defineTable, FileStore, makeIdMicros, mutationGeneric, queryGeneric, v } from "@freecorps/ember-server";
import { createNodeSqliteDriver } from "@freecorps/ember-server/testing";
import { openEnvelope, randomBytes, sealEnvelope } from "../../src/index.ts";

const schema = defineSchema({
  tables: {
    messages: defineTable({ mailboxId: v.string(), subject: v.string(), body: v.string(), attachments: v.array(v.file()) }).e2ee({
      mode: "required",
      scope: { kind: "mailbox", field: "mailboxId" },
      exclude: ["mailboxId"],
    }),
  },
});
const SHARD = "org:acme";

describe("seal → engine → open", () => {
  it("round-trips, counts the files, and refuses a moved envelope", async () => {
    const driver = createNodeSqliteDriver();
    let now = Date.now();
    const engine = createEngine({ schema, driver, now: () => (now += 1), storage: { shard: () => SHARD } });
    engine.migrate();
    const file = FileStore.ofDriver(driver, { shard: () => SHARD }).register({ sha256: "a".repeat(64), size: 1, contentType: null, etag: null }, now).id;
    const tx = <R>(fn: (db: any) => R) => engine.runMutation(mutationGeneric({ handler: (ctx: any) => fn(ctx.db) as any }) as never, {}).value as R;
    const get = (id: string) => engine.runQuery(queryGeneric({ handler: (ctx: any) => ctx.db.get(id) }) as never, {}).value as Record<string, unknown>;

    const scopeKey = randomBytes(32);
    const id = makeIdMicros("messages", now * 1000, Math.random);
    const fields = { subject: "Hi", body: "secret", attachments: [file] };
    const _e2ee = await sealEnvelope({ doc: { shard: SHARD, table: "messages", docId: id }, scope: "mailbox:mbx_1", epoch: 0, key: { wkm: "scope-aes-gcm", scopeKey }, fields, files: [file] });
    expect(tx((db) => db.insert("messages", { mailboxId: "mbx_1", _e2ee }, { id }))).toBe(id);
    expect(FileStore.ofDriver(driver, { shard: () => SHARD }).get(file)?.refcount).toBe(1);

    const stored = get(id);
    expect(Object.keys(stored).sort()).toEqual(["_creationTime", "_e2ee", "_id", "mailboxId"]);
    const opened = await openEnvelope({ doc: { shard: SHARD, table: "messages", docId: id }, envelope: stored._e2ee, key: { wkm: "scope-aes-gcm", scopeKey } });
    expect(opened.fields).toEqual(fields);

    // The server copies the envelope to a new row: the AAD binds the real `_id`, so it does not open there.
    const other = tx((db) => db.insert("messages", { mailboxId: "mbx_1", _e2ee: stored._e2ee }));
    await expect(openEnvelope({ doc: { shard: SHARD, table: "messages", docId: other }, envelope: get(other)._e2ee, key: { wkm: "scope-aes-gcm", scopeKey } })).rejects.toMatchObject({ code: "E2eeDecryptFailed" });
    // Nor with its file list changed.
    await expect(openEnvelope({ doc: { shard: SHARD, table: "messages", docId: id }, envelope: { ...(stored._e2ee as object), files: undefined }, key: { wkm: "scope-aes-gcm", scopeKey } })).rejects.toMatchObject({ code: "E2eeDecryptFailed" });
  });
});
