/**
 * #217 c2 (docs/design/auth-sharding.md §5.1–§5.3, §18 c2 row): the uniqueness directory's protocol over N in-process
 * Auth shards on `node:sqlite` (`directory-harness.ts`), each a real `betterAuth` with c1's placement and c2's
 * directory, through a transport that loses, duplicates, delays and crashes RPCs. U1 and U2 are asserted after every
 * delivered RPC, every request and every alarm round.
 *
 * - every Better Auth flow that creates a unique key, two racers per key: sign-up (email, username), the admin's
 *   create-user, organization create (slug), and, for the kinds whose flows reserve with c3b (phone, account, passkey,
 *   wallet, SSO provider and domain, Stripe customer and subscription), the adapter's own create or update in a
 *   reservation scope, as the import runs them;
 * - a commit without its own grant is refused by the trigger (and a seeded copy of the trigger without its grant check
 *   lets it through);
 * - a profile update leaves the binding alone; a key change and a delete release the entry;
 * - the confirm sets the owner; a re-send keeps `sentAt`;
 * - loss, duplicate, lost answers, delay, abort and a crash between grant and commit;
 * - `AUTH_BUSY` when D does not answer; the daily audit.
 */
import { APIError } from "better-auth/api";
import { afterEach, describe, expect, it, vi } from "vitest";
import { importPlaceKey, place } from "../../src/routing.ts";
import { ownerOf } from "../../src/shards/directory.ts";
import { cluster, Crashed, homeOtherThan, KEY, sleep, type Cluster, type Shard } from "./directory-harness.ts";

const PASSWORD = "password-1234";
const now = () => new Date();

/** A user on shard `i` (its email unique to the test), for the rows that need an owner there. */
async function userOn(c: Cluster, i: number, tag: string): Promise<string> {
  // A user lives on the shard it signs up on; any shard may be its email's directory shard.
  const r = await c.call(i, "signUpEmail", { body: { email: `owner-${tag}@example.com`, password: PASSWORD, name: tag } });
  return r.user.id as string;
}

const ctxOf = async (s: Shard) => (await s.auth.$context) as unknown as {
  adapter: {
    create(o: { model: string; data: Record<string, unknown>; forceAllowId?: boolean }): Promise<Record<string, unknown>>;
    update(o: { model: string; where: Array<{ field: string; value: unknown }>; update: Record<string, unknown> }): Promise<Record<string, unknown> | null>;
    delete(o: { model: string; where: Array<{ field: string; value: unknown }> }): Promise<void>;
  };
};

/**
 * One creator per directory kind: the Better Auth flow that writes it where c2 reserves it (§4.2's pre-reservation of
 * the body's keys), else the adapter's write in a reservation scope (the import's path; c3b reserves these flows').
 */
type Creator = { kind: string; key: (tag: string) => string; setup?: (c: Cluster, i: number, tag: string) => Promise<string>; create: (c: Cluster, i: number, key: string, owner: string) => Promise<unknown> };
const adapterCreate = (model: string, kind: string, data: (key: string, owner: string) => Record<string, unknown>) => (c: Cluster, i: number, key: string, owner: string) =>
  c.inRequest(i, [{ kind, key }], async (s) => (await ctxOf(s)).adapter.create({ model, data: data(key, owner) }));

const CREATORS: Creator[] = [
  { kind: "email", key: (t) => `racer-${t}@example.com`, create: (c, i, key) => c.call(i, "signUpEmail", { body: { email: key, password: PASSWORD, name: "Racer" } }) },
  {
    kind: "username",
    key: (t) => `racer_${t}`,
    create: (c, i, key) => c.call(i, "signUpEmail", { body: { email: `${key}-${i}-${Math.random().toString(36).slice(2)}@example.com`, username: key, password: PASSWORD, name: "Racer" } }),
  },
  { kind: "email", key: (t) => `admin-${t}@example.com`, create: (c, i, key) => c.call(i, "createUser", { body: { email: key, password: PASSWORD, name: "Created" } }) },
  {
    kind: "slug",
    key: (t) => `org-${t}`,
    setup: (c, i, t) => userOn(c, i, `slug-${t}-${i}`),
    create: (c, i, key, owner) => c.call(i, "createOrganization", { body: { name: key, slug: key, userId: owner } }),
  },
  {
    kind: "phone",
    key: (t) => `+1555${String([...t].reduce((h, ch) => (h * 31 + ch.charCodeAt(0)) % 10_000_000, 7)).padStart(7, "0")}`,
    create: (c, i, key) => {
      const email = `phone-${i}-${Math.random().toString(36).slice(2)}@example.com`;
      return c.inRequest(i, [{ kind: "email", key: email }, { kind: "phone", key }], async (s) =>
        (await ctxOf(s)).adapter.create({ model: "user", data: { email, name: "Phone", emailVerified: false, phoneNumber: key, phoneNumberVerified: false, createdAt: now(), updatedAt: now() } }),
      );
    },
  },
  {
    kind: "account",
    key: (t) => `github\u001f${t}`,
    setup: (c, i, t) => userOn(c, i, `acct-${t}-${i}`),
    create: adapterCreate("account", "account", (key, owner) => ({ providerId: "github", accountId: key.split("\u001f")[1], userId: owner, createdAt: now(), updatedAt: now() })),
  },
  {
    kind: "passkey",
    key: (t) => `cred-${t}`,
    setup: (c, i, t) => userOn(c, i, `pk-${t}-${i}`),
    create: adapterCreate("passkey", "passkey", (key, owner) => ({ name: "key", publicKey: "pk", userId: owner, credentialID: key, counter: 0, deviceType: "singleDevice", backedUp: false, createdAt: now() })),
  },
  {
    kind: "wallet",
    // The address alone, owned by the user (#406, D-100).
    key: (t) => `0x${t.padStart(40, "0").slice(-40)}`,
    setup: (c, i, t) => userOn(c, i, `w-${t}-${i}`),
    create: adapterCreate("walletAddress", "wallet", (key, owner) => ({ userId: owner, address: key, chainId: 1, isPrimary: true, createdAt: now() })),
  },
  {
    kind: "ssoProvider",
    key: (t) => `sso-${t}`,
    setup: (c, i, t) => userOn(c, i, `sso-${t}-${i}`),
    create: (c, i, key, owner) => {
      const domain = `${key}-${i}-${Math.random().toString(36).slice(2)}.example`;
      return c.inRequest(i, [{ kind: "ssoProvider", key }], async (s) => {
        // An SSO provider names its user (§6.2, #217 c5a1): registered with the user's home first, as the router would.
        await s.refs.register(owner);
        return (await ctxOf(s)).adapter.create({ model: "ssoProvider", data: { issuer: "https://idp.example", userId: owner, providerId: key, domain } });
      });
    },
  },
  {
    kind: "stripeCustomer",
    key: (t) => `cus_${t}`,
    setup: (c, i, t) => userOn(c, i, `cus-${t}-${i}`),
    // An update sets this key: the commit trigger's update half.
    create: (c, i, key, owner) =>
      c.inRequest(i, [{ kind: "stripeCustomer", key }], async (s) => (await ctxOf(s)).adapter.update({ model: "user", where: [{ field: "id", value: owner }], update: { stripeCustomerId: key } })),
  },
  {
    kind: "stripeSubscription",
    key: (t) => `sub_${t}`,
    setup: (c, i, t) => userOn(c, i, `sub-${t}-${i}`),
    create: adapterCreate("subscription", "stripeSubscription", (key, owner) => ({ plan: "pro", referenceId: owner, stripeSubscriptionId: key, status: "active" })),
  },
];

/** The entries and grants a key left behind once the queues and checks have run. */
function leftovers(c: Cluster, kind: string, key: string) {
  return {
    entries: c.shards.flatMap((s) => s.store.peek(`SELECT * FROM "_ember_auth_dir" WHERE "kind" = ? AND "key" = ?`, kind, key)),
    unusedGrants: c.shards.flatMap((s) => s.store.peek(`SELECT * FROM "_ember_auth_req_grants" WHERE "kind" = ? AND "key" = ? AND "state" = 'g'`, kind, key)),
    queued: c.shards.flatMap((s) => s.store.peek(`SELECT * FROM "_ember_auth_queue"`)),
  };
}

/** The row holding `key` for `kind`, on whichever shard holds it: its shard, its id, and its owner (its id, a wallet's user, #406). */
function holder(c: Cluster, kind: string, key: string) {
  const spec = c.keys.filter((k) => k.kind === kind);
  for (const s of c.shards)
    for (const k of spec)
      for (const row of s.store.peek(`SELECT * FROM "${k.table}"`)) if (k.columns.map((col) => String(row[col])).join("\u001f") === key) return { shard: s.self, id: String(row.id), owner: ownerOf(k, row) };
  return null;
}

afterEach(() => vi.restoreAllMocks());

// Side by side: each has a cluster of its own, and nearly all of its time is the loser's waits of 200 and 800 ms.
describe.concurrent("two racers per key, every kind (U1 and U2 after each step)", () => {
  for (const cr of CREATORS) {
    it(`${cr.kind} (${cr.create.toString().includes("call(i, \"") ? cr.create.toString().match(/call\(i, "(\w+)"/)![1] : "adapter"})`, async () => {
      const c = await cluster(4);
      let round = 0;
      for (const pair of ["colocated-vs-remote", "remote-vs-remote", "same-home"] as const) {
        const tag = `${cr.kind}${round++}x${Math.random().toString(36).slice(2, 8)}`;
        const key = cr.key(tag);
        const d = await c.dirOf(cr.kind, key);
        const other = homeOtherThan(4, d);
        const [a, b] = pair === "colocated-vs-remote" ? [d, other] : pair === "remote-vs-remote" ? [other, homeOtherThan(4, d, [other])] : [other, other];
        const owners = [cr.setup ? await cr.setup(c, a, tag + "a") : "", cr.setup ? await cr.setup(c, b, tag + "b") : ""];
        const results = await Promise.allSettled([cr.create(c, a, key, owners[0]!), cr.create(c, b, key, owners[1]!)]);
        const won = results.filter((r) => r.status === "fulfilled");
        expect(won.length, `${pair}: ${results.map((r) => (r.status === "rejected" ? String(r.reason?.body?.code ?? r.reason) : "ok")).join(" / ")}`).toBe(1);
        const lost = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
        expect(lost.reason).toBeInstanceOf(APIError);
        expect(lost.reason.status).not.toBe("SERVICE_UNAVAILABLE");
        await c.alarms({ rounds: 2 });
        const h = holder(c, cr.kind, key)!;
        expect(h.shard).toBe(results[0]!.status === "fulfilled" ? a : b);
        const left = leftovers(c, cr.kind, key);
        // The confirm set the owner: one active entry, naming the committed row.
        expect(left.entries.map((e) => [e.home, e.state, e.owner])).toEqual([[h.shard, 2, h.owner]]);
        expect(left.unusedGrants).toEqual([]);
        expect(left.queued).toEqual([]);
        // Every other key the racers reserved settled too (the phone creator's email, the SSO creators' other key):
        // no pending entry and no unused grant anywhere.
        expect(c.shards.flatMap((s) => s.store.peek(`SELECT "kind", "key" FROM "_ember_auth_dir" WHERE "state" = 1`))).toEqual([]);
        expect(c.shards.flatMap((s) => s.store.peek(`SELECT "kind", "key" FROM "_ember_auth_req_grants" WHERE "state" = 'g'`))).toEqual([]);
      }
    });
  }
});

it("a key whose bucket is the last one: a user of it on every shard; no cluster of a number that is no power of two (#473)", async () => {
  const email = "last-1416@example.com";
  expect(await place(await importPlaceKey(KEY), `email:${email}`)).toBe(4095);
  for (const i of [0, 1, 2, 3]) expect(await (await cluster(4)).call(i, "signUpEmail", { body: { email, password: PASSWORD, name: "Last" } })).toMatchObject({ user: { email } });
  // Of three, shards 1 and 2 would have the buckets 4096 and 4097 for it, which do not exist.
  await expect(cluster(3)).rejects.toThrow("a power of two");
});

/** The commit trigger's refusals (§5.1): no binding, a fenced or used grant, another row's binding; then a commit under its own grant. */
async function triggerRefusals(c: Cluster): Promise<void> {
  const email = "raw@example.com";
  const d = await c.dirOf("email", email);
  const h = c.shards[homeOtherThan(2, d)]!;
  const insert = (id: string) => h.store.sql.exec(`INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt") VALUES (?, 'x', ?, 0, 0, 0)`, id, email);
  expect(() => insert("u1")).toThrow(/AuthDirectory: email set without a grant of its own request/);
  for (const state of ["f", "u"]) {
    h.store.sql.exec(`DELETE FROM "_ember_auth_bindings"`);
    h.store.sql.exec(`INSERT OR REPLACE INTO "_ember_auth_req_grants" VALUES ('r1', 'email', ?, ?, 0)`, email, state);
    h.store.sql.exec(`INSERT INTO "_ember_auth_bindings" VALUES ('email', ?, 'u1', 'r1', ?)`, email, d);
    expect(() => insert("u1"), `a grant in state ${state}`).toThrow(/AuthDirectory/);
  }
  h.store.sql.exec(`UPDATE "_ember_auth_req_grants" SET "state" = 'g'`);
  expect(() => insert("u2"), "another row's binding").toThrow(/AuthDirectory/);
  insert("u1");
  expect(h.store.peek(`SELECT "state" FROM "_ember_auth_req_grants" WHERE "req" = 'r1'`)).toEqual([{ state: "u" }]);
}

describe("the commit triggers", () => {
  it("refuse a key written without a grant of its own request, and accept it under one", async () => {
    await triggerRefusals(await cluster(2));
  });

  it("seeded in the code: the trigger without its grant check is caught", async () => {
    const seeded = await cluster(2, { mutateTrigger: (stmt) => stmt.replaceAll(`g."state" = 'g'`, "1") });
    await expect(triggerRefusals(seeded)).rejects.toThrow(/a grant in state f/);
  });

  it("an anonymous user's generated email is reserved like any email (D-75): co-located or remote, and the trigger refuses it unbound", async () => {
    const c = await cluster(4);
    const seen = { colocated: 0, remote: 0 };
    for (let i = 0; i < 4 || !seen.colocated || !seen.remote; i++) {
      const home = i % 4;
      const r = await c.call(home, "signInAnonymous", { headers: new Headers() });
      const email = String(r.user.email);
      seen[(await c.dirOf("email", email)) === home ? "colocated" : "remote"]++;
      await c.alarms({ rounds: 2 });
      expect(await c.entry("email", email)).toMatchObject({ home, state: 2, owner: r.user.id });
    }
    // Raw SQL with a generated address and no binding: refused like any email.
    const h = c.shards[0]!;
    const email = `temp-${"a".repeat(32)}@example.com`;
    expect(() => h.store.sql.exec(`INSERT INTO "user" ("id", "name", "email", "emailVerified", "isAnonymous", "createdAt", "updatedAt") VALUES ('anon', 'x', ?, 0, 1, 0, 0)`, email)).toThrow(/AuthDirectory: email set without a grant/);
  });

  it("U1: a real sign-up cannot take an anonymous user's generated email on another shard (review A-1)", async () => {
    const c = await cluster(4);
    // An anonymous user on a shard that is not its email's directory shard.
    let email = "";
    let a = -1;
    for (let i = 0; a < 0; i++) {
      const r = await c.call(i % 4, "signInAnonymous", { headers: new Headers() });
      email = String(r.user.email);
      if ((await c.dirOf("email", email)) !== i % 4) a = i % 4;
    }
    const d = await c.dirOf("email", email);
    // Anyone who knows the address signs up with it, at its directory shard and on a third shard.
    for (const at of [d, homeOtherThan(4, d, [a])]) {
      const e = await c.call(at, "signUpEmail", { body: { email, password: PASSWORD, name: "Real" } }).catch((x) => x);
      expect(e).toBeInstanceOf(APIError);
      expect(e.body?.code).toBe("USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL");
    }
    await c.alarms({ rounds: 2 });
    const rows = c.shards.flatMap((s) => s.store.peek(`SELECT "id" FROM "user" WHERE "email" = ?`, email).map((r) => ({ shard: s.self, id: r.id })));
    expect(rows.map((r) => r.shard)).toEqual([a]);
  });
});

describe("updates, key changes and deletes", () => {
  it("a profile update leaves the binding alone; a key change releases the old key; a delete releases the new one", async () => {
    const c = await cluster(4);
    const email = "change@example.com";
    const d = await c.dirOf("email", email);
    const h = homeOtherThan(4, d);
    const { user } = await c.call(h, "signUpEmail", { body: { email, password: PASSWORD, name: "Before" } });
    await c.alarms({ rounds: 2 });
    const binding = () => c.shards[h]!.store.peek(`SELECT * FROM "_ember_auth_bindings" WHERE "owner" = ?`, user.id);
    const before = binding();
    const entry = await c.entry("email", email);
    await c.inRequest(h, [], async (s) => (await ctxOf(s)).adapter.update({ model: "user", where: [{ field: "id", value: user.id }], update: { name: "After", updatedAt: now() } }));
    expect(binding()).toEqual(before);
    expect(await c.entry("email", email)).toEqual(entry);
    // The key changes: the new one is reserved, the old one released through the queue.
    const next = "changed@example.com";
    await c.inRequest(h, [{ kind: "email", key: next }], async (s) => (await ctxOf(s)).adapter.update({ model: "user", where: [{ field: "id", value: user.id }], update: { email: next } }));
    await c.alarms({ rounds: 2 });
    expect(await c.entry("email", email)).toBeUndefined();
    expect((await c.entry("email", next))?.owner).toBe(user.id);
    // Another user may take the old email now.
    await c.call(homeOtherThan(4, d, [h]), "signUpEmail", { body: { email, password: PASSWORD, name: "Second" } });
    await c.inRequest(h, [], async (s) => (await ctxOf(s)).adapter.delete({ model: "user", where: [{ field: "id", value: user.id }] }));
    await c.alarms({ rounds: 2 });
    expect(await c.entry("email", next)).toBeUndefined();
    expect(binding()).toEqual([]);
  });

  it("an update's binding step takes the row as the write's transaction reads it: a key column changed meanwhile is AUTH_BUSY", async () => {
    const c = await cluster(2);
    let key = "";
    for (let t = 0; !key; t++) if ((await c.dirOf("stripeCustomer", `cus_toctou${t}`)) === 0) key = `cus_toctou${t}`;
    const id = await userOn(c, 0, "toctou");
    const prev = c.shards[0]!.store.peek(`SELECT * FROM "user" WHERE "id" = ?`, id)[0]!;
    // Co-located (D is the home): the step writes the entry and the binding, unless the row changed since `prev`.
    const step = (await c.shards[0]!.dir.prepareWrite("user", { ...prev, stripeCustomerId: key }, prev))!;
    const busy = (() => {
      try {
        step({ ...prev, stripeCustomerId: "cus_set_meanwhile" });
      } catch (e) {
        return e;
      }
    })() as APIError;
    expect(busy).toBeInstanceOf(APIError);
    expect([busy.statusCode, busy.body?.code]).toEqual([503, "AUTH_BUSY"]);
    // The row is gone: the update writes nothing, and nothing is bound.
    step(null);
    expect(await c.entry("stripeCustomer", key)).toBeUndefined();
    expect(c.shards[0]!.store.peek(`SELECT * FROM "_ember_auth_bindings" WHERE "key" = ?`, key)).toEqual([]);
  });

  it("an update of a key outside a reservation scope is refused, not written (c3b reserves it)", async () => {
    const c = await cluster(4);
    const email = "scope@example.com";
    const d = await c.dirOf("email", email);
    const h = homeOtherThan(4, d);
    const { user } = await c.call(h, "signUpEmail", { body: { email: "first-" + email, password: PASSWORD, name: "A" } });
    const ctx = await ctxOf(c.shards[h]!);
    await expect(ctx.adapter.update({ model: "user", where: [{ field: "id", value: user.id }], update: { email } })).rejects.toMatchObject({ name: "AuthNotRoutable" });
    expect(holder(c, "email", "first-" + email)?.id).toBe(user.id);
  });

  it("updateMany may clear a key but not set one: AuthNotRoutable (review A-6)", async () => {
    const c = await cluster(2);
    const { user } = await c.call(0, "signUpEmail", { body: { email: "many@example.com", password: PASSWORD, name: "M", username: "many_user" } });
    await c.alarms({ rounds: 2, all: true });
    expect((await c.entry("username", "many_user"))?.state).toBe(2);
    const ctx = (await c.shards[0]!.auth.$context) as unknown as { adapter: { updateMany(o: { model: string; where: Array<{ field: string; value: unknown }>; update: Record<string, unknown> }): Promise<number> } };
    const where = [{ field: "id", value: user.id }];
    await expect(c.inRequest(0, [], () => ctx.adapter.updateMany({ model: "user", where, update: { username: "other_user" } }))).rejects.toMatchObject({ name: "AuthNotRoutable" });
    await c.inRequest(0, [], () => ctx.adapter.updateMany({ model: "user", where, update: { name: "N" } }));
    await c.inRequest(0, [], () => ctx.adapter.updateMany({ model: "user", where, update: { username: null, displayUsername: null } }));
    await c.alarms({ rounds: 2, all: true });
    expect(await c.entry("username", "many_user")).toBeUndefined();
    expect(c.shards[0]!.store.peek(`SELECT "name", "username" FROM "user" WHERE "id" = ?`, user.id)).toEqual([{ name: "N", username: null }]);
  });
});

describe("the reserve", () => {
  it("the confirm sets the owner, whatever the reserve named", async () => {
    const c = await cluster(2);
    const email = "owner@example.com";
    const d = await c.dirOf("email", email);
    const h = homeOtherThan(2, d);
    const created = await c.inRequest(h, [{ kind: "email", key: email, owner: "not-the-row" }], async (s) =>
      (await ctxOf(s)).adapter.create({ model: "user", data: { email, name: "O", emailVerified: false, createdAt: now(), updatedAt: now() } }),
    );
    expect((await c.entry("email", email))?.owner).toBe("not-the-row");
    await c.alarms({ rounds: 2 });
    expect(await c.entry("email", email)).toMatchObject({ state: 2, owner: created.id });
  });

  it("a re-send keeps the id and its sentAt (lost answers, then a late duplicate refused as stale)", async () => {
    const c = await cluster(2);
    const email = "resend@example.com";
    const d = await c.dirOf("email", email);
    const h = homeOtherThan(2, d);
    let n = 0;
    c.fault = (call) => (call.op === "reserve" && n++ < 2 ? "lose-answer" : undefined);
    await c.call(h, "signUpEmail", { body: { email, password: PASSWORD, name: "R" } });
    const sent = c.log.filter((l) => l.op === "reserve").map((l) => [l.arg.r, l.arg.sentAt, l.outcome]);
    expect(sent.length).toBe(3);
    expect(new Set(sent.map((s) => s[0])).size).toBe(1);
    expect(new Set(sent.map((s) => s[1])).size).toBe(1);
    // The same reserve, late: a duplicate of the entry's own request is granted again; once its sentAt is past 60 s on
    // D's clock (and the entry gone), it is stale.
    const m = c.log.find((l) => l.op === "reserve")!.arg as never;
    expect(await c.shards[d]!.dir.reserve(m)).toBe("grant");
    c.clock.skew[d] = 61_000;
    expect(await c.shards[d]!.dir.reserve({ ...(m as object), r: "another" } as never)).toBe("stale");
  });

  it("an import's many keys: at most 16 reserves in flight from one request, each key reserved once and granted", async () => {
    const c = await cluster(2);
    // 80 keys whose directory is shard 1, so every one is a remote reserve from shard 0.
    const keys: string[] = [];
    for (let k = 0; keys.length < 80; k++) if ((await c.dirOf("email", `bulk-${k}@example.com`)) === 1) keys.push(`bulk-${k}@example.com`);
    // D holds every reserve until the test releases it by hand: what is in flight is what the home sent, not what a
    // slow or fast transport let pile up.
    const held: Array<() => void> = [];
    let open = false;
    let started = 0;
    const d = c.shards[1]!.dir;
    const reserve = d.reserve;
    d.reserve = async (m) => {
      started++;
      if (!open) await new Promise<void>((r) => held.push(r));
      return reserve(m);
    };
    /** Waits for the reserve number `n` (its steps take as long as the machine needs), then until no more arrive. */
    const settle = async (n: number) => {
      for (const until = Date.now() + 10_000; started < n && Date.now() < until; ) await sleep(5);
      for (let seen = -1; seen !== started; ) {
        seen = started;
        await sleep(20);
      }
    };
    // Every key listed twice, as an import of rows sharing a key would list it.
    const run = c.inRequest(0, [...keys, ...keys].map((key) => ({ kind: "email", key })), async (s) =>
      s.store.peek(`SELECT "key" FROM "_ember_auth_req_grants" WHERE "state" = 'g' ORDER BY "key"`).map((g) => g.key),
    );
    await settle(16);
    expect([started, held.length]).toEqual([16, 16]);
    // One answered: its worker sends the next key's reserve, and only that one.
    held.shift()!();
    await settle(17);
    expect([started, held.length]).toEqual([17, 16]);
    open = true;
    for (const r of held.splice(0)) r();
    const granted = await run;
    expect(granted).toEqual([...keys].sort());
    expect(started).toBe(80);
    expect(c.log.filter((l) => l.op === "reserve").map((l) => l.arg.key).sort()).toEqual([...keys].sort());
  });

  it("D refuses a reserve for a key it is not the directory of", async () => {
    const c = await cluster(4);
    const key = "x@example.com";
    const d = await c.dirOf("email", key);
    await expect(c.shards[homeOtherThan(4, d)]!.dir.reserve({ kind: "email", key, home: 0, r: "r", owner: null, sentAt: Date.now() })).rejects.toMatchObject({ name: "AuthNotRoutable" });
  });

  it("D unreachable: AUTH_BUSY with Retry-After, nothing written", async () => {
    const c = await cluster(2);
    const email = "busy@example.com";
    const d = await c.dirOf("email", email);
    const h = homeOtherThan(2, d);
    c.crash(d);
    const e = await c.call(h, "signUpEmail", { body: { email, password: PASSWORD, name: "B" } }).catch((x) => x);
    expect(e).toBeInstanceOf(APIError);
    expect(e.statusCode).toBe(503);
    expect(e.body.code).toBe("AUTH_BUSY");
    expect(new Headers(e.headers).get("retry-after")).toBe("1");
    expect(holder(c, "email", email)).toBeNull();
  });
});

describe("faults: loss, duplicate, delay, abort, crash", () => {
  it("loss and duplicates of every RPC: one winner, entries settle, nothing left over", async () => {
    const c = await cluster(4);
    let seed = 7;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
    c.fault = () => {
      const x = rnd();
      return x < 0.2 ? "loss" : x < 0.4 ? "duplicate" : x < 0.5 ? "lose-answer" : x < 0.6 ? { delay: 20 } : undefined;
    };
    let winners = 0;
    for (let k = 0; k < 4; k++) {
      const email = `faulty-${k}@example.com`;
      const results = await Promise.allSettled(c.shards.map((_, i) => c.call(i, "signUpEmail", { body: { email, password: PASSWORD, name: "F" } })));
      const won = results.filter((r) => r.status === "fulfilled").length;
      const busy = results.filter((r) => r.status === "rejected" && r.reason?.body?.code === "AUTH_BUSY").length;
      // At most one winner; a loser is the conflict or AUTH_BUSY, nothing else; and the race is resolved (a winner,
      // or a racer told to retry), never a conflict for all.
      expect(won).toBeLessThanOrEqual(1);
      for (const r of results) {
        if (r.status === "fulfilled") continue;
        expect(r.reason).toBeInstanceOf(APIError);
        expect(["AUTH_BUSY", "USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL"]).toContain(r.reason.body?.code);
      }
      expect(won + busy).toBeGreaterThanOrEqual(1);
      winners += won;
    }
    // The faults leave the success path exercised: retries and duplicates still let a racer commit.
    expect(winners).toBeGreaterThanOrEqual(1);
    c.fault = () => undefined;
    // Past D's check: every pending entry is asked about, every queue drains.
    for (const s of c.shards) c.clock.skew[s.self] = 31_000;
    await c.alarms({ rounds: 3, all: true });
    for (let k = 0; k < 4; k++) {
      const email = `faulty-${k}@example.com`;
      const h = holder(c, "email", email);
      const left = leftovers(c, "email", email);
      expect(left.entries.map((e) => [e.home, e.state, e.owner])).toEqual(h ? [[h.shard, 2, h.owner]] : []);
      expect(left.unusedGrants).toEqual([]);
    }
    expect(leftovers(c, "email", "").queued).toEqual([]);
  });

  it("an abort releases at once: the request's end fences and cancels its grant", async () => {
    const c = await cluster(2);
    const email = "abort@example.com";
    const d = await c.dirOf("email", email);
    const h = homeOtherThan(2, d);
    const e = await c.inRequest(h, [{ kind: "email", key: email }], async () => {
      expect((await c.entry("email", email))?.state).toBe(1);
      throw new Error("the client went away");
    }).catch((x) => x);
    expect(e.message).toBe("the client went away");
    expect(c.shards[h]!.store.peek(`SELECT "state" FROM "_ember_auth_req_grants"`)).toEqual([{ state: "f" }]);
    await c.alarms(); // the home's queue, due now: no 30 s wait
    expect(await c.entry("email", email)).toBeUndefined();
    await c.call(d, "signUpEmail", { body: { email, password: PASSWORD, name: "Next" } });
  });

  it("a crash between grant and commit leaves a pending entry that D's check clears", async () => {
    const c = await cluster(2);
    const email = "crash@example.com";
    const d = await c.dirOf("email", email);
    const h = homeOtherThan(2, d);
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const inFlight = c.inRequest(h, [{ kind: "email", key: email }], async () => {
      await held;
      return c.shards[h]!.api.signUpEmail!({ body: { email, password: PASSWORD, name: "C" } });
    });
    await vi.waitFor(async () => expect((await c.entry("email", email))?.state).toBe(1));
    c.crash(h);
    release();
    await expect(inFlight).rejects.toBeInstanceOf(Crashed);
    await c.restart(h);
    expect(c.shards[h]!.store.peek(`SELECT "state" FROM "_ember_auth_req_grants"`)).toEqual([{ state: "g" }]); // the end never ran
    // The grant armed D's check for the pending entry's timeout: no other event is needed to clear it.
    const pending = (await c.entry("email", email))!;
    expect(c.shards[d]!.alarmAt).toBe(Number(pending.at) + 30_000);
    // A competitor meanwhile: conflict (a pending entry is not disputed).
    await expect(c.call(d, "signUpEmail", { body: { email, password: PASSWORD, name: "Rival" } })).rejects.toMatchObject({ statusCode: 422 });
    c.clock.skew[d] = 31_000;
    await c.alarms(); // only the alarms that are due
    expect(await c.entry("email", email)).toBeUndefined();
    // The holder fenced the grant as it answered free: the request could never commit with it now.
    expect(c.shards[h]!.store.peek(`SELECT "state" FROM "_ember_auth_req_grants"`)).toEqual([{ state: "f" }]);
    c.clock.skew[d] = 0;
    await c.call(d, "signUpEmail", { body: { email, password: PASSWORD, name: "Rival" } });
  });

  /** A request slowed between its grant and its commit while D's check asks about the grant (§5.2 step 7). */
  async function slowCommit(c: Cluster) {
    const email = "slow@example.com";
    const d = await c.dirOf("email", email);
    const h = homeOtherThan(2, d);
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const slow = c.inRequest(h, [{ kind: "email", key: email }], async (s) => {
      await held;
      return s.api.signUpEmail!({ body: { email, password: PASSWORD, name: "Slow" } });
    });
    await vi.waitFor(async () => expect((await c.entry("email", email))?.state).toBe(1));
    c.clock.skew[d] = 31_000;
    await c.alarms(); // D's check is due: the grant armed it
    expect(await c.entry("email", email)).toBeUndefined();
    release();
    return { slow, email };
  }

  it("a check during a slow request fences its grant: the commit is refused", async () => {
    const c = await cluster(2);
    const { slow, email } = await slowCommit(c);
    await expect(slow).rejects.toBeInstanceOf(APIError);
    expect(holder(c, "email", email)).toBeNull();
  });

  it("seeded in the code: the holder answers free without fencing, and U2 catches the commit", async () => {
    const seeded = await cluster(2, { mutateSql: (q) => (q.includes(`'f', ?) ON CONFLICT ("req") DO UPDATE SET "state" = 'f'`) ? "SELECT ?, ?, ?, ? WHERE 0" : q) });
    const { slow } = await slowCommit(seeded);
    await expect(slow).rejects.toThrow(/^U2: shard \d holds email "slow@example.com" with binding \w+, the entry names nothing$/);
  });

  it("a co-located create against another home's active entry disputes it, and D's check resolves it", async () => {
    const c = await cluster(2);
    const email = "dispute@example.com";
    const d = await c.dirOf("email", email);
    const h = homeOtherThan(2, d);
    const { user } = await c.call(h, "signUpEmail", { body: { email, password: PASSWORD, name: "Holder" } });
    await c.alarms({ rounds: 2 });
    // The holder's row goes without its release reaching D (the queue to D is down for now).
    c.fault = (call) => (call.op === "deliver" ? "loss" : undefined);
    await c.inRequest(h, [], async (s) => (await ctxOf(s)).adapter.delete({ model: "user", where: [{ field: "id", value: user.id }] }));
    await c.alarms({ all: true });
    expect((await c.entry("email", email))?.state).toBe(2);
    await expect(c.call(d, "signUpEmail", { body: { email, password: PASSWORD, name: "New" } })).rejects.toMatchObject({ statusCode: 422 });
    expect((await c.entry("email", email))?.disputed).toBe(1);
    c.fault = () => undefined;
    await c.alarms({ all: true }); // D asks: the holder answers free (its release is in flight)
    expect(await c.entry("email", email)).toBeUndefined();
    await c.call(d, "signUpEmail", { body: { email, password: PASSWORD, name: "New" } });
    await c.alarms({ rounds: 2, all: true }); // the late release names the old binding: the new entry stays
    expect((await c.entry("email", email))?.home).toBe(d);
  });
});

/**
 * A confirm, cancel or release of an older request reaches D only after a newer pending entry of the same home exists
 * (review A-10, gotcha 11): the pair's queue is down while the old request's entry is cleared by D's check and the home
 * reserves the key again. Each message names its request; the newer entry must stay `(home, r2)` pending, owner null.
 * Answers the entry as the old message's first delivery left it, while the newer request still holds its grant.
 */
async function staleAtD(c: Cluster, msg: "confirm" | "cancel" | "release", email: string) {
  const d = await c.dirOf("email", email);
  const h = homeOtherThan(4, d);
  const other = homeOtherThan(4, d, [h]);
  const queueDown = () => (c.fault = (call) => (call.op === "deliver" && call.from === h && call.to === d ? "loss" : undefined));
  if (msg === "release") {
    // Committed and confirmed, then deleted with the queue down: the release waits; a rival's dispute frees the entry.
    const { user } = await c.call(h, "signUpEmail", { body: { email, password: PASSWORD, name: "Old" } });
    await c.alarms({ rounds: 2 });
    expect((await c.entry("email", email))?.state).toBe(2);
    queueDown();
    await c.inRequest(h, [], async (s) => (await ctxOf(s)).adapter.delete({ model: "user", where: [{ field: "id", value: user.id }] }));
    await expect(c.call(other, "signUpEmail", { body: { email, password: PASSWORD, name: "Rival" } })).rejects.toMatchObject({ statusCode: 422 });
    expect((await c.entry("email", email))?.disputed).toBe(1);
    await c.alarms({ all: true });
  } else {
    queueDown();
    if (msg === "confirm") {
      // Committed with the queue down (the confirm waits), then deleted (its release waits behind it).
      const { user } = await c.call(h, "signUpEmail", { body: { email, password: PASSWORD, name: "Old" } });
      await c.inRequest(h, [], async (s) => (await ctxOf(s)).adapter.delete({ model: "user", where: [{ field: "id", value: user.id }] }));
    } else {
      // A request that fails after its grant: its end fences the grant and queues the cancel, which waits.
      await expect(c.inRequest(h, [{ kind: "email", key: email }], async () => Promise.reject(new Error("the request fails")))).rejects.toThrow("the request fails");
    }
    expect((await c.entry("email", email))?.state).toBe(1);
    c.clock.skew[d] = 31_000;
    await c.alarms(); // D's check of the timed-out pending entry: the home holds nothing, answers free
    c.clock.skew[d] = 0;
  }
  const r1 = c.log.find((x) => x.op === "reserve" && x.from === h && x.outcome === "ok")!.arg.r as string;
  expect(await c.entry("email", email)).toBeUndefined();
  // The same home reserves the key again; while that request holds its grant, the old message reaches D.
  return c.inRequest(h, [{ kind: "email", key: email }], async () => {
    const pending = (await c.entry("email", email))!;
    expect(pending).toMatchObject({ home: h, state: 1, owner: null });
    expect(pending.req).not.toBe(r1);
    c.fault = () => undefined;
    c.clock.skew[h] = 120_000; // past the queue's backoff, short of the grants' 10 min retention
    await c.alarms({ all: true });
    c.clock.skew[h] = 0;
    expect(c.log.filter((x) => x.op === "deliver" && x.from === h && x.to === d).at(-1)?.outcome).toBe("ok");
    return { r2: pending.req as string, home: h, after: await c.entry("email", email) };
  });
}

/** The seeds: each message's statement at D without its request id (`? IS NOT NULL` keeps the parameter count). */
const staleSeeds = {
  confirm: (q: string) => (q.startsWith(`UPDATE "_ember_auth_dir" SET "state" = 2, "disputed" = 0, "owner" = ?`) && q.endsWith(`AND "req" = ? AND "state" = 1`) ? q.replace(`"req" = ?`, `? IS NOT NULL`) : q),
  cancel: (q: string) => (q === `DELETE FROM "_ember_auth_dir" WHERE "kind" = ? AND "key" = ? AND "home" = ? AND "req" = ? AND "state" = 1` ? q.replace(`"req" = ?`, `? IS NOT NULL`) : q),
  release: (q: string) => (q === `DELETE FROM "_ember_auth_dir" WHERE "kind" = ? AND "key" = ? AND "req" = ?` ? q.replace(`"req" = ?`, `? IS NOT NULL`) : q),
};

describe("stale messages at D (review A-10)", () => {
  for (const msg of ["confirm", "cancel", "release"] as const) {
    it(`an old request's ${msg}, delivered after the same home's newer reserve, leaves the newer entry pending`, async () => {
      const c = await cluster(4, { checkEveryStep: false });
      const { r2, home, after } = await staleAtD(c, msg, `stale-${msg}@example.com`);
      expect(after).toMatchObject({ home, req: r2, state: 1, owner: null });
      await c.alarms({ rounds: 3, all: true });
      c.invariants();
    });
    it(`seeded in the code: the ${msg} without its request id is caught`, async () => {
      const c = await cluster(4, { checkEveryStep: false, mutateSql: staleSeeds[msg] });
      const { r2, home, after } = await staleAtD(c, msg, `stale-${msg}@example.com`);
      expect(after).not.toMatchObject({ home, req: r2, state: 1, owner: null });
    });
  }
});

describe("D's check is fair across homes (review A-3)", () => {
  it("a down shard's many due entries do not starve a reachable home's entry", async () => {
    const c = await cluster(4, { checkEveryStep: false });
    const [d, x, y] = [0, 1, 2];
    const D = c.shards[d]!.store;
    const at = c.now(d) - 120_000;
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    // 40 disputed active entries and 40 timed-out pending ones held by shard x, which then goes down.
    for (let i = 0; i < 40; i++) {
      D.sql.exec(`INSERT INTO "_ember_auth_dir" ("kind", "key", "home", "owner", "state", "req", "disputed", "at") VALUES ('email', ?, ?, 'o', 2, ?, 1, ?)`, `a-${i}@x.example`, x, `ra${i}`, at);
      D.sql.exec(`INSERT INTO "_ember_auth_dir" ("kind", "key", "home", "owner", "state", "req", "disputed", "at") VALUES ('email', ?, ?, NULL, 1, ?, 0, ?)`, `b-${i}@x.example`, x, `rb${i}`, at);
    }
    // One timed-out pending entry of a request on shard y that crashed before its commit: y is up and holds nothing.
    D.sql.exec(`INSERT INTO "_ember_auth_dir" ("kind", "key", "home", "owner", "state", "req", "disputed", "at") VALUES ('email', 'z@y.example', ?, NULL, 1, 'ry', 0, ?)`, y, c.now(d) - 40_000);
    c.crash(x);
    await c.alarms({ rounds: 1, all: true });
    expect(D.peek(`SELECT * FROM "_ember_auth_dir" WHERE "key" = 'z@y.example'`)).toEqual([]);
    // The down home was asked once in the round, not once per entry.
    expect(c.log.filter((l) => l.op === "queryKey" && l.from === d && l.to === x)).toHaveLength(1);
    warn.mockRestore();
  });
});

describe("per-pair queues", () => {
  it("one stuck target does not block another, nothing parks, and a stuck pair is reported", async () => {
    const c = await cluster(4);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const src = c.shards[0]!;
    const { enqueue } = await import("../../src/shards/queues.ts");
    // Messages D ignores harmlessly (a cancel of nothing) to targets 1 and 2.
    for (let i = 0; i < 3; i++) for (const t of [1, 2]) enqueue(src.store.sql, t, { t: "cancel", kind: "email", key: `q${i}`, home: 0, r: `r${i}` }, c.now(0));
    c.crash(1);
    await src.dir.alarm();
    const left = () => src.store.peek(`SELECT "target", "attempts", "next_at" FROM "_ember_auth_queue" ORDER BY "seq"`);
    expect(left().map((r) => r.target)).toEqual([1, 1, 1]);
    // Thirty failures later the rows are all there, backed off at most 5 minutes.
    for (let k = 0; k < 30; k++) {
      c.clock.skew[0]! += 300_000;
      await src.dir.alarm();
    }
    expect(left().length).toBe(3);
    expect(Number(left()[0]!.attempts)).toBe(31);
    expect(Number(left()[0]!.next_at) - c.now(0)).toBeLessThanOrEqual(300_000);
    expect(warn.mock.calls.some(([m]) => String(m).includes("stuckQueues: the queue from shard 0 to shard 1"))).toBe(true);
    await c.restart(1);
    c.clock.skew[0]! += 300_000;
    await src.dir.alarm();
    expect(left()).toEqual([]);
  });

  it("the receiver applies each message once (a duplicated delivery and a lost acknowledgement)", async () => {
    const c = await cluster(2);
    const email = "dedup@example.com";
    const d = await c.dirOf("email", email);
    const h = homeOtherThan(2, d);
    const delivered = vi.spyOn(c.shards[d]!.dir, "deliver");
    // What applying the confirm runs: a second time it would change no row, so it is counted.
    const ran = vi.spyOn(c.shards[d]!.store.sql, "exec");
    const applied = () => ran.mock.calls.filter(([q, ...params]) => q.startsWith(`UPDATE "_ember_auth_dir" SET "state" = 2`) && params.includes(email)).length;
    c.fault = (call) => (call.op === "deliver" ? "lose-answer" : undefined);
    await c.call(h, "signUpEmail", { body: { email, password: PASSWORD, name: "D" } });
    await c.alarms({ all: true });
    expect((await c.entry("email", email))?.state).toBe(2); // applied, its acknowledgement lost
    c.fault = (call) => (call.op === "deliver" ? "duplicate" : undefined);
    c.clock.skew[h] = 10_000;
    await c.alarms({ all: true });
    expect(leftovers(c, "email", email).queued).toEqual([]);
    expect(c.shards[d]!.store.peek(`SELECT "seq" FROM "_ember_auth_queue_in"`)).toEqual([{ seq: 1 }]);
    expect([delivered.mock.calls.length, applied()]).toEqual([3, 1]);
  });

  it("an unknown message stays at the head and is retried, never skipped", async () => {
    const c = await cluster(2);
    const { enqueue } = await import("../../src/shards/queues.ts");
    enqueue(c.shards[0]!.store.sql, 1, { t: "fromTheFuture" }, c.now(0));
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await c.alarms({ all: true });
    expect(c.shards[0]!.store.peek(`SELECT "attempts", "error" FROM "_ember_auth_queue"`)).toEqual([{ attempts: 1, error: `auth: unknown queue message "fromTheFuture"` }]);
  });
});

it("a remote check arms the holder's new fence before the daily audit (#1270)", async () => {
  const c = await cluster(2);
  const m = { kind: "email", key: "missing@example.com", r: "orphan" };
  const d = await c.dirOf(m.kind, m.key);
  const home = homeOtherThan(2, d);
  const h = c.shards[home]!;
  const start = 1_800_000_000_000;
  c.clock.at.fill(start);
  await c.alarms({ all: true });
  const audit = start + 86_400_000;
  expect(h.alarmAt).toBe(audit);

  // The request never reached its home. Only D has a due alarm.
  expect(await c.shards[d]!.dir.reserve({ ...m, home, owner: null, sentAt: start })).toBe("grant");
  const checked = start + 30_000;
  c.clock.at.fill(checked);
  await c.alarms();
  expect(await c.entry(m.kind, m.key)).toBeUndefined();
  const fence = () => h.store.peek(`SELECT "state", "at" FROM "_ember_auth_req_grants" WHERE "req" = ?`, m.r);
  expect(fence()).toEqual([{ state: "f", at: checked }]);
  expect(h.alarmAt).toBe(checked + 600_000);

  // A duplicate renews the fence but cannot push the earlier alarm out.
  c.clock.at[home] = checked + 100;
  expect(await h.dir.queryKey(m)).toEqual({ held: false });
  expect(h.alarmAt).toBe(checked + 600_000);
  c.clock.at[home] = checked + 600_000;
  await c.alarms();
  expect(fence()).toEqual([{ state: "f", at: checked + 100 }]);
  expect(h.alarmAt).toBe(checked + 600_100);
  c.clock.at[home] = checked + 600_100;
  await c.alarms();
  expect(fence()).toEqual([]);
  expect(h.alarmAt).toBe(audit);
});

describe("the daily audit", () => {
  it("reports an active entry its holder does not confirm, once a day", async () => {
    const c = await cluster(2, { checkEveryStep: false });
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const email = "audit@example.com";
    const d = await c.dirOf("email", email);
    const h = homeOtherThan(2, d);
    await c.call(h, "signUpEmail", { body: { email, password: PASSWORD, name: "A" } });
    await c.alarms({ rounds: 2, all: true });
    expect(error).not.toHaveBeenCalled();
    c.shards[d]!.store.sql.exec(`UPDATE "_ember_auth_dir" SET "owner" = 'someone-else'`);
    await c.alarms({ all: true });
    expect(error).not.toHaveBeenCalled(); // the last audit ran less than a day ago
    c.clock.skew[d] = 86_400_000;
    await c.alarms({ all: true });
    expect(error.mock.calls.map(([m]) => String(m))).toEqual([expect.stringContaining("AuthDirectoryMismatch: the active email entry names shard")]);
  });
});

describe("a key that another holds, or that only its home still knows", () => {
  const newUser = (email: string) => ({ email, name: "C", emailVerified: false, createdAt: now(), updatedAt: now() });
  it("a command's reserve of a key that another home's request holds pending: AUTH_BUSY, never a grant", async () => {
    const c = await cluster(4);
    const email = "pending-command@example.com";
    const d = await c.dirOf("email", email);
    const a = homeOtherThan(4, d);
    const b = homeOtherThan(4, d, [a]);
    const command = () => c.shards[b]!.dir.inRequest([{ kind: "email", key: email }], async () => (await ctxOf(c.shards[b]!)).adapter.create({ model: "user", data: newUser(email) }), false, true).catch((x: unknown) => x);
    await c.inRequest(a, [{ kind: "email", key: email }], async (s) => {
      expect(await c.entry("email", email)).toMatchObject({ home: a, state: 1 });
      const e = (await command()) as APIError;
      expect([e.statusCode, e.body?.code]).toEqual([503, "AUTH_BUSY"]);
      expect(holder(c, "email", email)).toBeNull();
      await s.api.signUpEmail!({ body: { email, password: PASSWORD, name: "First" } });
    });
    await c.alarms({ rounds: 2 });
    expect(await c.entry("email", email)).toMatchObject({ home: a, state: 2 });
    // Active now: a result for the command, not a retry.
    expect(await command()).toMatchObject({ name: "Error", kind: "email" });
    c.invariants();
  });

  for (const where of ["remote", "co-located"] as const)
    it(`a key this shard binds already, its entry at D lost (${where}): the conflict, and the binding stays the holder's`, async () => {
      const c = await cluster(2, { checkEveryStep: false });
      const email = `lost-entry-${where}@example.com`;
      const d = await c.dirOf("email", email);
      const h = where === "remote" ? homeOtherThan(2, d) : d;
      const { user } = await c.call(h, "signUpEmail", { body: { email, password: PASSWORD, name: "Holder" } });
      await c.alarms({ rounds: 2 });
      c.shards[d]!.store.sql.exec(`DELETE FROM "_ember_auth_dir" WHERE "kind" = 'email' AND "key" = ?`, email);
      // An adapter write, past Better Auth's own lookup of the address.
      const e = await c.inRequest(h, [{ kind: "email", key: email }], async (s) => (await ctxOf(s)).adapter.create({ model: "user", data: newUser(email) })).catch((x) => x);
      expect(e).toBeInstanceOf(APIError);
      expect([e.statusCode, e.body?.code]).toEqual([422, "USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL"]);
      expect(c.shards[h]!.store.peek(`SELECT "id" FROM "user" WHERE "email" = ?`, email)).toEqual([{ id: user.id }]);
      expect(c.shards[h]!.store.peek(`SELECT "owner" FROM "_ember_auth_bindings" WHERE "key" = ?`, email)).toEqual([{ owner: user.id }]);
    });
});

void sleep;
