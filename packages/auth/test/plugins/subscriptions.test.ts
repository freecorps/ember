/**
 * #235 slice 6 (docs/design/auth-commands.md §10): an organization's Stripe subscription, from the plugin's own checkout
 * and signed webhooks to a trigger in the organization's shard, on the real Auth and Shard objects. What the journal's
 * triggers write for each statement is `test/codegen.test.ts`'s; which rows a snapshot carries, the runtime's
 * `replication.test.ts`'s.
 */
import { env, runInDurableObject, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { importPlaceKey, shardOf } from "../../src/routing.ts";
import type { AuthRpc } from "../../src/worker.ts";
import { PRICE_PRO, stripeClient } from "./auth.config.ts";
import { stripeApi } from "./fakes.ts";
import { ORIGIN, password, rnd, until } from "./helpers.ts";
import { SUBS_PLACE_KEY, SUBS_SECRET, SUBS_SHARDS, subsFour, subsOne } from "./subscriptions-world.ts";

type Change = [operation: string, was: string | null, is: string | null, ending: boolean | null];

describe.each([1, SUBS_SHARDS])("N = %i", (N) => {
  const auth = N === 1 ? subsOne : subsFour;
  const ns = N === 1 ? env.AUTH_SUBS_ONE : env.AUTH_SUBS_FOUR;
  const homeOf = (id: string) => (N === 1 ? 0 : shardOf(id, N));
  const authAt = (k: number) => ns.get(ns.idFromName(k === 0 ? "auth" : `auth:${k}`)) as unknown as DurableObjectStub & AuthRpc & { replicaResync(shard: string | null): Promise<{ ok: boolean }>; replicaStatus(): Promise<{ journal: number; targets: Array<{ target: string }> }> };
  const inShard = (org: string, q: string) => runInDurableObject(env.SHARD.get(env.SHARD.idFromName(`org:${org}`)), (_i, s) => s.storage.sql.exec(q).toArray());
  const seen = async (org: string) => {
    const res = await SELF.fetch(`${ORIGIN}/api/query`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ fn: "app:subscriptions", args: {}, shard: `org:${org}` }) });
    const body = (await res.json()) as { value?: { rows: Array<Record<string, unknown>>; log: Change[] } };
    if (!body.value) throw new Error(JSON.stringify(body));
    return body.value;
  };
  const copies = async (org: string) => (await seen(org)).rows;
  const log = async (org: string) => (await seen(org)).log;
  const changes = async (org: string, n: number) => {
    const all = await until(() => log(org), (l) => l.length >= n, 15_000);
    expect(all).toHaveLength(n);
    return all;
  };

  /** An email whose sign-up is homed on Auth shard `k`. */
  async function emailAt(k: number): Promise<string> {
    if (N === 1) return `subs-${rnd()}@example.test`;
    const key = await importPlaceKey(SUBS_PLACE_KEY);
    for (;;) {
      const email = `subs-${rnd()}@example.test`;
      const v = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`email:${email}`)));
      if ((((v[0]! << 8) | v[1]!) % 4096) % N === k) return email;
    }
  }
  async function call(path: string, token: string | null, body: unknown) {
    const res = (await auth.fetch(new Request(`${ORIGIN}/api/auth${path}`, { method: "POST", headers: { "content-type": "application/json", origin: ORIGIN, ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) }), env as never))!;
    const text = await res.text();
    expect(res.status, `${path}: ${text}`).toBe(200);
    return JSON.parse(text) as any;
  }
  async function webhook(type: string, object: unknown) {
    const payload = JSON.stringify({ id: `evt_${rnd()}`, object: "event", type, api_version: "2025-01-01", created: Math.floor(Date.now() / 1000), data: { object }, livemode: false, pending_webhooks: 0, request: null });
    const signature = await stripeClient.webhooks.generateTestHeaderStringAsync({ payload, secret: SUBS_SECRET });
    const res = (await auth.fetch(new Request(`${ORIGIN}/api/auth/stripe/webhook`, { method: "POST", headers: { "stripe-signature": signature, "content-type": "application/json" }, body: payload }), env as never))!;
    expect(res.status, await res.clone().text()).toBe(200);
  }
  /** A signed-up user and an organization of theirs: at N = 4, on Auth shard 3. */
  async function world() {
    const u = await call("/sign-up/email", null, { email: await emailAt(3), password, name: "Synthetic" });
    const org = await call("/organization/create", u.token, { name: "Synthetic", slug: `subs-${rnd()}` });
    if (N > 1) expect([homeOf(u.user.id), homeOf(org.id)]).toEqual([3, 3]);
    return { user: u.user.id as string, token: u.token as string, org: org.id as string };
  }
  /** The plugin's checkout, finished: Stripe's own subscription, and how to send what becomes of it. */
  async function checkout(token: string, body: Record<string, unknown>) {
    await call("/subscription/upgrade", token, { plan: "pro", successUrl: "/ok", cancelUrl: "/no", ...body });
    const session = stripeApi.checkouts.at(-1)!;
    const metadata = { subscriptionId: session.metadata.subscriptionId! };
    const id = `sub_${rnd()}`;
    const stripeRow = (o: { status: string; cancelAtPeriodEnd?: boolean }) => stripeApi.subscription({ id, customer: session.customer!, priceId: PRICE_PRO, metadata, ...o });
    stripeRow({ status: "active" });
    await webhook("checkout.session.completed", { id: session.id, object: "checkout.session", mode: "subscription", customer: session.customer, subscription: id, client_reference_id: session.client_reference_id, metadata: session.metadata });
    return { id, row: metadata.subscriptionId, customer: session.customer!, updated: (o: { status: string; cancelAtPeriodEnd?: boolean }) => webhook("customer.subscription.updated", stripeRow(o)), ended: () => webhook("customer.subscription.deleted", stripeRow({ status: "canceled" })) };
  }

  it("a subscription update fires the trigger in the organization's shard", async () => {
    const w = await world();
    const sub = await checkout(w.token, { customerType: "organization", referenceId: w.org });
    const active = await until(() => log(w.org), (l) => l.at(-1)?.[2] === "active", 15_000);
    // The row is created before the checkout and activated after it; two quick writes may arrive as one.
    expect(active[0]![0]).toBe("insert");
    expect(active.at(-1)![2]).toBe("active");
    await sub.updated({ status: "active", cancelAtPeriodEnd: true });
    expect((await changes(w.org, active.length + 1)).at(-1)).toEqual(["update", "active", "active", true]);
    await sub.updated({ status: "past_due" });
    expect((await changes(w.org, active.length + 2)).at(-1)).toEqual(["update", "active", "past_due", false]);
    // One row, with the Stripe ids (contracts.md names them).
    expect(await copies(w.org)).toEqual([expect.objectContaining({ id: sub.row, referenceId: w.org, plan: "pro", status: "past_due", stripeCustomerId: sub.customer, stripeSubscriptionId: sub.id })]);

    // A resync brings back a row the shard lost, and nothing else changes.
    await inShard(w.org, `DELETE FROM "auth:subscription"`);
    expect(await authAt(homeOf(w.org)).replicaResync(`org:${w.org}`)).toMatchObject({ ok: true });
    expect(await until(() => copies(w.org), (r) => r.length > 0, 15_000)).toEqual([expect.objectContaining({ id: sub.row, status: "past_due" })]);

    // Ended, and its organization deleted: Better Auth keeps the row, the shard does not.
    await sub.ended();
    await until(() => copies(w.org), (r) => r[0]?.status === "canceled", 15_000);
    await call("/organization/delete", w.token, { organizationId: w.org });
    expect(await until(() => copies(w.org), (r) => r.length === 0, 15_000)).toEqual([]);
    expect((await log(w.org)).at(-1)).toEqual(["delete", "canceled", null, null]);
    expect(await runInDurableObject(authAt(homeOf(w.org)), (_i, s) => s.storage.sql.exec(`SELECT "status" FROM "subscription" WHERE "id" = ?`, sub.row).toArray())).toEqual([{ status: "canceled" }]);
  });

  it("a user's subscription reaches no shard", async () => {
    const w = await world();
    const sub = await checkout(w.token, {});
    await sub.updated({ status: "past_due" });
    const home = authAt(homeOf(w.user));
    expect(await runInDurableObject(home, (_i, s) => s.storage.sql.exec(`SELECT "referenceId", "status" FROM "subscription" WHERE "id" = ?`, sub.row).toArray())).toEqual([{ referenceId: w.user, status: "past_due" }]);
    await until(() => home.replicaStatus(), (s) => s.journal === 0 && s.targets.some((t) => t.target === `org:${w.org}`), 15_000);
    expect((await home.replicaStatus()).targets.map((t) => t.target)).not.toContain(`org:${w.user}`);
    expect(await copies(w.org)).toEqual([]);
  });

  // At N = 4 on shard 0, where rows with ids from elsewhere live (`placement.ts`).
  it("a subscription imported before its organization arrives with it", async () => {
    const org = rnd();
    const home = authAt(0);
    const row = { id: rnd(), plan: "pro", referenceId: org, status: "active", stripeCustomerId: `cus_${rnd()}`, stripeSubscriptionId: `sub_${rnd()}` };
    expect(await home.importAuthTables({ tables: { subscription: [row] } })).toMatchObject({ ok: true, imported: { subscription: 1 } });
    await until(() => home.replicaStatus(), (s) => s.journal === 0, 15_000);
    expect((await home.replicaStatus()).targets.map((t) => t.target)).not.toContain(`org:${org}`);
    expect(await home.importAuthTables({ tables: { organization: [{ id: org, name: "Imported", slug: `subs-${rnd()}`, createdAt: Date.now() }] } })).toMatchObject({ ok: true });
    expect(await changes(org, 1)).toEqual([["insert", null, "active", false]]);
    expect(await copies(org)).toEqual([expect.objectContaining({ id: row.id, referenceId: org })]);
  });
});
