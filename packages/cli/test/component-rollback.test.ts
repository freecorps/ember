// Going back to the last release: its schema opens a shard that this one wrote. A field that the release does not know, in a
// document of a table that it does, stops the whole shard there (`MigrationRefused`), whatever else the app does; a table that
// it does not know stays as it is. So what every app comes to write needs a table of its own, and a new field of a table that
// exists is in `ADDED`, with who writes it. An index that the release has and this version dropped or changed does not stop the
// shard: the release builds it again. Until it is built, each query by it throws `IndexNotReady`, so none is, either. `fixtures/released-component-schemas.json` has the tables of the release
// (`scripts/component-schemas.ts` records them, docs/RELEASING.md).
import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { anyComponents, createEngine, defineApp, defineSchema, defineTable, internalActionGeneric, mutationGeneric, unsafeRef, v, type ComponentDefinition, type MutationCtx, type SchemaManifest, type SqlDriver } from "@freecorps/ember-server";
import { afterEach, expect, test, vi } from "vitest";
import { COMPONENTS, componentSchema, RELEASED, type Released } from "../scripts/component-schemas.ts";

const released = JSON.parse(readFileSync(RELEASED, "utf8")) as Released;
const root = new URL("../../../", import.meta.url);

/** The new fields of the tables that the release has, and why an app that only took the new version has none of them. */
const ADDED: Record<string, string> = {
  "audit$entries.operator": "only a write of an operator, by the option `operator` of `fromAuth` (packages/audit/README.md says so)",
  "migrations$migrations.chain": "only a series of `/convex`",
  "migrations$migrations.paused": "only a `oneBatchOnly` of `/convex`",
  "webhooks$pool$work.convex": "only items of workpool's `/convex`, which this pool never has",
  "webhooks$pool$work.delayed": "the same",
  "workpool$work.convex": "only items of `/convex`",
  "workpool$work.delayed": "the same",
};
type Fields = Record<string, unknown>;
const fieldsOf = (m: SchemaManifest, table: string): Fields => {
  const d = m.tables[table]!.document as { kind: string; fields?: Fields };
  return d.fields ?? { "(document)": d };
};

test(`no component drops or changes what ${released.version} reads, and every field that it does not know is accounted for`, async () => {
  const { manifest } = await componentSchema(root);
  const added: string[] = [];
  const changed: string[] = [];
  for (const table of Object.keys(released.manifest.tables)) {
    if (!manifest.tables[table]) {
      changed.push(table);
      continue;
    }
    const [was, is] = [fieldsOf(released.manifest, table), fieldsOf(manifest, table)];
    for (const x of released.manifest.tables[table]!.indexes) {
      if (!manifest.tables[table]!.indexes.some((y) => isDeepStrictEqual(x, y))) changed.push(`${table}: index ${x.name}`);
    }
    for (const f of new Set([...Object.keys(was), ...Object.keys(is)])) {
      if (!(f in was)) added.push(`${table}.${f}`);
      else if (JSON.stringify(was[f]) !== JSON.stringify(is[f])) changed.push(`${table}.${f}`);
    }
  }
  expect(changed).toEqual([]);
  expect(added.sort()).toEqual(Object.keys(ADDED).sort());
}, 60_000);

// ------------------------------------------------------------------------------------------- shards with rows in them

type Harness = {
  driver: SqlDriver;
  mutate(fn: string, args: unknown): any;
  tick(): Promise<number>;
  advance(ms: number): void;
  sql(q: string): Array<Record<string, unknown>>;
};
/** Outside this package's TypeScript project, as in `schema-fingerprints.ts`. */
const load = (path: string): Promise<any> => import(/* @vite-ignore */ new URL(`packages/${path}`, root).href);

let op: (ctx: MutationCtx) => unknown;
const act = unsafeRef<"action">("app:act");
const { Migrations } = await load("migrations/src/index.ts");
const { Workpool } = await load("workpool/src/index.ts");
const migrations = new Migrations(anyComponents.migrations);
const functions = {
  app: {
    mutate: mutationGeneric({ args: {}, handler: (ctx) => op(ctx) as null }),
    act: internalActionGeneric({
      args: { how: v.string() },
      handler: async (_ctx, { how }) => {
        if (how === "fails") throw new Error("no");
        return how;
      },
    }),
    turn: internalActionGeneric({ args: { messageId: v.string() }, handler: async () => null }),
    ends: migrations.define({ table: "orgs", migrateOne: () => ({ seats: 1 }) }),
    waits: migrations.define({ table: "orgs", batchSize: 1, migrateOne: () => ({ seats: 2 }) }),
    fails: migrations.define({
      table: "orgs",
      migrateOne: () => {
        throw new Error("no");
      },
    }),
  },
};

/** A shard of an app with this component, as its main entry is used. */
async function start(pkg: string): Promise<{ h: Harness; run: (f: (ctx: MutationCtx) => unknown) => any }> {
  const { harness } = await load("agent/test/harness.ts");
  const component = (await load(`${pkg}/src/component.ts`))[COMPONENTS.find(([p]) => p === pkg)![1]] as ComponentDefinition;
  const h = harness({ schema: defineSchema({ tables: { orgs: defineTable({ seats: v.optional(v.number()) }) } }), functions, app: defineApp().use(component) }) as Harness;
  return { h, run: (f) => ((op = f), h.mutate("app:mutate", {})) };
}

/** What puts rows into the shard, and how many each table then has. */
const FILL: Record<string, () => Promise<{ h: Harness; rows: Record<string, unknown> }>> = {
  async agent() {
    const { h } = await start("agent");
    const lib = (name: string, args: unknown) => h.mutate(`@agent/lib:${name}`, args);
    const threadId = lib("createThread", {});
    const send = (text?: string) => lib("send", { threadId, ...(text ? { prompt: { parts: [{ type: "text", text }] } } : {}), generate: { action: "&app:turn", agentName: "a" } }).responseId as string;
    /** A turn with a tool, a step at a time. */
    function* reply(messageId: string) {
      const { runId } = lib("start", { messageId, recentMessages: 5 });
      yield;
      const call = { toolCallId: messageId, toolName: "look" };
      const { toolMessageId } = lib("finishStep", { messageId, runId, parts: [{ type: "tool-call", ...call, args: {} }] });
      yield;
      const { nextMessageId } = lib("toolResults", { messageId: toolMessageId, runId, parts: [{ type: "tool-result", ...call, result: 1 }], next: true });
      yield;
      lib("finishStep", { messageId: nextMessageId, runId, parts: [{ type: "text", text: "done" }] });
    }
    for (const _ of reply(send("one")));
    // Two replies to one prompt, taking turns; and one that has not ended when the app goes back.
    const both = [reply(send("two")), reply(send())];
    for (let i = 0; i < 4; i++) for (const r of both) r.next();
    const last = reply(send("three"));
    last.next();
    last.next();
    return { h, rows: { "agent$threads": 1, "agent$messages": 4 + 7 + 3 } };
  },
  async audit() {
    const { h, run } = await start("audit");
    const { Audit } = await load("audit/src/index.ts");
    run((ctx) => new Audit(anyComponents.audit).log(ctx, { action: "sent", target: "x", data: { n: 1 } }));
    h.mutate("@audit/lib:record", { table: "orgs", docId: "o", op: "update", diff: { seats: [1, 2] } });
    return { h, rows: { "audit$entries": 2 } };
  },
  async e2ee() {
    const { h } = await start("e2ee");
    const job = (name: string, step: object) => {
      const { run } = h.mutate("@e2ee/migrations:begin", { orgId: "o", name, direction: "encrypt", table: "notes", side: "client" });
      return h.mutate("@e2ee/migrations:checkpoint", { name, run, processed: 1, changed: 0, conflicts: 0, ...step }).state;
    };
    // One that found nothing to replace, and one that replaced files.
    expect(job("notes:encrypt", { end: true })).toBe("done");
    expect(job("files:encrypt", { changed: 1, files: [{ id: "f", sha256: "s" }], bodiesReplaced: 1 })).toBe("running");
    return { h, rows: { "e2ee$migration_jobs": 2 } };
  },
  async migrations() {
    const { h, run } = await start("migrations");
    run((ctx) => {
      for (let i = 0; i < 3; i++) ctx.db.insert("orgs", {});
      migrations.runSerially(ctx, ["app:ends", "app:fails"]);
    });
    await h.tick();
    run((ctx) => migrations.run(ctx, "app:waits"));
    return { h, rows: { "migrations$migrations": 3 } };
  },
  async webhooks() {
    const { h, run } = await start("webhooks");
    const { Webhooks } = await load("webhooks/src/index.ts");
    vi.stubGlobal("fetch", async (url: string) => new Response("", { status: String(url).includes("down") ? 500 : 200 }));
    const hooks = new Webhooks(anyComponents.webhooks);
    run((ctx) => {
      for (const host of ["up", "down"]) hooks.createEndpoint(ctx, { url: `https://${host}.test/` });
      hooks.send(ctx, "paid", { n: 1 });
    });
    await h.tick();
    run((ctx) => hooks.send(ctx, "paid", { n: 2 }));
    return { h, rows: { "webhooks$endpoints": 2, "webhooks$deliveries": 4 } };
  },
  async workpool() {
    const { h, run } = await start("workpool");
    const pool = new Workpool(anyComponents.workpool, { maxParallelism: 1 });
    const enqueue = (hows: string[]) => run((ctx) => hows.map((how) => pool.enqueueAction(ctx, act, { how }, { key: how, retry: how === "again", context: { how } })).at(-1));
    enqueue(["ends", "fails"]);
    await h.tick();
    const id = enqueue(["runs", "waits", "canceled"]);
    run((ctx) => pool.cancel(ctx, id));
    return { h, rows: { "workpool$work": 5 } };
  },
};

afterEach(() => vi.unstubAllGlobals());

test("each component with a field that the release does not know has a shard here, and those that had one", () => {
  expect(Object.keys(FILL)).toEqual(expect.arrayContaining([...new Set(Object.keys(ADDED).map((f) => f.split("$")[0]!)), "agent", "e2ee"]));
});

test.each(Object.keys(FILL))(`%s: ${released.version} opens a shard that this version wrote, with its rows`, async (component) => {
  const { h, rows } = await FILL[component]!();
  const count = () => Object.fromEntries(Object.keys(rows).map((t) => [t, h.sql(`SELECT COUNT(*) AS n FROM "${t}"`)[0]!.n]));
  expect(count()).toEqual(rows);
  const tables = Object.fromEntries(Object.entries(released.manifest.tables).filter(([t]) => t.startsWith(`${component}$`)));
  expect(Object.keys(tables)).toEqual(expect.arrayContaining(Object.keys(rows)));
  const { indexKinds } = await componentSchema(root);
  createEngine({ schema: { manifest: { ...released.manifest, tables }, indexKinds } as never, functions: {}, driver: h.driver }).migrate();
  expect(count()).toEqual(rows);
}, 60_000);
