// The guard against half-saved transactions in the build that ships (src/turn-guard.ts, docs/design/partial-writes.md, #493):
// the `runtime` project builds without `__EMBER_CUT_TEST__`, as a deployed Worker does. What the guard costs, what stops a
// shard whose storage holds an open one, and what callers are told when the platform refuses a commit. The sweep that
// stops every write turn at every write is test/turn-guard.test.ts (the `cut` project).
import { evictDurableObject, runDurableObjectAlarm, runInDurableObject, SELF } from "cloudflare:test";
import { describe, expect, it, onTestFinished } from "vitest";
import { seededRandom } from "@freecorps/ember-server";
import { CUT_TEST_FLAG } from "../src/cut-test.ts";
import { forgetVerifiedInIsolate, type Shard } from "../src/shard.ts";
import { DoSqlDriver } from "../src/sql-driver.ts";
import { alarmLate, byHand } from "./alarms.ts";
import { api, catalogued, connect, hello, shardStub, sleep, soon } from "./helpers.ts";
import { config } from "./worker.ts";

const OPEN = {
  "its own row": "INSERT INTO _ember_guard(one, open) VALUES (1, 1) ON CONFLICT(one) DO UPDATE SET open = 1",
  "a used change-log slot": "UPDATE _ember_changes SET open = 1 WHERE slot = 1",
  "a new change-log slot": "INSERT INTO _ember_changes(slot, version, at, changes, open) VALUES (2, 0, 0, '', 1)",
};
const CLOSE_ALL = ["UPDATE _ember_guard SET open = NULL", "UPDATE _ember_changes SET open = NULL WHERE open IS NOT NULL", "DELETE FROM _ember_changes WHERE version = 0"];
/** The change log as a runtime before the guard made it, and a commit's change record as `recordCommit` writes it. */
const LOG_DDL = "CREATE TABLE _ember_changes (slot INTEGER PRIMARY KEY, version INTEGER NOT NULL, at INTEGER NOT NULL, changes TEXT NOT NULL, dedup TEXT, acks TEXT) STRICT";
const RECORD = "INSERT INTO _ember_changes(slot, version, at, changes) VALUES (?, ?, 0, '[]') ON CONFLICT(slot) DO UPDATE SET version = excluded.version, changes = excluded.changes, open = NULL";
type Inner = { boot(): Promise<void>; alarm(): Promise<void>; driver: DoSqlDriver; storedAlarm: number | null; lastArmed: number | null | undefined; armAlarm(): void; armEarlier(all: boolean): void; resetAlarmCache(): void; pullUnknown(): boolean };
const inside = <T>(shard: string, f: (i: Inner, s: DurableObjectState) => T | Promise<T>): Promise<T> => runInDurableObject(shardStub(shard), (i: Shard, s) => f(i as unknown as Inner, s));
const send = (shard: string, body = "x") => api("mutation", { fn: "messages:send", args: { channel: "g", body }, shard });
const list = async (shard: string) => ((await api("query", { fn: "messages:list", args: { channel: "g" }, shard })).body.value as Array<{ body: string }>).map((m) => m.body);

/** Every row of every table, as text (a search index through the tables it is made of). */
const dump = (shard: string) =>
  inside(shard, (_i, s) => {
    const names = s.storage.sql.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '_cf_%' AND name NOT LIKE 'sqlite_%' AND sql NOT LIKE 'CREATE VIRTUAL%' ORDER BY name").toArray();
    return names.map(({ name }) => `${String(name)}: ${JSON.stringify([...s.storage.sql.exec(`SELECT * FROM "${String(name)}"`).raw()], (_k, v: unknown) => (v instanceof ArrayBuffer ? [...new Uint8Array(v)] : v))}`);
  });
/** What no turn should ever leave: a committed open guard. `defer_foreign_keys` set to off forgets the violation. */
const storeOpenGuard = async (shard: string, where: keyof typeof OPEN) => {
  await inside(shard, async (_i, s) => {
    s.storage.sql.exec(OPEN[where]);
    s.storage.sql.exec("PRAGMA defer_foreign_keys = OFF");
    await s.storage.sync();
  });
};

it("the cut hook is compiled out of a normal build", () => {
  expect(CUT_TEST_FLAG).toBe(false);
});

describe("the driver's guard", () => {
  const withDriver = <T>(name: string, f: (d: DoSqlDriver, open: () => unknown, sql: SqlStorage) => T) =>
    runInDurableObject(shardStub(`guard:${name}`), (_i, s) => {
      const d = new DoSqlDriver(s.storage);
      d.exec("CREATE TABLE t (v INTEGER)");
      s.storage.sql.exec("DROP TABLE IF EXISTS _ember_guard");
      s.storage.sql.exec("DROP TABLE IF EXISTS _ember_never");
      return f(d, () => s.storage.sql.exec("SELECT open FROM _ember_guard").toArray()[0]?.open, s.storage.sql);
    });

  it("costs two rows and two statements per transaction that writes, none for one that only reads; counted apart from the functions' rows", async () => {
    const out = await withDriver("cost", (d) => {
      const cost = (fn: () => void) => {
        const [w, g, st] = [d.rowsWritten, d.guardRows.rowsWritten, Object.values(d.counters).reduce((n: number, c) => n + (Array.isArray(c) ? c[0]! : 0), 0)];
        d.transaction(fn);
        return { own: d.rowsWritten - w, guard: d.guardRows.rowsWritten - g, statements: Object.values(d.counters).reduce((n: number, c) => n + (Array.isArray(c) ? c[0]! : 0), 0) - st };
      };
      cost(() => d.exec("INSERT INTO t VALUES (0)")); // creates the tables
      return {
        one: cost(() => d.exec("INSERT INTO t VALUES (1)")),
        three: cost(() => [1, 2, 3].forEach((v) => d.exec("INSERT INTO t VALUES (?)", v))),
        nested: cost(() => d.transaction(() => d.exec("INSERT INTO t VALUES (1)"))),
        read: cost(() => d.exec("SELECT * FROM t")),
        cte: cost(() => d.exec("WITH x AS (SELECT 1 AS v) SELECT * FROM x")),
      };
    });
    expect(out).toEqual({
      one: { own: 1, guard: 2, statements: 3 },
      three: { own: 3, guard: 2, statements: 5 },
      nested: { own: 1, guard: 2, statements: 3 },
      read: { own: 0, guard: 0, statements: 1 },
      cte: { own: 0, guard: 0, statements: 1 },
    });
  });

  it("each savepoint that rolls back with the opening in it costs one more row and statement", async () => {
    const out = await withDriver("cost-reopen", (d) => {
      const guarded = (fn: () => void) => {
        const at = { ...d.guardRows };
        d.transaction(fn);
        return { read: d.guardRows.rowsRead - at.rowsRead, written: d.guardRows.rowsWritten - at.rowsWritten };
      };
      const write = () => d.exec("INSERT INTO t VALUES (1)");
      const failing = () => {
        try {
          d.transaction(() => {
            write();
            throw new Error("boom");
          });
        } catch {
          // the caller goes on
        }
      };
      guarded(write); // creates the tables
      return {
        opensAgain: [0, 1, 2, 3].map((n) => guarded(() => (Array.from({ length: n }, failing), void write()))),
        openedOutside: guarded(() => (write(), failing(), failing())),
        nothingKept: guarded(failing),
      };
    });
    expect(out).toEqual({
      opensAgain: [0, 1, 2, 3].map((n) => ({ read: 4 + 2 * n, written: 2 + n })),
      openedOutside: { read: 4, written: 2 },
      nothingKept: { read: 2, written: 1 },
    });
  });

  it("is open inside the transaction and closed after it; a savepoint that rolls back takes its opening, and its tables, with it", async () => {
    const out = await withDriver("nested", (d, open) => {
      const seen: Record<string, unknown> = {};
      const boom = () => {
        throw new Error("boom");
      };
      const failing = () => {
        try {
          d.transaction(() => {
            d.exec("INSERT INTO t VALUES (10)");
            seen.inSavepoint = open();
            boom();
          });
        } catch {
          seen.flag = d.guard.isOpen;
        }
      };
      // The first guarded write of all is inside the savepoint: the tables go with it, and the next write makes them again.
      d.transaction(() => {
        failing();
        d.exec("INSERT INTO t VALUES (1)");
        seen.reopened = open();
      });
      seen.after = open() ?? null;
      // Opened outside: the savepoint's rollback leaves it open.
      d.transaction(() => {
        d.exec("INSERT INTO t VALUES (2)");
        failing();
        seen.stillOpen = open();
        seen.flagOutside = d.guard.isOpen;
      });
      // The whole transaction rolled back, then another.
      try {
        d.transaction(() => (d.exec("INSERT INTO t VALUES (3)"), boom()));
      } catch {
        seen.rolledBack = open() ?? null;
      }
      d.transaction(() => (d.exec("INSERT INTO t VALUES (4)"), (seen.next = open())));
      return { ...seen, rows: d.exec("SELECT v FROM t ORDER BY v").rows.map((r) => r.v), end: open() ?? null };
    });
    expect(out).toEqual({ inSavepoint: 1, flag: true, reopened: 1, after: null, stillOpen: 1, flagOutside: true, rolledBack: null, next: 1, rows: [1, 2, 4], end: null });
  });

  // A released savepoint's writes belong to its parent, the guard's opening and its tables among them: a later savepoint
  // that rolls back takes neither away.
  describe("a savepoint that opened the guard is released, then a sibling rolls back", () => {
    const boom = () => {
      throw new Error("boom");
    };
    const write = (d: DoSqlDriver, v: number) => d.exec("INSERT INTO t VALUES (?)", v);
    const failing = (d: DoSqlDriver, fn = () => void write(d, 99)) => {
      try {
        d.transaction(() => (fn(), boom()));
      } catch {
        // caught by the caller, as a mutation that catches its nested one
      }
    };
    const cases: Record<string, (d: DoSqlDriver) => void> = {
      "no write after it": (d) => (d.transaction(() => void write(d, 1)), failing(d)),
      "a write after it": (d) => (d.transaction(() => void write(d, 1)), failing(d), void write(d, 1)),
      "three levels": (d) => {
        d.transaction(() => {
          d.transaction(() => void write(d, 1));
          failing(d, () => d.transaction(() => void write(d, 98)));
        });
        failing(d);
      },
    };
    for (const [name, body] of Object.entries(cases)) {
      for (const made of [false, true]) {
        it(`${name}, the guard's tables ${made ? "there" : "made in it"}: it commits`, async () => {
          const out = await withDriver(`release-${name}-${made}`, (d, open) => {
            if (made) d.transaction(() => void write(d, 0));
            d.transaction(() => {
              body(d);
              expect(d.guard.isOpen).toBe(open() === 1);
            });
            return { open: open() ?? null, bad: [...new Set(d.exec("SELECT v FROM t").rows.map((r) => r.v))] };
          });
          expect(out).toEqual({ open: null, bad: made ? [0, 1] : [1] });
        });
      }
    }

    for (const place of ["its own row", "the change log"] as const) {
      const ring = place === "the change log";
      /** As a shard no guarded runtime wrote yet: the guard's place is made again, wherever the first write is. */
      const fresh = (d: DoSqlDriver) => {
        for (const q of ring ? ["DROP TABLE _ember_changes", LOG_DDL] : ["DROP TABLE IF EXISTS _ember_guard", "DROP TABLE IF EXISTS _ember_never"]) d.exec(q);
        d.guard.known({ row: false, ring: false });
      };
      it(`random nested savepoints, the guard on ${place}: the flag is the row's state after every step, and a transaction that ends well commits`, async () => {
        const rng = seededRandom(493);
        const out = await withDriver(`random-${ring}`, (d, _open, sql) => {
          const isOpen = () => {
            try {
              return sql.exec(`SELECT MAX(open) AS open FROM ${ring ? "_ember_changes" : "_ember_guard"}`).toArray()[0]?.open === 1;
            } catch {
              return false; // its place was rolled back
            }
          };
          fresh(d);
          let kept = 0;
          let version = 0;
          const seen = { commits: 0, rollbacks: 0, savepoints: 0, records: 0 };
          for (let run = 0; run < 400; run++) {
            if (rng() < 0.2) fresh(d);
            const slot = (version + 1) % 4;
            /** Writes that stay if this level is released. */
            const level = (depth: number): number => {
              let mine = 0;
              for (let n = Math.floor(rng() * 5); n > 0; n--) {
                const r = rng();
                if (r < 0.4) (write(d, 1), mine++);
                else if (r < 0.9 && depth < 4) {
                  seen.savepoints++;
                  try {
                    mine += d.transaction(() => level(depth + 1));
                  } catch (e) {
                    if ((e as Error).message !== "boom") throw e;
                  }
                }
                if (d.guard.isOpen !== isOpen()) throw new Error(`run ${run}, depth ${depth}: the flag says ${d.guard.isOpen}, the row ${isOpen()}`);
              }
              // A commit with changes ends in its change record; one without has none.
              if (ring && depth === 1 && rng() < 0.5) {
                seen.records++;
                d.execRecord(slot, RECORD, version + 1);
                if (d.guard.isOpen || isOpen()) throw new Error(`run ${run}: open after its change record`);
              }
              return rng() < 0.3 ? boom() : mine;
            };
            const turn = () => d.transaction(() => level(1));
            try {
              kept += ring ? d.guard.commit(slot, turn) : turn();
              seen.commits++;
              version++;
            } catch (e) {
              if ((e as Error).message !== "boom") throw e;
              seen.rollbacks++;
            }
            if (d.guard.isOpen || isOpen()) throw new Error(`run ${run}: open after its end`);
          }
          return { ...seen, kept, rows: d.exec("SELECT COUNT(*) AS n FROM t").rows[0]!.n };
        });
        expect(out.rows).toBe(out.kept);
        expect(Math.min(out.commits, out.rollbacks, out.savepoints, ring ? out.records : 99)).toBeGreaterThan(50);
      });
    }
  });

  it("DDL, renames, cascades and FTS5 run under an open guard", async () => {
    const out = await withDriver("ddl", (d) =>
      d.transaction(() => {
        d.exec("INSERT INTO t VALUES (1)");
        d.exec("CREATE TABLE t2 (v INTEGER)");
        d.exec("INSERT INTO t2 SELECT v FROM t");
        d.exec("DROP TABLE t");
        d.exec("ALTER TABLE t2 RENAME TO t");
        d.exec("CREATE TABLE p (id INTEGER PRIMARY KEY)");
        d.exec("CREATE TABLE c (id INTEGER PRIMARY KEY, p INTEGER REFERENCES p(id) ON DELETE CASCADE)");
        d.exec("INSERT INTO p VALUES (1)");
        d.exec("INSERT INTO c VALUES (1, 1)");
        d.exec("DELETE FROM p");
        d.exec("CREATE VIRTUAL TABLE f USING fts5(body)");
        d.exec("INSERT INTO f(body) VALUES ('hello world')");
        return { t: d.exec("SELECT v FROM t").rows, c: d.exec("SELECT * FROM c").rows, f: d.exec("SELECT body FROM f WHERE f MATCH 'hello'").rows };
      }),
    );
    expect(out).toEqual({ t: [{ v: 1 }], c: [], f: [{ body: "hello world" }] });
  });
});

describe("a group whose first mutation succeeds and whose last one fails", () => {
  // Without a change record or a dedup row, nothing writes after the failed one's savepoint: the guard its predecessor
  // opened, in a savepoint of its own, still has to be closed.
  const mutate = (i: Inner, shard: string, fn: string, args: unknown) => (i as unknown as Shard).mutation(shard, fn, args as never, null, true);
  for (const [name, fn, args, table] of [["writes no document", "files:generate", {}, "_files"], ["writes one", "messages:send", { channel: "g", body: "ok" }, "messages"]] as const) {
    it(`commits when the first ${name}`, async () => {
      const shard = `guard:group-${table}`;
      const r = await inside(shard, async (i, s) => {
        const out = await Promise.all([mutate(i, shard, fn, args), mutate(i, shard, "messages:send", { channel: "g", body: "fail" })]);
        await s.storage.sync();
        return out.map((o) => (o as { ok: boolean }).ok);
      });
      expect(r).toEqual([true, false]);
      await evictDurableObject(shardStub(shard));
      expect(await inside(shard, (_i, s) => s.storage.sql.exec(`SELECT COUNT(*) AS n FROM ${table}`).toArray())).toEqual([{ n: 1 }]);
    });
  }
});

/** The guard of a commit: the change log's slot (`guard.commit`, `execRecord`). */
describe("the commit's guard, on the change log", () => {
  type Log = Array<{ slot: number; version: number; changes: string; open: number | null }>;
  const withLog = <T>(name: string, f: (d: DoSqlDriver, log: () => Log, cost: (fn: () => void) => { own: number; guard: number; statements: number }) => T) =>
    runInDurableObject(shardStub(`guard-log:${name}`), (_i, s) => {
      const d = new DoSqlDriver(s.storage);
      d.exec("CREATE TABLE t (v INTEGER)");
      // As a runtime before the guard left it.
      d.exec("DROP TABLE _ember_changes");
      d.exec(LOG_DDL);
      d.exec("INSERT INTO _ember_changes(slot, version, at, changes) VALUES (1, 1, 0, '[1]')");
      const statements = () => Object.values(d.counters).reduce((n: number, c) => n + (Array.isArray(c) ? c[0]! : 0), 0);
      const cost = (fn: () => void) => {
        const [w, g, st] = [d.rowsWritten, d.guardRows.rowsWritten, statements()];
        d.transaction(fn);
        return { own: d.rowsWritten - w, guard: d.guardRows.rowsWritten - g, statements: statements() - st };
      };
      return f(d, () => s.storage.sql.exec("SELECT slot, version, changes, open FROM _ember_changes ORDER BY slot").toArray() as unknown as Log, cost);
    });

  it("adds its column to an older log on the first commit; costs 1 row with a change record and 2 without", async () => {
    const out = await withLog("cost", (d, log, cost) => {
      const seen: Record<string, unknown> = {};
      d.guard.commit(1, () => d.transaction(() => (d.exec("INSERT INTO t VALUES (1)"), (seen.first = log()))));
      seen.after = log();
      seen.withRecord = d.guard.commit(1, () => cost(() => (d.exec("INSERT INTO t VALUES (1)"), d.execRecord(1, RECORD, 2))));
      seen.recorded = log();
      seen.without = d.guard.commit(2, () => cost(() => d.exec("INSERT INTO t VALUES (1)")));
      // The new slot stays, with no version.
      seen.newSlot = log();
      seen.newest = d.exec("SELECT MAX(version) AS v FROM _ember_changes").rows[0]!.v;
      return seen;
    });
    expect(out).toEqual({
      first: [{ slot: 1, version: 1, changes: "[1]", open: 1 }],
      after: [{ slot: 1, version: 1, changes: "[1]", open: null }],
      withRecord: { own: 2, guard: 1, statements: 3 },
      recorded: [{ slot: 1, version: 2, changes: "[]", open: null }],
      without: { own: 1, guard: 2, statements: 3 },
      newSlot: [{ slot: 1, version: 2, changes: "[]", open: null }, { slot: 2, version: 0, changes: "", open: null }],
      newest: 2,
    });
  });

  it("each savepoint that rolls back with the mark in it costs one more row and statement", async () => {
    const out = await withLog("reopen", (d, _log, cost) => {
      const write = () => d.exec("INSERT INTO t VALUES (1)");
      const failing = () => expect(() => d.transaction(() => (write(), JSON.parse("boom")))).toThrow();
      const commit = (version: number, fn: () => void) => d.guard.commit(1, () => cost(() => (fn(), d.execRecord(1, RECORD, version))));
      commit(2, write); // adds the column
      return [0, 1, 2].map((n) => commit(3 + n, () => (Array.from({ length: n }, failing), write())));
    });
    // Its own rows: the kept one, the record, and each one rolled back, which the platform bills too.
    expect(out).toEqual([0, 1, 2].map((n) => ({ own: 2 + n, guard: 1 + n, statements: 3 + 2 * n })));
  });

  it("is closed by the driver when the record went elsewhere, or inside a savepoint; and a rolled-back commit leaves the slot as it was", async () => {
    const out = await withLog("odd", (d, log) => {
      const write = () => d.exec("INSERT INTO t VALUES (1)");
      const seen: Record<string, unknown> = {};
      d.guard.commit(1, () => d.transaction(() => (write(), d.execRecord(2, RECORD, 2), (seen.otherSlot = d.guard.isOpen))));
      d.guard.commit(1, () => d.transaction(() => (write(), d.transaction(() => d.execRecord(1, RECORD, 3)), (seen.savepoint = d.guard.isOpen))));
      seen.log = log().map((r) => [r.slot, r.version, r.open]);
      try {
        d.guard.commit(2, () => d.transaction(() => (write(), d.execRecord(2, RECORD, 4), JSON.parse("boom"))));
      } catch {
        seen.rolledBack = log().map((r) => [r.slot, r.version, r.open]);
      }
      // Nothing of it is remembered: the next commit opens the guard again.
      d.guard.commit(2, () => d.transaction(() => (write(), (seen.next = d.guard.isOpen))));
      return { ...seen, end: log().filter((r) => r.open !== null) };
    });
    expect(out).toEqual({ otherSlot: true, savepoint: true, log: [[1, 3, null], [2, 2, null]], rolledBack: [[1, 3, null], [2, 2, null]], next: true, end: [] });
  });

  it("a write after the change record fails the suite (in the build that ships it reopens the guard and is counted)", async () => {
    const out = await withLog("order", (d) => {
      const bad = () => d.guard.commit(1, () => d.transaction(() => (d.exec("INSERT INTO t VALUES (1)"), d.execRecord(1, RECORD, 2), d.exec("INSERT INTO t VALUES (2)"))));
      expect(bad).toThrow(/wrote after its change record/);
      return { reopened: d.guard.reopened, rows: d.exec("SELECT * FROM t").rows, versions: d.exec("SELECT version FROM _ember_changes").rows.map((r) => r.version) };
    });
    expect(out).toEqual({ reopened: 1, rows: [], versions: [1] });
  });

  it("a transaction declared as one write has no guard, and cannot write twice; the declaration does not outlive it, and counts for nothing after a write", async () => {
    const out = await withLog("lone", (d, _log, cost) => {
      const write = (v: number) => d.exec("INSERT INTO t VALUES (?)", v);
      const one = cost(() => (d.guard.loneWrite(), write(1)));
      expect(() => d.transaction(() => (d.guard.loneWrite(), write(2), write(3)))).toThrow(/declared as a single write/);
      const next = cost(() => write(4));
      const late = cost(() => (write(5), d.guard.loneWrite(), write(6)));
      return { one, next: next.guard > 0, late: late.guard, rows: d.exec("SELECT v FROM t ORDER BY v").rows.map((r) => r.v) };
    });
    expect(out).toEqual({ one: { own: 1, guard: 0, statements: 1 }, next: true, late: 2, rows: [1, 4, 5, 6] });
  });

  it("in the build that ships neither throws: the guard opens late, is closed at the end, and is counted", async () => {
    const out = await withLog("late", (d, log, cost) => {
      d.guard.strict = false;
      const write = (v: number) => d.exec("INSERT INTO t VALUES (?)", v);
      const seen: Record<string, unknown> = {};
      const open = () => [d.guard.isOpen, log().some((r) => r.open === 1)];
      d.guard.commit(1, () => d.transaction(() => write(0))); // adds the column
      seen.lone = d.guard.commit(1, () => cost(() => (d.guard.loneWrite(), write(1), (seen.first = open()), write(2), (seen.second = open()))));
      seen.record = d.guard.commit(1, () => cost(() => (write(3), d.execRecord(1, RECORD, 2), (seen.recorded = open()), write(4), (seen.after = open()))));
      return { ...seen, reopened: d.guard.reopened, end: open(), rows: d.exec("SELECT v FROM t ORDER BY v").rows.map((r) => r.v) };
    });
    expect(out).toEqual({
      first: [false, false],
      second: [true, true],
      lone: { own: 2, guard: 2, statements: 4 },
      recorded: [false, false],
      after: [true, true],
      record: { own: 3, guard: 3, statements: 6 },
      reopened: 2,
      end: [false, false],
      rows: [0, 1, 2, 3, 4],
    });
  });

  it("a commit without changes does not move the shard's version", async () => {
    const shard = "guard:no-changes";
    const later = () => api("mutation", { fn: "jobs:later", args: { label: "x" }, shard });
    expect((await later()).body.ok).toBe(true);
    await evictDurableObject(shardStub(shard));
    expect((await shardStub(shard).inspect()).version).toBe(0);
    expect((await send(shard)).body.version).toBe(1);
    expect((await later()).body.ok).toBe(true);
    await evictDurableObject(shardStub(shard));
    const { version, stats } = await shardStub(shard).inspect();
    expect({ version, reopened: stats.guardReopened }).toEqual({ version: 1, reopened: 0 });
    expect(await inside(shard, (_i, s) => s.storage.sql.exec("SELECT slot, version, open FROM _ember_changes ORDER BY slot").toArray())).toEqual([{ slot: 1, version: 1, open: null }, { slot: 2, version: 0, open: null }]);
  });
});

describe("a stored open guard", () => {
  for (const [cached, where] of [[false, "its own row"], [true, "its own row"], [false, "a used change-log slot"], [true, "a used change-log slot"], [true, "a new change-log slot"]] as const) {
    it(`stops the shard at boot (${cached ? "cached" : "uncached"}, on ${where}), and is still there after requests, an alarm and a socket`, async () => {
      const shard = `guard:stored-${cached}-${where.replaceAll(" ", "-")}`;
      const stub = shardStub(shard);
      expect((await send(shard)).body.ok).toBe(true);
      await stub.enqueueJob(shard, { fn: "messages:send", args: { channel: "g", body: "job" }, runAt: Date.now() + 86_400_000 });
      await catalogued(shard);
      await storeOpenGuard(shard, where);
      const before = await dump(shard);
      const id = (await inside(shard, (_i, s) => s.id.toString()));
      if (!cached) forgetVerifiedInIsolate(id);
      await evictDurableObject(stub);

      const refusal = { code: "PartialWrite" };
      expect(await stub.status(shard)).toMatchObject({ ready: false, migrationError: refusal });
      const m = await send(shard, "refused");
      expect(m.status).toBe(400);
      expect(m.body.error).toMatchObject(refusal);
      expect((await api("query", { fn: "messages:list", args: { channel: "g" }, shard })).body.error).toMatchObject(refusal);
      const c = await connect(shard);
      await c.waitFor((x) => x.t === "err" && x.code === "PartialWrite");
      await hello(c);
      c.send({ t: "mut", mid: "1", fn: "messages:send", args: { channel: "g", body: "ws" } } as never);
      await c.waitFor((x) => x.t === "mres" && (x as unknown as { error?: { code?: string } }).error?.code === "PartialWrite");
      c.close();
      expect(await stub.enqueueJob(shard, { fn: "messages:send", args: { channel: "g", body: "job2" }, runAt: 0 }).then(() => null, (e: unknown) => e)).toMatchObject(refusal);
      // The alarm keeps itself armed and touches nothing.
      await inside(shard, async (i, s) => {
        await i.alarm();
        expect(await s.storage.getAlarm()).toBeGreaterThan(Date.now());
      });
      // Every later boot finds it again.
      await evictDurableObject(stub);
      expect(await stub.status(shard)).toMatchObject({ ready: false, migrationError: refusal });
      expect(await dump(shard)).toEqual(before);

      // The operator's exit (a restore: test/restore.test.ts) leaves no open guard, and the shard serves.
      await inside(shard, (_i, s) => CLOSE_ALL.forEach((q) => void s.storage.sql.exec(q)));
      await evictDurableObject(stub);
      expect(await list(shard)).toEqual(["x"]);
    });
  }

  it("a connection that does not check foreign keys is refused too (TransactionGuardOff)", async () => {
    const shard = "guard:fk-off";
    expect((await send(shard)).body.ok).toBe(true);
    await catalogued(shard);
    const before = await dump(shard);
    await inside(shard, async (i, s) => {
      s.storage.sql.exec("PRAGMA foreign_keys = OFF");
      await i.boot();
    });
    expect(await shardStub(shard).status(shard)).toMatchObject({ ready: false, migrationError: { code: "TransactionGuardOff" } });
    expect((await send(shard, "refused")).body.error.code).toBe("TransactionGuardOff");
    expect(await dump(shard)).toEqual(before);
    await evictDurableObject(shardStub(shard));
    expect(await list(shard)).toEqual(["x"]);
  });
});

/** `POST /api/_ember/<path>` or, without a body, `GET`. */
const admin = async (path: string, body?: unknown) => {
  const res = await SELF.fetch(`http://ember/api/_ember/${path}`, { method: body === undefined ? "GET" : "POST", headers: { authorization: "Bearer admin-secret", "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> & { error?: { code: string; message: string } } };
};
const accept = (shard: string, by: unknown = "ada") => admin("partial-write/accept", { shard, by });
const rowsOf = (shard: string, sql: string) => inside(shard, (_i, s) => s.storage.sql.exec(sql).toArray());

describe("the data of a stopped shard is accepted", () => {
  for (const where of Object.keys(OPEN) as Array<keyof typeof OPEN>) {
    it(`the mark on ${where}: the shard runs again with its documents, a new epoch and a record of who did it`, async () => {
      const shard = `guard:accept-${where.replaceAll(" ", "-")}`;
      expect((await send(shard)).body.ok).toBe(true);
      const epoch = (await shardStub(shard).inspect()).epoch;
      const documents = await rowsOf(shard, "SELECT * FROM messages");
      await storeOpenGuard(shard, where);
      await evictDurableObject(shardStub(shard));
      expect((await send(shard)).body.error.code).toBe("PartialWrite");

      // Not `optPlain`'s and the other plain indexes, which are full; a sparse one cannot tell.
      const staged = [{ table: "messages", index: "search_body", kind: "search" }, { table: "optSparse", index: "by_k", kind: "db" }];
      const r = await accept(shard, "  ada  ");
      expect(r).toMatchObject({ status: 200, body: { ok: true, shard, accepted: { by: "ada", undo: expect.stringMatching(/^[0-9a-f]{8}-/) as string, at: expect.any(Number) as number }, staged, refused: null } });
      expect(await rowsOf(shard, "SELECT * FROM messages")).toEqual(documents);
      expect(await rowsOf(shard, "SELECT open FROM _ember_guard WHERE open IS NOT NULL UNION ALL SELECT open FROM _ember_changes WHERE open IS NOT NULL")).toEqual([]);
      expect((await shardStub(shard).inspect()).epoch).not.toBe(epoch);
      expect((await send(shard, "after")).body.ok).toBe(true);
      expect(await list(shard)).toEqual(["x", "after"]);

      // The record stays, and there is nothing to accept twice.
      await evictDurableObject(shardStub(shard));
      expect(await shardStub(shard).status(shard)).toMatchObject({ migrationError: null, accepted: [{ by: "ada" }] });
      expect(await accept(shard)).toMatchObject({ status: 409, body: { error: { code: "not_stopped" } } });
    });
  }

  it("the search index is filled again, from the documents, by the shard's own alarm", async () => {
    const shard = "guard:accept-search";
    for (const body of ["apple", "banana"]) expect((await send(shard, body)).body.ok).toBe(true);
    await inside(shard, (_i, s) => {
      // The index lost a document, and holds one that is not there.
      s.storage.sql.exec("INSERT INTO messages__search_body (messages__search_body) VALUES ('delete-all')");
      s.storage.sql.exec("INSERT INTO messages__search_body (rowid, body) VALUES (7, 'ghost')");
    });
    await storeOpenGuard(shard, "its own row");
    await evictDurableObject(shardStub(shard));
    expect((await accept(shard)).body).toMatchObject({ ok: true });
    for (let n = 0; n < 50 && (await shardStub(shard).status(shard)).staged.length; n++) await (runDurableObjectAlarm(shardStub(shard)), sleep(20));
    expect(await shardStub(shard).status(shard)).toMatchObject({ ready: true, staged: [] });
    expect(await rowsOf(shard, "SELECT m.body FROM messages__search_body f JOIN messages m ON m._rowid = f.rowid WHERE f.messages__search_body MATCH 'apple OR banana' ORDER BY m.body")).toEqual([{ body: "apple" }, { body: "banana" }]);
    expect(await rowsOf(shard, "SELECT rowid FROM messages__search_body WHERE messages__search_body MATCH 'ghost'")).toEqual([]);
  });

  it("file references are counted again: a file a document still names is not collected", async () => {
    const shard = "guard:accept-files";
    const { gcGraceMs } = config.files!;
    config.files!.gcGraceMs = 600_000; // the one that no document names is still there to look at, however long this takes
    onTestFinished(() => void (config.files!.gcGraceMs = gcGraceMs!));
    const ids: string[] = [];
    for (let n = 0; n < 2; n++) {
      const t = (await api("mutation", { fn: "files:generate", args: {}, shard })).body.value as { storageId: string };
      ids.push(t.storageId);
      await inside(shard, (_i, s) => void s.storage.sql.exec("UPDATE _files SET state = 'ready' WHERE id = ?", t.storageId));
    }
    expect((await api("mutation", { fn: "files:add", args: { title: "kept", file: ids[0] }, shard })).body.ok).toBe(true);
    // As a transaction stopped between a document and its count leaves them. No alarm between that and the guard: it would collect the file.
    await byHand(shardStub(shard), async () => {
      await inside(shard, (_i, s) => {
        s.storage.sql.exec("UPDATE _files SET refcount = 0, zero_since = 1 WHERE id = ?", ids[0]!);
        s.storage.sql.exec("UPDATE _files SET refcount = 1, zero_since = NULL WHERE id = ?", ids[1]!);
      });
      await storeOpenGuard(shard, "its own row");
      await evictDurableObject(shardStub(shard));
    });
    expect((await accept(shard)).body).toMatchObject({ ok: true, refcounts: 1 });
    const files = await rowsOf(shard, "SELECT id, refcount, zero_since IS NULL AS held FROM _files");
    expect(files.find((f) => f.id === ids[0])).toMatchObject({ refcount: 1, held: 1 });
    expect(files.find((f) => f.id === ids[1])).toMatchObject({ refcount: 0, held: 0 });
  });

  it("the sockets of the stopped shard are closed as after a restore, so their clients come back under the new epoch", async () => {
    const shard = "guard:accept-socket";
    expect((await send(shard)).body.ok).toBe(true);
    await storeOpenGuard(shard, "a used change-log slot");
    await evictDurableObject(shardStub(shard));
    const c = await connect(shard);
    await c.waitFor((x) => x.t === "err" && x.code === "PartialWrite");
    const closed = new Promise<number>((resolve) => c.ws.addEventListener("close", (e) => resolve(e.code)));
    expect((await accept(shard)).body).toMatchObject({ ok: true });
    expect(await closed).toBe(1012);
  });

  it("objects a half-saved schema change lost are made again, though the schema's version is the same", async () => {
    const shard = "guard:accept-objects";
    expect((await send(shard)).body.ok).toBe(true);
    const objects = "SELECT name FROM sqlite_master WHERE name LIKE 'messages\\_\\_%' ESCAPE '\\' ORDER BY name";
    const before = await rowsOf(shard, objects);
    const [index] = await rowsOf(shard, "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'messages' AND sql IS NOT NULL LIMIT 1");
    await inside(shard, (_i, s) => void s.storage.sql.exec(`DROP INDEX "${String(index!.name)}"`));
    await storeOpenGuard(shard, "its own row");
    await evictDurableObject(shardStub(shard));
    expect((await accept(shard)).body).toMatchObject({ ok: true, refused: null });
    expect(await rowsOf(shard, objects)).toEqual(before);
    for (let n = 0; n < 50 && (await shardStub(shard).status(shard)).staged.length; n++) await (runDurableObjectAlarm(shardStub(shard)), sleep(20));
    expect(await list(shard)).toEqual(["x"]);
    // Once: the next boot does not check again.
    expect(await rowsOf(shard, "SELECT k FROM _ember_rt_meta WHERE k = 'verify_schema'")).toEqual([]);
  });

  for (const [name, sql, message] of [
    ["a table of the schema", "DROP TABLE messages", /was replacing "messages", which is gone/],
    ["the jobs", "DROP TABLE _jobs", /The jobs of this shard are gone/],
  ] as const) {
    it(`refused, and nothing written, when the transaction dropped ${name} and nothing has its rows`, async () => {
      const shard = `guard:accept-gone-${name.length}`;
      expect((await send(shard)).body.ok).toBe(true);
      await inside(shard, (_i, s) => void s.storage.sql.exec(sql));
      await storeOpenGuard(shard, "its own row");
      await evictDurableObject(shardStub(shard));
      const before = await dump(shard);
      const r = await accept(shard);
      expect(r).toMatchObject({ status: 409, body: { error: { code: "PartialWrite" } } });
      expect(r.body.error!.message).toMatch(message);
      expect(r.body.error!.message).toMatch(/Only a restore brings the shard back/);
      expect(await dump(shard)).toEqual(before);
      expect((await send(shard)).body.error.code).toBe("PartialWrite");
    });
  }

  it("a table whose rows are all in the copy that was replacing it is finished, and so are the jobs", async () => {
    const shard = "guard:accept-copies";
    expect((await send(shard)).body.ok).toBe(true);
    await inside(shard, async (i, s) => {
      await (i as unknown as Shard).enqueueJob(shard, { fn: "messages:send", args: {}, runAt: Date.now() + 3_600_000, jobId: "kept" } as never);
      s.storage.sql.exec("ALTER TABLE messages RENAME TO messages__compacting");
      s.storage.sql.exec("ALTER TABLE _jobs RENAME TO _jobs_v3");
    });
    await storeOpenGuard(shard, "its own row");
    await evictDurableObject(shardStub(shard));
    expect((await accept(shard)).body).toMatchObject({ ok: true, refused: null });
    expect(await list(shard)).toEqual(["x"]);
    expect(await rowsOf(shard, "SELECT job_id FROM _jobs WHERE job_id = 'kept'")).toHaveLength(1);
  });

  it("a shard stopped for another reason, or tables of a newer runtime, are not this operator's to accept", async () => {
    const shard = "guard:accept-other";
    expect((await send(shard)).body.ok).toBe(true);
    await inside(shard, async (i, s) => {
      s.storage.sql.exec("PRAGMA foreign_keys = OFF");
      await i.boot();
    });
    expect(await accept(shard)).toMatchObject({ status: 409, body: { error: { code: "TransactionGuardOff" } } });
    await evictDurableObject(shardStub(shard));
    await inside(shard, (_i, s) => void s.storage.sql.exec("UPDATE _ember_rt_meta SET v = '999' WHERE k = 'rt_schema'"));
    await storeOpenGuard(shard, "its own row");
    await evictDurableObject(shardStub(shard));
    const before = await dump(shard);
    expect(await accept(shard)).toMatchObject({ status: 409, body: { error: { code: "RuntimeSchemaTooNew" } } });
    expect(await dump(shard)).toEqual(before);
  });

  it("needs to know who accepts", async () => {
    for (const by of [undefined, "", "  ", 7, "a\nb", "x".repeat(201)]) expect(await admin("partial-write/accept", { shard: "guard:accept-who", by })).toMatchObject({ status: 400, body: { error: { code: "bad_request" } } });
    expect(await admin("partial-write/accept")).toMatchObject({ status: 405 });
    expect(await admin("partial-write/accept", { shard: "??", by: "ada" })).toMatchObject({ status: 400, body: { error: { code: "bad_shard" } } });
  });

  it("the Worker dies before the restart: the shard's alarm restarts it", async () => {
    const shard = "guard:accept-alone";
    expect((await send(shard)).body.ok).toBe(true);
    await storeOpenGuard(shard, "its own row");
    await evictDurableObject(shardStub(shard));
    // Both before that alarm, which is due a second after the first.
    const [one, two] = await byHand(shardStub(shard), async () => [await shardStub(shard).acceptPartialWrite(shard, "ada"), await shardStub(shard).acceptPartialWrite(shard, "bob")]);
    expect(two).toEqual(one);
    for (let n = 0; n < 200 && (await shardStub(shard).status(shard).catch(() => null))?.migrationError !== null; n++) await sleep(50);
    expect(await shardStub(shard).status(shard)).toMatchObject({ migrationError: null, accepted: [{ by: "ada" }] });
    expect((await send(shard, "after")).body.ok).toBe(true);
  });
});

it("a brand-new shard whose connection does not check foreign keys says so", async () => {
  const shard = "guard:fk-new";
  await inside(shard, async (i, s) => {
    await s.storage.deleteAll(); // no `_ember_rt_meta` yet
    forgetVerifiedInIsolate(s.id.toString());
    s.storage.sql.exec("PRAGMA foreign_keys = OFF");
    await i.boot();
  });
  expect(await shardStub(shard).status(shard)).toMatchObject({ ready: false, migrationError: { code: "TransactionGuardOff" } });
});

describe("a commit the platform refuses", () => {
  /** The next transaction of the shard is never closed, as if the isolate had been stopped inside it. */
  const breakNext = (shard: string) =>
    inside(shard, (i) => {
      i.driver.guard.beforeCommit = () => undefined;
      const exec = i.driver.exec.bind(i.driver);
      i.driver.execRecord = (slot, sql, ...params) => void exec(sql.replace("open = NULL", "open = 1"), slot, ...params);
    });

  it("saves nothing, resets the shard, and tells the caller what happened without naming a cause for sure", async () => {
    const shard = "guard:refused";
    expect((await send(shard, "kept")).body.ok).toBe(true);
    await breakNext(shard);
    const r = await send(shard, "lost");
    expect(r.status).toBe(503);
    expect(r.body.error.message).toBe(`${shard} was reset before a transaction finished, possibly by its memory limit: nothing of that transaction was saved; this mutation may have run if it had finished before: retry`);
    expect(await list(shard)).toEqual(["kept"]);
    expect((await send(shard, "again")).body.ok).toBe(true);
    expect(await list(shard)).toEqual(["kept", "again"]);
  });

  it("an action whose mutation met it gets the same text", async () => {
    const shard = "guard:refused-action";
    expect((await send(shard, "kept")).body.ok).toBe(true);
    await breakNext(shard);
    const res = await SELF.fetch("http://ember/api/action", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ fn: "actions:combo", args: { channel: "g" }, shard }) });
    const body = (await res.json()) as { ok: boolean; error: { message: string } };
    expect(body.ok).toBe(false);
    expect(body.error.message).toBe("the shard was reset before a transaction finished, possibly by its memory limit: nothing of that transaction was saved; the call may have run if it had finished before");
    expect(await list(shard)).toEqual(["kept"]);
  });

  /** An admin (or storage) request's answer, and what every route owes the caller of a refused commit: 503, retry. */
  const post = async (path: string, body: unknown, raw?: string) => {
    const res = await SELF.fetch(`http://ember${path}`, { method: "POST", headers: { authorization: "Bearer admin-secret", "content-type": "application/json" }, body: raw ?? JSON.stringify(body) });
    return { status: res.status, retryAfter: res.headers.get("retry-after"), body: (await res.json()) as { ok: boolean; value?: unknown; error?: { code: string; message: string } } };
  };
  const RESET = "was reset before a transaction finished, possibly by its memory limit: nothing of that transaction was saved";
  const refusedAnswer = { status: 503, retryAfter: "1", body: { ok: false, error: { code: "unavailable", message: `the shard ${RESET}: retry` } } };

  // The admin routes have no answer of their own for what a shard's RPC throws: it leaves them for the Worker's `failed`,
  // but for the routes of the next test. These stand for the others, each really refused by workerd.
  for (const [name, path, body, raw] of [
    ["import/batch", "import/batch", (shard: string, id: string) => ({ shard, table: "messages", deletes: [id] })],
    ["data/insert", "data/insert", (shard: string) => ({ shard, table: "messages", doc: { channel: "g", body: "lost" } })],
    ["jobs/run", "jobs/run", (shard: string) => ({ shard, fn: "messages:send", args: { channel: "g", body: "lost" } })],
    ["run", "run", (shard: string) => ({ shard, fn: "messages:send", args: { channel: "g", body: "lost" } })],
    ["files/upload", "files/upload", () => null, "bytes"],
  ] as Array<[string, string, (shard: string, id: string) => unknown, string?]>) {
    it(`POST /api/_ember/${name} answers 503 and retry, not an internal error`, async () => {
      const shard = `guard:refused-${name.replace("/", "-")}`;
      expect((await send(shard, "kept")).body.ok).toBe(true);
      const [doc] = (await api("query", { fn: "messages:list", args: { channel: "g" }, shard })).body.value as Array<{ _id: string }>;
      expect((await post("/api/_ember/import/begin", { shard, tables: ["messages"] })).body).toMatchObject({ ok: true });
      await breakNext(shard);
      const url = `/api/_ember/${path}${raw === undefined ? "" : `?shard=${shard}`}`;
      expect(await post(url, body(shard, doc!._id), raw)).toEqual(refusedAnswer);
      expect(await list(shard)).toEqual(["kept"]);
      // The same request again, as told.
      expect((await post(url, body(shard, doc!._id), raw)).body).toMatchObject({ ok: true });
    });
  }

  it("the routes that answer a shard's throw themselves leave this one to the Worker; a restore says it may be scheduled", async () => {
    // The platform's error as a stub throws it, with no mark; also as a throw of the object's own code would come.
    const refusal = (remote: boolean) => Object.assign(new Error("Durable Object was reset because the following constraints were violated: FOREIGN KEY constraint failed"), remote ? { remote: true } : {});
    const shard = "guard:refused-own-catch";
    const proto = await inside(shard, (i) => Object.getPrototypeOf(i) as Record<string, unknown>);
    const kept = { replicas: config.replicas, restorePrepare: proto.restorePrepare, inspect: proto.inspect, fileUploadTarget: proto.fileUploadTarget, fileFail: proto.fileFail };
    try {
      for (const remote of [false, true]) {
        const refuse = () => Promise.reject(refusal(remote));
        Object.assign(proto, { restorePrepare: refuse, inspect: refuse, fileFail: refuse });
        config.replicas = { tables: [], sources: { "global:main": () => ({ replicaStatus: refuse, replicaResync: refuse, replicaMigration: refuse }) } } as unknown as NonNullable<typeof config.replicas>;
        const get = async (path: string) => {
          const res = await SELF.fetch(`http://ember/api/_ember/${path}`, { headers: { authorization: "Bearer admin-secret" } });
          return { status: res.status, retryAfter: res.headers.get("retry-after"), body: await res.json() };
        };
        for (const path of [`inspect?shard=${shard}`, "replicas", "replicas/migration"]) expect([path, await get(path)]).toEqual([path, refusedAnswer]);
        expect(await post("/api/_ember/replicas/resync", { all: true })).toEqual(refusedAnswer);

        const ticket = (await api("mutation", { fn: "files:generate", args: { size: 6_000_000, multipart: true, contentType: "text/plain" }, shard })).body.value as { storageId: string; token: string };
        const upload = { shard, storageId: ticket.storageId, token: ticket.token };
        const created = (await post("/api/storage/multipart", { ...upload, op: "create" })).body as unknown as { uploadId: string };
        expect(await post("/api/storage/multipart", { ...upload, op: "abort", uploadId: created.uploadId })).toEqual(refusedAnswer);

        const r = await post("/api/_ember/restore", { shard, bookmark: `0000000a-0000000b-0000000c-${"a".repeat(32)}` });
        expect(r).toMatchObject({ status: 503, retryAfter: null, body: { ok: false, error: { code: "unavailable" } } });
        expect(r.body.error!.message).toBe(`${shard} ${RESET}; the restore may have been scheduled before: look at GET /api/_ember/status before asking again`);
      }
    } finally {
      const { replicas, ...methods } = kept;
      Object.assign(proto, methods);
      config.replicas = replicas;
    }
  });

  it("a migration it undoes is not remembered as done: the next boot in the same isolate migrates", async () => {
    const shard = "guard:migration";
    expect((await send(shard)).body.ok).toBe(true);
    const version = () => inside(shard, (_i, s) => s.storage.sql.exec("SELECT v FROM _ember_rt_meta WHERE k = 'schema_version'").toArray()[0]?.v);
    const current = await version();
    await inside(shard, async (i, s) => {
      s.storage.sql.exec("UPDATE _ember_rt_meta SET v = 'older' WHERE k = 'schema_version'");
      await s.storage.sync();
      forgetVerifiedInIsolate(s.id.toString());
      // The boot's last transaction stays open: its whole turn is undone.
      i.driver.guard.beforeCommit = () => undefined;
      await i.boot();
      await sleep(50);
    }).then(
      () => expect.unreachable("the object was reset"),
      () => undefined,
    );
    expect(await version()).toBe(current);
    expect(await list(shard)).toEqual(["x"]);
  });
});

describe("a stored alarm in the past", () => {
  // One the platform still retries is left alone: writing it again restarts the platform's count of retries and its
  // backoff. One older than any retry was dropped, or never kept, after refused commits: a new one is set.
  for (const [name, ago, kept] of [["a retry may be pending", 60_000, true], ["no retry of it can be left", 6 * 60_000, false]] as const) {
    it(`${kept ? "stays while" : "is set to now when"} ${name}: by the boot's arm and by the hold`, async () => {
      const out = await inside(`guard:past-${ago}`, async (i, s) => {
        await s.storage.deleteAlarm();
        const past = Date.now() - ago;
        // The next job is an hour away: an arm that took its time would lose the overdue turn.
        s.storage.sql.exec("INSERT INTO _jobs(run_at, fn, args, kind, max_attempts, created_at, updated_at, job_id) VALUES (?, 'messages:send', '{}', 'mutation', 5, 0, 0, 'later')", Date.now() + 3_600_000);
        const arm = (how: () => void) => {
          i.resetAlarmCache();
          i.storedAlarm = past;
          i.lastArmed = undefined;
          how();
          return i.storedAlarm === past ? "kept" : Math.abs(i.storedAlarm! - Date.now()) < 5_000 ? "now" : i.storedAlarm;
        };
        const seen = { all: arm(() => i.armEarlier(true)), due: arm(() => i.armEarlier(false)), hold: null as unknown, future: 0 };
        // The hold: a puller that may want an earlier turn keeps the stored alarm.
        i.pullUnknown = () => true;
        seen.hold = arm(() => i.armAlarm());
        const at = (i.storedAlarm = Date.now() + 1_000);
        i.lastArmed = undefined;
        i.armAlarm();
        return { ...seen, future: i.storedAlarm - at };
      });
      expect(out).toEqual(kept ? { all: "kept", due: "kept", hold: "kept", future: 0 } : { all: "now", due: "now", hold: "now", future: 0 });
    });
  }
});

describe("a commit and the alarm it needs", () => {
  type Armed = Inner & { publish(...a: unknown[]): void; insertJob(j: unknown): string | null; unarmed: boolean };
  /** The shard idle with no alarm, as if its last turn found nothing left to do. */
  const idle = (shard: string) =>
    inside(shard, async (i, s) => {
      s.storage.sql.exec("DELETE FROM _ember_rt_meta WHERE k = 'next_maint'");
      await s.storage.deleteAlarm();
      i.storedAlarm = null;
      i.lastArmed = null;
      i.resetAlarmCache();
      await s.storage.sync();
    });
  /**
   * Stops the object right after its next transaction: what that turn does after it (publishing, arming) never happens, and
   * what the transaction kept is on disk. As a kill in `publish`, which re-runs subscriptions, would.
   */
  const killAfterNext = (shard: string) =>
    inside(shard, (i, s) => {
      const real = i.driver.transaction.bind(i.driver);
      i.driver.transaction = <T>(fn: () => T): T => {
        const r = real(fn);
        if (i.driver.depth === 0) {
          i.driver.transaction = real;
          i.armAlarm = () => undefined;
          (i as Armed).publish = () => undefined;
          void s.storage.sync().then(() => s.abort("killed after the commit"));
        }
        return r;
      };
    });
  const alarmOf = (shard: string) => inside(shard, (_i, s) => s.storage.getAlarm());

  for (const [name, run] of [
    ["a mutation that creates an upload", (shard: string) => api("mutation", { fn: "files:generate", args: {}, shard })],
    ["the upload RPC", (shard: string) => shardStub(shard).fileGenerateUpload(shard, {})],
  ] as const) {
    it(`${name}: killed right after the transaction, the row keeps the alarm of its collection`, async () => {
      const shard = `guard:armed-${name.length}`;
      expect((await send(shard)).body.ok).toBe(true);
      await idle(shard);
      await killAfterNext(shard);
      await Promise.resolve(run(shard)).then(
        () => undefined,
        () => undefined,
      );
      await sleep(50);
      const out = await inside(shard, async (_i, s) => ({ files: s.storage.sql.exec("SELECT COUNT(*) AS n FROM _files").toArray()[0]!.n, alarm: await s.storage.getAlarm() }));
      expect(out).toEqual({ files: 1, alarm: expect.any(Number) as number });
    });
  }

  it("a transaction that rolls back after arming leaves neither the alarm nor the memory of it", async () => {
    const shard = "guard:armed-rollback";
    expect((await send(shard)).body.ok).toBe(true);
    await idle(shard);
    const memory = await inside(shard, (i) => {
      const real = i.armAlarm.bind(i);
      i.armAlarm = () => {
        real();
        i.armAlarm = real;
        throw new Error("after the arm");
      };
      const r = (i as unknown as Shard).fileGenerateUpload(shard, {});
      return r.then((x) => ({ ok: x.ok, stored: i.storedAlarm, last: i.lastArmed }));
    });
    expect(memory).toEqual({ ok: false, stored: null, last: undefined });
    expect(await alarmOf(shard)).toBeNull();
    // The next one arms: nothing in memory says it was done.
    expect((await shardStub(shard).fileGenerateUpload(shard, {})).ok).toBe(true);
    expect(await alarmOf(shard)).toEqual(expect.any(Number));
  });

  it("a commit the platform refuses takes its alarm back", async () => {
    const shard = "guard:armed-refused";
    expect((await send(shard)).body.ok).toBe(true);
    await idle(shard);
    await inside(shard, (i) => void (i.driver.guard.beforeCommit = () => undefined));
    await shardStub(shard).fileGenerateUpload(shard, {}).then(
      () => undefined,
      () => undefined,
    );
    await sleep(50);
    expect(await alarmOf(shard)).toBeNull();
  });

  it("enqueueJob, one statement of its own, arms before its row", async () => {
    const shard = "guard:armed-enqueue";
    expect((await send(shard)).body.ok).toBe(true);
    await idle(shard);
    const runAt = Date.now() + 3_600_000;
    const seen = await inside(shard, async (i) => {
      const a = i as Armed;
      const real = a.insertJob.bind(a);
      let at: number | null = 0;
      a.insertJob = (j) => ((at = i.storedAlarm), real(j));
      await (i as unknown as Shard).enqueueJob(shard, { fn: "messages:send", args: { channel: "g", body: "job" }, runAt });
      return at;
    });
    expect(seen).toBe(runAt);
    expect(await alarmOf(shard)).toBe(runAt);
  });

  it("a boot that finds work and no alarm arms at its first request, in an isolate that knows the shard too", async () => {
    const shard = "guard:unarmed";
    expect((await send(shard)).body.ok).toBe(true);
    const runAt = Date.now() + 3_600_000;
    await idle(shard);
    /** What the first request after a wake would look for, and the rows it reads. */
    const looks = async (cached: boolean) => {
      const id = await inside(shard, (_i, s) => s.id.toString());
      if (!cached) forgetVerifiedInIsolate(id);
      await evictDurableObject(shardStub(shard));
      return inside(shard, (i) => {
        const pending = (i as Armed).unarmed;
        const rows = i.driver.rowsRead;
        (i as unknown as { setShardName(n: string): void }).setShardName(shard);
        return { pending, after: (i as Armed).unarmed, read: i.driver.rowsRead - rows };
      });
    };
    // With nothing to arm: what every wake of an idle shard pays.
    expect(await looks(true)).toEqual({ pending: true, after: false, read: 2 });
    expect(await looks(false)).toEqual({ pending: true, after: false, read: 2 });
    // Neither the jobs that ended nor the files in use add to it.
    await inside(shard, async (_i, s) => {
      for (let k = 0; k < 30; k++) {
        s.storage.sql.exec("INSERT INTO _jobs(run_at, fn, args, kind, state, max_attempts, created_at, updated_at, job_id) VALUES (1, 'messages:send', '{}', 'mutation', ?, 5, 0, 0, ?)", ["success", "failed", "canceled"][k % 3]!, `ended${k}`);
        s.storage.sql.exec("INSERT INTO _files(id, key, token, state, refcount, created_at, updated_at) VALUES (?, ?, 't', 'ready', 1, 0, 0)", `f${k}`, `k${k}`);
      }
      await s.storage.sync();
    });
    expect(await looks(true)).toEqual({ pending: true, after: false, read: 2 });
    expect(await alarmOf(shard)).toBeNull();
    // What a runtime before the guard could leave behind: the job without its alarm.
    await inside(shard, async (_i, s) => {
      s.storage.sql.exec("INSERT INTO _jobs(run_at, fn, args, kind, max_attempts, created_at, updated_at, job_id) VALUES (?, 'messages:send', '{}', 'mutation', 5, 0, 0, 'lost')", runAt);
      await s.storage.sync();
      forgetVerifiedInIsolate(s.id.toString());
    });
    await evictDurableObject(shardStub(shard));
    expect(await alarmOf(shard)).toBeNull(); // the boot itself sets none
    expect(await list(shard)).toEqual(["x"]);
    expect(await alarmOf(shard)).toBe(runAt);
  });

  it("a job killed at the platform's last try, in an isolate that lives on, runs after a request that commits nothing", async () => {
    const shard = "guard:last-try";
    expect((await send(shard)).body.ok).toBe(true);
    await shardStub(shard).enqueueJob(shard, { fn: "messages:send", args: { channel: "g", body: "job" }, runAt: Date.now() + 3_600_000 });
    await inside(shard, async (i, s) => {
      s.storage.sql.exec("UPDATE _jobs SET run_at = 1");
      await s.storage.sync();
      const real = i.driver.transaction.bind(i.driver);
      i.driver.transaction = (fn) =>
        real(() => {
          const r = fn();
          if (s.storage.sql.exec("SELECT 1 FROM _jobs WHERE state = 'success'").toArray().length) s.abort("killed in the job's transaction");
          return r;
        });
    });
    await runDurableObjectAlarm(shardStub(shard)).catch(() => undefined);
    // The kill took that try's writes back. It was the last one: the platform leaves no alarm (R25: `null` in 6 of 6).
    await inside(shard, async (_i, s) => {
      await s.storage.deleteAlarm();
      await s.storage.sync();
    });
    await evictDurableObject(shardStub(shard));
    const left = await inside(shard, async (_i, s) => ({ alarm: await s.storage.getAlarm(), jobs: s.storage.sql.exec("SELECT state FROM _jobs").toArray(), version: s.storage.sql.exec("SELECT MAX(version) AS v FROM _ember_changes").toArray()[0]!.v }));
    expect(left).toEqual({ alarm: null, jobs: [{ state: "pending" }], version: 1 });
    expect(await list(shard)).toEqual(["x"]);
    expect(await alarmLate(shardStub(shard))).toBe(0);
    await soon(async () => (await list(shard)).length >= 2);
    expect(await list(shard)).toEqual(["x", "job"]);
    expect(await inside(shard, (_i, s) => s.storage.sql.exec("SELECT state FROM _jobs").toArray())).toEqual([{ state: "success" }]);
  });

  it("so does a socket's message: a hibernated client that only subscribes may be all the instance hears", async () => {
    const shard = "guard:unarmed-ws";
    expect((await send(shard)).body.ok).toBe(true);
    const c = await connect(shard);
    await hello(c);
    await idle(shard);
    const runAt = Date.now() + 3_600_000;
    await inside(shard, async (_i, s) => {
      s.storage.sql.exec("INSERT INTO _jobs(run_at, fn, args, kind, max_attempts, created_at, updated_at, job_id) VALUES (?, 'messages:send', '{}', 'mutation', 5, 0, 0, 'lost')", runAt);
      await s.storage.sync();
      forgetVerifiedInIsolate(s.id.toString());
    });
    await evictDurableObject(shardStub(shard));
    c.send({ t: "sub", qid: 1, fn: "messages:list", args: { channel: "g" } } as never);
    await c.waitFor((m) => m.t === "snap");
    expect(await alarmOf(shard)).toBe(runAt);
    c.close();
  });
});
