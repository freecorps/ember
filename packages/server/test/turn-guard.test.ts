// The guard of the objects that are no app shard (src/turn-guard.ts, docs/design/partial-writes.md §4, #493), over
// node:sqlite. A killed transaction runs no rollback, and the platform commits what it had written: here a test asks SQLite
// to, halfway. Stopped turns of the real objects: packages/runtime/test/turn-guard-objects.test.ts.
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { guarded, GUARD_CLOSE, GUARD_DDL, GUARD_OPEN, isSavedHalfway, type SavedHalfway } from "../src/turn-guard.ts";

/** A Durable Object's storage: `transactionSync` nests as savepoints. */
function storage(db = new DatabaseSync(":memory:")) {
  let depth = 0;
  const log: string[] = [];
  return {
    db,
    log,
    sql: {
      exec(q: string, ...p: unknown[]) {
        log.push(q);
        const rows = db.prepare(q).all(...(p as never[]));
        return { toArray: () => rows as Record<string, unknown>[] };
      },
    },
    transactionSync<T>(fn: () => T): T {
      const top = depth === 0;
      const name = `s${depth}`;
      db.exec(top ? "BEGIN" : `SAVEPOINT ${name}`);
      depth++;
      try {
        const r = fn();
        db.exec(top ? "COMMIT" : `RELEASE ${name}`);
        return r;
      } catch (e) {
        db.exec(top ? "ROLLBACK" : `ROLLBACK TO ${name}; RELEASE ${name}`);
        throw e;
      } finally {
        depth--;
      }
    },
  };
}
const of = (s: ReturnType<typeof storage>) => guarded(s as never, "the test") as unknown as { sql: { exec(q: string, ...p: unknown[]): { toArray(): Record<string, unknown>[] } }; transaction<T>(fn: () => T): T; savedHalfway: SavedHalfway | null };
const A = "INSERT INTO t VALUES ('a')";
const B = "INSERT INTO t VALUES ('b')";
const made = () => {
  const s = storage();
  s.db.exec("CREATE TABLE t (x)");
  return s;
};
/** A second copy of the module, as a bundle with two versions of the package holds. */
const secondCopy = async () => {
  vi.resetModules();
  const copy = await import("../src/turn-guard.ts");
  expect(copy.guarded).not.toBe(guarded);
  return copy;
};
const rows = (s: ReturnType<typeof storage>) => s.db.prepare("SELECT x FROM t ORDER BY rowid").all().map((r) => (r as { x: string }).x);
/** Whether SQLite would commit what the open transaction holds now. */
const commits = (s: ReturnType<typeof storage>) => {
  try {
    s.db.exec("COMMIT");
  } catch (e) {
    expect(String(e)).toContain("FOREIGN KEY constraint failed");
    return false;
  }
  s.db.exec("BEGIN");
  return true;
};

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("guarded", () => {
  it("SQLite refuses the transaction from before its first write to after its last", () => {
    const s = made();
    const { sql, transaction } = of(s);
    const seen: boolean[] = [];
    transaction(() => {
      sql.exec("SELECT 1");
      seen.push(commits(s));
      sql.exec(A);
      seen.push(commits(s));
      sql.exec(B);
      seen.push(commits(s));
    });
    expect(seen).toEqual([true, false, false]);
    expect(rows(s)).toEqual(["a", "b"]);
    transaction(() => sql.exec(A));
    expect(rows(s)).toEqual(["a", "b", "a"]);
  });

  it("a transaction that writes costs two rows; one that reads, or a write outside one, nothing", () => {
    const s = made();
    const { sql, transaction } = of(s);
    transaction(() => sql.exec(A));
    const changes = () => Number((s.db.prepare("SELECT total_changes() AS n").get() as { n: number }).n);
    let before = changes();
    s.log.length = 0;
    transaction(() => [sql.exec(A), sql.exec(B)]);
    expect(changes() - before).toBe(4);
    expect(s.log).toEqual([GUARD_OPEN, A, B, GUARD_CLOSE]); // its tables only the first time
    before = changes();
    s.log.length = 0;
    transaction(() => sql.exec("SELECT x FROM t"));
    sql.exec(A);
    expect(changes() - before).toBe(1);
    expect(s.log).toEqual(["SELECT x FROM t", A]);
  });

  it("a savepoint that opened it and rolled back closed it again; one that ended well leaves it to its parent", () => {
    const s = made();
    const { sql, transaction } = of(s);
    const failing = () => {
      expect(() =>
        transaction(() => {
          sql.exec(B);
          throw new Error("no");
        }),
      ).toThrow("no");
    };
    transaction(() => {
      failing();
      sql.exec(A);
      expect(commits(s)).toBe(false);
    });
    transaction(() => {
      transaction(() => sql.exec(A));
      failing();
      expect(commits(s)).toBe(false);
    });
    expect(rows(s)).toEqual(["a", "a"]);
    failing();
    expect(rows(s)).toEqual(["a", "a"]);
  });

  it("a second call for the same storage, or for what the first returned, is the same guard", () => {
    const s = made();
    const first = of(s);
    expect(of({ ...s, transactionSync: s.transactionSync })).toBe(first);
    expect(guarded({ sql: first.sql, transactionSync: first.transaction } as never, "another")).toBe(first);
  });

  it("is one guard for two copies of the module: neither closes the other's", async () => {
    const s = made();
    const one = of(s);
    const two = (await secondCopy()).guarded(s as never, "the other copy") as unknown as typeof one;
    const seen: boolean[] = [];
    one.transaction(() => {
      one.sql.exec(A);
      two.transaction(() => two.sql.exec(B));
      seen.push(commits(s));
    });
    expect(seen).toEqual([false]);
    expect(rows(s)).toEqual(["a", "b"]);
  });

  it("goes on when a transaction around it took its tables away", () => {
    const s = made();
    const { sql, transaction } = of(s);
    expect(() =>
      s.transactionSync(() => {
        transaction(() => sql.exec(A));
        throw new Error("the one around it");
      }),
    ).toThrow("the one around it");
    transaction(() => sql.exec(B));
    expect(rows(s)).toEqual(["b"]);
  });

  /** A mark that a killed transaction left committed. */
  const saveHalfway = (s: ReturnType<typeof storage>) => {
    s.db.exec("PRAGMA foreign_keys = OFF");
    s.db.exec(GUARD_DDL);
    s.db.exec("INSERT INTO _ember_guard VALUES (1, 1)");
    s.db.exec("PRAGMA foreign_keys = ON");
  };

  it("a transaction saved halfway stays recorded and is logged at every start, whatever is written later; the object goes on", () => {
    vi.useFakeTimers({ now: Date.UTC(2026, 0, 1) });
    const [first, last] = [Date.UTC(2026, 0, 1), Date.UTC(2026, 0, 3)];
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const s = made();
    expect(of(s).savedHalfway).toBe(null);
    expect(isSavedHalfway(s.sql)).toBe(false);
    expect(error).not.toHaveBeenCalled();
    saveHalfway(s);
    expect(isSavedHalfway(s.sql)).toBe(true);
    /** The object starts again: another storage over the same database. */
    const start = () => {
      error.mockClear();
      const again = storage(s.db);
      const g = of(again);
      g.transaction(() => g.sql.exec(A));
      return { found: g.savedHalfway, logged: error.mock.calls.map((c) => String(c[0])), still: isSavedHalfway(again.sql) };
    };
    const once = { found: { first, last: first, times: 1 }, logged: [expect.stringMatching(/a transaction of the test was saved halfway \(found 2026-01-01T00:00:00.000Z\): /)], still: true };
    expect(start()).toEqual(once);
    vi.setSystemTime(Date.UTC(2026, 0, 2));
    expect(start()).toEqual(once);
    vi.setSystemTime(last);
    s.db.exec("PRAGMA foreign_keys = OFF; UPDATE _ember_guard SET open = 1 WHERE one = 1; PRAGMA foreign_keys = ON");
    expect(start()).toEqual({ found: { first, last, times: 2 }, logged: [expect.stringMatching(/\(found 2026-01-03T00:00:00.000Z, 2 times since 2026-01-01T00:00:00.000Z\)/)], still: true });
    expect(rows(s)).toEqual(["a", "a", "a"]);
  });

  it("an object that cannot record what it found says so and goes on", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const s = made();
    saveHalfway(s);
    const { exec } = s.sql;
    s.sql.exec = (q, ...p) => {
      if (q.startsWith("UPDATE OR REPLACE")) throw new Error("disk I/O error");
      return exec(q, ...p);
    };
    const g = of(s);
    expect(g.savedHalfway).toMatchObject({ times: 1 });
    expect(error.mock.calls.map((c) => String(c[0]))).toEqual([expect.stringMatching(/the test could not read or record/), expect.stringMatching(/was saved halfway \(found /)]);
    g.transaction(() => g.sql.exec(A));
    expect(rows(s)).toEqual(["a"]);
  });
});
