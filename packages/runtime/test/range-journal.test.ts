import { env, runInDurableObject } from "cloudflare:test";
import { bucketOf, catalogClaim } from "@freecorps/ember-server";
import { GUARD_DDL, NEVER_DDL } from "@freecorps/ember-server/turn-guard";
import { expect, it } from "vitest";
import { acknowledgeCreation, beginCreation, probeLegacyShard, readPublishedRange } from "../src/range-journal.ts";
import { rangeDirectoryName, readRangeMap } from "../src/ranges.ts";
import { DoSqlDriver } from "../src/sql-driver.ts";

const schema = "a".repeat(64);
const copy = "00000000-0000-4000-8000-000000000002";
const wrong = "00000000-0000-4000-8000-000000000003";
const noDraw = (): never => { throw new Error("Drew a second creation id"); };

function directory(shard: string) {
  const name = rangeDirectoryName(shard);
  const stub = env.NO_SYNC_BOX.get(env.NO_SYNC_BOX.idFromName(name));
  return <T>(fn: (db: DoSqlDriver, name: string | undefined) => T) =>
    runInDurableObject(stub, (_i, s) => fn(new DoSqlDriver(s.storage), s.id.name));
}

it("joins across turns, checks the selected copy and publishes exactly once", async () => {
  const shard = "org:join";
  const turn = directory(shard);
  const begin = () => turn((db, name) => beginCreation(db, name, shard, schema));
  const [a, b] = await Promise.all([begin(), begin()]);
  expect(a).toEqual(b);
  expect(a.phase).toBe("claim");
  const key = { shard, schema, plan: a.plan, id: a.id, ok: true } as const;
  const claim = { ...key, kind: "claimed" } as const;
  const stage = { ...key, kind: "staged", copy } as const;
  const active = { ...key, kind: "activated", copy } as const;
  await turn((db, name) => {
    const writes = db.rowsWritten;
    expect(() => beginCreation(db, name, shard, "b".repeat(64), noDraw)).toThrow(/Unexpected/);
    expect(() => acknowledgeCreation(db, name, { ...claim, id: wrong })).toThrow(/Conflicting/);
    expect(() => acknowledgeCreation(db, name, { ...claim, shard: "org:b" })).toThrow(/Wrong/);
    expect(() => acknowledgeCreation(db, name, stage)).toThrow(/Conflicting/);
    expect(db.rowsWritten).toBe(writes);
    expect(acknowledgeCreation(db, name, claim).phase).toBe("stage");
    expect(() => acknowledgeCreation(db, name, active)).toThrow(/Conflicting/);
  });
  await turn((db, name) => {
    expect(beginCreation(db, name, shard, schema, noDraw).phase).toBe("stage");
    expect(acknowledgeCreation(db, name, stage)).toMatchObject({ phase: "activate", copy });
  });
  await turn((db, name) => {
    const writes = db.rowsWritten;
    expect(() => acknowledgeCreation(db, name, { ...stage, copy: wrong })).toThrow(/Conflicting/);
    expect(() => acknowledgeCreation(db, name, { ...active, copy: wrong })).toThrow(/Conflicting/);
    for (const ack of [claim, stage]) expect(acknowledgeCreation(db, name, ack).phase).toBe("activate");
    expect(db.rowsWritten).toBe(writes);
    expect(() => readRangeMap(db, name, shard)).toThrow(/Missing/);
    const ahead = { ...a, phase: "published", copy } as const;
    expect(() => readPublishedRange(db, name, ahead)).toThrow("Unexpected range publication");
    expect(db.rowsWritten).toBe(writes);
    expect(acknowledgeCreation(db, name, active).phase).toBe("published");
  });
  await turn((db, name) => {
    const writes = db.rowsWritten;
    const done = beginCreation(db, name, shard, schema, noDraw);
    expect(done).toMatchObject({ phase: "published", copy });
    for (const ack of [claim, stage, active]) expect(acknowledgeCreation(db, name, ack)).toEqual(done);
    expect(readRangeMap(db, name, shard)).toEqual({ shard, generation: 1, version: 1,
      entries: [{ lo: 0, hi: 65536, owner: 1, epoch: 1 }] });
    expect(db.rowsWritten).toBe(writes);
    db.transaction(() => db.exec("DELETE FROM _ember_rt_meta WHERE k = 'range:head'"));
    const after = db.rowsWritten;
    expect(() => readPublishedRange(db, name, done)).toThrow(/Inconsistent/);
    expect(db.rowsWritten).toBe(after);
    expect(() => acknowledgeCreation(db, name, active)).toThrow(/Inconsistent/);
    expect(() => readRangeMap(db, name, shard)).toThrow(/Missing/);
  });
});

it("never initializes from an acknowledgement, a stopped driver or unrelated state", async () => {
  const shard = "org:absent";
  await directory(shard)((db, name) => {
    expect(() => acknowledgeCreation(db, name, { shard, id: wrong, plan: "single-v1", schema, kind: "claimed", ok: true }))
      .toThrow(/Unexpected range directory storage/);
    db.readOnly = { code: "Stopped", message: "stopped" };
    expect(() => beginCreation(db, name, shard, schema)).toThrow(/stopped/);
    db.readOnly = null;
    expect(db.rowsWritten).toBe(0);
    db.transaction(() => db.exec("CREATE TABLE _ember_rt_meta (k TEXT PRIMARY KEY, v TEXT NOT NULL) STRICT"));
    expect(() => beginCreation(db, name, shard, schema)).toThrow(/Missing/);
    db.transaction(() => db.exec("INSERT INTO _ember_rt_meta VALUES ('range:creation', '{}')"));
    expect(() => beginCreation(db, name, shard, schema)).toThrow(/Invalid/);
    db.transaction(() => db.exec("CREATE TABLE unrelated (v TEXT)"));
    expect(() => beginCreation(db, name, shard, schema)).toThrow(/Unexpected range directory storage/);
  });
});

it.each([NEVER_DDL, GUARD_DDL])("resumes a first turn stopped just after guard setup (%s)", async ddl => {
  const shard = "org:guard" + ddl.length;
  const turn = directory(shard);
  await turn(db => { db.exec(ddl); });
  await turn((db, name) => {
    expect(beginCreation(db, name, shard, schema).phase).toBe("claim");
  });
});

it.each([
  GUARD_DDL + "; INSERT INTO _ember_guard VALUES (1, NULL)",
  GUARD_DDL + "; INSERT INTO _ember_never VALUES (1)",
  NEVER_DDL + "CREATE TABLE _ember_guard (one TEXT)",
])("refuses non-pristine guard storage (%s)", async ddl => {
  const shard = "org:used" + ddl.length;
  await directory(shard)((db, name) => {
    db.exec(ddl);
    expect(() => beginCreation(db, name, shard, schema, noDraw)).toThrow(/Unexpected range directory storage/);
  });
});

it.each(["CREATE TABLE private_state (n INTEGER)", NEVER_DDL, GUARD_DDL])(
  "the legacy probe makes no writes and refuses even empty old tables (%s)", async ddl => {
    const shard = "org:legacy:" + ddl.length;
    const request = { plan: "single-v1", id: copy, schema, shard, phase: "claim", copy: null } as const;
    const local = { environment: "test", layout: "buckets", n: 32, incarnation: "one", bucket: bucketOf(shard, 32),
      storage: wrong, kind: "org", schema } as const;
    const stub = env.NO_SYNC_BOX.get(env.NO_SYNC_BOX.idFromName(shard));
    await runInDurableObject(stub, (_i, state) => {
      const db = new DoSqlDriver(state.storage);
      const read = () => probeLegacyShard(db, state.id.name, local, request);
      expect(probeLegacyShard(db, rangeDirectoryName(shard), local, request)).toBeNull();
      expect(probeLegacyShard(db, undefined, local, request)).toBeNull();
      expect(probeLegacyShard(db, shard, { ...local, kind: "org:legacy" }, request)).toBeNull();
      expect(probeLegacyShard(db, shard, { ...local, schema: "b".repeat(64) }, request)).toBeNull();
      db.readOnly = { code: "Stopped", message: "stopped" };
      expect(read()).toBeNull();
      db.readOnly = null;
      expect(catalogClaim(request, { local, permit: local, probe: read(), registration: null, reservation: null })).toBe("insert");
      expect(db.rowsWritten).toBe(0);
      db.exec(ddl);
    });
    await runInDurableObject(stub, (_i, state) => {
      const db = new DoSqlDriver(state.storage);
      expect(probeLegacyShard(db, state.id.name, local, request)).toBeNull();
      expect(db.rowsWritten).toBe(0);
    });
  });
