// #348 N4 (#218 slice 4b2′, docs/design/catalog.md §9.1 "New environments"): a version whose layout secret carries
// `born` makes `global:main` write the W5 marker at its first boot, so no legacy row is ever written silently in a
// born-bucketed environment (a version deployed without the secret then refuses with RuntimeSchemaTooNew instead).
// Its own file: the marker is global:main's for good (isolated storage per file).
import { env, runInDurableObject, SELF } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { dirTest } from "../src/directory.ts";
import type { Shard } from "../src/shard.ts";

const gm = () => env.SHARD.get(env.SHARD.idFromName("global:main"));
const rtSchema = async () => runInDurableObject(gm(), (_i: Shard, state) => String(state.storage.sql.exec("SELECT v FROM _ember_rt_meta WHERE k = 'rt_schema'").toArray()[0]?.v ?? ""));

afterEach(() => {
  delete dirTest.layout;
});

describe("a born environment's global:main (N4)", () => {
  it("writes the W5 marker at its first boot; a registration through it without the layout is refused, never a legacy row", async () => {
    dirTest.layout = "buckets:32:born-1:born";
    // The first request boots global:main.
    expect((await SELF.fetch("http://ember/api/_ember/shards/migration", { headers: { authorization: "Bearer admin-secret" } })).status).toBe(200);
    expect(await rtSchema()).toMatch(/^\d+\+catalog$/);
    delete dirTest.layout;
    expect(await gm().registerShard("plain:one").then(() => null, (e: unknown) => String(e))).toMatch(/catalog was retired/);
    const legacy = await runInDurableObject(gm(), (_i: Shard, state) => state.storage.sql.exec("SELECT name FROM sqlite_master WHERE name = '_ember_shard_directory'").toArray());
    if (legacy.length) expect(await runInDurableObject(gm(), (_i: Shard, state) => state.storage.sql.exec("SELECT COUNT(*) AS n FROM _ember_shard_directory").toArray()[0]!.n)).toBe(0);
  });
});
