// A zero-access key query that forgot its `return` (#616). Everyone else gets `null` for it, as in Convex; to the email
// component `null` is an answer that the app chose ("no key": stored in clear without `requireSealed`), so it asks for what
// the handler gave, and refuses the message as a malformed answer. Never stored in clear by mistake.
import { emberTest } from "@freecorps/ember-testing";
import { actionGeneric, unsafeRef } from "@freecorps/ember-server";
import { expect, test, vi } from "vitest";
import { email } from "../src/index.ts";
import { appWith, inbound, INSTALLS, keys, nameOf, schema, SECRET, setup } from "./given-app.ts";

type Handler = (ctx: unknown, message: unknown) => Promise<void>;
let message: unknown;
// `emberTest` has no Email Routing: an action of the component runs its `email()` hook, on the ctx that the component gets.
const def = email as unknown as { functions: object; email: { handler: Handler } };
const run = { inbound: actionGeneric({ args: {}, handler: (ctx) => def.email.handler({ ...ctx, env: { EMBER_FILES: {} } }, message) }) };
const app = appWith({ ...email, functions: { ...def.functions, test: run } } as unknown as typeof email);

test.each(INSTALLS)("mail to %s, whose key is asked of %s, with requireSealed %s", async (domain, key, _, rejected) => {
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});
  const t = emberTest({ schema, modules: { keys, setup }, app });
  const name = nameOf(domain);
  await t.mutation(unsafeRef<"mutation">("setup:mailbox"), { name });
  // What the app itself gets from the same query.
  expect(await t.query(unsafeRef<"query">(key), { mailbox: "support" })).toBeNull();
  const m = inbound(domain);
  message = m.message;
  await t.action(unsafeRef<"action">(`@${name}/test:inbound`), {});
  expect(m.rejected()).toBe(rejected);
  const { page } = (await t.query(unsafeRef<"query">(`@${name}/lib:threads`), { mailbox: "support" })) as { page: { subject: string }[] };
  expect(page.map((x) => x.subject)).toEqual(rejected ? [] : [SECRET]);
  if (key !== "keys:none") expect(logged.mock.calls.flat().join()).toMatch(/answered an unknown shape for mailbox support: message refused/);
  logged.mockRestore();
});
