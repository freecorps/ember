// Global indexes in the Node harness (docs/design/routing.md §3.11, #248): `ctx.directory` over the shards' and the buckets'
// own code. Limits, lost calls and builds are the runtime's tests (packages/runtime/test/index-*.test.ts).
import { action, componentBuilders, defineApp, defineComponent, defineSchema, defineTable, httpAction, httpRouter, internalAction, unsafeRef, v, type ActionCtx, type GlobalIndexPage } from "@freecorps/ember-server";
import { describe, expect, test } from "vitest";
import { emberTest, type EmberTest } from "../src/index.ts";

const identities = () =>
  defineTable({ provider: v.union(v.literal("google"), v.literal("github")), email: v.optional(v.string()), team: v.nullable(v.number()) })
    .index("by_provider_email", ["provider", "email"], { global: true })
    .index("by_team", ["team"], { global: true })
    .index("by_email", ["email"]);
const schema = defineSchema({ tables: { identities: identities() } });
const own = defineSchema({ tables: { boxes: defineTable({ address: v.string() }).index("by_address", ["address"], { global: true }) } });

const look = { args: { index: v.string(), key: v.any(), cursor: v.optional(v.any()) }, handler: (ctx: unknown, a: { index: string; key: unknown; cursor?: unknown }) => (ctx as ActionCtx).directory.lookup(a.index as never, a.key as never, ("cursor" in a ? { cursor: a.cursor } : undefined) as never) };
const c = componentBuilders<typeof own>();
const mail = defineComponent({
  name: "mail",
  schema: own,
  functions: { lib: { look: c.internalAction(look as never), put: c.mutation({ args: { address: v.string() }, handler: (ctx, a) => ctx.db.insert("boxes", a) }) } },
});
const http = httpRouter().route({ path: "/look", method: "GET", handler: httpAction(async (ctx) => Response.json(await look.handler(ctx, { index: "identities.by_team", key: [7] }))) });
const harness = () => emberTest({ schema, modules: { dir: { look: internalAction(look), open: action(look) } }, app: defineApp().use(mail), http });

type Db = { insert(t: string, d: unknown): string; patch(id: string, f: unknown): void; delete(id: string): void };
const db = <R>(t: EmberTest, shard: string, fn: (db: Db) => R) => t.run((ctx) => fn((ctx as unknown as { db: Db }).db), { shard });
/** An internal action is run as another one runs it. */
const ask = async (t: EmberTest, index: string, key: unknown, o: { cursor?: unknown; fn?: string } = {}) =>
  (await (t as unknown as { _action(n: string, a: unknown, s: string): Promise<unknown> })._action(o.fn ?? "dir:look", { index, key, ...("cursor" in o ? { cursor: o.cursor } : {}) }, "org:asks")) as GlobalIndexPage;
const shards = async (t: EmberTest, index: string, key: unknown) => (await ask(t, index, key)).claimants.map((x) => x.shard).sort();
const BY = "identities.by_provider_email";
const nobody = { claimants: [], cursor: null, complete: true };

describe("ctx.directory in emberTest", () => {
  test("follows inserts, moves and deletes of several shards; a row without the field has no entry", async () => {
    using t = harness();
    const id = await db(t, "org:a", (d) => d.insert("identities", { provider: "google", email: "x@b.example", team: null }));
    await db(t, "org:b", (d) => (d.insert("identities", { provider: "google", email: "x@b.example", team: 7 }), d.insert("identities", { provider: "github", team: 7 })));
    expect(await ask(t, BY, ["google", "x@b.example"])).toMatchObject({ claimants: expect.arrayContaining([{ shard: "org:a", ids: [id], more: false }]), cursor: null, complete: true });
    expect([await shards(t, BY, ["google", "x@b.example"]), await shards(t, "identities.by_team", [null]), await shards(t, "identities.by_team", [7])]).toEqual([["org:a", "org:b"], ["org:a"], ["org:b"]]);
    await db(t, "org:a", (d) => d.patch(id, { email: "y@b.example" }));
    expect([await shards(t, BY, ["google", "x@b.example"]), await shards(t, BY, ["google", "y@b.example"])]).toEqual([["org:b"], ["org:a"]]);
    await db(t, "org:a", (d) => d.delete(id));
    expect(await ask(t, BY, ["google", "y@b.example"])).toEqual(nobody);
    expect(await (await t.fetch("/look")).json()).toMatchObject({ claimants: [{ shard: "org:b", more: false }] });
  });

  test("what an async t.run writes after its first await is found too (#656)", async () => {
    using t = harness();
    await db(t, "org:a", async (d) => {
      await Promise.resolve();
      const id = d.insert("identities", { provider: "google", team: 1 });
      expect(await shards(t, "identities.by_team", [1])).toEqual(["org:a"]);
      d.patch(id, { team: 2 });
    });
    expect([await shards(t, "identities.by_team", [1]), await shards(t, "identities.by_team", [2])]).toEqual([[], ["org:a"]]);
  });

  test("hold() keeps what is committed out of the lookups, and deliver() sends it", async () => {
    using t = harness();
    t.directory.hold();
    await db(t, "org:a", (d) => d.insert("identities", { provider: "google", team: 1 }));
    // As in the runtime: `complete` does not cover a commit that no bucket has heard of.
    expect(await ask(t, "identities.by_team", [1])).toEqual(nobody);
    await t.directory.deliver();
    expect(await shards(t, "identities.by_team", [1])).toEqual(["org:a"]);
    await db(t, "org:b", (d) => d.insert("identities", { provider: "google", team: 1 }));
    expect(await shards(t, "identities.by_team", [1])).toEqual(["org:a"]);
    await Promise.all([t.directory.deliver(), t.directory.deliver()]);
    expect(await shards(t, "identities.by_team", [1])).toEqual(["org:a", "org:b"]);
  });

  test("pages: 100 shards at a time, by the cursor", async () => {
    using t = harness();
    for (let i = 0; i < 101; i++) await db(t, `org:${i}`, (d) => d.insert("identities", { provider: "google", team: 1 }));
    const first = await ask(t, "identities.by_team", [1], { cursor: null });
    const second = await ask(t, "identities.by_team", [1], { cursor: first.cursor });
    expect([first.claimants.length, second.claimants.length, second.cursor]).toEqual([100, 1, null]);
    expect(new Set([...first.claimants, ...second.claimants].map((x) => x.shard)).size).toBe(101);
    // Of this key alone.
    for (const team of [2, 3, 4, 5, 6]) await expect(ask(t, "identities.by_team", [team], { cursor: first.cursor })).rejects.toMatchObject({ code: "InvalidCursor" });
  });

  test("failNext makes lookups fail, too", async () => {
    using t = harness();
    t.directory.failNext(1);
    await expect(ask(t, "identities.by_team", [1])).rejects.toMatchObject({ code: "Unavailable", data: { reason: "directory" } });
    expect(await ask(t, "identities.by_team", [1])).toEqual(nobody);
  });

  test("a public action has none; an app and its component see only their own tables", async () => {
    using t = harness();
    await expect(ask(t, "identities.by_team", [1], { fn: "dir:open" })).rejects.toMatchObject({ code: "DirectoryForbidden" });
    await t.run((ctx) => (ctx as unknown as { runMutation(f: unknown, a: unknown): unknown }).runMutation(unsafeRef("@mail/lib:put"), { address: "a" }), { shard: "org:m" });
    expect((await ask(t, "boxes.by_address", ["a"], { fn: "@mail/lib:look" })).claimants.map((x) => x.shard)).toEqual(["org:m"]);
    for (const [index, fn] of [["boxes.by_address", "dir:look"], ["mail$boxes.by_address", "dir:look"], ["identities.by_team", "@mail/lib:look"], ["mail$boxes.by_address", "@mail/lib:look"]] as const) {
      await expect(ask(t, index, ["a"], { fn }), `${index} in ${fn}`).rejects.toMatchObject({ code: "ValidationError", message: expect.stringContaining("is not a global index here") });
    }
  });

  test("a wrong index, key or cursor is an error, not an empty page, and it does not repeat the key", async () => {
    using t = harness();
    for (const index of ["identities.by_email", "identities.nope", "nope.by_team", "identities", "", "identities.by_team.x"]) await expect(ask(t, index, ["secret"]), index).rejects.toMatchObject({ code: "ValidationError" });
    for (const key of [["google"], ["google", "secret", "secret"], ["gitlab-secret", "x"], ["google", 7], ["google", null], ["google", undefined], "secret", null]) {
      const e = (await ask(t, BY, key).catch((x: unknown) => x)) as { code: string; message: string };
      expect([e.code, e.message.includes("secret")], JSON.stringify(key)).toEqual(["ValidationError", false]);
    }
    for (const cursor of ["x", "", "1", "a:-1", "a:b", "a:1", "a:1:000000000000", 7, {}]) await expect(ask(t, "identities.by_team", [1], { cursor }), String(cursor)).rejects.toMatchObject({ code: "InvalidCursor" });
  });
});
