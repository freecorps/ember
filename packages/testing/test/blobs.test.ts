// `v.blob()` in the Node harness (#244, docs/design/blob-fields.md, slice 1): through functions, HTTP and a component's scope. What a write
// takes and stores is the engine's test (packages/server/test/blobs.test.ts).
import { actionGeneric, componentBuilders, defineApp, defineComponent, defineSchema, defineTable, httpRouter, mutationGeneric, queryGeneric, unsafeRef, v, type BlobRef } from "@freecorps/ember-server";
import { describe, expect, test } from "vitest";
import { emberTest } from "../src/index.ts";

const own = defineSchema({ unfinishedBlobs: true, tables: { docs: defineTable({ body: v.blob() }) } });
const c = componentBuilders<typeof own>();
const store = defineComponent({
  name: "store",
  schema: own,
  functions: {
    lib: {
      put: c.mutation({ args: { body: v.blob() }, returns: v.object({ body: v.blob() }), handler: (ctx, { body }) => ({ body: ctx.db.get(ctx.db.insert("docs", { body }))!.body }) }),
      take: c.mutation({ args: { body: v.any() }, handler: (ctx, { body }) => ctx.db.insert("docs", { body: body as never }) }),
    },
  },
});
const schema = defineSchema({ unfinishedBlobs: true, tables: { pages: defineTable({ title: v.string(), html: v.blob() }) } });
const pages = {
  save: mutationGeneric({ args: { title: v.string(), html: v.blob() }, handler: ((ctx: any, a: any) => ctx.db.insert("pages", a)) as never }),
  get: queryGeneric({ args: { id: v.string() }, handler: ((ctx: any, { id }: any) => ctx.db.get(id)) as never }),
  copy: mutationGeneric({ args: { id: v.string() }, handler: ((ctx: any, { id }: any) => ctx.db.insert("pages", { title: "copy", html: ctx.db.get(id).html })) as never }),
  give: mutationGeneric({ args: { ref: v.any() }, handler: ((ctx: any, { ref }: any) => ctx.db.insert("pages", { title: "given", html: ref })) as never }),
  theirs: mutationGeneric({ args: {}, handler: ((ctx: any) => ctx.runMutation(unsafeRef<"mutation">("@store/lib:put"), { body: "mine" }).body) as never }),
  back: mutationGeneric({ args: { body: v.any() }, handler: ((ctx: any, a: any) => ctx.runMutation(unsafeRef<"mutation">("@store/lib:take"), a)) as never }),
  /** What the component answered goes into a table of the app. */
  cross: mutationGeneric({ args: {}, handler: ((ctx: any) => ctx.db.insert("pages", { title: "cross", html: ctx.runMutation(unsafeRef<"mutation">("@store/lib:put"), { body: "theirs" }).body })) as never }),
};
const harness = () => emberTest({ schema, modules: { pages }, app: defineApp().use(store) });
const M = (name: string) => unsafeRef<"mutation">(name);
const Q = (name: string) => unsafeRef<"query">(name);
type Page = { title: string; html: BlobRef };

describe("v.blob() in emberTest", () => {
  test("text and bytes go in, the reference comes out, and another function may use it once it has read it", async () => {
    using t = harness();
    const o = { shard: "org:a" };
    const id = (await t.mutation(M("pages:save"), { title: "a", html: "<p>á</p>" }, o)) as string;
    const page = (await t.query(Q("pages:get"), { id }, o)) as Page;
    expect(page.html).toEqual({ id: expect.any(String), size: 9 });
    const bytes = (await t.mutation(M("pages:save"), { title: "b", html: new Uint8Array([1, 2, 3]) }, o)) as string;
    expect(((await t.query(Q("pages:get"), { id: bytes }, o)) as Page).html.size).toBe(3);
    const copy = (await t.mutation(M("pages:copy"), { id }, o)) as string;
    expect(((await t.query(Q("pages:get"), { id: copy }, o)) as Page).html).toEqual(page.html);
  });

  test("a reference that a caller sends is refused, in the argument and in the write", async () => {
    using t = harness();
    const o = { shard: "org:a" };
    const id = (await t.mutation(M("pages:save"), { title: "a", html: "x" }, o)) as string;
    const { html } = (await t.query(Q("pages:get"), { id }, o)) as Page;
    await expect(t.mutation(M("pages:save"), { title: "b", html }, o)).rejects.toMatchObject({ code: "ValidationError" });
    await expect(t.mutation(M("pages:give"), { ref: html }, o)).rejects.toMatchObject({ code: "BlobRefUnknown" });
    await expect(t.mutation(M("pages:give"), { ref: html }, { shard: "org:b" })).rejects.toMatchObject({ code: "BlobRefUnknown" });
  });

  test("a typed route takes the content, answers the reference, and refuses one that is sent", async () => {
    const http = httpRouter();
    http.route({
      method: "POST",
      path: "/pages",
      body: { title: v.string(), html: v.blob() },
      returns: v.object({ html: v.blob() }),
      handler: async (ctx, { body }) => {
        const id = await ctx.runMutation(M("pages:save"), body);
        return { html: ((await ctx.runQuery(Q("pages:get"), { id })) as Page).html };
      },
    });
    using t = emberTest({ schema, modules: { pages }, http });
    const post = async (html: unknown) => {
      const res = await t.fetch("/pages", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ title: "a", html }) });
      return [res.status, (await res.json()) as { html: unknown }] as const;
    };
    const [status, { html }] = await post("<p>á</p>");
    expect([status, html]).toEqual([200, { id: expect.stringMatching(/^_storage_/), size: 9 }]);
    expect((await post(html))[0]).toBe(400);
  });

  test("ctx.blobs: an action reads the content, and the URL serves it to whoever has it, until it expires or the body is gone", async () => {
    const more = {
      url: queryGeneric({ args: { id: v.string() }, handler: ((ctx: any, { id }: any) => ctx.blobs.url(ctx.db.get(id).html, { download: "a.txt" })) as never }),
      drop: mutationGeneric({ args: { id: v.string() }, handler: ((ctx: any, { id }: any) => ctx.db.delete(id)) as never }),
      get: actionGeneric({ args: { ref: v.any() }, handler: ((ctx: any, { ref }: any) => ctx.blobs.get(ref)) as never }),
      read: actionGeneric({ args: { id: v.string() }, handler: (async (ctx: any, a: any) => ctx.blobs.get((await ctx.runQuery(Q("pages:get"), a)).html)) as never }),
    };
    using t = emberTest({ schema, modules: { pages, more } });
    const o = { shard: "org:a" };
    const text = (await t.mutation(M("pages:save"), { title: "a", html: "<p>á</p>" }, o)) as string;
    const bytes = (await t.mutation(M("pages:save"), { title: "b", html: new Uint8Array([1, 2, 3]) }, o)) as string;
    const read = (id: string) => t.action(unsafeRef<"action">("more:read"), { id }, o);
    expect([await read(text), await read(bytes)]).toEqual(["<p>á</p>", new Uint8Array([1, 2, 3])]);
    const url = (await t.query(Q("more:url"), { id: text }, o)) as string;
    const res = await t.fetch(url);
    expect([res.status, await res.text(), res.headers.get("content-type"), res.headers.get("content-security-policy")]).toEqual([200, "<p>á</p>", "text/plain;charset=utf-8", "default-src 'none'; sandbox"]);
    expect((await t.fetch(url.replace("a.txt", "b.txt"))).status).toBe(403);
    // A file's URL is no blob's, nor the other way round.
    expect((await t.fetch(url.replace("/blob?", "/get?"))).status).toBe(403);
    await t.advance(3 * 3_600_000);
    expect((await t.fetch(url)).status).toBe(403);
    // Without its document a body is there for 31 days more.
    const ref = ((await t.query(Q("pages:get"), { id: bytes }, o)) as Page).html;
    await t.mutation(M("more:drop"), { id: bytes }, o);
    const get = () => t.action(unsafeRef<"action">("more:get"), { ref }, o);
    await t.advance(30 * 24 * 3_600_000);
    expect(await get()).toEqual(new Uint8Array([1, 2, 3]));
    await t.advance(2 * 24 * 3_600_000);
    expect(await get()).toBeNull();
    expect(await read(text)).toBe("<p>á</p>");
  });

  test("a component keeps bodies in its own tables", async () => {
    using t = harness();
    const o = { shard: "org:a" };
    const body = (await t.mutation(M("pages:theirs"), {}, o)) as BlobRef;
    expect(body.size).toBe(4);
    await expect(t.mutation(M("pages:back"), { body }, o)).rejects.toMatchObject({ code: "BlobRefUnknown" });
    const id = (await t.mutation(M("pages:cross"), {}, o)) as string;
    expect(((await t.query(Q("pages:get"), { id }, o)) as Page).html.size).toBe(6);
  });
});
