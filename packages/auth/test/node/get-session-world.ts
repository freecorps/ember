/**
 * Q12's differential world (docs/design/get-session-worker.md §7): Better Auth as the Auth DO runs it (Ember's resolved
 * options over Ember's DO SQLite adapter on `node:sqlite`, `strictSessionRequest`, the session capture), the grant the
 * DO issues on an answer (the DO's own `setSessionData`, `sessionDataDigest`, `grantBodyFor`, `slideOf`, `answerJwt`),
 * and the Worker path over the fake DO's feed and keys with the app's own static settings.
 */
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { betterAuth } from "better-auth";
import { getCookies } from "better-auth/cookies";
import { doSqliteAdapter, type SqlExecutor, type SqlValue } from "../../src/adapter.ts";
import { migrate, type SqlLike } from "../../src/ddl.ts";
import { defineAuth, resolveAuthConfig } from "../../src/define.ts";
import { resolveAuthOptions, strictSessionRequest, type CapturedSession } from "../../src/options.ts";
import { outputSchemaOf } from "../../src/refresh/body-version.ts";
import { sessionDataDigest } from "../../src/refresh/cookie.ts";
import { hash16 } from "../../src/refresh/grant.ts";
import { answerJwt, grantBodyFor, pFits, setCookieValue, setSessionData, slideOf } from "../../src/refresh/issue.ts";
import { MAX_GRANT_COOKIE } from "../../src/refresh/cookie.ts";
import { authStaticSettings } from "../../src/settings.ts";
import { FakeAuth, ISSUER, makePath, PROJECT, SECRET, type Clock } from "./refresh-fake-do.ts";

export const BASE = "/api/auth";
export const pairs = (setCookies: string[]) => setCookies.map((c) => c.split(";")[0]!);
export const jarOf = (setCookies: string[], into = new Map<string, string>()) => {
  for (const c of setCookies) {
    const p = c.split(";")[0]!;
    const name = p.slice(0, p.indexOf("="));
    if (/;\s*max-age=0/i.test(c) || /expires=Thu, 01 Jan 1970/i.test(c)) into.delete(name);
    else into.set(name, p.slice(p.indexOf("=") + 1));
  }
  return into;
};
export const cookieHeader = (jar: Map<string, string>) => [...jar].map(([k, v]) => `${k}=${v}`).join("; ");

/** `node:sqlite` as the DO's `SqlStorage` and as the adapter's executor. */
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
  return { db, sql, executor };
}

export type CacheMode = "compact" | "jwe" | "off";

/** The captcha plugin's response header on sign-up and sign-in; `turnstileVerified` answers its check (other plugins ignore it). */
const CAPTCHA = { "x-captcha-response": "ok" };
export async function turnstileVerified<T>(fn: () => Promise<T>): Promise<T> {
  const real = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) =>
    String(input instanceof Request ? input.url : input).startsWith("https://challenges.cloudflare.com/") ? Response.json({ success: true }) : real(input, init)) as typeof fetch;
  try {
    return await fn();
  } finally {
    globalThis.fetch = real;
  }
}

export interface WorldOptions {
  /** The app's `defineAuth` input (plugins, fields, hooks...), without `session.cookieCache` and `ember.refresh`. */
  config?: Record<string, unknown>;
  cache?: CacheMode;
  /** `ember.refresh` beyond `mode: "worker"`. */
  refresh?: Record<string, unknown>;
}

export async function world(o: WorldOptions = {}) {
  const clock: Clock = { t: Date.now() };
  const fake = await new FakeAuth(clock).init();
  const store = sqlite();
  const cache = o.cache ?? "compact";
  const input = (o.config ?? {}) as { session?: Record<string, unknown>; ember?: Record<string, unknown> };
  const config = defineAuth({
    emailAndPassword: { enabled: true },
    ...input,
    session: { ...input.session, cookieCache: cache === "off" ? { enabled: false } : { enabled: true, strategy: cache, ...(input.session?.cookieCache as object | undefined) } },
    ember: { ...input.ember, refresh: { mode: "worker", ...o.refresh } },
  } as never);
  const resolvedConfig = resolveAuthConfig(config, {});
  const caps: CapturedSession[] = [];
  const options = resolveAuthOptions(resolvedConfig, {
    project: PROJECT,
    secret: SECRET,
    baseURL: ISSUER,
    local: true,
    database: doSqliteAdapter(store.executor),
    captureSession: { wanted: () => true, capture: (c) => void caps.push(c) },
  });
  migrate(store.sql, options);
  const auth = betterAuth({ ...options, rateLimit: { enabled: false } });
  const ctx = await auth.$context;
  const names = getCookies(ctx.options);
  const settings = authStaticSettings(config)!.refresh!;
  const hidden = new Set(outputSchemaOf(options)[2]);
  const path = makePath(fake, clock, { settings: { ...settings, feedMaxAgeMs: 10_000, jwtTtlS: 300 } });

  const post = async (route: string, body: unknown, headers: Record<string, string> = {}) =>
    auth.handler(new Request(`${ISSUER}${BASE}${route}`, { method: "POST", headers: { "content-type": "application/json", origin: ISSUER, ...headers }, body: JSON.stringify(body) }));

  /** A sign-up (or a sign-in): the session token, its signed form and Better Auth's cookies. */
  const session = async (email: string, s: { name?: string; rememberMe?: boolean; signIn?: boolean; extra?: Record<string, unknown> } = {}) => {
    const r = s.signIn
      ? await post("/sign-in/email", { email, password: "correct horse battery", rememberMe: s.rememberMe ?? true }, CAPTCHA)
      : await post("/sign-up/email", { email, password: "correct horse battery", name: s.name ?? email, rememberMe: s.rememberMe ?? true, ...s.extra }, CAPTCHA);
    if (r.status !== 200) throw new Error(`sign-up ${r.status}: ${await r.text()}`);
    const set = r.headers.getSetCookie();
    const jar = jarOf(set);
    const signed = decodeURIComponent(jar.get(names.sessionToken.name)!);
    return { token: signed.slice(0, signed.lastIndexOf(".")), signed, jar, bearer: r.headers.get("set-auth-token") ?? signed };
  };

  /** Better Auth's answer to a request, as the Auth DO runs it; with the session it captured. */
  const ba = async (route: string, headers: Record<string, string>, query = "") => {
    const before = caps.length;
    const r = await auth.handler(strictSessionRequest(new Request(`${ISSUER}${BASE}${route}${query}`, { headers }), BASE));
    return { r, cap: caps.length === before + 1 ? caps[caps.length - 1]! : null };
  };

  /**
   * The grant the DO issues with an answer (worker.ts `#grantFor`): the same payload, the body only while the Worker
   * serves `/get-session`, left out past 3,800 bytes.
   */
  const grantFor = async (route: string, r: Response, cap: CapturedSession, token: string, over: Partial<Parameters<FakeAuth["grant"]>[1]> = {}) => {
    const jwt = await answerJwt(route, r.clone());
    if (!jwt || !pFits(jwt.p)) throw new Error("no grant for this answer (no JWT, or claims past MAX_P_BYTES)");
    const content = await setSessionData(setCookieValue(r.headers.getSetCookie(), cap.sessionDataCookie), cap.cookieStrategy, SECRET);
    const th = await hash16(token);
    const at = fake.now();
    const payload = {
      sid: cap.session.id,
      sub: cap.session.userId,
      th,
      exp: cap.session.expiresAt,
      slide: slideOf(cap, at),
      p: jwt.p,
      ...(content ? { cd: await sessionDataDigest(content) } : {}),
      ...over,
    };
    const plain = await fake.grant(token, payload);
    if (!settings.getSession?.on) return { grant: plain, bk: null };
    const expected = route === "/get-session" ? await r.clone().text() : JSON.stringify(cap.out);
    const b = await grantBodyFor({ cap, content, hidden, expected, th, kb: fake.subkeys.body });
    if (!b) return { grant: plain, bk: null };
    const withBody = await fake.grant(token, { ...payload, b: b.sealed, bk: b.k });
    return withBody.length <= MAX_GRANT_COOKIE ? { grant: withBody, bk: b.k } : { grant: plain, bk: null };
  };

  return { clock, fake, store, auth, ctx, names, settings, path, options, config, caps, session, ba, grantFor, post, hidden };
}

export type World = Awaited<ReturnType<typeof world>>;
