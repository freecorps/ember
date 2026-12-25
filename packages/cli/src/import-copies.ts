// The rows of `.replicated()` tables that sit in a shard's copy and not at their source, `global:main` (#456). An import of an earlier
// version could put them there. No import and no export takes a copy's rows, so nothing but these checks would tell of them.
import { DocSetHash, REPLICATED_SOURCE, type ImportExportPage } from "@freecorps/ember-server";
import type { AdminClient } from "./import-convex.ts";

/** Rows of one copy that its source does not have: how many, and the ids of the first of them. */
export type Unsourced = { rows: number; ids: string[]; /** The copy could not ask its source for changes: they may be rows that the source has deleted. */ unchecked?: true };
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
  `warning: ${shard}: ${table}: ${u.rows} row(s) of this copy are not at the source, ${REPLICATED_SOURCE} (${u.ids.join(", ")}${u.rows > u.ids.length ? ", ..." : ""})${u.unchecked ? `, or not any more: the copy is behind, and could not ask ${REPLICATED_SOURCE} for changes just now` : ""}: ${end}`;

/** What an export or an import leaves out, in words, from the shards that have such rows; null: nothing. */
export function copiesLack(shards: ReadonlyArray<{ name: string; unsourced?: Record<string, Unsourced> }>): string | null {
  const all = shards.flatMap((s) => Object.entries(s.unsourced ?? {}).map(([table, u]) => `${u.rows} of ${table} in ${s.name}`));
  if (!all.length) return null;
  return (
    `rows of .replicated() tables are in a shard's copy and not at the source, ${REPLICATED_SOURCE} (${all.slice(0, 10).join(", ")}${all.length > 10 ? ", ..." : ""}; named above), and are left out: ` +
    `write them in ${REPLICATED_SOURCE}, which sends them to every shard, and repeat. A copy that is only behind its source, which has deleted them, says the same until it hears of it`
  );
}

/**
 * How long a copy may take to hear of a deletion at its source: the pull layout's publisher waits 1 s, and a head read is reused for 3 s. In
 * the push layout a delivery takes less, unless it is failing.
 */
const SETTLE_MS = 6_000;
/** What this computer's clock and that of an environment may differ by. */
const CLOCKS_MS = 60_000;

/**
 * What is known of a source. `ids`: those it had when its rows were last read (`stale`: its hash is another by now). It has lacked every other
 * one since `at`, the first time they were read, but for those it lost: since `lost`. This outlives a change of the source, so that one that
 * changes all the time does not cost a wait for each shard.
 */
type Source = { hash: DocSetHash; ids?: Set<string>; stale?: boolean; at: number; lost: Map<string, number> };

/** The copies of a running environment against their source. */
export class LiveCopies {
  private readonly sources = new Map<string, Source>();
  private readonly admin: AdminClient;
  private readonly now: () => number;
  private readonly wait: (ms: number) => Promise<void>;
  constructor(admin: AdminClient, o: { now?: () => number; wait?: (ms: number) => Promise<void> } = {}) {
    this.admin = admin;
    this.now = o.now ?? Date.now;
    this.wait = o.wait ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  /** `checked` false: the shard could not ask what its source has now (`pull`). */
  private async hash(shard: string, table: string, pull = false): Promise<{ hash: DocSetHash; checked: boolean }> {
    const hash = new DocSetHash();
    let checked = true;
    for (let after: number | null = 0; after !== null; ) {
      const ask = { shard, table, after: String(after), limit: "2000", ...(pull && !after ? { pull: "1" } : {}) };
      const p: { count: number; sum: string; next: number | null; checked?: boolean } = await this.admin.call("GET", `/api/_ember/import/hash?${new URLSearchParams(ask)}`);
      hash.merge(p);
      checked &&= p.checked !== false;
      after = p.next;
    }
    return { hash, checked };
  }

  private async *rows(shard: string, table: string): AsyncGenerator<{ _id: string; _creationTime?: number }> {
    for (let after: number | null = 0; after !== null; ) {
      const p: ImportExportPage = await this.admin.call("GET", `/api/_ember/import/export?${new URLSearchParams({ shard, table, after: String(after), limit: "1000", blobs: "1" })}`);
      for (const d of p.docs) yield d as { _id: string; _creationTime: number };
      after = p.next;
    }
  }

  private async read(source: Source, table: string): Promise<Set<string>> {
    const ids = new Set<string>();
    for await (const { _id } of this.rows(REPLICATED_SOURCE, table)) ids.add(_id);
    const now = this.now();
    for (const id of source.ids ?? []) if (!ids.has(id)) source.lost.set(id, now);
    source.at = Math.min(source.at, now);
    source.stale = false;
    return (source.ids = ids);
  }

  /**
   * The rows of a copy that its source does not have. Most copies hash as the source does, and no row is read. Both change meanwhile: a row
   * counts only if the source, read after the copy, does not have it, and did not have it some seconds before the copy last asked for changes.
   */
  async check(shard: string, table: string): Promise<Unsourced | null> {
    let found = await this.lacking(shard, table);
    if (found && found.checked && !found.settled) {
      await this.wait(found.at + SETTLE_MS - this.now());
      found = await this.lacking(shard, table, new Set(found.ids));
    }
    return found && { rows: found.ids.length, ids: found.ids.slice(0, IDS_NAMED), ...(found.checked ? {} : { unchecked: true as const }) };
  }

  /** `among`: of these alone. `at`: the source did not have them then. `settled`: nor, long enough before the copy asked for changes. */
  private async lacking(shard: string, table: string, among?: ReadonlySet<string>): Promise<{ ids: string[]; at: number; checked: boolean; settled: boolean } | null> {
    let source = this.sources.get(table);
    if (!source) this.sources.set(table, (source = { hash: (await this.hash(REPLICATED_SOURCE, table)).hash, at: Infinity, lost: new Map() }));
    const asked = this.now();
    const copy = await this.hash(shard, table, true);
    if (same(copy.hash, source.hash)) return null;
    // The source may be the one that changed, since an earlier shard's turn.
    const { hash } = await this.hash(REPLICATED_SOURCE, table);
    if (!same(hash, source.hash)) {
      source.hash = hash;
      source.stale = true;
      if (same(copy.hash, hash)) return null;
    }
    const had = source.ids && !source.stale ? source.ids : await this.read(source, table);
    const found: Array<{ _id: string; _creationTime?: number }> = [];
    for await (const { _id, _creationTime } of this.rows(shard, table)) if (!had.has(_id) && (!among || among.has(_id))) found.push({ _id, ...(_creationTime === undefined ? {} : { _creationTime }) });
    if (!found.length) return null;
    // A row written since the source was read is there now.
    const has = await this.read(source, table);
    const now = this.now();
    const ids: string[] = [];
    let at = 0;
    for (const { _id, _creationTime = 0 } of found) {
      const lost = source.lost.get(_id);
      // Deleted there a moment ago: it says nothing of this copy, and a wait for each such row would be one for every shard.
      if (has.has(_id) || (lost !== undefined && lost + SETTLE_MS > asked)) continue;
      ids.push(_id);
      // One made since the first read may have come and gone between two of them.
      at = Math.max(at, lost ?? (_creationTime > source.at - CLOCKS_MS ? now : source.at));
    }
    return ids.length ? { ids, at, checked: copy.checked, settled: asked >= at + SETTLE_MS } : null;
  }
}

const same = (a: DocSetHash, b: DocSetHash): boolean => a.count === b.count && a.sum === b.sum;
