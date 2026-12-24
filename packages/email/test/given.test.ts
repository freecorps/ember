// A zero-access key query that forgot its `return` (#616). Everyone else gets `null` for it, as in Convex; to the email
// component `null` is an answer that the app chose ("no key": stored in clear without `requireSealed`), so it asks whether
// the `null` came from a handler that returned nothing (`runQueryAsGiven`), and refuses the message then. The queries that
// the key query calls answer it as they answer everyone: what the app decides by `=== null` is the same here.
import { emberTest } from "@freecorps/ember-testing";
import { actionGeneric, unsafeRef } from "@freecorps/ember-server";
import { expect, test, vi } from "vitest";
import { email, SEALED_SUBJECT } from "../src/index.ts";
import { appWith, inbound, INSTALLS, keys, nameOf, schema, SECRET, setup } from "./given-app.ts";

type Handler = (ctx: unknown, message: unknown) => Promise<void>;
let message: unknown;
// `emberTest` has no Email Routing: an action of the component runs its `email()` hook, on the ctx that the component gets.
const def = email as unknown as { functions: object; email: { handler: Handler } };
const run = { inbound: actionGeneric({ args: {}, handler: (ctx) => def.email.handler({ ...ctx, env: { EMBER_FILES: {} } }, message) }) };
const app = appWith({ ...email, functions: { ...def.functions, test: run } } as unknown as typeof email);

test.each(INSTALLS)("mail to %s, whose key is asked of %s, with requireSealed %s", async (domain, key, _, then) => {
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});
  const t = emberTest({ schema, modules: { keys, setup }, app });
  const name = nameOf(domain);
  await t.mutation(unsafeRef<"mutation">("setup:mailbox"), { name });
  // What the app itself gets from the same query.
  if (then === "sealed") expect(await t.query(unsafeRef<"query">(key), { mailbox: "support" })).toMatchObject({ scope: "mailbox:support" });
  else expect(await t.query(unsafeRef<"query">(key), { mailbox: "support" })).toBeNull();
  const m = inbound(domain);
  message = m.message;
  await t.action(unsafeRef<"action">(`@${name}/test:inbound`), {});
  expect(m.rejected()).toBe(then === "refused" ? "Mailbox unavailable" : null);
  const { page } = (await t.query(unsafeRef<"query">(`@${name}/lib:threads`), { mailbox: "support" })) as { page: { subject: string }[] };
  expect(page.map((x) => x.subject)).toEqual({ refused: [], sealed: [SEALED_SUBJECT], "in clear": [SECRET] }[then]);
  if (/forgot|through/.test(key)) expect(logged.mock.calls.flat().join()).toMatch(/key query for mailbox support, or a query that it calls, returned nothing .*: message refused/);
  else if (then !== "refused") expect(logged).not.toHaveBeenCalled();
  logged.mockRestore();
});
