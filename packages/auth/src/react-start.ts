/**
 * Better Auth for a TanStack Start app whose pages are rendered on a server: the visitor's token during the render, and
 * the web app's own `/api/auth/*`, which sends the calls on to Ember. Neither Better Auth nor Ember's Worker code is
 * imported here. README, "TanStack Start".
 */
import { authBasePath } from "./types.ts";

export interface EmberAuthReactStartOptions {
  /** Where Ember's Worker answers: `https://api.example.com`. */
  url: string;
  /** The `basePath` of `auth.config.ts`. Default `/api/auth`. */
  basePath?: string;
  /**
   * What sends the requests to Ember, in place of the global `fetch`. On Cloudflare: the service binding to Ember's
   * Worker (`(request) => env.EMBER.fetch(request)`), which is also what keeps the visitor's IP address.
   */
  fetch?: (request: Request) => Promise<Response>;
}

export interface EmberAuthReactStart {
  /** The visitor's token for this request's Ember calls; undefined when nobody is signed in. */
  getToken(): Promise<string | undefined>;
  /** Answers the web app's `/api/auth/*` with what Ember answers. */
  handler(request: Request): Promise<Response>;
}

/** What is known of a request of the web app, for as long as the request itself lives. */
interface PageRequest {
  /** `keepTokenPrivate` runs around it. */
  guarded?: boolean;
  /** Its response's headers are gone. */
  sent?: boolean;
  /** A token was given to it. */
  token?: boolean;
  /** By `emberAuthReactStart` of the app: the one call to `/token`, shared by everything that renders the page. */
  calls?: Map<object, Promise<string | undefined>>;
}
const requests = new WeakMap<Request, PageRequest>();
function of(request: Request): PageRequest {
  let r = requests.get(request);
  if (!r) requests.set(request, (r = {}));
  return r;
}

const server = () => import("@tanstack/react-start/server");
const PRIVATE = {
  // `s-maxage` or `public` of a route would store one visitor's page, token included, for the others.
  "cache-control": "private, no-store",
  // What CDNs read before `cache-control`: RFC 9213's, then those of Cloudflare, Netlify, Vercel, Fastly and nginx.
  "cdn-cache-control": "no-store",
  "cloudflare-cdn-cache-control": "no-store",
  "netlify-cdn-cache-control": "no-store",
  "vercel-cdn-cache-control": "no-store",
  "surrogate-control": "no-store",
  "x-accel-expires": "0",
} as const;
async function makePrivate(): Promise<void> {
  const { setResponseHeader } = await server();
  for (const [name, value] of Object.entries(PRIVATE)) setResponseHeader(name as "cache-control", value);
}

/**
 * A request middleware of the app's `src/start.ts`, the first of its list. A page that a token was given to leaves with
 * `Cache-Control: private, no-store`, whatever a route, a server function or another middleware set.
 */
export async function keepTokenPrivate<R>({ next }: { request: Request; next: () => R }): Promise<Awaited<R>> {
  // (As `getToken` finds it: a middleware before this one may have handed on another `Request`.)
  const { getRequest } = await server();
  const state = of(getRequest());
  state.guarded = true;
  try {
    return await next();
  } finally {
    // The last to write. (On an error too: its page may hold the token.)
    if (state.token) await makePrivate();
    state.sent = true;
  }
}

const dev = () => typeof process !== "undefined" && process.env.NODE_ENV !== "production";
const told = new Set<string>();
/** A mistake that could leave a token in a cached page: an error in development, one warning in production. */
function mistake(message: string): void {
  if (dev()) throw new Error(message);
  if (told.has(message)) return;
  told.add(message);
  console.warn(message);
}

/** Of a hop, not of the message (RFC 9110, 7.6.1), with what `fetch` sets itself. */
const HOP = ["connection", "keep-alive", "proxy-authenticate", "proxy-authorization", "proxy-connection", "te", "trailer", "transfer-encoding", "upgrade", "content-length", "host", "expect"];
/** Who the visitor is, as a proxy says it. Whoever sends the request could have written them. */
const FORWARDED = /^(?:x-forwarded-.*|forwarded|x-real-ip|true-client-ip|x-client-ip|cf-.*|cdn-loop)$/;

function endToEnd(from: Headers): Headers {
  const headers = new Headers(from);
  for (const name of (from.get("connection") ?? "").split(",")) if (/^[\w!#$%&'*+.^`|~-]+$/.test(name.trim())) headers.delete(name.trim());
  for (const name of HOP) headers.delete(name);
  return headers;
}

/**
 * The visitor's address, for Better Auth's rate limits and `session.ipAddress`: only the one that Cloudflare's edge
 * itself wrote on a request that came in through it (`request.cf`), and only to the `fetch` that the app gave. Over
 * the internet the header is Cloudflare's to write, so it is not sent at all.
 */
function visitor(request: Request, own: boolean): string | undefined {
  return own && (request as { cf?: unknown }).cf ? (request.headers.get("cf-connecting-ip") ?? undefined) : undefined;
}

/** How long a page waits for its token. */
const TOKEN_LIMIT_MS = 10_000;

/** Three parts of base64url: nothing in it can end a `<script>`. */
const JWT = /^[\w-]+\.[\w-]+\.[\w-]+$/;

export function emberAuthReactStart(options: EmberAuthReactStartOptions): EmberAuthReactStart {
  if (!options.url) throw new Error("emberAuthReactStart: `url` is not set: the address of Ember's Worker");
  const ember = new URL(options.url);
  if (!/^https?:$/.test(ember.protocol) || ember.username || ember.password || ember.pathname !== "/" || ember.search || ember.hash) {
    throw new Error("emberAuthReactStart: `url` is an address with no path, such as https://api.example.com");
  }
  const { origin } = ember;
  const basePath = `/${authBasePath(options.basePath).replace(/^\/+|\/+$/g, "")}`;
  // (As the URL parser reads it, or `handler` would compare with a path that never comes.)
  if (basePath === "/" || new URL(`${origin}${basePath}`).href !== `${origin}${basePath}` || /[?#]|\/\/|%2f|%5c/i.test(basePath)) {
    throw new Error("emberAuthReactStart: `basePath` is a path as in auth.config.ts, such as /api/auth");
  }
  const own = options.fetch;
  const send = (request: Request) => (own ? own(request) : fetch(request));

  async function askToken(request: Request): Promise<string | undefined> {
    const headers = new Headers({ accept: "application/json" });
    const cookie = request.headers.get("cookie");
    const authorization = request.headers.get("authorization");
    if (cookie) headers.set("cookie", cookie);
    if (authorization && /^bearer /i.test(authorization)) headers.set("authorization", authorization);
    else if (!cookie) return undefined;
    const ip = visitor(request, !!own);
    if (ip) headers.set("cf-connecting-ip", ip);
    let status = 0;
    let token: unknown;
    const limit = AbortSignal.timeout(TOKEN_LIMIT_MS);
    const signal = AbortSignal.any([request.signal, limit]);
    const ask = async () => {
      // `disableRefresh`: an extended session comes with a new cookie, which this answer cannot take to the browser.
      const answer = await send(new Request(`${origin}${basePath}/token?disableRefresh=true`, { headers, redirect: "manual", signal }));
      ({ status } = answer);
      if (status === 200) ({ token } = (await answer.json()) as { token?: unknown });
      else await answer.body?.cancel();
    };
    try {
      // (Raced: the app's `fetch` may not look at the signal.)
      await Promise.race([ask(), new Promise((_, stop) => (signal.aborted ? stop() : signal.addEventListener("abort", stop, { once: true })))]);
    } catch {
      if (limit.aborted) throw new Error(`emberAuthReactStart: ${basePath}/token did not answer within ${TOKEN_LIMIT_MS / 1000} s`);
      // (No `cause`: another library's message may hold what was sent.)
      if (signal.aborted || status !== 200) throw new Error(`emberAuthReactStart: no answer from ${basePath}/token`);
    }
    if (status === 401) return undefined;
    if (status !== 200) throw new Error(`emberAuthReactStart: ${basePath}/token answered ${status}`);
    if (typeof token !== "string" || !JWT.test(token)) throw new Error(`emberAuthReactStart: ${basePath}/token gave no token`);
    return token;
  }

  const me = {};
  return {
    async getToken() {
      const { getRequest } = await server();
      const request = getRequest();
      const state = of(request);
      const calls = (state.calls ??= new Map());
      let call = calls.get(me);
      if (!call) calls.set(me, (call = askToken(request)));
      const token = await call;
      if (token === undefined) return undefined;
      if (state.sent) mistake("emberAuthReactStart: getToken() was called after the page's headers were sent, too late to keep the page out of caches. Call it in `beforeLoad` or a loader");
      else if (!state.guarded) mistake("emberAuthReactStart: `keepTokenPrivate` is not among the app's request middleware, and without it a page with a visitor's token may be cached. In src/start.ts, put createMiddleware().server(keepTokenPrivate) first in the list you have. Without such a file yet: createStart(() => ({ requestMiddleware: [createMiddleware().server(keepTokenPrivate), createCsrfMiddleware({ filter: (c) => c.handlerType === \"serverFn\" })] })), since Start's own CSRF check is only there while the app has no src/start.ts");
      if (!state.sent) {
        state.token = true;
        await makePrivate();
      }
      return token;
    },

    async handler(request) {
      const url = new URL(request.url);
      const none = () => new Response(null, { status: 404 });
      // Read as the URL parser left it: no `..`, no backslash. An encoded slash or a double one names no endpoint.
      const { pathname, search } = url;
      if (!(pathname === basePath || pathname.startsWith(`${basePath}/`)) || /\/\/|%2f|%5c/i.test(pathname)) return none();
      const headers = endToEnd(request.headers);
      for (const name of [...headers.keys()]) if (FORWARDED.test(name)) headers.delete(name);
      const ip = visitor(request, !!own);
      if (ip) headers.set("cf-connecting-ip", ip);
      headers.set("accept-encoding", "identity");
      const out = new Request(`${origin}${pathname}${search}`, {
        method: request.method,
        headers,
        redirect: "manual",
        // The visitor who leaves ends the call.
        signal: request.signal,
        body: request.body,
        // (Of a body that is sent as it comes; not in the types.)
        ...(request.body && { duplex: "half" }),
      } as RequestInit);
      // Once more, on what is sent.
      const to = new URL(out.url);
      if (to.origin !== origin || to.pathname !== pathname) return none();
      let answer: Response;
      try {
        answer = await send(out);
      } catch {
        return Response.json({ code: "AUTH_UNAVAILABLE", message: "The auth server did not answer" }, { status: 502, headers: { "cache-control": "no-store" } });
      }
      const back = endToEnd(answer.headers);
      // `fetch` has decoded the body.
      back.delete("content-encoding");
      if (!back.has("cache-control")) back.set("cache-control", "private, no-store");
      return new Response(answer.body, { status: answer.status, statusText: answer.statusText, headers: back });
    },
  };
}
