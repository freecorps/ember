// What an acceptance of half-saved data owes when its checks missed something, and to the shards around it (src/accept.ts,
// docs/design/partial-writes.md §5, #493): the first start with the data is a trial that keeps the restore, and copies of
// other shards' rows are asked for again. In the build that ships; every cut of every turn: accept-sweep.ts.
import { evictDurableObject } from "cloudflare:test";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { BLOBS_DDL, createEngine, readReplicaStatus } from "@freecorps/ember-server";
import { INBOX_DDL } from "../src/auth-inbox.ts";
import { setEmberConfig, type EmberConfig } from "../src/config.ts";
import type { Shard } from "../src/index.ts";
import { resyncAllTargets } from "../src/replicated.ts";
import { byHand } from "./alarms.ts";
import { accept, answers, bootAs, codeOf, copies1, deploy, fillCopies, filled, fresh, inside, INBOX, meta, mutate, SESSIONS, stop, v1, v2, type Inst } from "./cut-turns.ts";
import { shardStub, sleep } from "./helpers.ts";
import { config } from "./worker.ts";

beforeEach(() => deploy(v1));
afterAll(() => setEmberConfig(config));

/** A slow machine takes its time. */
const until = <T>(f: () => T | Promise<T>) => expect.poll(f, { timeout: 10_000 });
const trialOf = (shard: string) => inside(shard, (_i, s) => (s.storage.sql.exec("SELECT v FROM _ember_rt_meta WHERE k = 'accept_trial'").toArray()[0]?.v ?? null) as string | null);
/** Accepts, changes what is stored before the restart, restarts, and waits until the shard answers its status again. */
const acceptThen = async (shard: string, f: (s: DurableObjectState) => void) => {
  // By hand: an alarm that is due restarts an accepted shard by itself, also in the middle of the call.
  await byHand(shardStub(shard), async () => {
    await inside(shard, async (i, s) => {
      expect(await (i as unknown as Shard).acceptPartialWrite(shard, "ada")).toMatchObject({ ok: true });
      f(s);
      await s.storage.sync();
    });
    await shardStub(shard).restoreAbort().catch(() => undefined);
    await until(() => shardStub(shard).status(shard).then(() => true, () => false)).toBe(true);
  });
};
const EPOCH = "0".repeat(31) + "1";
/** Stopped as before the acceptance: nothing runs, and each way out is there. */
const stoppedAgain = async (shard: string, why: RegExp) => {
  const { migrationError, accepted } = (await shardStub(shard).status(shard)) as unknown as { migrationError: { code: string; message: string }; accepted: unknown[] };
  expect(migrationError.code).toBe("PartialWrite");
  expect(migrationError.message).toMatch(why);
  expect(accepted).toHaveLength(1);
  expect(await inside(shard, (i) => mutate(i, shard, "t:add", { room: "a", n: 2 }))).toMatchObject({ ok: false, error: { code: "PartialWrite" } });
  expect((await shardStub(shard).bookmarks(shard)).length).toBeGreaterThan(0);
};
/** A restore ends (simulated, as in restore.test.ts: no PITR here): `rewind` makes the storage what the bookmark holds. */
const restore = async (shard: string, rewind: (sql: SqlStorage) => void) => {
  const [row] = await shardStub(shard).bookmarks(shard);
  await inside(shard, (_i, s) => void ((s.storage as unknown as { onNextSessionRestoreBookmark: (b: string) => Promise<string> }).onNextSessionRestoreBookmark = async () => "00000000-00000001-00000002-0123456789abcdef"));
  const p = await shardStub(shard).restorePrepare(shard, row!.bookmark, "after");
  await inside(shard, (_i, s) => {
    s.storage.sql.exec("DELETE FROM _ember_rt_meta WHERE k IN ('restore_pending', 'accept_trial', 'accepted')");
    rewind(s.storage.sql);
  });
  await evictDurableObject(shardStub(shard));
  await shardStub(shard).restoreFinish(shard, { nonce: p.nonce, instance: p.instance, rows: p.rows, undo: p.undo, bookmark: row!.bookmark, label: "after" });
};
const made = async (name: string) => {
  const shard = fresh(name);
  expect(await inside(shard, (i) => mutate(i, shard, "t:add", { room: "a", n: 1 }))).toMatchObject({ ok: true });
  return shard;
};
const docsOf = async (shard: string) => (await filled(shard), inside(shard, async (i) => (await answers(i, shard, "docs")).all.length));

describe("the first start with accepted data", () => {
  it("that throws over a table no check knew of stops the shard again, says why, and leaves every way out", async () => {
    const shard = await made("unknown");
    await inside(shard, (i) => i.authInbox(shard, 1, INBOX as never));
    await stop(shard);
    await acceptThen(shard, (s) => void s.storage.sql.exec("DROP TABLE _ember_auth_inbox_hw"));
    await stoppedAgain(shard, /accepted, and the shard could not start with it \(.*no such table: _ember_auth_inbox_hw.*\)[^]*Restore it to a bookmark/);
    // Also after it starts again.
    await evictDurableObject(shardStub(shard));
    await stoppedAgain(shard, /no such table: _ember_auth_inbox_hw/);
    await restore(shard, (sql) => void INBOX_DDL.forEach((s) => sql.exec(s)));
    expect(await codeOf(shard)).toBeNull();
    expect(await docsOf(shard)).toBe(1);
  });

  it("asks each Auth object for every user again, in both inboxes: what they hold or applied may be cut too", async () => {
    const asked: unknown[] = [];
    const audit = (lane: string) => async (_e: unknown, k: number, _t: string, mark: number, _c: unknown, epoch?: string | null) => (asked.push([lane, k, mark, epoch]), { sent: 0, next: null });
    const c = { ...v1, auth: { ...v1.auth!, appSync: { ...v1.auth!.appSync!, audit: audit("profile") }, sessionEvents: { ...v1.auth!.sessionEvents!, audit: audit("session") } } } as EmberConfig;
    deploy(c);
    const shard = await made("inboxes");
    await inside(shard, (i) => i.authSessionEvents(shard, 0, SESSIONS as never, { epoch: EPOCH, why: "first", fn: "t:nothing" }));
    await stop(shard);
    await acceptThen(shard, () => undefined);
    await until(() => asked.length).toBe(3);
    expect(asked.sort()).toEqual([["profile", 0, 0, null], ["profile", 1, 0, null], ["session", 0, 0, null]]);
    // Its mark is of no epoch: the answers restart it, and so every user held from there.
    expect(await inside(shard, (_i, s) => s.storage.sql.exec(`SELECT "pseq", "epoch" FROM "_ember_auth_session_hw"`).toArray())).toEqual([{ pseq: 0, epoch: "" }]);
  });

  it("has every table of a queue it got a delivery of, one a cut left out included, and none of the other's", async () => {
    const lineage = { epoch: "1".repeat(32), why: "first", fn: "t:nothing" } as const;
    const deliver: Record<string, (i: Inst, shard: string) => Promise<unknown>> = {
      _ember_auth_inbox_hw: (i, shard) => i.authInbox(shard, 1, INBOX as never),
      _ember_auth_resyncs: (i, shard) => i.authSessionEvents(shard, 0, SESSIONS as never, lineage),
    };
    const of = (shard: string) => inside(shard, (_i, s) => s.storage.sql.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE '\\_ember\\_auth\\_%' ESCAPE '\\' ORDER BY name").toArray().map((r) => String(r.name)));
    for (const [gone, f] of Object.entries(deliver)) {
      const shard = await made("queue");
      await inside(shard, (i) => f(i, shard));
      const whole = await of(shard);
      expect(whole).toContain(gone);
      await stop(shard);
      // A skip says that it cannot be done, not that the user is fine.
      expect(await inside(shard, (i) => Promise.all([i.authInboxSkip(shard, "u1").catch(String), i.authSessionSkip(shard, "u1").catch(String)]))).toEqual([expect.stringMatching(/refuses to run/), expect.stringMatching(/refuses to run/)]);
      // Stopped, as a cut leaves it: nothing runs over the missing table.
      await inside(shard, async (_i, s) => (s.storage.sql.exec(`DROP TABLE "${gone}"`), s.storage.sync()));
      expect(await accept(shard)).toMatchObject({ ok: true });
      expect(await of(shard)).toEqual(whole);
    }
  });

  it("has both tables of the bodies when a cut left one of them", async () => {
    const of = (shard: string) => inside(shard, (_i, s) => s.storage.sql.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE '\\_ember\\_blobs%' ESCAPE '\\' ORDER BY name").toArray().map((r) => String(r.name)));
    for (const left of [...BLOBS_DDL.map((_, i) => [i]), []]) {
      const shard = await made("bodies");
      await stop(shard);
      await inside(shard, async (_i, s) => (left.forEach((i) => s.storage.sql.exec(BLOBS_DDL[i]!)), s.storage.sync()));
      expect(await of(shard)).toHaveLength(left.length);
      expect(await accept(shard)).toMatchObject({ ok: true });
      expect(await of(shard)).toEqual(left.length ? ["_ember_blobs_kept", "_ember_blobs_new"] : []);
    }
  });

  it("whose migration fails stops the shard again, and accepting once the cause is gone brings it back", async () => {
    const shard = await made("migration");
    await stop(shard);
    deploy({ ...v2, createEngine: (o) => Object.assign(createEngine(o), { migrate: () => { throw new Error("injected: no such table: docs__gone"); } }) });
    await acceptThen(shard, () => undefined);
    await stoppedAgain(shard, /MigrationFailed: injected: no such table: docs__gone/);
    deploy(v2);
    await evictDurableObject(shardStub(shard));
    // A fixed version alone does not start it: what failed may be the data.
    await stoppedAgain(shard, /MigrationFailed/);
    expect(await accept(shard)).toMatchObject({ ok: true });
    expect(await docsOf(shard)).toBe(1);
    expect(await trialOf(shard)).toBeNull();
    expect((await shardStub(shard).status(shard)) as unknown).toMatchObject({ accepted: [{ by: "ada" }, { by: "ada" }] });
  });

  it("killed before it finished stops the shard again", async () => {
    const shard = await made("killed");
    await stop(shard);
    await acceptThen(shard, (s) => void s.storage.sql.exec("UPDATE _ember_rt_meta SET v = 'running' WHERE k = 'accept_trial'"));
    await stoppedAgain(shard, /the object was stopped before its first start finished/);
    expect(await accept(shard)).toMatchObject({ ok: true });
    expect(await docsOf(shard)).toBe(1);
  });

  it("is durable as begun before it changes anything", async () => {
    const shard = await made("begun");
    await stop(shard);
    const seen: unknown[] = [];
    deploy({ ...v1, createEngine: (o) => {
      const e = createEngine(o);
      const migrate = e.migrate.bind(e);
      return Object.assign(e, { migrate: () => (seen.push(o.driver.exec("SELECT v FROM _ember_rt_meta WHERE k = 'accept_trial'").rows[0]?.v), migrate()) });
    } });
    expect(await accept(shard)).toMatchObject({ ok: true });
    expect(seen).toEqual(["running"]);
    expect(await trialOf(shard)).toBeNull();
  });

  describe("whose schema the data refuses is no reason to stop: a deploy fixes that, as on any shard", () => {
    const failing = (c: EmberConfig, message: string, code?: string): EmberConfig => ({ ...c, createEngine: (o) => Object.assign(createEngine(o), { migrate: () => { throw Object.assign(new Error(message), code ? { code } : {}); } }) });
    /** Accepted, and refused by the deploy that was there: the next one's boot is the first start. */
    const refused = async (name: string) => {
      const shard = await made(name);
      await inside(shard, (i) => i.authInbox(shard, 1, INBOX as never));
      await stop(shard);
      deploy(failing(v2, "injected: the documents do not match", "MigrationRefused"));
      await acceptThen(shard, () => undefined);
      expect(await codeOf(shard)).toBe("MigrationRefused");
      expect(await trialOf(shard)).toBe("due");
      // However often it starts.
      await evictDurableObject(shardStub(shard));
      expect(await codeOf(shard)).toBe("MigrationRefused");
      expect(await trialOf(shard)).toBe("due");
      return shard;
    };
    const next = async (shard: string, c: EmberConfig) => {
      deploy(c);
      await evictDurableObject(shardStub(shard));
    };
    /** What the shard is stopped for goes, and the operator accepts again. */
    const again = async (shard: string) => {
      await next(shard, v2);
      expect(await codeOf(shard)).toBe("PartialWrite");
      expect(await accept(shard)).toMatchObject({ ok: true });
      expect(await docsOf(shard)).toBe(1);
      expect(await trialOf(shard)).toBeNull();
    };

    it("and the shard works", async () => {
      const shard = await refused("refused");
      await next(shard, v2);
      expect(await codeOf(shard)).toBeNull();
      expect(await docsOf(shard)).toBe(1);
      expect(await trialOf(shard)).toBeNull();
    });

    it("also one whose own migration fails, which stops the shard", async () => {
      const shard = await refused("refused-fails");
      await next(shard, failing(v2, "injected: no such table: docs__gone"));
      await until(() => codeOf(shard).catch(String)).toBe("PartialWrite");
      await stoppedAgain(shard, /MigrationFailed: injected: no such table: docs__gone/);
      await again(shard);
    });

    it("also one that migrates, and then cannot start with the data", async () => {
      const shard = await refused("refused-later");
      await inside(shard, async (_i, s) => (s.storage.sql.exec("DROP TABLE _ember_auth_inbox_hw"), s.storage.sync()));
      await next(shard, v2);
      await until(() => codeOf(shard).catch(String)).toBe("PartialWrite");
      await stoppedAgain(shard, /no such table: _ember_auth_inbox_hw/);
      await again(shard);
    });

    it("also when the object is killed as the refused start ends", async () => {
      const shard = await refused("refused-ends");
      await inside(shard, async (i, s) => {
        await bootAs(failing(v2, "injected: the documents do not match", "MigrationRefused"))(i, s, shard);
        s.abort("test: the memory limit"); // what is not durable by now is lost
      }).catch(() => undefined);
      expect(await trialOf(shard)).toBe("due");
      await next(shard, v2);
      expect(await codeOf(shard)).toBeNull();
      expect(await docsOf(shard)).toBe(1);
    });

    it.each([["once", 1], ["at every start", Infinity]] as const)("also one killed while it migrates, %s", async (_how, times) => {
      const shard = await refused("refused-killed");
      let kills = 0;
      let abort = (): void => undefined;
      // As a kill does: the object goes, and what this start had made durable stays.
      const killed: EmberConfig = { ...v2, createEngine: (o) => {
        const e = createEngine(o);
        const migrate = e.migrate.bind(e);
        return Object.assign(e, { migrate: () => { if (kills >= times) return migrate(); kills++; abort(); throw new Error("test: killed"); } });
      } };
      await inside(shard, (i, s) => ((abort = () => s.abort("test: the memory limit")), bootAs(killed)(i, s, shard))).catch(() => undefined);
      await until(() => codeOf(shard).catch(String)).toBe("PartialWrite");
      await stoppedAgain(shard, /the object was stopped before its first start finished/);
      expect(kills).toBe(1);
      await again(shard);
    });
  });
});

it("the outcomes' older generation, dropped by the cut, is there again for the first call that looks for its outcome", async () => {
  // In the sweep the hourly tick that was cut runs again first, and makes a new pair of generations.
  const shard = await made("outcomes");
  await stop(shard);
  await inside(shard, async (_i, s) => {
    s.storage.sql.exec("CREATE TABLE _ember_dedup_2 AS SELECT * FROM _ember_dedup_1");
    s.storage.sql.exec("DROP TABLE _ember_dedup_1");
    for (const [k, v] of [["dedup_gen", "2"], ["dedup_has_prev", "1"], ["dedup_gen_at", String(Date.now())]] as const) meta(s, k, v);
    await s.storage.sync();
  });
  expect(await accept(shard)).toMatchObject({ ok: true });
  expect(await inside(shard, (i) => i.mutation(shard, "t:nothing", {}, null, true, { dedupKey: "never used" }))).toMatchObject({ ok: true });
});

describe("what an accepted shard copies from others", () => {
  it("a target that global:main had given up on is sent its tables again, and what is written after", async () => {
    const put = (v: number) => inside("global:main", (i) => mutate(i, "global:main", "t:put", { table: "shared", doc: { v } }));
    await put(1);
    const shard = await made("parked");
    await inside(shard, (i) => i.registerInCatalog(false));
    const copy = () => inside(shard, async (i) => (await answers(i, shard, "shared")).all.map((d) => d.v)).catch(() => null);
    await until(copy).toEqual([1]);
    // Nothing is owed from before: the acceptance has to ask.
    expect(await inside(shard, (_i, s) => s.storage.sql.exec("SELECT v FROM _ember_rt_meta WHERE k = 'bcast_pending'").toArray())).toEqual([]);
    await stop(shard);
    await put(2);
    const target = () => inside("global:main", (_i, s) => s.storage.sql.exec("SELECT attempts, dead, snapshot FROM _ember_bcast_targets WHERE target = ?", shard).one());
    const park = () => inside("global:main", (_i, s) => void s.storage.sql.exec("UPDATE _ember_bcast_targets SET dead = 1, attempts = 10, snapshot = 1, next_at = ? WHERE target = ?", Date.now() + 3_600_000, shard));
    // As after ten failed deliveries, and ten failed resyncs: its next try is an hour away. Twice: a delivery that was running when the first one came ends by writing its own state.
    await until(async () => Number((await target()).attempts)).toBeGreaterThan(0);
    await park();
    await evictDurableObject(shardStub("global:main"));
    await park();
    expect(await target()).toMatchObject({ dead: 1 });
    expect(await accept(shard)).toMatchObject({ ok: true });
    await until(copy).toEqual([1, 2]);
    await put(3);
    await until(copy).toEqual([1, 2, 3]);
  });

  it("a source of cfg.replicas is asked for a fresh copy, again after it failed, and only then forgotten", async () => {
    const asked: Array<string | null> = [];
    let down = true;
    const source = { replicaResync: async (target: string | null) => (asked.push(target), down ? Promise.reject(new Error("injected: down")) : { ok: true as const, targets: 1 }), replicaStatus: async () => null };
    const c: EmberConfig = { ...copies1, replicas: { ...copies1.replicas!, sources: { auth: () => source } } };
    deploy(c);
    const shard = await made("auth-copies");
    await inside(shard, (i) => fillCopies(i, shard, "owner", 1));
    const stateOf = () => inside(shard, (_i, s) => readReplicaStatus((q, ...p) => s.storage.sql.exec(q, ...(p as string[])).toArray(), "auth").state);
    expect(await stateOf()).toBe("ready");
    expect(asked).toEqual([]);
    await stop(shard);
    expect(await accept(shard)).toMatchObject({ ok: true });
    await until(() => asked).toEqual([shard]);
    const owed = () => inside(shard, (_i, s) => s.storage.sql.exec("SELECT k FROM _ember_rt_meta WHERE k IN ('replica_copies_owed', 'next_maint') ORDER BY k").toArray().map((r) => r.k));
    await until(owed).toEqual(["next_maint", "replica_copies_owed"]);
    // The copy is not called complete meanwhile.
    expect(await stateOf()).toBe("pending");
    const hour = () =>
      inside(shard, async (i, s) => {
        s.storage.sql.exec("UPDATE _ember_rt_meta SET v = '1' WHERE k = 'next_maint'");
        await i.alarm();
      });
    // The second hour finds nothing written since the first and would be the last one: the failure keeps it going.
    await hour();
    await hour();
    expect(await owed()).toEqual(["next_maint", "replica_copies_owed"]);
    expect(asked).toHaveLength(3);
    down = false;
    await hour();
    expect(asked).toEqual([shard, shard, shard, shard]);
    expect(await owed()).not.toContain("replica_copies_owed");
    await evictDurableObject(shardStub(shard));
    expect(await codeOf(shard)).toBeNull();
    await sleep(50);
    expect(asked).toHaveLength(4);
  });

  it("in several Auth shards, the shard's own is the one asked", async () => {
    const asked: unknown[] = [];
    const at = (_env: unknown, target: string) => ({ replicaResync: async (t: string | null) => (asked.push([target, t]), { ok: true as const, targets: 1 }), replicaStatus: async () => null });
    const auth = v1.auth!;
    deploy({ ...copies1, auth: { ...auth, appSync: { ...auth.appSync!, replicas: { at, resyncAll: async () => ({}), statusAll: async () => ({}) } } }, replicas: { ...copies1.replicas!, sources: { auth: () => { throw new Error("not this one"); } } } });
    const shard = await made("auth-family");
    await stop(shard);
    expect(await accept(shard)).toMatchObject({ ok: true });
    await until(() => asked).toEqual([[shard, shard]]);
  });
});

it("a resync of every target reaches those that only the broadcast log knows", async () => {
  const shard = fresh("targets");
  const out = await inside(shard, (i, s) => {
    const db = (i as unknown as { driver: Parameters<typeof resyncAllTargets>[0] }).driver;
    resyncAllTargets(db, v1.schema.manifest, 1); // makes the tables
    s.storage.sql.exec("DELETE FROM _ember_shard_directory");
    s.storage.sql.exec("INSERT INTO _ember_bcast_targets(target, kind, scan_seq, snapshot, dead) VALUES ('org:far', 'org', 0, 0, 1)");
    const n = resyncAllTargets(db, v1.schema.manifest, 1);
    return { n, row: s.storage.sql.exec("SELECT target, snapshot, dead FROM _ember_bcast_targets").toArray() };
  });
  expect(out).toEqual({ n: 1, row: [{ target: "org:far", snapshot: 1, dead: 0 }] });
});
