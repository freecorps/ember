/**
 * Key operations at N Auth shards (#217 c6c, docs/design/auth-sharding.md §7.3, §15 row 12): `tierRotate` and
 * `tierJwks` over fake shards. Whole or thrown: a shard that fails, hangs past its bound, answers another shard's keys or
 * does not confirm an emergency fails the call (`AuthRemoteUnavailable`, naming it, with the lines of the shards that
 * answered), never a partial answer. No wall clock: a hanging shard is ended by the test's `deadline`, or by fake timers.
 */
import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { OrderedJwks, RotatedJwks } from "../../src/refresh/keys.ts";
import { ROTATE_CALL_MS, staticFingerprint, tierJwks, tierRotate, withStaticFingerprint, type RotatedShard } from "../../src/shards/keys.ts";

const N = 4;
/** Kids name their shard as tagged ids do (§7.1); here the shard is the kid's second character. */
const shardOfKid = (kid: unknown) => Number(String(kid)[1]);
const key = (shard: number, i: number) => ({ kid: `k${shard}-${i}`, kty: "OKP", crv: "Ed25519", x: "x" });
const rotated = (shard: number, o: Partial<RotatedJwks> = {}): RotatedJwks => ({ keys: [key(shard, 1), key(shard, 0)], order: "newest-first", wrappedUnder: 2, ...o });
const layout = { n: N };

afterEach(() => vi.useRealTimers());

describe("tierRotate (§7.3)", () => {
  it("every shard rotated: every shard's keys, shard by shard, without one order; the oldest generation; each shard's line", async () => {
    const r = await tierRotate(layout, async (k) => rotated(k, { wrappedUnder: k === 2 ? 1 : 2 }), { emergency: false, shardOfKid });
    expect(r.keys.map((k) => k.kid)).toEqual(["k0-1", "k0-0", "k1-1", "k1-0", "k2-1", "k2-0", "k3-1", "k3-0"]);
    expect(r.order).toBeUndefined();
    expect(r.wrappedUnder).toBe(1);
    expect(r.shards).toEqual([0, 1, 2, 3].map((shard) => ({ shard, wrappedUnder: shard === 2 ? 1 : 2, kids: [`k${shard}-1`, `k${shard}-0`], order: "newest-first" })));
    // A shard with no generation (an older auth package) leaves the tier's unknown; replayed only when every shard replayed.
    const older = await tierRotate(
      layout,
      async (k) => {
        if (k !== 3) return rotated(k, { replayed: true });
        const { wrappedUnder: _none, ...plain } = rotated(k);
        return plain;
      },
      { emergency: false, shardOfKid },
    );
    expect([older.wrappedUnder, older.replayed]).toEqual([undefined, undefined]);
    expect(older.shards![3]).toEqual({ shard: 3, wrappedUnder: null, kids: ["k3-1", "k3-0"], order: "newest-first" });
    expect((await tierRotate(layout, async (k) => rotated(k, { replayed: true }), { emergency: false, shardOfKid })).replayed).toBe(true);
  });

  it("a shard that fails, after the others rotated: thrown naming it, with the others' lines; never a partial answer", async () => {
    const asked: number[] = [];
    const err = await tierRotate(
      layout,
      async (k) => {
        asked.push(k);
        if (k === 2) throw new Error("test: Auth shard 2 is down");
        return rotated(k);
      },
      { emergency: false, shardOfKid },
    ).catch((e: unknown) => e);
    expect(asked.sort()).toEqual([0, 1, 2, 3]);
    expect(err).toMatchObject({ code: "AuthRemoteUnavailable", missingShards: [{ shard: 2, error: "test: Auth shard 2 is down" }], shards: [{ shard: 0 }, { shard: 1 }, { shard: 3 }] });
    expect((err as Error).message).toBe("AuthRemoteUnavailable: the key rotation needs every Auth shard, and shard 2 (test: Auth shard 2 is down) failed");
  });

  it("a shard that answers another shard's keys is misrouted: missing, never merged", async () => {
    const err = await tierRotate(layout, async (k) => rotated(k === 1 ? 3 : k), { emergency: false, shardOfKid }).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: "AuthRemoteUnavailable", missingShards: [{ shard: 1, error: "AuthMisrouted: Auth shard 1 answered key k3-1 of shard 3" }] });
    // Its own live key first, one foreign kid later in the set: every key is checked, not the first (m-2 on #419).
    const late = await tierRotate(layout, async (k) => rotated(k, k === 2 ? { keys: [key(2, 1), key(2, 0), key(0, 7)] } : {}), { emergency: false, shardOfKid }).catch((e: unknown) => e);
    expect(late).toMatchObject({ code: "AuthRemoteUnavailable", missingShards: [{ shard: 2, error: "AuthMisrouted: Auth shard 2 answered key k0-7 of shard 0" }] });
  });

  it("no shard at all (N = 0): no generation, never Infinity (Mira 4905686081)", async () => {
    const r = await tierRotate({ n: 0 }, async (k) => rotated(k), { emergency: false, shardOfKid });
    expect(r.wrappedUnder).toBeUndefined();
    expect("wrappedUnder" in r).toBe(false);
    expect(r.shards).toEqual([]);
  });

  it("a shard that hangs is missing once the bound passes: the test's deadline, or 10 s", async () => {
    let end!: () => void;
    const gate = new Promise<void>((r) => (end = r));
    const hanging = tierRotate({ n: N, deadline: (of) => (of === "keys" ? gate : undefined) }, (k) => (k === 1 ? new Promise<RotatedJwks>(() => {}) : Promise.resolve(rotated(k))), { emergency: false, shardOfKid });
    end();
    await expect(hanging).rejects.toMatchObject({ missingShards: [{ shard: 1, error: "Auth shard 1 did not answer in time" }] });
    // Without a test deadline: ROTATE_CALL_MS, on fake timers.
    vi.useFakeTimers();
    let settled = false;
    const slow = tierRotate(layout, (k) => (k === 0 ? new Promise<RotatedJwks>(() => {}) : Promise.resolve(rotated(k))), { emergency: false, shardOfKid }).catch((e: unknown) => e);
    void slow.then(() => (settled = true));
    await vi.advanceTimersByTimeAsync(ROTATE_CALL_MS - 1);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await slow).toMatchObject({ missingShards: [{ shard: 0 }] });
    expect(ROTATE_CALL_MS).toBe(10_000);
  });

  it("an emergency: confirmed only when every shard confirmed it, the deleted kids their union; one that did not fails it", async () => {
    const emergency = (k: number): RotatedJwks => rotated(k, { emergency: true, deletedKids: [`k${k}-0`, `k${k}-9`], keys: [key(k, 1)], grantKid: `g${k}` });
    const r = await tierRotate(layout, async (k) => emergency(k), { emergency: true, shardOfKid });
    expect(r).toMatchObject({ emergency: true, embeddedJwksStale: true, deletedKids: ["k0-0", "k0-9", "k1-0", "k1-9", "k2-0", "k2-9", "k3-0", "k3-9"] });
    expect(r.shards!.map((s) => [s.shard, s.deletedKids, s.grantKid])).toEqual([0, 1, 2, 3].map((k) => [k, [`k${k}-0`, `k${k}-9`], `g${k}`]));
    // Shard 3 ran a plain rotation (an older auth package ignores the option): the emergency is not confirmed.
    const err = await tierRotate(layout, async (k) => (k === 3 ? rotated(k) : emergency(k)), { emergency: true, shardOfKid }).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: "AuthRemoteUnavailable", missingShards: [{ shard: 3, error: "Auth shard 3 did not confirm the emergency (an older @freecorps/ember-auth)" }] });
    // The three that confirmed, with what they deleted; shard 3's line is the static set's (none here), never its answer.
    expect((err as { shards: RotatedShard[] }).shards.map((s) => [s.shard, s.deletedKids, s.static])).toEqual([...[0, 1, 2].map((k) => [k, [`k${k}-0`, `k${k}-9`], undefined]), [3, undefined, true]]);
    expect((err as Error).message).toMatch(/^AuthRemoteUnavailable: the emergency key rotation needs every Auth shard/);
    // `emergency: true` without a `deletedKids` array confirms nothing either (m-2 on #419).
    const noKids = await tierRotate(
      layout,
      async (k) => {
        if (k !== 1) return emergency(k);
        const { deletedKids: _none, ...rest } = emergency(k);
        return rest;
      },
      { emergency: true, shardOfKid },
    ).catch((e: unknown) => e);
    expect(noKids).toMatchObject({ code: "AuthRemoteUnavailable", missingShards: [{ shard: 1, error: "Auth shard 1 did not confirm the emergency (an older @freecorps/ember-auth)" }] });
  });

  it("a failed emergency's lines (M-1 on #419): each answering shard's public keys; a missing shard's from the static set, marked static", async () => {
    const emergency = (k: number): RotatedJwks => ({ keys: [key(k, 5)], order: "newest-first", wrappedUnder: 2, emergency: true, deletedKids: [`k${k}-0`, `k${k}-1`] });
    // The Worker's static set: every shard's two keys, shard 2's among them.
    const staticSet = { keys: [0, 1, 2, 3].flatMap((k) => [key(k, 1), key(k, 0)]) };
    const err = await tierRotate(layout, async (k) => (k === 2 ? Promise.reject(new Error("down")) : emergency(k)), { emergency: true, shardOfKid, staticJwks: () => staticSet }).catch((e: unknown) => e);
    const lines = (err as { shards: RotatedShard[] }).shards;
    expect(lines.map((l) => [l.shard, l.static === true, l.kids, (l.keys ?? []).map((x) => x.kid)])).toEqual([
      [0, false, ["k0-5"], ["k0-5"]],
      [1, false, ["k1-5"], ["k1-5"]],
      [2, true, ["k2-1", "k2-0"], ["k2-1", "k2-0"]],
      [3, false, ["k3-5"], ["k3-5"]],
    ]);
    expect(lines[2]).toMatchObject({ wrappedUnder: null });
    expect(lines[2]!.deletedKids).toBeUndefined();
    // No static set, or one that cannot be read: the missing shard's line is empty, the failure the same.
    for (const staticJwks of [() => null, () => { throw new Error("bad JSON"); }]) {
      const e2 = await tierRotate(layout, async (k) => (k === 2 ? Promise.reject(new Error("down")) : emergency(k)), { emergency: true, shardOfKid, staticJwks }).catch((e: unknown) => e);
      expect((e2 as { shards: RotatedShard[] }).shards[2]).toEqual({ shard: 2, wrappedUnder: null, kids: [], keys: [], static: true, staticJwks: null });
    }
    // The static line names the set it came from (B-1 on #419): SHA-256 of its kids, sorted, joined by "\n", as the CLI computes it.
    const kids = staticSet.keys.map((k) => k.kid);
    expect(lines[2]!.staticJwks).toBe(createHash("sha256").update([...kids].sort().join("\n")).digest("hex"));
    expect(lines[2]!.staticJwks).toBe(await staticFingerprint({ keys: [...staticSet.keys].reverse() }));
    expect(await staticFingerprint(null)).toBeNull();
    // A plain rotation's failure carries no keys: only an emergency rewrites EMBER_AUTH_JWKS from its lines.
    const plain = await tierRotate(layout, async (k) => (k === 2 ? Promise.reject(new Error("down")) : rotated(k)), { emergency: false, shardOfKid, staticJwks: () => staticSet }).catch((e: unknown) => e);
    expect((plain as { shards: RotatedShard[] }).shards.map((l) => [l.shard, "keys" in l])).toEqual([
      [0, false],
      [1, false],
      [3, false],
    ]);
  });
});

describe("a failed emergency's lines carry public members only (B-3 on #419)", () => {
  it("a private member in the static set or a shard's answer never leaves the Worker", async () => {
    const priv = { d: "D", p: "P", q: "Q", dp: "DP", dq: "DQ", qi: "QI", k: "K", oth: [{}] };
    const full = (shard: number, i: number) => ({ ...key(shard, i), alg: "EdDSA", use: "sig", key_ops: ["verify"], y: "y", n: "n", e: "e", ...priv });
    const staticSet = { keys: [full(2, 1), full(2, 0)] };
    const err = await tierRotate(layout, async (k) => (k === 2 ? Promise.reject(new Error("down")) : { keys: [full(k, 5)], order: "newest-first", wrappedUnder: 2, emergency: true, deletedKids: [`k${k}-0`] }), { emergency: true, shardOfKid, staticJwks: () => staticSet }).catch((e: unknown) => e);
    const lines = (err as { shards: RotatedShard[] }).shards;
    const members = lines.flatMap((l) => (l.keys ?? []).map((x) => Object.keys(x).sort()));
    expect(members).toHaveLength(5);
    for (const m of members) expect(m).toEqual(["alg", "crv", "e", "key_ops", "kid", "kty", "n", "use", "x", "y"]);
    expect(JSON.stringify(err)).not.toMatch(/"(d|p|q|dp|dq|qi|k|oth)":/);
    // Each key keeps its own member order (C-n3 on #419): a set without private members is passed on as answered.
    for (const l of lines) for (const k of l.keys ?? []) expect(Object.keys(k)).toEqual(["kid", "kty", "crv", "x", "alg", "use", "key_ops", "y", "n", "e"]);
  });

  it("the status at N > 1 carries the serving isolate's static set's fingerprint and its source, null without one (B-1, C-2 on #419)", async () => {
    const status = Promise.resolve({ grantKey: "ok", wrappedUnder: 2, shards: [] });
    const set = { keys: [key(0, 1), key(1, 1)] };
    const other = { keys: [key(2, 1)] };
    // EMBER_AUTH_JWKS: its fingerprint, source `env`.
    expect(await withStaticFingerprint(status, undefined, () => set)).toEqual({ grantKey: "ok", wrappedUnder: 2, shards: [], staticJwks: await staticFingerprint(set), staticSource: "env" });
    // The `jwks` option in code wins, whatever the secret holds: its fingerprint, source `settings` (C-2).
    expect(await withStaticFingerprint(status, other, () => set)).toEqual({ grantKey: "ok", wrappedUnder: 2, shards: [], staticJwks: await staticFingerprint(other), staticSource: "settings" });
    expect(await withStaticFingerprint(status, undefined, () => null)).toMatchObject({ staticJwks: null, staticSource: null });
    expect(await withStaticFingerprint(status, undefined, () => { throw new Error("bad JSON"); })).toMatchObject({ staticJwks: null, staticSource: null });
    // A malformed entry is skipped, never a failed status (C-n2): the fingerprint of the well-formed keys.
    const malformed = { keys: [null, 3, key(0, 1), "x", key(1, 1)] };
    expect((await withStaticFingerprint(status, undefined, () => malformed)).staticJwks).toBe(await staticFingerprint(set));
    expect((await withStaticFingerprint(status, undefined, () => ({ keys: [null] }))).staticJwks).toBe(await staticFingerprint({ keys: [] }));
  });
});

describe("tierJwks (§7.1, D-80)", () => {
  const set = (k: number): OrderedJwks => ({ keys: [key(k, 1), key(k, 0)], order: "newest-first" });
  it("every shard's set, shard by shard, with each one's line; a shard that fails or is misrouted fails the read", async () => {
    const all = await tierJwks(layout, async (k) => set(k), shardOfKid);
    expect(all.keys.map((k) => k.kid)).toEqual(["k0-1", "k0-0", "k1-1", "k1-0", "k2-1", "k2-0", "k3-1", "k3-0"]);
    expect(all.shards).toEqual([0, 1, 2, 3].map((shard) => ({ shard, kids: [`k${shard}-1`, `k${shard}-0`], order: "newest-first" })));
    expect(all.order).toBeUndefined();
    await expect(tierJwks(layout, async (k) => (k === 0 ? Promise.reject(new Error("down")) : set(k)), shardOfKid)).rejects.toMatchObject({ code: "AuthRemoteUnavailable", missingShards: [{ shard: 0, error: "down" }] });
    await expect(tierJwks(layout, async (k) => set(k === 2 ? 0 : k), shardOfKid)).rejects.toMatchObject({ missingShards: [{ shard: 2, error: "AuthMisrouted: Auth shard 2 answered key k0-1 of shard 0" }] });
  });
});
