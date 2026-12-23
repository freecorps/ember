/**
 * #488: `@better-auth/stripe` with `organization: { enabled: true }` sets five organization hooks in its `init`, by
 * assigning `organizationHooks` on the organization plugin's options. At N = 4 those options are Ember's (rebuilt with
 * the registration of the user's home, §6.2): the assignment must work, and the three run together. The same cases at
 * one Auth DO, where nothing is Ember's, pin what Better Auth does: the order, and what an error in a hook leaves.
 */
import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import type { AuthCommandIn, AuthCommandOut } from "../../src/commands.ts";
import { bucketOfTag, importPlaceKey, randomAlnum, shardOf, taggedRandom } from "../../src/routing.ts";
import type { AuthRpc } from "../../src/worker.ts";
import { stripeApi } from "./fakes.ts";
import { ORIGIN, password, rnd, until } from "./helpers.ts";
import { appOrgHooks, ORG_STRIPE_PLACE_KEY, ORG_STRIPE_SHARDS, orgFail, orgLog, orgStripeFour, orgStripeOne, orgStripeShard, PRICE_SEAT } from "./org-stripe.ts";

afterEach(() => {
  orgFail.at = undefined;
});

describe.each([1, ORG_STRIPE_SHARDS])("N = %i", (N) => {
  const auth = N === 1 ? orgStripeOne : orgStripeFour;
  const at = (id: string) => (N === 1 ? 0 : shardOf(id, N));
  const ns = N === 1 ? env.AUTH_ORG_STRIPE_ONE : env.AUTH_ORG_STRIPE_FOUR;
  const stub = (k: number) => ns.get(ns.idFromName(orgStripeShard(k)));
  const on = (k: number, q: string, ...args: SqlStorageValue[]) => runInDurableObject(stub(k), (_i, s) => s.storage.sql.exec(q, ...args).toArray());

  /** An email whose sign-up is homed on shard `k`. */
  async function emailAt(k: number): Promise<string> {
    if (N === 1) return `org-stripe-${rnd()}@example.test`;
    const key = await importPlaceKey(ORG_STRIPE_PLACE_KEY);
    for (;;) {
      const email = `org-stripe-${rnd()}@example.test`;
      const v = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`email:${email}`)));
      if ((((v[0]! << 8) | v[1]!) % 4096) % N === k) return email;
    }
  }
  /** One write by an Auth command (it reserves the Stripe ids' keys), sent again while the shard answers `retry`. */
  async function write(k: number, model: string, op: string, where: unknown[], data: Record<string, unknown>) {
    const c: AuthCommandIn = { id: crypto.randomUUID().replaceAll("-", ""), model, op, where, data, createdAt: Date.now() };
    const a = await until(async () => ((await (stub(k) as unknown as AuthRpc).applyCommands("global:main", [c])) as AuthCommandOut[])[0]!, (a) => !("retry" in a));
    expect(a, JSON.stringify(a)).toMatchObject({ ok: true });
  }
  /** A request, and what ran for it, in order. */
  async function req(path: string, token: string | null, body: unknown) {
    orgLog.length = 0;
    const res = (await auth.fetch(new Request(`${ORIGIN}/api/auth${path}`, { method: "POST", headers: { "content-type": "application/json", origin: ORIGIN, ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) }), env as never))!;
    const text = await res.text();
    return { status: res.status, text, json: (text ? JSON.parse(text) : null) as any, ran: [...orgLog] };
  }
  const signUp = async (k: number) => {
    const email = await emailAt(k);
    const r = await req("/sign-up/email", null, { email, password, name: "Synthetic" });
    expect(r.status, r.text).toBe(200);
    expect(at(r.json.user.id)).toBe(N === 1 ? 0 : k);
    return { email, id: r.json.user.id as string, token: r.json.token as string };
  };
  /** Only at N = 4 is a user registered with their home, before the app's hook. */
  const registered = (k: number) => (N === 1 ? [] : [`refAdd@${k}`]);

  /** An organization on shard 1 (its owner's), a Stripe customer with one seat subscribed, and a user homed on shard 3. */
  async function world() {
    const [owner, user] = [await signUp(1), await signUp(3)];
    const org = await req("/organization/create", owner.token, { name: "Before", slug: `org-stripe-${rnd()}` });
    expect(org.status, org.text).toBe(200);
    // No Stripe customer yet: Stripe's own hook runs after the app's and has nothing to do.
    expect(org.ran).toEqual(["app beforeCreateOrganization", "app beforeAddMember", "app afterAddMember"]);
    const id = org.json.id as string;
    const [customer, sub] = [`cus_${rnd()}`, `sub_${rnd()}`];
    stripeApi.customers.set(customer, { id: customer, object: "customer", email: null, name: "Before", metadata: {} });
    stripeApi.subscription({ id: sub, customer, priceId: PRICE_SEAT, status: "active" });
    await write(at(id), "organization", "update", [{ field: "id", value: id }], { stripeCustomerId: customer });
    await write(at(id), "subscription", "create", [], { id: N === 1 ? randomAlnum(32) : taggedRandom(bucketOfTag(id)!), plan: "pro", referenceId: id, stripeCustomerId: customer, stripeSubscriptionId: sub, status: "active", seats: 1 });
    return {
      id, owner, user, customer, sub,
      seats: async () => [(await on(at(id), `SELECT "seats" FROM "subscription" WHERE "referenceId" = ?`, id))[0]?.seats, stripeApi.quantity(sub)],
      name: async () => [(await on(at(id), `SELECT "name" FROM "organization" WHERE "id" = ?`, id))[0]?.name, stripeApi.customers.get(customer)!.name],
      members: async () => (await on(at(id), `SELECT "userId" FROM "member" WHERE "organizationId" = ?`, id)).map((r) => r.userId),
      seatSync: [`stripe GET /v1/subscriptions/${sub}`, `stripe POST /v1/subscriptions/${sub}`],
      invite: async () => {
        const inv = await req("/organization/invite-member", owner.token, { email: user.email, role: "member", organizationId: id });
        expect(inv.status, inv.text).toBe(200);
        return inv.json.id as string;
      },
    };
  }
  const update = (w: Awaited<ReturnType<typeof world>>) => req("/organization/update", w.owner.token, { organizationId: w.id, data: { name: "After" } });
  const remove = (w: Awaited<ReturnType<typeof world>>) => req("/organization/delete", w.owner.token, { organizationId: w.id });

  it("afterAcceptInvitation and afterRemoveMember: the registration, the app's hooks, then Stripe's seats, each once", async () => {
    const w = await world();
    const invitationId = await w.invite();
    const accepted = await req("/organization/accept-invitation", w.user.token, { invitationId });
    expect(accepted.status, accepted.text).toBe(200);
    expect(accepted.ran).toEqual([...registered(3), "app beforeAcceptInvitation", "app afterAcceptInvitation", ...w.seatSync]);
    expect(await w.seats()).toEqual([2, 2]);

    const removed = await req("/organization/remove-member", w.owner.token, { memberIdOrEmail: accepted.json.member.id, organizationId: w.id });
    expect(removed.status, removed.text).toBe(200);
    expect(removed.ran).toEqual(["app afterRemoveMember", ...w.seatSync]);
    expect(await w.seats()).toEqual([1, 1]);
  });

  it("a member's open invitation is not accepted (#596): Better Auth's own refusal, before any hook, and it stays pending", async () => {
    const w = await world();
    const members = [w.owner.id, w.user.id].sort();
    const [invitationId, other] = [await w.invite(), await world()];
    expect(await auth.api("addMember", { body: { userId: w.user.id, organizationId: w.id, role: "member" } }, env as never)).toMatchObject({ ok: true });
    const again = await req("/organization/invite-member", w.owner.token, { email: w.user.email, role: "member", organizationId: w.id });
    const accept = () => req("/organization/accept-invitation", w.user.token, { invitationId });
    orgFail.at = "beforeAcceptInvitation"; // the app's hook would refuse it too: it is not asked
    const refused = await accept();
    expect([refused.status, refused.json, refused.ran]).toEqual([400, again.json, []]);
    expect(refused.json.code).toBe("USER_IS_ALREADY_A_MEMBER_OF_THIS_ORGANIZATION");
    orgLog.length = 0;
    expect(await auth.api("acceptInvitation", { body: { invitationId }, headers: [["authorization", `Bearer ${w.user.token}`]] }, env as never)).toMatchObject({ ok: false, error: { status: 400, code: refused.json.code } });
    expect(orgLog).toEqual([]);
    orgFail.at = undefined;
    const status = async () => (await on(at(w.id), `SELECT "status" FROM "invitation" WHERE "id" = ?`, invitationId))[0]!.status;
    expect([await status(), (await w.members()).sort(), await w.seats()]).toEqual(["pending", members, [2, 2]]);

    // Of another organization: not a member there. Removed from this one: the same invitation is good again.
    const elsewhere = await req("/organization/invite-member", other.owner.token, { email: w.user.email, role: "member", organizationId: other.id });
    expect((await req("/organization/accept-invitation", w.user.token, { invitationId: elsewhere.json.id })).status).toBe(200);
    expect((await req("/organization/remove-member", w.owner.token, { memberIdOrEmail: w.user.email, organizationId: w.id })).status).toBe(200);
    const accepted = await accept();
    // Still registered with their home, from the moments before.
    expect([accepted.status, accepted.ran]).toEqual([200, ["app beforeAcceptInvitation", "app afterAcceptInvitation", ...w.seatSync]]);
    expect([await status(), (await w.members()).sort()]).toEqual(["accepted", members]);
  });

  it("two open invitations accepted at once make one member (#596)", async () => {
    const w = await world();
    const first = await w.invite();
    const second = N === 1 ? randomAlnum(32) : taggedRandom(bucketOfTag(w.id)!);
    // Better Auth's invite refuses a second open one: from before that rule, or an import.
    const [row] = await on(at(w.id), `SELECT * FROM "invitation" WHERE "id" = ?`, first);
    const columns = Object.keys(row!);
    await on(at(w.id), `INSERT INTO "invitation" (${columns.map((c) => `"${c}"`).join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`, ...columns.map((c) => (c === "id" ? second : row![c]!)));
    const both = await Promise.all([first, second].map((invitationId) => req("/organization/accept-invitation", w.user.token, { invitationId })));
    expect(both.map((r) => [r.status, r.json.code]).sort()).toEqual([[200, undefined], [400, "USER_IS_ALREADY_A_MEMBER_OF_THIS_ORGANIZATION"]]);
    expect((await w.members()).sort()).toEqual([w.owner.id, w.user.id].sort());
  });

  it("afterAddMember (the server-only addMember): the app's hooks, then Stripe's seats", async () => {
    const w = await world();
    orgLog.length = 0;
    expect(await auth.api("addMember", { body: { userId: w.user.id, organizationId: w.id, role: "member" } }, env as never)).toMatchObject({ ok: true });
    // `auth.api` runs it on the organization's shard (#604), which registers the user before the app's hook, as over HTTP.
    expect(orgLog).toEqual([...registered(3), "app beforeAddMember", "app afterAddMember", ...w.seatSync]);
    expect(await w.seats()).toEqual([2, 2]);
  });

  it("afterUpdateOrganization: the app's hook, then the customer's name", async () => {
    const w = await world();
    const r = await update(w);
    expect(r.status, r.text).toBe(200);
    expect(r.ran).toEqual(["app afterUpdateOrganization", `stripe GET /v1/customers/${w.customer}`, `stripe POST /v1/customers/${w.customer}`]);
    expect(await w.name()).toEqual(["After", "After"]);
  });

  it("beforeDeleteOrganization: the app's hook, then Stripe's, which refuses an active subscription", async () => {
    const w = await world();
    const refused = await remove(w);
    expect(refused.ran).toEqual(["app beforeDeleteOrganization", "stripe GET /v1/subscriptions"]);
    expect([refused.status, refused.json.code]).toEqual([400, "ORGANIZATION_HAS_ACTIVE_SUBSCRIPTION"]);
    expect(await w.name()).toEqual(["Before", "Before"]);
    stripeApi.subscription({ id: w.sub, customer: w.customer, priceId: PRICE_SEAT, status: "canceled" });
    const deleted = await remove(w);
    expect(deleted.status, deleted.text).toBe(200);
    expect(await w.name()).toEqual([undefined, "Before"]);
  });

  describe("an error in one, as Better Auth has it", () => {
    it("the app's before hook: nothing is written and Stripe is not asked", async () => {
      const w = await world();
      orgFail.at = "beforeDeleteOrganization";
      const r = await remove(w);
      expect(r.status).toBe(500);
      expect(r.ran).toEqual(["app beforeDeleteOrganization"]);
      expect(await w.name()).toEqual(["Before", "Before"]);
    });

    it("the app's after hook: the request fails, the write stands and Stripe is not asked", async () => {
      const w = await world();
      orgFail.at = "afterUpdateOrganization";
      const r = await update(w);
      expect(r.status).toBe(500);
      expect(r.ran).toEqual(["app afterUpdateOrganization"]);
      expect(await w.name()).toEqual(["After", "Before"]);
    });

    it("Stripe's after hook: logged by the plugin, the request succeeds; its before hook stops the delete", async () => {
      const w = await world();
      orgFail.at = "stripe";
      const updated = await update(w);
      expect(updated.status, updated.text).toBe(200);
      expect(updated.ran).toEqual(["app afterUpdateOrganization", `stripe GET /v1/customers/${w.customer}`]);
      expect(await w.name()).toEqual(["After", "Before"]);
      const deleted = await remove(w);
      expect(deleted.status).toBe(500);
      expect(deleted.ran).toEqual(["app beforeDeleteOrganization", "stripe GET /v1/subscriptions"]);
      expect(await w.name()).toEqual(["After", "Before"]);
    });

    // Only Auth shards register.
    if (N > 1) it("the registration: no hook of the app or of Stripe runs, and the invitation stays pending", async () => {
      const w = await world();
      const invitationId = await w.invite();
      orgFail.at = "refAdd";
      const r = await req("/organization/accept-invitation", w.user.token, { invitationId });
      expect(r.status).toBe(503);
      expect(new Set(r.ran)).toEqual(new Set(registered(3)));
      expect(await w.members()).toEqual([w.owner.id]);
      expect(await on(at(w.id), `SELECT "status" FROM "invitation" WHERE "id" = ?`, invitationId)).toEqual([{ status: "pending" }]);
      orgFail.at = undefined;
      expect((await req("/organization/accept-invitation", w.user.token, { invitationId })).status).toBe(200);
      expect(await w.seats()).toEqual([2, 2]);
    });
  });

  // At N = 1 the Stripe plugin sets its hooks on the app's plugin (upstream).
  if (N > 1) it("the app's own organization plugin keeps the app's hooks once a shard has started", async () => {
    // The sign-up starts a shard: every plugin's `init` (Stripe's sets its hooks) has run before it answers.
    const owner = await signUp(0);
    const org = await req("/organization/create", owner.token, { name: "Synthetic", slug: `org-stripe-${rnd()}` });
    const { now, given } = appOrgHooks();
    expect(now === given, "the app's organizationHooks were replaced").toBe(true);
    expect(org.status, org.text).toBe(200);
  });
});
