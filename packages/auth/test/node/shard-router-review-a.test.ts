/**
 * #217 c3a, review A on #374 (docs/design/auth-sharding.md §4.1, §4.2, §8): each test failed before its fix.
 *
 * - A-1: an API key's lookup by its hash is answered only on the shard its suffix names: `api()` routes
 *   `verifyApiKey` by the body's key, and a request not routed here by that key is refused, never answered "not found";
 * - A-3: accept-invitation with a team (its `setActiveTeam` answer is read) is refused cleanly, naming c3b;
 * - A-4: a router failure that Better Auth swallows inside a transaction stops its commit (a seeded `check()` removal);
 * - A-5: the profile-sync hook skips a `null` user;
 * - A-6: `teamMember where membershipKey` on X ≠ O ends in the pair's refusal, never a duplicate team member;
 * - A-7: a deferred write that sets a directory key is refused, naming c3b;
 * - A-8: an `IN` merge orders by its field even when `select` leaves it out;
 * - A-9: a directory lookup D redirects to this shard is answered here, with no call to itself.
 *
 * A-2 (the partial commit's retry) is in `shard-router.test.ts`, next to the test it changed.
 */
import { getCurrentAdapter, runWithTransaction } from "@better-auth/core/context";
import { createAuthEndpoint } from "better-auth/api";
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
  it("accept-invitation with a team, the invitee on another shard: refused naming c3b (setActiveTeam's answer is read), nothing committed", async () => {
    const config = pluginsConfig({ plugins: [organization({ async sendInvitationEmail() {}, teams: { enabled: true } })] });
    const c = await cluster(2, { router: {}, withReferences: false, config });
    const owner = await signUp(c, 0, "owner-team@example.com");
    const org = (await c.call(0, "createOrganization", { body: { name: "team", slug: "org-team" }, headers: owner.headers })) as { id: string };
    const team = (await c.call(0, "createTeam", { body: { name: "t", organizationId: org.id }, headers: owner.headers })) as { id: string };
    const invitee = await signUp(c, 1, "invitee-team@example.com");
    expect([shardOf(org.id, 2), shardOf(invitee.user.id, 2)]).toEqual([0, 1]);
    const inv = (await c.call(0, "createInvitation", { body: { email: invitee.user.email, role: "member", organizationId: org.id, teamId: team.id }, headers: owner.headers })) as { id: string };
    const err = await c.call(0, "acceptInvitation", { body: { invitationId: inv.id }, headers: invitee.headers }).catch((e: unknown) => e);
    expect(err).toMatchObject({ name: "AuthNotRoutable", message: expect.stringMatching(/update session on Auth shard 1 inside a transaction: .*#217 c3b/) });
    expect(String((err as Error).message)).not.toMatch(/Cannot read properties|TypeError/);
    // The transaction rolled back: no member, no team member; Better Auth's catch put the invitation back to pending.
    expect(c.shards[0]!.store.peek(`SELECT 1 FROM "member" WHERE "userId" = ?`, invitee.user.id)).toEqual([]);
    expect(c.shards[0]!.store.peek(`SELECT 1 FROM "teamMember" WHERE "userId" = ?`, invitee.user.id)).toEqual([]);
    expect(c.shards[0]!.store.peek(`SELECT "status" FROM "invitation" WHERE "id" = ?`, inv.id)).toEqual([{ status: "pending" }]);
    expect(c.shards[1]!.store.peek(`SELECT "activeOrganizationId", "activeTeamId" FROM "session" WHERE "token" = ?`, invitee.token)).toEqual([{ activeOrganizationId: null, activeTeamId: null }]);
  });
});

describe("A-4: a router failure swallowed inside a transaction", () => {
  it("stops its commit, and the request answers 500 (a seeded removal of the transaction's check is caught)", async () => {
    const other = taggedRandom(1);
    // A Better Auth-style flow: a catch inside the transaction turns the router's refusal into a fallback, then writes.
    const swallow = {
      id: "swallow",
      endpoints: {
        swallow: createAuthEndpoint("/swallow", { method: "POST" }, async (ctx) => {
          await runWithTransaction(ctx.context.adapter, async () => {
            const a = await getCurrentAdapter(ctx.context.adapter);
            try {
              await a.findOne({ model: "user", where: [{ field: "id", value: other }] });
            } catch {
              // swallowed, as a fallback would
            }
            await a.create({ model: "verification", data: { identifier: "swallowed", value: "v", expiresAt: new Date(Date.now() + 60_000) } });
          });
          return ctx.json({ ok: true });
        }),
      },
    };
    const c = await cluster(2, { router: {}, withReferences: false, config: pluginsConfig({ plugins: [swallow] }) });
    const res = await c.handle(0, new Request(`${ORIGIN}/api/auth/swallow`, { method: "POST", headers: { origin: ORIGIN, "content-type": "application/json" }, body: "{}" }));
    expect(res.status).toBe(500);
    expect(await res.json()).toMatchObject({ code: "AuthNotRoutable", message: expect.stringContaining("#217 c3b") });
    expect(c.shards[0]!.store.peek(`SELECT 1 FROM "verification" WHERE "identifier" = 'swallowed'`)).toEqual([]);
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
  it("add-team-member run on X ≠ O: the key's local miss falls to the pair lookup on O, refused in the transaction; no team member anywhere", async () => {
    const config = pluginsConfig({ plugins: [organization({ teams: { enabled: true } })] });
    const c = await cluster(2, { router: {}, withReferences: false, config });
    const owner = await signUp(c, 0, "owner-mk@example.com");
    const org = (await c.call(0, "createOrganization", { body: { name: "mk", slug: "org-mk" }, headers: owner.headers })) as { id: string };
    const team = (await c.call(0, "createTeam", { body: { name: "t", organizationId: org.id }, headers: owner.headers })) as { id: string };
    const before = c.shards[0]!.store.peek(`SELECT "id" FROM "teamMember"`);
    // Shard 1 serves it (X ≠ O = 0): every read outside the transaction is remote; the pair lookup inside is refused.
    const err = await c.call(1, "addTeamMember", { body: { teamId: team.id, userId: owner.user.id, organizationId: org.id }, headers: owner.headers }).catch((e: unknown) => e);
    expect(err).toMatchObject({ name: "AuthNotRoutable", message: expect.stringMatching(/findOne teamMember on Auth shard 0 inside a transaction needs the re-run \(#217 c3b\)/) });
    expect(c.shards[0]!.store.peek(`SELECT "id" FROM "teamMember"`)).toEqual(before);
    expect(c.shards[1]!.store.peek(`SELECT "id" FROM "teamMember"`)).toEqual([]);
    // On O the same call adds the member once.
    const added = (await c.call(0, "addTeamMember", { body: { teamId: team.id, userId: owner.user.id, organizationId: org.id }, headers: owner.headers })) as { teamId: string };
    expect(added).toMatchObject({ teamId: team.id, userId: owner.user.id });
    expect(c.shards[0]!.store.peek(`SELECT 1 FROM "teamMember" WHERE "teamId" = ? AND "userId" = ?`, team.id, owner.user.id)).toHaveLength(1);
  });
});

describe("A-7: a deferred write that sets a directory key, or an update not listed", () => {
  it("is refused naming c3b, nothing is sent after the commit, and the local part rolls back", async () => {
    const c = await cluster(2, { router: {}, withReferences: false });
    const h = await signUp(c, 1, "home-a7@example.com");
    const ctx = await c.shards[0]!.auth.$context;
    const at = c.log.length;
    const run = (write: (tx: Parameters<Parameters<typeof ctx.adapter.transaction>[0]>[0]) => Promise<unknown>) =>
      c.shards[0]!.router!.inRequest(() =>
        ctx.adapter.transaction(async (tx) => {
          await tx.create({ model: "verification", data: { identifier: "a7", value: "v", expiresAt: new Date(Date.now() + 60_000) } });
          await write(tx);
        }),
      );
    // An account of the user on shard 1, with its (providerId, accountId) (a directory key).
    const created = await run((tx) => tx.create({ model: "account", data: { userId: h.user.id, providerId: "github", accountId: "gh-a7" } }));
    expect(created.failure).toMatchObject({ name: "AuthNotRoutable", message: expect.stringContaining("sets a directory key, which needs the re-run (#217 c3b)") });
    // The user renamed on its home: an update no caller is listed for (its answer would be null).
    const updated = await run((tx) => tx.update({ model: "user", where: [{ field: "id", value: h.user.id }], update: { name: "renamed" } }));
    expect(updated.failure).toMatchObject({ name: "AuthNotRoutable", message: expect.stringContaining("a deferred update answers no row") });
    expect(remoteOps(c, at)).toEqual([]);
    expect(c.shards[0]!.store.peek(`SELECT 1 FROM "verification" WHERE "identifier" = 'a7'`)).toEqual([]);
    expect(c.shards[1]!.store.peek(`SELECT "name" FROM "user" WHERE "id" = ?`, h.user.id)).toEqual([{ name: "home-a7" }]);
    expect(c.shards[1]!.store.peek(`SELECT 1 FROM "account" WHERE "accountId" = 'gh-a7'`)).toEqual([]);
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
