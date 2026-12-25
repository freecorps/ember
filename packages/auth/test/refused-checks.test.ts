/** #674: `remoteAuth` stops asking its origin about the session tokens of an address of which it refused many. */
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { countedAddress, REFUSED_PER_MINUTE, RefusedChecks } from "../src/refused-checks.ts";
import { remoteAuth, type SsoSettings } from "../src/remote.ts";

const HERE = "https://origin.test";
const A = "203.0.113.7";
const HELD = { name: "AuthUnavailable", status: 429 };
let logged: string[] = [];
beforeEach(() => {
  logged = [];
  vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => void logged.push(a.join(" ")));
  vi.useFakeTimers({ toFake: ["Date"], now: 1_800_000_000_000 });
});
afterEach(() => void (vi.useRealTimers(), vi.restoreAllMocks()));

/** An origin with sessions and no JWTs of its own: it takes the tokens `good…`, refuses the others, and says `status` while that is set. */
function world(o: Partial<SsoSettings> = {}) {
  const s = { asked: 0, status: 0, good: (token: string) => token.startsWith("good") };
  const auth = remoteAuth({
    from: HERE,
    fetch: (async (input: RequestInfo | URL, init: RequestInit = {}) => {
      if (!String(input).includes("/get-session")) return new Response(null, { status: 404 });
      s.asked++;
      if (s.status) return new Response(null, { status: s.status });
      const token = new Headers(init.headers).get("authorization")!.slice(7);
      return s.good(token) ? Response.json({ session: { id: "s1", expiresAt: new Date(Date.now() + 86_400_000).toISOString() }, user: { id: "u1", emailVerified: true } }) : Response.json(null);
    }) as typeof fetch,
    ...o,
  });
  let n = 0;
  return Object.assign(s, {
    auth,
    /** `count` tokens that the origin refuses, from `client`. */
    async refused(count: number, client: string | undefined) {
      for (let i = 0; i < count; i++) expect(await auth.verify(`bad${n++}`, client === undefined ? {} : { client })).toBeNull();
    },
  });
}

it("the 121st refused token of an address within a minute is not asked about: 429 until the minute is over; other addresses are", async () => {
  const w = world();
  await w.refused(REFUSED_PER_MINUTE, A);
  expect(REFUSED_PER_MINUTE).toBe(120);
  vi.advanceTimersByTime(20_000);
  const { asked } = w;
  for (let i = 0; i < 3; i++) await expect(w.auth.verify(`more${i}`, { client: A })).rejects.toMatchObject({ ...HELD, retryAfter: 40 });
  await expect(w.auth.verify("good", { client: A, sensitive: true })).rejects.toMatchObject(HELD);
  expect(w.asked).toBe(asked);
  // Once, without the address nor a token.
  expect(logged).toHaveLength(1);
  expect(logged[0]).toContain("auth.refusedChecksPerMinute");
  expect(logged[0]).not.toMatch(/203\.0|more0/);
  await w.refused(1, "203.0.113.8");
  expect(await w.auth.verify("good", { client: "203.0.113.8" })).toMatchObject({ subject: "u1" });
  vi.advanceTimersByTime(40_000);
  expect(await w.auth.verify("good2", { client: A })).toMatchObject({ subject: "u1" });
  await w.refused(REFUSED_PER_MINUTE, A);
  await expect(w.auth.verify("more", { client: A })).rejects.toMatchObject({ ...HELD, retryAfter: 60 });
});

it("a check that could not be made does not count", async () => {
  const w = world({ refusedChecksPerMinute: 3 });
  w.status = 503;
  for (let i = 0; i < 10; i++) await expect(w.auth.verify(`t${i}`, { client: A })).rejects.toMatchObject({ code: "AuthUnavailable" });
  w.status = 0;
  await w.refused(3, A);
  await expect(w.auth.verify("t", { client: A })).rejects.toMatchObject(HELD);
});

it("a token that was good here a moment ago is not held back, until the origin refuses it or ten minutes are over", async () => {
  const w = world({ refusedChecksPerMinute: 3 });
  for (const t of ["good1", "good2"]) expect(await w.auth.verify(t, {})).not.toBeNull();
  await w.refused(3, A);
  expect(await w.auth.verify("good1", { client: A })).toMatchObject({ subject: "u1" });
  // Its session ended: told so once, and then it is as any other.
  w.good = (t) => t === "good2";
  expect(await w.auth.verify("good1", { client: A })).toBeNull();
  await expect(w.auth.verify("good1", { client: A })).rejects.toMatchObject(HELD);
  vi.advanceTimersByTime(10 * 60_000);
  await w.refused(3, A);
  await expect(w.auth.verify("good2", { client: A })).rejects.toMatchObject(HELD);
});

it("what asks the origin nothing, or what the shard asks on its own, is neither held back nor counted", async () => {
  const pair = await generateKeyPair("EdDSA", { crv: "Ed25519" });
  const w = world({ refusedChecksPerMinute: 3, jwks: { keys: [{ ...(await exportJWK(pair.publicKey)), kid: "k1", alg: "EdDSA" }] }, sessionsWithoutClaims: true });
  const mint = (iss: string) => new SignJWT({}).setProtectedHeader({ alg: "EdDSA", kid: "k1" }).setSubject("u2").setIssuer(iss).setIssuedAt().setExpirationTime("5m").sign(pair.privateKey);
  const forged = await mint("https://other.test");
  for (let i = 0; i < 10; i++) {
    expect(await w.auth.verify(forged, { client: A })).toBeNull();
    expect(await w.auth.verify("not a token", { client: A })).toBeNull();
    expect(await w.auth.verify("bad", { client: A, renewal: { subject: "u1", used: true } })).toBeNull();
  }
  await w.refused(3, A);
  await expect(w.auth.verify("t", { client: A })).rejects.toMatchObject(HELD);
  expect(await w.auth.verify(await mint(HERE), { client: A })).toMatchObject({ subject: "u2" });
  expect(await w.auth.verify("good", { client: A, renewal: { subject: "u1", used: false } })).toMatchObject({ subject: "u1" });
});

it("a refusal counts on every way to it: of a `sensitive` call, and of an origin that has JWTs and no `/token`", async () => {
  const w = world({ refusedChecksPerMinute: 3 });
  for (let i = 0; i < 3; i++) expect(await w.auth.verify(`bad${i}`, { client: A, sensitive: true })).toBeNull();
  await expect(w.auth.verify("bad", { client: A, sensitive: true })).rejects.toMatchObject(HELD);
  const pair = await generateKeyPair("EdDSA", { crv: "Ed25519" });
  const jwts = world({ refusedChecksPerMinute: 3, jwks: { keys: [{ ...(await exportJWK(pair.publicKey)), kid: "k1", alg: "EdDSA" }] } });
  await jwts.refused(3, A);
  await expect(jwts.auth.verify("bad", { client: A })).rejects.toMatchObject(HELD);
  expect(jwts.asked).toBe(0);
});

it("a renewal that finds the token good keeps it known", async () => {
  const w = world({ refusedChecksPerMinute: 3 });
  expect(await w.auth.verify("good", { client: A })).not.toBeNull();
  vi.advanceTimersByTime(9 * 60_000);
  expect(await w.auth.verify("good", { client: A, renewal: { subject: "u1", used: false } })).not.toBeNull();
  vi.advanceTimersByTime(9 * 60_000);
  await w.refused(3, A);
  expect(await w.auth.verify("good", { client: A })).not.toBeNull();
  await expect(w.auth.verify("good2", { client: A })).rejects.toMatchObject(HELD);
});

it("no address known, or the one that all Workers share: no limit, not one count for everybody", async () => {
  const w = world({ refusedChecksPerMinute: 3 });
  for (const client of [undefined, "", "unknown", "2a06:98c0:3600::103", "x".repeat(500)]) await w.refused(10, client);
});

it("the setting: a number of its own, or none at all", async () => {
  const off = world({ refusedChecksPerMinute: false });
  await off.refused(REFUSED_PER_MINUTE + 10, A);
  const one = world({ refusedChecksPerMinute: 1 });
  await one.refused(1, A);
  await expect(one.auth.verify("t", { client: A })).rejects.toMatchObject(HELD);
});

describe("what is counted", () => {
  it("an IPv4 address, also one inside IPv6; of IPv6 the /64", () => {
    expect(countedAddress(A)).toBe(A);
    expect(countedAddress(`::ffff:${A}`)).toBe(A);
    const net = countedAddress("2001:db8:1:2::1")!;
    expect(countedAddress("2001:DB8:1:2:ffff:ffff:ffff:ffff")).toBe(net);
    expect(countedAddress("2001:0db8:0001:0002::")).toBe(net);
    expect(countedAddress("2001:db8:1:3::1")).not.toBe(net);
    for (const no of [null, undefined, "", "unix:", "1.2.3", `${A}, ${A}`]) expect(countedAddress(no), String(no)).toBeNull();
  });

  it("the memory of it is bounded: the oldest goes", () => {
    let now = 0;
    const c = new RefusedChecks(1, () => now);
    for (let i = 0; i < 25_000; i++) {
      now++;
      c.refused(`a${i}`, "t");
      c.valid(`t${i}`);
    }
    expect(c.size).toEqual({ addresses: 10_000, known: 10_000 });
    expect(() => c.admit("a24999", "t")).toThrow();
    expect(() => c.admit("a24999", "t24999")).not.toThrow();
    expect(() => c.admit("a0", "t")).not.toThrow();
  });
});
