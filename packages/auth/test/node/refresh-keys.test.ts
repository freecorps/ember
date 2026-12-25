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
import { jwt, toExpJWT } from "better-auth/plugins/jwt";
import { organization } from "better-auth/plugins";
import { createLocalJWKSet, decodeJwt, decodeProtectedHeader, jwtVerify, type JSONWebKeySet } from "jose";
import { describe, expect, it } from "vitest";
import { doSqliteAdapter, type SqlExecutor, type SqlValue } from "../../src/adapter.ts";
import { migrate, type SqlLike } from "../../src/ddl.ts";
import { idFloorDDL } from "../../src/id-floor.ts";
import { defineAuth, type AuthSession } from "../../src/define.ts";
import { resolveAuthOptions } from "../../src/options.ts";
import { REGISTERED_CLAIMS } from "../../src/refresh/claims.ts";
import { withoutRegisteredClaims } from "../../src/refresh/claims.ts";
import {
  allKids,
  generationOf,
  GrantKeyUnreadable,
  drainJwks,
  emergencyJwkRows,
  JWKS_ID_FLOOR_META,
  jwksRowidFloor,
  JWKS_BATCH,
  JWKS_ROWID_META,
  JWKS_SIGNED_META,
  jwksBootWarnings,
  jwksGraceMs,
  jwksReadLimit,
  jwksTokenTtlMs,
  jwksNames,
  keyStatus,
  loadSigningKey,
  JWT_LEEWAY_MS,
  maintainJwks,
  missingKids,
  newestFirst,
  newestLiveJwk,
  noteJwksRowid,
  planRewrap,
  publishedKids,
  readGrantKey,
  rewrapKeys,
  rotateJwkRows,
  rotateOnce,
  secretConfigOf,
  settleJwks,
  UNPUBLISHED_JWKS_PREFIX,
  unpublishedJwksTables,
  wrappedJwk,
  type SecretConfig,
} from "../../src/refresh/keys.ts";
import { importSigningKey, mintJwt, mintPayload, SigningKeyImports } from "../../src/refresh/mint.ts";
import { FEED_TABLE, feedDDL, installFeed } from "../../src/refresh/feed.ts";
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
  /** Savepoints open now, and the most ever open at once (a nested `transaction` opens its own). */
  let depth = 0;
  let deepest = 0;
  let savepoints = 0;
  /** The same executor with transactions of its own, as the DO's (`sqlStorageExecutor(sql, transaction)`). */
  const transactional: SqlExecutor = {
    exec(q, params, o) {
      return executor.exec(q, params, o);
    },
    reportsChanges: true,
    async transaction(fn) {
      // One name per savepoint: a nested transaction rolls back only its own writes.
      const name = `ember_tx_${++savepoints}`;
      db.exec(`SAVEPOINT ${name}`);
      deepest = Math.max(deepest, ++depth);
      try {
        const r = await fn(transactional);
        db.exec(`RELEASE ${name}`);
        return r;
      } catch (e) {
        db.exec(`ROLLBACK TO ${name}`);
        db.exec(`RELEASE ${name}`);
        throw e;
      } finally {
        depth--;
      }
    },
  };
  /** A synchronous transaction, as the DO's `transactionSync`: all of `fn`'s writes, DDL included, or none. */
  const transactionSync = (fn: () => void) => {
    const name = `ember_sync_${++savepoints}`;
    db.exec(`SAVEPOINT ${name}`);
    try {
      fn();
      db.exec(`RELEASE ${name}`);
    } catch (e) {
      db.exec(`ROLLBACK TO ${name}`);
      db.exec(`RELEASE ${name}`);
      throw e;
    }
  };
  return { db, sql, executor, transactional, transactionSync, depth: () => depth, deepest: () => deepest };
}

type Secrets = { secret: string; secrets?: Array<{ version: number; value: string }> };
const legacy: Secrets = { secret: BASE };
/** What the Auth DO resolves with `EMBER_AUTH_SECRET_R<n>` bound: newest first, then generation 0. */
const rotated = (...gens: number[]): Secrets => ({ secret: BASE, secrets: [...gens.sort((a, b) => b - a).map((g) => ({ version: g, value: gen(g) })), { version: 0, value: BASE }] });

type Claims = (s: AuthSession) => Record<string, unknown>;

/** One Auth DO's database: Better Auth over Ember's adapter, the schema Ember migrates, and `_ember_auth_meta`. */
function authDO(o: {
  secrets: Secrets;
  claims?: Claims;
  jwtTtl?: string;
  db?: ReturnType<typeof sqlite>;
  transactions?: boolean;
  /** `advanced.database.generateId: "serial"`: numeric ids, the rowid itself. */
  serial?: boolean;
  /** `advanced.database.defaultFindManyLimit`. */
  findManyLimit?: number;
  /** A version before #298 on this database: no mark kept for the keys it mints (`noteJwksRowid`). */
  legacy?: boolean;
  /** An adapter without the serial floor (`jwksRowidFloor`, #217): what the emergency's own check must catch. */
  noFloor?: boolean;
}) {
  const store = o.db ?? sqlite();
  const database = { ...(o.serial ? { generateId: "serial" as const } : {}), ...(o.findManyLimit !== undefined ? { defaultFindManyLimit: o.findManyLimit } : {}) };
  const config = defineAuth({
    emailAndPassword: { enabled: true },
    plugins: [organization()],
    ...(Object.keys(database).length ? { advanced: { database } } : {}),
    ember: { ...(o.claims ? { claims: o.claims } : {}), ...(o.jwtTtl ? { jwtTtl: o.jwtTtl } : {}) },
  });
  let names: ReturnType<typeof jwksNames> = null;
  // As the Auth DO: every jwks key the adapter inserts moves the front, or under `serial` the mark (`noteJwksRowid`).
  const onCreate = (table: string, row: Record<string, unknown>) => {
    if (!o.legacy && names && table === names.table) noteJwksRowid(store.sql, names, row[names.id]);
  };
  // As the Auth DO: a serial key goes above the kids that were deleted.
  const rowidFloor = (table: string) => (!o.noFloor && names && table === names.table ? jwksRowidFloor(store.sql, names) : null);
  const options = resolveAuthOptions(config, { project: "acme", ...o.secrets, baseURL: ORIGIN, local: true, database: doSqliteAdapter(o.transactions ? store.transactional : store.executor, { onCreate, rowidFloor }) });
  if (!o.db) {
    migrate(store.sql, options);
    store.sql.exec(`CREATE TABLE IF NOT EXISTS "_ember_auth_meta" ("key" TEXT PRIMARY KEY, "value" TEXT NOT NULL)`);
  }
  const auth = betterAuth(options);
  const n = jwksNames(options);
  names = n;
  const c = secretConfigOf(options);
  const signingKey = (memo: Awaited<ReturnType<typeof loadSigningKey>> | null = null) =>
    loadSigningKey({ sql: store.sql, n, c, memo, mint: () => (auth.api as unknown as { signJWT(i: unknown): Promise<unknown> }).signJWT({ body: { payload: { sub: "ember:signing-key" } } }) });
  const graceMs = jwksGraceMs(options);
  const readLimit = jwksReadLimit(options);
  const tokenTtlMs = jwksTokenTtlMs(options);
  const signJWT = () => (auth.api as unknown as { signJWT(i: unknown): Promise<unknown> }).signJWT({ body: { payload: { sub: "ember:key-rotation" } } });
  /** What the DO's rotation runs (`rotateJwks` without an id): live keys retired, past-grace rows pruned, one mint. */
  const rotate = () => rotateJwkRows({ sql: store.sql, n: n!, graceMs, transaction: store.transactionSync, mint: signJWT });
  /** What the DO's boot runs: the jwks pass (#298), then D-b12 step 1 (`rewrapKeys`); answers the plan it carried out. */
  const boot = async () => {
    expect(maintainJwks({ sql: store.sql, n, graceMs, readLimit, tokenTtlMs, transaction: store.transactionSync }).error).toBeUndefined();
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
  return { opts: o, store, options, auth, n, c, graceMs, readLimit, tokenTtlMs, signJWT, signingKey, rotate, boot, request, signUp, jwks, token, config };
}

const NAMES = ["Ana", "Bo", "Zoë Ñandú", "李雷", "O'Brien \"Q\"", "x".repeat(60)];
const CLAIM_FUNCTIONS: Array<{ name: string; fn: Claims | undefined }> = [
  { name: "none", fn: undefined },
  { name: "role and nested", fn: (s) => ({ role: s.user.email.startsWith("a") ? "admin" : "member", meta: { tier: 2, tags: ["a", "é"] } }) },
  { name: "every registered name", fn: (s) => ({ iss: "evil", sub: "someone-else", aud: "x", exp: 9_999_999_999, nbf: 1, iat: 1, jti: "j", sid: "another-session", kept: s.session.id.length }) },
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
        // `sid` is Ember's (the session's id), whatever `claims` returns.
        expect(typeof payload.sid).toBe("string");
        expect(payload.sid).not.toBe("another-session");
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
  const ids = (d: DO) => rows(d).map((r) => String(r.id));
  const live = (d: DO) => rows(d).filter((r) => r.expiresAt === null || new Date(r.expiresAt).getTime() > Date.now());
  /** A recovery's moved table is still there (`unpublishedJwksTables`). */
  const undrained = (d: DO) => unpublishedJwksTables(d.store.sql).length > 0;
  const mark = (d: DO) => d.store.sql.exec(`SELECT "value" FROM "_ember_auth_meta" WHERE "key" = ?`, JWKS_ROWID_META).toArray()[0]?.value;
  const maxRowid = (d: DO) => Number(d.store.sql.exec(`SELECT MAX(rowid) AS r FROM "jwks"`).toArray()[0]!.r ?? 0);
  const DAY = 24 * 60 * 60 * 1000;
  /** Sets `expiresAt` of the given rows `ago` ms in the past. */
  const expire = (d: DO, list: string[], ago: number) => {
    for (const id of list) d.store.sql.exec(`UPDATE "jwks" SET "expiresAt" = ? WHERE "id" = ?`, new Date(Date.now() - ago).toISOString(), id);
  };
  const kidsOf = (set: JSONWebKeySet) => set.keys.map((k) => k.kid!);
  /** The boot's pass, as the Auth DO runs it: a real synchronous transaction, the app's read limit and JWT lifetime. */
  const pass = (d: DO, sql: SqlLike = d.store.sql, o: { now?: number } = {}) =>
    maintainJwks({ sql, n: d.n, graceMs: d.graceMs, readLimit: d.readLimit, tokenTtlMs: d.tokenTtlMs, transaction: d.store.transactionSync, ...o });

  /**
   * Better Auth as every version before #298 ran it, on the same database and options: a whole-table `jwks` read stopped
   * at the factory's limit (`defaultFindManyLimit ?? 100`) in rowid order, a new key was appended (never inserted
   * first), no mark was kept, and the rotation retired the live keys it read through the adapter, then signed once.
   * The executor rewrites the two statements that changed; both counts are asserted, so a reproduction cannot pass
   * without the old reads or the old inserts.
   */
  const before298 = (d: DO) => {
    const limit = d.opts.findManyLimit ?? 100;
    let truncated = 0;
    let appended = 0;
    const exec: SqlExecutor["exec"] = (q, params, o) => {
      let x = q;
      // The adapter's whole-table read of jwks, which has no LIMIT since #298: the one the factory used to apply.
      if (/^SELECT\s[\s\S]*\sFROM\s+"jwks"(?:\s+WHERE\s[\s\S]*)?$/.test(x) && !/\bLIMIT\b/i.test(x)) {
        x = `${x} LIMIT ${limit}`;
        truncated++;
      }
      // A key inserted with the table's lowest rowid (#298): appended instead, as before.
      const first = /^INSERT INTO "jwks" \(rowid, ([^)]*)\) VALUES \(\(SELECT COALESCE\(MIN\(rowid\), 1\) - 1 FROM "jwks"\), /.exec(x);
      if (first) {
        x = `INSERT INTO "jwks" (${first[1]}) VALUES (${x.slice(first[0].length)}`;
        appended++;
      }
      return d.store.executor.exec(x, params, o);
    };
    const old = authDO({ ...d.opts, secrets: rotated(1), db: { ...d.store, executor: { ...d.store.executor, exec } }, transactions: false, legacy: true });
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
      await old.signJWT();
    };
    return { ...old, rotate, limit, truncated: () => truncated, appended: () => appended };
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

  /** A version before #298 (a rollback) finds the signing key in the rows it reads: it signs with it and mints nothing. */
  const rollbackSigns = async (d: DO, bearer: string, kid: string) => {
    const old = before298(d);
    const count = rows(d).length;
    expect(kidsOf(await old.jwks())).toContain(kid);
    for (let i = 0; i < 3; i++) expect(decodeProtectedHeader(await old.token(bearer)).kid).toBe(kid);
    expect(rows(d)).toHaveLength(count);
    expect(old.truncated()).toBeGreaterThan(0);
  };

  /**
   * Copies of a real key appended past every row (seeding thousands of mints through Better Auth would take minutes):
   * ids `<prefix><i>`, or the next rowids under serial; live, or retired at `expiresAt`.
   */
  const seed = (d: DO, count: number, prefix: string, from = Date.now() - DAY, expiresAt: string | null = null) => {
    const template = d.store.sql.exec(`SELECT "publicKey", "privateKey" FROM "jwks" ORDER BY rowid DESC LIMIT 1`).toArray()[0]!;
    const serial = d.n!.idIsRowid;
    d.store.db
      .prepare(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?) ` +
          `INSERT INTO "jwks" (${serial ? "" : `"id", `}"publicKey", "privateKey", "createdAt", "expiresAt", "alg", "crv") ` +
          `SELECT ${serial ? "" : "? || i, "}?, ?, strftime('%Y-%m-%dT%H:%M:%fZ', (? + i) / 1000.0, 'unixepoch'), ?, 'EdDSA', 'Ed25519' FROM n`,
      )
      .run(count, ...(serial ? [] : [prefix]), template.publicKey as string, template.privateKey as string, from, expiresAt);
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

  it("the read limit of a version before #298 is the configured defaultFindManyLimit when larger, else 100; the JWT lifetime is the jwt plugin's", () => {
    const limit = (defaultFindManyLimit: unknown) => jwksReadLimit({ advanced: { database: { defaultFindManyLimit } } } as never);
    expect(jwksReadLimit({} as never)).toBe(100);
    expect([undefined, 0, 50, 100, 100.9, 150, 200.5, 1000].map(limit)).toEqual([100, 100, 100, 100, 100, 150, 200, 1000]);
    // A negative limit is no LIMIT in SQLite, an infinite one too: every row was read and published.
    expect([-1, Number.POSITIVE_INFINITY].map(limit)).toEqual([null, null]);
    expect([Number.NaN, "300", null].map(limit)).toEqual([100, 100, 100]);
    expect(authDO({ secrets: legacy, findManyLimit: 200 }).readLimit).toBe(200);
    expect(authDO({ secrets: legacy }).tokenTtlMs).toBe(5 * 60_000);
    expect(authDO({ secrets: legacy, jwtTtl: "90s" }).tokenTtlMs).toBe(90_000);
    const ttl = (expirationTime: unknown) => jwksTokenTtlMs({ plugins: [{ id: "jwt", options: { jwt: expirationTime === undefined ? {} : { expirationTime } } }] } as never);
    expect(ttl(undefined)).toBe(15 * 60_000);
    expect(ttl(9_999_999_999)).toBeNull();
    // Ember's verifiers allow no clock skew (jose's jwtVerify without clockTolerance): 60 s of margin.
    expect(JWT_LEEWAY_MS).toBe(60_000);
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
      // them, the transaction's adapter (`txAdapter`, built per transaction executor), and a nested call runs inside
      // the outer transaction (its savepoint is open during the nested read). Both read jwks whole.
      const inTx = await ctx.adapter.transaction(async (tx) => ({
        jwks: (await tx.findMany({ model: "jwks" })).length,
        limited: (await tx.findMany({ model: "jwks", limit: 5 })).length,
        verification: (await tx.findMany({ model: "verification" })).length,
        nested: await tx.transaction(async (t2) => ({ jwks: (await t2.findMany({ model: "jwks" })).length, depth: d.store.depth() })),
      }));
      expect(inTx).toEqual({ jwks: 120, limited: 5, verification: 100, nested: { jwks: 120, depth: transactions ? 1 : 0 } });
      if (transactions) {
        // The executor's own transactions nest, one savepoint name each: an inner failure undoes only its own writes.
        d.store.sql.exec(`CREATE TABLE "nest_probe" ("v" TEXT)`);
        await d.store.transactional.transaction!(async (outer) => {
          outer.exec(`INSERT INTO "nest_probe" VALUES ('outer')`, []);
          await expect(
            outer.transaction!(async (inner) => {
              inner.exec(`INSERT INTO "nest_probe" VALUES ('inner')`, []);
              expect(d.store.depth()).toBe(2);
              throw new Error("inner failure");
            }),
          ).rejects.toThrow("inner failure");
          outer.exec(`INSERT INTO "nest_probe" VALUES ('after')`, []);
        });
        expect(d.store.deepest()).toBe(2);
        expect(d.store.sql.exec(`SELECT "v" FROM "nest_probe" ORDER BY rowid`).toArray()).toEqual([{ v: "outer" }, { v: "after" }]);
      }
    });
  }

  it("rows past expiresAt + the grace period are deleted at the next rotation and at boot; rows within it stay published", async () => {
    const d = authDO({ secrets: rotated(1) });
    const bearer = await d.signUp("prune@example.com", "Prune");
    for (let i = 0; i < 40; i++) await d.rotate();
    const all = ids(d);
    const [newest] = all;
    const retired = all.slice(1);
    // 10 keys expired 31 days ago, 10 expired 29 days ago (still published).
    expire(d, retired.slice(0, 10), 31 * DAY);
    expire(d, retired.slice(10, 20), 29 * DAY);
    expect(kidsOf(await d.jwks())).not.toContain(retired[0]);
    expect(kidsOf(await d.jwks())).toContain(retired[10]);
    await d.rotate();
    const after = ids(d);
    expect(after).toHaveLength(41 - 10);
    for (const id of retired.slice(0, 10)) expect(after).not.toContain(id);
    for (const id of [newest!, ...retired.slice(10)]) expect(after).toContain(id);
    expect(kidsOf(await d.jwks()).sort()).toEqual([...after].sort());
    // At boot too, before anything signs: 5 more past the grace period.
    expire(d, retired.slice(10, 15), 30 * DAY + 60_000);
    await d.boot();
    expect(rows(d)).toHaveLength(31 - 5);
    for (const id of retired.slice(10, 15)) expect(ids(d)).not.toContain(id);
    await agree(d, bearer);
  });

  it("every key Ember's adapter inserts takes the lowest rowid (text ids), before any boot or rotation; under serial it is appended and the mark follows it", async () => {
    const d = authDO({ secrets: rotated(1) });
    const bearer = await d.signUp("first@example.com", "First");
    for (let i = 0; i < 5; i++) await d.rotate();
    // Every key retired: Better Auth mints on its own at the next signature.
    expire(d, live(d).map((r) => r.id), 1000);
    const count = rows(d).length;
    const kid = decodeProtectedHeader(await d.token(bearer)).kid;
    expect(rows(d)).toHaveLength(count + 1);
    expect(ids(d)[0]).toBe(kid);
    await rollbackSigns(d, bearer, kid!);

    const s = authDO({ secrets: rotated(1), serial: true });
    expect(pass(s)).toEqual({ retired: 0, pruned: 0, drained: 0 });
    expect(mark(s)).toBe("0");
    const sb = await s.signUp("serial@example.com", "Serial");
    for (let i = 0; i < 3; i++) await s.rotate();
    const skid = decodeProtectedHeader(await s.token(sb)).kid;
    expect(ids(s).at(-1)).toBe(skid);
    expect(mark(s)).toBe(String(maxRowid(s)));
  });

  it("emergency rotation under serial ids (#217 b4): the new key never takes a deleted kid, twice over; an adapter without the floor is refused, never confirmed", async () => {
    const s = authDO({ secrets: rotated(1), serial: true });
    expect(pass(s)).toEqual({ retired: 0, pruned: 0, drained: 0 });
    const sb = await s.signUp("serial-emergency@example.com", "Serial");
    for (let i = 0; i < 3; i++) await s.rotate();
    const emergency = () => emergencyJwkRows({ sql: s.store.sql, n: s.n!, grant: { row: "{}", kid: "g" }, transaction: s.store.transactionSync, mint: s.signJWT });
    const deleted = new Set<string>();
    for (let round = 0; round < 2; round++) {
      const before = ids(s);
      const r = await emergency();
      expect([...r.deletedKids].sort()).toEqual([...before].sort());
      for (const k of r.deletedKids) deleted.add(k);
      const now = ids(s);
      expect(now).toHaveLength(1);
      expect(deleted.has(now[0]!)).toBe(false);
      expect(Number(now[0])).toBe(Math.max(...[...deleted].map(Number)) + 1);
      expect(s.store.sql.exec(`SELECT "value" FROM "_ember_auth_meta" WHERE "key" = ?`, JWKS_ID_FLOOR_META).toArray()[0]?.value).toBe(String(Number(now[0]) - 1));
      // It signs, and the next plain rotation appends above it.
      expect(decodeProtectedHeader(await s.token(sb)).kid).toBe(now[0]);
      expect(mark(s)).toBe(now[0]);
    }
    await s.rotate();
    expect(ids(s).every((k) => !deleted.has(k))).toBe(true);

    // Text ids: no floor kept (Better Auth's random ids).
    const t = authDO({ secrets: rotated(1) });
    await t.rotate();
    await emergencyJwkRows({ sql: t.store.sql, n: t.n!, grant: { row: "{}", kid: "g" }, transaction: t.store.transactionSync, mint: t.signJWT });
    expect(jwksRowidFloor(t.store.sql, t.n)).toBeNull();

    // Without the floor SQLite hands rowid 1 again: the rotation throws instead of confirming.
    const u = authDO({ secrets: rotated(1), serial: true, noFloor: true });
    for (let i = 0; i < 2; i++) await u.rotate();
    await expect(emergencyJwkRows({ sql: u.store.sql, n: u.n!, grant: { row: "{}", kid: "g" }, transaction: u.store.transactionSync, mint: u.signJWT })).rejects.toThrow(/committed \(every old key deleted\), but its new key took a deleted kid \(1\)/);
  });

  it("a table left by the truncated reads (rotations, then one key per signature): the first boot keeps the signing key and the keys /jwks published, deletes the rest; a rollback signs with the kept key", async () => {
    const d = authDO({ secrets: rotated(1) });
    const bearer = await d.signUp("broken@example.com", "Broken");
    const old = before298(d);
    // 101 rotations as before #298: the 101st key is already past the 100 rows those reads see.
    for (let i = 0; i < 101; i++) await old.rotate();
    // The bug, reproduced: rows 1-100 are all retired, so every signature mints, and /jwks lacks the new keys.
    for (let i = 0; i < 4; i++) await old.token(bearer);
    expect(old.truncated()).toBeGreaterThan(0);
    expect(old.appended()).toBe(105);
    expect(rows(d)).toHaveLength(105);
    expect(live(d)).toHaveLength(5);
    const stale = await old.jwks();
    expect(stale.keys).toHaveLength(100);
    const signing = newestLiveJwk(d.store.sql, d.n!)!.id;
    expect(kidsOf(stale)).not.toContain(signing);
    const published = ids(d).slice(0, 100);
    // 20 of the published keys are also past the grace period.
    expire(d, published.slice(0, 20), 31 * DAY);

    // The new version's first boot: the signing key first, then the 100 published rows; the 4 others (never
    // published, so no verifier ever had them) moved out and deleted; then the 20 past the grace period.
    const r = pass(d);
    expect(r).toEqual({ recovered: { kept: 101, unpublished: 4 }, retired: 0, pruned: 20, drained: 105 });
    expect(jwksBootWarnings(r)).toEqual([
      `ember: auth jwks recovered (#298): kept 101 keys (the signing key and the ones /jwks published); 4 keys no verifier ever had are deleted in batches of ${JWKS_BATCH}`,
    ]);
    expect(ids(d)).toEqual([signing, ...published.slice(20)]);
    expect(undrained(d)).toBe(false);
    expect(live(d).map((x) => x.id)).toEqual([signing]);
    expect(mark(d)).toBe(String(maxRowid(d)));
    // Done: the next pass writes nothing.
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
    expect(ids(d)[0]).toBe(next);
    await rollbackSigns(d, bearer, next);
  });

  it("the first 100 rows all still published (100 rotations within 30 days): 101 rows kept, the signing key first, so a rollback still sees it", async () => {
    const d = authDO({ secrets: rotated(1) });
    const bearer = await d.signUp("full@example.com", "Full");
    const old = before298(d);
    for (let i = 0; i < 101; i++) await old.rotate();
    for (let i = 0; i < 2; i++) await old.token(bearer);
    expect(old.truncated()).toBeGreaterThan(0);
    const signing = newestLiveJwk(d.store.sql, d.n!)!.id;
    expect(pass(d).recovered).toEqual({ kept: 101, unpublished: 2 });
    expect(rows(d)).toHaveLength(101);
    expect(ids(d)[0]).toBe(signing);
    expect(await agree(d, bearer)).toBe(signing);
    await rollbackSigns(d, bearer, signing);
  });

  it("a rollback that rotates past the rows it reads, then a roll-forward: the boot moves out the keys it minted past them, at once", async () => {
    const d = authDO({ secrets: rotated(1) });
    const bearer = await d.signUp("rollback@example.com", "Rollback");
    for (let i = 0; i < 5; i++) await d.rotate();
    expect(pass(d)).toEqual({ retired: 0, pruned: 0, drained: 0 });
    // Rolled back: 100 rotations; from the 96th on its new key lands past the 100 rows it reads, so every signature
    // mints again (#298 back, for as long as the rollback lasts).
    const old = before298(d);
    for (let i = 0; i < 100; i++) await old.rotate();
    for (let i = 0; i < 3; i++) await old.token(bearer);
    expect(old.truncated()).toBeGreaterThan(0);
    expect(old.appended()).toBe(103);
    expect(rows(d)).toHaveLength(108);
    const stale = await old.jwks();
    expect(stale.keys).toHaveLength(100);
    const signing = newestLiveJwk(d.store.sql, d.n!)!.id;
    expect(kidsOf(stale)).not.toContain(signing);
    const published = ids(d).slice(0, 100);
    // Rolled forward: the boot moves out the 7 keys the rollback minted past the rows it read (never published), keeps
    // the signing key and every published key; /jwks has none of the 7.
    const r = pass(d);
    expect(r.recovered).toEqual({ kept: 101, unpublished: 7 });
    expect(ids(d)).toEqual([signing, ...published]);
    expect(kidsOf(await d.jwks()).sort()).toEqual([signing, ...published].sort());
    expect(await agree(d, bearer)).toBe(signing);
    await rollbackSigns(d, bearer, signing);
    // This version's own keys past 100 rows are never taken for another version's: 100 more rotations, then a boot.
    for (let i = 0; i < 100; i++) await d.rotate();
    expect(rows(d).length).toBeGreaterThan(100);
    expect(pass(d).recovered).toBeUndefined();
  }, 60_000);

  it("defaultFindManyLimit 200: a version before #298 published 200 rows, so 150 keys all stay, and the boundary is the 200th row", async () => {
    const d = authDO({ secrets: rotated(1), findManyLimit: 200 });
    const bearer = await d.signUp("limit@example.com", "Limit");
    const old = before298(d);
    expect(old.limit).toBe(200);
    for (let i = 0; i < 150; i++) await old.rotate();
    expect(old.truncated()).toBeGreaterThan(0);
    // Every one of the 150 keys was published (a fixed boundary of 100 would have moved 50 of them out).
    expect((await old.jwks()).keys).toHaveLength(150);
    const before = ids(d);
    expect(pass(d).recovered).toBeUndefined();
    expect(ids(d).sort()).toEqual([...before].sort());
    expect((await d.jwks()).keys).toHaveLength(150);
    // Rolled back again: 60 rotations, the last 10 past the 200 rows it reads, then 2 signatures.
    for (let i = 0; i < 60; i++) await old.rotate();
    for (let i = 0; i < 2; i++) await old.token(bearer);
    const stale = await old.jwks();
    expect(stale.keys).toHaveLength(200);
    const signing = newestLiveJwk(d.store.sql, d.n!)!.id;
    expect(kidsOf(stale)).not.toContain(signing);
    const published = ids(d).slice(0, 200);
    expect(pass(d).recovered).toEqual({ kept: 201, unpublished: 11 });
    expect(ids(d)).toEqual([signing, ...published]);
    expect(await agree(d, bearer)).toBe(signing);
    await rollbackSigns(d, bearer, signing);
  }, 60_000);

  describe('generateId "serial": the id is the rowid, so the signing key keeps its place', () => {
    /**
     * An outage under serial: `limit` rotations as before #298 (the read limit), one more past it, two signatures
     * past it too. The newest live key (the signing key) would be the row just past the ones a rollback reads.
     */
    const outage = async (findManyLimit?: number) => {
      const d = authDO({ secrets: rotated(1), serial: true, ...(findManyLimit !== undefined ? { findManyLimit } : {}) });
      const bearer = await d.signUp(`serial${Math.random()}@example.com`, "Serial");
      const old = before298(d);
      for (let i = 0; i <= old.limit; i++) await old.rotate();
      for (let i = 0; i < 2; i++) await old.token(bearer);
      expect(old.truncated()).toBeGreaterThan(0);
      expect(rows(d)).toHaveLength(old.limit + 3);
      const signing = newestLiveJwk(d.store.sql, d.n!)!.id;
      expect(signing).toBe(String(old.limit + 3));
      // The oldest retired key; every other one was retired by the rotations just now.
      const oldest = ids(d)[0]!;
      // Slightly ahead of the clock, so the keys retired just now are retired at that time too.
      const at = Date.now() + 1000;
      const boundary = at - d.tokenTtlMs! - JWT_LEEWAY_MS;
      d.store.sql.exec(`UPDATE "jwks" SET "expiresAt" = ? WHERE "id" = ?`, new Date(boundary).toISOString(), oldest);
      return { d, bearer, old, signing, oldest, at };
    };

    it("a key that is deleted never gives its kid to another: after the boot's prune, a rotation's without a grace period, and the recovery", async () => {
      const d = authDO({ secrets: rotated(1), serial: true });
      const bearer = await d.signUp("serial-kid@example.com", "Serial");
      const seen = new Set<string>();
      /** The key that signs now, which no other was before. */
      const fresh = async () => {
        const kid = decodeProtectedHeader(await d.token(bearer)).kid!;
        expect([...seen]).not.toContain(kid);
        ids(d).forEach((id) => seen.add(id));
      };
      for (let i = 0; i < 3; i++) await d.rotate();
      ids(d).forEach((id) => seen.add(id));
      expire(d, ids(d), d.graceMs + DAY);
      expect(pass(d).pruned).toBe(seen.size);
      expect(ids(d)).toEqual([]);
      await fresh();
      expire(d, ids(d), 1000);
      await rotateJwkRows({ sql: d.store.sql, n: d.n!, graceMs: 0, transaction: d.store.transactionSync, mint: d.signJWT });
      expect(ids(d)).toHaveLength(1);
      await rotateJwkRows({ sql: d.store.sql, n: d.n!, graceMs: -1000, transaction: d.store.transactionSync, mint: d.signJWT });
      expect(ids(d)).toHaveLength(1);
      expect(Number(ids(d)[0])).toBe(seen.size + 2);

      // The recovery moves the newest rows out, one that signs no more among them.
      const o = await outage();
      const last = ids(o.d).at(-1)!;
      expire(o.d, [last], 0);
      const trigger = idFloorDDL({ advanced: { database: { generateId: "serial" } }, plugins: [jwt()] }).find((stmt) => stmt.startsWith("CREATE") && stmt.includes('ON "jwks"'))!;
      idFloorDDL({ advanced: { database: { generateId: "serial" } }, plugins: [jwt()] }).filter((stmt) => stmt.startsWith("CREATE TABLE") || stmt === trigger).forEach((stmt) => o.d.store.sql.exec(stmt));
      expect(pass(o.d).recovered).toBeDefined();
      expect(o.d.store.sql.exec(`SELECT sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'jwks' AND sql = ?`, trigger).toArray()).toHaveLength(1);
      expect(ids(o.d)).not.toContain(last);
      await o.d.rotate();
      expect(ids(o.d).at(-1)).toBe(String(Number(last) + 1));
      // Text ids: none is kept.
      const t = authDO({ secrets: rotated(1) });
      await t.rotate();
      expire(t, ids(t), t.graceMs + DAY);
      expect(pass(t).pruned).toBeGreaterThan(0);
      expect(t.store.sql.exec(`SELECT 1 FROM "_ember_auth_meta" WHERE "key" = ?`, JWKS_ID_FLOOR_META).toArray()).toEqual([]);
    });

    it("a key this version mints raises the mark only when it is the one row above it: after a failed boot pass, a rollback's rows stay above, and the next boot moves them out", async () => {
      const d = authDO({ secrets: rotated(1), serial: true });
      const bearer = await d.signUp("serial-mark@example.com", "Serial");
      for (let i = 0; i < 3; i++) await d.rotate();
      expect(pass(d).error).toBeUndefined();
      // With every row accounted for, a mint is the one row above the mark: the mark follows it.
      await d.rotate();
      expect(mark(d)).toBe(String(maxRowid(d)));
      const markBefore = mark(d);
      // Rolled back: rotations past the 100 rows it reads, then signatures, each minting past them.
      const old = before298(d);
      for (let i = 0; i < 100; i++) await old.rotate();
      for (let i = 0; i < 2; i++) await old.token(bearer);
      expect(old.truncated()).toBeGreaterThan(0);
      expect(rows(d)).toHaveLength(106);
      const stay = ids(d).slice(0, 100);
      const gone = ids(d).slice(100);
      // Rolled forward, the boot pass fails; a rotation mints a key appended after the rollback's rows.
      const failing: SqlLike = {
        exec: (q, ...p) => {
          if (q.startsWith("ALTER TABLE")) throw new Error("injected");
          return d.store.sql.exec(q, ...p);
        },
      };
      expect(pass(d, failing).error).toBe("injected");
      // The key this version signs with meanwhile: the rollback's last mint, which the rotation records.
      const k = newestLiveJwk(d.store.sql, d.n!)!.id;
      await d.rotate();
      expect(mark(d)).toBe(markBefore);
      const signing = newestLiveJwk(d.store.sql, d.n!)!.id;
      expect(signing).toBe(String(maxRowid(d)));
      const r = pass(d);
      // The rollback's 100 published rows, the new signing key, and k; k and the new key are past the 100 rows a
      // rollback reads, so no expired key is dropped (the boot warns).
      expect(r.recovered).toEqual({ kept: 102, unpublished: 5 });
      expect(r.serialRollbackUnsafe).toBe(100);
      const kids = kidsOf(await d.jwks());
      expect(kids.sort()).toEqual([signing, k, ...stay].sort());
      expect(kids.filter((x) => gone.includes(x))).toEqual([k]);
    });

    it("a key this version mints while a rollback's rows wait above the mark is recorded at its mint: kept by the next recovery even when no rotation retired it", async () => {
      const d = authDO({ secrets: rotated(1), serial: true });
      const bearer = await d.signUp("serial-signed@example.com", "Serial");
      for (let i = 0; i < 3; i++) await d.rotate();
      expect(pass(d).error).toBeUndefined();
      const old = before298(d);
      for (let i = 0; i < 100; i++) await old.rotate();
      for (let i = 0; i < 2; i++) await old.token(bearer);
      const failing: SqlLike = {
        exec: (q, ...p) => {
          if (q.startsWith("ALTER TABLE")) throw new Error("injected");
          return d.store.sql.exec(q, ...p);
        },
      };
      expect(pass(d, failing).error).toBe("injected");
      await d.rotate();
      const a = newestLiveJwk(d.store.sql, d.n!)!.id;
      const token = await d.token(bearer);
      expect(decodeProtectedHeader(token).kid).toBe(a);
      // A second mint racing a: a is no longer live, and no rotation retired it (here: its expiry set, then a mint).
      expire(d, [a], 0);
      await d.signJWT();
      const b = newestLiveJwk(d.store.sql, d.n!)!.id;
      expect(b).not.toBe(a);
      expect(pass(d).error).toBeUndefined();
      const jwks = await d.jwks();
      expect(kidsOf(jwks)).toEqual(expect.arrayContaining([a, b]));
      await expect(jwtVerify(token, createLocalJWKSet(jwks))).resolves.toBeTruthy();
    });

    it("the recovery deletes the oldest retired key once every token it signed has expired (expiresAt + JWT lifetime + 60 s, to the millisecond), so a rollback signs with the signing key", async () => {
      const { d, bearer, old, signing, oldest, at } = await outage();
      const before = ids(d);
      const r = pass(d, d.store.sql, { now: at });
      expect(r.recovered).toEqual({ kept: 100, unpublished: 2, dropped: oldest });
      // Every row is counted once: kept, moved out unpublished, or the one dropped (which was copied, then deleted).
      const after = ids(d);
      const movedOut = before.filter((id) => !after.includes(id) && id !== oldest);
      expect(movedOut).toEqual(before.slice(old.limit, old.limit + 2));
      expect(r.recovered!.unpublished).toBe(movedOut.length);
      expect(before.length).toBe(r.recovered!.kept + r.recovered!.unpublished + 1);
      expect(r.serialRollbackUnsafe).toBe(100);
      expect(jwksBootWarnings(r)).toEqual([
        `ember: auth jwks recovered (#298): kept 100 keys (the signing key and the ones /jwks published); 2 keys no verifier ever had are deleted in batches of ${JWKS_BATCH}`,
        `ember: auth jwks recovery (#298, generateId "serial") deleted the expired key ${oldest} before its grace period ended, so the signing key stays within the rows a rollback to a version before #298 reads; every token it signed has expired`,
        'ember: auth jwks holds 100 keys or more under generateId "serial" (#298): the id is the rowid, so the signing key cannot be moved first; a rollback to a version before #298 (which reads 100 rows) misses it, or loses it at its first rotation, until the table holds fewer than 100 keys',
      ]);
      expect(ids(d)).not.toContain(oldest);
      expect(ids(d).at(-1)).toBe(signing);
      expect(ids(d).indexOf(signing)).toBe(old.limit - 1);
      expect(await agree(d, bearer)).toBe(signing);
      await rollbackSigns(d, bearer, signing);
    });

    it("one millisecond earlier no key qualifies: 101 rows kept, a warning, and a rollback misses the signing key", async () => {
      const { d, old, signing, oldest, at } = await outage();
      const r = pass(d, d.store.sql, { now: at - 1 });
      expect(r.recovered).toEqual({ kept: 101, unpublished: 2, overLimit: true });
      expect(jwksBootWarnings(r)).toContain(
        'ember: auth jwks recovery (#298, generateId "serial") deleted no published key: none has outlived every token it signed, so the signing key is the row just past the ones a rollback to a version before #298 reads',
      );
      expect(ids(d)).toContain(oldest);
      expect(ids(d).indexOf(signing)).toBe(old.limit);
      expect(kidsOf(await before298(d).jwks())).not.toContain(signing);
    });

    it("the rule follows a configured read limit (defaultFindManyLimit 120)", async () => {
      const { d, bearer, old, signing, oldest, at } = await outage(120);
      expect(old.limit).toBe(120);
      const r = pass(d, d.store.sql, { now: at });
      expect(r.recovered).toEqual({ kept: 120, unpublished: 2, dropped: oldest });
      expect(r.serialRollbackUnsafe).toBe(120);
      expect(ids(d).indexOf(signing)).toBe(119);
      await rollbackSigns(d, bearer, signing);
      // The keys this version mints raise the mark (`noteJwksRowid`): the next boot takes none of them for another version's.
      await d.rotate();
      expect(mark(d)).toBe(String(maxRowid(d)));
      expect(pass(d).recovered).toBeUndefined();
    });

    it("the boot warns once the table holds as many keys as a rollback reads, never below, never with text ids", async () => {
      const d = authDO({ secrets: rotated(1), serial: true });
      for (let i = 0; i < 3; i++) await d.rotate();
      const retiredAt = new Date(Date.now() - DAY).toISOString();
      seed(d, 96, "bulk-", Date.now() - 10 * DAY, retiredAt);
      // 99 rows: a rollback still reads them all, and its first rotation mints the 100th.
      const below = pass(d);
      expect(below.serialRollbackUnsafe).toBeUndefined();
      expect(jwksBootWarnings(below)).toEqual([]);
      seed(d, 1, "one-more-", Date.now() - 10 * DAY, retiredAt);
      const at = pass(d);
      expect(at.serialRollbackUnsafe).toBe(100);
      expect(jwksBootWarnings(at)).toHaveLength(1);
      expect(jwksBootWarnings(at)[0]).toMatch(/holds 100 keys or more under generateId "serial"/);
      // Text ids: the signing key is moved first, so no warning at any size.
      const t = authDO({ secrets: rotated(1) });
      for (let i = 0; i < 3; i++) await t.rotate();
      seed(t, 150, "bulk-", Date.now() - 10 * DAY, retiredAt);
      expect(pass(t).serialRollbackUnsafe).toBeUndefined();
    });
  });

  it("200,000 keys minted by the truncated reads: the first boot leaves 101 rows at once with no statement answering more than one row, and the rest goes in bounded batches", async () => {
    const d = authDO({ secrets: rotated(1) });
    const bearer = await d.signUp("huge@example.com", "Huge");
    const old = before298(d);
    for (let i = 0; i < 101; i++) await old.rotate();
    // One key per signature, copies of a real key, older than the signing key the last signature mints.
    const SURPLUS = 200_000;
    seed(d, SURPLUS, "bug-");
    await old.token(bearer);
    const signing = newestLiveJwk(d.store.sql, d.n!)!.id;
    const total = 101 + SURPLUS + 1;
    expect(rows(d)).toHaveLength(total);

    // The boot reads no table into memory: every statement answers at most one row (one per algorithm; Ember has one).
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
    expect(first.undrained).toBe(true);
    expect(widest).toBeLessThanOrEqual(1);
    // Every hot path reads the 101 rows at once: /jwks, the signing key, Better Auth's signatures.
    expect(rows(d)).toHaveLength(101);
    expect((await d.jwks()).keys).toHaveLength(101);
    expect(await agree(d, bearer)).toBe(signing);
    await rollbackSigns(d, bearer, signing);
    // The moved table goes JWKS_BATCH rows per boot (or rotation, or drain batch), then is dropped.
    let passes = 1;
    let left = total - JWKS_BATCH;
    while (undrained(d)) {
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

  it("a rotation drains the moved table too, and so does a drain batch on its own (the Auth DO's traffic)", async () => {
    const d = authDO({ secrets: rotated(1) });
    const bearer = await d.signUp("drain@example.com", "Drain");
    const old = before298(d);
    for (let i = 0; i < 101; i++) await old.rotate();
    for (let i = 0; i < 3; i++) await old.token(bearer);
    // A first pass that stops before its drain: the moved table is still there.
    const noDrain: SqlLike = { exec: (q, ...p) => (/DELETE FROM "_ember_jwks_unpublished_/.test(q) ? { toArray: () => [] } : d.store.sql.exec(q, ...p)) };
    expect(pass(d, noDrain).recovered).toEqual({ kept: 101, unpublished: 3 });
    expect(undrained(d)).toBe(true);
    expect(await d.rotate()).toMatchObject({ drained: 104 });
    expect(undrained(d)).toBe(false);

    const e = authDO({ secrets: rotated(1) });
    const eb = await e.signUp("drain2@example.com", "Drain");
    const eold = before298(e);
    for (let i = 0; i < 101; i++) await eold.rotate();
    seed(e, 25_000, "bug-");
    await eold.token(eb);
    expect(pass(e, { exec: (q, ...p) => (/DELETE FROM "_ember_jwks_unpublished_/.test(q) ? { toArray: () => [] } : e.store.sql.exec(q, ...p)) }).undrained).toBe(true);
    const batch = () => drainJwks({ sql: e.store.sql, transaction: e.store.transactionSync });
    expect(batch()).toEqual({ drained: JWKS_BATCH, left: true });
    expect(batch()).toEqual({ drained: JWKS_BATCH, left: true });
    expect(batch()).toEqual({ drained: 25_102 - 2 * JWKS_BATCH, left: false });
    expect(undrained(e)).toBe(false);
    expect(batch()).toEqual({ drained: 0, left: false });
  }, 60_000);

  it("the recovery keeps every index, trigger and view on jwks; none fires for the copy or the drain, and the triggers fire on jwks afterwards", async () => {
    const d = authDO({ secrets: rotated(1) });
    const bearer = await d.signUp("triggers@example.com", "Triggers");
    const old = before298(d);
    for (let i = 0; i < 101; i++) await old.rotate();
    for (let i = 0; i < 3; i++) await old.token(bearer);
    // The feed triggers auth-refresh.md §3.1 plans (b3), an index and a view.
    d.store.db.exec(`
      CREATE TABLE "feed" ("k" TEXT);
      CREATE INDEX "jwks_created" ON "jwks" ("createdAt");
      CREATE TRIGGER "jwks_k" AFTER UPDATE OF "expiresAt" ON "jwks" BEGIN INSERT INTO "feed" VALUES ('k:' || new."id"); END;
      CREATE TRIGGER "jwks_kx" AFTER DELETE ON "jwks" BEGIN INSERT INTO "feed" VALUES ('kx:' || old."id"); END;
      CREATE VIEW "jwks_live" AS SELECT "id" FROM "jwks" WHERE "expiresAt" IS NULL;
    `);
    const objects = () => d.store.sql.exec(`SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name IN ('jwks_created', 'jwks_k', 'jwks_kx', 'jwks_live') ORDER BY name`).toArray();
    const before = objects();
    expect(before).toHaveLength(4);
    const signing = newestLiveJwk(d.store.sql, d.n!)!.id;
    const r = pass(d);
    expect(r.recovered).toEqual({ kept: 101, unpublished: 3 });
    expect(r.drained).toBe(104);
    expect(objects()).toEqual(before);
    expect(d.store.sql.exec(`SELECT name FROM sqlite_master WHERE substr(tbl_name, 1, ?) = ?`, UNPUBLISHED_JWKS_PREFIX.length, UNPUBLISHED_JWKS_PREFIX).toArray()).toEqual([]);
    // Nothing fired: not for the copy, nor for the drain's deletes.
    expect(d.store.sql.exec(`SELECT "k" FROM "feed"`).toArray()).toEqual([]);
    expect(d.store.sql.exec(`SELECT "id" FROM "jwks_live"`).toArray()).toEqual([{ id: signing }]);
    // The triggers are on jwks: the next rotation's retirement fires one.
    await d.rotate();
    expect(d.store.sql.exec(`SELECT "k" FROM "feed"`).toArray()).toEqual([{ k: `k:${signing}` }]);
  });

  /** The real feed (#217 b2, `refresh/feed.ts`) installed on this database, and the rows it holds. */
  const withFeed = (d: DO) => {
    d.store.transactionSync(() => installFeed(d.store.sql, feedDDL(d.options, {}), true));
    return () => d.store.sql.exec(`SELECT "k" FROM "${FEED_TABLE}" ORDER BY seq`).toArray().map((r) => String(r.k));
  };

  it("b2's feed triggers on jwks: #298's recovery and drain write no feed row; the triggers fire on jwks afterwards", async () => {
    const d = authDO({ secrets: rotated(1) });
    const bearer = await d.signUp("feed-recovery@example.com", "Feed");
    const old = before298(d);
    for (let i = 0; i < 101; i++) await old.rotate();
    for (let i = 0; i < 3; i++) await old.token(bearer);
    const feed = withFeed(d);
    const triggers = () => d.store.sql.exec(`SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND name LIKE '_ember_feed_jwks%' ORDER BY name`).toArray();
    const before = triggers();
    expect(before.map((t) => t.name)).toEqual(["_ember_feed_jwks_del", "_ember_feed_jwks_upd"]);
    const signing = newestLiveJwk(d.store.sql, d.n!)!.id;
    const r = pass(d);
    expect(r.recovered).toEqual({ kept: 101, unpublished: 3 });
    expect(r.drained).toBe(104);
    expect(triggers()).toEqual(before);
    // Neither the copy nor the drain's deletes wrote a row.
    expect(feed()).toEqual([]);
    await d.rotate();
    expect(feed()).toEqual([`k:${signing}`]);
  });

  it("b2's feed triggers on jwks: a retirement writes k:, a deletion past the grace period kx:, a re-wrap nothing (§3.1)", async () => {
    const d = authDO({ secrets: rotated(1) });
    await d.token(await d.signUp("feed-rows@example.com", "Feed"));
    const feed = withFeed(d);
    const first = newestLiveJwk(d.store.sql, d.n!)!.id;
    // Two live keys (two mints racing): the boot's maintenance retires the older: one k: row.
    const second = "racing-key";
    d.store.sql.exec(`INSERT INTO "jwks" ("id", "publicKey", "privateKey", "createdAt") SELECT ?, "publicKey", "privateKey", ? FROM "jwks" WHERE "id" = ?`, second, new Date(Date.now() + 1000).toISOString(), first);
    expect(pass(d).retired).toBe(1);
    expect(feed()).toEqual([`k:${first}`]);
    // A rotation retires the live key (k:), then the key past its grace period goes at the next pass (kx:).
    await d.rotate();
    expect(feed()).toEqual([`k:${first}`, `k:${second}`]);
    d.store.sql.exec(`UPDATE "jwks" SET "expiresAt" = ? WHERE "id" = ?`, new Date(Date.now() - d.graceMs - 1000).toISOString(), first);
    expect(feed()).toHaveLength(3);
    expect(pass(d).pruned).toBe(1);
    expect(feed().slice(3)).toEqual([`kx:${first}`]);
    // D-b12's re-wrap of the newest key (an older generation bound before) changes privateKey only: no row.
    const rows = feed().length;
    const d2 = authDO({ secrets: rotated(1, 2), db: d.store, transactions: false });
    const plan = await d2.boot();
    expect(plan.jwk).toBeDefined();
    expect(feed()).toHaveLength(rows);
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
      expect(mark(d)).toBe(String(maxRowid(d)));
    }
  });

  it("two live keys (two mints racing): the boot retires the older and moves the newer first", async () => {
    const d = authDO({ secrets: legacy });
    for (let i = 0; i < 3; i++) await d.rotate();
    const [kept, ...rest] = ids(d);
    // Distinct creation times (the tie has its own test below).
    const created = String(d.store.sql.exec(`SELECT "createdAt" FROM "jwks" WHERE "id" = ?`, kept!).toArray()[0]!.createdAt);
    d.store.sql.exec(`UPDATE "jwks" SET "expiresAt" = NULL, "createdAt" = ? WHERE "id" = ?`, new Date(Date.parse(created) - 1000).toISOString(), rest[1]!);
    d.store.sql.exec(`UPDATE "jwks" SET rowid = (SELECT MAX(rowid) FROM "jwks") + 1 WHERE "id" = ?`, kept!);
    expect(pass(d)).toEqual({ retired: 1, pruned: 0, drained: 0 });
    expect(ids(d)[0]).toBe(kept);
    expect(live(d).map((r) => r.id)).toEqual([kept]);
  });

  it("a tie on createdAt goes to the lower rowid everywhere: Better Auth's signature, newestLiveJwk, newestFirst, the boot's keeper", async () => {
    const d = authDO({ secrets: legacy });
    const bearer = await d.signUp("tie@example.com", "Tie");
    for (let i = 0; i < 2; i++) await d.rotate();
    const [a, b] = ids(d);
    // Both live, created at the same millisecond; b (minted first) moved to the lowest rowid, so the tie follows the
    // rowid, not the order the keys were minted in.
    d.store.sql.exec(`UPDATE "jwks" SET "expiresAt" = NULL, "createdAt" = ?`, new Date(Date.now() - 60_000).toISOString());
    d.store.sql.exec(`UPDATE "jwks" SET rowid = (SELECT MIN(rowid) FROM "jwks") - 1 WHERE "id" = ?`, b!);
    expect(ids(d)).toEqual([b, a]);
    expect(decodeProtectedHeader(await d.token(bearer)).kid).toBe(b);
    expect(newestLiveJwk(d.store.sql, d.n!)!.id).toBe(b);
    expect(kidsOf(newestFirst({ keys: [...(await d.jwks()).keys].reverse() }, d.store.sql, d.n!))[0]).toBe(b);
    expect(rows(d)).toHaveLength(2);
    expect(pass(d)).toEqual({ retired: 1, pruned: 0, drained: 0 });
    expect(live(d).map((r) => r.id)).toEqual([b]);
  });

  it("a rotation that minted but failed before its ordering step: the retry with the same rotation id replays, and the replay puts the new key first", async () => {
    const d = authDO({ secrets: legacy });
    // As the Auth DO: its boot pass runs before any rotation, so the mark exists (rotations never create it).
    expect(pass(d).error).toBeUndefined();
    for (let i = 0; i < 3; i++) await d.rotate();
    let failOrdering = true;
    let calls = 0;
    const call = () => {
      calls = 0;
      return rotateOnce({
        sql: d.store.sql,
        rotationId: "rotation-1",
        kids: () => allKids(d.store.sql, d.n!),
        settle: () => settleJwks({ sql: d.store.sql, n: d.n, transaction: d.store.transactionSync }),
        rotate: async () => {
          await rotateJwkRows({
            sql: d.store.sql,
            n: d.n!,
            graceMs: d.graceMs,
            // The key lands at the end (minted by another adapter, or a rollback's), then the ordering step fails.
            mint: async () => {
              await d.signJWT();
              d.store.sql.exec(`UPDATE "jwks" SET rowid = (SELECT MAX(rowid) FROM "jwks") + 1 WHERE "id" = ?`, newestLiveJwk(d.store.sql, d.n!)!.id);
            },
            transaction: (fn) => {
              if (++calls === 2 && failOrdering) throw new Error("SQLITE_FULL: injected failure of the ordering step");
              d.store.transactionSync(fn);
            },
          });
        },
        answer: async () => ({ keys: (await d.jwks()).keys }),
      });
    };
    await expect(call()).rejects.toThrow(/injected failure of the ordering step/);
    const minted = newestLiveJwk(d.store.sql, d.n!)!.id;
    expect(ids(d).at(-1)).toBe(minted);
    failOrdering = false;
    const retry = await call();
    expect(retry.replayed).toBe(true);
    expect(kidsOf(retry)).toContain(minted);
    expect(ids(d)[0]).toBe(minted);
    expect(rows(d)).toHaveLength(4);
    expect(mark(d)).toBe(String(maxRowid(d)));
  });

  it("a failure after the table was renamed and refilled rolls the whole pass back: the rows, the table names and the mark as before", async () => {
    const d = authDO({ secrets: rotated(1) });
    const bearer = await d.signUp("rollback-tx@example.com", "Tx");
    const old = before298(d);
    for (let i = 0; i < 101; i++) await old.rotate();
    for (let i = 0; i < 3; i++) await old.token(bearer);
    const tables = () => d.store.sql.exec(`SELECT type, name, sql FROM sqlite_master ORDER BY type, name`).toArray();
    const full = () => d.store.sql.exec(`SELECT rowid AS r, * FROM "jwks" ORDER BY rowid`).toArray();
    const before = { rows: full(), tables: tables(), mark: mark(d) };
    expect(before.mark).toBeUndefined();
    // The mark is the pass's last write: the table was renamed, recreated and refilled before it fails.
    const statements: string[] = [];
    const failing: SqlLike = {
      exec(q, ...p) {
        statements.push(q);
        if (q.startsWith(`INSERT OR REPLACE INTO "_ember_auth_meta"`)) throw new Error("SQLITE_FULL: injected write failure");
        return d.store.sql.exec(q, ...p);
      },
    };
    const r = pass(d, failing);
    expect(r.error).toMatch(/injected write failure/);
    expect(statements.some((q) => q.startsWith(`ALTER TABLE "jwks" RENAME TO "${UNPUBLISHED_JWKS_PREFIX}_1"`))).toBe(true);
    expect(statements.some((q) => q.startsWith(`INSERT INTO "jwks" SELECT * FROM "${UNPUBLISHED_JWKS_PREFIX}_1"`))).toBe(true);
    expect({ rows: full(), tables: tables(), mark: mark(d) }).toEqual(before);
    // And the next boot recovers as if nothing had happened.
    expect(pass(d).recovered).toEqual({ kept: 101, unpublished: 3 });
  });

  /** Every row's id, with what a rolled-back version left: the kids that must stay published and the ones that must go. */
  const liveIds = (d: DO) => live(d).map((r) => String(r.id));

  const failAlter = (d: DO): SqlLike => ({
    exec: (q, ...p) => {
      if (q.startsWith("ALTER TABLE")) throw new Error("injected");
      return d.store.sql.exec(q, ...p);
    },
  });

  it("re-check 3 PROBE3: after a failed boot pass this version signs with the rollback's newest key; a rotation, then a completed boot: that key stays published, and its token verifies", async () => {
    const d = authDO({ secrets: rotated(1) });
    const bearer = await d.signUp("p3@example.com", "P3");
    for (let i = 0; i < 3; i++) await d.rotate();
    expect(pass(d).error).toBeUndefined();
    const old = before298(d);
    for (let i = 0; i < 100; i++) await old.rotate();
    for (let i = 0; i < 3; i++) await old.token(bearer);
    expect(old.truncated()).toBeGreaterThan(0);
    const minted = ids(d).slice(100);
    expect(pass(d, failAlter(d)).error).toBe("injected");
    const k = newestLiveJwk(d.store.sql, d.n!)!.id;
    expect(minted).toContain(k);
    const token = await d.token(bearer);
    expect(decodeProtectedHeader(token).kid).toBe(k);
    expect(kidsOf(await d.jwks())).toContain(k);
    await d.rotate();
    expect(JSON.parse(String(d.store.sql.exec(`SELECT "value" FROM "_ember_auth_meta" WHERE "key" = ?`, JWKS_SIGNED_META).toArray()[0]?.value))).toEqual([k]);
    const r = pass(d);
    expect(r.error).toBeUndefined();
    expect(r.recovered).toEqual({ kept: 102, unpublished: 5 });
    const jwks = await d.jwks();
    expect(kidsOf(jwks)).toContain(k);
    expect(kidsOf(jwks).filter((x) => minted.includes(x))).toEqual([k]);
    await expect(jwtVerify(token, createLocalJWKSet(jwks))).resolves.toBeTruthy();
    // The completed pass clears the record.
    expect(d.store.sql.exec(`SELECT 1 FROM "_ember_auth_meta" WHERE "key" = ?`, JWKS_SIGNED_META).toArray()).toEqual([]);
  }, 60_000);

  it('re-check 3 PROBE4 (generateId "serial"): after a failed boot pass, two rotations by this version and a token signed with the first new key: both its keys stay published, and the token verifies', async () => {
    const d = authDO({ secrets: rotated(1), serial: true });
    const bearer = await d.signUp("p4@example.com", "P4");
    for (let i = 0; i < 3; i++) await d.rotate();
    expect(pass(d).error).toBeUndefined();
    const old = before298(d);
    for (let i = 0; i < 100; i++) await old.rotate();
    for (let i = 0; i < 3; i++) await old.token(bearer);
    expect(old.truncated()).toBeGreaterThan(0);
    const before = ids(d);
    expect(pass(d, failAlter(d)).error).toBe("injected");
    await d.rotate();
    const a = newestLiveJwk(d.store.sql, d.n!)!.id;
    expect(before).not.toContain(a);
    const token = await d.token(bearer);
    expect(decodeProtectedHeader(token).kid).toBe(a);
    await d.rotate();
    const b = newestLiveJwk(d.store.sql, d.n!)!.id;
    const r = pass(d);
    expect(r.error).toBeUndefined();
    expect(r.recovered).toBeDefined();
    const jwks = await d.jwks();
    expect(kidsOf(jwks)).toEqual(expect.arrayContaining([a, b]));
    await expect(jwtVerify(token, createLocalJWKSet(jwks))).resolves.toBeTruthy();
    // The rollback's keys that no verifier had are gone (its newest, which this version signed with, stays).
    const k = before.at(-1)!;
    expect(kidsOf(jwks).filter((x) => before.slice(100).includes(x))).toEqual([k]);
  }, 60_000);

  it("more than 100 keys recorded after a failed boot pass: the recovery keeps them all, and no statement binds more than a few parameters (Durable Object SQL allows 100)", async () => {
    const d = authDO({ secrets: rotated(1) });
    const bearer = await d.signUp("signed-many@example.com", "Many");
    const old = before298(d);
    for (let i = 0; i < 101; i++) await old.rotate();
    for (let i = 0; i < 3; i++) await old.token(bearer);
    expect(pass(d, failAlter(d)).error).toBe("injected");
    // 120 rotations while the rollback's rows wait (no completed pass, no mark yet): the first records the rollback's
    // newest key, which it retires, and each of this version's 120 keys is recorded at its mint.
    const k = newestLiveJwk(d.store.sql, d.n!)!.id;
    for (let i = 0; i < 120; i++) await d.rotate();
    const recorded = JSON.parse(String(d.store.sql.exec(`SELECT "value" FROM "_ember_auth_meta" WHERE "key" = ?`, JWKS_SIGNED_META).toArray()[0]!.value)) as string[];
    expect(recorded.length).toBe(121);
    expect(recorded[0]).toBe(k);
    const statements: Array<{ q: string; params: number }> = [];
    const r = pass(d, { exec: (q, ...p) => (statements.push({ q, params: p.length }), d.store.sql.exec(q, ...p)) });
    expect(r.error).toBeUndefined();
    expect(r.recovered).toBeDefined();
    const refill = statements.filter((x) => x.q.startsWith(`INSERT INTO "jwks" SELECT * FROM "${UNPUBLISHED_JWKS_PREFIX}_`) && x.q.includes("json_each"));
    expect(refill).toHaveLength(1);
    expect(refill[0]!.params).toBe(3);
    expect(Math.max(...statements.map((x) => x.params))).toBeLessThanOrEqual(4);
    const kids = kidsOf(await d.jwks());
    expect(recorded.filter((k) => !kids.includes(k))).toEqual([]);
  }, 60_000);

  it("re-check 2 PROBE1: a rollback while the first recovery's table still drains, then a roll-forward and a rotation: the roll-forward's boot moves the rollback's keys out at once", async () => {
    const d = authDO({ secrets: rotated(1) });
    const bearer = await d.signUp("probe1@example.com", "P1");
    const old = before298(d);
    for (let i = 0; i < 101; i++) await old.rotate();
    seed(d, 25_000, "bug-");
    await old.token(bearer);
    const first = pass(d);
    expect(first.recovered).toBeDefined();
    expect(first.undrained).toBe(true);
    expect(rows(d)).toHaveLength(101);
    const accounted = ids(d);
    // Rolled back while the moved table still holds 15,000 rows: one rotation, then 50 signatures, each minting past
    // the 100 rows it reads.
    const old2 = before298(d);
    await old2.rotate();
    for (let i = 0; i < 50; i++) await old2.token(bearer);
    expect(old2.truncated()).toBeGreaterThan(0);
    expect(old2.appended()).toBe(51);
    expect(rows(d)).toHaveLength(152);
    const minted = ids(d).filter((id) => !accounted.includes(id));
    expect(minted).toHaveLength(51);
    const signing = newestLiveJwk(d.store.sql, d.n!)!.id;
    expect(minted).toContain(signing);
    // Rolled forward: the boot no longer waits for the earlier drain (a fresh table), and moves the 50 keys out at once.
    const r = pass(d);
    expect(r.error).toBeUndefined();
    expect(r.recovered).toEqual({ kept: 102, unpublished: 50 });
    expect(unpublishedJwksTables(d.store.sql)).toEqual([`${UNPUBLISHED_JWKS_PREFIX}_1`, `${UNPUBLISHED_JWKS_PREFIX}_2`]);
    expect(kidsOf(await d.jwks()).sort()).toEqual([signing, ...accounted].sort());
    // `ember keys rotate`: the mark is never raised by a rotation; then the drains finish, and the next boot finds
    // nothing more to move.
    const markAfter = mark(d);
    expect(markAfter).toBe(String(maxRowid(d)));
    await d.rotate();
    expect(mark(d)).toBe(markAfter);
    while (undrained(d)) expect(drainJwks({ sql: d.store.sql, transaction: d.store.transactionSync }).error).toBeUndefined();
    expect(pass(d)).toMatchObject({ retired: 0, pruned: 0, drained: 0 });
    const kids = kidsOf(await d.jwks());
    expect(kids).toHaveLength(103);
    expect(kids.filter((k) => minted.includes(k))).toEqual([signing]);
    expect(accounted.filter((k) => !kids.includes(k))).toEqual([]);
  }, 60_000);

  it("re-check 2 PROBE2: a first boot pass that fails, then a rotation: the rotation never creates the mark, and the next boot recovers", async () => {
    const d = authDO({ secrets: rotated(1) });
    const bearer = await d.signUp("probe2@example.com", "P2");
    const old = before298(d);
    for (let i = 0; i < 101; i++) await old.rotate();
    seed(d, 5_000, "bug-");
    await old.token(bearer);
    const published = kidsOf(await old.jwks());
    expect(published).toHaveLength(100);
    const failing: SqlLike = {
      exec: (q, ...p) => {
        if (q.startsWith("ALTER TABLE")) throw new Error("injected");
        return d.store.sql.exec(q, ...p);
      },
    };
    expect(pass(d, failing).error).toBe("injected");
    expect(mark(d)).toBeUndefined();
    expect(rows(d)).toHaveLength(5_102);
    // Meanwhile this version signs with the newest live key, the rollback's last mint: a token it signed stays valid.
    const k = newestLiveJwk(d.store.sql, d.n!)!.id;
    const token = await d.token(bearer);
    expect(decodeProtectedHeader(token).kid).toBe(k);
    await d.rotate();
    expect(mark(d)).toBeUndefined();
    const signing = newestLiveJwk(d.store.sql, d.n!)!.id;
    const r = pass(d);
    // Kept: the new signing key, the 100 published keys, and the key this version signed with in between.
    expect(r.recovered).toEqual({ kept: 102, unpublished: 5_001 });
    const kids = kidsOf(await d.jwks());
    expect(kids.sort()).toEqual([signing, k, ...published].sort());
    await expect(jwtVerify(token, createLocalJWKSet(await d.jwks()))).resolves.toBeTruthy();
    expect(await agree(d, bearer)).toBe(signing);
    await rollbackSigns(d, bearer, signing);
  }, 60_000);

  it("a boot pass that fails at any one of its statements, then a rotation, then a boot: the rollback's keys leave /jwks, every key published before stays", async () => {
    for (const scenario of ["first deploy", "a roll-forward while the first recovery drains"] as const) {
      const d = authDO({ secrets: rotated(1) });
      const bearer = await d.signUp(`each-${scenario.length}@example.com`, "Each");
      const old = before298(d);
      for (let i = 0; i < 101; i++) await old.rotate();
      seed(d, 15_000, "bug-");
      await old.token(bearer);
      // The keys that must stay: what the version that last ran published (its first 100 rows) and, after a completed
      // recovery, every key it kept; every other row was minted past the rows that version read.
      let stay = ids(d).slice(0, 100);
      if (scenario !== "first deploy") {
        expect(pass(d).undrained).toBe(true);
        stay = ids(d);
        const again = before298(d);
        await again.rotate();
        for (let i = 0; i < 5; i++) await again.token(bearer);
        expect(again.appended()).toBe(6);
      }
      const gone = ids(d).filter((id) => !stay.includes(id));
      expect(gone.length).toBeGreaterThan(0);
      const snapshot = () => ({
        rows: d.store.sql.exec(`SELECT rowid AS r, * FROM "jwks" ORDER BY rowid`).toArray(),
        meta: d.store.sql.exec(`SELECT * FROM "_ember_auth_meta" WHERE "key" LIKE 'jwks%' ORDER BY "key"`).toArray(),
        tables: unpublishedJwksTables(d.store.sql),
      });
      const before = snapshot();
      // How many statements a pass runs here, then each in turn fails; every round starts from the same state.
      let statements = 0;
      d.store.db.exec(`SAVEPOINT count_pass`);
      expect(pass(d, { exec: (q, ...p) => (statements++, d.store.sql.exec(q, ...p)) }).error).toBeUndefined();
      d.store.db.exec(`ROLLBACK TO count_pass`);
      d.store.db.exec(`RELEASE count_pass`);
      expect(statements).toBeGreaterThan(10);
      for (let k = 1; k <= statements; k++) {
        const at = `${scenario}, statement ${k} of ${statements}`;
        expect(snapshot(), at).toEqual(before);
        d.store.db.exec(`SAVEPOINT each_round`);
        let n = 0;
        const failing: SqlLike = {
          exec: (q, ...p) => {
            if (++n === k) throw new Error(`injected failure of statement ${k}`);
            return d.store.sql.exec(q, ...p);
          },
        };
        expect(pass(d, failing).error, at).toBe(`injected failure of statement ${k}`);
        // This version signs (a token still valid after the boot), then `ember keys rotate`, then the next boot
        // (`maintainJwks` never throws; the Auth DO logs the error).
        const token = await d.token(bearer);
        await d.rotate();
        const rotated = newestLiveJwk(d.store.sql, d.n!)!.id;
        expect(pass(d).error, at).toBeUndefined();
        const kids = kidsOf(await d.jwks());
        expect(
          stay.filter((x) => !kids.includes(x)),
          at,
        ).toEqual([]);
        expect(kids, at).toContain(rotated);
        // At most one key of the rollback's stays: its newest, which this version signed with, kept either by a recovery
        // that completed before the failure (in the pass's drain) as the signing key then, or recorded by the rotation
        // as the key it retired (`JWKS_SIGNED_META`); now retired.
        expect(kids.filter((x) => gone.includes(x)).length, at).toBeLessThanOrEqual(1);
        expect(kids.length, at).toBeLessThanOrEqual(stay.length + 2);
        expect(liveIds(d), at).toEqual([rotated]);
        expect(kids, at).toContain(decodeProtectedHeader(token).kid);
        await expect(jwtVerify(token, createLocalJWKSet(await d.jwks())), at).resolves.toBeTruthy();
        d.store.db.exec(`ROLLBACK TO each_round`);
        d.store.db.exec(`RELEASE each_round`);
      }
      expect(snapshot()).toEqual(before);
    }
  }, 120_000);

  it("a rotation whose mint fails after its prune lowers the mark there: a rollback's keys appended next are above it, and the next boot moves them out", async () => {
    const d = authDO({ secrets: rotated(1) });
    const bearer = await d.signUp("n1@example.com", "N1");
    await d.token(bearer);
    seed(d, 100, "pub-", Date.now() - 40 * DAY, new Date(Date.now() - DAY).toISOString());
    expect(pass(d)).toEqual({ retired: 0, pruned: 0, drained: 0 });
    expect(mark(d)).toBe("100");
    for (let i = 0; i < 2; i++) await d.rotate();
    expect(rows(d)).toHaveLength(103);
    // The two highest rowids (Ember inserts first, so the oldest keys are last) are past their grace period.
    const pastGrace = ids(d).slice(-2);
    expire(d, pastGrace, 31 * DAY);
    await expect(
      rotateJwkRows({ sql: d.store.sql, n: d.n!, graceMs: d.graceMs, transaction: d.store.transactionSync, mint: () => Promise.reject(new Error("injected mint failure")) }),
    ).rejects.toThrow(/injected mint failure/);
    expect(rows(d)).toHaveLength(101);
    expect(ids(d)).not.toContain(pastGrace[0]);
    expect(mark(d)).toBe(String(maxRowid(d)));
    // A rollback before the retry: its reads cover 100 of the 101 rows, none live, so each signature mints past them.
    const accounted = ids(d);
    const old = before298(d);
    for (let i = 0; i < 3; i++) await old.token(bearer);
    expect(old.appended()).toBe(3);
    const minted = ids(d).filter((id) => !accounted.includes(id));
    expect(minted).toHaveLength(3);
    const signing = newestLiveJwk(d.store.sql, d.n!)!.id;
    const r = pass(d);
    expect(r.recovered).toEqual({ kept: 102, unpublished: 2 });
    expect(kidsOf(await d.jwks()).sort()).toEqual([signing, ...accounted].sort());
  }, 60_000);

  it("a view built on a view of jwks (and a trigger reading it): the recovery drops and creates them again, in their creation order, and completes", async () => {
    const d = authDO({ secrets: rotated(1) });
    const bearer = await d.signUp("views@example.com", "Views");
    const old = before298(d);
    for (let i = 0; i < 101; i++) await old.rotate();
    for (let i = 0; i < 3; i++) await old.token(bearer);
    d.store.db.exec(`
      CREATE TABLE "audit" ("k" TEXT);
      CREATE VIEW "v1" AS SELECT "id", "expiresAt" FROM "jwks";
      CREATE VIEW "v2" AS SELECT "id" FROM "v1" WHERE "expiresAt" IS NULL;
      CREATE VIEW "v3" AS SELECT COUNT(*) AS n FROM "v2";
      CREATE TRIGGER "audit_count" AFTER INSERT ON "audit" BEGIN INSERT INTO "audit" SELECT 'n:' || n FROM "v3" WHERE new."k" = 'ping'; END;
      CREATE INDEX "a_jwks_created" ON "jwks" ("createdAt");
      CREATE VIEW "b_on_v3" AS SELECT n FROM "v3";
    `);
    // In creation order (sqlite_master's rowid), which neither name order nor type order gives: the index and the last
    // view come after the trigger.
    const names = ["v1", "v2", "v3", "audit_count", "a_jwks_created", "b_on_v3"];
    const objects = () =>
      d.store.sql.exec(`SELECT type, name, tbl_name, sql FROM sqlite_master WHERE name IN (${names.map(() => "?").join(", ")}) ORDER BY rowid`, ...names).toArray();
    const before = objects();
    expect(before.map((o) => o.name)).toEqual(names);
    // What a dependency left behind would do: SQLite refuses the rename.
    d.store.db.exec(`SAVEPOINT probe`);
    d.store.db.exec(`DROP VIEW "v1"`);
    expect(() => d.store.db.exec(`ALTER TABLE "jwks" RENAME TO "probe"`)).toThrow(/v2|v1/);
    d.store.db.exec(`ROLLBACK TO probe`);
    d.store.db.exec(`RELEASE probe`);
    const signing = newestLiveJwk(d.store.sql, d.n!)!.id;
    const r = pass(d);
    expect(r.error).toBeUndefined();
    expect(r.recovered).toEqual({ kept: 101, unpublished: 3 });
    expect(objects()).toEqual(before);
    expect(d.store.sql.exec(`SELECT "id" FROM "v2"`).toArray()).toEqual([{ id: signing }]);
    d.store.sql.exec(`INSERT INTO "audit" VALUES ('ping')`);
    expect(d.store.sql.exec(`SELECT "k" FROM "audit" ORDER BY rowid`).toArray()).toEqual([{ k: "ping" }, { k: "n:1" }]);
  }, 60_000);

  it("dependents are matched as identifiers: a view named v takes along only what names it; objects whose names or strings contain v, and _cf_ objects, are never touched", async () => {
    const d = authDO({ secrets: rotated(1) });
    const bearer = await d.signUp("ident@example.com", "Ident");
    const old = before298(d);
    for (let i = 0; i < 101; i++) await old.rotate();
    for (let i = 0; i < 3; i++) await old.token(bearer);
    d.store.db.exec(`
      CREATE TABLE "audit" ("k" TEXT, "vv" TEXT);
      CREATE VIEW v AS SELECT id FROM jwks;
      CREATE TRIGGER "audit_reads_v" AFTER INSERT ON "audit" WHEN new."k" = 'count' BEGIN INSERT INTO "audit" ("k") SELECT 'n:' || COUNT(*) FROM v; END;
      CREATE VIEW "overview" AS SELECT "k", "vv" FROM "audit";
      CREATE TRIGGER "audit_v" AFTER INSERT ON "audit" WHEN new."k" = 'v' BEGIN INSERT INTO "audit" ("k") VALUES ('saw v'); END;
      CREATE INDEX "idx_v" ON "audit" ("vv");
      CREATE VIEW "_cf_jwks_view" AS SELECT "id" FROM "jwks";
    `);
    const at = () => Object.fromEntries(d.store.sql.exec(`SELECT name, rowid AS r FROM sqlite_master WHERE name IN ('v', 'audit_reads_v', 'overview', 'audit_v', 'idx_v', '_cf_jwks_view')`).toArray().map((x) => [x.name, x.r]));
    const before = at();
    const statements: string[] = [];
    const r = pass(d, { exec: (q, ...p) => (statements.push(q), d.store.sql.exec(q, ...p)) });
    expect(r.error).toBeUndefined();
    expect(r.recovered).toEqual({ kept: 101, unpublished: 3 });
    // Only v, and the trigger that reads it, are dropped and created again.
    expect(statements.filter((q) => q.startsWith("DROP ") && !q.startsWith("DROP TABLE"))).toEqual(['DROP TRIGGER IF EXISTS "audit_reads_v"', 'DROP VIEW IF EXISTS "v"']);
    const after = at();
    for (const name of ["overview", "audit_v", "idx_v", "_cf_jwks_view"]) expect(after[name], name).toBe(before[name]);
    for (const name of ["v", "audit_reads_v"]) expect(after[name], name).not.toBe(before[name]);
    d.store.sql.exec(`INSERT INTO "audit" ("k") VALUES ('count')`);
    expect(d.store.sql.exec(`SELECT "k" FROM "audit" ORDER BY rowid`).toArray()).toEqual([{ k: "count" }, { k: "n:101" }]);
  }, 60_000);

  it("missingKids names the published kids an answer lacks; newestFirst orders a set live first, then newest, and says so", async () => {
    const d = authDO({ secrets: legacy });
    for (let i = 0; i < 3; i++) await d.rotate();
    const set = await d.jwks();
    expect(missingKids(set, d.store.sql, d.n!, d.graceMs)).toEqual([]);
    const lost = set.keys[1]!.kid!;
    expect(missingKids({ keys: set.keys.filter((k) => k.kid !== lost) }, d.store.sql, d.n!, d.graceMs)).toEqual([lost]);
    const byAge = d.store.sql.exec(`SELECT "id" FROM "jwks" ORDER BY "createdAt" DESC, rowid`).toArray().map((r) => String(r.id));
    const shuffled = { keys: [...set.keys].reverse() };
    const ordered = newestFirst(shuffled, d.store.sql, d.n!);
    expect(kidsOf(ordered)).toEqual(byAge);
    expect(kidsOf(ordered)[0]).toBe(newestLiveJwk(d.store.sql, d.n!)!.id);
    expect(ordered.order).toBe("newest-first");
  });
});
