// The webhook over the engine and the index buckets' own code (`emberTest`). No request names an organization.
import { emberTest } from "@freecorps/ember-testing";
import { sha256Hex } from "@freecorps/ember-server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { internal } from "../ember/_generated/api";
import * as graph from "../ember/graph";
import http from "../ember/http";
import schema from "../ember/schema";

const make = () => emberTest({ schema, modules: { graph }, http });
type T = ReturnType<typeof make>;

const subscribe = (t: T, org: string, subscriptionId: string, secret: string) =>
  t.mutation(internal.graph.connected, { org, subscriptionId, secretHash: sha256Hex(secret), resource: "me/messages", expiresAt: Date.now() + 60_000 });
const post = (t: T, body: unknown) => t.fetch("/webhooks/graph", { method: "POST", body: typeof body === "string" ? body : JSON.stringify(body) });
const notify = async (t: T, ...value: Array<{ subscriptionId: string; clientState?: string }>) => (await post(t, { value })).status;
/** Has the organization heard of a change? */
const told = (t: T, org: string) => t.run((ctx) => ctx.db.query("subscriptions").collect().some((s) => s.changedAt !== null), { shard: `org:${org}` });

afterEach(() => void vi.unstubAllGlobals());

describe("Microsoft Graph's webhook", () => {
  it("reaches the organization that has the subscription, and no other", async () => {
    using t = make();
    await subscribe(t, "a", "sub-a", "secret-a");
    await subscribe(t, "b", "sub-b", "secret-b");
    expect(await notify(t, { subscriptionId: "sub-b", clientState: "secret-b" })).toBe(202);
    expect([await told(t, "a"), await told(t, "b")]).toEqual([false, true]);
  });

  it("one request may carry notifications for several organizations", async () => {
    using t = make();
    await subscribe(t, "a", "sub-a", "secret-a");
    await subscribe(t, "b", "sub-b", "secret-b");
    expect(await notify(t, { subscriptionId: "sub-a", clientState: "secret-a" }, { subscriptionId: "nobody", clientState: "x" }, { subscriptionId: "sub-b", clientState: "secret-b" })).toBe(202);
    expect([await told(t, "a"), await told(t, "b")]).toEqual([true, true]);
  });

  it("somebody else's subscription id gets an organization nothing, and a stranger sees one answer", async () => {
    using t = make();
    await subscribe(t, "impostor", "sub-a", "guess");
    await subscribe(t, "a", "sub-a", "secret-a");
    // Wrong secret, no secret, unknown subscription.
    expect([await notify(t, { subscriptionId: "sub-a", clientState: "wrong" }), await notify(t, { subscriptionId: "sub-a" }), await notify(t, { subscriptionId: "nobody", clientState: "secret-a" })]).toEqual([202, 202, 202]);
    expect([await told(t, "a"), await told(t, "impostor")]).toEqual([false, false]);
    expect(await notify(t, { subscriptionId: "sub-a", clientState: "secret-a" })).toBe(202);
    expect([await told(t, "a"), await told(t, "impostor")]).toEqual([true, false]);
  });

  it("asks for it again when a candidate may be missing", async () => {
    using t = make();
    await subscribe(t, "a", "sub-a", "secret-a");
    t.directory.failNext(1);
    const r = await post(t, { value: [{ subscriptionId: "sub-a", clientState: "secret-a" }] });
    expect([r.status, r.headers.get("retry-after"), await told(t, "a")]).toEqual([503, "30", false]);
    expect(await notify(t, { subscriptionId: "sub-a", clientState: "secret-a" })).toBe(202);
    expect(await told(t, "a")).toBe(true);
  });

  it("goes on in a job when more organizations claim the subscription than one request can ask", async () => {
    using t = make();
    // A request asks 7 pages of 100.
    const orgs = Array.from({ length: 720 }, (_, i) => `o${i}`);
    for (const org of orgs) await subscribe(t, org, "sub-a", `not-${org}`);
    await subscribe(t, "zz-true", "sub-a", "secret-a");
    expect(await notify(t, { subscriptionId: "sub-a", clientState: "secret-a" })).toBe(202);
    await t.finishScheduled();
    expect(await told(t, "zz-true")).toBe(true);
    expect(await told(t, "o7")).toBe(false);
  });

  it("that job, which Microsoft cannot repeat, starts again by itself when a candidate may be missing", async () => {
    using t = make();
    await subscribe(t, "a", "sub-a", "secret-a");
    t.directory.failNext(1);
    await t.run((ctx) => ctx.scheduler.runAfter(0, internal.graph.followUp, { notice: { subscriptionId: "sub-a", secretHash: sha256Hex("secret-a") }, cursor: null, complete: true, attempt: 0 }), { shard: "global:main" });
    await t.advance(59_000);
    expect(await told(t, "a")).toBe(false);
    await t.advance(1_000);
    expect(await told(t, "a")).toBe(true);
  });

  it("answers Microsoft's question as plain text, and refuses what is no notification", async () => {
    using t = make();
    const r = await t.fetch(`/webhooks/graph?validationToken=${encodeURIComponent("<b>hi</b>")}`, { method: "POST" });
    expect([r.status, r.headers.get("content-type"), r.headers.get("x-content-type-options"), await r.text()]).toEqual([200, "text/plain; charset=utf-8", "nosniff", "<b>hi</b>"]);
    expect([(await post(t, "no json")).status, (await post(t, {})).status, (await post(t, "null")).status, (await post(t, { value: [null, 7] })).status]).toEqual([400, 400, 400, 202]);
    const made = (n: number) => ({ value: Array.from({ length: n }, (_, i) => ({ subscriptionId: `s${i}`, clientState: "x" })) });
    expect([(await post(t, made(50))).status, (await post(t, made(51))).status, (await post(t, " ".repeat(256 * 1024 + 1))).status]).toEqual([202, 413, 413]);
  });

  it("a new subscription is found by the secret it was made with, which is stored nowhere", async () => {
    using t = make();
    let sent: { clientState: string; notificationUrl: string } | undefined;
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      expect([url, new Headers(init.headers).get("authorization")]).toEqual(["https://graph.microsoft.com/v1.0/subscriptions", "Bearer their-token"]);
      sent = JSON.parse(init.body as string);
      return Response.json({ id: "sub-new", expirationDateTime: "2027-01-01T00:00:00Z" }, { status: 201 });
    });
    const url = "https://app.example/webhooks/graph";
    // Internal, so nobody outside can call it: a function of the app does.
    await t.run((ctx) => ctx.scheduler.runAfter(0, internal.graph.connect, { org: "a", accessToken: "their-token", resource: "me/messages", notificationUrl: url }), { shard: "org:a" });
    await t.finishScheduled();
    expect(sent).toMatchObject({ notificationUrl: url, clientState: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(JSON.stringify(await t.run((ctx) => ctx.db.query("subscriptions").collect(), { shard: "org:a" }))).not.toContain(sent!.clientState);
    expect(await notify(t, { subscriptionId: "sub-new", clientState: sent!.clientState })).toBe(202);
    expect(await told(t, "a")).toBe(true);
  });
});
