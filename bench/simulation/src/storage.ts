// A Durable Object's storage over node:sqlite. What a turn writes is one implicit transaction, open until the platform makes it
// durable (`flush`): a crash rolls it back, as on Cloudflare, and nothing that the object sent after those writes has left yet
// (object.ts holds it: the output gate).
import { DatabaseSync, type StatementSync } from "node:sqlite";

type Value = null | number | string | Uint8Array;
interface Kept {
  stmt: StatementSync;
  names: string[];
  write: boolean;
}

const READ = /^\s*(?:SELECT|PRAGMA|EXPLAIN|WITH\b(?![\s\S]*\b(?:INSERT|UPDATE|DELETE|REPLACE)\b))/i;
const bind = (p: unknown): Value => (p instanceof ArrayBuffer ? new Uint8Array(p) : p === undefined ? null : (p as Value));
/** DO SQLite gives a BLOB as an ArrayBuffer. */
const given = (x: unknown): unknown => (x instanceof Uint8Array ? x.slice().buffer : x);

/** `SqlStorageCursor`, read whole at once. */
class Cursor {
  private i = 0;
  constructor(
    readonly columnNames: string[],
    private readonly rows: unknown[][],
    readonly rowsWritten: number,
  ) {}
  get rowsRead(): number {
    return this.rows.length;
  }
  private object(r: unknown[]): Record<string, unknown> {
    return Object.fromEntries(this.columnNames.map((n, i) => [n, r[i]]));
  }
  next(): { done: boolean; value?: Record<string, unknown> } {
    const r = this.rows[this.i++];
    return r ? { done: false, value: this.object(r) } : { done: true };
  }
  toArray(): Record<string, unknown>[] {
    const out = this.rows.slice(this.i).map((r) => this.object(r));
    this.i = this.rows.length;
    return out;
  }
  one(): Record<string, unknown> {
    if (this.rows.length !== 1) throw new Error(`Expected exactly one result from SQL query, but got ${this.rows.length}`);
    return this.toArray()[0]!;
  }
  *raw(): IterableIterator<unknown[]> {
    while (this.i < this.rows.length) yield this.rows[this.i++]!;
  }
  *[Symbol.iterator](): IterableIterator<Record<string, unknown>> {
    while (this.i < this.rows.length) yield this.object(this.rows[this.i++]!);
  }
}

export class Disk {
  private readonly db = new DatabaseSync(":memory:");
  private readonly kept = new Map<string, Kept>();
  private savepoints = 0;
  /** Written and not durable yet. */
  dirty = false;
  /** The first write since the last flush. */
  onDirty: () => void = () => {};

  constructor() {
    this.db.exec("PRAGMA foreign_keys = ON; BEGIN");
  }

  touched(): void {
    if (this.dirty) return;
    this.dirty = true;
    this.onDirty();
  }

  exec(sql: string, ...params: unknown[]): Cursor {
    let k = this.kept.get(sql);
    if (!k) {
      // SQLite knows where the first statement ends. A semicolon in a literal (range:entry;)
      // or trigger body belongs to that statement. Only a script needs exec instead of a cursor.
      const stmt = this.db.prepare(sql);
      if (params.length === 0 && sql.slice(stmt.sourceSQL.length).trim()) {
        this.touched();
        this.db.exec(sql);
        this.kept.clear();
        return new Cursor([], [], 0);
      }
      k = { stmt, names: stmt.columns().map((c) => c.name), write: !READ.test(sql) };
      stmt.setReturnArrays(true);
      // A changed table changes the columns of `SELECT *`: a write may be DDL.
      if (k.write && /^\s*(?:CREATE|ALTER|DROP)/i.test(sql)) this.kept.clear();
      else this.kept.set(sql, k);
    }
    if (k.write) this.touched();
    const args = params.map(bind);
    if (k.names.length === 0) return new Cursor([], [], Number(k.stmt.run(...args).changes));
    const rows = (k.stmt.all(...args) as unknown as unknown[][]).map((r) => r.map(given));
    return new Cursor(k.names, rows, k.write ? rows.length : 0);
  }

  transactionSync<T>(f: () => T): T {
    const name = `s${this.savepoints++}`;
    this.db.exec(`SAVEPOINT ${name}`);
    try {
      const r = f();
      this.db.exec(`RELEASE ${name}`);
      return r;
    } catch (e) {
      this.db.exec(`ROLLBACK TO ${name}; RELEASE ${name}`);
      throw e;
    }
  }

  /** What was written becomes durable. Throws if SQLite refuses the commit (a deferred key: the runtime's transaction guard). */
  flush(): void {
    this.db.exec("COMMIT; BEGIN");
    this.dirty = false;
  }

  /** What was not durable is gone. */
  lose(): void {
    this.db.exec("ROLLBACK; BEGIN");
    this.dirty = false;
    this.kept.clear();
  }

  get size(): number {
    return Number((this.db.prepare("SELECT page_count * page_size AS n FROM pragma_page_count(), pragma_page_size()").get() as { n: number }).n);
  }

  close(): void {
    this.db.close();
  }
}
