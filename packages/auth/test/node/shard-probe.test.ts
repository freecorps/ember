/**
 * #217 c4a (docs/design/auth-sharding.md §3.1 step 5, §18 c4a row): the probe's ownership check against real Better
 * Auth (memory adapter), with `verification.storeIdentifier` plain, hashed and a custom hasher, and the plugins'
 * `storeToken` plain, hashed and custom: the identifier is the one the endpoint wrote, and the probe never consumes it.
 */
import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { magicLink, oneTimeToken } from "better-auth/plugins";
import { describe, expect, it } from "vitest";
import { ownsVerification, probeIdentifier } from "../../src/shards/probe.ts";

type StoreIdentifier = "plain" | "hashed" | { hash: (v: string) => Promise<string> };
type StoreToken = "plain" | "hashed" | { type: "custom-hasher"; hash: (v: string) => Promise<string> };
const custom = async (v: string) => `custom:${[...v].reverse().join("")}`;

async function world(storeIdentifier: StoreIdentifier, storeToken: StoreToken) {
  const db: Record<string, Record<string, unknown>[]> = { user: [], session: [], account: [], verification: [] };
  const mail: Record<string, string> = {};
  const auth = betterAuth({
    database: memoryAdapter(db),
    secret: "x".repeat(40),
    baseURL: "https://app.test",
    verification: { storeIdentifier },
    emailAndPassword: { enabled: true, sendResetPassword: async ({ token }) => void (mail.reset = token) },
    plugins: [magicLink({ storeToken, sendMagicLink: async ({ token }) => void (mail.magic = token) }), oneTimeToken({ storeToken })],
  });
  const ctx = await auth.$context;
  const signedUp = await auth.api.signUpEmail({ body: { email: "p@probe.test", password: "password-123456", name: "P" }, returnHeaders: true });
  const cookie = signedUp.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
  await auth.api.requestPasswordReset({ body: { email: "p@probe.test", redirectTo: "/r" } });
  await auth.api.signInMagicLink({ body: { email: "p@probe.test" }, headers: new Headers() });
  const ott = await auth.api.generateOneTimeToken({ headers: new Headers({ cookie }) });
  const owns = (kind: Parameters<typeof ownsVerification>[2], token: string) => ownsVerification(ctx as never, ctx.options.plugins ?? [], kind, token);
  return { db, mail, ott: ott.token, owns };
}

const IDENTIFIERS: Array<[string, StoreIdentifier]> = [["plain", "plain"], ["hashed", "hashed"], ["custom", { hash: custom }]];
const TOKENS: Array<[string, StoreToken]> = [["plain", "plain"], ["hashed", "hashed"], ["custom", { type: "custom-hasher", hash: custom }]];

describe("the probe finds the row the endpoint wrote (§3.1 step 5)", () => {
  for (const [iname, storeIdentifier] of IDENTIFIERS) {
    for (const [tname, storeToken] of TOKENS) {
      it(`storeIdentifier ${iname}, storeToken ${tname}`, async () => {
        const w = await world(storeIdentifier, storeToken);
        const before = w.db.verification!.length;
        expect(await w.owns("reset", w.mail.reset!)).toBe(true);
        expect(await w.owns("magicLink", w.mail.magic!)).toBe(true);
        expect(await w.owns("oneTimeToken", w.ott)).toBe(true);
        for (const kind of ["reset", "magicLink", "oneTimeToken"] as const) expect(await w.owns(kind, "not-a-token")).toBe(false);
        // Another kind's token is not this kind's.
        expect(await w.owns("magicLink", w.mail.reset!)).toBe(false);
        // A probe reads: the rows are all still there.
        expect(w.db.verification!.length).toBe(before);
      });
    }
  }

  it("an expired row is not owned", async () => {
    const w = await world("plain", "plain");
    for (const row of w.db.verification!) row.expiresAt = new Date(Date.now() - 1000);
    expect(await w.owns("reset", w.mail.reset!)).toBe(false);
  });

  it("the identifiers of Better Auth 1.7.28", async () => {
    expect(await probeIdentifier([], "reset", "t")).toBe("reset-password:t");
    expect(await probeIdentifier([], "deleteUser", "t")).toBe("delete-account-t");
    expect(await probeIdentifier([], "state", "s")).toBe("auth-state:s");
    expect(await probeIdentifier([], "expo", "s")).toBe("auth-state:s");
    expect(await probeIdentifier([], "siwe", "n")).toBe("siwe:n");
    expect(await probeIdentifier([{ id: "magic-link", options: { storeToken: "hashed" } }], "magicLink", "abc")).toBe("magic-link:ungWv48Bz-pBQUDeXa4iI7ADYaOWF3qctBD_YfIAFa0");
  });
});
