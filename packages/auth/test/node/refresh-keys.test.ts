/**
 * #217 slice b1 (docs/design/auth-refresh.md §9): the Worker minter against Better Auth's own `getJwtToken`, and the
 * Auth DO's key handoff (`refresh/keys.ts`), on a real `betterAuth` with Ember's DO SQLite adapter over `node:sqlite`.
 *
 * - Differential property test: random users, sessions, organizations, `claims` functions (registered names
 *   included), TTLs and secret generations; `/token` (Better Auth) and `mintJwt` (the Worker) give the same header and
 *   the same payload modulo `iat`/`exp`, and both verify against the same JWKS.
 * - Keys: `signingKey()`'s material under the legacy secret and `EMBER_AUTH_SECRET_R<n>`, a missing JWT key minted,
 *   the grant key generated once, wrapped at rest, stable across boots; the re-wrap of D-b12 across three
 *   `--auth-secret` rotations; a grant key under a deleted generation reported, never silent.
 */
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { betterAuth } from "better-auth";
import { toExpJWT } from "better-auth/plugins/jwt";
import { organization } from "better-auth/plugins";
import { createLocalJWKSet, decodeJwt, decodeProtectedHeader, jwtVerify, type JSONWebKeySet } from "jose";
import { describe, expect, it } from "vitest";
import { doSqliteAdapter, type SqlExecutor, type SqlValue } from "../../src/adapter.ts";
import { migrate, type SqlLike } from "../../src/ddl.ts";
import { defineAuth, type AuthSession } from "../../src/define.ts";
import { resolveAuthOptions } from "../../src/options.ts";
import { REGISTERED_CLAIMS } from "../../src/refresh/claims.ts";
import { withoutRegisteredClaims } from "../../src/refresh/claims.ts";
import {
  generationOf,
  GrantKeyUnreadable,
  JWKS_BATCH,
  JWKS_RECOVERY_META,
  jwksGraceMs,
  jwksNames,
  keyStatus,
  loadSigningKey,
  maintainJwks,
  missingKids,
  newestFirst,
  newestLiveJwk,
  planRewrap,
  publishedKids,
  readGrantKey,
  rewrapKeys,
  rotateJwkRows,
  secretConfigOf,
  UNPUBLISHED_JWKS_TABLE,
  wrappedJwk,
  type SecretConfig,
} from "../../src/refresh/keys.ts";
import { importSigningKey, mintJwt, mintPayload, SigningKeyImports } from "../../src/refresh/mint.ts";
import { jwtTtlSeconds, staticIssuer } from "../../src/settings.ts";

const ORIGIN = "https://app.example";
const BASE = "base-secret-base-secret-base-secret-0123456789";
const gen = (n: number) => `generation-${n}-secret-generation-${n}-secret-0123456789`;

/** A seeded PRNG (mulberry32): a failure names its seed. */
function rng(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return { next, int: (n: number) => Math.floor(next() * n), pick: <T>(xs: readonly T[]) => xs[Math.floor(next() * xs.length)]! };
}

/** `node:sqlite` as the DO's `SqlStorage` (`SqlLike`) and as the adapter's executor. */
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
  const executor: SqlExecutor = {
    exec(q: string, params: SqlValue[]) {
      const { rows, changes } = run(q, params);
      return { rows, rowsWritten: changes, changes };
    },
    reportsChanges: true,
  };
  /** The same executor with transactions of its own, as the DO's (`sqlStorageExecutor(sql, transaction)`). */
  const transactional: SqlExecutor = {
    ...executor,
    async transaction(fn) {
      db.exec("SAVEPOINT ember_tx");
      try {
        const r = await fn(transactional);
        db.exec("RELEASE ember_tx");
        return r;
      } catch (e) {
        db.exec("ROLLBACK TO ember_tx");
        db.exec("RELEASE ember_tx");
        throw e;
      }
    },
  };
  return { db, sql, executor, transactional };
}

type Secrets = { secret: string; secrets?: Array<{ version: number; value: string }> };
const legacy: Secrets = { secret: BASE };
/** What the Auth DO resolves with `EMBER_AUTH_SECRET_R<n>` bound: newest first, then generation 0. */
const rotated = (...gens: number[]): Secrets => ({ secret: BASE, secrets: [...gens.sort((a, b) => b - a).map((g) => ({ version: g, value: gen(g) })), { version: 0, value: BASE }] });

type Claims = (s: AuthSession) => Record<string, unknown>;

/** One Auth DO's database: Better Auth over Ember's adapter, the schema Ember migrates, and `_ember_auth_meta`. */
function authDO(o: { secrets: Secrets; claims?: Claims; jwtTtl?: string; db?: ReturnType<typeof sqlite>; transactions?: boolean }) {
  const store = o.db ?? sqlite();
  const config = defineAuth({
    emailAndPassword: { enabled: true },
    plugins: [organization()],
    ember: { ...(o.claims ? { claims: o.claims } : {}), ...(o.jwtTtl ? { jwtTtl: o.jwtTtl } : {}) },
  });
  const options = resolveAuthOptions(config, { project: "acme", ...o.secrets, baseURL: ORIGIN, local: true, database: doSqliteAdapter(o.transactions ? store.transactional : store.executor) });
  if (!o.db) {
    migrate(store.sql, options);
    store.sql.exec(`CREATE TABLE IF NOT EXISTS "_ember_auth_meta" ("key" TEXT PRIMARY KEY, "value" TEXT NOT NULL)`);
  }
  const auth = betterAuth(options);
  const n = jwksNames(options);
  const c = secretConfigOf(options);
  const signingKey = (memo: Awaited<ReturnType<typeof loadSigningKey>> | null = null) =>
    loadSigningKey({ sql: store.sql, n, c, memo, mint: () => (auth.api as unknown as { signJWT(i: unknown): Promise<unknown> }).signJWT({ body: { payload: { sub: "ember:signing-key" } } }) });
  const graceMs = jwksGraceMs(options);
  const signJWT = () => (auth.api as unknown as { signJWT(i: unknown): Promise<unknown> }).signJWT({ body: { payload: { sub: "ember:key-rotation" } } });
  /** What the DO's rotation runs (`rotateJwks` without an id): live keys retired, past-grace rows pruned, one mint. */
  const rotate = () => rotateJwkRows({ sql: store.sql, n: n!, graceMs, transaction: (fn) => fn(), mint: signJWT });
  /** What the DO's boot runs: the jwks pass (#298), then D-b12 step 1 (`rewrapKeys`); answers the plan it carried out. */
  const boot = async () => {
    expect(maintainJwks({ sql: store.sql, n, graceMs, transaction: (fn) => fn() }).error).toBeUndefined();
    const plan = await planRewrap(store.sql, n, c);
    const r = await rewrapKeys({ sql: store.sql, n, c, transaction: (fn) => fn() });
    expect(r.error).toBeUndefined();
    return plan;
  };
  const request = (path: string, init: { method?: string; body?: unknown; headers?: Record<string, string> } = {}) =>
    auth.handler(
      new Request(`${ORIGIN}/api/auth${path}`, {
        method: init.method ?? (init.body === undefined ? "GET" : "POST"),
        headers: { origin: ORIGIN, ...(init.body === undefined ? {} : { "content-type": "application/json" }), ...init.headers },
        ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
      }),
    );
  const signUp = async (email: string, name: string) => {
    const res = await request("/sign-up/email", { body: { email, password: "password-1234", name } });
    expect(res.status).toBe(200);
    return res.headers.get("set-auth-token")!;
  };
  const jwks = async () => (await (await request("/jwks")).json()) as JSONWebKeySet;
  const token = async (bearer: string) => {
    const res = await request("/token", { headers: { authorization: `Bearer ${bearer}` } });
    expect(res.status).toBe(200);
    return ((await res.json()) as { token: string }).token;
  };
  return { store, options, auth, n, c, graceMs, signingKey, rotate, boot, request, signUp, jwks, token, config };
}

const NAMES = ["Ana", "Bo", "Zoë Ñandú", "李雷", "O'Brien \"Q\"", "x".repeat(60)];
const CLAIM_FUNCTIONS: Array<{ name: string; fn: Claims | undefined }> = [
  { name: "none", fn: undefined },
  { name: "role and nested", fn: (s) => ({ role: s.user.email.startsWith("a") ? "admin" : "member", meta: { tier: 2, tags: ["a", "é"] } }) },
  { name: "every registered name", fn: (s) => ({ iss: "evil", sub: "someone-else", aud: "x", exp: 9_999_999_999, nbf: 1, iat: 1, jti: "j", kept: s.session.id.length }) },
  { name: "overrides a built-in", fn: (s) => ({ email: s.user.email.toUpperCase(), emailVerified: "maybe", n: null }) },
  { name: "org copy", fn: (s) => ({ orgCopy: (s.session.activeOrganizationId as string | null | undefined) ?? "none" }) },
];
const TTLS = [undefined, "5m", "90s", "1h", "2 hours", "1.5m"];

describe("Worker minter = Better Auth's getJwtToken (differential, random sessions)", () => {
  const SECRETS = [legacy, rotated(1), rotated(3, 2)];
  // Every `claims` function under every secret setup; TTLs, users, names and organizations at random.
  const seeds = CLAIM_FUNCTIONS.flatMap((_, i) => SECRETS.map((_, j) => ({ seed: 1 + i * SECRETS.length + j, claims: CLAIM_FUNCTIONS[i]!, secrets: SECRETS[j]! })));
  for (const { seed, claims, secrets } of seeds) {
    it(`seed ${seed}: claims ${claims.name}, ${secrets.secrets ? `generations ${secrets.secrets.map((g) => g.version).join(",")}` : "legacy secret"}`, async () => {
      const r = rng(seed);
      const jwtTtl = r.pick(TTLS);
      const d = authDO({ secrets, ...(claims.fn ? { claims: claims.fn } : {}), ...(jwtTtl ? { jwtTtl } : {}) });
      const issuer = staticIssuer({ env: {}, config: { baseURL: ORIGIN } })!;
      const ttl = jwtTtlSeconds(jwtTtl)!;
      const imports = new SigningKeyImports("acme");
      const users = 2 + r.int(3);
      // Every seed covers a session with an active organization: this user's, at least.
      const orgUser = r.int(users);
      let checked = 0;
      for (let u = 0; u < users; u++) {
        const bearer = await d.signUp(`${r.pick(["a", "b", "c"])}${seed}-${u}@example.com`, r.pick(NAMES));
        // Sessions: the sign-up's, then sometimes an organization made active on it.
        let orgId: string | null = null;
        if (u === orgUser || r.next() < 0.6) {
          const org = await d.request("/organization/create", { body: { name: `Org ${u}`, slug: `org-${seed}-${u}` }, headers: { authorization: `Bearer ${bearer}` } });
          expect(org.status).toBe(200);
          orgId = ((await org.json()) as { id: string }).id;
        }
        const doToken = await d.token(bearer);
        const memo = await d.signingKey();
        const key = await imports.get(memo.answer);
        const header = decodeProtectedHeader(doToken);
        const payload = decodeJwt(doToken);
        // What the grant carries (§2.1): the payload the DO signed, minus registered claims.
        const p = Object.fromEntries(Object.entries(payload).filter(([k]) => !(REGISTERED_CLAIMS as readonly string[]).includes(k)));
        const iat = payload.iat! - 1 - r.int(11);
        const workerToken = await mintJwt(key, { p, sub: payload.sub!, iat, ttl, issuer });

        // Same header (`{ alg, kid }`, no `typ`), same key.
        expect(decodeProtectedHeader(workerToken)).toEqual(header);
        expect(header).toEqual({ alg: "EdDSA", kid: memo.answer.kid });
        // Same payload modulo iat/exp, in the same order; `exp - iat` is the TTL on both.
        const w = decodeJwt(workerToken);
        const strip = (x: Record<string, unknown>) => JSON.stringify({ ...x, iat: 0, exp: 0 });
        expect(strip(w)).toBe(strip(payload));
        expect(Object.keys(w)).toEqual(Object.keys(payload));
        expect(w.exp! - w.iat!).toBe(payload.exp! - payload.iat!);
        expect(payload.exp! - payload.iat!).toBe(toExpJWT(jwtTtl ?? "5m", 0));
        expect(w.iat).toBe(iat);
        // The organization made active on this session is in both tokens (`org`), and only then.
        if (orgId !== null) expect(payload.org).toBe(orgId);
        else expect(payload).not.toHaveProperty("org");
        // Registered names from `claims` are dropped on both: Ember's own iss/aud/sub/exp win, no nbf/jti.
        expect(payload.iss).toBe(issuer);
        expect(payload.aud).toBe(issuer);
        expect(payload).not.toHaveProperty("nbf");
        expect(payload).not.toHaveProperty("jti");
        expect(w).not.toHaveProperty("nbf");
        // Both verify against the JWKS Better Auth publishes.
        const set = createLocalJWKSet(await d.jwks());
        await expect(jwtVerify(doToken, set, { issuer, audience: issuer })).resolves.toBeTruthy();
        await expect(jwtVerify(workerToken, set, { issuer, audience: issuer, currentDate: new Date(iat * 1000) })).resolves.toBeTruthy();
        checked++;
      }
      expect(checked).toBe(users);
    });
  }

  it("claims returning null, undefined or a falsy value add nothing and never throw, as before #217", async () => {
    const base = authDO({ secrets: legacy });
    const plain = decodeJwt(await base.token(await base.signUp("plain@example.com", "P")));
    const builtIns = (p: Record<string, unknown>) => Object.keys(p).filter((k) => k !== "sub" && k !== "sid");
    // `s.user.role && { role }` with no role, and the other falsy results a JS `claims` can give.
    const fns: Array<[string, (s: AuthSession) => unknown]> = [
      ["null", () => null],
      ["undefined", () => undefined],
      ["false", () => false],
      ["0", () => 0],
      ["empty string", () => ""],
      ["role && {...}", (s) => (s.user as { role?: string | null }).role && { role: (s.user as { role?: string | null }).role }],
    ];
    for (const [name, fn] of fns) {
      const d = authDO({ secrets: legacy, claims: fn as Claims });
      const payload = decodeJwt(await d.token(await d.signUp(`${name.length}-${Math.random()}@example.com`, "P")));
      expect(builtIns(payload), name).toEqual(builtIns(plain));
    }
  });

  it("a __proto__ claim stays a claim (own property), next to a dropped registered name, in both tokens", async () => {
    const claims = () => JSON.parse(`{"__proto__":{"tier":2},"iss":"evil","kept":1}`) as Record<string, unknown>;
    const d = authDO({ secrets: legacy, claims });
    const payload = decodeJwt(await d.token(await d.signUp("proto@example.com", "P")));
    expect(Object.keys(payload)).toEqual(expect.arrayContaining(["__proto__", "kept"]));
    expect(Object.getOwnPropertyDescriptor(payload, "__proto__")?.value).toEqual({ tier: 2 });
    expect(payload.iss).toBe(ORIGIN);
    const p = mintPayload({ p: claims(), sub: "u", iat: 1, ttl: 60, issuer: ORIGIN });
    expect(Object.keys(p)).toEqual(["iat", "__proto__", "kept", "sub", "exp", "iss", "aud"]);
    expect(Object.getPrototypeOf(p)).toBe(Object.prototype);
  });

  it("the minter drops registered names even when the grant's payload carries them", () => {
    const p = mintPayload({ p: { iss: "x", aud: "y", exp: 1, nbf: 2, jti: "j", iat: 3, sub: "s", a: 1 }, sub: "u", iat: 100, ttl: 300, issuer: ORIGIN });
    expect(p).toEqual({ iat: 100, a: 1, sub: "u", exp: 400, iss: ORIGIN, aud: ORIGIN });
  });
});

describe("static jwtTtl and issuer", () => {
  it("jwtTtlSeconds reads a string as Better Auth's jwt plugin does", () => {
    for (const ttl of ["5m", "90s", "1h", "2 hours", "1.5m", "1d", "1 week", "3mo", "1y", "10 mins", "45 secs", "1.25h", "7 days from now"]) {
      expect(jwtTtlSeconds(ttl), ttl).toBe(toExpJWT(ttl, 0));
    }
    expect(jwtTtlSeconds(undefined)).toBe(300);
    // A number is an absolute `exp` for Better Auth: the Worker cannot mint with it.
    expect(jwtTtlSeconds(300)).toBeNull();
    expect(jwtTtlSeconds("soon")).toBeNull();
  });

  it("jwtTtlSeconds = toExpJWT, brute force: 0 to 40 in steps of 0.001 and every unit spelling, signs and suffixes", () => {
    expect(jwtTtlSeconds("2.175m")).toBe(130);
    const units = ["s", "sec", "secs", "second", "seconds", "m", "min", "mins", "minute", "minutes", "h", "hr", "hrs", "hour", "hours", "d", "day", "days", "w", "week", "weeks", "mo", "month", "months", "y", "yr", "yrs", "year", "years"];
    const numbers: string[] = [];
    for (let i = 0; i <= 40_000; i++) numbers.push(i % 1000 === 0 ? String(i / 1000) : (i / 1000).toFixed(3).replace(/0+$/, ""));
    let checked = 0;
    for (const u of units) {
      for (const n of numbers) {
        const ttl = `${n}${u}`;
        if (jwtTtlSeconds(ttl) !== toExpJWT(ttl, 0)) expect(jwtTtlSeconds(ttl), ttl).toBe(toExpJWT(ttl, 0));
        checked++;
      }
      for (const ttl of [`1.5 ${u}`, `-2.175 ${u}`, `+0.5${u}`, `3 ${u} ago`, `2.5 ${u} from now`, `7${u.toUpperCase()}`]) expect(jwtTtlSeconds(ttl), ttl).toBe(toExpJWT(ttl, 0));
    }
    expect(checked).toBe(units.length * 40_001);
  });

  it("staticIssuer: settings, then EMBER_AUTH_URL, then the config's baseURL; null when none", () => {
    expect(staticIssuer({ baseURL: "https://a.example/x", env: { EMBER_AUTH_URL: "https://b.example" }, config: { baseURL: "https://c.example" } })).toBe("https://a.example");
    expect(staticIssuer({ env: { EMBER_AUTH_URL: "https://b.example/api" }, config: { baseURL: "https://c.example" } })).toBe("https://b.example");
    expect(staticIssuer({ env: {}, config: { baseURL: "https://c.example/" } })).toBe("https://c.example");
    expect(staticIssuer({ env: {}, config: {} })).toBeNull();
  });
});

const grantGen = (d: ReturnType<typeof authDO>) => generationOf(readGrantKey(d.store.sql)!.key);
const jwkGen = (d: ReturnType<typeof authDO>, kid: string) => {
  const row = d.store.sql.exec(`SELECT "privateKey" FROM "jwks" WHERE "id" = ?`, kid).toArray()[0]!;
  return generationOf(wrappedJwk(String(row.privateKey))!);
};

describe("signingKey(): key material (Auth DO side)", () => {
  for (const [name, secrets, expected] of [
    ["the legacy secret alone", legacy, 0],
    ["EMBER_AUTH_SECRET_R2", rotated(2, 1), 2],
  ] as const) {
    it(`${name}: a missing JWT key is minted; the grant key is generated once, wrapped at rest, stable across boots`, async () => {
      const d = authDO({ secrets });
      expect(d.store.sql.exec(`SELECT 1 FROM "jwks"`).toArray()).toHaveLength(0);
      expect(readGrantKey(d.store.sql)).toBeNull();
      const first = await d.signingKey();
      // Minted through Better Auth: the key /jwks publishes, the one /token signs with.
      expect((await d.jwks()).keys.map((k) => k.kid)).toEqual([first.answer.kid]);
      expect(first.answer.alg).toBe("EdDSA");
      expect(first.answer.jwk).toMatchObject({ kty: "OKP", crv: "Ed25519" });
      expect(typeof first.answer.jwk.d).toBe("string");
      expect(first.answer.grant.kid).toMatch(/^[0-9a-f]{8}$/);
      expect(Buffer.from(first.answer.grant.key, "base64url")).toHaveLength(32);
      // Wrapped at rest under the newest generation: the stored row holds no key bytes.
      const stored = readGrantKey(d.store.sql)!;
      expect(stored.kid).toBe(first.answer.grant.kid);
      expect(stored.raw).not.toContain(first.answer.grant.key);
      expect(generationOf(stored.key)).toBe(expected);
      expect(stored.key.startsWith("$ba$")).toBe(secrets !== legacy);
      expect(jwkGen(d, first.answer.kid)).toBe(expected);
      // A token signed with the answer's key is one Better Auth's JWKS verifies.
      const minted = await mintJwt(await importSigningKey(first.answer, "acme"), { p: { sid: "s" }, sub: "u", iat: Math.floor(Date.now() / 1000), ttl: 60, issuer: ORIGIN });
      await expect(jwtVerify(minted, createLocalJWKSet(await d.jwks()))).resolves.toBeTruthy();
      // Again, from the memo and without it (a new object, as after a restart), and after a boot: the same keys.
      expect((await d.signingKey(first)).answer).toBe(first.answer);
      const again = await d.signingKey();
      expect(again.answer).toEqual(first.answer);
      expect((await d.boot()).grant).toBeUndefined();
      const restarted = authDO({ secrets, db: d.store });
      await restarted.boot();
      expect((await restarted.signingKey()).answer).toEqual(first.answer);
      expect(readGrantKey(d.store.sql)!.raw).toBe(stored.raw);
      expect(await keyStatus(d.store.sql, d.n, d.c)).toEqual({ grantKey: "ok", wrappedUnder: expected });
    });
  }

  it("a key rotated out: the next answer is the new key, the grant key unchanged, the old key still published", async () => {
    const d = authDO({ secrets: rotated(1) });
    const before = (await d.signingKey()).answer;
    d.store.sql.exec(`UPDATE "jwks" SET "expiresAt" = ?`, new Date(Date.now() - 1000).toISOString());
    const after = (await d.signingKey()).answer;
    expect(after.kid).not.toBe(before.kid);
    expect(after.grant).toEqual(before.grant);
    expect((await d.jwks()).keys.map((k) => k.kid).sort()).toEqual([before.kid, after.kid].sort());
  });
});

describe("D-b12: the grant key and the newest JWT key follow --auth-secret rotations", () => {
  /** The CLI's generations after k rotations: generation 0 is kept, the previous one too, older ones deleted. */
  const bound = (k: number) => (k === 0 ? legacy : rotated(...[k, k - 1].filter((g) => g > 0)));

  for (const createdAt of [0, 1]) {
    it(`three rotations, grant key created after ${createdAt} of them: re-wrapped at each boot, always readable (I15)`, async () => {
      let d = authDO({ secrets: bound(0) });
      const store = d.store;
      let first: Awaited<ReturnType<typeof d.signingKey>> | null = null;
      for (let k = 0; k <= 3; k++) {
        // A new version with the new generation bound: the DO boots (re-wrap), then the CLI's rotation runs.
        d = authDO({ secrets: bound(k), db: store });
        await d.boot();
        if (k === createdAt) first = await d.signingKey();
        if (first) {
          expect(grantGen(d), `after rotation ${k}`).toBe(k);
          expect((await d.signingKey()).answer.grant).toEqual(first.answer.grant);
        }
        const kid = (await d.signingKey()).answer.kid;
        expect(jwkGen(d, kid), `JWT key after rotation ${k}`).toBe(k);
        expect((await keyStatus(store.sql, d.n, d.c)).wrappedUnder).toBe(k);
      }
    });
  }

  it("a boot re-wraps legacy bare hex once a versioned generation is bound, and an older envelope", async () => {
    const d0 = authDO({ secrets: legacy });
    const k0 = (await d0.signingKey()).answer;
    expect(readGrantKey(d0.store.sql)!.key.startsWith("$ba$")).toBe(false);
    const d1 = authDO({ secrets: rotated(1), db: d0.store });
    expect(await keyStatus(d1.store.sql, d1.n, d1.c)).toEqual({ grantKey: "ok", wrappedUnder: 0 });
    const plan = await d1.boot();
    expect(plan.grant).toBeDefined();
    expect(plan.jwk).toBeDefined();
    expect(grantGen(d1)).toBe(1);
    expect(readGrantKey(d1.store.sql)!.key.startsWith("$ba$1$")).toBe(true);
    expect(jwkGen(d1, k0.kid)).toBe(1);
    // The re-wrap is not a retirement: same key, still live, `expiresAt` untouched.
    expect(d1.store.sql.exec(`SELECT "expiresAt" FROM "jwks" WHERE "id" = ?`, k0.kid).toArray()[0]!.expiresAt).toBeNull();
    expect((await d1.signingKey()).answer).toEqual(k0);
    // Generation 1 → 2: an older envelope.
    const d2 = authDO({ secrets: rotated(2, 1), db: d0.store });
    await d2.boot();
    expect(grantGen(d2)).toBe(2);
    expect((await d2.signingKey()).answer).toEqual(k0);
    // Better Auth itself still signs with the re-wrapped key.
    const bearer = await d2.signUp("rewrap@example.com", "R");
    expect(decodeProtectedHeader(await d2.token(bearer)).kid).toBe(k0.kid);
    // Nothing left to do on the next boot.
    const idle = await d2.boot();
    expect(idle).toEqual({ grantUnreadable: false });
  });

  it("a grant key under a deleted generation: reported, never re-wrapped, signingKey() refuses", async () => {
    const d1 = authDO({ secrets: rotated(1) });
    await d1.signingKey();
    // Generation 1 deleted by hand, generation 2 bound.
    const d2 = authDO({ secrets: rotated(2), db: d1.store });
    const c: SecretConfig = d2.c;
    const plan = await planRewrap(d2.store.sql, d2.n, c);
    expect(plan.grantUnreadable).toBe(true);
    expect(plan.grant).toBeUndefined();
    // Neither the grant key nor the JWT key (both under generation 1) unwraps: no generation counts, none confirms.
    expect(await keyStatus(d2.store.sql, d2.n, c)).toEqual({ grantKey: "unreadable", wrappedUnder: null });
    // The JWT key under generation 1 is unreadable too: Better Auth mints none (as today), so nothing is answered.
    await expect(d2.signingKey()).rejects.toThrow();
    // With a live JWT key Better Auth can read, the grant key is still refused, by name.
    d2.store.sql.exec(`DELETE FROM "jwks"`);
    await expect(d2.signingKey()).rejects.toBeInstanceOf(GrantKeyUnreadable);
  });
});

describe("D-b12: no lost grant key when the value of EMBER_AUTH_SECRET_R<n> changes (two rotations at once, an overwrite)", () => {
  /** Generations 0 and 2 bound, and generation 3 with the value `v` (`R3` written by one run, then by another). */
  const with3 = (v: string): Secrets => ({ secret: BASE, secrets: [{ version: 3, value: v }, { version: 2, value: gen(2) }, { version: 0, value: BASE }] });
  const X = "first-run-value-of-r3-first-run-value-of-r3-0123456789";
  const Y = "second-run-value-of-r3-second-run-value-of-r3-012345678";

  async function atGeneration2() {
    const d = authDO({ secrets: rotated(2, 1) });
    const first = (await d.signingKey()).answer;
    return { store: d.store, first };
  }

  it("run A's R3 boots and re-wraps, then run B overwrites R3: the next boot reads the previous envelope and re-wraps", async () => {
    const { store, first } = await atGeneration2();
    const a = authDO({ secrets: with3(X), db: store });
    await a.boot();
    expect(readGrantKey(store.sql)!.key.startsWith("$ba$3$")).toBe(true);
    expect(generationOf(readGrantKey(store.sql)!.prev!)).toBe(2);
    expect(await keyStatus(store.sql, a.n, a.c)).toEqual({ grantKey: "ok", wrappedUnder: 3 });
    // Run A deletes generation 1 (it keeps 2); run B's PUT replaces R3's value.
    const b = authDO({ secrets: with3(Y), db: store });
    // Before B's boot: the grant key still reads (from the envelope under 2), and only that generation counts.
    expect(await keyStatus(store.sql, b.n, b.c)).toEqual({ grantKey: "ok", wrappedUnder: 2 });
    const plan = await b.boot();
    expect(plan.grant).toBeDefined();
    expect(plan.grantUnreadable).toBe(false);
    const row = readGrantKey(store.sql)!;
    expect(row.key.startsWith("$ba$3$")).toBe(true);
    expect(generationOf(row.prev!)).toBe(2);
    // The grant key survived; the JWT key minted under the overwritten value does not count (B's rotation mints one).
    expect((await keyStatus(store.sql, b.n, b.c)).grantKey).toBe("ok");
    store.sql.exec(`DELETE FROM "jwks"`);
    expect((await b.signingKey()).answer.grant).toEqual(first.grant);
    expect(await keyStatus(store.sql, b.n, b.c)).toEqual({ grantKey: "ok", wrappedUnder: 3 });
  });

  it("both runs write R3 before any boot: the boot under the last value re-wraps from generation 2", async () => {
    const { store, first } = await atGeneration2();
    const b = authDO({ secrets: with3(Y), db: store });
    await b.boot();
    expect(await keyStatus(store.sql, b.n, b.c)).toEqual({ grantKey: "ok", wrappedUnder: 3 });
    expect((await b.signingKey()).answer.grant).toEqual(first.grant);
    // A DO still on run A's value (an older version) reads the grant key from the envelope under 2.
    const a = authDO({ secrets: with3(X), db: store });
    expect((await keyStatus(store.sql, a.n, a.c)).grantKey).toBe("ok");
  });

  it("neither envelope unwraps: unreadable, no generation counts, the boot writes nothing", async () => {
    const { store } = await atGeneration2();
    const lost = authDO({ secrets: { secret: BASE, secrets: [{ version: 3, value: Y }, { version: 0, value: BASE }] }, db: store });
    expect(await keyStatus(store.sql, lost.n, lost.c)).toEqual({ grantKey: "unreadable", wrappedUnder: null });
    const before = readGrantKey(store.sql)!.raw;
    expect((await rewrapKeys({ sql: store.sql, n: lost.n, c: lost.c, transaction: (fn) => fn() })).grantUnreadable).toBe(true);
    expect(readGrantKey(store.sql)!.raw).toBe(before);
  });
});

/** `sql` with every statement recorded, and the writes made to throw when `failWrites` is set. */
function recording(sql: SqlLike, failWrites = false) {
  const statements: string[] = [];
  const wrapped: SqlLike = {
    exec(q, ...params) {
      statements.push(q);
      if (failWrites && /^\s*(UPDATE|INSERT|DELETE)/i.test(q)) throw new Error("SQLITE_FULL: injected write failure");
      return sql.exec(q, ...params);
    },
  };
  return { sql: wrapped, writes: () => statements.filter((q) => /^\s*(UPDATE|INSERT|DELETE)/i.test(q)) };
}

describe("the boot re-wrap: write-free by default, never fatal", () => {
  it("a default app (no grant key, nothing older than the newest generation) boots without a single write", async () => {
    for (const secrets of [legacy, rotated(1), rotated(3, 2)]) {
      const d = authDO({ secrets });
      // Before any key, and with the JWT key Better Auth minted under the newest generation.
      for (const step of ["empty", "with a JWT key"]) {
        if (step === "with a JWT key") await d.token(await d.signUp(`w${Math.random()}@example.com`, "W"));
        const r = recording(d.store.sql);
        expect(await rewrapKeys({ sql: r.sql, n: d.n, c: d.c, transaction: (fn) => fn() })).toEqual({ grantUnreadable: false });
        expect(r.writes(), `${step}, ${secrets.secrets ? "rotated" : "legacy"}`).toEqual([]);
      }
    }
  });

  it("a malformed BETTER_AUTH_SECRETS (the boot's secret config throws) is answered, never thrown; nothing is written", async () => {
    const d = authDO({ secrets: legacy });
    await d.signingKey();
    const before = readGrantKey(d.store.sql)!.raw;
    const saved = process.env.BETTER_AUTH_SECRETS;
    process.env.BETTER_AUTH_SECRETS = "no-version-separator";
    try {
      // What the DO's boot passes: the config computed inside the pass, from options without versioned secrets.
      const r = recording(d.store.sql);
      const result = await rewrapKeys({ sql: r.sql, n: d.n, c: () => secretConfigOf({ secret: BASE }), transaction: (fn) => fn() });
      expect(result).toEqual({ grantUnreadable: false, error: "auth: invalid BETTER_AUTH_SECRETS entry" });
      expect(r.writes()).toEqual([]);
    } finally {
      if (saved === undefined) delete process.env.BETTER_AUTH_SECRETS;
      else process.env.BETTER_AUTH_SECRETS = saved;
    }
    expect(readGrantKey(d.store.sql)!.raw).toBe(before);
  });

  it("a failing write (the re-wrap's UPDATE) is answered, never thrown, and the keys stay as they were", async () => {
    const d0 = authDO({ secrets: legacy });
    await d0.signingKey();
    const d1 = authDO({ secrets: rotated(1), db: d0.store });
    const before = readGrantKey(d0.store.sql)!.raw;
    const r = recording(d0.store.sql, true);
    const result = await rewrapKeys({ sql: r.sql, n: d1.n, c: d1.c, transaction: (fn) => fn() });
    expect(result.error).toMatch(/injected write failure/);
    expect(result.grantUnreadable).toBe(false);
    expect(readGrantKey(d0.store.sql)!.raw).toBe(before);
    // Still readable, and the next boot does it.
    expect((await d1.boot()).grant).toBeDefined();
    expect(grantGen(d1)).toBe(1);
  });
});

describe("secretConfigOf = Better Auth's own secretConfig", () => {
  const ctxConfig = async (options: Record<string, unknown>) => {
    const auth = betterAuth({ ...options, database: doSqliteAdapter(sqlite().executor) });
    return (await auth.$context).secretConfig;
  };
  const withEnv = async <T>(vars: Record<string, string>, fn: () => Promise<T>): Promise<T> => {
    const saved = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
    Object.assign(process.env, vars);
    try {
      return await fn();
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  };

  it("for what Ember resolves: the legacy secret, R1, R3 and R2", async () => {
    for (const secrets of [legacy, rotated(1), rotated(3, 2)]) {
      const d = authDO({ secrets });
      expect(secretConfigOf(d.options), JSON.stringify(secrets)).toEqual((await d.auth.$context).secretConfig);
    }
  });

  it("BETTER_AUTH_SECRETS without options.secrets, BETTER_AUTH_SECRET / AUTH_SECRET, and the placeholder rule", async () => {
    const cases: Array<[string, Record<string, string>, Record<string, unknown>]> = [
      ["BETTER_AUTH_SECRETS", { BETTER_AUTH_SECRETS: `2:${gen(2)}, 1:${gen(1)}` }, { secret: BASE }],
      ["BETTER_AUTH_SECRETS, legacy from BETTER_AUTH_SECRET", { BETTER_AUTH_SECRETS: `5:${gen(5)}`, BETTER_AUTH_SECRET: gen(9) }, {}],
      ["AUTH_SECRET alone", { AUTH_SECRET: gen(7) }, {}],
      ["the placeholder is never a legacy secret", {}, { secret: "better-auth-secret-12345678901234567890", secrets: [{ version: 1, value: gen(1) }] }],
      ["options.secrets win over the env", { BETTER_AUTH_SECRETS: `4:${gen(4)}` }, { secret: BASE, secrets: [{ version: 2, value: gen(2) }] }],
    ];
    for (const [name, vars, options] of cases) {
      await withEnv(vars, async () => expect(secretConfigOf(options as Secrets), name).toEqual(await ctxConfig(options)));
    }
  });
});

describe("withoutRegisteredClaims", () => {
  it("always answers a copy, never the callback's own object", () => {
    const own = { a: 1, nested: { b: 2 } };
    const r = withoutRegisteredClaims(own);
    expect(r).toEqual({ claims: own, dropped: [] });
    expect(r.claims).not.toBe(own);
    r.claims.a = 2;
    expect(own.a).toBe(1);
  });
});


/**
 * #298: Better Auth's jwt plugin reads `jwks` with `findMany({ model: "jwks" })`, no limit, and the adapter factory used
 * to apply its default of 100 rows: past 100 keys `/jwks` missed the newest key and every signature minted another.
 */
describe("#298: more than 100 jwks rows", () => {
  type DO = ReturnType<typeof authDO>;
  const rows = (d: DO, table = "jwks") => d.store.sql.exec(`SELECT "id", "expiresAt" FROM "${table}" ORDER BY rowid`).toArray() as Array<{ id: string; expiresAt: string | null }>;
  const live = (d: DO) => rows(d).filter((r) => r.expiresAt === null || new Date(r.expiresAt).getTime() > Date.now());
  const hasTable = (d: DO, name: string) => d.store.sql.exec(`SELECT 1 FROM sqlite_master WHERE name = ?`, name).toArray().length === 1;
  const DAY = 24 * 60 * 60 * 1000;
  /** Sets `expiresAt` of the given rows `ago` ms in the past. */
  const expire = (d: DO, ids: string[], ago: number) => {
    for (const id of ids) d.store.sql.exec(`UPDATE "jwks" SET "expiresAt" = ? WHERE "id" = ?`, new Date(Date.now() - ago).toISOString(), id);
  };
  const kidsOf = (set: JSONWebKeySet) => set.keys.map((k) => k.kid!);
  const pass = (d: DO, sql: SqlLike = d.store.sql) => maintainJwks({ sql, n: d.n, graceMs: d.graceMs, transaction: (fn) => fn() });

  /**
   * Better Auth as every version before #298 ran it, on the same database: a whole-table `jwks` read stopped at 100 rows
   * in rowid order (the executor adds the `LIMIT` the adapter factory used to apply), and the rotation retired the live
   * keys it read through the adapter, then signed once.
   */
  const before298 = (d: DO) => {
    const truncated: SqlExecutor = {
      ...d.store.executor,
      exec: (q, params, o) => d.store.executor.exec(/^SELECT \* FROM "jwks"$/.test(q) ? `${q} LIMIT 100` : q, params, o),
    };
    const old = authDO({ secrets: rotated(1), db: { ...d.store, executor: truncated } });
    const rotate = async () => {
      const ctx = (await old.auth.$context) as unknown as {
        adapter: { findMany(o: unknown): Promise<Array<{ id: string; expiresAt?: Date | null }>>; update(o: unknown): Promise<unknown> };
      };
      const now = new Date();
      for (const k of await ctx.adapter.findMany({ model: "jwks" })) {
        if ((k.expiresAt ? new Date(k.expiresAt).getTime() : Infinity) > now.getTime()) {
          await ctx.adapter.update({ model: "jwks", where: [{ field: "id", value: k.id }], update: { expiresAt: now } });
        }
      }
      await (old.auth.api as unknown as { signJWT(i: unknown): Promise<unknown> }).signJWT({ body: { payload: { sub: "ember:key-rotation" } } });
    };
    return { ...old, rotate };
  };

  /**
   * The keys Better Auth signs with and publishes are the ones Ember reads: `/token` signs with the newest live key
   * without minting, `/jwks` publishes every key the table publishes, and the Worker minter's key is Better Auth's.
   */
  const agree = async (d: DO, bearer: string) => {
    const newest = newestLiveJwk(d.store.sql, d.n!)!;
    expect(newest).not.toBeNull();
    const count = rows(d).length;
    const jwks = await d.jwks();
    expect(kidsOf(jwks)).toContain(newest.id);
    expect(kidsOf(jwks).sort()).toEqual(publishedKids(d.store.sql, d.n!, d.graceMs).sort());
    expect(missingKids(jwks, d.store.sql, d.n!, d.graceMs)).toEqual([]);
    for (let i = 0; i < 3; i++) {
      const token = await d.token(bearer);
      expect(decodeProtectedHeader(token).kid).toBe(newest.id);
      await expect(jwtVerify(token, createLocalJWKSet(jwks))).resolves.toBeTruthy();
    }
    const key = (await d.signingKey()).answer;
    expect(key.kid).toBe(newest.id);
    const minted = await mintJwt(await importSigningKey(key, "acme"), { p: { sid: "s" }, sub: "u", iat: Math.floor(Date.now() / 1000), ttl: 60, issuer: ORIGIN });
    expect(decodeProtectedHeader(minted).kid).toBe(newest.id);
    await expect(jwtVerify(minted, createLocalJWKSet(await d.jwks()))).resolves.toBeTruthy();
    // Signing (Better Auth's and the handoff's) minted nothing.
    expect(rows(d)).toHaveLength(count);
    return newest.id;
  };

  /** A version before #298 (a rollback) finds the signing key in its first 100 rows: it signs with it and mints nothing. */
  const rollbackSigns = async (d: DO, bearer: string, kid: string) => {
    const old = before298(d);
    const count = rows(d).length;
    expect(kidsOf(await old.jwks())).toContain(kid);
    for (let i = 0; i < 3; i++) expect(decodeProtectedHeader(await old.token(bearer)).kid).toBe(kid);
    expect(rows(d)).toHaveLength(count);
  };

  it("the grace period is Better Auth's: its own expression, (gracePeriod ?? 2592e3) * 1e3, whatever the value", () => {
    expect(authDO({ secrets: legacy }).graceMs).toBe(30 * DAY);
    const of = (gracePeriod: unknown) => jwksGraceMs({ plugins: [{ id: "jwt", options: { jwks: { gracePeriod } } }] } as never);
    for (const g of [undefined, null, 0, 10, 86400, -5, "10", Number.POSITIVE_INFINITY]) {
      expect(of(g), String(g)).toBe(((g ?? 2592e3) as number) * 1e3);
    }
    expect(of(Number.NaN)).toBeNaN();
    expect(jwksGraceMs({ plugins: [] } as never)).toBe(30 * DAY);
  });

  it("150 rotations: /jwks publishes all 150 keys, the newest included; one key live, first by rowid; signing mints nothing; the Worker minter's key is Better Auth's; a rollback signs with it", async () => {
    const d = authDO({ secrets: rotated(1) });
    const bearer = await d.signUp("many@example.com", "Many");
    for (let i = 0; i < 150; i++) await d.rotate();
    expect(rows(d)).toHaveLength(150);
    // Every rotation retired every live key, the ones past row 100 included: one key signs.
    expect(live(d)).toHaveLength(1);
    expect(rows(d)[0]!.id).toBe(live(d)[0]!.id);
    expect((await d.jwks()).keys).toHaveLength(150);
    const kid = await agree(d, bearer);
    await rollbackSigns(d, bearer, kid);
  });

  for (const transactions of [false, true]) {
    it(`the limit is lifted for jwks reads without a limit only (executor ${transactions ? "with" : "without"} transactions): another model keeps Better Auth's 100, an explicit limit holds, a transaction reads every row`, async () => {
      const d = authDO({ secrets: legacy, transactions });
      for (let i = 0; i < 120; i++) await d.rotate();
      type Reads = { findMany(o: Record<string, unknown>): Promise<unknown[]> };
      const ctx = (await d.auth.$context) as unknown as { adapter: Reads & { create(o: Record<string, unknown>): Promise<unknown>; transaction<R>(fn: (tx: Reads & { transaction<S>(fn: (tx: Reads) => Promise<S>): Promise<S> }) => Promise<R>): Promise<R> } };
      for (let i = 0; i < 120; i++) await ctx.adapter.create({ model: "verification", data: { identifier: `v${i}`, value: "x", expiresAt: new Date(Date.now() + DAY) } });
      expect(await ctx.adapter.findMany({ model: "jwks" })).toHaveLength(120);
      expect(await ctx.adapter.findMany({ model: "jwks", limit: 7 })).toHaveLength(7);
      expect(await ctx.adapter.findMany({ model: "verification" })).toHaveLength(100);
      expect(await ctx.adapter.findMany({ model: "verification", limit: 110 })).toHaveLength(110);
      // Without transactions Better Auth hands the callback the factory's own object (`createAsIsTransaction`); with
      // them, the transaction's adapter (`txAdapter`, built per transaction executor). Both read jwks whole.
      const inTx = await ctx.adapter.transaction(async (tx) => ({
        jwks: (await tx.findMany({ model: "jwks" })).length,
        limited: (await tx.findMany({ model: "jwks", limit: 5 })).length,
        verification: (await tx.findMany({ model: "verification" })).length,
        nested: await tx.transaction(async (t2) => (await t2.findMany({ model: "jwks" })).length),
      }));
      expect(inTx).toEqual({ jwks: 120, limited: 5, verification: 100, nested: 120 });
    });
  }

  it("rows past expiresAt + the grace period are deleted at the next rotation and at boot; rows within it stay published", async () => {
    const d = authDO({ secrets: rotated(1) });
    const bearer = await d.signUp("prune@example.com", "Prune");
    for (let i = 0; i < 40; i++) await d.rotate();
    const all = rows(d).map((r) => r.id);
    const [newest] = all;
    const retired = all.slice(1);
    // 10 keys expired 31 days ago, 10 expired 29 days ago (still published).
    expire(d, retired.slice(0, 10), 31 * DAY);
    expire(d, retired.slice(10, 20), 29 * DAY);
    expect(kidsOf(await d.jwks())).not.toContain(retired[0]);
    expect(kidsOf(await d.jwks())).toContain(retired[10]);
    await d.rotate();
    const after = rows(d).map((r) => r.id);
    expect(after).toHaveLength(41 - 10);
    for (const id of retired.slice(0, 10)) expect(after).not.toContain(id);
    for (const id of [newest!, ...retired.slice(10)]) expect(after).toContain(id);
    expect(kidsOf(await d.jwks()).sort()).toEqual([...after].sort());
    // At boot too, before anything signs: 5 more past the grace period.
    expire(d, retired.slice(10, 15), 30 * DAY + 60_000);
    await d.boot();
    expect(rows(d)).toHaveLength(31 - 5);
    for (const id of retired.slice(10, 15)) expect(rows(d).map((r) => r.id)).not.toContain(id);
    await agree(d, bearer);
  });

  it("a table left by the truncated reads (rotations, then one key per signature): the first boot keeps the signing key and the keys /jwks published, deletes the rest; a rollback signs with the kept key", async () => {
    const d = authDO({ secrets: rotated(1) });
    const bearer = await d.signUp("broken@example.com", "Broken");
    const old = before298(d);
    // 101 rotations as before #298: the 101st key is already past the 100 rows those reads see.
    for (let i = 0; i < 101; i++) await old.rotate();
    // The bug, reproduced: rows 1-100 are all retired, so every signature mints, and /jwks lacks the new keys.
    for (let i = 0; i < 4; i++) await old.token(bearer);
    expect(rows(d)).toHaveLength(105);
    expect(live(d)).toHaveLength(5);
    const stale = await old.jwks();
    expect(stale.keys).toHaveLength(100);
    const signing = newestLiveJwk(d.store.sql, d.n!)!.id;
    expect(kidsOf(stale)).not.toContain(signing);
    const published = rows(d).slice(0, 100).map((r) => r.id);
    // 20 of the published keys are also past the grace period.
    expire(d, published.slice(0, 20), 31 * DAY);

    // The new version's first boot: the signing key first, then the 100 published rows; the 4 others (never
    // published, so no verifier ever had them) moved out and deleted; then the 20 past the grace period.
    const r = pass(d);
    expect(r).toEqual({ recovered: { kept: 101, unpublished: 4 }, retired: 0, pruned: 20, drained: 105 });
    expect(rows(d).map((x) => x.id)).toEqual([signing, ...published.slice(20)]);
    expect(hasTable(d, UNPUBLISHED_JWKS_TABLE)).toBe(false);
    expect(live(d).map((x) => x.id)).toEqual([signing]);
    // Once: the next pass writes nothing.
    const again = recording(d.store.sql);
    expect(pass(d, again.sql)).toEqual({ retired: 0, pruned: 0, drained: 0 });
    expect(again.writes()).toEqual([]);
    expect(await agree(d, bearer)).toBe(signing);
    await rollbackSigns(d, bearer, signing);
    // The next rotation retires it and mints one, first by rowid; a rollback signs with that one too.
    await d.rotate();
    expect(rows(d)).toHaveLength(82);
    const next = await agree(d, bearer);
    expect(next).not.toBe(signing);
    expect(rows(d)[0]!.id).toBe(next);
    await rollbackSigns(d, bearer, next);
  });

  it("the first 100 rows all still published (100 rotations within 30 days): 101 rows kept, the signing key first, so a rollback still sees it", async () => {
    const d = authDO({ secrets: rotated(1) });
    const bearer = await d.signUp("full@example.com", "Full");
    const old = before298(d);
    for (let i = 0; i < 101; i++) await old.rotate();
    for (let i = 0; i < 2; i++) await old.token(bearer);
    const signing = newestLiveJwk(d.store.sql, d.n!)!.id;
    expect(pass(d).recovered).toEqual({ kept: 101, unpublished: 2 });
    expect(rows(d)).toHaveLength(101);
    expect(rows(d)[0]!.id).toBe(signing);
    expect(await agree(d, bearer)).toBe(signing);
    await rollbackSigns(d, bearer, signing);
  });

  it("200,000 keys minted by the truncated reads: the first boot leaves 101 rows at once with no statement answering more than one row, and the rest goes in bounded batches", async () => {
    const d = authDO({ secrets: rotated(1) });
    const bearer = await d.signUp("huge@example.com", "Huge");
    const old = before298(d);
    for (let i = 0; i < 101; i++) await old.rotate();
    // One key per signature, copies of a real key (seeding 200,000 mints through Better Auth would take minutes), older
    // than the signing key the last signature mints.
    const SURPLUS = 200_000;
    const template = d.store.sql.exec(`SELECT "publicKey", "privateKey" FROM "jwks" ORDER BY rowid DESC LIMIT 1`).toArray()[0]!;
    const from = Date.now() - DAY;
    d.store.db
      .prepare(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?) ` +
          `INSERT INTO "jwks" ("id", "publicKey", "privateKey", "createdAt", "expiresAt", "alg", "crv") ` +
          `SELECT 'bug-' || i, ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ', (? + i) / 1000.0, 'unixepoch'), NULL, 'EdDSA', 'Ed25519' FROM n`,
      )
      .run(SURPLUS, template.publicKey as string, template.privateKey as string, from);
    await old.token(bearer);
    const signing = newestLiveJwk(d.store.sql, d.n!)!.id;
    const total = 101 + SURPLUS + 1;
    expect(rows(d)).toHaveLength(total);

    // The boot reads no table into memory: every statement answers at most one row.
    let widest = 0;
    const counted: SqlLike = {
      exec(q, ...params) {
        const out = d.store.sql.exec(q, ...params).toArray();
        widest = Math.max(widest, out.length);
        return { toArray: () => out };
      },
    };
    const first = pass(d, counted);
    expect(first.error).toBeUndefined();
    expect(first.recovered).toEqual({ kept: 101, unpublished: SURPLUS + 1 });
    expect(first.drained).toBe(JWKS_BATCH);
    expect(widest).toBeLessThanOrEqual(1);
    // Every hot path reads the 101 rows at once: /jwks, the signing key, Better Auth's signatures.
    expect(rows(d)).toHaveLength(101);
    expect((await d.jwks()).keys).toHaveLength(101);
    expect(await agree(d, bearer)).toBe(signing);
    await rollbackSigns(d, bearer, signing);
    // The moved table goes JWKS_BATCH rows per boot (or rotation), then is dropped.
    let passes = 1;
    let left = total - JWKS_BATCH;
    while (hasTable(d, UNPUBLISHED_JWKS_TABLE)) {
      const r = pass(d, counted);
      expect(r.drained).toBe(Math.min(JWKS_BATCH, left));
      left -= r.drained;
      passes++;
    }
    expect(passes).toBe(Math.ceil(total / JWKS_BATCH));
    expect(left).toBe(0);
    expect(widest).toBeLessThanOrEqual(1);
    expect(rows(d)).toHaveLength(101);
  }, 120_000);

  it("a rotation drains the moved table too", async () => {
    const d = authDO({ secrets: rotated(1) });
    const bearer = await d.signUp("drain@example.com", "Drain");
    const old = before298(d);
    for (let i = 0; i < 101; i++) await old.rotate();
    for (let i = 0; i < 3; i++) await old.token(bearer);
    // A first pass that stops before its drain: the moved table is still there.
    const noDrain: SqlLike = { exec: (q, ...p) => (/DELETE FROM "_ember_jwks_unpublished"/.test(q) ? { toArray: () => [] } : d.store.sql.exec(q, ...p)) };
    expect(pass(d, noDrain).recovered).toEqual({ kept: 101, unpublished: 3 });
    expect(hasTable(d, UNPUBLISHED_JWKS_TABLE)).toBe(true);
    expect(await d.rotate()).toMatchObject({ drained: 104 });
    expect(hasTable(d, UNPUBLISHED_JWKS_TABLE)).toBe(false);
  });

  it("a table that never passed 100 rows: the first boot writes its one meta row, moves nothing; later boots write nothing", async () => {
    for (const secrets of [legacy, rotated(1)]) {
      const d = authDO({ secrets });
      for (const step of ["empty", "with a JWT key", "after rotations"]) {
        if (step === "with a JWT key") await d.token(await d.signUp(`m${Math.random()}@example.com`, "M"));
        if (step === "after rotations") for (let i = 0; i < 3; i++) await d.rotate();
        const r = recording(d.store.sql);
        expect(pass(d, r.sql), step).toEqual({ retired: 0, pruned: 0, drained: 0 });
        expect(r.writes(), step).toEqual(step === "empty" ? [`INSERT OR REPLACE INTO "_ember_auth_meta" ("key", "value") VALUES (?, ?)`] : []);
      }
      expect(d.store.sql.exec(`SELECT "key" FROM "_ember_auth_meta" WHERE "key" = ?`, JWKS_RECOVERY_META).toArray()).toHaveLength(1);
    }
  });

  it("two live keys (two mints racing): the boot retires the older and moves the newer first", async () => {
    const d = authDO({ secrets: legacy });
    for (let i = 0; i < 3; i++) await d.rotate();
    const [kept, ...rest] = rows(d).map((r) => r.id);
    // Distinct creation times: three rotations can land in the same millisecond, and on a tie the lower rowid is the
    // newer (Better Auth's stable sort over the table order, which `newestLivePerAlg` follows).
    const created = String(d.store.sql.exec(`SELECT "createdAt" FROM "jwks" WHERE "id" = ?`, kept!).toArray()[0]!.createdAt);
    d.store.sql.exec(`UPDATE "jwks" SET "expiresAt" = NULL, "createdAt" = ? WHERE "id" = ?`, new Date(Date.parse(created) - 1000).toISOString(), rest[1]!);
    d.store.sql.exec(`UPDATE "jwks" SET rowid = (SELECT MAX(rowid) FROM "jwks") + 1 WHERE "id" = ?`, kept!);
    expect(pass(d)).toEqual({ retired: 1, pruned: 0, drained: 0 });
    expect(rows(d)[0]!.id).toBe(kept);
    expect(live(d).map((r) => r.id)).toEqual([kept]);
  });

  it("a failing write rolls the pass back and is answered, never thrown", async () => {
    const d = authDO({ secrets: legacy });
    for (let i = 0; i < 2; i++) await d.rotate();
    expire(d, rows(d).map((r) => r.id).slice(1), 31 * DAY);
    const r = pass(d, recording(d.store.sql, true).sql);
    expect(r.error).toMatch(/injected write failure/);
    expect(rows(d)).toHaveLength(2);
  });

  it("missingKids names the published kids an answer lacks; newestFirst orders a set live first, then newest", async () => {
    const d = authDO({ secrets: legacy });
    for (let i = 0; i < 3; i++) await d.rotate();
    const set = await d.jwks();
    expect(missingKids(set, d.store.sql, d.n!, d.graceMs)).toEqual([]);
    const lost = set.keys[1]!.kid!;
    expect(missingKids({ keys: set.keys.filter((k) => k.kid !== lost) }, d.store.sql, d.n!, d.graceMs)).toEqual([lost]);
    const byAge = d.store.sql.exec(`SELECT "id" FROM "jwks" ORDER BY "createdAt" DESC, rowid`).toArray().map((r) => String(r.id));
    const shuffled = { keys: [...set.keys].reverse() };
    expect(kidsOf(newestFirst(shuffled, d.store.sql, d.n!))).toEqual(byAge);
    expect(kidsOf(newestFirst(shuffled, d.store.sql, d.n!))[0]).toBe(newestLiveJwk(d.store.sql, d.n!)!.id);
  });
});
