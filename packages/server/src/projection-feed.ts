// What an index bucket owes `global:main` (docs/design/projections.md §2.1, #249 slice B4), over SQL: per projection with a named
// target, the shards whose row changed, and how far `global:main` came. Names only: the rows are read when it asks. The
// decisions are projection-hop.ts. Every method runs in the caller's transaction.

import type { SqlRow, SqlValue } from "./driver.ts";
import { feedAfter, feedAnswered, feedOwes, HOP_FEED_MAX, HOP_PAGE, heardOf, type HopAnswer, type HopAsk, type HopFeed } from "./projection-hop.ts";

/** From the first change to the notice, and between two notices of a bucket. After it, 2, 4, 8 … s while nobody asks. */
export const HOP_NOTICE_MS = 1_000;
export const HOP_NOTICE_MAX_MS = 60_000;

/** Whether a reader finds a row there: also one of an earlier build, which goes with the sweep and is news only then. */
const there = (r: "OLD" | "NEW" | "o"): string => `(${r}.gone IS NULL AND ${r}.failing < 2)`;
/**
 * An entry for `NEW` or `OLD`, if a feed follows its projection. No `ON CONFLICT`: an `INSERT OR REPLACE` puts its own rule in the
 * place of what a trigger says.
 */
const entry = (r: "OLD" | "NEW", changed: string, held = ""): string =>
  `INSERT INTO _ember_proj_news (proj, shard) SELECT f.proj, ${r}.shard FROM _ember_gidx_indexes i JOIN _ember_proj_feed f ON f.proj = i.index_id${held}
     WHERE i.ix = ${r}.ix AND ${changed} AND NOT EXISTS (SELECT 1 FROM _ember_proj_news n WHERE n.proj = f.proj AND n.shard = ${r}.shard);`;
/** `NEW` is not what a reader saw before. */
const differs = (was: "OLD" | "o"): string => `(${there("NEW")} AND (${was}.version <> NEW.version OR ${was}.value <> NEW.value OR (${was}.build < i.ready AND NEW.build >= i.ready)))`;

/**
 * **The entries are written by triggers.** An index bucket can run an earlier version for a while (a gradual deploy, a rollback),
 * which knows no feed, takes rows and forgets tenants. The triggers are in the file, so it leaves its entries too.
 */
export const PROJECTION_FEED_DDL: readonly string[] = [
  // `HopFeed`. `outs`: the shards of the last answer, as JSON, whose entries it took. `next_at`: when the next notice goes out. Null: nothing is owed, or
  // whoever wrote the entries knows no notices (`OWED`).
  "CREATE TABLE IF NOT EXISTS _ember_proj_feed (proj TEXT PRIMARY KEY, token TEXT NOT NULL, before TEXT, seen INTEGER NOT NULL, outs TEXT NOT NULL, next_at REAL, tries INTEGER NOT NULL) WITHOUT ROWID",
  "CREATE TABLE IF NOT EXISTS _ember_proj_news (proj TEXT NOT NULL, shard TEXT NOT NULL, PRIMARY KEY (proj, shard)) WITHOUT ROWID",
  // Before: the row that an `INSERT OR REPLACE` takes the place of is still there, and no `DELETE` trigger tells of it.
  `CREATE TRIGGER IF NOT EXISTS _ember_proj_put BEFORE INSERT ON _ember_proj BEGIN
     ${entry("NEW", `(COALESCE(${there("o")}, 0) <> ${there("NEW")} OR ${differs("o")})`, " LEFT JOIN _ember_proj o ON o.ix = NEW.ix AND o.shard = NEW.shard")} END`,
  `CREATE TRIGGER IF NOT EXISTS _ember_proj_set AFTER UPDATE OF build, version, value, gone, failing ON _ember_proj BEGIN
     ${entry("NEW", `(${there("OLD")} <> ${there("NEW")} OR ${differs("OLD")})`)} END`,
  `CREATE TRIGGER IF NOT EXISTS _ember_proj_del AFTER DELETE ON _ember_proj WHEN ${there("OLD")} BEGIN
     ${entry("OLD", "1")} END`,
  // The projection was removed, or its finished build taken back, and rows that a reader did not get count again: the feed starts over.
  `CREATE TRIGGER IF NOT EXISTS _ember_proj_anew AFTER UPDATE OF index_id, ready ON _ember_gidx_indexes WHEN OLD.index_id IS NOT NULL AND (NEW.index_id IS NOT OLD.index_id OR NEW.ready < OLD.ready) BEGIN
     DELETE FROM _ember_proj_news WHERE proj = OLD.index_id;
     UPDATE _ember_proj_feed SET token = lower(hex(randomblob(12))), before = NULL, seen = 0, outs = '[]' WHERE proj = OLD.index_id; END`,
];

/** `feedOwes`, of a feed without a time for its notice. */
const OWED = "(seen = 0 OR EXISTS (SELECT 1 FROM _ember_proj_news n WHERE n.proj = _ember_proj_feed.proj))";
const waitOf = (tries: number): number => Math.min(HOP_NOTICE_MAX_MS, HOP_NOTICE_MS * 2 ** tries);

/** What `global:main` asks a bucket. */
export type ProjectionHopAsk = { proj: string; version: number; ask: HopAsk };
/** A row as it gets there. `value`: `map`'s, as the JSON text that the bucket has: an argument of a mutation cannot have the keys of a bigint or bytes. */
export type ProjectionHopRow = { shard: string; value: string };
/** A notice for one projection, with what tells whether anybody asked since. */
export type HopNotice = { proj: string; token: string; next: number; tries: number };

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

  /** After whatever writes rows, in its transaction: when the notice for the new entries goes out. */
  owe(at: number): void {
    if (this.exec(`UPDATE _ember_proj_feed SET next_at = ?, tries = 0 WHERE next_at IS NULL AND ${OWED} RETURNING 1 AS x`, at + HOP_NOTICE_MS).length) this.owed();
  }

  /**
   * `global:main` has no table for the projection. Whoever follows it again has no token. Nothing happens if somebody asked since the
   * notice went out: then another version of `global:main`, which has the table, reads this feed.
   */
  drop({ proj, token, next, tries }: HopNotice): void {
    if (this.exec("DELETE FROM _ember_proj_feed WHERE proj = ? AND token = ? AND next_at = ? AND tries = ? RETURNING 1 AS x", proj, token, next, tries).length) this.clear(proj);
  }

  /** When a notice is due (null: nothing is owed). At once for what an earlier version left without a time. */
  nextAt(): number | null {
    const at = this.exec(`SELECT MIN(COALESCE(next_at, 0)) AS at FROM _ember_proj_feed WHERE next_at IS NOT NULL OR ${OWED}`)[0]!.at;
    return at === null || at === undefined ? null : Number(at);
  }

  /**
   * The notice that is due: for every projection that is owed something, since a bucket gives one for all. It counts as given
   * before it goes out. A feed that nobody came for starts over once it is too long.
   */
  notice(at: number): HopNotice[] {
    const due = this.nextAt();
    if (due === null || due > at) return [];
    return this.exec(`SELECT proj FROM _ember_proj_feed WHERE next_at IS NOT NULL OR ${OWED} ORDER BY proj`).map((r) => {
      const proj = r.proj as string;
      let f = this.load(proj)!;
      if (this.exec("SELECT 1 AS x FROM _ember_proj_news WHERE proj = ? LIMIT 1 OFFSET ?", proj, HOP_FEED_MAX).length) {
        this.clear(proj);
        f = { ...f, token: this.nonce(), before: null, seen: false, outs: [] };
      }
      const [next, tries] = [at + waitOf(f.tries), f.tries + 1];
      this.save(proj, { ...f, next, tries });
      return { proj, token: f.token, next, tries };
    });
  }

  /** The answer to `global:main`. `rows`: those of the shards named, or the first `limit` after a name. */
  answer({ proj, ask }: ProjectionHopAsk, rows: (of: { names: readonly string[] } | { after: string; limit: number }) => ProjectionHopRow[], at: number): HopAnswer<ProjectionHopRow> {
    const was = this.load(proj);
    const heard = heardOf(was, ask.token);
    let feed = feedAfter(was, ask.token, this.nonce);
    // Only a receipt says that `global:main` can use what it gets. While it cannot, the notices go on coming more slowly.
    const tries = heard === "last" ? 0 : (was?.tries ?? 0);
    if (heard === "unknown") {
      this.clear(proj);
      this.save(proj, { ...feed, outs: [], next: at + waitOf(tries), tries });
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
    if (owes || feed.token !== was!.token || !was!.seen || was!.next !== null || was!.outs.length) this.save(proj, { ...feed, outs, next: owes ? at + waitOf(tries) : null, tries });
    return { token: feed.token, rows: found, gone, next };
  }
}
