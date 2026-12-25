// The admin browse, which the dashboard's Files page and data browser read, over a shard with `v.blob()` fields (#244): the rows
// of `_files` that are bodies are no files, so neither the pages nor the count have them.
import { runInDurableObject } from "cloudflare:test";
import { createEngine, defineSchema, defineTable, FileStore, mutationGeneric, v } from "@freecorps/ember-server";
import { expect, it } from "vitest";
import { browse } from "../src/admin.ts";
import { DoSqlDriver } from "../src/sql-driver.ts";
import { shardStub } from "./helpers.ts";

const schema = defineSchema({ unfinishedBlobs: true, tables: { pages: defineTable({ html: v.blob() }) } });

it("lists and counts the files alone, before the first body and after", async () => {
  await runInDurableObject(shardStub(`blob-browse-${crypto.randomUUID()}`), async (_inst, state) => {
    const driver = new DoSqlDriver(state.storage);
    const storage = { shard: () => "org:a", signer: null, gcGraceMs: 1000 };
    const engine = createEngine({ schema, driver, functions: {}, storage });
    engine.migrate();
    const store = FileStore.ofDriver(driver, storage);
    const file = (n: number) => store.register({ sha256: String(n).repeat(64), size: n, contentType: "text/plain", etag: "e" }, 1).id;
    const body = (html: string) => void engine.runMutation(mutationGeneric({ handler: ((ctx: any) => ctx.db.insert("pages", { html })) as never }) as never, {});
    /** Pages of one row: every id, and what the list of tables counts. */
    const seen = () => {
      const ids: string[] = [];
      let cursor: string | null = null;
      do {
        const r = browse(driver, schema.manifest, "_files", cursor, 1) as unknown as { rows: Array<{ id: string }>; cursor: string | null };
        ids.push(...r.rows.map((x) => x.id));
        cursor = r.cursor;
      } while (cursor);
      const { tables } = browse(driver, schema.manifest, null, null) as unknown as { tables: Array<{ name: string; rows: number }> };
      return [ids, tables.find((t) => t.name === "_files")?.rows];
    };
    const files = [file(1)];
    expect(seen()).toEqual([files, 1]);
    body("small");
    files.push(file(2));
    body("x".repeat(20_000));
    files.push(file(3));
    expect(seen()).toEqual([files, 3]);
    expect(driver.exec("SELECT count(*) AS n FROM _files").rows[0]!.n).toBe(5);
  });
});
