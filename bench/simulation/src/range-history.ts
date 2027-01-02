// #225. Independent source disk and expected bytes. No ordinary boot, writer
// traffic or migration here. The bundle seals and reads the source.
import { GUARD_DDL } from "@freecorps/ember-server/turn-guard";
import type { FrozenRange, RangeRoute } from "@freecorps/ember-server";
import type { RangeRuntime } from "./ranges.ts";
import { Disk } from "./storage.ts";
import type { World } from "./world.ts";

export function checkFrozen(world: World, rt: RangeRuntime, route: RangeRoute) {
  const disk = new Disk();
  try {
    const { shard, generation, token } = route;
    const pin: FrozenRange = { shard, generation, activation: "00000000-0000-4000-8000-000000000001",
      sealer: "00000000-0000-4000-8000-000000000003",
      schema: "a".repeat(64), epoch: "00000000-0000-4000-8000-000000000002", version: 9, dedup: 2, previous: true, ringRows: 2 };
    const marker = JSON.stringify(["freeze-v2", shard, generation, pin.activation, pin.sealer, pin.schema, pin.epoch, 9, 2, true, 2]);
    const observer = "00000000-0000-4000-8000-000000000004";
    const later = "00000000-0000-4000-8000-000000000005";
    const lost = { ...pin, activation: "00000000-0000-4000-8000-000000000006", sealer: "00000000-0000-4000-8000-000000000007" };
    const identity = "a", clientId = "tab";
    const mid = (i: number) => JSON.stringify([world.seed, i].join(":"));
    const answer = (i: number) => JSON.stringify({ ok: true, value: [i, world.seed], version: i + 1 });
    const failed = JSON.stringify({ ok: false, error: { code: "Rejected", message: "old error" } });
    const driver = (stopped = false) => {
      const db = new rt.DoSqlDriver({ sql: disk, transactionSync: disk.transactionSync.bind(disk) });
      if (stopped) db.readOnly = { code: "RuntimeSchemaTooNew", message: "sealed" };
      return db;
    };
    const read = (i: number, name = shard, client = clientId, stopped = true, instance = observer) =>
      rt.readSealedRange(driver(stopped), name, pin, instance, route, { identity, clientId: client, mid: mid(i) });
    const confirm = (instance: string, name = shard, stopped = true, source = pin) =>
      rt.confirmSealedRange(driver(stopped), name, source, instance);
    const rejected = (run: () => unknown, reason: string) => {
      try { run(); } catch { return; }
      throw new Error("accepted " + reason);
    };
    const refuse = (reason: string, name = shard, stopped = true, instance = observer) => {
      rejected(() => read(4, name, clientId, stopped, instance), "frozen " + reason);
      rejected(() => confirm(instance, name, stopped), "restart " + reason);
    };
    disk.exec("CREATE TABLE _ember_rt_meta (k TEXT PRIMARY KEY, v TEXT NOT NULL)");
    for (const [key, value] of Object.entries({ shard, epoch: pin.epoch, rt_schema: "5", schema_version: pin.schema,
      dedup_gen: "2", dedup_has_prev: "1" }))
      disk.exec("INSERT INTO _ember_rt_meta VALUES (?, ?)", key, value);
    disk.exec(GUARD_DDL);
    disk.exec("INSERT INTO _ember_guard VALUES (1, NULL)");
    disk.exec("CREATE TABLE _ember_changes (slot INTEGER PRIMARY KEY, version INTEGER, open INTEGER, dedup TEXT)");
    for (const n of [1, 2]) {
      disk.exec(`CREATE TABLE _ember_dedup_${n} (identity TEXT, client_id TEXT, mid TEXT, result TEXT, at INTEGER, PRIMARY KEY (identity, client_id, mid))`);
      disk.exec(`INSERT INTO _ember_dedup_${n} VALUES (?, ?, ?, ?, 0)`, identity, clientId, mid(n - 1), answer(n - 1));
      disk.exec("INSERT INTO _ember_changes VALUES (?, ?, NULL, ?)", n * 3, n + 7,
        JSON.stringify([[identity, clientId, mid(n + 1), answer(n + 1)], [identity, "other" + n, mid(4), failed, 1]]));
    }
    disk.flush();
    const pending = [[identity, clientId, mid(5), failed], [identity, clientId, mid(6), answer(6)]];
    const seal = (entries = pending) => rt.sealRangeTurn(driver(), shard, pin, pin.sealer, entries, world.seed);
    const unchanged = () => {
      if (disk.exec("SELECT v FROM _ember_rt_meta WHERE k = 'rt_schema'").one().v !== "5" ||
          disk.exec("SELECT 1 FROM _ember_rt_meta WHERE k = 'range:frozen'").toArray().length ||
          disk.exec("SELECT count(*) AS n FROM _ember_dedup_2").one().n !== 1)
        throw new Error("partial range seal");
    };
    const rejectSeal = (entries: string[][], expected: string, reason: string) => {
      try { seal(entries); } catch (error) {
        if (!String(error).includes(expected)) throw error;
        unchanged();
        disk.lose();
        return;
      }
      throw new Error("accepted " + reason);
    };
    // A clear mark alone does not prove the guard can prevent a torn commit.
    disk.exec("DROP TABLE _ember_guard");
    disk.exec("CREATE TABLE _ember_guard (one INTEGER PRIMARY KEY, open INTEGER)");
    disk.exec("INSERT INTO _ember_guard VALUES (1, NULL)");
    rejectSeal(pending, "Invalid range seal guard", "missing guard constraint");
    disk.exec("INSERT INTO _ember_never VALUES (1)");
    rejectSeal(pending, "Invalid range seal guard", "satisfied guard constraint");
    // The conflict comes last. The two earlier inserts must roll back.
    rejectSeal([...pending, [identity, clientId, mid(0), answer(0)]],
      "Resident result in generation", "previous generation conflict");
    rejected(() => rt.sealRangeTurn(driver(), shard, pin, observer, pending, world.seed), "replacement sealer");
    unchanged();
    rt.sealRangeTurn(driver(), shard, lost, lost.sealer, [[identity, clientId, mid(7), answer(7)]], world.seed);
    if (!disk.dirty || disk.exec("SELECT result FROM _ember_dedup_2 WHERE mid = ?", mid(7)).toArray()[0]?.result !== answer(7))
      throw new Error("lost resident result before flush");
    disk.lose();
    unchanged();
    refuse("lost seal");
    rejected(() => confirm(observer, shard, true, lost), "unflushed restart");
    if (disk.dirty) throw new Error("repaired frozen source");
    // This separate successful attempt has different resident keys. Nothing
    // can depend on an in-memory answer surviving the first failed flush.
    seal();
    if (!disk.dirty) throw new Error("missing range seal retry");
    disk.flush();
    if (disk.exec("SELECT v FROM _ember_rt_meta WHERE k = 'range:frozen'").one().v !== marker ||
        disk.exec("SELECT v FROM _ember_rt_meta WHERE k = 'rt_schema'").one().v !== "5+range-frozen")
      throw new Error("wrong seal metadata");
    refuse("warm source", shard, false);
    refuse("same instance", shard, true, pin.sealer);
    refuse("missing instance", shard, true, "");
    // Drop the first reply. A retry may reach the same or another stopped boot.
    confirm(observer);
    if (rt.verifyRangeRestart(pin, null)) throw new Error("accepted lost restart reply");
    for (const id of [observer, later]) {
      const receipt = confirm(id);
      if (receipt.marker !== marker || receipt.observer !== id) throw new Error("wrong restart receipt");
      if (!rt.verifyRangeRestart(pin, receipt)) throw new Error("lost restart receipt");
      if (rt.verifyRangeRestart({ ...pin, activation: lost.activation }, receipt)) throw new Error("accepted foreign restart");
      if (rt.verifyRangeRestart({ ...pin, sealer: lost.sealer }, receipt)) throw new Error("accepted other sealer");
      if (rt.verifyRangeRestart(pin, { marker, observer: pin.sealer })) throw new Error("accepted sealer receipt");
    }
    rejected(() => confirm(observer, shard, true, { ...pin, sealer: lost.sealer }), "wrong writer");
    rejected(() => confirm(observer, shard, true, { ...pin, activation: lost.activation }), "wrong activation");
    if (disk.dirty) throw new Error("wrote restart receipt");
    world.count("range restart");
    if (read(7).result !== null) throw new Error("replayed uncommitted seal");
    if (read(5).result !== failed || read(6).result !== answer(6)) throw new Error("lost resident result");
    if (disk.dirty) throw new Error("wrote sealed source");
    world.count("range seal");
    disk.exec("DELETE FROM _ember_rt_meta WHERE k = 'range:frozen'");
    refuse("lost marker");
    disk.lose();
    disk.exec("UPDATE _ember_rt_meta SET v = ? WHERE k = 'range:frozen'",
      JSON.stringify(["freeze-v1", shard, generation, pin.activation, pin.schema, pin.epoch, 9, 2, true, 2]));
    refuse("unbound marker");
    disk.lose();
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
      ["UPDATE _ember_rt_meta SET v = '5' WHERE k = 'rt_schema'", "missing stop"],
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
      const bytes = JSON.stringify(["freeze-v2", shard, generation, pin.activation, pin.sealer, pin.schema, pin.epoch, 9, 1, previous, 2]);
      disk.exec("UPDATE _ember_rt_meta SET v = ? WHERE k = 'range:frozen'", bytes);
      disk.flush();
      const found = rt.readSealedRange(driver(true),
        shard, first, observer, route, { identity, clientId, mid: mid(1) });
      if (disk.dirty || found.result !== (previous ? answer(1) : null)) throw new Error("wrong legacy generation lookup");
    }
    world.note(`frozen history ${shard} token=${token} seed=${world.seed}`);
    world.count("range frozen history");
  } finally {
    disk.close();
  }
}
