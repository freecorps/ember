// The files that the component stores for itself (the `.eml`, the attachments, their sealed forms) in an app that keeps the files that
// no document names (`storage: { unreferenced: "keep" }`): they go with the conversation, also when the message was never
// written; a file that the app gave to an email stays.
import { generateHpkeKeyPair, HPKE_CLASSIC } from "@freecorps/ember-e2ee/crypto";
import { actionGeneric, createFunctionHandle, defineApp, defineSchema, defineTable, internalQueryGeneric, mutationGeneric, unsafeRef, v } from "@freecorps/ember-server";
import { emberTest } from "@freecorps/ember-testing";
import { expect, test, vi } from "vitest";
import { email, setEmailZeroAccess } from "../src/index.ts";
import { zeroAccessInbound } from "../src/e2ee.ts";
import { schema } from "./given-app.ts";

type Handler = (ctx: unknown, message: unknown) => Promise<void>;
const DAY = 86_400_000;
const pair = generateHpkeKeyPair(HPKE_CLASSIC);
const keys = { zero: internalQueryGeneric({ args: { mailbox: v.string() }, handler: () => ({ scope: "mailbox:support", epoch: 1, wkm: "hpke-x25519", publicKey: pair.publicKey }) }) };
const modules = { keys, app: { store: actionGeneric({ args: {}, handler: async (ctx): Promise<string> => String(await ctx.storage.store(new Uint8Array([1, 2, 3]))) }) } };
setEmailZeroAccess(zeroAccessInbound(), "sealed");

function inbound(to: string) {
  const lines = ["From: Ana <ana@user.test>", `To: ${to}`, "Subject: Invoice", `Message-ID: <${crypto.randomUUID()}@user.test>`, "MIME-Version: 1.0", 'Content-Type: multipart/mixed; boundary="b0"', "", "--b0", "Content-Type: text/plain", "", "see below", "--b0", "Content-Type: application/pdf", 'Content-Disposition: attachment; filename="a.pdf"', "", "%PDF-1.4", "--b0--", ""];
  const raw = new TextEncoder().encode(lines.join("\r\n"));
  return { from: "ana@user.test", to, headers: new Headers(), raw: new Response(raw).body!, rawSize: raw.length, setReject: () => {}, forward: async () => ({}), reply: async () => ({}) };
}

test.each(["plain", "sealed"])("%s mail: the files go with the conversation, and those of a message that was never written after a day", async (name) => {
  let message: unknown;
  let die = false;
  const def = email as unknown as { functions: object; email: { handler: Handler } };
  const run = {
    inbound: actionGeneric({
      args: {},
      handler: (ctx) => def.email.handler({ ...ctx, env: { EMBER_FILES: {} }, runMutation: (fn: never, args: never) => (die ? Promise.reject(new Error("the shard died")) : (ctx.runMutation as (fn: never, args: never) => Promise<unknown>)(fn, args)) }, message),
    }),
  };
  const component = { ...email, functions: { ...def.functions, test: run } } as unknown as typeof email;
  const app = defineApp({ storage: { unreferenced: "keep", fileIds: "unique" } }).use(component, { name, config: { domains: ["mail.test"], ...(name === "sealed" ? { zeroAccess: { key: createFunctionHandle("keys:zero") } } : {}) } });
  const t = emberTest({ schema, modules, app });
  const files = () => t.engine().importer.page("_storage", 0, 100).docs.map((f) => (f as { id: string }).id);
  await t.mutation(unsafeRef<"mutation">(`@${name}/lib:upsertMailbox`), { address: "support@mail.test", name: "support" });
  const mine = (await t.action(unsafeRef<"action">("app:store"), {})) as string;
  const receive = () => ((message = inbound("support@mail.test")), t.action(unsafeRef<"action">(`@${name}/test:inbound`), {}));
  await receive();
  expect(files()).toHaveLength(3);
  die = true;
  await expect(receive()).rejects.toThrow("the shard died");
  expect(files()).toHaveLength(5);
  await t.advance(2 * DAY);
  expect(files()).toHaveLength(3);
  const { page } = (await t.query(unsafeRef<"query">(`@${name}/lib:threads`), { mailbox: "support" })) as { page: Array<{ _id: string }> };
  expect(await t.mutation(unsafeRef<"mutation">(`@${name}/lib:deleteThread`), { threadId: page[0]!._id })).toMatchObject({ deleted: true });
  await t.advance(2 * DAY);
  expect(files()).toEqual([mine]);
});

test("an attachment that the app names in a `v.file()` field of its own stays for as long as it does, and goes with it", async () => {
  let message: unknown;
  const def = email as unknown as { functions: object; email: { handler: Handler } };
  const run = { inbound: actionGeneric({ args: {}, handler: (ctx) => def.email.handler({ ...ctx, env: { EMBER_FILES: {} } }, message) }) };
  const component = { ...email, functions: { ...def.functions, test: run } } as unknown as typeof email;
  const invoices = {
    keep: mutationGeneric({ args: { pdf: v.string() }, handler: (ctx, { pdf }) => String(ctx.db.insert("invoices", { pdf } as never)) }),
    drop: mutationGeneric({ args: { id: v.string() }, handler: (ctx, { id }): void => void ctx.db.delete(id as never) }),
  };
  const app = defineApp({ storage: { unreferenced: "keep", fileIds: "unique" } }).use(component, { name: "email", config: { domains: ["mail.test"] } });
  const t = emberTest({ schema: defineSchema({ invoices: defineTable({ pdf: v.file() }) }), modules: { ...modules, invoices }, app });
  const files = () => t.engine().importer.page("_storage", 0, 100).docs.map((f) => (f as { id: string }).id);
  const call = (name: string, args: object) => t.mutation(unsafeRef<"mutation">(name), args as never) as Promise<unknown>;
  await call("@email/lib:upsertMailbox", { address: "support@mail.test", name: "support" });
  message = inbound("support@mail.test");
  await t.action(unsafeRef<"action">("@email/test:inbound"), {});
  const { page } = (await t.query(unsafeRef<"query">("@email/lib:threads"), { mailbox: "support" })) as { page: Array<{ _id: string }> };
  const { messages } = (await t.query(unsafeRef<"query">("@email/lib:thread"), { threadId: page[0]!._id })) as { messages: Array<{ attachments: Array<{ file: string }> }> };
  const pdf = messages[0]!.attachments[0]!.file;
  const invoice = (await call("invoices:keep", { pdf })) as string;
  expect(files()).toHaveLength(2);
  expect(await call("@email/lib:deleteThread", { threadId: page[0]!._id })).toMatchObject({ deleted: true });
  await t.advance(2 * DAY);
  expect(files()).toEqual([pdf]);
  // Its bytes too.
  expect(await t.run((ctx) => ctx.storage.getUrl(pdf))).toMatch(/./);
  await call("invoices:drop", { id: invoice });
  await t.advance(2 * DAY);
  expect(files()).toEqual([]);
});

test.each(["binding", "rest"] as const)("a stored file reaches the provider as it is (%s)", async (transport) => {
  const got: Array<{ content: unknown }> = [];
  const def = email as unknown as { functions: { lib: Record<string, { handler: Handler }> } };
  const env = {
    EMAIL: { send: async (m: { attachments: typeof got }) => (got.push(...m.attachments), { messageId: "m" }) },
    CLOUDFLARE_ACCOUNT_ID: "acc",
    CLOUDFLARE_API_TOKEN: "tok",
  };
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => (got.push(...JSON.parse(String(init.body)).attachments), Response.json({ success: true, result: { message_id: "m" } })));
  try {
    const deliver = { ...def.functions.lib.deliver!, handler: (ctx: object, a: unknown) => def.functions.lib.deliver!.handler({ ...ctx, env }, a) };
    const component = { ...email, functions: { ...def.functions, lib: { ...def.functions.lib, deliver } } } as unknown as typeof email;
    const t = emberTest({ schema, modules, app: defineApp().use(component, { config: { transport } }) });
    const file = await t.action(unsafeRef<"action">("app:store"), {});
    await t.mutation(unsafeRef<"mutation">("@email/lib:send"), { from: "a@mail.test", to: "b@user.test", subject: "s", text: "t", attachments: [{ filename: "f.bin", contentType: "application/octet-stream", file }] });
    await t.finishScheduled();
    // The app stored the bytes 1, 2 and 3.
    const seen = got.map((a) => (a.content instanceof ArrayBuffer ? { ...a, content: [...new Uint8Array(a.content)] } : a));
    expect(seen).toEqual([{ filename: "f.bin", type: "application/octet-stream", disposition: "attachment", content: transport === "rest" ? "AQID" : [1, 2, 3] }]);
  } finally {
    vi.unstubAllGlobals();
  }
});
