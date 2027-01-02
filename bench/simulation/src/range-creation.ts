// Real directory turns, synthetic catalog and owner. Read the durable records from
// outside the bundle. No unflushed response can authorize the next step.
import type { CreationAck, CreationJournal, SqlDriver } from "@freecorps/ember-server";
import type { RangeRuntime } from "./ranges.ts";
import { Disk } from "./storage.ts";
import type { World } from "./world.ts";

export interface JournalRuntime {
  beginCreation(db: SqlDriver, name: string, shard: string, schema: string, fresh: () => string): CreationJournal;
  acknowledgeCreation(db: SqlDriver, name: string, ack: CreationAck): CreationJournal;
}

export function checkCreation(world: World, rt: RangeRuntime) {
  const disk = new Disk();
  const name = rt.rangeDirectoryName("org:new");
  const driver = () => new rt.DoSqlDriver({ sql: disk, transactionSync: disk.transactionSync.bind(disk) });
  const random = world.random("range creation");
  const cut = random.int(4);
  const uuid = (i: number) => `00000000-0000-4000-8000-${i.toString(16).padStart(12, "0")}`;
  const key = { plan: "single-v1", shard: "org:new", schema: "a".repeat(64), id: uuid(1) } as const;
  const copy = uuid(2);
  const claim = { ...key, ok: true, kind: "claimed" } as const;
  const stage = { ...key, ok: true, kind: "staged", copy } as const;
  const active = { ...stage, kind: "activated" } as const;
  const begin = (id: string) => rt.beginCreation(driver(), name, key.shard, key.schema, () => id);
  const ack = (reply: CreationAck) => rt.acknowledgeCreation(driver(), name, reply);
  const rejected = (reply: CreationAck, message: string) => {
    try { ack(reply); } catch (e) {
      if ((e as Error).message === "Conflicting range creation acknowledgement" && !disk.dirty) return;
      throw e;
    }
    throw new Error(message);
  };
  function inspect(index: number) {
    const rows = disk.exec("SELECT k, v FROM _ember_rt_meta ORDER BY k").toArray();
    const j = JSON.parse(String(rows[0]?.v));
    world.note(`range creation cut=${cut} step=${index} ${JSON.stringify(rows)}`);
    if (rows[0]?.k !== "range:creation" || j.id !== key.id || j.shard !== key.shard || j.schema !== key.schema ||
        j.plan !== key.plan || j.phase !== ["claim", "stage", "activate", "published"][index] ||
        j.copy !== (index >= 2 ? copy : null) || rows.length !== (index === 3 ? 3 : 1))
      throw new Error("unexpected durable creation step");
    if (index === 3) {
      const m = rt.readRangeMap(driver(), name, key.shard);
      const e = m.entries[0]!;
      if (m.generation !== 1 || m.version !== 1 || m.entries.length !== 1 ||
          e.lo !== 0 || e.hi !== 65536 || e.owner !== 1 || e.epoch !== 1) throw new Error("wrong initial range");
    }
  }
  try {
    const steps = [() => begin(key.id), () => ack(claim), () => ack(stage), () => ack(active)];
    for (const [i, step] of steps.entries()) {
      if (cut === i) {
        if (i === 0) begin(uuid(3));
        else step();
        disk.lose();
        if (i) inspect(i - 1);
        else if (disk.exec("SELECT name FROM sqlite_master WHERE name = '_ember_rt_meta'").toArray().length)
          throw new Error("lost journal survived");
      }
      step();
      disk.flush();
      inspect(i);
      if (i === 0) rejected(stage, "staged before catalog admission");
      if (i === 2) rejected({ ...active, copy: uuid(4) }, "activated another owner copy");
      const replay = i === 0 ? begin(uuid(5)) : random.pick(steps.slice(1, i + 1))();
      if (disk.dirty || replay.id !== key.id) throw new Error("creation replay changed the journal");
    }
    world.count("range creation cut " + cut);
  } finally {
    disk.close();
  }
}
