// #225. Local to one owner. The parent index, row, and locator evidence
// change in the writer's savepoint. No network, separate transaction or row-move protocol.
import { rangeFor } from "@freecorps/ember-values";
import { q, type SqlDriver, type SqlRow, type SqlValue } from "./driver.ts";
import { childrenOf } from "./groups.ts";
import { initialLocator, makeRangeChild } from "./range-ids.ts";
import { exception, localProof } from "./range-placement.ts";
import type { PointAccess } from "./range-access.ts";
import type { PointSource } from "./range-point.ts";
import type { SchemaManifest } from "./schema.ts";
import { CLASSIC_STORAGE, keyColumn } from "./storage.ts";

export const forwardTable = "_ember_range_forwards";
export const forwardSql = `CREATE TABLE "${forwardTable}" (
  tbl TEXT NOT NULL, id TEXT NOT NULL, assigned INTEGER NOT NULL CHECK (assigned BETWEEN 0 AND 65535),
  deleted INTEGER NOT NULL CHECK (deleted IN (0, 1)), PRIMARY KEY (tbl, id)
) STRICT`;

export type PlacementReader = { exec(sql: string, ...params: SqlValue[]): SqlRow[] };

type Tx = PlacementReader & {
  rows: Map<string, SqlRow> | undefined;
  docs(n: number): void;
  rangeSql?: { access?: PointAccess | undefined } | undefined;
};

function save(tx: Tx, table: string, id: string, token: number) {
  const entry = exception(initialLocator(id, "child"), token, false);
  if (entry) {
    tx.exec(`INSERT INTO "${forwardTable}" VALUES (?, ?, ?, ?) ON CONFLICT(tbl, id)
      DO UPDATE SET assigned = excluded.assigned, deleted = excluded.deleted`, table, id, entry.token, Number(entry.deleted));
  } else {
    // Reinsert or reattach at the locator after an earlier exception.
    tx.exec(`DELETE FROM "${forwardTable}" WHERE tbl = ? AND id = ?`, table, id);
  }
}

/** Only after admission and table/id validation, in the same turn as the application read.
 * The result proves placement of this id, never authorization to return the document. */
export function childPlacement(driver: SqlDriver, table: string, id: string, asked: number, source: PointSource) {
  return storedPlacement((sql, ...args) => driver.exec(sql, ...args).rows, table, id, asked, source);
}

export function storedPlacement(exec: Tx["exec"], table: string, id: string, asked: number, source: PointSource) {
  const row = exec(`SELECT _token FROM ${q(table)} WHERE _id = ?`, id)[0];
  const f = exec(`SELECT assigned, deleted FROM "${forwardTable}" WHERE tbl = ? AND id = ?`, table, id)[0];
  return localProof(initialLocator(id, "child"), asked, source, row && { token: Number(row._token), value: id },
    f && { token: Number(f.assigned), deleted: f.deleted === 1 });
}

/** Check the first declared point even when the handler never reads it.
 * Only the initial full-space owner may omit bounds. A deleted forward still
 * needs its last assignment on this disk. */
export function checkInitialPoint(driver: SqlDriver, manifest: SchemaManifest,
  point: { table: string; id: string } | null, token: number, bounds?: { lo: number; hi: number }) {
  if (!point || !manifest.tables[point.table]?.within) return;
  if (bounds && (token < bounds.lo || token >= bounds.hi)) throw new Error("Nonlocal child locator");
  const proof = childPlacement(driver, point.table, point.id, token, "locator");
  if (proof.kind === "unknown") throw new Error("Inconsistent initial child placement");
  if (bounds && proof.kind === "forward" && (proof.token < bounds.lo || proof.token >= bounds.hi))
    throw new Error("Nonlocal child placement");
}

export class RangeGroups {
  readonly childId = makeRangeChild;
  private readonly children;
  constructor(manifest: SchemaManifest) {
    this.children = childrenOf(manifest);
  }

  remove(tx: Tx, table: string, id: string) {
    // A direct id needs no tombstone. An exception keeps its last assignment.
    tx.exec(`UPDATE "${forwardTable}" SET deleted = 1 WHERE tbl = ? AND id = ?`, table, id);
  }

  /** An insertion may bring back a missing intermediate parent. A new root always
   * hashes to the same token, so it never needs to visit the children it left behind. */
  place(tx: Tx, table: string, id: string, token: number) {
    save(tx, table, id, token);
    for (const edge of this.children.get(table) ?? []) {
      const key = q(keyColumn({ name: edge.index, fields: [edge.field] }, CLASSIC_STORAGE)!);
      const { lo, hi } = rangeFor([id]);
      // The full key ends in time and id. Only _token changes, so the cursor stays valid.
      let from = lo;
      for (;;) {
        const batch = tx.exec(`SELECT _id, _token FROM ${q(edge.child)}
          WHERE ${key} > ? AND ${key} < ? ORDER BY ${key} LIMIT 64`, from, hi);
        tx.docs(batch.length);
        for (const row of batch) {
          const child = String(row._id);
          tx.rangeSql?.access?.groupPoint(tx, edge.child, child);
          if (row._token === token) continue;
          tx.exec(`UPDATE ${q(edge.child)} SET _token = ? WHERE _id = ?`, token, child);
          tx.rows?.delete(child);
          this.place(tx, edge.child, child, token);
        }
        if (batch.length < 64) break;
        // The index may include large application fields. Fetch only the cursor's key.
        from = tx.exec(`SELECT ${key} AS k FROM ${q(edge.child)} WHERE _id = ?`, batch[batch.length - 1]!._id!)[0]!.k as Uint8Array;
      }
    }
  }
}
