/**
 * An app whose zero-access key queries (`config.zeroAccess.key`) are ordinary queries, one install of the component for
 * each: `forgot` has no `return` on the way of a mailbox without a key, `through` hands on what `forgot` gave, and `none`
 * says it with `null`. Given to the test
 * harness (given.test.ts) and to a real Worker (workerd/).
 */
import { createFunctionHandle, defineApp, defineSchema, internalMutationGeneric, internalQueryGeneric, unsafeRef, v } from "@freecorps/ember-server";
import { email } from "../src/index.ts";

export const schema = defineSchema({});
const KEYS: Record<string, { scope: string; epoch: number; wkm: string; publicKey: Uint8Array }> = {};

export const keys = {
  /** The mistake: a mailbox with no key falls off the end. */
  forgot: internalQueryGeneric({
    args: { mailbox: v.string() },
    handler: (_ctx, { mailbox }) => {
      const key = KEYS[mailbox];
      if (key) return key;
    },
  }),
  /** The same mistake, one query further. */
  through: internalQueryGeneric({ args: { mailbox: v.string() }, handler: (ctx, args) => ctx.runQuery(unsafeRef<"query">("keys:forgot"), args) }),
  none: internalQueryGeneric({ args: { mailbox: v.string() }, handler: (_ctx, { mailbox }) => KEYS[mailbox] ?? null }),
};

const install = (domain: string, key: string, requireSealed?: boolean) => ({ name: domain.split(".")[0]!, config: { domains: [domain], zeroAccess: { key: createFunctionHandle(key), ...(requireSealed === undefined ? {} : { requireSealed }) } } });
/** `[domain, key query, requireSealed, what the sender is told]`; null: accepted, and stored in clear. */
export const INSTALLS: ReadonlyArray<[domain: string, key: string, requireSealed: boolean | undefined, rejected: string | null]> = [
  ["forgot.test", "keys:forgot", undefined, "Mailbox unavailable"],
  ["forgotfalse.test", "keys:forgot", false, "Mailbox unavailable"],
  ["forgotsealed.test", "keys:forgot", true, "Mailbox unavailable"],
  ["through.test", "keys:through", undefined, "Mailbox unavailable"],
  ["none.test", "keys:none", undefined, null],
  ["nonesealed.test", "keys:none", true, "Mailbox unavailable"],
];
export const appWith = (component: typeof email) => INSTALLS.reduce((a, [domain, key, requireSealed]) => a.use(component, install(domain, key, requireSealed)), defineApp());
export const nameOf = (domain: string): string => domain.split(".")[0]!;

export const setup = {
  mailbox: internalMutationGeneric({
    args: { name: v.string() },
    handler: (ctx, { name }): void => void ctx.runMutation(unsafeRef<"mutation">(`@${name}/lib:upsertMailbox`), { address: `support@${name}.test`, name: "support" }),
  }),
};

export const SECRET = "Confidential-7731";
/** A message as Email Routing hands it over; `rejected`: what the sender was told. */
export function inbound(domain: string) {
  const to = `support@${domain}`;
  const raw = new TextEncoder().encode(["From: Ana <ana@user.test>", `To: ${to}`, `Subject: ${SECRET}`, `Message-ID: <${crypto.randomUUID()}@user.test>`, "", `It says ${SECRET}.`, ""].join("\r\n"));
  let rejected: string | null = null;
  const message = { from: "ana@user.test", to, headers: new Headers(), raw: new Response(raw).body!, rawSize: raw.length, setReject: (r: string) => void (rejected = r), forward: async () => ({}), reply: async () => ({}) };
  return { message, rejected: () => rejected as string | null };
}
