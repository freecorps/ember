/**
 * #217 c1 (docs/design/auth-sharding.md §2.2, §3, §18 c1 row): tags, `shardOf`, the keyed `place`, the API-key
 * suffix and the request routing of `routing.ts`.
 */
import { describe, expect, it } from "vitest";
import {
  apiShard,
  apiKeyShardOf,
  apiKeySuffix,
  AUTH_BUCKETS,
  AUTH_ROUTES,
  authRouteOf,
  bucketOfApiKey,
  bucketOfTag,
  importPlaceKey,
  isAuthShardCount,
  isSessionTokenShape,
  keepHighBits,
  place,
  queryShard,
  randomAlnum,
  randomBucketOf,
  requestCredential,
  routeShard,
  shardOf,
  tag,
  taggedRandom,
  TAGGED_LENGTH,
} from "../../src/routing.ts";
import { refreshKnobsOf, shardLayoutOf, testShardsOf, withTestShards } from "../../src/shards/flag.ts";

const POWERS = [1, 2, 4, 8, 16, 32, 64];
const KEY_HEX = "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff";
/** A Better Auth `generateId(32)`: 32 alphanumerics, today's ids and tokens. */
const legacy = () => randomAlnum(32);

describe("tags (§2.2)", () => {
  it("round-trip every bucket: tag(v) + 29 random characters reads back v", () => {
    for (let v = 0; v < AUTH_BUCKETS; v++) {
      const id = taggedRandom(v);
      expect(id).toMatch(/^e[0-9a-z]{3}[A-Za-z0-9]{29}$/);
      expect(id.length).toBe(TAGGED_LENGTH);
      expect(id.slice(0, 4)).toBe(tag(v));
      expect(bucketOfTag(id)).toBe(v);
    }
    expect(tag(0)).toBe("e000");
    expect(tag(35)).toBe("e00z");
    expect(tag(4095)).toBe("e35r");
    expect(() => tag(4096)).toThrow(RangeError);
    expect(() => tag(-1)).toThrow(RangeError);
    expect(() => tag(1.5)).toThrow(RangeError);
  });

  it("shardOf: tagged values by their bucket mod N; legacy and malformed values to shard 0", () => {
    for (const n of POWERS) {
      for (const v of [0, 1, 7, 63, 64, 1000, 4095]) expect(shardOf(taggedRandom(v), n)).toBe(v % n);
      // Legacy: Better Auth's 32-character ids and tokens, UUIDs, serial ids.
      expect(shardOf(legacy(), n)).toBe(0);
      expect(shardOf(crypto.randomUUID(), n)).toBe(0);
      expect(shardOf("42", n)).toBe(0);
      // Malformed: the right length but no valid tag, a tag past the last bucket, upper case, not a string.
      const tail = randomAlnum(29);
      for (const bad of ["E001" + tail, "x001" + tail, "e0Z1" + tail, "e36s" + tail, "ezzz" + tail, "e-01" + tail, "e001" + tail + "x", "e001", "", undefined, null, 17]) {
        expect(bucketOfTag(bad)).toBeUndefined();
        expect(shardOf(bad, n)).toBe(0);
      }
    }
  });

  it("a legacy 32-character value never reads as tagged, whatever it starts with", () => {
    for (let i = 0; i < 2000; i++) expect(bucketOfTag("e" + randomAlnum(31))).toBeUndefined();
  });

  it("random alphanumerics are unbiased in alphabet and length", () => {
    const s = randomAlnum(62 * 400);
    expect(s).toMatch(/^[A-Za-z0-9]+$/);
    const counts = new Map<string, number>();
    for (const c of s) counts.set(c, (counts.get(c) ?? 0) + 1);
    expect(counts.size).toBe(62);
    for (const k of counts.values()) expect(k).toBeGreaterThan(250);
  });
});

describe("place and buckets (§2.2, B22)", () => {
  it("is keyed and deterministic: the same key and input give the same bucket, another key another mapping", async () => {
    const k1 = await importPlaceKey(KEY_HEX);
    const k2 = await importPlaceKey(new Uint8Array(32).fill(7));
    const inputs = Array.from({ length: 200 }, (_, i) => `email:user${i}@example.com`);
    const a = await Promise.all(inputs.map((x) => place(k1, x)));
    expect(await Promise.all(inputs.map((x) => place(k1, x)))).toEqual(a);
    const b = await Promise.all(inputs.map((x) => place(k2, x)));
    expect(a).not.toEqual(b);
    for (const v of [...a, ...b]) expect(v >= 0 && v < AUTH_BUCKETS && Number.isInteger(v)).toBe(true);
    // The same 32 bytes as hex and as base64url are the same key.
    const b64 = Buffer.from(KEY_HEX, "hex").toString("base64url");
    const k3 = await importPlaceKey(b64);
    expect(await Promise.all(inputs.map((x) => place(k3, x)))).toEqual(a);
    await expect(importPlaceKey("too-short")).rejects.toThrow(/32 bytes/);
  });

  it("place(·) mod N is consistent for every power of two ≤ 64: the tag routes where the key is placed, and 2N refines N", async () => {
    const k = await importPlaceKey(KEY_HEX);
    for (let i = 0; i < 500; i++) {
      const v = await place(k, `email:u${i}@x.test`);
      const id = taggedRandom(v);
      for (const n of POWERS) {
        expect(shardOf(id, n)).toBe(v % n);
        if (n < 64) expect((v % (2 * n)) % n).toBe(v % n);
        // A key placed on another shard X keeps its high bits and lands on X.
        for (const x of [0, n - 1, Math.floor(n / 2)]) {
          const kept = keepHighBits(v, x, n);
          expect(kept % n).toBe(x);
          expect(kept - (kept % n)).toBe(v - (v % n));
          expect(shardOf(taggedRandom(kept), n)).toBe(x);
        }
      }
    }
  });

  it("spreads keys over the shards", async () => {
    const k = await importPlaceKey(KEY_HEX);
    const per = new Array<number>(16).fill(0);
    for (let i = 0; i < 4000; i++) per[(await place(k, `email:${i}@spread.test`)) % 16]!++;
    for (const c of per) expect(c).toBeGreaterThan(150);
  });

  it("randomBucketOf(X, N) is a bucket of shard X", () => {
    for (const n of POWERS) for (let x = 0; x < n; x++) for (let i = 0; i < 20; i++) {
      const v = randomBucketOf(x, n);
      expect(v % n).toBe(x);
      expect(v >= 0 && v < AUTH_BUCKETS).toBe(true);
    }
  });

  it("isAuthShardCount: powers of two from 1 to 64", () => {
    for (const n of POWERS) expect(isAuthShardCount(n)).toBe(true);
    for (const n of [0, 3, 6, 128, -2, 2.5, Number.NaN, "4", undefined]) expect(isAuthShardCount(n)).toBe(false);
  });
});

describe("API-key suffix (§2.2, A16)", () => {
  it("round-trips, and a legacy key (no suffix) has no bucket", () => {
    for (const v of [0, 5, 4095]) {
      const key = `pre_${randomAlnum(40)}${apiKeySuffix(v)}`;
      expect(key.endsWith(`-${tag(v)}`)).toBe(true);
      expect(bucketOfApiKey(key)).toBe(v);
    }
    // The api-key plugin's default generator draws a-z and A-Z only (index.mjs:2398-2399): never a suffix.
    for (let i = 0; i < 200; i++) expect(bucketOfApiKey("ak_" + randomAlnum(64).replace(/[0-9]/g, "a"))).toBeUndefined();
    for (const bad of ["-e001", "abc-e36s", "abc-E001", "abc_e001", "abc-e0", 7, null]) expect(bucketOfApiKey(bad)).toBeUndefined();
  });
});

describe("request routing (§3.1 step 1b, step 6)", () => {
  const project = "acme";
  const n = 8;
  const t5 = taggedRandom(13); // 13 mod 8 = 5

  it("reads the bearer first, then the session cookie (either name), and ignores the signature", () => {
    const sig = "c2lnbmF0dXJl%3D";
    expect(requestCredential(new Headers({ authorization: `Bearer ${t5}.${sig}` }), project)).toEqual({ session: t5 });
    expect(requestCredential(new Headers({ cookie: `other=1; acme.session_token=${t5}.${sig}` }), project)).toEqual({ session: t5 });
    expect(requestCredential(new Headers({ cookie: `__Secure-acme.session_token=${encodeURIComponent(`${t5}.sig=`)}` }), project)).toEqual({ session: t5 });
    // Another project's cookie is not this one's.
    expect(requestCredential(new Headers({ cookie: `other.session_token=${t5}` }), project)).toEqual({});
    expect(requestCredential(new Headers({ authorization: `Bearer ${t5}`, cookie: `acme.session_token=${legacy()}` }), project)).toEqual({ session: t5 });
    expect(requestCredential(new Headers({ "x-api-key": "k-e00d" }), project, "x-api-key")).toEqual({ apiKey: "k-e00d" });
  });

  it("routes by the credential's tag, legacy and absent credentials to shard 0, and shard-0 routes to 0", () => {
    const at = (route: string, h: Record<string, string>) => routeShard({ route, headers: new Headers(h), project, n, apiKeyHeader: "x-api-key" });
    expect(at("/get-session", { cookie: `acme.session_token=${t5}.x` })).toBe(5);
    expect(at("/list-sessions/", { authorization: `Bearer ${t5}` })).toBe(5);
    expect(at("/get-session", { cookie: `acme.session_token=${legacy()}.x` })).toBe(0);
    expect(at("/sign-up/email", {})).toBe(0);
    expect(at("/jwks", { authorization: `Bearer ${t5}` })).toBe(0);
    expect(at("/api-key/verify", { "x-api-key": `ak_abc${apiKeySuffix(14)}` })).toBe(6);
    expect(at("/api-key/verify", { "x-api-key": "ak_legacy" })).toBe(0);
  });

  it("a keyed route goes to shard 0 whatever session tag it carries; only session routes follow the tag (review A F4, P3)", () => {
    const at = (route: string, h: Record<string, string>) => routeShard({ route, headers: new Headers(h), project, n, apiKeyHeader: "x-api-key" });
    const crafted = "e00" + "5" + "A".repeat(29); // an unverified tag naming shard 5
    expect(routeShard({ route: "/sign-up/email", headers: new Headers({ authorization: "Bearer e003" + "A".repeat(29) }), project: "acme", n: 4 })).toBe(0);
    for (const [route, rule] of Object.entries(AUTH_ROUTES)) {
      const expected = rule.by.includes("session") ? 5 : 0;
      expect(at(route, { authorization: `Bearer ${crafted}` }), route).toBe(expected);
      expect(at(route, { cookie: `acme.session_token=${crafted}.sig` }), route).toBe(expected);
      expect(at(route, { "x-api-key": `ak_abc${apiKeySuffix(13)}` }), route).toBe(expected);
    }
    // A path the table does not list routes by the credential (a session or a suffixed key, also as a bearer).
    expect(at("/api-key/list", { authorization: `Bearer ak_abc${apiKeySuffix(13)}` })).toBe(5);
  });

  it("routes a server-side api() call by its credential, else the first owner id it names (review A F1; c3a: two shards are served)", () => {
    const o = { n, project, apiKeyHeader: "x-api-key" };
    const t2 = taggedRandom(10); // shard 2
    expect(apiShard({}, o)).toBe(0);
    expect(apiShard({ body: { email: "a@b.c" } }, o)).toBe(0);
    expect(apiShard({ headers: [["authorization", `Bearer ${t5}`]] }, o)).toBe(5);
    expect(apiShard({ body: { userId: t2 } }, o)).toBe(2);
    expect(apiShard({ query: { organizationId: t2 } }, o)).toBe(2);
    expect(apiShard({ body: { sessionToken: `${t5}.sig` } }, o)).toBe(5);
    expect(apiShard({ headers: [["x-api-key", `ak_x${apiKeySuffix(10)}`]], body: { userId: t2 } }, o)).toBe(2);
    expect(apiShard({ headers: [["authorization", `Bearer ${t5}`]], body: { userId: t5 } }, o)).toBe(5);
    // Since c3a the credential's shard serves a call naming another shard's rows, reached through the router (§4.1).
    expect(apiShard({ headers: [["authorization", `Bearer ${t5}`]], body: { userId: t2 } }, o)).toBe(5);
    expect(apiShard({ headers: [["authorization", `Bearer ${t5}`]], body: { organizationId: t2 } }, o)).toBe(5);
    expect(apiShard({ body: { userId: t2, organizationId: legacy() } }, o)).toBe(2);
    expect(apiShard({ body: { organizationId: legacy() }, query: { userId: t2 } }, o)).toBe(0);
  });

  it("routes a session lookup by the sid, the token's tag or suffix, or the headers", () => {
    const o = { n, project, apiKeyHeader: "x-api-key" };
    expect(queryShard({ sessionId: t5 }, o)).toBe(5);
    expect(queryShard({ sessionId: legacy() }, o)).toBe(0);
    expect(queryShard({ token: `${t5}.sig` }, o)).toBe(5);
    expect(queryShard({ token: `ak_x${apiKeySuffix(9)}` }, o)).toBe(1);
    expect(queryShard({ headers: [["cookie", `acme.session_token=${t5}.s`]] }, o)).toBe(5);
    expect(queryShard({ headers: [] }, o)).toBe(0);
  });

  it("a bearer's lookup goes where the Auth DO's kind for it is answered: an API key by its suffix only, a session token by its tag (#424)", () => {
    const o = { n, project, apiKeyHeader: "x-api-key" };
    const keyShard = (t: string) => apiKeyShardOf({ headers: new Headers({ "x-api-key": t }), n, apiKeyHeader: "x-api-key" });
    // Tag and shape disagree: not session-shaped, so the DO reads an API key; its suffix (none: shard 0) decides.
    const mixed = "e005" + "a".repeat(28) + "-";
    for (const t of [mixed, "%65005" + "a".repeat(28) + "-", `${mixed}${apiKeySuffix(9)}`, `ak_x${apiKeySuffix(9)}`, "ak_legacy"]) {
      expect(isSessionTokenShape(t)).toBe(false);
      expect(queryShard({ token: t }, o)).toBe(keyShard(t));
    }
    // Session-shaped: a session token, by its tag (an untagged one, shard 0), even with a suffix after the signature.
    expect(queryShard({ token: `${t5}.sig` }, o)).toBe(5);
    expect(queryShard({ token: `${"a".repeat(32)}.x${apiKeySuffix(9)}` }, o)).toBe(0);
    // Without API keys every bearer is a session token.
    expect(queryShard({ token: `ak_x${apiKeySuffix(9)}` }, { n, project, apiKeyHeader: null })).toBe(0);
    expect(queryShard({ token: t5 }, { n, project, apiKeyHeader: null })).toBe(5);
  });

  it("the route table's skeleton: paths relative to basePath, each with at least one route key", () => {
    for (const [path, rule] of Object.entries(AUTH_ROUTES)) {
      expect(path.startsWith("/")).toBe(true);
      expect(rule.by.length).toBeGreaterThan(0);
    }
    expect(authRouteOf("/get-session/")).toBe(AUTH_ROUTES["/get-session"]);
    expect(authRouteOf("/toString")).toBeUndefined();
    expect(authRouteOf("/no-such-endpoint")).toBeUndefined();
  });
});

describe("the testShards flag", () => {
  it("is off without it, and at N = 1 installs nothing (§2.2)", () => {
    expect(shardLayoutOf({ project: "acme" })).toBeNull();
    expect(shardLayoutOf(withTestShards({ project: "acme" }, { shards: 1 }))).toBeNull();
    expect(shardLayoutOf(withTestShards({}, { shards: 4, placeKey: KEY_HEX, locationHint: "weur" }))).toEqual({ n: 4, placeKey: KEY_HEX, locationHint: "weur" });
    // The refresh waits, `stuckMs` included when set (#330), and the clock: at every N, N = 1 included; none without them.
    const clock = () => 42;
    expect(refreshKnobsOf(withTestShards({}, { shards: 4, placeKey: KEY_HEX, refreshWaits: { tierMs: 1, coldMs: 2 } }))).toEqual({ waits: { tierMs: 1, coldMs: 2 } });
    expect(refreshKnobsOf(withTestShards({}, { shards: 4, placeKey: KEY_HEX, refreshWaits: { tierMs: 1, coldMs: 2, stuckMs: 3 } }))).toEqual({ waits: { tierMs: 1, coldMs: 2, stuckMs: 3 } });
    expect(refreshKnobsOf(withTestShards({}, { shards: 1, refreshWaits: { tierMs: 1, coldMs: 2, stuckMs: 3 }, refreshNow: clock }))).toEqual({ waits: { tierMs: 1, coldMs: 2, stuckMs: 3 }, now: clock });
    expect(shardLayoutOf(withTestShards({}, { shards: 1, refreshWaits: { tierMs: 1, coldMs: 2 }, refreshNow: clock }))).toBeNull();
    expect(refreshKnobsOf(withTestShards({}, { shards: 4, placeKey: KEY_HEX }))).toEqual({});
    expect(refreshKnobsOf({ project: "acme" })).toEqual({});
    expect(refreshKnobsOf(withTestShards({}, { shards: 1, refreshWaits: { tierMs: 1, coldMs: 2, coloMs: 4 } }))).toEqual({ waits: { tierMs: 1, coldMs: 2, coloMs: 4 } });
    // One read of the flag gives both (what `emberAuth` and `emberAuthLazy` construct from).
    expect(testShardsOf(withTestShards({}, { shards: 4, placeKey: KEY_HEX, refreshWaits: { tierMs: 1, coldMs: 2 }, refreshNow: clock }))).toEqual({ layout: { n: 4, placeKey: KEY_HEX }, refreshKnobs: { waits: { tierMs: 1, coldMs: 2 }, now: clock } });
    expect(testShardsOf({ project: "acme" })).toEqual({ layout: null, refreshKnobs: {} });
  });

  it("refuses a malformed flag", () => {
    expect(() => shardLayoutOf(withTestShards({}, { shards: 3, placeKey: KEY_HEX }))).toThrow(/power of two/);
    expect(() => shardLayoutOf(withTestShards({}, { shards: 128, placeKey: KEY_HEX }))).toThrow(/power of two/);
    expect(() => shardLayoutOf(withTestShards({}, { shards: 4 }))).toThrow(/placeKey/);
    // `stuckMs`: a positive integer (a non-integer, 0 or a negative one would take every fetch as lost at once).
    for (const stuckMs of [0.5, 0, -1]) {
      expect(() => shardLayoutOf(withTestShards({}, { shards: 4, placeKey: KEY_HEX, refreshWaits: { tierMs: 1, coldMs: 2, stuckMs } }))).toThrow(/refreshWaits/);
      expect(() => refreshKnobsOf(withTestShards({}, { shards: 1, refreshWaits: { tierMs: 1, coldMs: 2, stuckMs } }))).toThrow(/refreshWaits/);
      expect(() => shardLayoutOf(withTestShards({}, { shards: 1, refreshWaits: { tierMs: 1, coldMs: 2, stuckMs } }))).toThrow(/refreshWaits/);
    }
    expect(() => refreshKnobsOf(withTestShards({}, { shards: 1, refreshWaits: { tierMs: 1, coldMs: 2, coloMs: 0.5 } }))).toThrow(/refreshWaits/);
    expect(() => refreshKnobsOf(withTestShards({}, { shards: 1, refreshNow: 42 as unknown as () => number }))).toThrow(/refreshNow/);
  });

  it("cannot come from a public option or a string key", () => {
    expect(shardLayoutOf({ testShards: { shards: 4, placeKey: KEY_HEX } })).toBeNull();
    expect(shardLayoutOf(JSON.parse(JSON.stringify(withTestShards({}, { shards: 4, placeKey: KEY_HEX }))) as object)).toBeNull();
  });
});
