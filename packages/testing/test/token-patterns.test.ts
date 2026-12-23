// The six values that an app hands out and gets back in a request with no session (#248, docs/design/routing.md §7): each
// finds its tenant's shard by the token alone. The three where a provider makes the value need the directory (slice 2).
//
// Every test has two tenants, and no request names one: the answer says which shard it came from.
import { anyApi, defineSchema, defineTable, httpAction, httpRouter, internalMutation, mutation, unsafeRef, v, type ActionCtx } from "@freecorps/ember-server";
import { describe, expect, it } from "vitest";
import { emberTest } from "../src/index.ts";

const MINUTE = 60_000;
const schema = defineSchema({
  tables: {
    links: defineTable({ tokenHash: v.string(), what: v.string(), expiresAt: v.nullable(v.number()), used: v.nullable(v.string()) })
      .index("by_token_hash", ["tokenHash"])
      .index("by_what", ["what"]),
  },
});

const issue = mutation({
  args: { purpose: v.string(), what: v.string(), ttlMs: v.union(v.number(), v.literal("never")), bind: v.optional(v.string()) },
  handler: (ctx, { purpose, what, ttlMs, bind }) => {
    const t = ctx.tokens.mint({ purpose, ttlMs, ...(bind === undefined ? {} : { bind }) });
    ctx.db.insert("links", { tokenHash: t.hash, what, expiresAt: t.expiresAt, used: null });
    return t.token;
  },
});
/** Reads the row and, with `use`, spends it with everything else about `what`: one transaction. */
const open = internalMutation({
  args: { tokenHash: v.string(), use: v.optional(v.string()) },
  handler: (ctx, { tokenHash, use }) => {
    const row = ctx.db.query("links").withIndex("by_token_hash", (q) => q.eq("tokenHash", tokenHash)).unique();
    if (!row || row.used !== null || (row.expiresAt !== null && row.expiresAt <= ctx.now)) return null;
    if (use !== undefined) for (const l of ctx.db.query("links").withIndex("by_what", (q) => q.eq("what", row.what)).collect()) ctx.db.patch(l._id, { used: use });
    return { shard: ctx.shard, what: row.what };
  },
});
const revoke = mutation({ args: { what: v.string() }, handler: (ctx, { what }) => ctx.db.query("links").withIndex("by_what", (q) => q.eq("what", what)).collect().forEach((l) => ctx.db.delete(l._id)) });

/** The whole of what a route does: verify, then ask the shard that the token names. */
async function follow(ctx: ActionCtx, token: string | null, o: { purpose: string; bind?: string; use?: string }): Promise<Response> {
  const r = await ctx.tokens.verify(token, { purpose: o.purpose, kind: "org", ...("bind" in o ? { bind: o.bind! } : {}) });
  if (!r.ok) return new Response(r.reason, { status: r.reason === "expired" ? 410 : 404 });
  const found = await ctx.onShard(r.shard).runMutation(unsafeRef("links:open"), { tokenHash: r.hash, ...(o.use === undefined ? {} : { use: o.use }) });
  return found ? Response.json(found) : new Response("gone", { status: 410 });
}
const param = (request: Request, name: string) => new URL(request.url).searchParams.get(name);
const http = httpRouter()
  .route({
    path: "/oauth/callback",
    method: "GET",
    handler: httpAction(async (ctx, request) => {
      const flow = /(?:^|; )__Host-flow=([^;]+)/.exec(request.headers.get("cookie") ?? "")?.[1];
      if (flow === undefined) return new Response("no flow", { status: 400 });
      return follow(ctx, param(request, "state"), { purpose: "oauth-state", bind: flow, use: param(request, "code") ?? "" });
    }),
  })
  .route({ path: "/download", method: "GET", handler: httpAction((ctx, request) => follow(ctx, param(request, "ticket"), { purpose: "download" })) })
  .route({ path: "/setup", method: "POST", handler: httpAction(async (ctx, request) => follow(ctx, await request.text(), { purpose: "setup", use: "done" })) })
  .route({ path: "/join", method: "POST", handler: httpAction(async (ctx, request) => follow(ctx, await request.text(), { purpose: "invite", use: "joined" })) })
  .route({ pathPrefix: "/s/", method: "GET", handler: httpAction((ctx, request) => follow(ctx, new URL(request.url).pathname.slice(3), { purpose: "share" })) })
  .route({
    path: "/push",
    method: "POST",
    // The button that was pressed says what it wants; the token has to be the one made for it.
    handler: httpAction((ctx, request) => {
      const action = param(request, "do") ?? "";
      return follow(ctx, request.headers.get("x-action-token"), { purpose: `push:${action}`, use: action });
    }),
  });

const make = () => emberTest({ schema, modules: { links: { issue, open, revoke } }, http });
type T = ReturnType<typeof make>;
const mint = (t: T, org: string, a: { purpose: string; what: string; ttlMs: number | "never"; bind?: string }) => t.mutation(anyApi.links!.issue!, a, { shard: `org:${org}` }) as Promise<string>;
const send = async (t: T, path: string, init?: RequestInit) => {
  const r = await t.fetch(path, init);
  return r.status === 200 ? ((await r.json()) as unknown) : r.status;
};

describe("the values an app makes find their shard by the token alone (#248)", () => {
  it("OAuth state: only in the browser that started the flow, and once", async () => {
    using t = make();
    const a = await mint(t, "a", { purpose: "oauth-state", what: "github", ttlMs: 10 * MINUTE, bind: "flow-a" });
    const b = await mint(t, "b", { purpose: "oauth-state", what: "gitlab", ttlMs: 10 * MINUTE, bind: "flow-b" });
    const back = (state: string, flow?: string) => send(t, `/oauth/callback?code=c1&state=${state}`, flow === undefined ? {} : { headers: { cookie: `theme=dark; __Host-flow=${flow}` } });
    // The victim of a login CSRF: a real state, in a browser that did not start the flow.
    expect([await back(a, "flow-b"), await back(a)]).toEqual([404, 400]);
    expect(await back(b, "flow-b")).toEqual({ shard: "org:b", what: "gitlab" });
    expect(await back(a, "flow-a")).toEqual({ shard: "org:a", what: "github" });
    expect(await back(a, "flow-a")).toBe(410);
  });

  it("download ticket: any number of times, for a minute", async () => {
    using t = make();
    const a = await mint(t, "a", { purpose: "download", what: "report.pdf", ttlMs: MINUTE });
    const b = await mint(t, "b", { purpose: "download", what: "other.pdf", ttlMs: 2 * MINUTE });
    for (let i = 0; i < 2; i++) expect(await send(t, `/download?ticket=${a}`)).toEqual({ shard: "org:a", what: "report.pdf" });
    await t.advance(MINUTE);
    expect([await send(t, `/download?ticket=${a}`), await send(t, `/download?ticket=${b}`)]).toEqual([410, { shard: "org:b", what: "other.pdf" }]);
    expect(await send(t, "/download")).toBe(404);
  });

  it("setup link: the first one to use it, before the tenant has any user", async () => {
    using t = make();
    const a = await mint(t, "a", { purpose: "setup", what: "tenant a", ttlMs: 60 * MINUTE });
    await mint(t, "b", { purpose: "setup", what: "tenant b", ttlMs: 60 * MINUTE });
    const both = await Promise.all([send(t, "/setup", { method: "POST", body: a }), send(t, "/setup", { method: "POST", body: a })]);
    expect(both).toContainEqual({ shard: "org:a", what: "tenant a" });
    expect(both).toContain(410);
  });

  // With Better Auth's organizations and a real Auth Durable Object: examples/files-auth-jobs (ember/invites.ts).
  it("invitation link: works after a key rotation, once, and never as another kind of link", async () => {
    using t = make();
    const a = await mint(t, "a", { purpose: "invite", what: "ana", ttlMs: 60 * MINUTE });
    const b = await mint(t, "b", { purpose: "invite", what: "bia", ttlMs: 60 * MINUTE });
    t.tokens.rotate();
    expect(await send(t, "/setup", { method: "POST", body: a })).toBe(404);
    expect(await send(t, "/join", { method: "POST", body: b })).toEqual({ shard: "org:b", what: "bia" });
    expect(await send(t, "/join", { method: "POST", body: a })).toEqual({ shard: "org:a", what: "ana" });
    expect(await send(t, "/join", { method: "POST", body: a })).toBe(410);
  });

  it("public share link: with no end, until its row is deleted", async () => {
    using t = make();
    const a = await mint(t, "a", { purpose: "share", what: "album", ttlMs: "never" });
    const b = await mint(t, "b", { purpose: "share", what: "album", ttlMs: "never" });
    await t.advance(400 * 24 * 60 * MINUTE);
    expect(await send(t, `/s/${a}`)).toEqual({ shard: "org:a", what: "album" });
    await t.mutation(anyApi.links!.revoke!, { what: "album" }, { shard: "org:a" });
    expect([await send(t, `/s/${a}`), await send(t, `/s/${b}`)]).toEqual([410, { shard: "org:b", what: "album" }]);
  });

  it("push-action token: one per button, and pressing one ends the other", async () => {
    using t = make();
    const buttons = async (org: string) => ({
      approve: await mint(t, org, { purpose: "push:approve", what: "order 7", ttlMs: 60 * MINUTE }),
      deny: await mint(t, org, { purpose: "push:deny", what: "order 7", ttlMs: 60 * MINUTE }),
    });
    const [a, b] = [await buttons("a"), await buttons("b")];
    const press = (action: string, token: string) => send(t, `/push?do=${action}`, { method: "POST", headers: { "x-action-token": token } });
    // The token of "deny" approves nothing.
    expect(await press("approve", a.deny)).toBe(404);
    expect(await press("deny", a.deny)).toEqual({ shard: "org:a", what: "order 7" });
    expect(await press("approve", a.approve)).toBe(410);
    expect(await press("approve", b.approve)).toEqual({ shard: "org:b", what: "order 7" });
  });
});
