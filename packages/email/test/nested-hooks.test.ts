// The email component installed by another component: a reference in its config is a function of that component, a handle the app's (#641).
import { anyApi, composeApp, createEngine, createFunctionHandle, defineApp, defineComponent, defineSchema, defineTable, internalMutationGeneric, internalQueryGeneric, v, type ConfigFunction } from "@freecorps/ember-server";
import { createNodeSqliteDriver } from "@freecorps/ember-server/testing";
import { expect, test } from "vitest";
import { email } from "../src/index.ts";
import { inbound, inboundArgs } from "./harness.ts";

const internal = anyApi;
const got: string[] = [];
const onInbound = (who: string) => internalMutationGeneric({ args: inboundArgs, handler: (_ctx, a) => void got.push(`${who}: ${(a as { subject: string }).subject}`) });
const schema = defineSchema({ tables: { notes: defineTable({ text: v.string() }) } });
/** An app whose helpdesk component has the email for itself. Both have a `support:onInbound`; only the helpdesk has the rest. */
const engineOf = (config: { hooks?: { onInbound?: ConfigFunction<"mutation"> }; zeroAccess?: { key: ConfigFunction<"query"> } }) => {
  const helpdesk = defineComponent({ name: "helpdesk", functions: { support: { onInbound: onInbound("helpdesk"), key: internalQueryGeneric({ args: { mailbox: v.string() }, handler: () => null }) } } }).use(email, { config });
  const { schema: all, functions, configs } = composeApp({ schema, functions: { support: { onInbound: onInbound("app") } }, app: defineApp().use(helpdesk) });
  const engine = createEngine({ driver: createNodeSqliteDriver(), schema: all, functions });
  const receive = () => {
    got.length = 0;
    engine.runMutation("@helpdesk/@email/lib:upsertMailbox", { name: "support", address: "support@acme.test" });
    engine.runMutation("@helpdesk/@email/lib:ingest", { message: inbound({ subject: "Late" }) });
    return [...got];
  };
  return { receive, config: configs.get("helpdesk/email") };
};

test("a reference is the installing component's function, though the app has one of that name", () => {
  const { receive, config } = engineOf({ hooks: { onInbound: internal.support.onInbound }, zeroAccess: { key: internal.support.key } });
  expect(receive()).toEqual(["helpdesk: Late"]);
  expect(config).toEqual({ hooks: { onInbound: "&@helpdesk/support:onInbound" }, zeroAccess: { key: "&@helpdesk/support:key" } });
});
test("a handle is the app's, as before", () => {
  expect(engineOf({ hooks: { onInbound: createFunctionHandle(internal.support.onInbound) } }).receive()).toEqual(["app: Late"]);
});
test("one that the installing component does not have is refused when the app is composed", () => {
  expect(() => engineOf({ zeroAccess: { key: internal.support.keys } })).toThrow("Component helpdesk/email: config.zeroAccess.key: support:keys is not a function of component helpdesk");
});
test("a query where a mutation goes, or the other way round, is refused when the app is composed", () => {
  // (By a cast: the types refuse it too.)
  expect(() => engineOf({ hooks: { onInbound: internal.support.key as never } })).toThrow("Component helpdesk/email: config.hooks.onInbound: @helpdesk/support:key is a query, and a mutation goes there");
  expect(() => engineOf({ zeroAccess: { key: createFunctionHandle(internal.support.onInbound) } })).toThrow("Component helpdesk/email: config.zeroAccess.key: support:onInbound is a mutation, and a query goes there");
});
