// Cost of storing a direct result, without a socket ring, network or app handler.
import { DurableObject } from "cloudflare:workers";
import { makeIdMicros, seededRandom } from "@freecorps/ember-server";
import { groupToken } from "../../../packages/server/src/groups.ts";
import { rangeOwnerName } from "../../../packages/runtime/src/ranges.ts";
import { directRangeMutation, inspectRangeOutcomes, stageRangeOutcomes } from "../../../packages/runtime/src/range-outcomes.ts";
import { OrdinaryOutcomes } from "./ordinary.ts";
import { DEDUP_RETENTION_MS as week } from "../../../packages/runtime/src/shard.ts";
import { DoSqlDriver } from "../../../packages/runtime/src/sql-driver.ts";
import type { Audit, Batch, Config, Stats } from "./check.ts";

type Env = { OWNERS: DurableObjectNamespace<OutcomeOwner> };
const route = { shard: "org:a", generation: 1, version: 1, owner: 1, epoch: 1, lo: 0, hi: 65536 };
const owner = rangeOwnerName(route);

function inputs({ seed, perWeek }: Config) {
  const random = seededRandom(seed);
  return Array.from({ length: 2 * perWeek }, (_, i) => {
    const id = makeIdMicros("note", 1_800_000_000_000_000 - i, random);
    return { id, who: { identity: "user:" + i % 64, clientId: "tab:" + i % 128, mid: JSON.stringify(id), token: groupToken(id) } };
  });
}

export class OutcomeOwner extends DurableObject<Env> {
  private db = new DoSqlDriver(this.ctx.storage);
  private run?: Config & { requests: ReturnType<typeof inputs> };
  private ordinary = new OrdinaryOutcomes(this.db);

  setup(config: Config) {
    if (this.run) throw new Error("Reused owner");
    this.run = { ...config, requests: inputs(config) };
    const db = this.db;
    db.transaction(() => {
      db.exec("CREATE TABLE effects (n INTEGER NOT NULL) STRICT");
      db.exec("INSERT INTO effects VALUES (0)");
      if (config.path === "ordinary") {
        this.ordinary.setup();
      } else {
        db.exec("CREATE TABLE _ember_rt_meta (k TEXT PRIMARY KEY, v TEXT NOT NULL) STRICT");
        db.exec("INSERT INTO _ember_rt_meta VALUES ('range:binding', ?)", JSON.stringify({ ...route, state: "serving" }));
        stageRangeOutcomes(db, week);
      }
    });
  }

  batch({ phase, start, end }: Batch): Stats {
    if (!this.run) throw new Error("Owner restarted");
    const { path, requests, perWeek } = this.run;
    const db = this.db;
    const statements = () => {
      const c = db.counters;
      return c.select[0] + c.insert[0] + c.update[0] + c.delete[0] + c.other[0];
    };
    const before = statements(), read = db.rowsRead, written = db.rowsWritten, guard = db.guardRows.rowsWritten;
    let calls = 0;
    for (let i = start; i < end; i++) {
      if (phase === "inspect") {
        if (inspectRangeOutcomes(db, 2 * week).read.length !== 2) throw new Error("Expected two live generations");
      } else {
        const { id, who } = requests[i]!;
        const generation = phase === "idle" ? 8 : phase === "rotate" ? 4 : phase === "replay" || i >= perWeek ? 3 : 2;
        const expected = phase === "idle" ? 2 * perWeek + 2 : phase === "rotate" ? 2 * perWeek + 1 : i + 1;
        const apply = () => {
          if (phase === "replay") throw new Error("Executed twice");
          const n = db.exec("UPDATE effects SET n = n + 1 RETURNING n").rows[0]!.n;
          return JSON.stringify({ id, n });
        };
        const reply = path === "ordinary" ? { ok: true, value: this.ordinary.run(who, generation, apply, (generation - 1) * week) }
          : directRangeMutation(db, this.ctx.id.name, { ...route, token: who.token }, who, "fresh",
            { local: () => true, apply }, () => (generation - 1) * week);
        if (!reply.ok || reply.value !== JSON.stringify({ id, n: expected })) throw new Error("Incorrect outcome");
      }
      calls++;
    }
    return { calls, statements: statements() - before, read: db.rowsRead - read,
      written: db.rowsWritten - written, guardWrites: db.guardRows.rowsWritten - guard };
  }

  audit(): Audit {
    if (!this.run) throw new Error("Owner restarted");
    const prefix = this.run.path === "range" ? "_ember_range_results_" : "_ember_dedup_";
    const count = (table: string) => Number(this.db.exec("SELECT count(*) AS n FROM " + table).rows[0]!.n);
    const names = this.db.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name GLOB ? ORDER BY name", prefix + "*").rows;
    const tables = names.map(({ name }): [number, number] => {
      const n = Number(String(name).slice(prefix.length));
      if (!Number.isSafeInteger(n) || name !== prefix + n) throw new Error("Bad generation");
      return [n, count(name)];
    });
    return { effects: Number(this.db.exec("SELECT n FROM effects").rows[0]!.n), bytes: this.ctx.storage.sql.databaseSize, tables };
  }
}

export default {
  async fetch(request, env) {
    const stub = env.OWNERS.get(env.OWNERS.idFromName(owner));
    switch (new URL(request.url).pathname) {
      case "/setup": await stub.setup(await request.json<Config>()); return new Response("ok");
      case "/batch": return Response.json(await stub.batch(await request.json<Batch>()));
      case "/audit": return Response.json(await stub.audit());
      default: throw new Error("Unknown operation");
    }
  },
} satisfies ExportedHandler<Env>;
