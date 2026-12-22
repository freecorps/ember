// The guard of the objects that are no app shard (src/turn-guard.ts, docs/design/partial-writes.md §4, #493), over
// node:sqlite. A killed transaction runs no rollback, and the platform commits what it had written: here a test asks SQLite
// to, halfway. Stopped turns of the real objects: packages/runtime/test/turn-guard-objects.test.ts.
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { guarded, GUARD_CLOSE, GUARD_DDL, GUARD_OPEN } from "../src/turn-guard.ts";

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
const of = (s: ReturnType<typeof storage>) => guarded(s as never, "the test") as unknown as { sql: { exec(q: string, ...p: unknown[]): { toArray(): Record<string, unknown>[] } }; transaction<T>(fn: () => T): T };
const A = "INSERT INTO t VALUES ('a')";
const B = "INSERT INTO t VALUES ('b')";
const made = () => {
  const s = storage();
  s.db.exec("CREATE TABLE t (x)");
  return s;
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

afterEach(() => vi.restoreAllMocks());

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

  it("a transaction saved halfway is logged at the next start, once, and the object goes on", () => {
    const s = made();
    s.db.exec("PRAGMA foreign_keys = OFF");
    s.db.exec(GUARD_DDL);
    s.db.exec("INSERT INTO _ember_guard VALUES (1, 1)");
    s.db.exec("PRAGMA foreign_keys = ON");
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { sql, transaction } = of(s);
    expect(error).toHaveBeenCalledOnce();
    expect(String(error.mock.calls[0]![0])).toMatch(/a transaction of the test was saved halfway/);
    transaction(() => sql.exec(A));
    expect(rows(s)).toEqual(["a"]);
    of(storage(s.db));
    expect(error).toHaveBeenCalledOnce();
  });
});
