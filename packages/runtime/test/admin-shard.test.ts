// Which shards an admin route opens (src/admin-shard.ts, #1156): of a declared kind, or one that the catalog has. Any other name is
// refused before a stub of it is made, since its first call would leave an object and a row in the catalog for good.
import { createExecutionContext, env, listDurableObjectIds, runInDurableObject, waitOnExecutionContext } from "cloudflare:test";
import { bucketOf } from "@freecorps/ember-server";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { ADMIN_FEATURES } from "../src/admin-api.ts";
import { inCatalog, shardRefusals, type ShardCatalog } from "../src/admin-shard.ts";
import { getEmberConfig, setEmberConfig, type EmberAuthHook } from "../src/config.ts";
import { dirTest } from "../src/directory.ts";
import type { Shard } from "../src/shard.ts";
import { createEmberWorker } from "../src/worker.ts";
import { dirStub } from "../src/stubs.ts";
import { shardStub, SOON } from "./helpers.ts";
import { input } from "./worker.ts";

describe("the rule (a fake catalog)", () => {
  const kinds = new Set(["org"]);
  const down = () => Promise.reject(new Error("down"));
  const never = () => new Promise<never>(() => undefined);
  const layout = { layout: "buckets" as const, n: 16, incarnation: "i", born: false };
  const b = bucketOf("old:a", 16);
  const none: ShardCatalog = { layout: null, held: async () => ({ shards: [] }), bucket: down, occupancy: down };
  const has: ShardCatalog = { ...none, held: async (shards) => ({ shards }) };
  const moved = async () => ({ moved: true as const });
  const empty: ShardCatalog = { layout, held: moved, bucket: down, occupancy: async () => ({ lossy: false, buckets: new Set() }) };
  const occupied = async (o: { lossy?: boolean; lost?: boolean } = {}) => ({ lossy: false, ...o, buckets: new Set([b]) });
  const restored = async () => ({ shards: [], restored: true as const });

  it.each<[string, ShardCatalog, boolean | null]>([
    ["global: a row", has, true],
    ["global: no row", none, false],
    ["global: no row, and global:main was restored to an earlier time", { ...none, held: restored }, null],
    ["global: a row, and global:main was restored to an earlier time", { ...none, held: async (shards) => ({ shards, restored: true }) }, true],
    ["global: global:main does not answer", { ...none, held: down }, null],
    ["global: it never answers", { ...none, held: never }, null],
    ["global: the table moved, and this Worker knows no buckets", { ...none, held: moved }, null],
    // (Its `bucket` throws: the root has already said that none holds the kind, and asking one would make it.)
    ["buckets: no row of the kind", empty, false],
    ["buckets: a row", { ...empty, occupancy: () => occupied(), bucket: async () => true }, true],
    ["buckets: others of its kind", { ...empty, occupancy: () => occupied(), bucket: async () => false }, false],
    ["buckets: the bucket does not answer", { ...empty, occupancy: () => occupied(), bucket: down }, null],
    ["buckets: the root does not answer", { ...empty, occupancy: down }, null],
    ["buckets: a loss may have taken the row", { ...empty, occupancy: () => occupied({ lossy: true }), bucket: async () => false }, null],
    ["buckets: a loss elsewhere", { ...empty, occupancy: () => occupied({ lossy: true }), bucket: async () => true }, true],
    ["buckets: a loss that was acknowledged may have taken it too", { ...empty, occupancy: async () => ({ lossy: false, lost: true, buckets: new Set() }) }, null],
    ["buckets, while the older table is copied: the row is still there", { ...empty, held: has.held }, true],
    ["buckets, while the older table is copied: it does not answer", { ...empty, held: down }, null],
    ["buckets, while the older table is copied: global:main was restored to an earlier time", { ...empty, held: restored }, null],
    ["buckets from the start: a restore of global:main took nothing of the catalog", { ...empty, layout: { ...layout, born: true }, held: restored }, false],
  ])("%s", async (_, catalog, want) => {
    expect((await inCatalog(catalog, ["old:a"], 20)).get("old:a")).toBe(want);
    // Only a certain no refuses: a catalog that cannot answer keeps no operator out of a shard that may exist.
    expect((await shardRefusals(kinds, catalog, ["old:a"], 20)).size === 0).toBe(want !== false);
  });

  it("asks nothing for a declared kind, `global` or an app without kinds, and says why it refuses and the way out", async () => {
    const held = vi.fn(async () => ({ shards: [] }));
    const catalog = { ...none, held };
    for (const [k, s] of [[kinds, "org:a"], [kinds, "global:main"], [null, "old:a"], [kinds, "nope"]] as const) await shardRefusals(k, catalog, [s]);
    expect(held).not.toHaveBeenCalled();
    expect([...(await shardRefusals(kinds, catalog, ["org:a", "nope", "messages:send"]))]).toEqual([
      ["nope", 'invalid shard "nope"'],
      ["messages:send", 'no shard "messages:send": the app declares no shard kind "messages", and the shard catalog does not list it. If it does exist, unlisted=1 in the query opens it (CLI: --unlisted; dashboard: "Open it anyway")'],
    ]);
  });

  it("many names are one question to global:main, and one per kind to the root", async () => {
    const names = [...Array(50)].map((_, i) => `${i % 2 ? "old" : "gone"}:${i}`);
    const held = vi.fn(async (shards: string[]) => ({ shards: shards.slice(0, 1) }));
    const said = await inCatalog({ ...none, held }, names);
    expect([held.mock.calls.length, said.get(names[0]!), said.get(names[1]!)]).toEqual([1, true, false]);
    const occupancy = vi.fn(empty.occupancy);
    await inCatalog({ ...empty, occupancy }, names);
    expect(occupancy.mock.calls.map(([k]) => k).sort()).toEqual(["gone", "old"]);
  });
});

// ---------------------------------------------------------------------------------------------- the routes

const original = getEmberConfig();
afterAll(() => setEmberConfig(original));
afterEach(() => delete dirTest.layout);
const events = { targets: async () => [] } as unknown as NonNullable<EmberAuthHook["sessionEvents"]>;
/** The app with one kind, `org`: the shards of any other, which the suite's own Worker makes, are of a kind that was taken out. */
const worker = createEmberWorker({ ...input, auth: { ...input.auth!, sessionEvents: events }, schema: Object.assign(Object.create(Object.getPrototypeOf(input.schema)), input.schema, { manifest: { ...input.schema.manifest, shards: { org: {} } } }) });
setEmberConfig(original);

const ns = (env as unknown as { SHARD: DurableObjectNamespace }).SHARD;
const exists = async (shard: string) => (await listDurableObjectIds(ns)).some((x) => x.equals(ns.idFromName(shard)));
type Body = { ok: boolean; error?: { code: string; message: string } } & Record<string, unknown>;
/** Added to every request. */
let query = "";
async function call(path: string, init: RequestInit = {}, vars: object = env): Promise<{ status: number; body: Body | null }> {
  const ctx = createExecutionContext();
  const res = await worker.fetch(new Request(`https://ember.test/api/_ember/${path}${query && `${path.includes("?") ? "&" : "?"}${query}`}`, { ...init, headers: { authorization: "Bearer admin-secret" } }), vars as never, ctx);
  const text = await res.text();
  await waitOnExecutionContext(ctx);
  return { status: res.status, body: text.startsWith("{") ? (JSON.parse(text) as Body) : null };
}

const get = (path: string) => (s: string) => call(`${path}${path.includes("?") ? "&" : "?"}shard=${encodeURIComponent(s)}`);
const post = (path: string, body: object = {}) => (s: string) => call(path, { method: "POST", body: JSON.stringify({ shard: s, ...body }) });
const send = (path: string, method: string) => (s: string) => call(`${path}${path.includes("?") ? "&" : "?"}shard=${encodeURIComponent(s)}`, { method, body: "x" });
const sha = "0".repeat(64);
const row = { table: "messages", id: "x" };
/** Every admin endpoint that opens the shard it is given, by its feature. */
const ROUTES: Record<string, (shard: string) => ReturnType<typeof call>> = {
  status: get("status"),
  data: get("data"),
  inspect: get("inspect"),
  bookmarks: get("bookmarks"),
  bookmark: post("bookmark"),
  restore: post("restore", { bookmark: "0000000a-0000000b-0000000c-0123456789abcdef0123456789abcdef" }),
  "partial-write/accept": post("partial-write/accept", { by: "ana" }),
  "data/list": get("data/list?table=messages"),
  "data/insert": post("data/insert", { table: "messages", doc: {} }),
  "data/patch": post("data/patch", { ...row, fields: {} }),
  "data/replace": post("data/replace", { ...row, doc: {} }),
  "data/delete": post("data/delete", { table: "messages", ids: ["x"] }),
  run: post("run", { fn: "messages:list", args: { channel: "c" } }),
  "run/read-only": post("run/read-only", { fn: "messages:list", args: { channel: "c" } }),
  reactivity: get("reactivity"),
  "reactivity/profile": get("reactivity/profile?key=x"),
  "jobs/run": post("jobs/run", { fn: "messages:send", args: { channel: "c", body: "x" } }),
  "jobs/cancel": post("jobs/cancel", { id: "x" }),
  "files/content": get("files/content?id=x"),
  "files/upload": send("files/upload", "POST"),
  "files/delete": send("files/delete?id=x", "POST"),
  "files/stuck": get("files/stuck"),
  "files/stuck/delete": post("files/stuck/delete", { ids: ["x"] }),
  blobs: get("blobs"),
  "blobs/body": get("blobs/body?id=x"),
  sql: post("sql", { sql: "SELECT 1" }),
  preflight: post("preflight", { schema: input.schema.manifest }),
  "dashboards/query": get(`dashboards/query?dashboard=tally&fn=${encodeURIComponent("@tally/lib:list")}`),
  "dashboards/run": post("dashboards/run", { dashboard: "tally", fn: "@tally/lib:bump", args: { key: "k" } }),
  "auth/revoke-sockets": (s) => call("auth/revoke-sockets", { method: "POST", body: JSON.stringify({ match: { subject: "ana" }, shards: ["org:revoked", s] }) }),
  "auth/events/skip": (s) => call("auth/events/skip", { method: "POST", body: JSON.stringify({ userId: "ana", kind: "session", appShard: s }) }),
  replicas: get("replicas"),
  "replicas/resync": post("replicas/resync"),
  "directory/arm": post("directory/arm"),
  "due/arm": post("due/arm"),
  due: get("due"),
  "due/parked": get("due/parked?table=t&index=i"),
  "due/retry": post("due/retry", { table: "t", index: "i" }),
  "storage/upgrade": post("storage/upgrade", { action: "plan" }),
  cold: get("cold"),
  "cold/verify": get("cold/verify"),
  "cold/restore": post("cold/restore", { id: "x", holdMs: 1 }),
  "cold/erase": post("cold/erase", { id: "x" }),
  "import/begin": post("import/begin", { tables: [] }),
  "import/batch": post("import/batch", { table: "messages", docs: [] }),
  "import/load": post("import/load", { plan: "p", number: 1, close: true }),
  "import/files": post("import/files", { rows: [] }),
  "import/bodies": post("import/bodies", { rows: [] }),
  "import/finish": post("import/finish"),
  "import/hash": get("import/hash?table=messages"),
  "import/meta": get("import/meta"),
  "import/export": get("import/export?table=messages"),
  "import/cold": get("import/cold?cold=x"),
  "import/blob": send(`import/blob?sha256=${sha}`, "PUT"),
  "import/body": get("import/body?id=x"),
};
/** The features that open no shard named by the request, or that say something about an endpoint above. */
const NO_SHARD = [
  "capabilities", "crons", "crons/run", "keys/rotate", "keys/rotate-once", "keys/rotate-emergency", "keys/rotate-shards", "env", "env/reveal", "env-check", "schema", "functions", "rum",
  "auth/users", "auth/users-cursor", "auth/sessions", "auth/revoke", "auth-revoke-derived", "auth/status", "auth/status-shards", "auth/events/skip-session",
  "files/orphans", "files/orphans/delete", "dashboards", "dashboards/embed", "metrics/singletons", "preflight/arm", "import/hash/tables",
  "shards", "shards/exists", "shards-migration", "shards-kinds-all", "capabilities-directory", "shards-migration-start", "shards-migration-copy", "shards-migrate", "shards-losses", "shards-buckets", "shards-occupancy-cross-check", "shards-report",
  "replicas/lag", "replicas/publish", "replicas/migration", "replicas/failing", "directory/buckets", "directory/lookup",
];

describe.each([
  ["registry (global)", undefined],
  ["buckets", "buckets:16:inc-admin-shard:born"],
])("the admin routes, catalog in %s", (_, layout) => {
  const vars = () => {
    if (layout) dirTest.layout = layout;
    return env;
  };
  /** A shard of a kind that the app no longer declares, which the catalog has. */
  const removed = async () => {
    vars();
    const shard = `old:${crypto.randomUUID()}`;
    expect(await shardStub(shard).mutation(shard, "messages:send", { channel: "c", body: "kept" }, null)).toMatchObject({ ok: true });
    await vi.waitFor(async () => expect((await call(`shards/exists?shard=${shard}`)).body).toEqual({ ok: true, shard, declared: false, exists: true }), SOON);
    return shard;
  };

  it("an undeclared kind: each refuses the name, and nothing is made", async () => {
    vars();
    const name = `typo:${crypto.randomUUID()}`;
    for (const [route, ask] of Object.entries(ROUTES)) {
      const r = await ask(name);
      expect([route, r.status, r.body?.error?.code]).toEqual([route, 400, "bad_shard"]);
      expect(r.body!.error!.message, route).toContain('declares no shard kind "typo"');
    }
    expect((await call(`shards/exists?shard=${name}`)).body).toEqual({ ok: true, shard: name, declared: false, exists: false });
    expect(await exists(name)).toBe(false);
  });

  it("a kind that was taken out: its shard that exists is reached by each", async () => {
    const shard = await removed();
    expect((await get("import/export?table=messages")(shard)).body).toMatchObject({ ok: true, value: { docs: [{ body: "kept" }] } });
    for (const [route, ask] of Object.entries(ROUTES)) {
      const r = await ask(shard);
      expect([route, r.body?.error?.code === "bad_shard"]).toEqual([route, false]);
    }
  });

  it("a shard that the catalog does not list, though it exists: refused with the way out, and `unlisted=1` reaches it by each", async () => {
    const shard = await removed();
    // Its registration never arrived. (Asked before each route: opened, it may register itself again.)
    const forget = async () => {
      if (layout) await runInDurableObject(dirStub(env as never, bucketOf(shard, 16)) as never, (_: unknown, st: DurableObjectState) => void st.storage.sql.exec("DELETE FROM _ember_dir_shards WHERE kind = 'old' AND key = ?", shard.slice(4)));
      else await runInDurableObject(shardStub("global:main"), (_, st) => void st.storage.sql.exec("DELETE FROM _ember_shard_directory WHERE shard = ?", shard));
    };
    await forget();
    expect((await call(`import/export?table=messages&unlisted=1&shard=${shard}`)).body).toMatchObject({ value: { docs: [{ body: "kept" }] } });
    for (const [route, ask] of Object.entries(ROUTES)) {
      await forget();
      const no = await ask(shard);
      expect([route, no.status, no.body?.error?.code]).toEqual([route, 400, "bad_shard"]);
      expect(no.body!.error!.message, route).toContain("unlisted=1");
      query = "unlisted=1";
      const yes = await ask(shard).finally(() => (query = ""));
      expect([route, yes.body?.error?.code === "bad_shard"]).toEqual([route, false]);
    }
    // It opens names, not what is no name.
    expect((await call("inspect?unlisted=1&shard=nope")).body?.error?.code).toBe("bad_shard");
    expect((await call(`status?unlisted=1&shard=${shard}&shard=nope`)).body?.error?.code).toBe("bad_shard");
  });

  it("a declared kind: `shards/exists` says whether it was ever used, and makes nothing", async () => {
    vars();
    const shard = `org:${crypto.randomUUID()}`;
    const ask = async () => (await call(`shards/exists?shard=${shard}`)).body;
    expect(await ask()).toEqual({ ok: true, shard, declared: true, exists: false });
    expect(await exists(shard)).toBe(false);
    expect((await get("status")(shard)).status).toBe(200);
    await vi.waitFor(async () => expect(await ask()).toMatchObject({ exists: true }), SOON);
    expect((await call("shards/exists?shard=global:main")).body).toMatchObject({ declared: true, exists: true });
    expect((await call("shards/exists?shard=nope")).body?.error?.code).toBe("bad_shard");
    expect((await call(`shards/exists?shard=${shard}`, { method: "POST" })).status).toBe(405);
  });
});

it("status of several: a name that is not opened is told apart, and holds back no other", async () => {
  const typo = `typo:${crypto.randomUUID()}`;
  const r = await call(`status?shard=global:main&shard=${typo}`);
  expect([r.status, r.body!.unknown, (r.body!.shards as Array<{ shard: string }>).map((s) => s.shard)]).toEqual([200, [typo], ["global:main"]]);
  expect((await call("status?shard=global:main")).body).not.toHaveProperty("unknown");
  expect(await exists(typo)).toBe(false);
});

it("a catalog that cannot be read keeps nobody out", async () => {
  const shard = `old:${crypto.randomUUID()}`;
  await runInDurableObject(shardStub("global:main"), (i: Shard) => void vi.spyOn(Object.getPrototypeOf(i) as Shard, "legacyHas").mockRejectedValue(new Error("injected: global:main is down")));
  expect((await call(`shards/exists?shard=${shard}`)).body).toMatchObject({ declared: false, exists: null });
  expect((await get("inspect")(shard)).status).toBe(200);
  vi.restoreAllMocks();
});

it("a restore of global:main to before a shard registered keeps nobody out of it (registry)", async () => {
  const shard = `old:${crypto.randomUUID()}`;
  expect(await shardStub(shard).mutation(shard, "messages:send", { channel: "c", body: "kept" }, null)).toMatchObject({ ok: true });
  await vi.waitFor(async () => expect((await call(`shards/exists?shard=${shard}`)).body).toMatchObject({ exists: true }), SOON);
  // What a restore leaves: the row is gone, and global:main has the outcome of its own restore.
  const main = (sql: string, ...v: string[]) => runInDurableObject(shardStub("global:main"), (_, st) => void st.storage.sql.exec(sql, ...v));
  await main("DELETE FROM _ember_shard_directory WHERE shard = ?", shard);
  expect((await get("bookmarks")(shard)).status).toBe(400);
  // A restore that never applied took no row.
  await main("INSERT INTO _ember_rt_meta (k, v) VALUES ('restore:test', ?)", JSON.stringify({ stage: "failed", at: 1 }));
  try {
    expect((await get("bookmarks")(shard)).status).toBe(400);
    await main("UPDATE _ember_rt_meta SET v = ? WHERE k = 'restore:test'", JSON.stringify({ stage: "done", at: 1, bookmark: "b", undo: null, label: "test" }));
    expect((await call(`shards/exists?shard=${shard}`)).body).toMatchObject({ exists: null });
    for (const route of ["status", "inspect", "data", "bookmarks"]) expect([route, (await get(route)(shard)).status]).toEqual([route, 200]);
  } finally {
    await main("DELETE FROM _ember_rt_meta WHERE k = 'restore:test'");
  }
});

it("every admin feature is in one of the two lists: a new one that opens a shard has to pass `refuseShard`", () => {
  expect([...Object.keys(ROUTES), ...NO_SHARD].sort()).toEqual([...ADMIN_FEATURES].sort());
});
