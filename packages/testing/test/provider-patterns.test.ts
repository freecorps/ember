// The three values that a provider makes and sends back with no tenant (#248, docs/design/routing.md §7): a global index
// leads to the shards that claim them, and each shard checks something of its own. The six that an app makes itself need no
// index: token-patterns.test.ts.
//
// Every test has a tenant that is right, one that has nothing to do with it, and where a claim can be false, one that lies.
import { anyApi, defineSchema, defineTable, httpAction, httpRouter, internalMutation, unsafeRef, v, type ActionCtx, type GlobalIndexPage } from "@freecorps/ember-server";
import { describe, expect, it } from "vitest";
import { emberTest } from "../src/index.ts";

const schema = defineSchema({
  tables: {
    mailboxes: defineTable({ provider: v.string(), address: v.string(), grant: v.string(), history: v.number() }).index("by_provider_and_address", ["provider", "address"], { global: true }),
    subscriptions: defineTable({ subscriptionId: v.string(), clientState: v.string(), notified: v.number() }).index("by_subscription", ["subscriptionId"], { global: true }),
    devices: defineTable({ user: v.string(), token: v.string() }).index("by_token", ["token"], { global: true }),
  },
});

const write = internalMutation({
  args: { table: v.string(), doc: v.any() },
  handler: (ctx, { table, doc }) => (ctx.db as unknown as { insert(t: string, d: unknown): string }).insert(table, doc),
});
/** Whose mailbox it is: a tenant whose grant the provider takes. In an app, an action that calls the provider comes between. */
const mail = internalMutation({
  args: { address: v.string(), history: v.number(), grants: v.array(v.string()) },
  handler: (ctx, { address, history, grants }) => {
    const box = ctx.db.query("mailboxes").withIndex("by_provider_and_address", (q) => q.eq("provider", "google").eq("address", address)).first();
    if (!box || !grants.includes(box.grant)) return false;
    // Deliveries come twice and out of order.
    if (box.history < history) ctx.db.patch(box._id, { history });
    return true;
  },
});
const notified = internalMutation({
  args: { subscriptionId: v.string(), clientState: v.string() },
  handler: (ctx, a) => {
    const s = ctx.db.query("subscriptions").withIndex("by_subscription", (q) => q.eq("subscriptionId", a.subscriptionId)).first();
    if (s?.clientState !== a.clientState) return false;
    ctx.db.patch(s._id, { notified: s.notified + 1 });
    return true;
  },
});
const gone = internalMutation({
  args: { token: v.string() },
  handler: (ctx, { token }) => {
    const rows = ctx.db.query("devices").withIndex("by_token", (q) => q.eq("token", token)).collect();
    for (const d of rows) ctx.db.delete(d._id);
    return rows.length > 0;
  },
});

/** Asks every claimant, to the last page. `sure`: whether nobody can be missing. */
async function each(ctx: ActionCtx, index: string, key: string[], fn: string, args: Record<string, unknown>): Promise<{ took: number; sure: boolean }> {
  let [took, sure, cursor] = [0, true, null as string | null];
  do {
    const page: GlobalIndexPage = await ctx.directory.lookup(index, key, { cursor });
    sure &&= page.complete;
    for (const c of page.claimants) if (await ctx.onShard(c.shard).runMutation(unsafeRef(fn), args)) took++;
    cursor = page.cursor;
  } while (cursor !== null);
  return { took, sure };
}
/** One answer whoever was found, and 503 only when somebody may be missing. */
const answer = (r: { took: number; sure: boolean }) => new Response(null, { status: r.took || r.sure ? 202 : 503 });

/** The grants that Google would take for an address: what an impostor does not have. */
const google = { signed: "Bearer from-google", grants: (address: string) => (address === "ana@acme.example" ? ["ana-in-a", "ana-in-b"] : []) };
const http = httpRouter()
  .route({
    path: "/gmail",
    method: "POST",
    handler: httpAction(async (ctx, request) => {
      // Pub/Sub signs its pushes, so who does not sign costs no lookup. A real handler checks the JWT, its audience too.
      if (request.headers.get("authorization") !== google.signed) return new Response(null, { status: 401 });
      const { message } = (await request.json()) as { message: { data: string } };
      const { emailAddress, historyId } = JSON.parse(atob(message.data)) as { emailAddress: string; historyId: number };
      return answer(await each(ctx, "mailboxes.by_provider_and_address", ["google", emailAddress], "hooks:mail", { address: emailAddress, history: historyId, grants: google.grants(emailAddress) }));
    }),
  })
  .route({
    path: "/graph",
    method: "POST",
    handler: httpAction(async (ctx, request) => {
      const { subscriptionId, clientState } = ((await request.json()) as { value: Array<{ subscriptionId: string; clientState: string }> }).value[0]!;
      return answer(await each(ctx, "subscriptions.by_subscription", [subscriptionId], "hooks:notified", { subscriptionId, clientState }));
    }),
  })
  .route({
    path: "/push-feedback",
    method: "POST",
    handler: httpAction(async (ctx, request) => {
      if (request.headers.get("authorization") !== "Bearer the-sender") return new Response(null, { status: 401 });
      const { unregistered } = (await request.json()) as { unregistered: string };
      return answer(await each(ctx, "devices.by_token", [unregistered], "hooks:gone", { token: unregistered }));
    }),
  });

const make = () => emberTest({ schema, modules: { hooks: { write, mail, notified, gone } }, http });
type T = ReturnType<typeof make>;
const put = (t: T, org: string, table: string, doc: unknown) => t.mutation(anyApi.hooks!.write!, { table, doc }, { shard: `org:${org}` }) as Promise<string>;
const rows = <N extends "mailboxes" | "subscriptions" | "devices">(t: T, org: string, table: N) => t.run((ctx) => ctx.db.query(table).collect(), { shard: `org:${org}` });
const send = async (t: T, path: string, body: unknown, authorization = "") => (await t.fetch(path, { method: "POST", headers: { authorization }, body: JSON.stringify(body) })).status;

describe("the values a provider makes find their shards through a global index (#248)", () => {
  it("mailbox address (Gmail over Pub/Sub): every tenant with a grant for it, and none without", async () => {
    using t = make();
    const box = (org: string, address: string, grant: string) => put(t, org, "mailboxes", { provider: "google", address, grant, history: 1 });
    // One person with their mailbox in two tenants, a tenant that only wrote the address, and another address.
    await box("a", "ana@acme.example", "ana-in-a");
    await box("b", "ana@acme.example", "ana-in-b");
    await box("liar", "ana@acme.example", "made up");
    await box("c", "bia@acme.example", "bia-in-c");
    // The same address at another provider is another key.
    await put(t, "d", "mailboxes", { provider: "microsoft", address: "ana@acme.example", grant: "ana-in-a", history: 1 });
    const push = (emailAddress: string, historyId: number, by = google.signed) => send(t, "/gmail", { message: { data: btoa(JSON.stringify({ emailAddress, historyId })) } }, by);
    const seen = async () => Object.fromEntries(await Promise.all(["a", "b", "liar", "c", "d"].map(async (o) => [o, (await rows(t, o, "mailboxes"))[0]!.history] as const)));

    expect(await push("ana@acme.example", 7, "Bearer somebody")).toBe(401);
    expect(await push("ana@acme.example", 7)).toBe(202);
    expect(await push("ana@acme.example", 5)).toBe(202);
    expect(await push("nobody@acme.example", 9)).toBe(202);
    expect(await seen()).toEqual({ a: 7, b: 7, liar: 1, c: 1, d: 1 });
  });

  it("subscription id (Microsoft Graph): the tenant that has its clientState, also after the subscription is made again", async () => {
    using t = make();
    const id = await put(t, "a", "subscriptions", { subscriptionId: "s1", clientState: "secret", notified: 0 });
    await put(t, "liar", "subscriptions", { subscriptionId: "s1", clientState: "guess", notified: 0 });
    await put(t, "c", "subscriptions", { subscriptionId: "s2", clientState: "secret", notified: 0 });
    const push = (subscriptionId: string, clientState = "secret") => send(t, "/graph", { value: [{ subscriptionId, clientState }] });
    const seen = async () => Promise.all(["a", "liar", "c"].map(async (o) => (await rows(t, o, "subscriptions"))[0]!.notified));

    expect([await push("s1"), await push("s1", "wrong"), await push("nobody")]).toEqual([202, 202, 202]);
    expect(await seen()).toEqual([1, 0, 0]);
    // It expired, and the provider gave the new one another id: the entry moves with the row.
    await t.run((ctx) => ctx.db.patch(id as never, { subscriptionId: "s3" } as never), { shard: "org:a" });
    expect([await push("s1"), await push("s3")]).toEqual([202, 202]);
    expect(await seen()).toEqual([2, 0, 0]);
    // A lookup that fails is no answer, so the provider sends the event again.
    t.directory.failNext(1);
    expect(await send(t, "/graph", { value: [{ subscriptionId: "s3", clientState: "secret" }] }).catch((e: { code: string }) => e.code)).toBe("Unavailable");
  });

  it("device push token: the provider says that it is dead, and every tenant forgets it", async () => {
    using t = make();
    // A phone whose owner is in two tenants, and another phone.
    await put(t, "a", "devices", { user: "ana", token: "phone-1" });
    await put(t, "a", "devices", { user: "ana", token: "tablet" });
    await put(t, "b", "devices", { user: "ana", token: "phone-1" });
    await put(t, "c", "devices", { user: "bia", token: "phone-2" });
    const feedback = (unregistered: string, by = "Bearer the-sender") => send(t, "/push-feedback", { unregistered }, by);
    const tokens = async () => (await Promise.all(["a", "b", "c"].map(async (o) => (await rows(t, o, "devices")).map((d) => d.token))));

    expect(await feedback("phone-1", "Bearer somebody")).toBe(401);
    expect(await tokens()).toEqual([["phone-1", "tablet"], ["phone-1"], ["phone-2"]]);
    expect(await feedback("phone-1")).toBe(202);
    expect(await tokens()).toEqual([["tablet"], [], ["phone-2"]]);
    // Said twice, and about a token that nobody has.
    expect([await feedback("phone-1"), await feedback("never")]).toEqual([202, 202]);
  });
});
