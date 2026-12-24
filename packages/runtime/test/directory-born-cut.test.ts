// A born environment's `global:main` that stops between its first boot, which writes the W5 marker, and its first call, which
// stored its name: the next boot has to know that the marker is its own (docs/design/catalog.md §9.2). A file of its own: only
// the first boot of the object is like this, and storage is isolated per file.
import { env, evictDurableObject, runInDurableObject, SELF } from "cloudflare:test";
import { afterAll, beforeAll, expect, it } from "vitest";
import { dirTest } from "../src/directory.ts";
import type { Shard } from "../src/shard.ts";

const gm = () => env.SHARD.get(env.SHARD.idFromName("global:main"));
const meta = () => runInDurableObject(gm(), (_i: Shard, state) => Object.fromEntries(state.storage.sql.exec("SELECT k, v FROM _ember_rt_meta WHERE k IN ('rt_schema', 'shard')").toArray().map((r) => [r.k, r.v])));
const refused = () => runInDurableObject(gm(), (i: Shard) => (i as unknown as { readOnlyStop: { code: string } | null }).readOnlyStop?.code ?? null);
const status = async () => (await SELF.fetch("http://ember/api/_ember/shards/migration", { headers: { authorization: "Bearer admin-secret" } })).json();

beforeAll(() => void (dirTest.layout = "buckets:32:born-1:born"));
afterAll(() => void delete dirTest.layout);

it("is aborted after its first boot, before any call: the next boot runs", async () => {
  // No call of the app has reached it: `runInDurableObject` boots it and names nothing.
  await runInDurableObject(gm(), async (_i: Shard, state) => {
    await state.storage.sync();
    state.abort("the process ended");
  }).catch((e: unknown) => expect(String(e)).toContain("the process ended"));
  expect(await refused()).toBeNull();
  expect(await meta()).toEqual({ rt_schema: expect.stringMatching(/^\d+\+catalog$/), shard: "global:main" });
  expect(await status()).toMatchObject({ moved: true });
});

it("one that an earlier runtime left with the marker and no name runs again, also when the platform gives it no name", async () => {
  const unnamed = env.SHARD.get(env.SHARD.idFromString(env.SHARD.idFromName("global:main").toString()));
  for (const stub of [gm(), unnamed]) {
    await runInDurableObject(gm(), (_i: Shard, state) => void state.storage.sql.exec("DELETE FROM _ember_rt_meta WHERE k = 'shard'"));
    await evictDurableObject(gm());
    expect(await runInDurableObject(stub, (i: Shard) => (i as unknown as { readOnlyStop: unknown }).readOnlyStop)).toBeNull();
    // Its first call stores the name.
    expect(await status()).toMatchObject({ moved: true });
    expect((await meta()).shard).toBe("global:main");
  }
});

it("another shard with the marker is still refused, with or without a stored name", async () => {
  const other = () => env.SHARD.get(env.SHARD.idFromName("plain:one"));
  for (const name of [null, "plain:one"]) {
    await runInDurableObject(other(), (_i: Shard, state) => {
      state.storage.sql.exec("DELETE FROM _ember_rt_meta WHERE k = 'shard'");
      if (name) state.storage.sql.exec("INSERT INTO _ember_rt_meta (k, v) VALUES ('shard', ?)", name);
      state.storage.sql.exec("UPDATE _ember_rt_meta SET v = CAST(CAST(v AS INTEGER) AS TEXT) || '+catalog' WHERE k = 'rt_schema'");
    });
    await evictDurableObject(other());
    expect(await runInDurableObject(other(), (i: Shard) => (i as unknown as { readOnlyStop: { code: string } | null }).readOnlyStop?.code)).toBe("RuntimeSchemaTooNew");
  }
});
