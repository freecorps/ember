// #225. Independent source disk and expected bytes. No ordinary boot, writer
// traffic or migration here. Only the runtime bundle performs the lookup.
import type { FrozenRange, RangeRoute } from "@freecorps/ember-server";
import type { RangeRuntime } from "./ranges.ts";
import { Disk } from "./storage.ts";
import type { World } from "./world.ts";

export function checkFrozen(world: World, rt: RangeRuntime, route: RangeRoute) {
  const disk = new Disk();
  try {
    const { shard, generation, token } = route;
    const pin: FrozenRange = { shard, generation, activation: "00000000-0000-4000-8000-000000000001",
      schema: "a".repeat(64), epoch: "00000000-0000-4000-8000-000000000002", version: 9, dedup: 2, previous: true, ringRows: 2 };
    const marker = JSON.stringify(["freeze-v1", shard, generation, pin.activation, pin.schema, pin.epoch, 9, 2, true, 2]);
    const identity = "a", clientId = "tab";
    const mid = (i: number) => JSON.stringify([world.seed, i].join(":"));
    const answer = (i: number) => JSON.stringify({ ok: true, value: [i, world.seed], version: i + 1 });
    const failed = JSON.stringify({ ok: false, error: { code: "Rejected", message: "old error" } });
    const read = (i: number, name = shard, client = clientId) => rt.readFrozenRange(
      new rt.DoSqlDriver({ sql: disk, transactionSync: disk.transactionSync.bind(disk) }),
      name, pin, route, { identity, clientId: client, mid: mid(i) });
    const refuse = (reason: string, name = shard) => {
      try { read(4, name); } catch { return; }
      throw new Error("accepted frozen " + reason);
    };
    disk.exec("CREATE TABLE _ember_rt_meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)");
    for (const [key, value] of Object.entries({ shard, epoch: pin.epoch, rt_schema: "5", schema_version: pin.schema,
      dedup_gen: "2", dedup_has_prev: "1" }))
      disk.exec("INSERT INTO _ember_rt_meta VALUES (?, ?)", key, value);
    disk.exec("CREATE TABLE _ember_guard (one INTEGER PRIMARY KEY, open INTEGER)");
    disk.exec("INSERT INTO _ember_guard VALUES (1, NULL)");
    disk.exec("CREATE TABLE _ember_changes (slot INTEGER PRIMARY KEY, version INTEGER, open INTEGER, dedup TEXT)");
    for (const n of [1, 2]) {
      disk.exec(`CREATE TABLE _ember_dedup_${n} (identity TEXT, client_id TEXT, mid TEXT, result TEXT)`);
      disk.exec(`INSERT INTO _ember_dedup_${n} VALUES (?, ?, ?, ?)`, identity, clientId, mid(n - 1), answer(n - 1));
      disk.exec("INSERT INTO _ember_changes VALUES (?, ?, NULL, ?)", n * 3, n + 7,
        JSON.stringify([[identity, clientId, mid(n + 1), answer(n + 1)], [identity, "other" + n, mid(4), failed, 1]]));
    }
    disk.flush();
    const mark = () => disk.exec("INSERT INTO _ember_rt_meta VALUES ('range:frozen', ?)", marker);
    mark();
    disk.lose();
    refuse("lost marker");
    if (disk.dirty) throw new Error("repaired frozen source");
    mark();
    disk.flush();
    refuse("wrong name", "t:replacement");
    for (const i of [0, 1, 2, 3, 4]) {
      const found = read(i);
      if (found.result !== (i === 4 ? null : answer(i))) throw new Error("wrong frozen answer " + i);
      if (found.key !== JSON.stringify([shard, generation, identity, clientId, mid(i)]) || found.token !== token)
        throw new Error("wrong frozen identity");
    }
    if (read(4, shard, "other1").result !== failed) throw new Error("lost flagged failure");
    if (disk.dirty) throw new Error("wrote frozen source");
    for (const [damage, reason] of [
      ["UPDATE _ember_guard SET open = 1", "open guard"],
      ["DELETE FROM _ember_guard", "missing guard"],
      ["UPDATE _ember_changes SET open = 1 WHERE slot = 6", "open slot"],
      ["ALTER TABLE _ember_changes DROP COLUMN open", "missing ring guard"],
      ["UPDATE _ember_changes SET dedup = NULL WHERE slot = 3", "missing slot"],
      ["UPDATE _ember_changes SET dedup = '[[]]' WHERE slot = 6", "damaged slot"],
      ["UPDATE _ember_rt_meta SET v = 'other' WHERE k = 'epoch'", "changed epoch"],
      ["DROP TABLE _ember_dedup_1", "lost previous"],
    ] as const) {
      disk.exec(damage);
      refuse(reason);
      disk.lose();
    }
    // Generation one may have a pre-v3 predecessor. Check both layouts.
    disk.exec("ALTER TABLE _ember_dedup_2 RENAME TO _ember_dedup");
    disk.exec("UPDATE _ember_rt_meta SET v = '1' WHERE k = 'dedup_gen'");
    disk.exec("DELETE FROM _ember_rt_meta WHERE k = 'dedup_has_prev'");
    for (const previous of [true, false]) {
      if (!previous) disk.exec("DROP TABLE _ember_dedup");
      const first = { ...pin, dedup: 1, previous };
      const bytes = JSON.stringify(["freeze-v1", shard, generation, pin.activation, pin.schema, pin.epoch, 9, 1, previous, 2]);
      disk.exec("UPDATE _ember_rt_meta SET v = ? WHERE k = 'range:frozen'", bytes);
      disk.flush();
      const found = rt.readFrozenRange(new rt.DoSqlDriver({ sql: disk, transactionSync: disk.transactionSync.bind(disk) }),
        shard, first, route, { identity, clientId, mid: mid(1) });
      if (disk.dirty || found.result !== (previous ? answer(1) : null)) throw new Error("wrong legacy generation lookup");
    }
    world.note(`frozen history ${shard} token=${token} seed=${world.seed}`);
    world.count("range frozen history");
  } finally {
    disk.close();
  }
}
