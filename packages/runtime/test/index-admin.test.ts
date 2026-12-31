// The admin endpoints of global indexes (docs/design/routing.md §3.7, #248 slice 2c1): a build from its announcement to
// `ready`, a removal and `forget`, sent as the CLI sends them, and everything a call can be refused for.
import { env, runInDurableObject, SELF } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defineSchema, defineTable, gidxDigests, globalIndexesOf, mutation, v } from "@freecorps/ember-server";
import type { GidxArmAnswer } from "../src/admin-api.ts";
import { setEmberConfig } from "../src/config.ts";
import { dirTest } from "../src/directory.ts";
import type { EmberConfig } from "../src/index.ts";
import { GIDX_BUCKETS_PAGE, handleIndexAdmin, type GidxBucketAnswer } from "../src/index-admin.ts";
import { Shard } from "../src/shard.ts";
import { gidxStub } from "../src/stubs.ts";
import { shardStub, refuseUnless } from "./helpers.ts";
import { config } from "./worker.ts";

const N = 128;
const SECRET = "directory-secret-of-the-tests";
const vars = env as unknown as { EMBER_GIDX: string | undefined; EMBER_DIRECTORY_SECRET: string | undefined };
const schema = defineSchema({ tables: { boxes: defineTable({ address: v.string() }).index("by_address", ["address"], { global: true }) } });
const { id: IX } = globalIndexesOf(schema.manifest)[0]!;
const put = mutation({ args: { address: v.string() }, handler: (ctx, a) => (ctx as unknown as { db: { insert(t: string, d: unknown): string } }).db.insert("boxes", a) });
const deploy = (build?: number) => {
  setEmberConfig({ ...config, schema, functions: { boxes: { put } }, triggers: undefined, app: undefined } as unknown as EmberConfig);
  vars.EMBER_GIDX = build ? JSON.stringify({ [IX]: build }) : undefined;
};
const add = async (shard: string, address: string) => expect(await shardStub(shard).mutation(shard, "boxes:put", { address }, null)).toMatchObject({ ok: true });

type Answer = { status: number; ok: boolean; error?: { code: string; message: string } } & Partial<GidxArmAnswer> & { n?: number; check?: string | null; indexes?: unknown; buckets?: GidxBucketAnswer[]; next?: number | null; claimants?: Array<{ shard: string }>; complete?: boolean };
const post = async (path: string, body: unknown): Promise<Answer> => {
  const url = new URL(`http://ember/api/_ember/${path}`);
  const json = (b: unknown, status = 200) => Response.json(b, { status });
  const r = await handleIndexAdmin(new Request(url, { method: "POST", body: JSON.stringify(body) }), url, {
    env: env as never, manifest: schema.manifest, projections: [], json,
    refuseShard: refuseUnless((s) => /^(?!dropped:)[a-z]+:.+$/.test(s)),
    arm: (s) => shardStub(s).gidxArm(s),
    error: (status, code, message) => json({ ok: false, error: { code, message } }, status),
  });
  return { status: r!.status, ...((await r!.json()) as object) } as Answer;
};
/** One operation in every bucket, a page at a time; for `ready`, with each bucket's `inc`. */
const everywhere = async (op: Record<string, unknown>, incs?: string[]) => {
  const out: Array<{ b: number; answers: unknown[]; busy: boolean }> = [];
  for (let from: number | null = 0; from !== null; ) {
    const r: Answer = await post("directory/buckets", { from, ops: [incs ? { ...op, incs: incs.slice(from, from + GIDX_BUCKETS_PAGE) } : op] });
    expect(r).toMatchObject({ status: 200, n: N });
    out.push(...(r.buckets as typeof out));
    from = r.next!;
  }
  expect(out.map((x) => x.b)).toEqual(Array.from({ length: N }, (_, b) => b));
  return out;
};
const lookup = async (address: string) => {
  const r = await post("directory/lookup", { index: "boxes.by_address", key: [address] });
  return [r.claimants?.map((c) => c.shard), r.complete];
};
const done = (shard: string, build: number) => vi.waitFor(async () => expect(await post("directory/arm", { shard })).toEqual({ status: 200, ok: true, shard, done: { [IX]: build }, refused: null }), { timeout: 20_000, interval: 50 });

beforeEach(() => {
  dirTest.layout = `buckets:${N}:inc-1:born`;
  vars.EMBER_DIRECTORY_SECRET = SECRET;
  deploy(1);
});
afterEach(() => {
  vi.restoreAllMocks();
  dirTest.layout = undefined;
  vars.EMBER_DIRECTORY_SECRET = vars.EMBER_GIDX = undefined;
  setEmberConfig(config);
});

describe("a build, as the CLI drives it", () => {
  it("announced, walked, ready: complete; withdrawn: not; `forget` and a removal say when they are over", async () => {
    await add("org:a", "a@example.test");
    const incs = (await everywhere({ op: "announce", index: IX, build: 1, since: 0 })).map((x) => (x.answers[0] as { inc: string; least: number }).inc);
    await done("org:a", 1);
    expect(await lookup("a@example.test")).toEqual([["org:a"], false]);
    // Announced again, as a walk that another machine goes on with does: the same `inc`s.
    expect((await everywhere({ op: "announce", index: IX, build: 1, since: 0 })).map((x) => (x.answers[0] as { inc: string }).inc)).toEqual(incs);
    expect((await everywhere({ op: "ready", index: IX, build: 1 }, incs)).every((x) => x.answers[0] === true)).toBe(true);
    expect(await lookup("a@example.test")).toEqual([["org:a"], true]);
    expect(await lookup("nobody@example.test")).toEqual([[], true]);

    // A withdrawal from before this build does nothing.
    expect((await everywhere({ op: "withdraw", index: IX, upTo: 0 })).some((x) => x.answers[0] === true)).toBe(false);
    expect(await lookup("a@example.test")).toEqual([["org:a"], true]);
    expect((await everywhere({ op: "withdraw", index: IX, upTo: 2 })).every((x) => x.answers[0] === true)).toBe(true);
    expect(await lookup("a@example.test")).toEqual([["org:a"], false]);
    // A late `ready` of the same build has the `inc` from before.
    expect((await everywhere({ op: "ready", index: IX, build: 1 }, incs)).some((x) => x.answers[0] === true)).toBe(false);

    const knowing = async (shard: string) => (await everywhere({ op: "known", shard })).filter((x) => x.answers[0] === true).length;
    expect([await knowing("org:a"), await knowing("org:b")]).toEqual([1, 0]);
    expect((await everywhere({ op: "forget", shard: "org:a" })).filter((x) => x.answers[0] === true)).toHaveLength(1);
    expect(await knowing("org:a")).toBe(0);
    expect(await lookup("a@example.test")).toEqual([[], false]);
    await everywhere({ op: "remove", index: IX, upTo: 1 });
    await vi.waitFor(async () => expect([...(await post("directory/buckets", { ops: [] })).buckets!, ...(await post("directory/buckets", { from: 64, ops: [] })).buckets!].some((x) => "busy" in x && x.busy)).toBe(false), { timeout: 15_000 });
  });

  it("says the version's indexes and a check that changes with the secret, which is never in an answer", async () => {
    const read = async () => await post("directory/buckets", { limit: 1, ops: [] });
    const one = await read();
    expect(one).toMatchObject({ n: N, indexes: [{ id: IX, name: "boxes.by_address" }], check: (await gidxDigests(SECRET)).check, buckets: [{ b: 0, answers: [], busy: false }], next: 1 });
    vars.EMBER_DIRECTORY_SECRET = `${SECRET}-2`;
    const two = await read();
    expect(two.check).not.toBe(one.check);
    expect(JSON.stringify([one, two])).not.toContain(SECRET);
    vars.EMBER_DIRECTORY_SECRET = undefined;
    expect((await read()).check).toBeNull();
    // What needs no secret goes on without it, so that a deploy can withdraw.
    expect((await post("directory/buckets", { limit: 1, ops: [{ op: "withdraw", index: IX, upTo: 2 }] })).status).toBe(200);
    for (const op of [{ op: "ready", index: IX, build: 1, incs: ["x"] }, { op: "announce", index: IX, build: 1, since: 0 }])
      expect(await post("directory/buckets", { limit: 1, ops: [op] })).toMatchObject({ status: 409, error: { code: "no_directory_secret" } });
  });

  it("a build announced under one secret is not `ready` under another, and announced again it has another `inc`", async () => {
    // An index of its own: the buckets of the others keep the secret of theirs.
    const index = "c".repeat(16);
    const one = async (op: Record<string, unknown>) => (await post("directory/buckets", { limit: 1, ops: [{ index, build: 1, ...op }] })).buckets!.map((x) => (x as { answers: unknown[] }).answers[0])[0];
    const { inc } = (await one({ op: "announce", since: 0 })) as { inc: string };
    vars.EMBER_DIRECTORY_SECRET = `${SECRET}-2`;
    expect(await one({ op: "ready", incs: [inc] })).toBe(false);
    const again = ((await one({ op: "announce", since: 0 })) as { inc: string }).inc;
    expect(again).not.toBe(inc);
    expect([await one({ op: "ready", incs: [inc] }), await one({ op: "ready", incs: [again] })]).toEqual([false, true]);
  });

  it("`inspect` says what a bucket has of an index, before the layout is open and without the secret too, and writes nothing", async () => {
    const index = "d".repeat(16);
    const at = async (from: number) => (await post("directory/buckets", { from, limit: 1, ops: [{ op: "inspect", index }] })).buckets![0];
    const root = vi.spyOn(Shard.prototype, "dirRootStatus").mockResolvedValue({ ok: true, root: "pending" } as never);
    expect((await post("directory/buckets", { from: 5, limit: 1, ops: [{ op: "known", shard: "org:slow" }] })).buckets).toEqual([{ b: 5, answers: [false], busy: false }]);
    root.mockRestore();
    expect(await at(5)).toEqual({ b: 5, answers: [null], busy: false });
    expect(await runInDurableObject(gidxStub(env as never, 5), (_, s) => s.storage.sql.exec("SELECT COUNT(*) AS n FROM _ember_gidx_indexes WHERE index_id = ?", index).one().n)).toBe(0);
    await post("directory/buckets", { from: 5, limit: 1, ops: [{ op: "announce", index, build: 7, since: 3 }] });
    const { check } = await gidxDigests(SECRET);
    await gidxStub(env as never, 5).gidxReceive({ b: 5, p: 1, n: N, incarnation: "inc-1", calls: [{ kind: "open", shard: "org:slow", check, index, build: 7, was: null, nonce: "n", v: 1, more: true, pairs: [] } as never] });
    vars.EMBER_DIRECTORY_SECRET = undefined;
    expect(await at(5)).toEqual({ b: 5, answers: [{ build: 7, ready: 0, since: 3, check, shed: 0, holding: ["org:slow"] }], busy: false });
    expect(JSON.stringify(await at(5))).not.toContain(SECRET);
  });

  it("a bucket that cannot be reached has an error in its place, and the others their answers", async () => {
    const real = Shard.prototype.gidxManage;
    vi.spyOn(Shard.prototype, "gidxManage").mockImplementation(function (this: Shard, a) {
      if (a.b === 2) throw new Error("the bucket is down");
      return real.call(this, a);
    });
    const r = await post("directory/buckets", { from: 1, limit: 3, ops: [{ op: "withdraw", index: IX, upTo: 2 }] });
    expect(r.buckets).toEqual([{ b: 1, answers: [true], busy: false }, { b: 2, error: expect.stringContaining("the bucket is down") }, { b: 3, answers: [true], busy: false }]);
  });
});

describe("what refuses", () => {
  it("no bucket is written before the root says that this layout is open", async () => {
    const wrote = vi.spyOn(Shard.prototype, "gidxManage");
    const announce = () => post("directory/buckets", { ops: [{ op: "announce", index: IX, build: 1, since: 0 }] });
    const says = (root: unknown) => vi.spyOn(Shard.prototype, "dirRootStatus").mockResolvedValue(root as never);
    const record = { p: 1, n: N, incarnation: "inc-1", born: false };
    for (const [root, why] of [
      [{ ok: true, root: "decided", state: "closed", record }, "closed"],
      [{ ok: true, root: "decided", state: "open", record: { ...record, incarnation: "inc-0" } }, "another layout"],
      [{ ok: true, root: "pending" }, "not decided"],
      [{ ok: false, code: "DirectoryRole", reason: "app", message: "x" }, "DirectoryRole"],
    ] as const) {
      says(root);
      expect(await announce()).toMatchObject({ status: 409, error: { code: "directory_not_open", message: expect.stringContaining(why) } });
    }
    dirTest.layout = `buckets:${N}:inc-1`;
    says({ ok: true, root: "none" });
    expect((await announce()).status).toBe(409);
    dirTest.layout = undefined;
    expect(await announce()).toMatchObject({ status: 409, error: { code: "not_bucketed" } });
    expect(wrote).not.toHaveBeenCalled();
  });

  it("a malformed call", async () => {
    const bad = [
      ...[{ op: "announce", index: IX, build: 0, since: 0 }, { op: "announce", index: "boxes", build: 1, since: 0 }, { op: "ready", index: IX, build: 1, incs: ["a"] }, { op: "remove", index: IX }, { op: "withdraw", index: IX }, { op: "forget", shard: "nobody" }, { op: "known", shard: "nobody" }, { op: "drop", index: IX }, null].map((o) => ({ ops: [o] })),
      { ops: "announce" }, {}, { from: N, ops: [] }, { from: -1, ops: [] }, { limit: GIDX_BUCKETS_PAGE + 1, ops: [] },
    ];
    for (const b of bad) expect([b, (await post("directory/buckets", b)).status]).toEqual([b, 400]);
    expect((await post("directory/arm", { shard: "nobody" })).error?.code).toBe("bad_shard");
    for (const op of ["forget", "known"]) expect((await post("directory/buckets", { ops: [{ op, shard: "nobody" }] })).error).toEqual({ code: "bad_shard", message: 'invalid shard "nobody": a shard\'s name is <kind>:<key>' });
    // Of a kind that the schema dropped, a tenant can still be forgotten.
    expect((await post("directory/arm", { shard: "dropped:x" })).error?.code).toBe("bad_shard");
    for (const op of ["forget", "known"]) expect((await post("directory/buckets", { limit: 1, ops: [{ op, shard: "dropped:x" }] })).buckets).toEqual([{ b: 0, answers: [false], busy: false }]);
    expect((await post("directory/lookup", { index: "boxes.by_address", key: "a" })).status).toBe(400);
    expect(await post("directory/lookup", { index: "boxes.other", key: ["a"] })).toMatchObject({ status: 400, error: { code: "ValidationError" } });
  });

  it("the Worker's route asks for the admin token, and answers in an environment without buckets", async () => {
    setEmberConfig(config);
    dirTest.layout = undefined;
    const call = (token: string) => SELF.fetch("http://ember/api/_ember/directory/buckets", { method: "POST", headers: { authorization: `Bearer ${token}` }, body: "{\"ops\":[]}" });
    expect((await call("wrong")).status).toBe(401);
    const r = await call("admin-secret");
    expect([r.status, ((await r.json()) as Answer).error?.code]).toEqual([409, "not_bucketed"]);
  });
});

describe("a shard that sends nothing says why", () => {
  it("no directory secret; no open layout known; and `global:main` with the marker of `open` but no layout secret", async () => {
    vars.EMBER_DIRECTORY_SECRET = undefined;
    await add("org:unkeyed", "u@example.test");
    expect(await post("directory/arm", { shard: "org:unkeyed" })).toMatchObject({ done: { [IX]: 0 }, blocked: "directory_secret" });
    vars.EMBER_DIRECTORY_SECRET = SECRET;
    dirTest.layout = undefined;
    expect(await post("directory/arm", { shard: "org:unbucketed" })).toMatchObject({ done: { [IX]: 0 }, blocked: "not_open" });

    dirTest.layout = `buckets:${N}:inc-1:born`;
    // Above the number of the removal that the first test told the buckets: they would refuse build 1.
    deploy(3);
    await add("global:main", "g@example.test");
    await vi.waitFor(async () => expect(await lookup("g@example.test")).toEqual([["global:main"], false]), { timeout: 10_000, interval: 50 });
    await done("global:main", 3);
    dirTest.layout = undefined;
    await runInDurableObject(shardStub("global:main"), (_i, s) => s.abort("test: a deploy")).catch(() => undefined);
    expect(await post("directory/arm", { shard: "global:main" })).toMatchObject({ done: { [IX]: 0 }, blocked: "layout_secret" });
  });
});
