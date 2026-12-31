/**
 * #235 slice 6 (docs/design/auth-commands.md §10): an organization's Stripe subscription, from the plugin's own checkout
 * and signed webhooks to a trigger in the organization's shard, on the real Auth and Shard objects. What the journal's
 * triggers write for each statement is `test/codegen.test.ts`'s; which rows a snapshot carries, the runtime's
 * `replication.test.ts`'s.
 */
import { env, evictDurableObject, runInDurableObject, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { bucketOfTag, importPlaceKey, shardOf, taggedRandom } from "../../src/routing.ts";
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

  it("a subscription given to another organization, or to a user: the first one's shard sees it leave, never the other's row", async () => {
    const [a, b] = [await world(), await world()];
    const home = authAt(homeOf(a.org));
    const send = async (id: string, op: string, ...datas: Array<Record<string, unknown>>) => {
      const batch = datas.map((data) => ({ id: rnd(), model: "subscription", op, where: op === "create" ? [] : [{ field: "id", value: id }], data, createdAt: Date.now() }));
      const answers = await home.applyCommands("global:main", batch as never);
      expect(answers, JSON.stringify(answers)).toEqual(batch.map((c) => expect.objectContaining({ id: c.id, ok: true })));
    };
    for (const to of [b.org, a.user]) {
      const id = N === 1 ? rnd() : taggedRandom(bucketOfTag(a.org)!);
      await send(id, "create", { id, plan: "pro", referenceId: a.org, status: "active", stripeSubscriptionId: `sub_${rnd()}` });
      const before = await until(() => log(a.org), (l) => l.at(-1)?.[0] === "insert", 15_000);
      await send(id, "update", { status: "past_due" }, { referenceId: to });
      expect(await changes(a.org, before.length + 1)).toEqual([...before, ["delete", "active", null, null]]);
      expect(await copies(a.org)).toEqual([]);
    }
    expect(await until(() => copies(b.org), (r) => r.length > 0, 15_000)).toEqual([expect.objectContaining({ referenceId: b.org, status: "past_due" })]);
  });

  /** The boot of a version without these triggers, then this one's: what is written between them is in no journal. */
  async function away(home: DurableObjectStub & AuthRpc, triggers: string, run: () => Promise<unknown>) {
    await until(() => (home as ReturnType<typeof authAt>).replicaStatus(), (s) => s.journal === 0, 15_000);
    await runInDurableObject(home, (_i, s) => {
      const names = s.storage.sql.exec(`SELECT name FROM sqlite_master WHERE type = 'trigger' AND name GLOB '_ember_replica_journal_*'`).toArray().map((r) => String(r.name)).filter((n) => new RegExp(triggers).test(n));
      expect(names.length).toBeGreaterThan(2);
      for (const n of names) s.storage.sql.exec(`DROP TRIGGER "${n}"`);
    });
    await run();
    await evictDurableObject(home);
  }

  it("a version from before subscriptions, for a while: what it wrote reaches the shards", async () => {
    const w = await world();
    const home = authAt(homeOf(w.org));
    const named = () => inShard(w.org, `SELECT "name" FROM "auth:organization"`);
    await until(named, (r) => r[0]?.name === "Synthetic", 15_000);
    // It drops every trigger it knows, and leaves the subscriptions' and the organization's BEFORE DELETE.
    await away(home, "_(organization|member|invitation|team|teamMember|user)_(ins|upd|del)$|_team_bdel$", () => call("/organization/update", w.token, { organizationId: w.org, data: { name: "Renamed" } }));
    await home.replicaStatus();
    expect(await until(named, (r) => r[0]?.name === "Renamed", 15_000)).toEqual([{ name: "Renamed" }]);
  });

  it("an organization deleted while the subscriptions were off: its shard loses them when they are on again", async () => {
    const w = await world();
    const sub = await checkout(w.token, { customerType: "organization", referenceId: w.org });
    await sub.ended();
    await until(() => copies(w.org), (r) => r[0]?.status === "canceled", 15_000);
    const home = authAt(homeOf(w.org));
    await away(home, "_subscription_|_organization_bdel$", () => call("/organization/delete", w.token, { organizationId: w.org }));
    await home.replicaStatus();
    expect(await until(() => copies(w.org), (r) => r.length === 0, 15_000)).toEqual([]);
  });

  it("an import refuses a user and an organization of one id, in one call or against the rows there", async () => {
    const home = authAt(0);
    const user = (id: string) => ({ id, name: "Imported", email: `subs-${rnd()}@example.test`, emailVerified: true, createdAt: Date.now(), updatedAt: Date.now() });
    const organization = (id: string) => ({ id, name: "Imported", slug: `subs-${rnd()}`, createdAt: Date.now() });
    const [both, first, other] = [rnd(), rnd(), rnd()];
    const refused = (id: string) => ({ ok: false, error: expect.stringMatching(new RegExp(`a user and an organization would both have the id "${id}".*another id`)) });
    expect(await home.importAuthTables({ tables: { user: [user(both), user(rnd())], organization: [organization(both)] } })).toEqual(refused(both));
    expect(await runInDurableObject(home, (_i, s) => s.storage.sql.exec(`SELECT 1 FROM "user" WHERE "id" = ?`, both).toArray())).toEqual([]);
    const rows = { user: [user(first)], organization: [organization(other)] };
    expect(await home.importAuthTables({ tables: rows })).toMatchObject({ ok: true, imported: { user: 1, organization: 1 } });
    expect(await home.importAuthTables({ tables: { organization: [organization(first)] } })).toEqual(refused(first));
    expect(await home.importAuthTables({ tables: { user: [user(other)] } })).toEqual(refused(other));
    // Rows already there are skipped as ever.
    expect(await home.importAuthTables({ tables: rows })).toMatchObject({ ok: true, skipped: 2 });
    // An organization with that id already, which is another one (#1145).
    const others = { organization: [{ ...organization(other), createdAt: 1 }] };
    expect(await home.importAuthTables({ tables: others })).toEqual({ ok: false, error: expect.stringContaining(`the organization ids "${other}" belong to other rows here`) });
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
