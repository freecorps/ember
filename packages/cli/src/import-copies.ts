// The rows of `.replicated()` tables that sit in a shard's copy and not at their source, `global:main` (#456). An import of an earlier
// version could put them there. No import and no export takes a copy's rows, so nothing but these checks would tell of them.
import { DocSetHash, REPLICATED_SOURCE, type ImportExportPage } from "@freecorps/ember-server";
import type { AdminClient } from "./import-convex.ts";

/** Rows of one copy that its source does not have: how many, and the ids of the first of them. */
export type Unsourced = { rows: number; ids: string[] };
const IDS_NAMED = 5;

/** The ids of `rows` that `source` does not have. The ids of the source are in memory, the rows are not. */
export async function unsourced(rows: AsyncIterable<{ _id: string }>, source: ReadonlySet<string>): Promise<Unsourced | null> {
  const out: Unsourced = { rows: 0, ids: [] };
  for await (const { _id } of rows) {
    if (source.has(_id)) continue;
    out.rows++;
    if (out.ids.length < IDS_NAMED) out.ids.push(_id);
  }
  return out.rows ? out : null;
}

/** `of`: what the row is not in, or not taken to. */
export const unsourcedLine = (shard: string, table: string, u: Unsourced, end: string): string =>
  `warning: ${shard}: ${table}: ${u.rows} row(s) of this copy are not at the source, ${REPLICATED_SOURCE} (${u.ids.join(", ")}${u.rows > u.ids.length ? ", ..." : ""}): ${end}`;

/** What an export or an import leaves out, in words, from the shards that have such rows; null: nothing. */
export function copiesLack(shards: ReadonlyArray<{ name: string; unsourced?: Record<string, Unsourced> }>): string | null {
  const all = shards.flatMap((s) => Object.entries(s.unsourced ?? {}).map(([table, u]) => `${u.rows} of ${table} in ${s.name}`));
  if (!all.length) return null;
  return (
    `rows of .replicated() tables are in a shard's copy and not at the source, ${REPLICATED_SOURCE} (${all.slice(0, 10).join(", ")}${all.length > 10 ? ", ..." : ""}; named above), and are left out: ` +
    `write them in ${REPLICATED_SOURCE}, which sends them to every shard, and repeat. A copy that is only behind its source, which has deleted them, says the same for a moment`
  );
}

/** The copies of a running environment against their source. */
export class LiveCopies {
  private readonly hashes = new Map<string, DocSetHash>();
  private readonly ids = new Map<string, Set<string>>();
  private readonly admin: AdminClient;
  constructor(admin: AdminClient) {
    this.admin = admin;
  }

  private async hash(shard: string, table: string): Promise<DocSetHash> {
    const h = new DocSetHash();
    for (let after: number | null = 0; after !== null; ) {
      const p: { count: number; sum: string; next: number | null } = await this.admin.call("GET", `/api/_ember/import/hash?${new URLSearchParams({ shard, table, after: String(after), limit: "2000" })}`);
      h.merge(p);
      after = p.next;
    }
    return h;
  }

  private async *rows(shard: string, table: string): AsyncGenerator<{ _id: string }> {
    for (let after: number | null = 0; after !== null; ) {
      const p: ImportExportPage = await this.admin.call("GET", `/api/_ember/import/export?${new URLSearchParams({ shard, table, after: String(after), limit: "1000", blobs: "1" })}`);
      for (const d of p.docs) yield d as { _id: string };
      after = p.next;
    }
  }

  private async source(table: string, again = false): Promise<Set<string>> {
    let ids = this.ids.get(table);
    if (!ids || again) {
      ids = new Set();
      for await (const { _id } of this.rows(REPLICATED_SOURCE, table)) ids.add(_id);
      this.ids.set(table, ids);
    }
    return ids;
  }

  /** Most copies hash as their source does, and no row of theirs is sent here. */
  async check(shard: string, table: string): Promise<Unsourced | null> {
    let source = this.hashes.get(table);
    if (!source) this.hashes.set(table, (source = await this.hash(REPLICATED_SOURCE, table)));
    const copy = await this.hash(shard, table);
    if (copy.count === source.count && copy.sum === source.sum) return null;
    const found = await unsourced(this.rows(shard, table), await this.source(table));
    // A row written since the source was read is there now.
    return found && unsourced(this.rows(shard, table), await this.source(table, true));
  }
}
