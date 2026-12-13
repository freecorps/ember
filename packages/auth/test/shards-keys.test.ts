/**
 * #217 c6c in workerd (docs/design/auth-sharding.md §7.1, §7.3, §15 row 12): key operations at 4 real Auth shards of
 * `AUTH_SHARDS`, from both entry points. A rotation (plain, once, emergency) and the JWKS read run on every shard, and
 * the answer is whole or thrown: a shard that fails before or after it rotated, or that does not confirm an emergency,
 * fails the call (`AuthRemoteUnavailable`, naming it, with the other shards' lines), never a partial answer read as done.
 * A re-run with the same rotation id replays the shards that rotated and rotates the one that did not: one key per shard
 * per id. c6a's refusal (`AuthNotRoutable`) is gone. Failures come from `SHARDS_ROTATE`/`SHARDS_DOWN` (test/worker.ts).
 */
import { env } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import type { RotatedKeys } from "../src/refresh/emergency.ts";
import { shardOf } from "../src/routing.ts";
import type { RotatedShard } from "../src/shards/keys.ts";
import { authStub } from "../src/stub.ts";
import type { AuthRpc } from "../src/worker.ts";
import { rnd } from "./helpers.ts";
import { shardsAuth, shardsLazy, SHARDS_DOWN, SHARDS_ROTATE } from "./worker.ts";

const N = 4;
const e = env as never;
const bindings = env as unknown as Record<string, unknown>;
const shardStub = (k: number) => authStub<AuthRpc>(bindings, "AUTH_SHARDS", "auth", { shard: k });
const ENTRY = [
  ["full", shardsAuth],
  ["lazy", shardsLazy],
] as const;

/** Every shard's kids, read from the shard itself. */
const kidsOf = async () => Promise.all([0, 1, 2, 3].map(async (k) => (await shardStub(k).getJwks()).keys.map((key) => String(key.kid))));
/** The kids each shard gained since `before`. */
const gained = async (before: string[][]) => (await kidsOf()).map((kids, k) => kids.filter((kid) => !before[k]!.includes(kid)));
const linesOf = (r: { shards?: RotatedShard[] | Array<{ shard: number }> }) => (r.shards ?? []).map((s) => s.shard);

afterEach(() => {
  SHARDS_ROTATE.clear();
  SHARDS_DOWN.getJwks.clear();
});

describe("key operations at N = 4 (§7.3)", () => {
  for (const [name, auth] of ENTRY) {
    it(`${name}: a rotation runs on every shard: each shard's line names only its own keys, the keys their union, the oldest generation; the same id replays`, async () => {
      const before = await kidsOf();
      const id = `r-${rnd()}`;
      const r = (await auth.rotateKeysOnce(e, id)) as RotatedKeys;
      const now = await kidsOf();
      expect(linesOf(r)).toEqual([0, 1, 2, 3]);
      for (const s of r.shards!) {
        expect(s.kids).toEqual(now[s.shard]);
        for (const kid of s.kids) expect(shardOf(kid, N)).toBe(s.shard);
        expect(s.order).toBe("newest-first");
      }
      expect(r.keys.map((k) => k.kid)).toEqual(now.flat());
      expect(r.order).toBeUndefined();
      const gens = r.shards!.map((s) => s.wrappedUnder);
      expect(r.wrappedUnder).toBe(gens.every((g) => g !== null) ? Math.min(...(gens as number[])) : undefined);
      expect((await gained(before)).map((g) => g.length)).toEqual([1, 1, 1, 1]);
      expect(r.replayed).toBeUndefined();
      // The same id: every shard replays, nothing minted.
      const again = (await auth.rotateKeysOnce(e, id)) as RotatedKeys;
      expect(again.replayed).toBe(true);
      expect(again.keys).toEqual(r.keys);
      expect((await gained(before)).map((g) => g.length)).toEqual([1, 1, 1, 1]);
      // A plain rotation (no id): one more key on every shard.
      const plain = (await auth.rotateKeys(e)) as RotatedKeys;
      expect(linesOf(plain)).toEqual([0, 1, 2, 3]);
      expect((await gained(before)).map((g) => g.length)).toEqual([2, 2, 2, 2]);
    });

    it(`${name}: a shard that fails before it rotates fails the rotation, naming it; the re-run with the same id rotates it and replays the others`, async () => {
      const before = await kidsOf();
      const id = `r-${rnd()}`;
      SHARDS_ROTATE.set(2, "before");
      const err = await auth.rotateKeysOnce(e, id).catch((x: unknown) => x);
      expect(err).toMatchObject({ code: "AuthRemoteUnavailable", missingShards: [{ shard: 2 }] });
      expect((err as { missingShards: Array<{ error: string }> }).missingShards[0]!.error).toMatch(/Auth shard 2 is down/);
      expect(linesOf(err as RotatedKeys)).toEqual([0, 1, 3]);
      expect((await gained(before)).map((g) => g.length)).toEqual([1, 1, 0, 1]);
      SHARDS_ROTATE.clear();
      const r = (await auth.rotateKeysOnce(e, id)) as RotatedKeys;
      expect(r.replayed).toBeUndefined();
      expect(r.shards!.map((s) => s.replayed === true)).toEqual([true, true, false, true]);
      expect((await gained(before)).map((g) => g.length)).toEqual([1, 1, 1, 1]);
    });

    it(`${name}: a shard whose answer is lost after it rotated fails the rotation; the re-run replays every shard`, async () => {
      const before = await kidsOf();
      const id = `r-${rnd()}`;
      SHARDS_ROTATE.set(1, "after");
      await expect(auth.rotateKeysOnce(e, id)).rejects.toMatchObject({ code: "AuthRemoteUnavailable", missingShards: [{ shard: 1 }] });
      SHARDS_ROTATE.clear();
      const r = (await auth.rotateKeysOnce(e, id)) as RotatedKeys;
      expect(r.replayed).toBe(true);
      expect((await gained(before)).map((g) => g.length)).toEqual([1, 1, 1, 1]);
    });

    it(`${name}: the JWKS is every shard's set, each shard's line its own; a shard down fails the read`, async () => {
      const set = (await auth.jwks(e)) as RotatedKeys;
      const now = await kidsOf();
      expect(set.keys.map((k) => k.kid)).toEqual(now.flat());
      expect(set.shards!.map((s) => [s.shard, s.kids])).toEqual(now.map((kids, k) => [k, kids]));
      SHARDS_DOWN.getJwks.add(3);
      const err = await auth.jwks(e).catch((x: unknown) => x);
      expect(err).toMatchObject({ code: "AuthRemoteUnavailable", missingShards: [{ shard: 3 }] });
      expect(linesOf(err as RotatedKeys)).toEqual([0, 1, 2]);
    });
  }

  it("an emergency: every shard confirms it, the deleted kids their union, none left; one shard that ran a plain rotation fails it (full and lazy)", async () => {
    for (const [, auth] of ENTRY) {
      const before = await kidsOf();
      const r = (await auth.rotateKeys(e, { emergency: true })) as RotatedKeys;
      expect(r).toMatchObject({ emergency: true, embeddedJwksStale: true });
      expect(linesOf(r)).toEqual([0, 1, 2, 3]);
      expect([...r.deletedKids!].sort()).toEqual(before.flat().sort());
      const now = await kidsOf();
      expect(now.map((kids) => kids.length)).toEqual([1, 1, 1, 1]);
      for (const kid of now.flat()) expect(r.deletedKids).not.toContain(kid);
      expect(r.keys.map((k) => k.kid)).toEqual(now.flat());
      for (const s of r.shards!) expect([...s.deletedKids!].sort()).toEqual([...before[s.shard]!].sort());
    }
    SHARDS_ROTATE.set(3, "unconfirmed");
    for (const [, auth] of ENTRY) {
      const err = await auth.rotateKeys(e, { emergency: true }).catch((x: unknown) => x);
      expect(err).toMatchObject({ code: "AuthRemoteUnavailable", missingShards: [{ shard: 3, error: "Auth shard 3 did not confirm the emergency (an older @freecorps/ember-auth)" }] });
      expect((err as { shards: RotatedShard[] }).shards.map((s) => [s.shard, Array.isArray(s.deletedKids)])).toEqual([
        [0, true],
        [1, true],
        [2, true],
      ]);
    }
  });
});
