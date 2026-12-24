// What an index bucket owes `global:main` (docs/design/projections.md §2.1, #249 slice B4), over SQL: per projection with a named
// target, the shards whose row changed, and how far `global:main` came. Names only: the rows are read when it asks. The
// decisions are projection-hop.ts. Every method runs in the caller's transaction.

import type { SqlRow, SqlValue } from "./driver.ts";
import { feedAfter, feedAnswered, feedOwes, HOP_FEED_MAX, HOP_PAGE, heardOf, type HopAnswer, type HopAsk, type HopFeed } from "./projection-hop.ts";

/** From the first change to the notice, and between two notices of a bucket. After it, 2, 4, 8 … s while nobody asks. */
export const HOP_NOTICE_MS = 1_000;
export const HOP_NOTICE_MAX_MS = 60_000;

export const PROJECTION_FEED_DDL: readonly string[] = [
  // `HopFeed`. `outs`: the shards of the last answer, as JSON, whose entries it took. `next_at`: when the next notice goes out (null: nothing is owed).
  "CREATE TABLE IF NOT EXISTS _ember_proj_feed (proj TEXT PRIMARY KEY, token TEXT NOT NULL, before TEXT, seen INTEGER NOT NULL, outs TEXT NOT NULL, next_at REAL, tries INTEGER NOT NULL) WITHOUT ROWID",
  "CREATE TABLE IF NOT EXISTS _ember_proj_news (proj TEXT NOT NULL, shard TEXT NOT NULL, PRIMARY KEY (proj, shard)) WITHOUT ROWID",
];

/** What `global:main` asks a bucket. */
export type ProjectionHopAsk = { proj: string; version: number; ask: HopAsk };
/** A row as it gets there: the value is `map`'s, as JSON. */
export type ProjectionHopRow = { shard: string; value: unknown };

type Feed = HopFeed & { outs: string[]; next: number | null; tries: number };
type Exec = (sql: string, ...p: SqlValue[]) => SqlRow[];

export class ProjectionFeed {
  constructor(
    private readonly exec: Exec,
    private readonly nonce: () => string,
    private readonly owed: () => void,
  ) {}

  private load(proj: string): Feed | undefined {
    const r = this.exec("SELECT * FROM _ember_proj_feed WHERE proj = ?", proj)[0];
    return r && { token: r.token as string, before: r.before as string | null, seen: r.seen === 1, outs: JSON.parse(r.outs as string) as string[], next: r.next_at === null ? null : Number(r.next_at), tries: Number(r.tries) };
  }
  private save(proj: string, f: Feed): void {
    this.exec("INSERT OR REPLACE INTO _ember_proj_feed (proj, token, before, seen, outs, next_at, tries) VALUES (?, ?, ?, ?, ?, ?, ?)", proj, f.token, f.before, f.seen ? 1 : 0, JSON.stringify(f.outs), f.next, f.tries);
    if (f.next !== null) this.owed();
  }
  private clear(proj: string): void {
    this.exec("DELETE FROM _ember_proj_news WHERE proj = ?", proj);
  }

  /** A shard's call says that the projection has a target. A bucket that never heard of it, or lost its data, starts a feed. */
  follow(proj: string, at: number): void {
    if (!this.load(proj)) this.save(proj, { token: this.nonce(), before: null, seen: false, outs: [], next: at + HOP_NOTICE_MS, tries: 0 });
  }

  /** What a reader sees of `shard` changed. */
  changed(proj: string, shard: string, at: number): void {
    const f = this.load(proj);
    if (!f) return;
    this.exec("INSERT INTO _ember_proj_news (proj, shard) VALUES (?, ?) ON CONFLICT DO NOTHING", proj, shard);
    if (f.next === null) this.save(proj, { ...f, next: at + HOP_NOTICE_MS, tries: 0 });
  }

  /** `global:main` does not follow the projection, or it was removed. Whoever follows it again has no token. */
  drop(proj: string): void {
    this.clear(proj);
    this.exec("DELETE FROM _ember_proj_feed WHERE proj = ?", proj);
  }

  /** When a notice is due (null: nothing is owed). */
  nextAt(): number | null {
    const at = this.exec("SELECT MIN(next_at) AS at FROM _ember_proj_feed")[0]!.at;
    return at === null || at === undefined ? null : Number(at);
  }

  /**
   * The projections of the notice that is due: every one that is owed something, since a bucket gives one notice for all. It
   * counts as given before it goes out. A feed that nobody came for starts over once it is too long.
   */
  notice(at: number): string[] {
    const due = this.nextAt();
    if (due === null || due > at) return [];
    return this.exec("SELECT proj FROM _ember_proj_feed WHERE next_at IS NOT NULL ORDER BY proj").map(({ proj }) => {
      let f = this.load(proj as string)!;
      if (this.exec("SELECT 1 AS x FROM _ember_proj_news WHERE proj = ? LIMIT 1 OFFSET ?", proj!, HOP_FEED_MAX).length) {
        this.clear(proj as string);
        f = { ...f, token: this.nonce(), before: null, seen: false, outs: [] };
      }
      this.save(proj as string, { ...f, next: at + Math.min(HOP_NOTICE_MAX_MS, HOP_NOTICE_MS * 2 ** f.tries), tries: f.tries + 1 });
      return proj as string;
    });
  }

  /** The answer to `global:main`. `rows`: those of the shards named, or the first `limit` after a name. */
  answer({ proj, ask }: ProjectionHopAsk, rows: (of: { names: readonly string[] } | { after: string; limit: number }) => ProjectionHopRow[], at: number): HopAnswer<ProjectionHopRow> {
    const was = this.load(proj);
    const heard = heardOf(was, ask.token);
    let feed = feedAfter(was, ask.token, this.nonce);
    if (heard === "unknown") {
      this.clear(proj);
      this.save(proj, { ...feed, outs: [], next: at + HOP_NOTICE_MS, tries: 0 });
      return { token: feed.token, over: true };
    }
    if (heard === "before") for (const s of was!.outs) this.exec("INSERT INTO _ember_proj_news (proj, shard) VALUES (?, ?) ON CONFLICT DO NOTHING", proj, s);
    let outs: string[] = [];
    let names: readonly string[] = [];
    let found: ProjectionHopRow[];
    let next: string | null = null;
    if ("fill" in ask) {
      found = rows({ after: ask.fill, limit: HOP_PAGE + 1 });
      if (found.length > HOP_PAGE) next = (found = found.slice(0, HOP_PAGE)).at(-1)!.shard;
    } else {
      names = "names" in ask ? ask.names : (outs = this.exec("DELETE FROM _ember_proj_news WHERE proj = ? AND shard IN (SELECT shard FROM _ember_proj_news WHERE proj = ? ORDER BY shard LIMIT ?) RETURNING shard", proj, proj, HOP_PAGE).map((r) => r.shard as string));
      found = names.length ? rows({ names }) : [];
    }
    const has = new Set(found.map((r) => r.shard));
    const gone = names.filter((s) => !has.has(s));
    if (found.length + gone.length) feed = feedAnswered(feed, this.nonce);
    const owes = feedOwes(feed, outs.length > 0 || this.exec("SELECT 1 AS x FROM _ember_proj_news WHERE proj = ? LIMIT 1", proj).length > 0);
    // A question with nothing to answer, and nothing owed before it, writes nothing.
    if (owes || feed.token !== was!.token || !was!.seen || was!.next !== null || was!.outs.length) this.save(proj, { ...feed, outs, next: owes ? at + HOP_NOTICE_MS : null, tries: 0 });
    return { token: feed.token, rows: found, gone, next };
  }
}
