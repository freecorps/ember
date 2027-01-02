import { env, runInDurableObject } from "cloudflare:test";
import { expect, it } from "vitest";
import { defineSchema, defineShard, defineTable, mutationGeneric, queryGeneric, v, type GenericId } from "@freecorps/ember-server";
import { GUARD_DDL, NEVER_DDL } from "@freecorps/ember-server/turn-guard";
import { groupToken } from "../../server/src/groups.ts";
import { rootRangeEngine } from "../../server/src/range-storage.ts";
import { acknowledgeCreation, beginCreation } from "../src/range-journal.ts";
import { directRangeMutation } from "../src/range-outcomes.ts";
import { initialOwnerTurn } from "../src/range-owner.ts";
import { rangeDirectoryName, rangeOwnerName, readRangeMap, runOnRange } from "../src/ranges.ts";
import { DoSqlDriver } from "../src/sql-driver.ts";

const schema = defineSchema({ shards: { org: defineShard({ key: v.string() }) }, tables: {
  notes: defineTable({ org: v.string(), n: v.number() }).shard("org", "org")
    .aggregate("total", { by: [], sum: ["n"] }).searchIndex("find", { searchField: "org" }),
} });
const version = schema.manifest.version;
const app = { schema };
const id = "00000000-0000-4000-8000-000000000001";
const copy = "00000000-0000-4000-8000-000000000002";
const stage = (shard: string) => ({ shard, schema: version, id, plan: "single-v1", phase: "stage", copy: null } as const);
const owner = (shard: string) => rangeOwnerName({ shard, generation: 1, owner: 1 });
const noDraw = (): never => { throw new Error("Drew a second copy"); };
function turn<T>(name: string, run: (db: DoSqlDriver, name: string | undefined) => T) {
  const stub = env.NO_SYNC_BOX.get(env.NO_SYNC_BOX.idFromName(name));
  return runInDurableObject(stub, (_i, s) => run(new DoSqlDriver(s.storage), s.id.name));
}

it("opens only after the directory selects the staged copy and preserves data on replay", async () => {
  const shard = "org:west", name = owner(shard), directory = rangeDirectoryName(shard);
  const route = { shard, generation: 1, version: 1, owner: 1, epoch: 1, lo: 0, hi: 65536, token: 12 };
  const request = await turn(directory, (db, own) => {
    const first = beginCreation(db, own, shard, version);
    return acknowledgeCreation(db, own, { ...first, ok: true, kind: "claimed" });
  });
  const prepare = () => turn(name, (db, own) => initialOwnerTurn(db, own, app, request));
  const [a, b] = await Promise.all([prepare(), prepare()]);
  expect(a).toEqual(b);
  expect(a.kind).toBe("staged");
  await turn(name, (db, own) => {
    expect(runOnRange(db, own, route, () => { throw new Error("Served early"); })).toEqual({ ok: false, code: "WrongRange" });
  });
  const activate = await turn(directory, (db, own) => acknowledgeCreation(db, own, a));
  const reply = await turn(name, (db, own) => initialOwnerTurn(db, own, app, activate, noDraw));
  expect(reply).toEqual({ ...a, kind: "activated" });
  await turn(directory, (db, own) => {
    expect(acknowledgeCreation(db, own, reply).phase).toBe("published");
    expect(readRangeMap(db, own, shard).entries).toEqual([{ owner: 1, epoch: 1, lo: 0, hi: 65536 }]);
  });
  const result = await turn(name, (db, own) => runOnRange(db, own, route, () => {
    const engine = rootRangeEngine({ driver: db, schema }, shard, "open");
    return engine.runMutation(mutationGeneric({ handler: ctx => ctx.db.insert("notes", { org: "west", n: 9 }) }), {}).value;
  }));
  if (!result.ok) throw new Error("No owner");
  const note = result.value as GenericId<"notes">;
  await turn(name, (db, own) => {
    const writes = db.rowsWritten;
    expect(initialOwnerTurn(db, own, app, request, noDraw)).toEqual(a);
    expect(initialOwnerTurn(db, own, app, activate, noDraw)).toEqual(reply);
    expect(db.rowsWritten).toBe(writes);
    expect(runOnRange(db, own, { ...route, token: groupToken(note) }, () => {
      const engine = rootRangeEngine({ driver: db, schema }, shard, "open");
      return engine.runQuery(queryGeneric({ handler: ctx => ctx.db.get(note)!.n })).value;
    })).toEqual({ ok: true, value: 9 });
  });
});

it.each([NEVER_DDL, GUARD_DDL])("stages after a cut leaving only %s", async ddl => {
  const shard = "org:guard" + ddl.length;
  await turn(owner(shard), db => { db.exec(ddl); });
  await turn(owner(shard), (db, own) => expect(initialOwnerTurn(db, own, app, stage(shard)).kind).toBe("staged"));
});

it("keeps the staged placement through activation, replay and a deployment rollback", async () => {
  const shard = "org:placement", request = stage(shard);
  const activate = { ...request, phase: "activate", copy } as const;
  const changed = { schema, functions: { "notes:add": mutationGeneric({ args: {}, handler: () => null }) } };
  await turn(owner(shard), (db, own) => initialOwnerTurn(db, own, app, request, () => copy));
  for (const replay of [false, true]) await turn(owner(shard), (db, own) => {
    const written = db.rowsWritten;
    for (const step of [request, activate])
      expect(() => initialOwnerTurn(db, own, changed, step, noDraw)).toThrow("Conflicting initial owner placement");
    expect(db.rowsWritten).toBe(written);
    expect(initialOwnerTurn(db, own, app, activate, noDraw).kind).toBe("activated");
    if (replay) expect(db.rowsWritten).toBe(written);
  });
});

it("rejects activation on missing storage, an old copy and conflicting identities", async () => {
  const shard = "org:lost", request = stage(shard);
  const activate = { ...request, phase: "activate", copy } as const;
  await turn(owner(shard), (db, own) => {
    const apply = () => initialOwnerTurn(db, own, app, activate, noDraw);
    expect(apply).toThrow(/Conflicting/);
    expect(db.rowsWritten).toBe(0);
    expect(() => initialOwnerTurn(db, "org:lost", app, request)).toThrow(/Wrong/);
    expect(() => initialOwnerTurn(db, own, app, { ...request, schema: "b".repeat(64) })).toThrow(/Wrong/);
    db.readOnly = { code: "Stopped", message: "stopped" };
    expect(() => initialOwnerTurn(db, own, app, request)).toThrow(/stopped/);
    db.readOnly = null;
    initialOwnerTurn(db, own, app, request, () => "00000000-0000-4000-8000-000000000003");
    const writes = db.rowsWritten;
    expect(apply).toThrow(/Conflicting/);
    expect(() => initialOwnerTurn(db, own, app, { ...request, id: copy })).toThrow(/Conflicting/);
    expect(db.rowsWritten).toBe(writes);
  });
});

it.each(["fenced", "retired", "epoch", "unpinned", "missing", "index", "creation-time", "metadata", "aggregate", "trigger", "outcomes"])("never reactivates or repairs %s storage", async kind => {
  const shard = "org:" + kind, request = stage(shard);
  await turn(owner(shard), (db, own) => {
    initialOwnerTurn(db, own, app, request, () => copy);
    db.transaction(() => {
      if (kind === "missing") db.exec("DELETE FROM _ember_rt_meta");
      else if (kind === "outcomes") {
        const table = db.exec("SELECT name FROM sqlite_master WHERE name GLOB '_ember_range_results_*' LIMIT 1").rows[0]?.name;
        if (typeof table !== "string" || !/^_ember_range_results_[0-9]+$/.test(table)) throw new Error("Missing staged results");
        db.exec("DROP TABLE " + table);
      } else if (kind === "index") db.exec("DROP INDEX _ember_range_token_notes");
      else if (kind === "creation-time") db.exec("DROP INDEX notes__by_creation_time");
      else if (kind === "aggregate") db.exec("DROP TABLE notes__total");
      else if (kind === "trigger") db.exec("DROP TRIGGER notes__find__ai");
      else if (kind === "metadata") db.exec("DROP TABLE _ember_indexes");
      else {
        const row = JSON.parse(String(db.exec("SELECT v FROM _ember_rt_meta WHERE k = 'range:binding'").rows[0]!.v));
        if (kind === "epoch") row.epoch++;
        else if (kind === "unpinned") delete row.placement;
        else row.state = kind;
        db.exec("UPDATE _ember_rt_meta SET v = ? WHERE k = 'range:binding'", JSON.stringify(row));
      }
    });
    const writes = db.rowsWritten;
    expect(() => initialOwnerTurn(db, own, app, { ...request, phase: "activate", copy }, noDraw))
      .toThrow(kind === "outcomes" ? /Invalid outcome generations/ : /Conflicting|Unexpected|Missing|repair/);
    expect(db.rowsWritten).toBe(writes);
  });
});

it("retains the exact patch result across owner and activation replay, then refuses missing history", async () => {
  const shard = "org:patch", name = owner(shard);
  const request = stage(shard);
  const activate = { ...request, phase: "activate", copy } as const;
  const route = { shard, generation: 1, version: 1, owner: 1, epoch: 1, lo: 0, hi: 65536, token: 0 };
  const id = await turn(name, (db, own) => {
    initialOwnerTurn(db, own, app, request, () => copy);
    initialOwnerTurn(db, own, app, activate, noDraw);
    const e = rootRangeEngine({ driver: db, schema }, shard, "open");
    return e.runMutation(mutationGeneric({ handler: ctx => ctx.db.insert("notes", { org: "patch", n: 0 }) }), {}).value as GenericId<"notes">;
  });
  const ask = { ...route, token: groupToken(id) };
  const who = { identity: "ann", clientId: "device", mid: "9", token: ask.token };
  const again = { local: noDraw, apply: noDraw };
  const reply = await turn(name, (db, own) => directRangeMutation(db, own, ask, who, "fresh", {
    local: () => true,
    apply() {
      const e = rootRangeEngine({ driver: db, schema }, shard, "open");
      const { value } = e.runMutation(mutationGeneric({ handler: ctx => {
        const n = Number(ctx.db.get(id)!.n) + 1;
        ctx.db.patch(id, { n });
        return n;
      } }), {});
      return JSON.stringify({ value, version: 2 });
    },
  }));
  expect(reply).toEqual({ ok: true, value: '{"value":1,"version":2}' });
  await turn(name, (db, own) => {
    const writes = db.rowsWritten;
    initialOwnerTurn(db, own, app, activate, noDraw);
    expect(directRangeMutation(db, own, ask, who, "fresh", again)).toEqual(reply);
    expect(directRangeMutation(db, own, { ...ask, epoch: 2 }, who, "fresh", again, noDraw))
      .toEqual({ ok: false, code: "WrongRange" });
    expect(db.rowsWritten).toBe(writes);
    const engine = rootRangeEngine({ driver: db, schema }, shard, "open");
    expect(engine.runQuery(queryGeneric({ handler: ctx => ctx.db.get(id)!.n })).value).toBe(1);
    const tables = db.exec("SELECT name FROM sqlite_master WHERE name GLOB '_ember_range_results_*'").rows;
    expect(tables).toHaveLength(2);
    db.transaction(() => {
      for (const { name } of tables) db.exec('DROP TABLE "' + name + '"');
    });
    const after = db.rowsWritten;
    expect(() => initialOwnerTurn(db, own, app, request, noDraw)).toThrow("Invalid outcome generations");
    expect(() => directRangeMutation(db, own, ask, who, "fresh", again)).toThrow("Invalid outcome generations");
    expect(db.rowsWritten).toBe(after);
  });
});
