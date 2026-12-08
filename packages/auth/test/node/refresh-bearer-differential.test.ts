/**
 * §2.3 check 1 against Better Auth itself: the token the Worker path takes from a request (`bearerToken`,
 * `src/refresh/wire.ts`) is the one whose session Better Auth's `/token` mints for, as the Auth DO runs it (Ember's
 * resolved options, bearer plugin, `strictSessionRequest`: no cookie cache). Request by request, with the bearer
 * plugin with and without `requireSignature`: a bearer the Worker takes names the session Better Auth uses; one it
 * leaves alone is decided by the cookies, as Better Auth decides it; one Better Auth's session read refuses after the
 * plugin replaced the cookie (a third dot-part) means no session at all. And a Worker answer sets no cookie.
 */
import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { bearer } from "better-auth/plugins";
import { decodeJwt } from "jose";
import { describe, expect, it } from "vitest";
import { defineAuth, resolveAuthConfig } from "../../src/define.ts";
import { resolveAuthOptions, strictSessionRequest } from "../../src/options.ts";
import { bearerToken } from "../../src/refresh/wire.ts";
import { FakeAuth, makePath, refresh, T0, TOKEN, tokenRequest } from "./refresh-fake-do.ts";

const ORIGIN = "https://app.test";
const SECRET = "differential-secret-differential-secret";

async function setup(requireSignature: boolean) {
  const config = defineAuth({ emailAndPassword: { enabled: true }, plugins: requireSignature ? [bearer({ requireSignature: true })] : [] });
  const resolved = resolveAuthOptions(resolveAuthConfig(config, {}), { project: "p" });
  const db: Record<string, Array<Record<string, unknown>>> = { user: [], session: [], account: [], verification: [], jwks: [] };
  const auth = betterAuth({ ...resolved, database: memoryAdapter(db), secret: SECRET, baseURL: ORIGIN, rateLimit: { enabled: false } });
  const signUp = async (email: string) => {
    const r = await auth.handler(
      new Request(`${ORIGIN}/api/auth/sign-up/email`, { method: "POST", headers: { "content-type": "application/json", origin: ORIGIN }, body: JSON.stringify({ email, password: "correct horse battery", name: email }) }),
    );
    expect(r.status).toBe(200);
    const cookies = r.headers.getSetCookie().map((c) => c.split(";")[0]!);
    // `__Secure-p.session_token` on an https origin.
    const session = cookies.find((c) => /^(__Secure-)?p\.session_token=/.test(c))!;
    const signed = decodeURIComponent(session.slice(session.indexOf("=") + 1));
    return { token: signed.slice(0, signed.lastIndexOf(".")), signed, cookie: cookies.join("; ") };
  };
  const a = await signUp("a@example.com");
  const b = await signUp("b@example.com");
  const sidOf = (token: string) => String(db.session!.find((s) => s.token === token)!.id);
  /**
   * The session Better Auth's `/token` mints for, as the Auth DO asks it; null: 401 (Better Auth's answer to a request
   * without a session). The DO's own call is `this.auth.handler(strictSessionRequest(request, basePath))` (its fetch
   * in `src/worker.ts`, under the plan store, which only scopes the plan): the same wrapper, the same request.
   */
  const minted = async (headers: Record<string, string>): Promise<string | null> => {
    const r = await auth.handler(strictSessionRequest(new Request(`${ORIGIN}/api/auth/token`, { headers }), "/api/auth"));
    if (r.status !== 200) return null;
    return String(decodeJwt(((await r.json()) as { token: string }).token).sid);
  };
  return { a, b, sidOf, minted, requireSignature };
}

describe("check 1 against Better Auth's bearer plugin (differential)", () => {
  for (const requireSignature of [false, true]) {
    it(`requireSignature: ${requireSignature}`, async () => {
      const { a, b, sidOf, minted } = await setup(requireSignature);
      const [tok, sig] = [a.token, a.signed.slice(a.token.length + 1)];
      const bearers: Record<string, string> = {
        raw: tok,
        signed: a.signed,
        "signed, URL-encoded": `${tok}.${encodeURIComponent(sig)}`,
        "signed, unpadded": `${tok}.${sig.replace(/=+$/, "")}`,
        "signed, base64url": `${tok}.${sig.replaceAll("+", "-").replaceAll("/", "_")}`,
        "two dots": `${a.signed}.extra`,
        "trailing dot": `${a.signed}.`,
        "wrong signature": `${tok}.${"A".repeat(43)}=`,
        "another token's signature": `${tok}.${b.signed.slice(b.token.length + 1)}`,
        "bad escape": `${tok}.%E0%A4%A`,
        empty: "",
      };
      const cookieSets: Record<string, string | null> = { "no cookie": null, "B's cookies": b.cookie };
      for (const [name, value] of Object.entries(bearers)) {
        for (const scheme of ["Bearer ", "bearer ", "Basic "]) {
          for (const [cname, cookie] of Object.entries(cookieSets)) {
            const headers: Record<string, string> = { authorization: `${scheme}${value}`, ...(cookie ? { cookie } : {}) };
            const label = `${scheme}${name}, ${cname}`;
            const worker = await bearerToken(new Request(`${ORIGIN}/api/auth/token`, { headers }), { secret: SECRET, requireSignature });
            const ba = await minted(headers);
            if (worker === "none") {
              // Left to the cookies: Better Auth decides exactly as without the header (a cookie request, b7).
              expect(ba, label).toBe(await minted(cookie ? { cookie } : {}));
            } else if (worker.token === null) {
              expect(ba, label).toBeNull();
            } else {
              expect(ba, label).toBe(sidOf(worker.token));
            }
          }
        }
      }
      // The session cookie alone is never a bearer request (no-token until b7).
      expect(await bearerToken(new Request(`${ORIGIN}/api/auth/token`, { headers: { cookie: b.cookie } }), { secret: SECRET, requireSignature })).toBe("none");
    });
  }

  it("a Worker answer to a bearer request that also carries session_data and session cookies sets no cookie", async () => {
    const clock = { t: T0 };
    const fake = await new FakeAuth(clock).init();
    const r = await makePath(fake, clock).send(
      tokenRequest({ grant: await fake.grant(TOKEN), headers: { cookie: "acme.session_token=other.sig; acme.session_data=eyJ4IjoxfQ" } }),
      {},
      undefined,
      undefined,
    );
    expect(r.status).toBe(200);
    expect(r.headers.get("set-auth-grant")).toMatch(/^eg1\./);
    expect(r.headers.getSetCookie()).toEqual([]);
    expect(fake.calls.handle).toBe(0);
    void refresh;
  });
});
