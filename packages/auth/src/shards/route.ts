/**
 * The Worker's routing of `<basePath>/*` at N > 1 (docs/design/auth-sharding.md §3, #217 c4a), shared by `emberAuth` and
 * `emberAuthLazy` so every entry point routes the same way (review A-1 on #374): the route keys of §3.1 in the order a
 * rule lists them, the body buffered so a redirect can re-send it, one redirect at most (`AuthRouteLoop` on a second),
 * the fan-out probe for token-only links, and the route cookies `auth_route` (the flow) and `auth_home` (the user's
 * home). Light: `routing.ts` and WebCrypto, no Better Auth. Nothing here runs at N = 1.
 */
import {
  AUTH_BODY_TOO_LARGE,
  AUTH_ROUTE_LOOP,
  authRouteMatch,
  BODY_KEY_ROUTES,
  bucketOfTag,
  credentialShard,
  place,
  requestCredential,
  ORG_SHARD_HEADER,
  ROUTE_REDIRECT_HEADER,
  shardOf,
  shardOfBucket,
  withoutRoutingHeaders,
  withRoutedShard,
  type AuthProbeKind,
  type AuthRoute,
  type AuthRouteBodyFields,
  type AuthRouteOptions,
  type PlaceKey,
} from "../routing.ts";
import type { CredentialLookup, PasswordPlan, PasswordPlanPrecheck } from "../password.ts";
import { withoutInternalHeaders } from "../refresh/wire.ts";
import type { AuthRpc } from "../worker.ts";

/** Better Auth's body limit: a body the Worker buffers to re-send is at most this (§3); a longer one is a 413. */
const MAX_BODY = 1024 * 1024;
/** The flow cookie's life (§3.1 step 4.1) and the home hint's, the cookie maximum (RB12). */
const FLOW_MAX_AGE = 600;
const HOME_MAX_AGE = 400 * 24 * 3600;

/** What the Worker calls on a shard to route (`AuthRpc`'s routing part). */
export type RouteStub = Pick<AuthRpc, "handle" | "credentialHash" | "ownsVerification"> & {
  rateLimitCheck?: AuthRpc["rateLimitCheck"];
};

export interface RouteHost {
  n: number;
  project: string;
  apiKeyHeader: string | null;
  placeKey: () => Promise<PlaceKey>;
  /** The auth secret's newest generation: the route cookies' MAC key derives from it. */
  secret: (env: Record<string, unknown>) => string;
  stub: (env: Record<string, unknown>, shard: number) => RouteStub;
  /** This isolate's routing counters (`workerStats().shardPadFailures`); absent in tests that do not read them. */
  stats?: { padFailures: number };
  /** How long A18's pad lookup may take before it is dropped (`PAD_TIMEOUT_MS`; tests shorten it). */
  padTimeoutMs?: number;
}

/** A18's pad lookup is dropped after this long (review B-5 on #381): a slow pad shard never holds a sign-in longer. */
export const PAD_TIMEOUT_MS = 500;

/**
 * A18 (review A-5 on #381): after a credential lookup by a directory key that its shard `k` answered itself (the user
 * homed there, or unknown), one more `credentialHash` on another shard fixed per key, as a home is, its answer dropped;
 * so a sign-in's DO calls do not tell an email registered elsewhere from an unknown one. The key is normalized as the
 * directory's (`email` and `username` lowercased, review B-5), so its case cannot move the pad. The pad never changes the
 * sign-in (D-83): any failure (its placement, its call, its timeout) is dropped, logged and counted; it never throws.
 */
async function pad(host: RouteHost, env: Record<string, unknown>, k: number, by: Exclude<CredentialLookup, { headers: unknown }>): Promise<void> {
  let target: number | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const key = "email" in by ? { email: by.email.toLowerCase() } : "username" in by ? { username: by.username.toLowerCase() } : { phoneNumber: by.phoneNumber };
    target = (k + 1 + ((await place(await host.placeKey(), `pad:${JSON.stringify(key)}`)) % (host.n - 1))) % host.n;
    const ms = host.padTimeoutMs ?? PAD_TIMEOUT_MS;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`no answer within ${ms} ms`)), ms);
    });
    await Promise.race([host.stub(env, target).credentialHash(by), timeout]);
  } catch (e) {
    if (host.stats) host.stats.padFailures++;
    const why = (e instanceof Error ? e.message : String(e)).slice(0, 200);
    console.error(`ember: auth the timing pad's lookup${target === undefined ? "" : ` on Auth shard ${target}`} failed (dropped, the sign-in goes on): ${why}`);
  } finally {
    clearTimeout(timer);
  }
}

/** A request on its way to a shard: its body buffered (when it has one), and the route it matched. */
export interface Routed {
  request: Request;
  shard: number;
  route?: AuthRoute;
  /** The probe found no owner because a shard did not answer: the request is not sent (`AuthRemoteUnavailable`). */
  unavailable?: true;
  /**
   * The shard was drawn at random for a start without a home hint: the answer sets the hint to it, so a second flow
   * started in this browser (another tab) goes to the same shard and both callbacks find their state (review A-9).
   */
  drawn?: true;
  /** The body passed Better Auth's 1 MiB limit while the Worker read it: 413, nothing sent (`AuthBodyTooLarge`). */
  tooLarge?: true;
  /** The buffered body: each send (the redirect's too) is a fresh request with it, never a tee of a body already sent. */
  body?: string;
  /** The directory key (`kind:key`, URI-encoded) for the redirect check (§3), carried in `AuthHandleOptions`. */
  routeKey?: string;
  /** Pre-reservation body fields already parsed from a buffered JSON body (`BODY_KEY_ROUTES`). */
  bodyFields?: AuthRouteBodyFields;
  /** #217 c5b3: routed by the session's active organization (`auth_org`, else the session): the shard reached checks it. */
  activeOrg?: true;
}

const utf8 = new TextEncoder();
const b64url = (bytes: Uint8Array): string => btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");

const cookieKeys = new Map<string, Promise<CryptoKey>>();
/** `HMAC(secret, "ember/auth-route-cookie/v1")`, as the route cookies' HMAC key; one per secret per isolate. */
function cookieKey(secret: string): Promise<CryptoKey> {
  let k = cookieKeys.get(secret);
  if (!k) {
    k = (async () => {
      const base = await crypto.subtle.importKey("raw", utf8.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
      const raw = await crypto.subtle.sign("HMAC", base, utf8.encode("ember/auth-route-cookie/v1"));
      return crypto.subtle.importKey("raw", raw, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    })();
    // A failure is not cached (gotcha 2): the next request derives it again.
    k.catch(() => cookieKeys.delete(secret));
    cookieKeys.set(secret, k);
  }
  return k;
}

/**
 * A route cookie's value: `k.mac`, the MAC over its kind, N and the shard index (§3.1 step 4). N is bound in, so a
 * cookie issued under another layout fails and the next key decides (review A-12).
 */
async function cookieValue(key: CryptoKey, kind: "route" | "home" | "org", shard: number, n: number): Promise<string> {
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, utf8.encode(`${kind}:${n}:${shard}`)), 0, 16);
  return `${shard}.${b64url(mac)}`;
}

/** The shard a route cookie names, when its MAC holds (compared in constant time) and the index is one of the N. */
async function cookieShard(key: CryptoKey, kind: "route" | "home" | "org", v: string | null, n: number): Promise<number | undefined> {
  const m = v === null ? null : /^(\d{1,2})\.[A-Za-z0-9_-]{22}$/.exec(v);
  if (!m) return undefined;
  const k = Number(m[1]);
  if (k >= n) return undefined;
  const want = await cookieValue(key, kind, k, n);
  let diff = want.length ^ v!.length;
  for (let i = 0; i < want.length; i++) diff |= want.charCodeAt(i) ^ v!.charCodeAt(i);
  return diff === 0 ? k : undefined;
}

function cookieOf(headers: Headers, name: string): string | null {
  for (const part of (headers.get("cookie") ?? "").split(";")) {
    const eq = part.indexOf("=");
    if (eq !== -1 && part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return null;
}
const named = (headers: Headers, project: string, name: string) => cookieOf(headers, `__Secure-${project}.${name}`) ?? cookieOf(headers, `${project}.${name}`);

const TOO_LARGE = Symbol("tooLarge");

/**
 * The JSON or form body of a request, buffered: its text (re-sent as is) and its fields. Read through a running byte
 * cap, whatever `Content-Length` says (missing, lying, chunked): past `MAX_BODY` the read stops, the rest is cancelled
 * unread, and the answer is `TOO_LARGE` (413). A declared length past the cap is refused before any byte is read.
 */
async function bufferBody(request: Request): Promise<{ text: string; fields: Record<string, unknown>; json: boolean } | typeof TOO_LARGE | null> {
  if (request.method === "GET" || request.method === "HEAD" || !request.body) return null;
  if (Number(request.headers.get("content-length") ?? "0") > MAX_BODY) return TOO_LARGE;
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BODY) {
      void reader.cancel().catch(() => {});
      return TOO_LARGE;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    bytes.set(c, at);
    at += c.byteLength;
  }
  const text = new TextDecoder().decode(bytes);
  const type = request.headers.get("content-type") ?? "";
  try {
    if (type.includes("application/x-www-form-urlencoded")) return { text, fields: Object.fromEntries(new URLSearchParams(text)), json: false };
    const v: unknown = text ? JSON.parse(text) : null;
    return typeof v === "object" && v !== null && !Array.isArray(v) ? { text, fields: v as Record<string, unknown>, json: true } : { text, fields: {}, json: false };
  } catch {
    return { text, fields: {}, json: false };
  }
}

const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);

/** The unverified payload of a JWT (`/verify-email`'s token, read only to route; the DO verifies it, §3.1 step 3). */
function jwtPayload(token: string | undefined): Record<string, unknown> | null {
  const part = token?.split(".")[1];
  if (!part || !/^[A-Za-z0-9_-]+$/.test(part)) return null;
  try {
    const v: unknown = JSON.parse(atob(part.replaceAll("-", "+").replaceAll("_", "/")));
    return typeof v === "object" && v !== null ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * The token a probe of `kind` asks about, from the request (§3.1 step 5), or undefined. `value` reads where the endpoint
 * reads (the path, then a GET's query or another method's body); `postQuery` is a non-GET request's query, read only
 * where Better Auth 1.7.28 reads it too: `/reset-password` takes `ctx.body.token || ctx.query?.token`
 * (`api/routes/password.mjs:149`), and a POST to `/callback/:id` merges its body under its query (`callback.mjs:36-41`).
 */
function probeToken(kind: AuthProbeKind, value: (f: string) => string | undefined, postQuery: (f: string) => string | undefined): string | undefined {
  switch (kind) {
    case "reset":
      return value("token") ?? postQuery("token");
    case "deleteUser":
    case "oneTimeToken":
    case "magicLink":
      return value("token");
    case "state":
      return postQuery("state") ?? value("state");
    case "expo": {
      try {
        return str(new URL(value("authorizationURL") ?? "").searchParams.get("state"));
      } catch {
        return undefined;
      }
    }
    case "siwe":
      return /^Nonce: ([A-Za-z0-9]{8,250})$/m.exec(value("message") ?? "")?.[1];
  }
}

/** `D(kind:key)` (§2.2): the key's directory shard. */
const dirShard = async (host: RouteHost, kind: string, key: string) => (await place(await host.placeKey(), `${kind}:${key}`)) % host.n;

/**
 * Resolves the shard of a `<basePath>/*` request (§3.1): the rule's route keys in order, the first that names a shard
 * wins; none: shard 0 (step 6). A path the table does not list routes by the session tag, else to shard 0. The body is
 * buffered whenever it is read, and the request returned carries it and names the shard (`x-ember-auth-shard`, §2.1).
 */
export async function routeRequest(host: RouteHost, request: Request, route: string, env: Record<string, unknown>): Promise<Routed> {
  request = withoutRoutingHeaders(request);
  const m = authRouteMatch(route);
  const rule = m?.rule ?? { by: ["session"] as const };
  const url = new URL(request.url);
  const needsBody = rule.by.some((k) => k !== "session" && k !== "flowCookie" && k !== "homeHint" && k !== "shard0") || rule.redirect;
  const buffered = needsBody ? await bufferBody(request) : null;
  if (buffered === TOO_LARGE) return { request, shard: 0, tooLarge: true };
  const body = buffered;
  if (body) request = new Request(request, { body: body.text });
  // Every key is read where Better Auth 1.7.28 reads it for the endpoint: the path, then a GET's query or another
  // method's body, never the other one (gotcha 23; review B-1 on #381: a POST's `?email=` chose the directory shard and
  // the redirect check while the endpoint read the body's email, bypassing A18's pad). The route audit checks the place.
  const get = request.method === "GET" || request.method === "HEAD";
  const query = (f: string) => str(url.searchParams.get(f));
  const field = (f: string) => str(body?.fields[f]);
  const value = (f: string): string | undefined => str(m?.params[f]) ?? (get ? query(f) : field(f));
  const key = () => cookieKey(host.secret(env));
  const normRoute = route.replace(/\/+$/, "") || "/";
  let bodyFields: AuthRouteBodyFields | undefined;
  if (body && request.method === "POST" && BODY_KEY_ROUTES.has(normRoute)) {
    if (body.json) {
      const email = str(body.fields.email);
      const username = str(body.fields.username);
      const slug = str(body.fields.slug);
      bodyFields = { ...(email ? { email } : {}), ...(username ? { username } : {}), ...(slug ? { slug } : {}) };
    } else {
      bodyFields = {};
    }
  }
  const done = (shard: number, extra: Partial<Routed> = {}, dirKey?: string): Routed => ({
    // Transitional (#250): still set `x-ember-auth-*` headers beside `opts` for one release so a new Worker works
    // against an older Auth DO during `ember deploy --gradual`; remove once every DO reads `AuthHandleOptions`.
    request: withRoutedShard(request, shard, rule.redirect ? dirKey : undefined, extra.activeOrg),
    shard,
    route: rule as AuthRoute,
    ...(body ? { body: body.text } : {}),
    ...(rule.redirect && dirKey !== undefined ? { routeKey: dirKey } : {}),
    ...(bodyFields !== undefined ? { bodyFields } : {}),
    ...extra,
  });
  /** A directory key's shard, named on the request for the redirect check when the rule asks for it. */
  const byKey = async (kind: string, key: string) => done(await dirShard(host, kind, key), {}, `${kind}:${encodeURIComponent(key)}`);
  for (const by of rule.by) {
    switch (by) {
      case "session": {
        const c = requestCredential(request.headers, host.project, host.apiKeyHeader);
        // §6.9 "active org" with no `auth_org`: the session's home, which redirects to the organization's (#217 c5b3).
        if (c.session !== undefined || c.apiKey !== undefined) return done(credentialShard(c, host.n), rule.by.includes("activeOrg") && c.session !== undefined ? { activeOrg: true } : {});
        break;
      }
      case "activeOrg": {
        // #217 c5b3 (§3.1 step 4.3): the cookie only picks the shard; the shard reached checks the session's active org.
        // Only beside a tagged session token: a legacy one goes by the `session` key, as its credential does (Mira
        // r4902676948). The cookie names O, the token's tag H: they differ by design, the check settles which serves.
        const session = requestCredential(request.headers, host.project, host.apiKeyHeader).session;
        const k = session !== undefined && bucketOfTag(session) !== undefined ? await cookieShard(await key(), "org", named(request.headers, host.project, "auth_org"), host.n) : undefined;
        if (k !== undefined) return done(k, { activeOrg: true });
        break;
      }
      case "id": {
        for (const f of rule.ids ?? []) {
          // The path, then a GET's query or another method's body: where the endpoint reads it (review A-2).
          const v = value(f);
          if (v === undefined || v.includes("@")) continue;
          // A legacy (untagged) id routes to shard 0 (§3.1 step 1), unless the rule probes for it next.
          if (bucketOfTag(v) !== undefined || !rule.by.includes("probe")) return done(shardOf(v, host.n));
        }
        break;
      }
      case "email":
      case "username":
      case "phone":
      case "slug": {
        const v = value(rule.field && by !== "email" ? rule.field : by === "phone" ? "phoneNumber" : by);
        if (v !== undefined) return byKey(by, by === "email" || by === "username" ? v.toLowerCase() : v);
        break;
      }
      case "sso": {
        const id = value(rule.field ?? "providerId");
        if (id !== undefined) return byKey("ssoProvider", id);
        // A start by domain alone: a shard per domain, by its hash (`sso-start:` + domain, no directory kind, no route
        // key). Every shard's SSO domain index finds its providers (D-99): it reads the one it picks from its home.
        const domain = value("domain");
        if (domain !== undefined) return done(await dirShard(host, "sso-start", domain.trim().toLowerCase()));
        break;
      }
      case "verifyEmailJwt": {
        const p = jwtPayload(value("token"));
        if (bucketOfTag(p?.userId) !== undefined) return done(shardOf(p!.userId, host.n));
        const email = str(p?.email);
        if (email) return byKey("email", email.toLowerCase());
        break;
      }
      case "flowCookie":
      case "homeHint": {
        const k = await cookieShard(await key(), by === "flowCookie" ? "route" : "home", named(request.headers, host.project, by === "flowCookie" ? "auth_route" : "auth_home"), host.n);
        if (k !== undefined) return done(k);
        // No hint: a random shard (a new browser or device, §3.1 step 4.2), kept as this browser's hint (`drawn`).
        if (by === "homeHint") return done(crypto.getRandomValues(new Uint32Array(1))[0]! % host.n, { drawn: true });
        break;
      }
      case "stripe": {
        const o = (body?.fields.data as { object?: Record<string, unknown> } | undefined)?.object;
        const customer = str(o?.customer) ?? (o?.object === "customer" ? str(o.id) : undefined);
        if (customer) return byKey("stripeCustomer", customer);
        break;
      }
      case "probe": {
        const token = rule.probe ? probeToken(rule.probe, value, get ? () => undefined : query) : undefined;
        // A value no link of this kind can carry asks no shard (N calls per request, before any limiter: review A-8):
        // a reset token is Better Auth 1.7.28's `generateId(24)`; any other token at most 256 printable characters.
        if (token === undefined || !(rule.probe === "reset" ? /^[A-Za-z0-9]{24}$/ : /^[\x21-\x7e]{1,256}$/).test(token)) break;
        const owners = await Promise.all(
          Array.from({ length: host.n }, (_, k) =>
            host
              .stub(env, k)
              .ownsVerification(rule.probe!, token)
              .then((own): boolean | null => own === true, () => null),
          ),
        );
        const found = owners.flatMap((own, k) => (own ? [k] : []));
        // One owner: the request goes there, once. None, or two (a collision): shard 0 answers Better Auth's
        // `INVALID_TOKEN`, unless a shard did not answer: its row may be the one, so nothing is sent (§3.1 step 5).
        if (found.length === 1) return done(found[0]!);
        return done(0, found.length === 0 && owners.includes(null) ? { unavailable: true } : {});
      }
      case "shard0":
        return done(0);
    }
  }
  return done(0);
}

/** A 500 (or 503) with Better Auth's error shape and an Ember code (§15 row 24). */
export const routeError = (code: string, message: string, status = 500): Response =>
  Response.json({ code, message }, { status, ...(status === 503 ? { headers: { "retry-after": "1" } } : {}) });

/**
 * Sends a routed request (`send` makes the one DO call), follows the redirect a key's directory shard answers, once
 * (§3): a second is `AuthRouteLoop`. Then the route cookies go on the answer: the flow cookie for a flow that
 * continues in this browser, and the home hint with every session cookie.
 */
export async function sendRouted(
  host: RouteHost,
  r: Routed,
  env: Record<string, unknown>,
  send: (request: Request, shard: number, routing: AuthRouteOptions) => Promise<Response>,
): Promise<Response> {
  if (r.tooLarge) return routeError(AUTH_BODY_TOO_LARGE, `${AUTH_BODY_TOO_LARGE}: a request body over ${MAX_BODY} bytes`, 413);
  if (r.unavailable) return routeError("AuthRemoteUnavailable", "an Auth shard did not answer the probe for this link; try again", 503);
  let shard = r.shard;
  const routingOf = (k: number, activeOrg?: true): AuthRouteOptions => ({
    shard: k,
    ...(r.routeKey !== undefined ? { routeKey: r.routeKey } : {}),
    ...(activeOrg ? { activeOrg: true } : {}),
    ...(r.bodyFields !== undefined ? { bodyFields: r.bodyFields } : {}),
  });
  // A new request each time, from the buffered body when there is one: the password plan reads the body, and a
  // redirect re-sends it (a tee of a body sent to a DO that answered without reading it never completes).
  const fresh = () => (r.body !== undefined ? new Request(r.request, { body: r.body }) : r.request.clone());
  let res = await send(fresh(), shard, routingOf(shard, r.activeOrg));
  const to = res.headers.get(ROUTE_REDIRECT_HEADER);
  if (to !== null) {
    const k = /^\d{1,2}$/.test(to) ? Number(to) : -1;
    if (k < 0 || k >= host.n || k === shard) return loop(shard, to);
    shard = k;
    void res.body?.cancel().catch(() => {});
    const again = fresh();
    // The re-send carries no active-org check (#217 c5b3): the shard it reaches serves, never redirects again.
    // Transitional (#250): mirror `opts` on headers for older Auth DOs during `ember deploy --gradual`; remove next release.
    res = await send(withRoutedShard(again, k, r.routeKey), k, routingOf(k));
    if (res.headers.has(ROUTE_REDIRECT_HEADER)) return loop(shard, res.headers.get(ROUTE_REDIRECT_HEADER)!);
    // The redirect named the active organization's shard: the cookie names it from now on, unless the answer says.
    if (r.activeOrg && !res.headers.has(ORG_SHARD_HEADER)) res = withHeader(res, ORG_SHARD_HEADER, String(k));
  }
  return withRouteCookies(host, r, res, shard, env);
}

function loop(at: number, to: string): Response {
  console.error(`ember: auth ${AUTH_ROUTE_LOOP}: Auth shard ${at} answered a redirect to ${to} after the one the Worker follows`);
  return routeError(AUTH_ROUTE_LOOP, `${AUTH_ROUTE_LOOP}: a second redirect (to Auth shard ${to}) is never followed`);
}

/** The session token a `Set-Cookie` sets, or null (an expiring cookie, or another cookie). */
function sessionSet(setCookie: string, project: string): string | null {
  const m = new RegExp(`^(?:__Secure-)?${project.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\.session_token=([^;]*)`).exec(setCookie);
  if (!m || !m[1] || /;\s*max-age=0/i.test(setCookie)) return null;
  let v = m[1];
  try {
    v = decodeURIComponent(v);
  } catch {
    /* as sent */
  }
  return v.split(".")[0] ?? null;
}

const withHeader = (res: Response, name: string, value: string): Response => {
  const headers = new Headers(res.headers);
  headers.set(name, value);
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
};

async function withRouteCookies(host: RouteHost, r: Routed, res: Response, shard: number, env: Record<string, unknown>): Promise<Response> {
  const set = res.headers.getSetCookie();
  const ok = res.status < 400;
  const flow = ok && (r.route?.flow || set.some((c) => new RegExp(`^(?:__Secure-)?${host.project}\\.two_factor=[^;]`).test(c)));
  const tokenCookie = set.find((c) => sessionSet(c, host.project) !== null);
  const token = tokenCookie === undefined ? null : sessionSet(tokenCookie, host.project);
  // #217 c5b3: the active organization's shard the DO answered (empty: none), never forwarded.
  const org = res.headers.get(ORG_SHARD_HEADER);
  const orgShard = org !== null && /^\d{1,2}$/.test(org) && Number(org) < host.n ? Number(org) : null;
  if (!flow && !token && org === null) return res;
  // Set when it names another shard than the cookie the request carried (valid MAC; whichever key routed it), so a
  // browser with none gets it once (Mira r4902676953); cleared only when the request carried one.
  const carried = named(r.request.headers, host.project, "auth_org");
  const orgMoves = org !== null && (orgShard === null ? carried !== null : orgShard !== (await cookieShard(await cookieKey(host.secret(env)), "org", carried, host.n)));
  const headers = new Headers(res.headers);
  headers.delete(ORG_SHARD_HEADER);
  if (!flow && !token && !orgMoves) return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
  const secure = new URL(r.request.url).protocol === "https:";
  const name = (n: string) => `${secure ? "__Secure-" : ""}${host.project}.${n}`;
  const attrs = `Path=/; HttpOnly; SameSite=Lax${secure ? "; Secure" : ""}`;
  const key = await cookieKey(host.secret(env));
  // Gotcha 15: a user who asked not to be remembered gets browser-session route cookies (no Max-Age), as their session
  // cookie is. Each holds only a shard index and its MAC.
  const forget = named(r.request.headers, host.project, "dont_remember") !== null || set.some((c) => new RegExp(`^(?:__Secure-)?${host.project}\\.dont_remember=[^;]`).test(c));
  if (flow) headers.append("set-cookie", `${name("auth_route")}=${await cookieValue(key, "route", shard, host.n)}; ${attrs}${forget ? "" : `; Max-Age=${FLOW_MAX_AGE}`}`);
  // The home hint: the shard the session token's tag names, kept at sign-out (RB12), for 400 days only beside a session
  // cookie that persists itself (a `Max-Age` or `Expires`); beside a browser-session one, a browser-session hint. A
  // legacy (untagged) token names no home: no hint, never a guessed one.
  const home = token === null ? undefined : bucketOfTag(token);
  if (home !== undefined) {
    const persists = !forget && /;\s*(?:max-age|expires)=/i.test(tokenCookie!);
    headers.append("set-cookie", `${name("auth_home")}=${await cookieValue(key, "home", shardOfBucket(home, host.n), host.n)}; ${attrs}${persists ? `; Max-Age=${HOME_MAX_AGE}` : ""}`);
  } else if (flow && r.drawn) headers.append("set-cookie", `${name("auth_home")}=${await cookieValue(key, "home", shard, host.n)}; ${attrs}`);
  // §3.1 step 4.3: a browser-session hint naming only a shard index; cleared when the session has no active org.
  if (orgMoves) headers.append("set-cookie", orgShard === null ? `${name("auth_org")}=; ${attrs}; Max-Age=0` : `${name("auth_org")}=${await cookieValue(key, "org", orgShard, host.n)}; ${attrs}`);
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

/** A credential lookup answered by the key's directory shard with the key's home (§3.1 step 2): re-sent there. */
class HomeRedirect {
  constructor(readonly home: number) {}
}

/** The answer a redirect is: only the header, which the Worker reads and never forwards (§3). */
const redirectTo = (k: number) => new Response(null, { status: 307, headers: { [ROUTE_REDIRECT_HEADER]: String(k) } });

/** Prepares the password plan for a request, with the credential lookup and optional early rate-limit precheck. */
export type PlanOf = (
  request: Request,
  lookup: (by: CredentialLookup) => Promise<string | null>,
  precheck?: PasswordPlanPrecheck,
) => Promise<{ request: Request; plan: PasswordPlan | undefined; response?: Response }>;

/**
 * A `<basePath>/*` request at N > 1, from both Worker entry points (`emberAuth`, `emberAuthLazy`; review A-1 on #374):
 * routed (`routeRequest`), the password plan made against the shard reached (its credential lookup answers the key's
 * home when another shard holds the user, which the Worker follows as the one redirect: `credentialHash` there, then
 * `handle`, three DO calls; A18's pad makes the same three when the key's shard answers itself), and sent (`sendRouted`).
 */
export async function routedFetch(
  host: RouteHost,
  request: Request,
  route: string,
  env: Record<string, unknown>,
  planOf: PlanOf | null,
  /** `ember.refresh` mode `"worker"` (#217 c4b): the shard's refresh path sends the request and reads its answer. */
  deliver?: (request: Request, shard: number, plan: PasswordPlan | undefined, routing: AuthRouteOptions) => Promise<Response>,
  /** #288: check Better Auth's rate limiter before Worker-side hashing, without counting twice across a redirect. */
  rateLimit?: { early?: boolean; alreadyChecked?: boolean },
): Promise<Response> {
  const r = await routeRequest(host, request, route, env);
  let rateLimitChecked = rateLimit?.alreadyChecked === true;
  const checkEarly = rateLimit?.early === true;
  return sendRouted(host, r, env, async (req, k, routing) => {
    const stub = host.stub(env, k);
    const lookup = async (by: CredentialLookup): Promise<string | null> => {
      const h = await stub.credentialHash(by);
      if (h !== null && typeof h === "object") {
        if ("home" in h) throw new HomeRedirect(h.home);
        return "hash" in h ? h.hash : null;
      }
      // A18's pad (`pad`): never on the redirect's re-send, nor for a session's lookup (no home).
      if (k === r.shard && !("headers" in by)) await pad(host, env, k, by);
      return h;
    };
    const precheck: PasswordPlanPrecheck | undefined =
      checkEarly || rateLimitChecked
        ? {
            alreadyChecked: rateLimitChecked,
            async lookupWithRateLimit(by, rl) {
              const h = await stub.credentialHash(by, rl);
              if (h !== null && typeof h === "object") {
                if ("response" in h) {
                  return {
                    response: new Response(h.response.body, {
                      status: h.response.status,
                      statusText: h.response.statusText,
                      headers: h.response.headers,
                    }),
                  };
                }
                if ("home" in h) {
                  if (h.rateLimitChecked) rateLimitChecked = true;
                  throw new HomeRedirect(h.home);
                }
                if ("hash" in h) {
                  if (h.rateLimitChecked) rateLimitChecked = true;
                  if (k === r.shard && !("headers" in by)) await pad(host, env, k, by);
                  return { hash: h.hash, rateLimitChecked: h.rateLimitChecked };
                }
              }
              // Older Auth DO (ignored the 2nd argument): still pad, and `handle` runs Better Auth's limiter.
              if (k === r.shard && !("headers" in by)) await pad(host, env, k, by);
              return { hash: typeof h === "string" ? h : null, rateLimitChecked: false };
            },
            async checkRateLimit(rl) {
              if (!stub.rateLimitCheck) return { rateLimitChecked: false };
              try {
                const res = await stub.rateLimitCheck(rl);
                if (res) {
                  return { response: new Response(res.body, { status: res.status, statusText: res.statusText, headers: res.headers }) };
                }
                rateLimitChecked = true;
                return { rateLimitChecked: true };
              } catch (e) {
                if (e instanceof TypeError && /does not implement.*rateLimitCheck|is not a function/i.test(e.message)) return { rateLimitChecked: false };
                throw e;
              }
            },
          }
        : undefined;
    try {
      const planned = planOf ? await planOf(req, lookup, precheck) : { request: req, plan: undefined };
      if (planned.response) return withoutInternalHeaders(planned.response);
      // The refresh path's `answer` strips them itself; stripped again here, so no delivery can leak them (Mira 4862857192).
      return withoutInternalHeaders(deliver ? await deliver(planned.request, k, planned.plan, routing) : await stub.handle(planned.request, planned.plan, routing));
    } catch (e) {
      if (e instanceof HomeRedirect) return redirectTo(e.home);
      throw e;
    }
  });
}

