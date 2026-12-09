/**
 * #217 c3a, review A on #374 (docs/design/auth-sharding.md §4.1, §4.2, §8): each test failed before its fix.
 *
 * - A-1: an API key's lookup by its hash is answered only on the shard its suffix names: `api()` routes
 *   `verifyApiKey` by the body's key, and a request not routed here by that key is refused, never answered "not found";
 * - A-3: accept-invitation with a team (its `setActiveTeam` answer is read): refused cleanly in c3a, served by c3b's
 *   re-run (the session's row read outside the transaction);
 * - A-4: a router failure that Better Auth swallows inside a transaction stops its commit (a seeded `check()` removal),
 *   and a swallowed need still rolls its run back (#217 c3b);
 * - A-5: the profile-sync hook skips a `null` user;
 * - A-6: `teamMember where membershipKey` on X ≠ O: the pair's lookup served by the re-run, the team's count refused,
 *   never a duplicate team member;
 * - A-7: a deferred write that sets a directory key is refused (D-77), except the account link written first;
 * - A-8: an `IN` merge orders by its field even when `select` leaves it out;
 * - A-9: a directory lookup D redirects to this shard is answered here, with no call to itself.
 *
 * A-2 (the partial commit's retry) is in `shard-router.test.ts`, next to the test it changed.
 */
import { getCurrentAdapter, runWithTransaction } from "@better-auth/core/context";
import { createAuthEndpoint } from "better-auth/api";
import type { BetterAuthPlugin } from "better-auth";
import { organization } from "better-auth/plugins";
import { describe, expect, it, vi } from "vitest";
import { apiKey } from "../../src/plugins.ts";
import { apiShard, bucketOfApiKey, importPlaceKey, place, shardOf, taggedRandom } from "../../src/routing.ts";
import { createRouter, homeUsersOnly, type FieldNames, type InnerAdapter, type RemoteOp } from "../../src/shards/router.ts";
import { cluster, KEY, ORIGIN, pluginsConfig, type Cluster } from "./directory-harness.ts";

const PASSWORD = "password-1234";
const cookieOf = (h: Headers) => h.getSetCookie().map((s) => s.split(";")[0]).join("; ");
async function signUp(c: Cluster, i: number, email: string, extra: Record<string, unknown> = {}) {
  const r = await c.call(i, "signUpEmail", { body: { email, password: PASSWORD, name: email.split("@")[0], ...extra }, returnHeaders: true });
  return { user: r.response.user as { id: string; email: string }, token: r.response.token as string, headers: new Headers({ cookie: cookieOf(r.headers) }) };
}
const remoteOps = (c: Cluster, from = 0) => c.log.slice(from).filter((l) => l.op === "remote");

describe("A-1: an API key's lookup by its hash, on the shard its suffix names", () => {
  it("api() routes verifyApiKey by the body's key; a call or a request reaching another shard is refused, never answered 'not found'", async () => {
    const c = await cluster(2, { router: {}, withReferences: false, config: pluginsConfig({ plugins: [apiKey({ enableSessionForAPIKeys: true })] }) });
    const u = await signUp(c, 1, "ak@example.com");
    expect(shardOf(u.user.id, 2)).toBe(1);
    const { key } = (await c.call(1, "createApiKey", { body: { userId: u.user.id } })) as { key: string };
    expect(bucketOfApiKey(key)! % 2).toBe(1);
    // The Worker's api() picks the shard with apiShard: the key is in the body, not a header.
    const routed = apiShard({ body: { key } }, { n: 2, project: "acme", apiKeyHeader: "x-api-key" });
    expect(routed).toBe(1);
    expect(await c.call(routed, "verifyApiKey", { body: { key } })).toMatchObject({ valid: true, key: { referenceId: u.user.id } });
    // Shard 0 holds no row of it: refused, where it used to answer { valid: false }.
    await expect(c.call(0, "verifyApiKey", { body: { key } })).rejects.toMatchObject({ name: "AuthNotRoutable", message: expect.stringContaining("not routed here by that API key") });
    // Through the handler: the key header names shard 1.
    const getSession = (i: number) => c.handle(i, new Request(`${ORIGIN}/api/auth/get-session`, { headers: { origin: ORIGIN, "x-api-key": key } }));
    const home = await getSession(1);
    expect(home.status).toBe(200);
    expect(((await home.json()) as { user: { id: string } }).user.id).toBe(u.user.id);
    const other = await getSession(0);
    expect(other.status).toBe(500);
    expect(await other.json()).toMatchObject({ code: "AuthNotRoutable" });
    // A request carrying no key (an admin's session, here none at all) is not routed by one: refused on every shard.
    const adapter = (await c.shards[1]!.auth.$context).adapter;
    const hashed = String(c.shards[1]!.store.peek(`SELECT "key" FROM "apikey"`)[0]!.key);
    await expect(c.shards[1]!.router!.inRequest(() => adapter.findOne({ model: "apikey", where: [{ field: "key", value: hashed }] }))).resolves.toMatchObject({ failure: { name: "AuthNotRoutable" } });
    await expect(c.shards[1]!.router!.inRequest(() => adapter.findOne({ model: "apikey", where: [{ field: "key", value: hashed }] }), { apiKeyShard: 1 })).resolves.toMatchObject({ failure: null, value: { referenceId: u.user.id } });
  });
});

describe("A-3: a deferred update whose answer the caller reads", () => {
  it("accept-invitation with a team, the invitee on another shard: setActiveTeam's row is read outside the transaction (#217 c3b), the re-run commits, and the session's active team is set", async () => {
    const config = pluginsConfig({ plugins: [organization({ async sendInvitationEmail() {}, teams: { enabled: true } })] });
    const c = await cluster(2, { router: {}, withReferences: false, config });
    const owner = await signUp(c, 0, "owner-team@example.com");
    const org = (await c.call(0, "createOrganization", { body: { name: "team", slug: "org-team" }, headers: owner.headers })) as { id: string };
    const team = (await c.call(0, "createTeam", { body: { name: "t", organizationId: org.id }, headers: owner.headers })) as { id: string };
    const invitee = await signUp(c, 1, "invitee-team@example.com");
    expect([shardOf(org.id, 2), shardOf(invitee.user.id, 2)]).toEqual([0, 1]);
    const inv = (await c.call(0, "createInvitation", { body: { email: invitee.user.email, role: "member", organizationId: org.id, teamId: team.id }, headers: owner.headers })) as { id: string };
    const at = c.log.length;
    const accepted = (await c.call(0, "acceptInvitation", { body: { invitationId: inv.id }, headers: invitee.headers })) as { member: { userId: string } };
    expect(accepted.member).toMatchObject({ userId: invitee.user.id, organizationId: org.id });
    // The member, the team member and the accepted invitation on O, once; the session on H names the org and the team.
    expect(c.shards[0]!.store.peek(`SELECT "role" FROM "member" WHERE "userId" = ?`, invitee.user.id)).toEqual([{ role: "member" }]);
    expect(c.shards[0]!.store.peek(`SELECT "teamId" FROM "teamMember" WHERE "userId" = ?`, invitee.user.id)).toEqual([{ teamId: team.id }]);
    expect(c.shards[0]!.store.peek(`SELECT "status" FROM "invitation" WHERE "id" = ?`, inv.id)).toEqual([{ status: "accepted" }]);
    expect(c.shards[1]!.store.peek(`SELECT "activeOrganizationId", "activeTeamId" FROM "session" WHERE "token" = ?`, invitee.token)).toEqual([{ activeOrganizationId: org.id, activeTeamId: team.id }]);
    // The session's row was read outside the transaction (a need), then both updates sent after the commit: the
    // organization's and the team's, two different writes, each once (a duplicate or a rolled-back run's send fails).
    const sent = c.log.slice(at).filter((l) => l.op === "remote" && l.to === 1).map((l) => l.arg as { op: string; args: { model: string; update?: Record<string, unknown> } });
    expect(sent.map((r) => `${r.op} ${r.args.model}`)).toContain("findOne session");
    const updates = sent.filter((r) => r.op === "update" && r.args.model === "session").map((r) => Object.fromEntries(Object.entries(r.args.update ?? {}).filter(([k]) => k !== "updatedAt")));
    expect(updates).toHaveLength(2);
    expect(updates).toEqual(expect.arrayContaining([{ activeOrganizationId: org.id }, { activeTeamId: team.id }]));
    expect(c.inTx).toEqual([]);
  });
});

describe("A-4: a router failure swallowed inside a transaction", () => {
  /** A Better Auth-style flow: a catch inside the transaction turns the router's answer into a fallback, then writes. */
  /** `runs.txRuns`: the runs of the endpoint's one transaction (each test posts once). */
  const swallowing = (read: (ctx: { adapter: unknown }) => Promise<unknown>, runs: { txRuns: number }) => ({
    id: "swallow",
    endpoints: {
      swallow: createAuthEndpoint("/swallow", { method: "POST" }, async (ctx) => {
        await runWithTransaction(ctx.context.adapter, async () => {
          runs.txRuns++;
          const a = await getCurrentAdapter(ctx.context.adapter);
          try {
            await read({ adapter: a });
          } catch {
            // swallowed, as a fallback would
          }
          await a.create({ model: "verification", data: { identifier: "swallowed", value: "v", expiresAt: new Date(Date.now() + 60_000) } });
        });
        return ctx.json({ ok: true });
      }),
    },
  });
  const post = (c: Cluster) => c.handle(0, new Request(`${ORIGIN}/api/auth/swallow`, { method: "POST", headers: { origin: ORIGIN, "content-type": "application/json" }, body: "{}" }));

  it("a refusal stops its commit, and the request answers 500 (a seeded removal of the transaction's check is caught)", async () => {
    const runs = { txRuns: 0 };
    // A scan, refused whatever the shard (§4.1): never a need.
    const swallow = swallowing(({ adapter }) => (adapter as { findMany(o: unknown): Promise<unknown> }).findMany({ model: "user", where: [{ field: "name", value: "x" }] }), runs);
    const c = await cluster(2, { router: {}, withReferences: false, config: pluginsConfig({ plugins: [swallow] }) });
    const res = await post(c);
    expect(res.status).toBe(500);
    expect(await res.json()).toMatchObject({ code: "AuthNotRoutable", message: expect.stringContaining("a scan of every shard") });
    expect(runs.txRuns).toBe(1);
    expect(c.shards[0]!.store.peek(`SELECT 1 FROM "verification" WHERE "identifier" = 'swallowed'`)).toEqual([]);
  });

  it("a need swallowed by the callback still rolls the run back (#217 c3b): nothing commits from it, and the re-run commits once with the read's answer", async () => {
    const runs = { txRuns: 0 };
    const other = taggedRandom(1);
    const swallow = swallowing(({ adapter }) => (adapter as { findOne(o: unknown): Promise<unknown> }).findOne({ model: "user", where: [{ field: "id", value: other }] }), runs);
    const c = await cluster(2, { router: {}, withReferences: false, config: pluginsConfig({ plugins: [swallow] }) });
    const res = await post(c);
    expect(res.status).toBe(200);
    expect(runs.txRuns).toBe(2);
    expect(c.shards[0]!.store.peek(`SELECT 1 FROM "verification" WHERE "identifier" = 'swallowed'`)).toHaveLength(1);
  });
});

describe("A-5: hook locality with a null user", () => {
  it("homeUsersOnly skips a null user (a deferred update's answer) and runs only for its own shard's users", async () => {
    const hook = vi.fn();
    const local = homeUsersOnly(2, 0, hook);
    expect(() => local("update", null)).not.toThrow();
    local("update", { id: taggedRandom(1) });
    expect(hook).not.toHaveBeenCalled();
    const mine = { id: taggedRandom(0) };
    local("update", mine);
    expect(hook).toHaveBeenCalledExactlyOnceWith("update", mine);
  });
});

describe("A-6: teamMember where membershipKey on a shard other than the team's", () => {
  it("add-team-member run on X ≠ O: the key's local miss falls to the pair lookup on O, served by the re-run (#217 c3b); the team's member count on O is still refused inside the transaction; no team member anywhere", async () => {
    const config = pluginsConfig({ plugins: [organization({ teams: { enabled: true } })] });
    const c = await cluster(2, { router: {}, withReferences: false, config });
    const owner = await signUp(c, 0, "owner-mk@example.com");
    const org = (await c.call(0, "createOrganization", { body: { name: "mk", slug: "org-mk" }, headers: owner.headers })) as { id: string };
    const team = (await c.call(0, "createTeam", { body: { name: "t", organizationId: org.id }, headers: owner.headers })) as { id: string };
    const before = c.shards[0]!.store.peek(`SELECT "id" FROM "teamMember"`);
    const at = c.log.length;
    // Shard 1 serves it (X ≠ O = 0): every read outside the transaction is remote. Inside it, the pair lookup on O is a
    // need, read outside the transaction (c3a refused it); the re-run then reaches the team's member count on O, an
    // operation whose answer is O's (an `incrementOne`), never deferred: refused.
    const err = await c.call(1, "addTeamMember", { body: { teamId: team.id, userId: owner.user.id, organizationId: org.id }, headers: owner.headers }).catch((e: unknown) => e);
    expect(err).toMatchObject({ name: "AuthNotRoutable", message: expect.stringMatching(/incrementOne team on Auth shard 0 inside a transaction: an operation whose answer is the target's \(incrementOne\) is never deferred/) });
    const lookups = c.log.slice(at).filter((l) => l.op === "remote" && (l.arg as { op: string; args: { model: string } }).op === "findOne" && (l.arg as { args: { model: string } }).args.model === "teamMember");
    expect(lookups.length).toBeGreaterThan(0);
    expect(c.inTx).toEqual([]);
    expect(c.shards[0]!.store.peek(`SELECT "id" FROM "teamMember"`)).toEqual(before);
    expect(c.shards[1]!.store.peek(`SELECT "id" FROM "teamMember"`)).toEqual([]);
    // On O the same call adds the member once.
    const added = (await c.call(0, "addTeamMember", { body: { teamId: team.id, userId: owner.user.id, organizationId: org.id }, headers: owner.headers })) as { teamId: string };
    expect(added).toMatchObject({ teamId: team.id, userId: owner.user.id });
    expect(c.shards[0]!.store.peek(`SELECT 1 FROM "teamMember" WHERE "teamId" = ? AND "userId" = ?`, team.id, owner.user.id)).toHaveLength(1);
  });
});

describe("A-7: a deferred write that sets a directory key, or an update not listed", () => {
  const setup = async (o: { writeFirst?: false; config?: ReturnType<typeof pluginsConfig> } = {}) => {
    const c = await cluster(2, { router: o.writeFirst === false ? { writeFirst: false } : {}, withReferences: false, ...(o.config ? { config: o.config } : {}) });
    const h = await signUp(c, 1, "home-a7@example.com");
    const ctx = await c.shards[0]!.auth.$context;
    let runs = 0;
    const run = (write: (tx: Parameters<Parameters<typeof ctx.adapter.transaction>[0]>[0]) => Promise<unknown>) => {
      runs = 0;
      return c.shards[0]!.router!.inRequest(() =>
        ctx.adapter.transaction(async (tx) => {
          runs++;
          await tx.create({ model: "verification", data: { identifier: "a7", value: "v", expiresAt: new Date(Date.now() + 60_000) } });
          return write(tx);
        }),
      );
    };
    return { c, h, run, runs: () => runs };
  };

  it("an account link is written first on its user's home (D-77): its key reserved there, the re-run answered from it, both sides committed once", async () => {
    const { c, h, run, runs } = await setup();
    const at = c.log.length;
    const out = await run((tx) => tx.create({ model: "account", data: { userId: h.user.id, providerId: "github", accountId: "gh-a7", createdAt: new Date(), updatedAt: new Date() } }));
    expect(out).toMatchObject({ failure: null, value: { userId: h.user.id, providerId: "github", accountId: "gh-a7" } });
    expect(runs()).toBe(2);
    const id = (out as { value: { id: string } }).value.id;
    expect(shardOf(id, 2)).toBe(1);
    expect(c.shards[1]!.store.peek(`SELECT "id" FROM "account" WHERE "accountId" = 'gh-a7'`)).toEqual([{ id }]);
    expect(c.shards[0]!.store.peek(`SELECT 1 FROM "verification" WHERE "identifier" = 'a7'`)).toHaveLength(1);
    // One create sent, outside the transaction; the key bound on the home.
    expect(remoteOps(c, at).map((l) => (l.arg as { op: string }).op)).toEqual(["create"]);
    expect(c.inTx).toEqual([]);
    expect(c.shards[1]!.store.peek(`SELECT "owner" FROM "_ember_auth_bindings" WHERE "kind" = 'account'`)).toEqual([{ owner: id }]);
  });

  it("any other key a write on another shard sets inside a transaction is refused (D-77), as is the account link with the app's account create hook; nothing is sent, the local part rolls back", async () => {
    // Two cases: write-first on (the default) and off (the app's account create hook, `writeFirst: false`).
    for (const writeFirst of [true, false]) {
      const { c, h, run, runs } = await setup(writeFirst ? {} : { writeFirst: false });
      const at = c.log.length;
      // The user's email changed on its home, inside the transaction.
      const email = await run((tx) => tx.update({ model: "user", where: [{ field: "id", value: h.user.id }], update: { email: "moved-a7@example.com" } }));
      expect(email.failure).toMatchObject({ name: "AuthNotRoutable", message: expect.stringContaining("update user on Auth shard 1 inside a transaction sets a directory key, and only an account link is written first (D-77)") });
      const account = await run((tx) => tx.create({ model: "account", data: { userId: h.user.id, providerId: "github", accountId: "gh-a7", createdAt: new Date(), updatedAt: new Date() } }));
      if (!writeFirst) {
        expect(account.failure).toMatchObject({ name: "AuthNotRoutable", message: expect.stringContaining("an account create hook (the app's or a plugin's) could change the row after Better Auth checked it (D-77)") });
        expect(runs()).toBe(1);
      } else expect(account.failure).toBeNull();
      // The email update read its row first (it names the key's columns: does it change the key?), then was refused.
      expect(remoteOps(c, at).map((l) => `${(l.arg as { op: string }).op} ${(l.arg as { args: { model: string } }).args.model}`)).toEqual(!writeFirst ? ["findOne user"] : ["findOne user", "create account"]);
      expect(c.shards[1]!.store.peek(`SELECT "email" FROM "user" WHERE "id" = ?`, h.user.id)).toEqual([{ email: "home-a7@example.com" }]);
      expect(c.shards[1]!.store.peek(`SELECT 1 FROM "account" WHERE "accountId" = 'gh-a7'`)).toHaveLength(!writeFirst ? 0 : 1);
      expect(c.shards[0]!.store.peek(`SELECT 1 FROM "verification" WHERE "identifier" = 'a7'`)).toHaveLength(!writeFirst ? 0 : 1);
    }
  });

  it("an account create hook a plugin's init returns, or the app's own, turns write-first off: the link is refused, nothing sent (review A6 on #376)", async () => {
    const before = vi.fn(async (account: Record<string, unknown>) => ({ data: account }));
    const viaPlugin: BetterAuthPlugin = { id: "account-hook", init: () => ({ options: { databaseHooks: { account: { create: { before } } } } }) };
    for (const config of [pluginsConfig({ plugins: [viaPlugin] }), pluginsConfig({ databaseHooks: { account: { create: { before } } } })]) {
      const { c, h, run, runs } = await setup({ config });
      const at = c.log.length;
      const account = await run((tx) => tx.create({ model: "account", data: { userId: h.user.id, providerId: "github", accountId: "gh-a6", createdAt: new Date(), updatedAt: new Date() } }));
      expect(account.failure).toMatchObject({ name: "AuthNotRoutable", message: expect.stringContaining("an account create hook (the app's or a plugin's) could change the row after Better Auth checked it (D-77)") });
      expect(runs()).toBe(1);
      expect(c.log.slice(at).filter((l) => l.op === "remote")).toEqual([]);
      expect(c.shards[1]!.store.peek(`SELECT 1 FROM "account" WHERE "accountId" = 'gh-a6'`)).toEqual([]);
    }
  });

  it("an update not listed is answered from its row, read outside the transaction (c3a-4 lifted), and sent after the commit", async () => {
    const { c, h, run, runs } = await setup();
    const out = await run((tx) => tx.update({ model: "user", where: [{ field: "id", value: h.user.id }], update: { name: "renamed" } }));
    expect(out).toMatchObject({ failure: null, value: { id: h.user.id, name: "renamed", email: "home-a7@example.com" } });
    expect(runs()).toBe(2);
    expect(c.shards[1]!.store.peek(`SELECT "name" FROM "user" WHERE "id" = ?`, h.user.id)).toEqual([{ name: "renamed" }]);
    expect(c.shards[0]!.store.peek(`SELECT 1 FROM "verification" WHERE "identifier" = 'a7'`)).toHaveLength(1);
  });
});

describe("A-8: an IN merge when select leaves the order's field out", () => {
  it("orders by the sort field, or by the IN list, read from every part and dropped from the answer", async () => {
    const c = await cluster(2, { router: {}, withReferences: false });
    const a = await signUp(c, 0, "alpha@example.com", { image: "https://img/a" });
    const b1 = await signUp(c, 1, "beta@example.com");
    const b2 = await signUp(c, 1, "gamma@example.com", { image: "https://img/g" });
    const adapter = (await c.shards[0]!.auth.$context).adapter;
    const find = (o: Record<string, unknown>) => c.inRequest(0, [], () => adapter.findMany({ model: "user", ...o } as never)) as Promise<Array<Record<string, unknown>>>;
    // Sorted by name, desc, the first row only: gamma (shard 1) before alpha (shard 0), parts in input order.
    const top = await find({ where: [{ field: "id", operator: "in", value: [a.user.id, b1.user.id, b2.user.id] }], select: ["email"], sortBy: { field: "name", direction: "desc" }, limit: 1 });
    expect(top).toEqual([{ email: "gamma@example.com" }]);
    // No sort: the IN list's order, the id not selected.
    const listed = await find({ where: [{ field: "id", operator: "in", value: [b1.user.id, a.user.id, b2.user.id] }], select: ["email"] });
    expect(listed).toEqual([{ email: "beta@example.com" }, { email: "alpha@example.com" }, { email: "gamma@example.com" }]);
    // NULLs first ascending, as SQLite orders them.
    const byImage = await find({ where: [{ field: "id", operator: "in", value: [a.user.id, b2.user.id, b1.user.id] }], select: ["email"], sortBy: { field: "image", direction: "asc" } });
    expect(byImage.map((r) => r.email)).toEqual(["beta@example.com", "alpha@example.com", "gamma@example.com"]);
  });
});

describe("A-9: a directory redirect to this shard", () => {
  it("is answered from this shard's rows, with no call to itself", async () => {
    const placeKey = await importPlaceKey(KEY);
    // An email whose directory shard is 1, looked up on shard 0.
    let email = "";
    for (let i = 0; i < 256 && !email; i++) if ((await place(placeKey, `email:a9-${i}@example.com`)) % 2 === 1) email = `a9-${i}@example.com`;
    expect(email).not.toBe("");
    const calls: Array<{ shard: number; op: RemoteOp }> = [];
    const router = createRouter({
      n: 2,
      self: 0,
      placeKey: async () => placeKey,
      sql: { exec: () => ({ toArray: () => [] }) } as never,
      keys: () => [{ kind: "email", table: "user", columns: ["email"] }],
      // D answers that the key's home is shard 0 (its entry pending for shard 0's own reservation).
      remote: async (shard, op) => {
        calls.push({ shard, op });
        return op.home ? { ok: true, value: { id: "from-a-call" } } : { ok: true, home: 0 };
      },
      reserve: (_w, fn) => fn(),
    });
    const names: FieldNames = { logical: (_m, f) => f, physical: (_m, f) => f, has: () => true };
    const inner = { findOne: async () => ({ id: "from-here" }) } as unknown as InnerAdapter;
    const wrapped = router.wrap(inner, names, false);
    const out = await router.inRequest(() => wrapped.findOne({ model: "user", modelKey: "user", where: [{ field: "email", value: email, operator: "eq", connector: "AND" }] }));
    expect(out).toEqual({ value: { id: "from-here" }, failure: null });
    expect(calls.map((x) => x.shard)).toEqual([1]);
  });
});
