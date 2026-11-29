// The encrypted-payload contract (PR 8, docs/design/e2ee.md §9.2 `webhooks`): a webhook about an E2EE document never
// carries plaintext the server does not have; envelopes go as metadata (default) or as their ciphertext
// (`e2ee: "envelope"`, for a receiver holding the keys), blind indexes never. Over the real engine with a fake fetch.
import { anyApi, componentsOf, defineApp, defineSchema, defineTable, makeIdMicros, mutationGeneric, v, type ApiFromModules } from "@freecorps/ember-server";
import { emberTest } from "@freecorps/ember-testing";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { e2eeWebhookPayload, verifyWebhook, webhookEnvelope, webhooks, Webhooks, type WebhooksComponentApi } from "../src/index.ts";

let seen: Array<{ headers: Record<string, string>; body: string }> = [];
beforeEach(() => {
  seen = [];
  vi.stubGlobal("fetch", async (_input: RequestInfo | URL, init?: RequestInit) => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, key) => (headers[key] = value));
    seen.push({ headers, body: String(init?.body) });
    return new Response("ok");
  });
});
afterEach(() => vi.unstubAllGlobals());

const app = defineApp().use(webhooks);
const hooks = new Webhooks((componentsOf(app) as { webhooks: WebhooksComponentApi }).webhooks);
const envelope = (seed: number) => ({ __e2ee: 1 as const, alg: "aes-256-gcm" as const, scope: "org:acme", epoch: 2, wk: new Uint8Array(80).fill(seed), wkm: "scope-aes-gcm" as const, iv: new Uint8Array(12).fill(seed), ct: new Uint8Array(40).fill(seed), kc: new Uint8Array(32).fill(seed) });
const schema = defineSchema({
  tables: { notes: defineTable({ owner: v.string(), title: v.string() }).e2ee({ mode: "required", scope: "org", fields: ["title"], blindIndexes: { title: { field: "title" } } }) },
});
const modules = {
  notes: {
    create: mutationGeneric({
      args: { id: v.string(), e: v.any(), mode: v.optional(v.string()) },
      handler: (ctx: any, a: any) => {
        ctx.db.insert("notes", { owner: "ana", _e2ee: a.e, _bi_title: "BIeqLeakBIeqLeakBIeqLA" }, { id: a.id });
        // The stored document as the server has it: what a careless app would put in its webhook.
        return hooks.send(ctx, "note.created", { note: ctx.db.get(a.id), extra: [{ _bi_x: "eq-leak", ok: 1 }] }, a.mode ? { e2ee: a.mode } : {});
      },
    }),
  },
  admin: { add: mutationGeneric({ args: { url: v.string() }, handler: (ctx: any, a: any) => hooks.createEndpoint(ctx, a) }) },
};
const api = anyApi as unknown as ApiFromModules<typeof modules>;

describe("encrypted payloads", () => {
  test("metadata by default: no ciphertext, no blind index, signed as usual", async () => {
    const t = emberTest({ schema, modules, app });
    const { secret } = await t.mutation(api.admin.add, { url: "https://r.test/hook" });
    await t.mutation(api.notes.create, { id: makeIdMicros("notes", t.now() * 1000, Math.random), e: envelope(5) });
    await t.advance(0);
    const body = (await verifyWebhook(secret, seen[0]!.headers, seen[0]!.body)) as { note: Record<string, unknown>; extra: unknown[] };
    expect(body.note._e2ee).toEqual({ encrypted: true, scope: "org:acme", epoch: 2, wkm: "scope-aes-gcm" });
    expect(body.note.owner).toBe("ana");
    expect(body.extra).toEqual([{ ok: 1 }]);
    expect(seen[0]!.body).not.toContain("eq-leak");
    expect(seen[0]!.body).not.toContain("BIeqLeak");
    expect(body.note._bi_title).toBeUndefined();
    expect(seen[0]!.body).not.toContain('"0":5');
  });

  test("envelope mode: the ciphertext as base64url, which the receiver turns back into an envelope", async () => {
    const t = emberTest({ schema, modules, app });
    const { secret } = await t.mutation(api.admin.add, { url: "https://r.test/hook" });
    await t.mutation(api.notes.create, { id: makeIdMicros("notes", t.now() * 1000, Math.random), e: envelope(7), mode: "envelope" });
    await t.advance(0);
    const body = (await verifyWebhook(secret, seen[0]!.headers, seen[0]!.body)) as { note: Record<string, unknown> };
    const back = webhookEnvelope(body.note._e2ee)!;
    expect(back).toMatchObject({ __e2ee: 1, scope: "org:acme", epoch: 2, wkm: "scope-aes-gcm" });
    expect(back.ct).toEqual(new Uint8Array(40).fill(7));
    expect(back.kc).toEqual(new Uint8Array(32).fill(7));
    expect(webhookEnvelope({ encrypted: true })).toBeNull();
  });

  test("a payload with no envelope is sent as it was", () => {
    const p = { a: 1, b: [{ c: "x" }], d: new Uint8Array([1]) };
    expect(e2eeWebhookPayload(p)).toEqual(p);
  });
});
