/**
 * Sealed bodies (`v.blob()` in an `.e2ee()` table) between a real engine (node:sqlite) and `EmberClient`s: the functions run in
 * the engine, so its checks and its refusals are the ones of a shard. `row`/`edit`: a server that changes its own rows.
 */
import { createEngine, defineSchema, defineTable, e2eeClientManifest, mutationGeneric, queryGeneric, v, type E2eeEnvelope } from "@freecorps/ember-server";
import { createNodeSqliteDriver } from "@freecorps/ember-server/testing";
import { anyApi, decodeJson, encodeJson, type EmberClient, type FunctionReference } from "@freecorps/ember-client";
import { FakeEmberServer, FakeFunctionError } from "@freecorps/ember-client/testing";
import { e2eeBlobs } from "../../src/blobs.ts";
import { e2eeClient, type E2eeClient, type E2eeClientOptions } from "../../src/client-plugin.ts";
import { client, SHARD, world } from "../client-world.ts";

/** Like `pages`, under another scope than the org's: the user's, and a mailbox's (which two orgs can both have). */
const SCOPED = ["mine", "boxed"] as const;
const page = { title: v.string(), status: v.optional(v.string()), body: v.optional(v.blob()), maybe: v.optional(v.nullable(v.blob())) };
export const schema = defineSchema({
  tables: {
    pages: defineTable(page).e2ee({ mode: "required", scope: "org", fields: ["title", "body", "maybe"] }),
    drafts: defineTable(page).e2ee({ mode: "optional", scope: "org", fields: ["title", "body", "maybe"] }),
    mine: defineTable(page).e2ee({ mode: "required", scope: "user", fields: ["title", "body", "maybe"] }),
    boxed: defineTable({ ...page, box: v.string() }).e2ee({ mode: "required", scope: { kind: "mailbox", field: "box" }, fields: ["title", "body", "maybe"] }),
  },
  unfinishedSealedBlobs: true,
});

type Row = Record<string, any>;
const write = (table: string, id: boolean) =>
  mutationGeneric({
    args: { id: id ? v.id(table) : v.optional(v.id(table)), ...page, ...(table === "boxed" ? { box: v.string() } : {}) },
    e2ee: { table },
    // (`replace` in the optional table: the fields that were in clear go.)
    handler: ((ctx: any, { id: at, ...rest }: Row) => (id ? ctx.db[table === "drafts" ? "replace" : "patch"](at, rest) : ctx.db.insert(table, rest, { id: at }))) as never,
  });
const functions = {
  pages: {
    add: write("pages", false),
    edit: write("pages", true),
    /** A copy: the body of `from`, sealed into a new page by the client. */
    copy: mutationGeneric({ args: { id: v.optional(v.id("pages")), from: v.id("pages"), ...page }, e2ee: { table: "pages" }, handler: ((ctx: any, { id, from, ...rest }: Row) => ctx.db.insert("pages", { ...rest, body: ctx.db.get(from).body }, { id })) as never }),
    status: mutationGeneric({ args: { id: v.id("pages"), status: v.string(), note: v.unsafeAny() }, handler: ((ctx: any, { id, status }: Row) => ctx.db.patch(id, { status })) as never }),
    list: queryGeneric({ args: {}, handler: ((ctx: any) => ctx.db.query("pages").collect()) as never }),
  },
  ...Object.fromEntries(["drafts", ...SCOPED].map((t) => [t, { add: write(t, false), edit: write(t, true), list: queryGeneric({ args: {}, handler: ((ctx: any) => ctx.db.query(t).collect()) as never }) }])),
};

export const manifest = e2eeClientManifest(
  schema.manifest.tables,
  [
    ...["pages:add", "pages:edit", "pages:copy"].map((name) => ({ name, e2ee: { table: "pages", fields: ["title", "body", "maybe"], id: "id" } })),
    ...["drafts", ...SCOPED].flatMap((table) => ["add", "edit"].map((f) => ({ name: `${table}:${f}`, e2ee: { table, fields: ["title", "body", "maybe"], id: "id" } }))),
  ],
  { "pages:list": ["pages"], "mine:list": ["mine"], "boxed:list": ["boxed"] },
);

export type Page = { _id: string; title: string; status?: string; body?: any; maybe?: any };
type M<A> = FunctionReference<"mutation", "public", A, any>;
type Fields = { title: string; status?: string; body?: unknown; maybe?: unknown };
type Table = { add: M<{ id?: string; box?: string } & Fields>; edit: M<{ id: string; box?: string } & Fields>; list: FunctionReference<"query", "public", Record<string, unknown>, Page[]> };
export const api = anyApi as unknown as {
  pages: { add: M<{ id?: string } & Fields>; edit: M<{ id: string } & Fields>; copy: M<{ from: string } & Fields>; status: M<{ id: string; status: string; note?: unknown }>; list: FunctionReference<"query", "public", Record<string, unknown>, Page[]> };
  drafts: Table;
  mine: Table;
  boxed: Table;
};

export function blobWorld() {
  const w = world();
  const driver = createNodeSqliteDriver();
  let clock = Date.now();
  const engine = createEngine({ schema, functions: functions as never, driver, now: () => clock++, storage: { shard: () => SHARD, signer: null } });
  engine.migrate();
  const sql = (s: string, ...p: Array<string | number | Uint8Array>): Row[] => driver.exec(s, ...(p as never[])).rows as Row[];
  /** The mutations that ran or were refused, as they came: `[fn, args, error code]`. */
  const calls: [string, Row, string?][] = [];
  const frames: string[] = [];
  /** Refuses (or holds) a call before the engine sees it. */
  let before: ((fn: string, args: Row) => void) | undefined;
  const run = (fn: string, args: Row) => {
    try {
      before?.(fn, args);
      const { value } = engine.runMutation(fn, args);
      calls.push([fn, args]);
      return value;
    } catch (e) {
      const { code = String(e), message, data } = e as { code?: string; message: string; data?: never };
      calls.push([fn, args, code]);
      throw new FakeFunctionError(code, message, data);
    }
  };
  const names = (kind: string) => Object.entries(functions).flatMap(([m, fs]) => Object.keys(fs).filter((f) => (f === "list") === (kind === "query")).map((f) => `${m}:${f}`));
  const s = new FakeEmberServer({
    verify: (token) => ({ subject: JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString()).sub }),
    decodeClientMessage: (raw) => (frames.push(raw), decodeJson(raw) as never),
    queries: Object.fromEntries(names("query").map((n) => [n, () => engine.runQuery(n, {}).value])),
    mutations: Object.fromEntries(names("mutation").map((n) => [n, (_db: unknown, args: Row) => run(n, args)])),
  });
  /** A signed-in browser: its E2EE client (unlocked) and its `EmberClient`. */
  const user = (o: { userId?: string; options?: Partial<E2eeClientOptions>; client?: (e2ee: E2eeClient) => Record<string, unknown> } = {}) => {
    const blobs = e2eeBlobs();
    const e2ee = e2eeClient({ manifest, blobs, ...o.options });
    const unlock = () => {
      w.fill(e2ee.keyring);
      e2ee.unlock({ userId: o.userId ?? "ana", org: w.verify() });
    };
    unlock();
    const c: EmberClient = client(s, [e2ee.plugin], o.client?.(e2ee));
    const list = (): Promise<Page[]> => c.query(api.pages.list, {}, { shard: SHARD });
    const get = async (id: string): Promise<Page> => (await list()).find((p) => p._id === id)!;
    return { e2ee, blobs, c, list, get, unlock };
  };
  const bytes = (id: string): Uint8Array => new Uint8Array(sql(`SELECT "bytes" FROM "_ember_blobs_kept" WHERE "id" = ?`, id)[0]!.bytes);
  const raw = (id: string): Row => (engine.runQuery("pages:list", {}).value as Row[]).find((p) => p._id === id)!;
  /** A document as the client gets it from a server that changed something of it: opened, or the error. */
  const open = async (e2ee: E2eeClient, doc: Row): Promise<Page> => ((await e2ee.decode([doc], { kind: "query", fn: "pages:list", shard: SHARD })) as Page[])[0]!;
  return { w, engine, sql, s, calls, frames, user, bytes, raw, open, set before(f: typeof before) { before = f; } };
}
export type { E2eeEnvelope };
export { encodeJson };
