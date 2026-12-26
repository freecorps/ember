// The files that the component stores for itself (the `.eml`, the attachments, their sealed forms) in an app that keeps the files that
// no document names (`storage: { unreferenced: "keep" }`): they go with the conversation, also when the message was never
// written; a file that the app gave to an email stays.
import { generateHpkeKeyPair, HPKE_CLASSIC } from "@freecorps/ember-e2ee/crypto";
import { actionGeneric, createFunctionHandle, defineApp, internalQueryGeneric, unsafeRef, v } from "@freecorps/ember-server";
import { emberTest } from "@freecorps/ember-testing";
import { expect, test } from "vitest";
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
