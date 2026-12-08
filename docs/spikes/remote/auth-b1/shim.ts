// Bench-only stand-in for `@freecorps/ember-auth/lazy` in the B1 bench app (docs/spikes/remote/auth-b1.md, #217).
// `scripts/auth-b1.ts` aliases the package entry to this file when it bundles the app, so nothing here ships in a
// package. It changes three things, and only these:
//
//   1. Slice (b) on: the settings carry the internal test flag (`withInternalRefreshForTests`, b5 is not merged), so the
//      Auth DO boots with the invalidation feed installed and serves the Worker-side refresh mode (D-b8): safe points,
//      feed triggers, grant issuance on `/token` and `/get-session`.
//   2. `/token` and `/get-session` reach the DO as b5's Worker sends them on its DO path (auth-refresh.md §2.2):
//      `handle(request, undefined, { refresh })`, `refresh: true` on `/token`. The DO then builds and MACs the grant and
//      runs the final check. The internal headers are stripped as b5's Worker strips them; `x-bench-grant: 1|0` says
//      whether a grant came back (b5 would move it to `set-auth-grant`). Every other auth route is today's path.
//   3. Bench routes under `/api/auth/_bench/`, behind the admin token: `seed` imports synthetic users through the Auth
//      DO's own `importAuthTables` RPC (Better Auth's adapter: the same rows and indexes a sign-up writes, the
//      profile-sync journal rows dropped as an import drops them), `lookup` runs `lookupSession` by session id (the Auth DO's
//      part of a `sensitive` check) and `status` answers `authStatus()`.
import { emberAuthLazy as realEmberAuthLazy } from "../../../../packages/auth/src/lazy.ts";
import { withInternalRefreshForTests } from "../../../../packages/auth/src/refresh/test-flag.ts";

export * from "../../../../packages/auth/src/lazy.ts";

const ALPHA = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
const enc = new TextEncoder();
const keys = new Map<string, Promise<CryptoKey>>();
const hmacKey = (secret: string) => {
  let k = keys.get(secret);
  if (!k) keys.set(secret, (k = crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"])));
  return k;
};
/**
 * The same derivation as `workers/authgen-b1.js` and `scripts/auth-b1.ts`: 32 alphanumerics from HMAC-SHA256(key,
 * label), then HMAC(key, label#1), …, taking only bytes below 248 (4 × 62), so every character is uniform.
 */
async function derive(secret: string, label: string): Promise<string> {
  let s = "";
  for (let c = 0; s.length < 32; c++) {
    const b = new Uint8Array(await crypto.subtle.sign("HMAC", await hmacKey(secret), enc.encode(c ? `${label}#${c}` : label)));
    for (const x of b) {
      if (x >= 248) continue;
      s += ALPHA[x % 62];
      if (s.length === 32) break;
    }
  }
  return s;
}

type Env = Record<string, unknown>;
type SeedBody = { run: string; key: string; from: number; count: number; hash: string; now: number };

const json = (body: unknown, status = 200) => Response.json(body, { status });

export const emberAuthLazy: typeof realEmberAuthLazy = (config, settings) => {
  const auth = realEmberAuthLazy(config, withInternalRefreshForTests(settings));
  const base = "/api/auth";

  async function bench(request: Request, env: Env, route: string): Promise<Response> {
    const admin = env.EMBER_ADMIN_TOKEN;
    if (typeof admin !== "string" || !admin || request.headers.get("x-bench-token") !== admin) return json({ error: "no" }, 401);
    const stub = auth.stub(env as never);
    if (route === "/_bench/status") return json(await stub.authStatus());
    // The Auth DO's part of a `sensitive` check, as the verifier asks it (`verify-core.ts`: by the JWT's sid).
    if (route === "/_bench/lookup") return json({ found: (await stub.lookupSession({ sessionId: request.headers.get("x-bench-sid") ?? "" })) !== null });
    if (route === "/_bench/seed" && request.method === "POST") {
      const b = (await request.json()) as SeedBody;
      if (!(b.count > 0 && b.count <= 5000 && b.from >= 0)) return json({ error: "bad range" }, 400);
      const user: Record<string, unknown>[] = [];
      const account: Record<string, unknown>[] = [];
      const session: Record<string, unknown>[] = [];
      for (let i = b.from; i < b.from + b.count; i++) {
        const [uid, aid, sid, token] = await Promise.all(["u", "a", "s", "t"].map((p) => derive(b.key, `${p}:${i}`)));
        user.push({ id: uid, name: `bench ${i}`, email: `bench-${b.run}-${i}@example.com`, emailVerified: false, image: null, createdAt: b.now, updatedAt: b.now });
        account.push({ id: aid, accountId: uid, providerId: "credential", userId: uid, password: b.hash, createdAt: b.now, updatedAt: b.now });
        // Better Auth's defaults: 7-day sessions, slid once a day (`updateAge`): no slide during the run.
        session.push({ id: sid, token, userId: uid, expiresAt: b.now + 7 * 86_400_000, createdAt: b.now, updatedAt: b.now, ipAddress: `198.18.${(i >> 8) & 255}.${i & 255}`, userAgent: "ember-bench-b1" });
      }
      const t0 = Date.now();
      const r = await stub.importAuthTables({ tables: { user, account, session } } as never);
      return json({ ...r, ms: Date.now() - t0 });
    }
    return json({ error: "not found" }, 404);
  }

  return {
    ...auth,
    async fetch(request: Request, env?: Env) {
      const path = new URL(request.url).pathname;
      if (!path.startsWith(`${base}/`)) return auth.fetch(request, env as never);
      const route = path.slice(base.length);
      if (route.startsWith("/_bench/")) return bench(request, env ?? {}, route);
      if (request.method === "GET" && (route === "/token" || route === "/get-session")) {
        const res = await auth.stub(env as never).handle(request, undefined, { refresh: route === "/token" });
        const headers = new Headers(res.headers);
        const grant = headers.has("x-ember-refresh");
        headers.delete("x-ember-refresh");
        headers.delete("x-ember-grant-reset");
        headers.set("x-bench-grant", grant ? "1" : "0");
        return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
      }
      return auth.fetch(request, env as never);
    },
  };
};
