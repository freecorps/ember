/** What `@freecorps/ember-server` and this package each keep a copy of for Auth commands (#235): the models and the ids' buckets. */
import type { AuthCommandModelName } from "@freecorps/ember-server";
import { expect, expectTypeOf, it } from "vitest";
import { COMMAND_MODELS } from "../../src/commands.ts";
import { AUTH_BUCKETS, bucketOfTag, shardOf, tag, TAGGED_LENGTH, taggedRandom } from "../../src/routing.ts";

it("COMMAND_MODELS is AuthCommandModelName, no more and no less (checked by the typecheck), each once", () => {
  expectTypeOf<(typeof COMMAND_MODELS)[number]>().toEqualTypeOf<AuthCommandModelName>();
  expect(new Set(COMMAND_MODELS).size).toBe(COMMAND_MODELS.length);
});

/** Not the package's API, so read from its source (by URL: a project's files stay its own to the typecheck). */
interface ServerIds { AUTH_ID_BUCKETS: number; authIdBucket(id: string): number; taggedAuthId(bucket: number, hex: string): string }

it("an app shard reads and draws a tagged id as the Auth shards do: the same bucket, the same shard, the same shape", async () => {
  const { AUTH_ID_BUCKETS, authIdBucket, taggedAuthId } = (await import(new URL("../../../server/src/auth-commands.ts", import.meta.url).href)) as ServerIds;
  expect(AUTH_ID_BUCKETS).toBe(AUTH_BUCKETS);
  for (const v of [0, 1, 35, 36, 1295, 1296, 2047, 4095]) {
    expect(authIdBucket(taggedRandom(v))).toBe(v);
    const id = taggedAuthId(v, crypto.randomUUID().replaceAll("-", ""));
    expect([id.length, id.slice(0, 4), bucketOfTag(id)]).toEqual([TAGGED_LENGTH, tag(v), v]);
  }
  // Untagged, out of range, or nearly tagged: shard 0 for both.
  for (const id of ["", "legacy-id", "e", `e${"0".repeat(31)}`, `e${"0".repeat(33)}`, `ezzz${"0".repeat(29)}`, `E001${"0".repeat(29)}`, `e00A${"0".repeat(29)}`, `x001${"0".repeat(29)}`, `e001${"0".repeat(28)}\n`]) {
    for (const n of [1, 4, 64]) expect(authIdBucket(id) % n, JSON.stringify(id)).toBe(shardOf(id, n));
  }
});
