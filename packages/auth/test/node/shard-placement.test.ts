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
 * - N = 1: no hook, and ids and tokens byte-identical to today's under a seeded random source.
 */
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { betterAuth, type BetterAuthOptions } from "better-auth";
import { anonymous, magicLink, organization } from "better-auth/plugins";
import { decodeProtectedHeader } from "jose";
import { afterEach, describe, expect, it, vi } from "vitest";
import { doSqliteAdapter, type SqlExecutor, type SqlValue } from "../../src/adapter.ts";
import { migrate, type SqlLike } from "../../src/ddl.ts";
import { defineAuth, type EmberAuthConfig } from "../../src/define.ts";
import { resolveAuthOptions } from "../../src/options.ts";
import { bucketOfTag, importPlaceKey, keepHighBits, place, randomAlnum, shardOf, TAGGED_LENGTH } from "../../src/routing.ts";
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
    database: doSqliteAdapter(store.executor, placement ? { aroundCreate: placement.aroundCreate } : {}),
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
type Api = Record<"signUpEmail" | "signInEmail" | "createOrganization" | "createInvitation" | "createTeam" | "addTeamMember" | "signInAnonymous" | "getToken" | "signInMagicLink", Endpoint>;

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

  it("a legacy (untagged) user's new rows take bucket 0: shard 0 at every N", async () => {
    const s = await shard({ n, self: 0 });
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
    expect(on.plugins!.map((p) => p.id)).toEqual(off.plugins!.map((p) => p.id));
    expect(typeof on.advanced?.database?.generateId).toBe("function");
    expect(on.databaseHooks?.session?.create?.before).not.toBe((config as BetterAuthOptions).databaseHooks?.session?.create?.before);
  });
});
