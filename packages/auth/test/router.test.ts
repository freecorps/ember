/**
 * #217 c3a in workerd (docs/design/auth-sharding.md §6, §18 c3a row): Better Auth's adapter router on 4 real Auth
 * shards of `AUTH_SHARDS` (test/worker.ts, with Google as a social provider whose token endpoint is faked here).
 *
 * - an OAuth callback on X for a user whose home is H: every row it writes (the account's tokens, the session) lands on
 *   H, nothing on X, and the session cookie X hands out works wherever the Worker routes it;
 * - RB3-3: a user who signed up with email and password on H signs in with Google, the callback on X. The account is
 *   created on H (the user's home) and its key reserved by H at the account's directory shard D, a third shard; a
 *   second sign-in, its callback on yet another shard, finds the account through D.
 */
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import { importPlaceKey, place, taggedRandom } from "../src/routing.ts";
import { uncountedAuthStub } from "../src/stub.ts";
import type { RemoteOp } from "../src/shards/router.ts";
import type { AuthRpc } from "../src/worker.ts";
import { GOOGLE_APIS, google, interceptFetch } from "./plugins/fakes.ts";
import { ORIGIN, rnd, worker } from "./helpers.ts";
import { SHARDS_GOOGLE_CLIENT_ID, SHARDS_PLACE_KEY } from "./worker.ts";

const N = 4;
const bindings = env as unknown as Record<string, unknown>;
const stub = (k: number) => uncountedAuthStub<AuthRpc & DurableObjectStub>(bindings, "AUTH_SHARDS", "auth", { shard: k });
const sql = <T = Record<string, unknown>>(k: number, q: string, ...params: unknown[]): Promise<T[]> =>
  runInDurableObject(stub(k), (_i, state) => state.storage.sql.exec(q, ...params).toArray() as T[]);
const eventually = (check: () => Promise<void>) => vi.waitFor(check, { timeout: 5000, interval: 50 });

const dirOf = async (kind: string, key: string) => (await place(await importPlaceKey(SHARDS_PLACE_KEY), `${kind}:${key}`)) % N;
/**
 * The first of `make(0)`, `make(1)`, … whose directory shard for `kind` is `d`: deterministic (the place key is fixed),
 * and bounded, so a changed key, N or `place` fails here instead of hanging the run.
 */
async function drawAt(kind: string, d: number, make: (i: number) => string, key = (v: string) => v): Promise<string> {
  for (let i = 0; i < 256; i++) {
    const v = make(i);
    if ((await dirOf(kind, key(v))) === d) return v;
  }
  throw new Error(`router.test: no ${kind} among 256 candidates has its directory shard at ${d} (check SHARDS_PLACE_KEY and N)`);
}
const accountKey = (sub: string) => `google\u001f${sub}`;

// Google's token endpoint: a code stands for the identity the test gave it.
const codes = new Map<string, { sub: string; email: string; name: string }>();
interceptFetch("https://oauth2.googleapis.com", async (request) => {
  const code = new URLSearchParams(await request.text()).get("code") ?? "";
  const who = codes.get(code);
  if (!who) return Response.json({ error: "invalid_grant" }, { status: 400 });
  const idToken = await google.idToken({ aud: SHARDS_GOOGLE_CLIENT_ID, ...who });
  return Response.json({ access_token: `at-${rnd()}`, token_type: "Bearer", expires_in: 3600, id_token: idToken, scope: "openid email profile" });
});
interceptFetch(GOOGLE_APIS, (r) => google.handle(r));

/** A browser whose requests reach shard `k` directly (as the Worker routes them there), with its own cookie jar. */
class Browser {
  jar = new Map<string, string>();
  async req(k: number, path: string, body?: unknown) {
    const headers = new Headers({ origin: ORIGIN, "x-ember-auth-shard": String(k) });
    if (this.jar.size) headers.set("cookie", [...this.jar].map(([n, v]) => `${n}=${v}`).join("; "));
    if (body !== undefined) headers.set("content-type", "application/json");
    const res = await stub(k).handle(new Request(`${ORIGIN}${path}`, { method: body !== undefined ? "POST" : "GET", headers, body: body !== undefined ? JSON.stringify(body) : null, redirect: "manual" }));
    for (const sc of res.headers.getSetCookie()) {
      const [pair = "", ...attrs] = sc.split(";");
      const i = pair.indexOf("=");
      const name = pair.slice(0, i).trim();
      const value = pair.slice(i + 1).trim();
      if (value === "" || attrs.some((a) => /max-age=0/i.test(a.trim()))) this.jar.delete(name);
      else this.jar.set(name, value);
    }
    return res;
  }
  /** A Google sign-in started on shard `start`, Google's redirect landing on shard `callback`. */
  async google(start: number, callback: number, who: { sub: string; email: string; name: string }) {
    const begun = await this.req(start, "/api/auth/sign-in/social", { provider: "google", callbackURL: "/done" });
    expect(begun.status).toBe(200);
    const state = new URL(((await begun.json()) as { url: string }).url).searchParams.get("state")!;
    const code = `code-${rnd()}`;
    codes.set(code, who);
    return this.req(callback, `/api/auth/callback/google?code=${code}&state=${encodeURIComponent(state)}`);
  }
  /** The session as the Worker sees it: routed by the credential's tag, whatever shard handed it out. */
  async session() {
    const res = await worker.fetch(`${ORIGIN}/api/auth/get-session`, {
      headers: { origin: ORIGIN, "x-auth": "shards", cookie: [...this.jar].map(([n, v]) => `${n}=${v}`).join("; ") },
    });
    return (await res.json()) as { user: { id: string; email: string } } | null;
  }
}

const count = async (k: number, table: string, where: string, ...params: unknown[]) =>
  (await sql<{ n: number }>(k, `SELECT COUNT(*) AS "n" FROM "${table}" WHERE ${where}`, ...params))[0]!.n;

describe("the adapter router on 4 Auth shards (#217 c3a)", () => {
  it("an OAuth callback on X for a user on H writes on H only", async () => {
    const H = 1;
    const X = 2;
    // A Google user created on H: its email and account keys are reserved by H's own transaction (D = H for both).
    const email = await drawAt("email", H, (i) => `oauth-${i}@router.test`);
    const sub = await drawAt("account", H, (i) => `g-oauth-${i}`, accountKey);
    const who = { sub, email, name: "OAuth" };
    const first = new Browser();
    expect((await first.google(H, H, who)).status).toBe(302);
    const [user] = await sql<{ id: string }>(H, `SELECT "id" FROM "user" WHERE "email" = ?`, email);
    expect(user).toBeDefined();

    const second = new Browser();
    const res = await second.google(X, X, who);
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/done");
    // Two sessions, both on H; X has no row of this user (its sign-in state, a verification row, is X's own).
    expect(await count(H, "session", `"userId" = ?`, user!.id)).toBe(2);
    for (const t of ["user", "account"]) expect(await count(X, t, t === "user" ? `"id" = ?` : `"userId" = ?`, user!.id)).toBe(0);
    expect(await count(X, "session", `"userId" = ?`, user!.id)).toBe(0);
    expect(await count(H, "account", `"userId" = ? AND "providerId" = 'google'`, user!.id)).toBe(1);
    expect((await second.session())?.user).toMatchObject({ id: user!.id, email });
  });

  it("RB3-3: an email-and-password user on H signs in with Google on X; the account is created on H, its key reserved by H", async () => {
    const H = 1;
    const X = 2;
    const D = 3;
    const email = "rb33@router.test";
    const sub = await drawAt("account", D, (i) => `g-rb33-${i}`, accountKey);
    const signUp = await new Browser().req(H, "/api/auth/sign-up/email", { email, password: "password-123456", name: "RB" });
    expect(signUp.status).toBe(200);
    const { user } = (await signUp.json()) as { user: { id: string } };
    // Implicit linking needs a verified local email (`requireLocalEmailVerified`).
    await sql(H, `UPDATE "user" SET "emailVerified" = 1 WHERE "id" = ?`, user.id);

    const b = new Browser();
    expect((await b.google(X, X, { sub, email, name: "RB" })).status).toBe(302);
    const accounts = await sql<{ id: string; userId: string }>(H, `SELECT "id", "userId" FROM "account" WHERE "providerId" = 'google' AND "accountId" = ?`, sub);
    expect(accounts).toEqual([{ id: expect.any(String), userId: user.id }]);
    for (const k of [0, X, D]) expect(await count(k, "account", `"accountId" = ?`, sub)).toBe(0);
    // The binding on H (§5.1), and D's entry naming H as home and the account row as owner once confirmed.
    expect(await count(H, "_ember_auth_bindings", `"kind" = 'account' AND "key" = ?`, accountKey(sub))).toBe(1);
    await eventually(async () =>
      expect((await sql(D, `SELECT "home", "owner", "state" FROM "_ember_auth_dir" WHERE "kind" = 'account' AND "key" = ?`, accountKey(sub)))[0]).toEqual({
        home: H,
        owner: accounts[0]!.id,
        state: 2,
      }),
    );
    expect((await b.session())?.user.id).toBe(user.id);

    // A second sign-in, its callback on shard 0: D's entry leads to H, which serves the account and its user.
    const again = new Browser();
    expect((await again.google(0, 0, { sub, email, name: "RB" })).status).toBe(302);
    expect(await count(H, "account", `"accountId" = ?`, sub)).toBe(1);
    expect(await count(H, "session", `"userId" = ?`, user.id)).toBe(3);
    expect(await count(0, "session", `"userId" = ?`, user.id)).toBe(0);
    expect((await again.session())?.user.id).toBe(user.id);
  });

  it("Auth.remote answers errors as data: an operation that throws on its shard, and one routed to the wrong shard", async () => {
    const byId = (model: string, id: string): RemoteOp => ({ op: "findOne", args: { model, modelKey: "user", where: [{ field: "id", value: id, operator: "eq", connector: "AND" }] } });
    // Routes to shard 1 (the id's tag) and throws there: the inner adapter has no such table.
    expect(await stub(1).remote(byId("no_such_table", taggedRandom(1)))).toEqual({ ok: false, error: { kind: "error", message: expect.stringContaining("no_such_table") } });
    // Routes to shard 2, sent to shard 1: refused there, as data.
    expect(await stub(1).remote(byId("user", taggedRandom(2)))).toEqual({
      ok: false,
      error: { kind: "ember", code: "AuthNotRoutable", message: expect.stringContaining("reached Auth shard 1: its id names shard 2") },
    });
  });
});
