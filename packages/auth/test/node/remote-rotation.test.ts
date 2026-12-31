/**
 * `remoteAuth` and a key that was just rotated in at the origin: its Worker answers `/jwks` from a copy of up to 60 s
 * (`publicJwks`), so a set that lacks the key says nothing yet of a token issued since. "Could not check" (503, the client
 * keeps the session and comes back), never invalid (401, it is signed out) (#428).
 */
import { exportJWK, generateKeyPair, SignJWT, type JWK } from "jose";
import { afterEach, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({ env: {} }));
const { remoteAuth } = await import("../../src/remote.ts");

const ORIGIN = "https://login.test";
async function key(kid: string) {
  const { publicKey, privateKey } = await generateKeyPair("EdDSA", { crv: "Ed25519" });
  const jwk: JWK = { ...(await exportJWK(publicKey)), kid, alg: "EdDSA" };
  const issue = () => {
    const iat = Math.floor(Date.now() / 1000);
    return new SignJWT({ sid: "s1", iat, exp: iat + 300, iss: ORIGIN }).setProtectedHeader({ alg: "EdDSA", kid }).setSubject("ana").sign(privateKey);
  };
  return { jwk, issue };
}
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it("a token of the new key is never invalid while the origin still answers its copy; one of a key that is gone is, after it", async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: 1_800_000_000_000 });
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  const [old, next, gone] = [await key("old"), await key("next"), await key("gone")];
  let published = [old.jwk];
  let copy = { at: -Infinity, keys: published };
  const fetch = vi.fn(async () => {
    if (Date.now() - copy.at > 60_000) copy = { at: Date.now(), keys: published };
    return Response.json({ keys: copy.keys });
  });
  const auth = remoteAuth({ from: ORIGIN, fetch: fetch as unknown as typeof globalThis.fetch });
  const outcome = async (token: string) => auth.verify(token).then((i) => i?.subject ?? null, (e: { code?: string }) => e.code);
  expect(await outcome(await old.issue())).toBe("ana");
  const lost = await gone.issue();
  published = [old.jwk, next.jwk];
  const seen: unknown[] = [];
  // A new token every 5 s, as clients renew theirs.
  for (let s = 0; s < 150; s += 5) {
    seen.push(await outcome(await next.issue()));
    vi.setSystemTime(Date.now() + 5_000);
  }
  expect(seen).not.toContain(null);
  expect(seen.slice(-10)).toEqual(Array(10).fill("ana"));
  expect(await outcome(lost)).toBeNull();
  // At most one question to the origin per cooldown (30 s).
  expect(fetch.mock.calls.length).toBeLessThanOrEqual(5);
});

it("a session token's exchange: the fetch of the keys that it needs is handed to the request's `waitUntil`", async () => {
  const k = await key("k");
  const fetch = async (url: string | URL | Request) => Response.json(String(url).includes("/token?") ? { token: await k.issue() } : { keys: [k.jwk] });
  const handed: Promise<unknown>[] = [];
  const auth = remoteAuth({ from: ORIGIN, fetch: fetch as unknown as typeof globalThis.fetch });
  expect((await auth.verify("a-session-token", { waitUntil: (p) => void handed.push(p) }))?.subject).toBe("ana");
  expect(handed).toHaveLength(1);
});
