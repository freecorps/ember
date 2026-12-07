/**
 * The light part of the Worker side: what `verify(token)` needs (secrets, issuer, cookie strategy, JWKS from the env,
 * the Auth DO stub), without Better Auth. `worker.ts` (the whole of it) and `lazy.ts` (Better Auth loaded on first
 * use) both build their verifier here, so the two paths verify exactly the same way.
 *
 * Imports nothing heavy: `jose` through `verify.ts` (Better Auth's cookie-cache decoder is imported there on first use),
 * types otherwise.
 */
import type { JSONWebKeySet } from "jose";
import type { AuthEnv, EmberAuthConfig, EmberAuthFactory } from "./define.ts";
import type { PasswordRule } from "./password-rules.ts";
import type { TurnstileIpAddressOptions } from "./turnstile.ts";
import { DEFAULT_BASE_PATH } from "./types.ts";
import { createVerifier, type SessionInfo, type SessionQuery, type Verifier } from "./verify.ts";

export { DEFAULT_BASE_PATH } from "./types.ts";

/** The JWT issuer Ember pins when `baseURL` is static; null means "resolved per request". */
export function jwtIssuer(baseURL: string | undefined): string | null {
  if (!baseURL) return null;
  return new URL(baseURL).origin;
}

/**
 * The issuer (and audience) of Ember's JWTs when it is known without a request: `settings.baseURL`, else env
 * `EMBER_AUTH_URL` (which `ember deploy` always sets), else the config's string `baseURL`. Null: resolved per request,
 * so the Worker cannot mint (docs/design/auth-refresh.md §4.4).
 */
export function staticIssuer(o: { baseURL?: string | undefined; env: AuthEnv; config: { baseURL?: string | undefined } }): string | null {
  return jwtIssuer(o.baseURL ?? stringEnv(o.env, "EMBER_AUTH_URL") ?? o.config.baseURL);
}

// Better Auth's `utils/time.mjs`, constant for constant: the result is `Math.round(n * unitMs / 1000)`, and rounding
// the same float product is what keeps `exp - iat` equal to the DO's for every fractional TTL ("2.175m": 130 s).
const SEC = 1e3;
const MIN = SEC * 60;
const HOUR = MIN * 60;
const DAY = HOUR * 24;
const WEEK = DAY * 7;
const MONTH = DAY * 30;
const YEAR = DAY * 365.25;
const DURATION_RE = /^(\+|-)? ?(\d+|\d+\.\d+) ?(seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h|days?|d|weeks?|w|months?|mo|years?|yrs?|y)(?: (ago|from now))?$/i;
const UNIT_MS: Record<string, number> = {
  years: YEAR, year: YEAR, yrs: YEAR, yr: YEAR, y: YEAR,
  months: MONTH, month: MONTH, mo: MONTH,
  weeks: WEEK, week: WEEK, w: WEEK,
  days: DAY, day: DAY, d: DAY,
  hours: HOUR, hour: HOUR, hrs: HOUR, hr: HOUR, h: HOUR,
  minutes: MIN, minute: MIN, mins: MIN, min: MIN, m: MIN,
  seconds: SEC, second: SEC, secs: SEC, sec: SEC, s: SEC,
};

/**
 * `ember.jwtTtl` in seconds, as Better Auth's jwt plugin reads a string `expirationTime` (`exp = iat + sec(ttl)`,
 * `better-auth/dist/utils/time.mjs`), without loading Better Auth. Default `"5m"`. Null when the Worker cannot mint
 * with it: a number, which Better Auth reads as an absolute `exp` (§2.6), or a string it would refuse.
 */
export function jwtTtlSeconds(ttl: unknown): number | null {
  if (ttl === undefined) return 300;
  if (typeof ttl !== "string") return null;
  const m = DURATION_RE.exec(ttl);
  if (!m || (m[4] && m[1])) return null;
  const unit = UNIT_MS[m[3]!.toLowerCase()];
  if (unit === undefined) return null;
  const ms = parseFloat(m[2]!) * unit;
  return Math.round((m[1] === "-" || m[4] === "ago" ? -ms : ms) / 1000);
}

export const stringEnv = (env: AuthEnv, k: string) => (typeof env[k] === "string" && env[k] ? (env[k] as string) : undefined);

export function parseJwksEnv(v: unknown): JSONWebKeySet | null {
  if (!v) return null;
  try {
    const j = (typeof v === "string" ? JSON.parse(v) : v) as JSONWebKeySet;
    return Array.isArray(j?.keys) ? j : null;
  } catch {
    return null;
  }
}

/** Generation 0: the deploy-time secret (also Better Auth's legacy key for payloads from before any rotation). */
export function baseSecretOf(settings: { secret?: string }, env: AuthEnv): string {
  const s = settings.secret ?? stringEnv(env, "EMBER_AUTH_SECRET") ?? stringEnv(env, "BETTER_AUTH_SECRET");
  if (!s) throw new Error("auth: missing secret (set EMBER_AUTH_SECRET)");
  return s;
}

/** `ember keys rotate --auth-secret` adds EMBER_AUTH_SECRET_R<n>; newest first. */
export function rotatedSecretsOf(settings: { secret?: string }, env: AuthEnv): Array<{ version: number; value: string }> {
  if (settings.secret) return [];
  return Object.entries(env)
    .map(([k, v]) => [/^EMBER_AUTH_SECRET_R(\d+)$/.exec(k)?.[1], v] as const)
    .filter((e): e is readonly [string, string] => e[0] !== undefined && typeof e[1] === "string" && e[1] !== "")
    .map(([n, value]) => ({ version: Number(n), value }))
    .sort((a, b) => b.version - a.version);
}

/** The secret that signs now (cookie cache, sessions): the newest generation. */
export const secretOf = (settings: { secret?: string }, env: AuthEnv) => rotatedSecretsOf(settings, env)[0]?.value ?? baseSecretOf(settings, env);

/**
 * What the Worker needs from `auth.config.ts` to verify tokens and route `/api/auth/*`, known without loading Better
 * Auth. The CLI computes it at build time (`authStaticSettings`) and embeds it in the Worker entry; the full
 * `emberAuth` computes the same from the resolved config (and the lazy path checks they agree).
 */
export interface AuthStaticSettings {
  basePath: string;
  /** `baseURL` of the config when it is a string (the issuer falls back to it after `EMBER_AUTH_URL`). */
  baseURL?: string;
  cookieStrategy: "jwe" | "compact";
  /**
   * The oauth-provider plugin is on: it answers the issuer metadata (`/.well-known/openid-configuration`,
   * `/.well-known/oauth-authorization-server`) at the origin's root, outside `basePath`, where OAuth clients look for it.
   */
  issuerMetadata?: true;
  /**
   * What the Worker's own `/api/auth/*` work (Turnstile, password hashing) needs, so it runs without Better Auth or
   * the config: whether the config brings its own password `hash`/`verify` (then the Worker loads it to hash),
   * `advanced.ipAddress` (the `remoteip` sent to Turnstile) and the config's own password-bearing endpoints
   * (`ember.passwordRules`). Absent in settings from an older CLI: the Worker loads the config for that work, as before.
   */
  worker?: AuthWorkerSettings;
}

export interface AuthWorkerSettings {
  hasher: "default" | "config";
  ipAddress?: TurnstileIpAddressOptions;
  /** `ember.passwordRules` of the config (merged over `PASSWORD_RULES`). */
  passwordRules?: Record<string, PasswordRule>;
}

/** `advanced.ipAddress`, the fields the Turnstile gate reads (plain data, embedded in the Worker entry). */
function ipAddressOf(v: unknown): TurnstileIpAddressOptions | undefined {
  if (typeof v !== "object" || v === null) return undefined;
  const o = v as Record<string, unknown>;
  const strings = (x: unknown) => (Array.isArray(x) && x.every((e) => typeof e === "string") ? (x as string[]) : undefined);
  const out: TurnstileIpAddressOptions = {};
  const headers = strings(o.ipAddressHeaders);
  if (headers) out.ipAddressHeaders = headers;
  if (typeof o.disableIpTracking === "boolean") out.disableIpTracking = o.disableIpTracking;
  if (typeof o.ipv6Subnet === "number") out.ipv6Subnet = o.ipv6Subnet;
  const proxies = strings(o.trustedProxies);
  if (proxies) out.trustedProxies = proxies;
  return Object.keys(out).length ? out : undefined;
}

/** Issuer metadata paths of the oauth-provider plugin (the JWT issuer is the origin, so they sit at the root). */
const ISSUER_METADATA_PATHS = new Set(["/.well-known/openid-configuration", "/.well-known/oauth-authorization-server"]);

/** Whether the Auth DO answers `path`: `<basePath>/*`, plus the issuer metadata when the oauth-provider plugin is on. */
export function isAuthPath(path: string, s: AuthStaticSettings): boolean {
  if (path === s.basePath || path.startsWith(s.basePath + "/")) return true;
  return s.issuerMetadata === true && ISSUER_METADATA_PATHS.has(path);
}

/** From a resolved Better Auth config (`EmberAuthConfig`, the value form). */
export function staticSettingsOfResolved(config: {
  basePath?: string | undefined;
  baseURL?: unknown;
  session?: { cookieCache?: { strategy?: unknown } | undefined } | undefined;
  plugins?: readonly { id?: unknown }[] | undefined;
  emailAndPassword?: { password?: { hash?: unknown; verify?: unknown } | undefined } | undefined;
  advanced?: { ipAddress?: unknown } | undefined;
  ember?: { passwordRules?: Record<string, PasswordRule> | undefined } | undefined;
}): AuthStaticSettings {
  const pw = config.emailAndPassword?.password;
  const ipAddress = ipAddressOf(config.advanced?.ipAddress);
  const rules = config.ember?.passwordRules;
  return {
    basePath: config.basePath ?? DEFAULT_BASE_PATH,
    ...(typeof config.baseURL === "string" ? { baseURL: config.baseURL } : {}),
    cookieStrategy: config.session?.cookieCache?.strategy === "jwe" ? "jwe" : "compact",
    ...(config.plugins?.some((p) => p?.id === "oauth-provider") ? { issuerMetadata: true as const } : {}),
    // `userPasswordHooks`: the config's hooks are used only when it gives both.
    worker: {
      hasher: pw?.hash && pw.verify ? "config" : "default",
      ...(ipAddress ? { ipAddress } : {}),
      ...(rules && Object.keys(rules).length ? { passwordRules: rules } : {}),
    },
  };
}

/** Whether two static settings agree (`lazy.ts` checks the build's against the runtime's). */
export function sameStaticSettings(a: AuthStaticSettings, b: AuthStaticSettings): boolean {
  return (
    a.basePath === b.basePath &&
    a.baseURL === b.baseURL &&
    a.cookieStrategy === b.cookieStrategy &&
    a.issuerMetadata === b.issuerMetadata &&
    // An older CLI's settings have no `worker` (that isolate then loads the config for the Worker's own work).
    (a.worker === undefined || b.worker === undefined || JSON.stringify(a.worker) === JSON.stringify(b.worker))
  );
}

/**
 * For the CLI (Node, at build): the static settings of the default export of `ember/auth.config.ts`, or null when
 * the config is the function form (`defineAuth((env) => ...)`: the values may depend on the env, so the Worker loads
 * the config to verify, as before).
 */
export function authStaticSettings(input: EmberAuthConfig | EmberAuthFactory | Record<string, unknown>): AuthStaticSettings | null {
  if (typeof input !== "object" || input === null || "factory" in input) return null;
  return staticSettingsOfResolved(input as Parameters<typeof staticSettingsOfResolved>[0]);
}

/** Narrow RPC surface of the Auth DO the verifier needs. */
export interface VerifierStub {
  getJwks(): Promise<JSONWebKeySet>;
  lookupSession(q: SessionQuery): Promise<SessionInfo | null>;
}

/** The Worker's verifier: JWT against the JWKS (embedded, else the Auth DO), cookie cache, session lookup. */
export function makeVerifier(o: {
  project: string;
  settings: { baseURL?: string; secret?: string; sensitive?: boolean; jwks?: JSONWebKeySet };
  config: AuthStaticSettings;
  env: AuthEnv;
  stub: () => VerifierStub;
}): Verifier {
  const issuer = staticIssuer({ baseURL: o.settings.baseURL, env: o.env, config: o.config });
  return createVerifier({
    issuer,
    audience: issuer,
    jwks: {
      static: o.settings.jwks ?? parseJwksEnv(o.env.EMBER_AUTH_JWKS),
      fetch: () => o.stub().getJwks(),
    },
    cookie: { secret: secretOf(o.settings, o.env), prefix: o.project, strategy: o.config.cookieStrategy },
    lookup: (q) => o.stub().lookupSession(q),
    ...(o.settings.sensitive !== undefined ? { sensitive: o.settings.sensitive } : {}),
  });
}

/** `Cache-Control` of `<basePath>/jwks` answered by the Worker (keys rotate with a grace period of days). */
export const JWKS_CACHE_CONTROL = "public, max-age=300";

/**
 * `GET <basePath>/jwks` from the Worker's verifier (its cached copy of the Auth DO's JWKS), or null to let Better Auth
 * answer (another path or method, or the JWKS could not be read).
 */
/**
 * Header of a `<basePath>/jwks` answered from the Auth DO's set, whose keys come newest first (#298): `ember deploy`
 * keeps the newest that fit in EMBER_AUTH_JWKS. Without it (Better Auth answered, or an older runtime) the order is the
 * table's, oldest first before #298.
 */
export const JWKS_ORDER_HEADER = "x-ember-jwks-order";

/** `GET <basePath>/jwks`: public keys, never behind the captcha gate. */
export const isJwksRequest = (request: Request, route: string) => route === "/jwks" && request.method === "GET";

export async function jwksFromVerifier(request: Request, route: string, verifier: () => Promise<Verifier> | Verifier): Promise<Response | null> {
  if (!isJwksRequest(request, route)) return null;
  const jwks = await (await verifier()).publicJwks();
  if (!jwks) return null;
  return new Response(JSON.stringify(jwks), { headers: { "content-type": "application/json", "cache-control": JWKS_CACHE_CONTROL, [JWKS_ORDER_HEADER]: "newest-first" } });
}
