/**
 * An app whose zero-access key queries (`config.zeroAccess.key`) are ordinary queries, one install of the component for
 * each: `forgot` has no `return` on the way of a mailbox without a key, `through` hands on what `forgot` gave, `unlessOut` asks
 * another one that returns nothing whether it is null, and `none` says that there is no key with `null`. Given to the test
 * harness (given.test.ts) and to a real Worker (workerd/).
 */
import { createFunctionHandle, defineApp, defineSchema, internalMutationGeneric, internalQueryGeneric, unsafeRef, v } from "@freecorps/ember-server";
import { email, setEmailZeroAccess } from "../src/index.ts";
import { zeroAccessInbound } from "../src/e2ee.ts";

export const schema = defineSchema({});
const KEY = { scope: "mailbox:support", epoch: 1, wkm: "hpke-x25519", publicKey: new Uint8Array(32).fill(7) };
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
  /** Nothing for a mailbox that did not opt out: the right test of that is `!== null`, and it is what the app sees anywhere. */
  optedOut: internalQueryGeneric({ args: { mailbox: v.string() }, handler: (_ctx, { mailbox }) => { if (mailbox === "plain") return 1; } }),
  unlessOut: internalQueryGeneric({ args: { mailbox: v.string() }, handler: (ctx, args) => (ctx.runQuery(unsafeRef<"query">("keys:optedOut"), args) !== null ? { sealed: false } : KEY) }),
  unlessOutNull: internalQueryGeneric({ args: { mailbox: v.string() }, handler: (ctx, args) => (ctx.runQuery(unsafeRef<"query">("keys:optedOut"), args) !== null ? null : KEY) }),
  none: internalQueryGeneric({ args: { mailbox: v.string() }, handler: (_ctx, { mailbox }) => KEYS[mailbox] ?? null }),
};

const install = (domain: string, key: string, requireSealed?: boolean) => ({ name: domain.split(".")[0]!, config: { domains: [domain], zeroAccess: { key: createFunctionHandle(key), ...(requireSealed === undefined ? {} : { requireSealed }) } } });
/** `[domain, key query, requireSealed, what becomes of a message]`. */
export const INSTALLS: ReadonlyArray<[domain: string, key: string, requireSealed: boolean | undefined, then: "refused" | "sealed" | "in clear"]> = [
  ["forgot.test", "keys:forgot", undefined, "refused"],
  ["forgotfalse.test", "keys:forgot", false, "refused"],
  ["forgotsealed.test", "keys:forgot", true, "refused"],
  ["through.test", "keys:through", undefined, "refused"],
  ["out.test", "keys:unlessOut", undefined, "sealed"],
  ["outsealed.test", "keys:unlessOut", true, "sealed"],
  ["outnull.test", "keys:unlessOutNull", undefined, "sealed"],
  ["outnullsealed.test", "keys:unlessOutNull", true, "sealed"],
  ["none.test", "keys:none", undefined, "in clear"],
  ["nonesealed.test", "keys:none", true, "refused"],
];
for (const [domain] of INSTALLS) setEmailZeroAccess(zeroAccessInbound(), domain.split(".")[0]!);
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
