/**
 * #299: Better Auth encrypts a 2FA TOTP secret, its backup codes and (under `account.encryptOAuthTokens`) OAuth tokens
 * with the auth secret generation current when they are written, and decrypts them with that generation only; nothing
 * re-encrypts them. So `ember keys rotate --auth-secret` keeps every older `EMBER_AUTH_SECRET_R<n>` bound by default.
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
  return { sql, executor };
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
