/**
 * The search tests' world (Node): the PR 5 test org (`client-world.ts`), a MIXED "optional" table `docs` (title and
 * body encrypted, `folder` in clear), envelopes sealed like the plugin seals, and the local FTS5 index on the
 * official `@sqlite.org/sqlite-wasm` build in `:memory:` (Node runs the same Wasm as the browser).
 */
import sqlite3InitModule from "@sqlite.org/sqlite-wasm";
import { makeIdMicros, type E2eeClientManifest } from "@freecorps/ember-server";
import { e2eeClient, type E2eeClient } from "../src/client-plugin.ts";
import { sealEnvelope } from "../src/envelope-crypto.ts";
import { oo1Sql, type FtsSql } from "../src/search/fts.ts";
import type { CryptoProvider } from "../src/crypto/index.ts";
import { world } from "./client-world.ts";

export const SHARD = "org:acme";
export const manifest: E2eeClientManifest = {
  tables: { docs: { prefix: "docs", mode: "optional", scope: "org", fields: ["title", "body"], wkms: ["scope-aes-gcm"] } },
  functions: { "docs:add": { table: "docs", fields: ["title", "body"], id: "id" } },
  queries: {},
};

/** The ids' time base (ms): document `i` is created at `BASE + i`. */
export const BASE = 1_790_000_000_000;
/** The engine's id format (`makeIdMicros`), created at `BASE + i` ms: ordered by `i`, the same for the same `i`. */
export const docId = (i: number) => makeIdMicros("docs", (BASE + i) * 1000, () => ((i * 7919) % 1000) / 1000);

export type Doc = { _id: string; _creationTime: number; folder: string; title?: string; body?: string; _e2ee?: unknown };

export function setup(o: { provider?: CryptoProvider } = {}) {
  const w = world();
  const e2ee: E2eeClient = e2eeClient({ manifest, ...(o.provider ? { provider: o.provider } : {}) });
  const unlock = () => {
    w.fill(e2ee.keyring);
    e2ee.unlock({ userId: "ana", org: w.verify() });
  };
  unlock();
  const org = w.verify();
  /** A document as the server stores it: sealed (`_e2ee`, no title/body) or in clear. */
  const row = async (i: number, fields: { title: string; body: string }, o2: { folder?: string; sealed: boolean }): Promise<Doc> => {
    const _id = docId(i);
    const base = { _id, _creationTime: BASE + i, folder: o2.folder ?? "inbox" };
    if (!o2.sealed) return { ...base, ...fields };
    const sk = e2ee.keyring.sealKey(org, "org:acme")!;
    const _e2ee = await sealEnvelope({ doc: { shard: SHARD, table: "docs", docId: _id }, scope: "org:acme", epoch: sk.epoch, key: sk.key, fields });
    return { ...base, _e2ee };
  };
  return { w, e2ee, unlock, row };
}

let mod: Awaited<ReturnType<typeof sqlite3InitModule>> | undefined;
/** A fresh `:memory:` sqlite-wasm database, with its image (what a heap dump of the index would show). */
export async function wasmMemory(): Promise<{ sql: FtsSql; image(): Uint8Array }> {
  mod ??= await sqlite3InitModule();
  const db = new mod.oo1.DB(":memory:", "c");
  const sql = oo1Sql(db as never, mod as never);
  return { sql, image: () => mod!.capi.sqlite3_js_db_export(db) };
}

/** Whether `bytes` holds `text` (UTF-8). */
export const holds = (bytes: Uint8Array, text: string) => Buffer.from(bytes).includes(Buffer.from(text, "utf8"));
