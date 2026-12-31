/**
 * #299: Better Auth encrypts a 2FA TOTP secret, its backup codes and (under `account.encryptOAuthTokens`) OAuth tokens
 * with the auth secret generation current when they are written, and decrypts them with that generation only; nothing
 * re-encrypts them. So `ember keys rotate --auth-secret` keeps every older `EMBER_AUTH_SECRET_R<n>` bound by default, and
 * the Auth object moves them to the newest generation itself (`src/reencrypt.ts`; its alarm: `test/reencrypt.test.ts`).
 *
 * A real `betterAuth` with the two-factor plugin over Ember's DO SQLite adapter (`node:sqlite`), resolved as the Auth
 * DO resolves its secrets (`resolveAuthOptions`: the newest generation first, then generation 0 as the legacy secret):
 * a user enrolls under generation 1, then two rotations bind generations 2 and 3. With every generation kept (the
 * default), sign-in still passes two-factor with a TOTP code and with a backup code, and the OAuth token decrypts; with
 * generation 1 deleted (what `--prune-old-generations` does after two rotations) none of them does.
 */
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { base32 } from "@better-auth/utils/base32";
import { createOTP } from "@better-auth/utils/otp";
import { betterAuth } from "better-auth";
import { decryptOAuthToken, setTokenUtil } from "better-auth/oauth2";
import { twoFactor } from "better-auth/plugins";
import { describe, expect, it } from "vitest";
import { doSqliteAdapter, type SqlExecutor, type SqlValue } from "../../src/adapter.ts";
import { migrate, type SqlLike } from "../../src/ddl.ts";
import { defineAuth } from "../../src/define.ts";
import { resolveAuthOptions } from "../../src/options.ts";
import { encryptedFields, forgetGeneration, GENERATION_META, LOOK, LOOK_AGAIN_MS, MOVE, Reencryption, SETTLE_MS } from "../../src/reencrypt.ts";
import { generationOf, secretConfigOf, unwrap, wrap, type SecretConfig } from "../../src/refresh/keys.ts";

const ORIGIN = "https://app.example";
const BASE = "base-secret-base-secret-base-secret-0123456789";
const gen = (n: number) => `generation-${n}-secret-generation-${n}-secret-0123456789`;
const PASSWORD = "password-1234";

/** What the Auth DO resolves with these `EMBER_AUTH_SECRET_R<n>` bound (`worker.ts`): newest first, then generation 0. */
const bound = (...gens: number[]) => ({ secret: BASE, secrets: [...[...gens].sort((a, b) => b - a).map((g) => ({ version: g, value: gen(g) })), { version: 0, value: BASE }] });

function sqlite() {
  const db = new DatabaseSync(":memory:");
  const bind = (v: unknown): SQLInputValue => (v instanceof ArrayBuffer ? new Uint8Array(v) : typeof v === "boolean" ? (v ? 1 : 0) : v === undefined ? null : (v as SQLInputValue));
  const run = (q: string, params: unknown[]) => {
    const st = db.prepare(q);
    if (st.columns().length) return { rows: st.all(...params.map(bind)) as Record<string, unknown>[], changes: 0 };
    return { rows: [], changes: Number(st.run(...params.map(bind)).changes) };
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
  const transaction = (fn: () => void) => {
    db.exec("BEGIN");
    try {
      fn();
      db.exec("COMMIT");
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
  };
  return { sql, executor, transaction };
}

/** One version of the Auth DO over the same database: Better Auth with the generations that version has bound. */
function authAt(store: ReturnType<typeof sqlite>, secrets: ReturnType<typeof bound>, first = false) {
  const config = defineAuth({ emailAndPassword: { enabled: true }, account: { encryptOAuthTokens: true }, plugins: [twoFactor()] });
  const options = resolveAuthOptions(config, { project: "acme", ...secrets, baseURL: ORIGIN, local: true, database: doSqliteAdapter(store.executor) });
  if (first) migrate(store.sql, options);
  const auth = betterAuth(options);
  /** A browser: its own cookie jar. */
  const client = () => {
    const jar = new Map<string, string>();
    return async (path: string, body?: unknown) => {
      const res = await auth.handler(
        new Request(`${ORIGIN}/api/auth${path}`, {
          method: body === undefined ? "GET" : "POST",
          headers: { origin: ORIGIN, cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; "), ...(body === undefined ? {} : { "content-type": "application/json" }) },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        }),
      );
      for (const c of res.headers.getSetCookie()) {
        const [pair] = c.split(";");
        const i = pair!.indexOf("=");
        jar.set(pair!.slice(0, i), pair!.slice(i + 1));
      }
      return { status: res.status, json: (await res.json().catch(() => null)) as Record<string, unknown> | null };
    };
  };
  return { auth, client };
}

describe("#299: data Better Auth encrypted under an older auth secret generation", () => {
  it("a TOTP secret, backup codes and an encrypted OAuth token enrolled under generation 1 still decrypt after two rotations that keep every generation; not once generation 1 is deleted", async () => {
    const store = sqlite();
    // Generation 1 current (one rotation done): the user enrolls in 2FA, and an OAuth token is stored encrypted.
    const g1 = authAt(store, bound(1), true);
    const c = g1.client();
    expect((await c("/sign-up/email", { email: "tf@x.test", password: PASSWORD, name: "Two Factor" })).status).toBe(200);
    const en = await c("/two-factor/enable", { password: PASSWORD });
    expect(en.status).toBe(200);
    const otp = createOTP(base32.decode(new URL(String(en.json!.totpURI)).searchParams.get("secret")!));
    const backupCodes = en.json!.backupCodes as string[];
    expect((await c("/two-factor/verify-totp", { code: await otp.totp() })).status).toBe(200);
    const g1ctx = await g1.auth.$context;
    const token = "oauth-access-token-of-a-provider";
    const sealed = await setTokenUtil(token, g1ctx);
    if (typeof sealed !== "string") throw new Error("encryptOAuthTokens sealed nothing");
    expect(sealed).not.toBe(token);
    // Stored under generation 1 (Better Auth's envelope names its version).
    const stored = store.sql.exec(`SELECT "secret", "backupCodes" FROM "twoFactor"`).toArray()[0] as { secret: string; backupCodes: string };
    expect(stored.secret.startsWith("$ba$1$")).toBe(true);
    expect(stored.backupCodes.startsWith("$ba$1$")).toBe(true);

    /** Sign in on a new browser: two-factor is asked for; answers whether `pass` gets the user through. */
    const passes = async (v: ReturnType<typeof authAt>, pass: "totp" | "backup") => {
      const b = v.client();
      const si = await b("/sign-in/email", { email: "tf@x.test", password: PASSWORD });
      expect(si.status).toBe(200);
      expect(si.json!.twoFactorRedirect).toBe(true);
      const r =
        pass === "totp" ? await b("/two-factor/verify-totp", { code: await otp.totp() }) : await b("/two-factor/verify-backup-code", { code: backupCodes.shift()! });
      return r.status === 200 && ((await b("/get-session")).json?.user as { twoFactorEnabled?: boolean } | undefined)?.twoFactorEnabled === true;
    };

    // Generation 1 deleted (`--prune-old-generations` after the second rotation, or the behaviour before #299): the
    // user is locked out of two-factor, and the token is lost. A refused code writes nothing.
    const pruned = authAt(store, bound(2, 3));
    expect(await passes(pruned, "totp")).toBe(false);
    expect(await passes(pruned, "backup")).toBe(false);
    await expect(decryptOAuthToken(sealed, await pruned.auth.$context)).rejects.toThrow();
    expect(store.sql.exec(`SELECT "secret", "backupCodes" FROM "twoFactor"`).toArray()[0]).toEqual(stored);

    // Two --auth-secret rotations that keep every generation (the default): generations 2, then 3 sign.
    for (const v of [authAt(store, bound(1, 2)), authAt(store, bound(1, 2, 3))]) {
      expect(await passes(v, "totp")).toBe(true);
      expect(await decryptOAuthToken(sealed, await v.auth.$context)).toBe(token);
    }
    // Still under generation 1 after two rotations; a backup code then passes too. Using one re-encrypts the remaining
    // codes under the newest generation (Better Auth rewrites the list), the TOTP secret stays as it was.
    expect(store.sql.exec(`SELECT "secret", "backupCodes" FROM "twoFactor"`).toArray()[0]).toEqual(stored);
    expect(await passes(authAt(store, bound(1, 2, 3)), "backup")).toBe(true);
    const after = store.sql.exec(`SELECT "secret", "backupCodes" FROM "twoFactor"`).toArray()[0] as typeof stored;
    expect(after.secret).toBe(stored.secret);
    expect(after.backupCodes.startsWith("$ba$3$")).toBe(true);
  });
});

describe("#299: the pass that moves them to the newest generation", () => {
  type Store = ReturnType<typeof sqlite>;
  const T0 = 1_800_000_000_000;
  const optionsOf = (store: Store, secrets: ReturnType<typeof bound>, config: Parameters<typeof defineAuth>[0] = { account: { encryptOAuthTokens: true }, plugins: [twoFactor()] }) =>
    resolveAuthOptions(defineAuth(config), { project: "acme", ...secrets, baseURL: ORIGIN, local: true, database: doSqliteAdapter(store.executor) });
  const configOf = (...gens: number[]) => secretConfigOf(bound(...gens)) as Exclude<SecretConfig, string>;
  /** What a boot of the Auth object with these generations starts. */
  const boot = (store: Store, gens: number[], now: number, secrets = bound(...gens)) => start({ sql: store.sql, transaction: store.transaction, options: optionsOf(store, secrets), c: secretConfigOf(secrets) as Exclude<SecretConfig, string>, now });
  const start = async (o: ConstructorParameters<typeof Reencryption>[0]) => {
    const r = new Reencryption(o);
    await r.count(o.now);
    return r;
  };
  /** Its turns, as the alarm runs them, until none is due at `now`. */
  const finish = async (r: Reencryption, now: number) => {
    let turns = 0;
    for (let next = r.next(now); next !== null && next <= now; next = r.next(now)) {
      if (++turns > 100) throw new Error("a pass without an end");
      await r.turn(now);
    }
    return turns;
  };
  const withMeta = () => {
    const store = sqlite();
    store.sql.exec(`CREATE TABLE "_ember_auth_meta" ("key" TEXT PRIMARY KEY, "value" TEXT NOT NULL)`);
    return store;
  };
  const values = (store: Store, table = "twoFactor", column = "secret") => store.sql.exec(`SELECT "${column}" AS v FROM "${table}" ORDER BY rowid`).toArray().map((r) => r.v as string | null);
  /** A database with one user, and `n` rows of `twoFactor` whose secrets are `s0`, `s1`, … under `gen`. */
  const seeded = async (n: number, gen: number, gens = [1]) => {
    const store = withMeta();
    migrate(store.sql, optionsOf(store, bound(...gens)));
    store.sql.exec(`INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt") VALUES ('u', 'U', 'u@x.test', 1, '2026-01-01', '2026-01-01')`);
    await enroll(store, n, gen);
    return store;
  };
  const enroll = async (store: Store, n: number, gen: number, from = 0) => {
    for (let i = from; i < from + n; i++) {
      const c = gen ? configOf(gen) : BASE;
      store.sql.exec(`INSERT INTO "twoFactor" ("id", "secret", "backupCodes", "userId") VALUES (?, ?, ?, 'u')`, `t${i}`, await wrap(c, `s${i}`), await wrap(c, `["c${i}"]`));
    }
  };

  it("after it, two-factor and the OAuth token work with the older generations deleted", async () => {
    const store = withMeta();
    const g1 = authAt(store, bound(1), true);
    const c = g1.client();
    await c("/sign-up/email", { email: "tf@x.test", password: PASSWORD, name: "Two Factor" });
    const en = await c("/two-factor/enable", { password: PASSWORD });
    const otp = createOTP(base32.decode(new URL(String(en.json!.totpURI)).searchParams.get("secret")!));
    expect((await c("/two-factor/verify-totp", { code: await otp.totp() })).status).toBe(200);
    store.sql.exec(`UPDATE "account" SET "accessToken" = ?, "refreshToken" = 'stored-before-the-option-was-on'`, await setTokenUtil("an-access-token", await g1.auth.$context));

    const r = await boot(store, [1, 2, 3], T0);
    expect(r.status()).toEqual({ newest: 3, under: { 1: 3 }, state: "waiting", movesAt: T0 + SETTLE_MS, countedAt: T0 });
    await finish(r, T0 + SETTLE_MS);
    expect(r.status()).toEqual({ newest: 3, under: {}, state: "done", countedAt: T0 + SETTLE_MS });

    const only3 = authAt(store, bound(3));
    for (const [path, code] of [["/two-factor/verify-totp", await otp.totp()], ["/two-factor/verify-backup-code", (en.json!.backupCodes as string[])[0]]]) {
      const b = only3.client();
      expect((await b("/sign-in/email", { email: "tf@x.test", password: PASSWORD })).json!.twoFactorRedirect).toBe(true);
      expect((await b(path!, { code })).status).toBe(200);
    }
    expect(await decryptOAuthToken(values(store, "account", "accessToken")[0]!, await only3.auth.$context)).toBe("an-access-token");
    expect(values(store, "account", "refreshToken")).toEqual(["stored-before-the-option-was-on"]);
  });

  it("nothing moves until the generation has been bound for a week, whatever restarts meanwhile; a rollback starts the week again", async () => {
    const store = await seeded(1, 1);
    const [before] = values(store);
    for (const at of [0, 1000, SETTLE_MS - 1]) {
      const r = await boot(store, [1, 2], T0 + at);
      expect(r.next(T0 + at)).toBe(T0 + SETTLE_MS);
      expect(await finish(r, T0 + at)).toBe(0);
    }
    // The version before the rotation, for a while: it reads everything, and the one after it waits again.
    expect((await boot(store, [1], T0 + SETTLE_MS - 1)).status()).toMatchObject({ newest: 1, under: {}, state: "done" });
    const again = T0 + SETTLE_MS + 5;
    expect((await boot(store, [1, 2], again)).next(again)).toBe(again + SETTLE_MS);
    expect(values(store)).toEqual([before]);
    const r = await boot(store, [1, 2], again + SETTLE_MS);
    await finish(r, again + SETTLE_MS);
    expect(await unwrap(configOf(2), values(store)[0]!)).toBe("s0");
  });

  it("a turn is bounded, and one stopped at its write leaves whole values: the next boot goes on with what is left", async () => {
    const n = 2 * MOVE + 10;
    const store = await seeded(n, 1);
    // Rows without anything to do, more than a turn reads.
    const done = await wrap(configOf(2), "new");
    store.transaction(() => {
      for (let i = 0; i < LOOK + 5; i++) store.sql.exec(`INSERT INTO "twoFactor" ("id", "secret", "backupCodes", "userId") VALUES (?, ?, ?, 'u')`, `n${i}`, done, done);
    });
    store.sql.exec(`INSERT INTO "_ember_auth_meta" ("key", "value") VALUES (?, ?)`, GENERATION_META, JSON.stringify({ gen: 2, at: 0 }));
    const first = await boot(store, [1, 2], T0);
    expect(first.status()).toEqual({ newest: 2, under: { 1: n }, state: "counting" }); // a whole turn, in the first column
    const left = () => values(store).filter((v) => generationOf(v!) === 1).length;
    for (let turn = 0; turn < 10 && left() === n; turn++) await first.turn(T0);
    expect(left()).toBe(n - MOVE);
    expect(first.status()).toMatchObject({ under: { 1: 2 * n - MOVE }, state: "moving" });

    // Killed in the middle of the next write, then started again.
    let writes = 0;
    const sql: SqlLike = { exec: (q, ...p) => { if (q.startsWith("UPDATE") && ++writes === 7) throw new Error("killed"); return store.sql.exec(q, ...p); } };
    const cut = new Reencryption({ sql, transaction: store.transaction, options: optionsOf(store, bound(1, 2)), c: configOf(1, 2), now: T0 });
    await expect(finish(cut, T0)).rejects.toThrow("killed");
    expect(left()).toBe(n - MOVE);
    const second = await boot(store, [1, 2], T0);
    await finish(second, T0);
    expect(second.status()).toMatchObject({ newest: 2, under: {}, state: "done" });
    const plain = await Promise.all(values(store).slice(0, n).map((v) => unwrap(configOf(2), v!)));
    expect(plain).toEqual(Array.from({ length: n }, (_, i) => `s${i}`));
  });

  it("what the app writes while a value is encrypted again stays", async () => {
    const store = await seeded(2, 1);
    const r = await boot(store, [1, 2], T0);
    const app = await wrap(configOf(2), "written meanwhile");
    const turn = r.turn(T0 + SETTLE_MS); // it has read the first row, and waits for its key
    store.sql.exec(`UPDATE "twoFactor" SET "secret" = ? WHERE "id" = 't0'`, app);
    await turn;
    await finish(r, T0 + SETTLE_MS);
    expect(values(store)[0]).toBe(app);
    expect(await unwrap(configOf(2), values(store)[1]!)).toBe("s1");
    expect(r.status()).toMatchObject({ newest: 2, under: {}, state: "done" });
  });

  it("what no bound secret decrypts stays as it is and is counted; what an older package wrote is found by the next day's look", async () => {
    const store = await seeded(1, 1);
    await enroll(store, 1, 0, 1); // before the first rotation: bare hex
    await enroll(store, 1, 2, 2); // its generation is deleted
    await enroll(store, 1, 9, 3); // newer than this version of the Worker has
    const before = values(store);
    const gens = [1, 3];
    const r = await boot(store, gens, T0);
    expect(r.status()).toMatchObject({ under: { 0: 2, 1: 2, 2: 2, 9: 2 }, unreadable: [2, 9], state: "waiting" });
    await finish(r, T0 + SETTLE_MS);
    expect(r.status()).toEqual({ newest: 3, under: { 2: 2, 9: 2 }, unreadable: [2, 9], state: "done", countedAt: T0 + SETTLE_MS });
    const after = values(store);
    expect(after.slice(2)).toEqual(before.slice(2));
    expect([await unwrap(configOf(3), after[0]!), await unwrap(configOf(3), after[1]!)]).toEqual(["s0", "s1"]);

    await enroll(store, 1, 1, 4);
    const day = T0 + SETTLE_MS + LOOK_AGAIN_MS;
    expect((await boot(store, gens, day - 1)).status()).toMatchObject({ under: { 2: 2, 9: 2 }, unreadable: [2, 9], state: "done" });
    const next = await boot(store, gens, day);
    expect(next.status()).toMatchObject({ under: { 1: 2, 2: 2, 9: 2 }, state: "waiting" });
    await finish(next, day);
    expect(next.status()).toMatchObject({ under: { 2: 2, 9: 2 }, unreadable: [2, 9], state: "done" });
  });

  /** `n` accounts, each with an access token under `gen`. */
  const link = async (store: Store, n: number, gen: number) => {
    const v = await wrap(configOf(gen), "token");
    store.transaction(() => {
      for (let i = 0; i < n; i++) store.sql.exec(`INSERT INTO "account" ("id", "accountId", "providerId", "userId", "accessToken", "createdAt", "updatedAt") VALUES (?, ?, 'p', 'u', ?, '2026-01-01', '2026-01-01')`, `a${i}`, `a${i}`, v);
    });
  };
  /** The rows of the app's tables that are read from now on. */
  const reads = (store: Store) => {
    const seen = { rows: 0 };
    const sql: SqlLike = { exec: (q, ...p) => { const r = store.sql.exec(q, ...p); if (!q.includes("_ember_auth_meta")) seen.rows += r.toArray().length; return r; } };
    return [seen, { ...store, sql }] as const;
  };

  it("a boot reads no row of the app's tables for a day after a whole look, by the same secrets and columns alone", async () => {
    const n = 2 * LOOK + 10;
    const store = await seeded(1, 2);
    await link(store, n, 2);
    const whole = 2 * (n + 1); // (both columns of each table)
    const [seen, watched] = reads(store);
    const rows = async (gens: number[], at: number) => {
      seen.rows = 0;
      const r = await boot(watched, gens, at);
      const turns = await finish(r, at);
      return [seen.rows, turns, r.status().state];
    };
    const day = T0 + LOOK_AGAIN_MS;
    expect(await rows([1, 2], T0)).toEqual([whole, 4, "done"]);
    for (const at of [T0, T0 + 30_000, day - 1]) expect(await rows([1, 2], at)).toEqual([0, 0, "done"]);
    expect(await rows([1, 2], day)).toEqual([whole, 4, "done"]);
    expect(await rows([1, 2], day + 1)).toEqual([0, 0, "done"]);
    // A clock that went back, a generation deleted, one more, and columns that another version of the app encrypts.
    expect((await rows([1, 2], day - 1))[0]).toBe(whole);
    expect((await rows([2], day))[0]).toBe(whole);
    expect((await rows([1, 2, 3], day))[0]).toBe(whole + 1); // (one value decrypted, to see that it can be)
    const less = new Reencryption({ sql: watched.sql, transaction: store.transaction, options: optionsOf(store, bound(1, 2, 3), {}), c: configOf(1, 2, 3), now: day });
    expect(less.status().state).toBe("counting");
    // A look cut before its end keeps nothing.
    const cut = new Reencryption({ sql: watched.sql, transaction: store.transaction, options: optionsOf(store, bound(1, 2)), c: configOf(1, 2), now: day });
    await cut.count(day);
    expect((await rows([1, 2], day))[0]).toBe(whole);
  });

  it("while values move, no row is read again for the next few of them", async () => {
    const n = 4 * MOVE;
    const store = await seeded(0, 1);
    await link(store, n, 1);
    const [seen, watched] = reads(store);
    const r = await boot(watched, [1, 2], T0);
    seen.rows = 0;
    await finish(r, T0 + SETTLE_MS);
    expect(r.status()).toMatchObject({ newest: 2, under: {}, state: "done" });
    expect(seen.rows).toBe(2 * n + n); // the pass (two columns), and each value once more to encrypt it
  });

  it("a refresh that writes back the token it had read before its row moved: the next day's look finds it, and so does the one of a rotation", async () => {
    for (const [gens, at] of [[[1, 2], SETTLE_MS + LOOK_AGAIN_MS], [[1, 2, 3], SETTLE_MS + 1]] as const) {
      const store = await seeded(0, 1);
      await link(store, 1, 1);
      const [read] = values(store, "account", "accessToken");
      await finish(await boot(store, [1, 2], T0), T0 + SETTLE_MS);
      expect(generationOf(values(store, "account", "accessToken")[0]!)).toBe(2);
      store.sql.exec(`UPDATE "account" SET "accessToken" = ?`, read);
      expect((await boot(store, [1, 2], T0 + SETTLE_MS + 1)).status().under).toEqual({});
      expect((await boot(store, [...gens], T0 + at)).status().under).toEqual({ 1: 1 });
    }
  });

  it("a secret overwritten and bound again within the day is another secret: the values it opens are needed again", async () => {
    const store = await seeded(4, 1);
    const wrong = bound(1, 2);
    wrong.secrets.find((s) => s.version === 1)!.value = gen(7);
    await boot(store, [1, 2], T0, wrong);
    const day = T0 + 60_000;
    const lost = (await boot(store, [1, 2], day, wrong)).status();
    expect(lost).toEqual({ newest: 2, under: { 1: 8 }, unreadable: [1], state: "done", countedAt: T0 });
    // Bound again before the preflight, which then refuses.
    const back = await boot(store, [1, 2], day);
    expect(back.status()).toEqual({ newest: 2, under: { 1: 8 }, state: "waiting", movesAt: T0 + SETTLE_MS, countedAt: day });
    // Or only after it: the look of the rotation that would delete it says so.
    const next = (await boot(store, [1, 2, 3], day)).status();
    expect([next.under, next.unreadable, next.state]).toEqual([{ 1: 8 }, undefined, "waiting"]);
    await finish(back, T0 + SETTLE_MS);
    expect(back.status().under).toEqual({});
    const kept = String(store.sql.exec(`SELECT "value" FROM "_ember_auth_meta"`).toArray()[0]!.value);
    for (const secret of [BASE, gen(1), gen(2)]) expect(kept).not.toContain(secret);
  });

  it("a look tells what can be decrypted from what cannot, value by value where it has to, a few on each turn", async () => {
    const store = await seeded(2 * MOVE, 2); // nothing opens these: 2 is not bound
    await enroll(store, 1, 4, 2 * MOVE); // one more under a generation that is
    const r = await boot(store, [4, 5], T0);
    expect(r.status()).toEqual({ newest: 5, under: { 2: MOVE }, state: "counting" });
    expect(await finish(r, T0)).toBeGreaterThan(2);
    expect(r.status()).toMatchObject({ under: { 2: 4 * MOVE, 4: 2 }, unreadable: [2], state: "waiting" });
    // Some of a generation's values are lost and the last one is not.
    await enroll(store, 1, 4, 2 * MOVE + 1);
    store.sql.exec(`UPDATE "twoFactor" SET "secret" = '$ba$4$00', "backupCodes" = '$ba$4$00' WHERE "id" = ?`, `t${2 * MOVE}`);
    const some = await boot(store, [4, 5], T0 + LOOK_AGAIN_MS);
    await finish(some, T0 + LOOK_AGAIN_MS);
    expect(some.status()).toMatchObject({ under: { 2: 4 * MOVE, 4: 4 }, unreadable: [2] });
  });

  it("a rollback past the first rotation starts the week again, and keeps no look from before it", async () => {
    const store = await seeded(1, 0);
    await boot(store, [1], T0);
    forgetGeneration(store.sql); // a boot with only `EMBER_AUTH_SECRET` (`worker.ts`)
    await enroll(store, 1, 0, 1);
    const again = T0 + SETTLE_MS - 1;
    expect((await boot(store, [1], again)).status()).toEqual({ newest: 1, under: { 0: 4 }, state: "waiting", movesAt: again + SETTLE_MS, countedAt: again });
  });

  it("OAuth tokens that a plugin's `init` encrypts are counted and moved; without the option, a token that is only hex is not", async () => {
    const store = await seeded(0, 1);
    await link(store, 1, 1);
    const hex = "ab".repeat(60);
    store.sql.exec(`UPDATE "account" SET "refreshToken" = ?`, hex);
    const by = (config: Parameters<typeof defineAuth>[0]) => start({ sql: store.sql, transaction: store.transaction, options: optionsOf(store, bound(1, 2), config), c: configOf(1, 2), now: T0 });
    expect((await by({ account: { encryptOAuthTokens: true } })).status().under).toEqual({ 0: 1, 1: 1 });
    const r = await by({});
    expect(r.status().under).toEqual({ 1: 1 });
    await finish(r, T0 + SETTLE_MS);
    expect(await unwrap(configOf(2), values(store, "account", "accessToken")[0]!)).toBe("token");
    expect(values(store, "account", "refreshToken")).toEqual([hex]);
  });

  it("a value is told by its first characters: a look at tokens of some KB does not go through them", async () => {
    const store = await seeded(0, 1);
    await link(store, 1, 1);
    store.sql.exec(`UPDATE "account" SET "refreshToken" = ?`, "ab".repeat(40) + "no hex from here on");
    expect((await boot(store, [1, 2], T0)).status().under).toEqual({ 0: 1, 1: 1 }); // (read whole, it would be no ciphertext)
  });

  it("the status says when browsers have encrypted tokens too", async () => {
    const store = await seeded(0, 1);
    const inCookies = (account: Record<string, unknown>) =>
      new Reencryption({ sql: store.sql, transaction: store.transaction, options: optionsOf(store, bound(1, 2), { account }), c: configOf(1, 2), now: T0 }).status().inCookies;
    expect([inCookies({ encryptOAuthTokens: true, storeAccountCookie: true }), inCookies({ encryptOAuthTokens: true }), inCookies({ storeAccountCookie: true })]).toEqual([true, undefined, undefined]);
  });

  it("the columns are those that the app's options encrypt", () => {
    const fields = (config: Parameters<typeof defineAuth>[0]) => encryptedFields(optionsOf(sqlite(), bound(1), config)).flatMap((f) => (f.table === "account" && !f.bare ? [] : [`${f.table}.${f.column}`]));
    const provider = (options: Record<string, unknown>) => ({ id: "oauth-provider", options, schema: { oauthClient: { modelName: "clients", fields: { clientSecret: { type: "string", required: false, fieldName: "client_secret" } } } } }) as never;
    expect(fields({})).toEqual([]);
    expect(encryptedFields(optionsOf(sqlite(), bound(1), {}))).toEqual([{ table: "account", column: "accessToken", bare: false }, { table: "account", column: "refreshToken", bare: false }]);
    expect(fields({ account: { encryptOAuthTokens: true, fields: { accessToken: "access_token" } } })).toEqual(["account.access_token", "account.refreshToken"]);
    expect(fields({ plugins: [twoFactor({ twoFactorTable: "second" })] })).toEqual(["second.secret", "second.backupCodes"]);
    expect(fields({ plugins: [twoFactor({ backupCodeOptions: { storeBackupCodes: "plain" } })] })).toEqual(["twoFactor.secret"]);
    expect(fields({ plugins: [provider({ disableJwtPlugin: true })] })).toEqual(["clients.client_secret"]);
    expect(fields({ plugins: [provider({ storeClientSecret: "encrypted" })] })).toEqual(["clients.client_secret"]);
    expect(fields({ plugins: [provider({})] })).toEqual([]);
    expect(fields({ plugins: [provider({ disableJwtPlugin: true, storeClientSecret: { encrypt: String, decrypt: String } })] })).toEqual([]);
  });
});
