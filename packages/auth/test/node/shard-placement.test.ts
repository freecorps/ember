/**
 * #217 c1 (docs/design/auth-sharding.md §2.2–§2.3, §18 c1 row): placement on Auth shards, on a real `betterAuth` with
 * Ember's DO SQLite adapter over `node:sqlite`, as one shard X of N.
 *
 * - generators under the adapter's create scope and outside it;
 * - the session hook sets id and token from the user id's bucket, after the app's own hook;
 * - every placement hook reads the owner's bucket (user rows, org rows, team members), and a legacy user's new rows take
 *   bucket 0 (shard 0 at every N);
 * - users by their email's bucket (high bits kept), anonymous users on X, `jwks` (the JWS `kid`) and magic-link
 *   tokens on X;
 * - N = 1: no hook, and ids and tokens byte-identical to today's under a seeded random source;
 * - Better Auth's paths gated on `advanced.database.generateId` behave as at N = 1 (review A F2, F3): one OTP row per
 *   email, invitations accepted without a verified email;
 * - API keys (D-71): Ember's `apiKey` tags keys with their owner's shard at N > 1, is byte-identical at N = 1, and one
 *   imported from `@better-auth/api-key` is refused at N > 1.
 */
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { betterAuth, type BetterAuthOptions } from "better-auth";
import { apiKey as betterAuthApiKey } from "@better-auth/api-key";
import { anonymous, emailOTP, magicLink, organization, twoFactor } from "better-auth/plugins";
import { decodeProtectedHeader } from "jose";
import { afterEach, describe, expect, it, vi } from "vitest";
import { doSqliteAdapter, type SqlExecutor, type SqlValue } from "../../src/adapter.ts";
import { migrate, type SqlLike } from "../../src/ddl.ts";
import { defineAuth, type EmberAuthConfig } from "../../src/define.ts";
import { resolveAuthOptions } from "../../src/options.ts";
import { apiKey } from "../../src/plugins.ts";
import { bucketOfApiKey, bucketOfTag, importPlaceKey, keepHighBits, place, queryShard, randomAlnum, routeShard, shardOf, TAGGED_LENGTH } from "../../src/routing.ts";
import { shardLayoutOf, withTestShards } from "../../src/shards/flag.ts";
import { createPlacement, type ShardHooks } from "../../src/shards/placement.ts";

const KEY = "0f".repeat(32);
const SECRET = "shards-secret-shards-secret-shards-secret-0123456789";
const ORIGIN = "https://app.example";

function sqlite() {
  const db = new DatabaseSync(":memory:");
  const bind = (v: unknown): SQLInputValue => (v instanceof ArrayBuffer ? new Uint8Array(v) : typeof v === "boolean" ? (v ? 1 : 0) : v === undefined ? null : (v as SQLInputValue));
  const run = (q: string, params: unknown[]) => {
    const st = db.prepare(q);
    if (st.columns().length) return { rows: st.all(...params.map(bind)) as Record<string, unknown>[], changes: 0 };
    const r = st.run(...params.map(bind));
    return { rows: [], changes: Number(r.changes) };
  };
  const sql: SqlLike = {
    exec(q, ...params) {
      const { rows } = run(q, params);
      return { toArray: () => rows };
    },
  };
  let savepoints = 0;
  const executor: SqlExecutor = {
    exec: (q: string, params: SqlValue[]) => {
      const { rows, changes } = run(q, params);
      return { rows, rowsWritten: changes, changes };
    },
    reportsChanges: true,
    async transaction(fn) {
      const name = `tx_${++savepoints}`;
      db.exec(`SAVEPOINT ${name}`);
      try {
        const r = await fn(executor);
        db.exec(`RELEASE ${name}`);
        return r;
      } catch (e) {
        db.exec(`ROLLBACK TO ${name}`);
        db.exec(`RELEASE ${name}`);
        throw e;
      }
    },
  };
  return { db, sql, executor };
}

const magicTokens: string[] = [];
const appSessionHook = { calls: 0, token: undefined as string | undefined, refuse: false };
const config = defineAuth({
  emailAndPassword: { enabled: true },
  rateLimit: { enabled: false },
  databaseHooks: {
    session: {
      create: {
        // The app's own hook: it runs first, and Ember's tagged id and token win over what it returns.
        async before(session: Record<string, unknown>) {
          appSessionHook.calls++;
          if (appSessionHook.refuse) return false;
          return appSessionHook.token ? { data: { ...session, token: appSessionHook.token } } : undefined;
        },
      },
    },
  },
  plugins: [
    organization({ teams: { enabled: true }, async sendInvitationEmail() {} }),
    magicLink({ async sendMagicLink({ token }) { magicTokens.push(token); } }),
    anonymous(),
    emailOTP({ async sendVerificationOTP() {} }),
    twoFactor(),
    apiKey(),
  ],
}) as EmberAuthConfig;

/** A Better Auth instance as Auth shard `self` of `n` (no `shards` hooks at all when `hooks` is null: N = 1). */
async function shard(o: { n: number; self: number | null; hooks?: "none" | "placement"; cfg?: EmberAuthConfig }) {
  const store = sqlite();
  const placeKey = importPlaceKey(KEY);
  const placement = o.hooks === "none" ? null : createPlacement({ n: o.n, self: o.self, placeKey: () => placeKey });
  const options = resolveAuthOptions(o.cfg ?? config, {
    project: "acme",
    secret: SECRET,
    baseURL: ORIGIN,
    database: doSqliteAdapter(store.executor, placement ? { placement } : {}),
    ...(placement ? { shards: placement } : {}),
  });
  migrate(store.sql, options);
  const auth = betterAuth(options);
  // Every endpoint, plugins' included, typed loosely (Better Auth's inferred type of this config omits the plugins').
  const api = auth.api as unknown as Api;
  const rows = (table: string) => store.db.prepare(`SELECT * FROM "${table}"`).all() as Record<string, unknown>[];
  return { auth, api, options, store, rows, placement, placeKey: await placeKey };
}

/** The endpoints these tests call. */
type Endpoint = (input?: unknown) => Promise<any>;
type Api = Record<
  | "signUpEmail"
  | "signInEmail"
  | "createOrganization"
  | "createInvitation"
  | "acceptInvitation"
  | "createTeam"
  | "addTeamMember"
  | "signInAnonymous"
  | "getToken"
  | "signInMagicLink"
  | "sendVerificationOTP"
  | "enableTwoFactor"
  | "createApiKey",
  Endpoint
>;

/** mulberry32 behind `crypto.getRandomValues`: two runs draw the same bytes. */
function seed(s: number) {
  let a = s >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return (t ^ (t >>> 14)) >>> 0;
  };
  const webcrypto = (globalThis as unknown as { crypto: { getRandomValues(a: ArrayBufferView): ArrayBufferView } }).crypto;
  vi.spyOn(webcrypto, "getRandomValues").mockImplementation((arr: ArrayBufferView) => {
    const bytes = new Uint8Array(arr.buffer, arr.byteOffset, arr.byteLength);
    for (let i = 0; i < bytes.length; i++) bytes[i] = next() & 0xff;
    return arr;
  });
}

const bearer = (token: string) => new Headers({ authorization: `Bearer ${token}`, origin: ORIGIN });
const userBucket = async (k: CryptoKey, email: string, self: number, n: number) => keepHighBits(await place(k, "email:" + email.toLowerCase()), self, n);

afterEach(() => {
  appSessionHook.calls = 0;
  appSessionHook.token = undefined;
  appSessionHook.refuse = false;
  vi.restoreAllMocks();
});

describe("generators (§2.2)", () => {
  it("under the create scope: the scope's bucket; outside it: a random bucket of this shard", async () => {
    const p = createPlacement({ n: 8, self: 3, placeKey: () => importPlaceKey(KEY) });
    const owner = "e00a" + randomAlnum(29); // bucket 10
    const inScope = await p.aroundCreate("session", { userId: owner }, async () => p.generateId({ model: "session" }));
    expect(inScope.length).toBe(TAGGED_LENGTH);
    expect(bucketOfTag(inScope)).toBe(10);
    for (let i = 0; i < 50; i++) {
      const out = p.generateId({ model: "user" });
      expect(out.length).toBe(TAGGED_LENGTH);
      expect(bucketOfTag(out)! % 8).toBe(3);
    }
    // The scope ends with the create: a later id is outside it again.
    expect(bucketOfTag(p.generateId({ model: "session" }))! % 8).toBe(3);
  });

  it("a rate-limit row: place(\"rl:\" + key)'s high bits on this shard, which is place itself on its own shard (D-c9)", async () => {
    const k = await importPlaceKey(KEY);
    const v = await place(k, "rl:1.2.3.4/sign-in/email");
    for (const self of [0, 5, v % 8]) {
      const p = createPlacement({ n: 8, self, placeKey: async () => k });
      const id = await p.aroundCreate("rateLimit", { key: "1.2.3.4/sign-in/email" }, async () => p.generateId({ model: "rateLimit" }));
      expect(bucketOfTag(id)).toBe(keepHighBits(v, self, 8));
      expect(bucketOfTag(id)! % 8).toBe(self);
    }
    const home = createPlacement({ n: 8, self: v % 8, placeKey: async () => k });
    expect(bucketOfTag(await home.aroundCreate("rateLimit", { key: "1.2.3.4/sign-in/email" }, async () => home.generateId({ model: "rateLimit" })))).toBe(v);
  });

  it("an object that is none of the N shards creates nothing", async () => {
    const p = createPlacement({ n: 4, self: null, placeKey: () => importPlaceKey(KEY) });
    expect(() => p.generateId({ model: "user" })).toThrow(/not one of the Auth shards/);
    await expect(p.aroundCreate("user", { email: "a@b.c" }, async () => 1)).rejects.toThrow(/not one of the Auth shards/);
  });
});

describe("placement on shard X of N (§2.3)", () => {
  const n = 8;
  const self = 5;

  it("a sign-up: the user in its email's bucket on X, its session (id and token) and account in the user's", async () => {
    const s = await shard({ n, self });
    const email = "Alice@Example.com";
    const r = await s.api.signUpEmail({ body: { email, password: "password-123456", name: "Alice" } });
    const v = await userBucket(s.placeKey, email, self, n);
    expect(bucketOfTag(r.user.id)).toBe(v);
    expect(shardOf(r.user.id, n)).toBe(self);
    expect(bucketOfTag(r.token)).toBe(v);
    const [session] = s.rows("session");
    expect(bucketOfTag(session!.id)).toBe(v);
    expect(session!.token).toBe(r.token);
    const [account] = s.rows("account");
    expect(account!.userId).toBe(r.user.id);
    expect(bucketOfTag(account!.id)).toBe(v);
    // A second session (a sign-in) is placed the same way.
    const again = await s.api.signInEmail({ body: { email, password: "password-123456" } });
    expect(bucketOfTag(again.token)).toBe(v);
    expect(s.rows("session").every((x) => bucketOfTag(x.id) === v && bucketOfTag(x.token) === v)).toBe(true);
  });

  it("the session hook runs after the app's own: Ember's id and token win, and the app can still refuse", async () => {
    const s = await shard({ n, self });
    appSessionHook.token = "app-chosen-token";
    const r = await s.api.signUpEmail({ body: { email: "hook@x.test", password: "password-123456", name: "H" } });
    expect(appSessionHook.calls).toBe(1);
    expect(r.token).not.toBe("app-chosen-token");
    expect(bucketOfTag(r.token)).toBe(bucketOfTag(r.user.id));
    appSessionHook.refuse = true;
    await expect(s.api.signInEmail({ body: { email: "hook@x.test", password: "password-123456" } })).rejects.toThrow();
    expect(s.rows("session")).toHaveLength(1);
  });

  it("organization rows: the org by its slug's bucket on X, members, invitations, teams and team members in the org's", async () => {
    const s = await shard({ n, self });
    const { token, user } = await s.api.signUpEmail({ body: { email: "owner@org.test", password: "password-123456", name: "O" } });
    const headers = bearer(token);
    const org = (await s.api.createOrganization({ body: { name: "Acme", slug: "acme-co" }, headers }))!;
    const vo = keepHighBits(await place(s.placeKey, "slug:acme-co"), self, n);
    expect(bucketOfTag(org.id)).toBe(vo);
    const members = s.rows("member");
    expect(members).toHaveLength(1);
    expect(bucketOfTag(members[0]!.id)).toBe(vo);
    const inv = await s.api.createInvitation({ body: { email: "guest@org.test", role: "member", organizationId: org.id }, headers });
    expect(bucketOfTag(inv.id)).toBe(vo);
    const team = await s.api.createTeam({ body: { name: "Core", organizationId: org.id }, headers });
    expect(bucketOfTag(team.id)).toBe(vo);
    await s.api.addTeamMember({ body: { teamId: team.id, userId: user.id }, headers });
    const tms = s.rows("teamMember");
    expect(tms.length).toBeGreaterThan(0);
    for (const tm of tms) expect(bucketOfTag(tm.id)).toBe(vo);
  });

  it("a legacy (untagged) user's new rows take bucket 0: shard 0 at every N, from any executing shard", async () => {
    const s = await shard({ n, self });
    const ctx = await s.auth.$context;
    const legacyId = randomAlnum(32);
    s.store.db.prepare(`INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, 'L', 'legacy@x.test', 0, ?, ?)`).run(legacyId, new Date().toISOString(), new Date().toISOString());
    const session = await ctx.internalAdapter.createSession(legacyId);
    expect(bucketOfTag(session.id)).toBe(0);
    expect(bucketOfTag(session.token)).toBe(0);
    const account = await ctx.internalAdapter.linkAccount({ userId: legacyId, providerId: "github", accountId: "gh-1" });
    expect(bucketOfTag(account.id)).toBe(0);
    for (const m of [2, 4, 8, 64]) expect(shardOf(session.token, m)).toBe(0);
  });

  it("an anonymous user on X; jwks (the JWS kid) and magic-link tokens on X", async () => {
    const s = await shard({ n, self });
    const anon = await s.api.signInAnonymous({ headers: new Headers({ origin: ORIGIN }) });
    expect(shardOf(anon!.user.id, n)).toBe(self);
    expect(bucketOfTag(anon!.token)).toBe(bucketOfTag(anon!.user.id));
    const { token } = await s.api.signUpEmail({ body: { email: "kid@x.test", password: "password-123456", name: "K" } });
    const { token: jwt } = await s.api.getToken({ headers: bearer(token) });
    const kid = decodeProtectedHeader(jwt).kid;
    expect(bucketOfTag(kid)).toBe(self);
    expect(s.rows("jwks").map((r) => r.id)).toEqual([kid]);
    await s.api.signInMagicLink({ body: { email: "kid@x.test" }, headers: new Headers({ origin: ORIGIN }) });
    const mt = magicTokens.at(-1)!;
    expect(mt.length).toBe(TAGGED_LENGTH);
    expect(bucketOfTag(mt)).toBe(self);
    // The verification row is local, in this shard's own bucket.
    for (const v of s.rows("verification")) expect(bucketOfTag(v.id)).toBe(self);
  });

  it("rows owned by a user or an organization id take the owner's bucket: apikey, twoFactor, subscription and the rest", async () => {
    const s = await shard({ n, self });
    const { token, user } = await s.api.signUpEmail({ body: { email: "owner@keys.test", password: "password-123456", name: "K" } });
    const v = bucketOfTag(user.id)!;
    await s.api.createApiKey({ body: { userId: user.id } });
    expect(s.rows("apikey").map((r) => bucketOfTag(r.id))).toEqual([v]);
    await s.api.enableTwoFactor({ body: { password: "password-123456" }, headers: bearer(token) });
    expect(s.rows("twoFactor").map((r) => bucketOfTag(r.id))).toEqual([v]);
    // The models no plugin here creates, by the same rule (§4.1's placement field), from another shard.
    const owner = "e00a" + randomAlnum(29); // bucket 10: shard 2 of 8, not X
    const p = createPlacement({ n, self, placeKey: () => importPlaceKey(KEY) });
    for (const [model, data] of [
      ["subscription", { referenceId: owner }],
      ["apikey", { referenceId: owner }],
      ["passkey", { userId: owner }],
      ["walletAddress", { userId: owner }],
      ["ssoProvider", { userId: owner }],
      ["ssoProvider", { organizationId: owner, userId: "e001" + randomAlnum(29) }],
      ["someOtherPluginModel", { referenceId: owner }],
    ] as const) {
      expect(bucketOfTag(await p.aroundCreate(model, data, async () => p.generateId({ model }))), model).toBe(10);
    }
  });

  it("a create carrying its own id: a verification row keeps it, an invitation's is drawn again in its bucket, any other is refused", async () => {
    const p = createPlacement({ n, self, placeKey: () => importPlaceKey(KEY) });
    const owner = "e00a" + randomAlnum(29);
    const seen: Record<string, unknown>[] = [];
    const run = async (data: Record<string, unknown>) => (seen.push(data), data.id);
    // Better Auth's deterministic verification id (one row per identifier, F2) is kept.
    expect(await p.aroundCreate("verification", { id: "deterministic-id", identifier: "x" }, run)).toBe("deterministic-id");
    // The invitation id Better Auth drew before the create (outside the scope): drawn again in the org's bucket.
    const inv = await p.aroundCreate("invitation", { id: randomAlnum(32), organizationId: owner }, run);
    expect(bucketOfTag(inv)).toBe(10);
    // Ember's own session id (the session hook's) is in the bucket: kept.
    const sid = "e00a" + randomAlnum(29);
    expect(await p.aroundCreate("session", { id: sid, userId: owner }, run)).toBe(sid);
    // Any other id (an app hook's own, F11) would route its row elsewhere: refused.
    await expect(p.aroundCreate("user", { id: randomAlnum(32), email: "a@b.c" }, run)).rejects.toThrow(/its own id on Auth shards/);
    await expect(p.aroundCreate("session", { id: "e001" + randomAlnum(29), userId: owner }, run)).rejects.toThrow(/its own id/);
    // On shard 0 a legacy (untagged) id is kept, where legacy ids route (an import of existing rows); a tagged id naming
    // another bucket is still refused there.
    const zero = createPlacement({ n, self: 0, placeKey: () => importPlaceKey(KEY) });
    const legacyId = randomAlnum(32);
    expect(await zero.aroundCreate("user", { id: legacyId, email: "imported@x.test" }, run)).toBe(legacyId);
    expect(await zero.aroundCreate("account", { id: legacyId, userId: randomAlnum(32) }, run)).toBe(legacyId);
    await expect(zero.aroundCreate("account", { id: "e00a" + randomAlnum(29), userId: randomAlnum(32) }, run)).rejects.toThrow(/its own id/);
    const cfg = defineAuth({
      emailAndPassword: { enabled: true },
      databaseHooks: { user: { create: { before: async (u: Record<string, unknown>) => ({ data: { ...u, id: randomAlnum(32) } }) } } },
    }) as EmberAuthConfig;
    const s = await shard({ n, self, cfg });
    await expect(s.api.signUpEmail({ body: { email: "own-id@x.test", password: "password-123456", name: "I" } })).rejects.toThrow();
    expect(s.rows("user")).toEqual([]);
  });

  it("rebuilds only the magic-link endpoints: the rest of the app's plugin object is kept (review A F10)", () => {
    const rateLimit = [{ pathMatcher: (path: string) => path === "/sign-in/magic-link", window: 10, max: 1 }];
    const wrapped = { ...magicLink({ sendMagicLink: async () => {} }), rateLimit };
    const cfg = defineAuth({ plugins: [wrapped] }) as EmberAuthConfig;
    const on = resolveAuthOptions(cfg, { project: "acme", secret: SECRET, baseURL: ORIGIN, shards: createPlacement({ n, self, placeKey: () => importPlaceKey(KEY) }) });
    const ml = on.plugins!.find((p) => p.id === "magic-link")!;
    expect(ml.rateLimit).toBe(rateLimit);
    expect(ml.endpoints).not.toBe(wrapped.endpoints);
  });

  it("refuses an app's own id generator and magic-link generateToken", async () => {
    const custom = defineAuth({ emailAndPassword: { enabled: true }, advanced: { database: { generateId: () => "x" } } }) as EmberAuthConfig;
    await expect(shard({ n, self, cfg: custom })).rejects.toThrow(/advanced\.database\.generateId/);
    const legacyGen = defineAuth({ emailAndPassword: { enabled: true }, advanced: { generateId: () => "x" } as BetterAuthOptions["advanced"] }) as EmberAuthConfig;
    await expect(shard({ n, self, cfg: legacyGen })).rejects.toThrow(/advanced\.generateId/);
    const ml = defineAuth({ plugins: [magicLink({ sendMagicLink: async () => {}, generateToken: () => "t" })] }) as EmberAuthConfig;
    await expect(shard({ n, self, cfg: ml })).rejects.toThrow(/generateToken/);
  });
});

describe("N = 1 is today's (§2.2, §15 row 5)", () => {
  /** What the Auth DO builds for `settings`: hooks only for a layout with N > 1 (`worker.ts`). */
  const hooksFor = (settings: object): "none" | "placement" => (shardLayoutOf(settings) ? "placement" : "none");

  async function run(settings: object) {
    const s = await shard({ n: 1, self: 0, hooks: hooksFor(settings) });
    expect(s.options.advanced?.database?.generateId).toBeUndefined();
    const r = await s.api.signUpEmail({ body: { email: "same@x.test", password: "password-123456", name: "S" } });
    const ids = { user: r.user.id, token: r.token, session: s.rows("session")[0]!.id, account: s.rows("account")[0]!.id };
    return ids;
  }

  it("the flag at N = 1 installs no hook, and ids and tokens are byte-identical to the flag off", async () => {
    seed(42);
    const off = await run({ project: "acme" });
    vi.restoreAllMocks();
    seed(42);
    const one = await run(withTestShards({ project: "acme" }, { shards: 1 }));
    expect(one).toEqual(off);
    for (const v of Object.values(off)) {
      expect(v).toMatch(/^[A-Za-z0-9]{32}$/);
      expect(bucketOfTag(v)).toBeUndefined();
    }
  });

  it("the options at N = 1 are the flag-off options: no generator, the app's session hook as written, the same plugins", () => {
    const base = { project: "acme", secret: SECRET, baseURL: ORIGIN };
    const off = resolveAuthOptions(config, base);
    expect(shardLayoutOf(withTestShards({}, { shards: 1 }))).toBeNull();
    expect(off.advanced?.database).toBeUndefined();
    expect(off.databaseHooks).toBe((config as BetterAuthOptions).databaseHooks);
    const on = resolveAuthOptions(config, { ...base, shards: createPlacement({ n: 4, self: 0, placeKey: () => importPlaceKey(KEY) }) as ShardHooks });
    // N > 1 adds only the context's tagged generator, and sets no `advanced.database.generateId` (F2, F3 of review A).
    expect(on.plugins!.map((p) => p.id)).toEqual([...off.plugins!.map((p) => p.id), "ember-shards"]);
    expect(on.advanced?.database?.generateId).toBeUndefined();
    expect(on.databaseHooks?.session?.create?.before).not.toBe((config as BetterAuthOptions).databaseHooks?.session?.create?.before);
  });
});

describe("Better Auth's paths gated on the id option behave at N > 1 as at N = 1 (review A F2, F3)", () => {
  const off = () => shard({ n: 1, self: 0, hooks: "none" });
  const on = () => shard({ n: 4, self: 0 });

  it("two concurrent OTP sends for one email leave one verification row, as at N = 1 (P1)", async () => {
    const counts: Record<string, number> = {};
    for (const [name, mk] of [["off", off], ["on", on]] as const) {
      const s = await mk();
      const send = () => s.api.sendVerificationOTP({ body: { email: "v@x.test", type: "sign-in" } });
      await Promise.all([send(), send()]);
      counts[name] = s.rows("verification").length;
    }
    expect(counts).toEqual({ off: 1, on: 1 });
  });

  it("an invitee with an unverified email accepts an invitation, as at N = 1 (P2)", async () => {
    const out: Record<string, string> = {};
    for (const [name, mk] of [["off", off], ["on", on]] as const) {
      const s = await mk();
      const owner = await s.api.signUpEmail({ body: { email: "own@x.test", password: "password-123456", name: "O" } });
      const org = await s.api.createOrganization({ body: { name: "A", slug: "a-" + name }, headers: bearer(owner.token) });
      const inv = await s.api.createInvitation({ body: { email: "guest@x.test", role: "member", organizationId: org.id }, headers: bearer(owner.token) });
      if (name === "on") expect(bucketOfTag(inv.id)).toBe(bucketOfTag(org.id));
      const guest = await s.api.signUpEmail({ body: { email: "guest@x.test", password: "password-123456", name: "G" } });
      try {
        await s.api.acceptInvitation({ body: { invitationId: inv.id }, headers: bearer(guest.token) });
        out[name] = "accepted";
      } catch (e) {
        out[name] = String((e as { body?: { code?: string } }).body?.code ?? e);
      }
    }
    expect(out).toEqual({ off: "accepted", on: "accepted" });
  });

  it("the synthetic user of a hidden duplicate is tagged on X, like a real new user (c1-5)", async () => {
    const cfg = defineAuth({ emailAndPassword: { enabled: true, requireEmailVerification: true } }) as EmberAuthConfig;
    const s = await shard({ n: 8, self: 5, cfg });
    const body = { email: "dup@x.test", password: "password-123456", name: "D" };
    const real = await s.api.signUpEmail({ body });
    const synthetic = await s.api.signUpEmail({ body });
    expect(s.rows("user")).toHaveLength(1);
    for (const id of [real.user.id, synthetic.user.id]) {
      expect(id.length).toBe(TAGGED_LENGTH);
      expect(shardOf(id, 8)).toBe(5);
    }
    expect(synthetic.user.id).not.toBe(real.user.id);
  });
});

describe("API keys (D-71)", () => {
  it("a key minted at N = 4 ends with its owner's shard suffix, and routes to its owner's shard", async () => {
    const s = await shard({ n: 4, self: 2 });
    const { user, token } = await s.api.signUpEmail({ body: { email: "keys@x.test", password: "password-123456", name: "K" } });
    const v = bucketOfTag(user.id)!;
    for (const created of [await s.api.createApiKey({ body: { userId: user.id } }), await s.api.createApiKey({ body: {}, headers: bearer(token) })]) {
      const key = created.key as string;
      expect(bucketOfApiKey(key)).toBe(v);
      expect(key).toMatch(/^[A-Za-z]{64}-e[0-9a-z]{3}$/);
      const route = { project: "acme", n: 4, apiKeyHeader: "x-api-key" };
      expect(routeShard({ ...route, route: "/get-session", headers: new Headers({ "x-api-key": key }) })).toBe(2);
      expect(routeShard({ ...route, route: "/get-session", headers: new Headers({ authorization: `Bearer ${key}` }) })).toBe(2);
      expect(queryShard({ token: key }, route)).toBe(2);
    }
    expect(s.rows("apikey").map((r) => bucketOfTag(r.id))).toEqual([v, v]);
  });

  it("wraps an app's own key generator, and a legacy owner's keys route to shard 0", async () => {
    const cfg = defineAuth({ emailAndPassword: { enabled: true }, plugins: [apiKey({ customKeyGenerator: () => "app_" + "k".repeat(40) })] }) as EmberAuthConfig;
    const s = await shard({ n: 4, self: 1, cfg });
    const { user } = await s.api.signUpEmail({ body: { email: "app-key@x.test", password: "password-123456", name: "A" } });
    const created = await s.api.createApiKey({ body: { userId: user.id } });
    expect(created.key).toBe(`app_${"k".repeat(40)}-e${(bucketOfTag(user.id)!).toString(36).padStart(3, "0")}`);
    const legacy = randomAlnum(32);
    s.store.db.prepare(`INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) VALUES (?, 'L', 'legacy-key@x.test', 0, ?, ?)`).run(legacy, new Date().toISOString(), new Date().toISOString());
    expect(bucketOfApiKey((await s.api.createApiKey({ body: { userId: legacy } })).key)).toBe(0);
  });

  it("refuses an apiKey imported from @better-auth/api-key at N > 1, and accepts it at N = 1", async () => {
    const cfg = defineAuth({ emailAndPassword: { enabled: true }, plugins: [betterAuthApiKey()] }) as EmberAuthConfig;
    await expect(shard({ n: 4, self: 0, cfg })).rejects.toThrow(/import apiKey from "@freecorps\/ember-auth\/plugins"/);
    const one = await shard({ n: 1, self: 0, hooks: hooksOf(withTestShards({}, { shards: 1 })), cfg });
    const { user } = await one.api.signUpEmail({ body: { email: "n1@x.test", password: "password-123456", name: "N" } });
    expect(bucketOfApiKey((await one.api.createApiKey({ body: { userId: user.id } })).key)).toBeUndefined();
  });

  it("keys at N = 1 are byte-identical to today's, with Ember's apiKey or Better Auth's", async () => {
    const keyOf = async (plugin: ReturnType<typeof apiKey>, settings: object) => {
      seed(7);
      const cfg = defineAuth({ emailAndPassword: { enabled: true }, plugins: [plugin] }) as EmberAuthConfig;
      const s = await shard({ n: 1, self: 0, hooks: hooksOf(settings), cfg });
      const { user } = await s.api.signUpEmail({ body: { email: "same-key@x.test", password: "password-123456", name: "S" } });
      const key = (await s.api.createApiKey({ body: { userId: user.id } })).key as string;
      vi.restoreAllMocks();
      return key;
    };
    const today = await keyOf(betterAuthApiKey(), { project: "acme" });
    expect(today).toMatch(/^[A-Za-z]{64}$/);
    expect(await keyOf(apiKey(), { project: "acme" })).toBe(today);
    expect(await keyOf(apiKey(), withTestShards({ project: "acme" }, { shards: 1 }))).toBe(today);
  });
});

/** What the Auth DO builds for `settings`: hooks only for a layout with N > 1 (`worker.ts`). */
function hooksOf(settings: object): "none" | "placement" {
  return shardLayoutOf(settings) ? "placement" : "none";
}
