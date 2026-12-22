// The guard against half-saved transactions in the build that ships (src/turn-guard.ts, docs/design/partial-writes.md, #493):
// the `runtime` project builds without `__EMBER_CUT_TEST__`, as a deployed Worker does. What the guard costs, what stops a
// shard whose storage holds an open one, and what callers are told when the platform refuses a commit. The sweep that
// stops every write turn at every write is test/turn-guard.test.ts (the `cut` project).
import { evictDurableObject, runInDurableObject, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { CUT_TEST_FLAG } from "../src/cut-test.ts";
import { forgetVerifiedInIsolate, type Shard } from "../src/shard.ts";
import { DoSqlDriver } from "../src/sql-driver.ts";
import { api, connect, hello, shardStub, sleep } from "./helpers.ts";

const OPEN = "INSERT INTO _ember_guard(one, open) VALUES (1, 1) ON CONFLICT(one) DO UPDATE SET open = 1";
type Inner = { boot(): Promise<void>; alarm(): Promise<void>; driver: DoSqlDriver; storedAlarm: number | null; lastArmed: number | null | undefined; armAlarm(): void; armEarlier(all: boolean): void; resetAlarmCache(): void; pullUnknown(): boolean };
const inside = <T>(shard: string, f: (i: Inner, s: DurableObjectState) => T | Promise<T>): Promise<T> => runInDurableObject(shardStub(shard), (i: Shard, s) => f(i as unknown as Inner, s));
const send = (shard: string, body = "x") => api("mutation", { fn: "messages:send", args: { channel: "g", body }, shard });
const list = async (shard: string) => ((await api("query", { fn: "messages:list", args: { channel: "g" }, shard })).body.value as Array<{ body: string }>).map((m) => m.body);

/** Every row of every table, as text. */
const dump = (shard: string) =>
  inside(shard, (_i, s) => {
    const names = s.storage.sql.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '_cf_%' AND name NOT LIKE 'sqlite_%' ORDER BY name").toArray();
    return names.map(({ name }) => `${String(name)}: ${JSON.stringify([...s.storage.sql.exec(`SELECT * FROM "${String(name)}"`).raw()], (_k, v: unknown) => (v instanceof ArrayBuffer ? [...new Uint8Array(v)] : v))}`);
  });
/** What no turn should ever leave: a committed open guard. `defer_foreign_keys` set to off forgets the violation. */
const storeOpenGuard = async (shard: string) => {
  await inside(shard, async (_i, s) => {
    s.storage.sql.exec(OPEN);
    s.storage.sql.exec("PRAGMA defer_foreign_keys = OFF");
    await s.storage.sync();
  });
};

it("the cut hook is compiled out of a normal build", () => {
  expect(CUT_TEST_FLAG).toBe(false);
});

describe("the driver's guard", () => {
  const withDriver = <T>(name: string, f: (d: DoSqlDriver, open: () => unknown) => T) =>
    runInDurableObject(shardStub(`guard:${name}`), (_i, s) => {
      const d = new DoSqlDriver(s.storage);
      d.exec("CREATE TABLE t (v INTEGER)");
      s.storage.sql.exec("DROP TABLE IF EXISTS _ember_guard");
      s.storage.sql.exec("DROP TABLE IF EXISTS _ember_never");
      return f(d, () => s.storage.sql.exec("SELECT open FROM _ember_guard").toArray()[0]?.open);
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

describe("a stored open guard", () => {
  for (const cached of [false, true]) {
    it(`stops the shard at boot (${cached ? "cached" : "uncached"}), and is still there after requests, an alarm and a socket`, async () => {
      const shard = `guard:stored-${cached}`;
      const stub = shardStub(shard);
      expect((await send(shard)).body.ok).toBe(true);
      await stub.enqueueJob(shard, { fn: "messages:send", args: { channel: "g", body: "job" }, runAt: Date.now() + 86_400_000 });
      await storeOpenGuard(shard);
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
      await inside(shard, (_i, s) => void s.storage.sql.exec("UPDATE _ember_guard SET open = NULL"));
      await evictDurableObject(stub);
      expect(await list(shard)).toEqual(["x"]);
    });
  }

  it("a connection that does not check foreign keys is refused too (TransactionGuardOff)", async () => {
    const shard = "guard:fk-off";
    expect((await send(shard)).body.ok).toBe(true);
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

describe("a commit the platform refuses", () => {
  /** The next transaction of the shard is never closed, as if the isolate had been stopped inside it. */
  const breakNext = (shard: string) => inside(shard, (i) => void (i.driver.guard.beforeCommit = () => undefined));

  it("saves nothing, resets the shard, and tells the caller what happened without naming a cause for sure", async () => {
    const shard = "guard:refused";
    expect((await send(shard, "kept")).body.ok).toBe(true);
    await breakNext(shard);
    const r = await send(shard, "lost");
    expect(r.status).toBe(503);
    expect(r.body.error.message).toBe(`${shard} was reset before a transaction finished, possibly by its memory limit: nothing of that transaction was saved`);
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
    expect(body.error.message).toBe("the shard was reset before a transaction finished, possibly by its memory limit: nothing of that transaction was saved");
    expect(await list(shard)).toEqual(["kept"]);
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

describe("a stored alarm in the past (a spent one can look set after refused commits)", () => {
  it("is not trusted by the boot's arm nor by the hold: a new one is set", async () => {
    const out = await inside("guard:spent", async (i, s) => {
      await s.storage.deleteAlarm();
      const armed = { boot: 0 as number | null, hold: 0 as number | null, future: 0 };
      const past = Date.now() - 60_000;
      s.storage.sql.exec("INSERT INTO _jobs(run_at, fn, args, kind, max_attempts, created_at, updated_at, job_id) VALUES (?, 'messages:send', '{}', 'mutation', 5, 0, 0, 'later')", Date.now() + 3_600_000);
      i.resetAlarmCache();
      i.storedAlarm = past;
      i.armEarlier(true);
      armed.boot = i.storedAlarm;
      // The hold: a puller that may want an earlier turn keeps the stored alarm, unless it is past.
      i.pullUnknown = () => true;
      i.storedAlarm = past;
      i.lastArmed = undefined;
      i.armAlarm();
      armed.hold = i.storedAlarm;
      const kept = (i.storedAlarm = Date.now() + 1_000);
      i.lastArmed = undefined;
      i.armAlarm();
      armed.future = i.storedAlarm - kept;
      return { ...armed, now: Date.now() };
    });
    expect(out.boot).toBeGreaterThan(out.now - 5_000);
    expect(out.hold).toBeGreaterThan(out.now - 5_000);
    expect(out.future).toBe(0);
  });
});
