// #348 N4 (#218 slice 4b2′, docs/design/catalog.md §9.1 "New environments"): a version whose layout secret carries
// `born` makes `global:main` write the W5 marker at its first boot, so no legacy row is ever written silently in a
// born-bucketed environment (a version deployed without the secret then refuses instead). A legacy table that holds
// rows is not a born environment's (#351 n4): no marker (nothing deletes them), and `GET /shards/migration` says so.
// Its own file: the marker is global:main's for good (isolated storage per file).
import { env, evictDurableObject, runInDurableObject, SELF } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { dirTest } from "../src/directory.ts";
import { BROADCAST_DDL } from "../src/replicated.ts";
import type { Shard } from "../src/shard.ts";

const gm = () => env.SHARD.get(env.SHARD.idFromName("global:main"));
const rtSchema = async () => runInDurableObject(gm(), (_i: Shard, state) => String(state.storage.sql.exec("SELECT v FROM _ember_rt_meta WHERE k = 'rt_schema'").toArray()[0]?.v ?? ""));
const status = async () => (await SELF.fetch("http://ember/api/_ember/shards/migration", { headers: { authorization: "Bearer admin-secret" } })).json() as Promise<{ maxRowid: number; moved?: boolean; note?: string }>;

afterEach(() => {
  delete dirTest.layout;
});

describe("a born environment's global:main (N4)", () => {
  it("a legacy table with rows: no marker at boot, and the status names migrate", async () => {
    await runInDurableObject(gm(), (_i: Shard, state) => {
      for (const q of BROADCAST_DDL) state.storage.sql.exec(q);
      state.storage.sql.exec("INSERT INTO _ember_shard_directory (shard, kind, key, registered_at) VALUES ('org:old', 'org', 'old', 1)");
    });
    dirTest.layout = "buckets:32:born-1:born";
    await evictDurableObject(gm());
    expect(await status()).toMatchObject({ maxRowid: 1, moved: false, note: expect.stringMatching(/born bucketed, but global:main holds a legacy catalog: run `ember shards directory migrate`/) });
    expect(await rtSchema()).not.toMatch(/\+catalog$/);
    await runInDurableObject(gm(), (_i: Shard, state) => state.storage.sql.exec("DELETE FROM _ember_shard_directory"));
  });

  it("writes the W5 marker at its first boot with an empty legacy table; a registration through it without the layout is refused, never a legacy row", async () => {
    dirTest.layout = "buckets:32:born-1:born";
    await evictDurableObject(gm());
    expect(await status()).toMatchObject({ maxRowid: 0, moved: true });
    expect(await rtSchema()).toMatch(/^\d+\+catalog$/);
    // Idle, it wakes without an alarm: with no legacy row left to delete, its first request must not set one (each wake
    // would cost an alarm turn).
    await runInDurableObject(gm(), async (_i: Shard, state) => {
      state.storage.sql.exec("DELETE FROM _ember_rt_meta WHERE k = 'next_maint'");
      await state.storage.deleteAlarm();
      await state.storage.sync();
    });
    await evictDurableObject(gm());
    const woken = await runInDurableObject(gm(), (i: Shard) => {
      const s = i as unknown as { unarmed: boolean; writeAlarm(at: number | null): void; setShardName(n: string): void };
      const armed: Array<number | null> = [];
      s.writeAlarm = (at) => void armed.push(at);
      const looks = s.unarmed;
      s.setShardName("global:main");
      return { looks, armed };
    });
    expect(woken).toEqual({ looks: true, armed: [] });
    delete dirTest.layout;
    expect(await gm().registerShard("plain:one").then(() => null, (e: unknown) => String(e))).toMatch(/catalog moved into the bucketed directory/);
    expect(await status()).toMatchObject({ maxRowid: 0 });
  });
});
