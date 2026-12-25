// The hop of a projection's rows from the buckets to `global:main` as an explicit-state model (#249 slice B4, docs/design/projections.md
// §2.1), over the checker of ../directory-model. It calls the functions of packages/server/src/projection-hop.ts; only the SQL
// around them is written again here.
//
// A bucket's rows are taken as given: model.ts has how they get there. A row is a content and the `version` that made it, and a
// shard writes one, deletes it, or is forgotten, in one step. A page is one row, so that each step of a lane has a middle.
//
// **Faults are bounded, progress is not**, as in model.ts.

import * as hop from "../../../server/src/projection-hop.ts";
import type { HopAnswer, HopAsk, HopFeed, HopLane } from "../../../server/src/projection-hop.ts";
import { check, type CheckStats, type Model, type Step } from "../directory-model/checker.ts";

export const HOP_BUGS = {
  "token-is-a-counter": "the token counts the answers, so a bucket that was set back gives one that it had given before",
  "token-of-the-feed-only": "an answer to `names` or `fill` has the token of before",
  "receipt-at-the-answer": "the entries go when they are answered, not when the answer was applied",
  "receipt-takes-all": "a receipt deletes the entries that came after the answer too",
  "token-before-rows": "`global:main` keeps the token of an answer whose rows it did not apply",
  "over-without-check": "under a new token the rows that the table has are not compared",
  "late-answer-applied": "an answer that nobody waits for any more is applied",
  "restore-keeps-rows": "a restored `global:main` keeps the rows of its bookmark",
  "restore-keeps-tokens": "a restored `global:main` empties the table and keeps the tokens of its bookmark",
  "version-keeps-rows": "the table keeps its rows when the code has another `version`",
  "version-not-looked-at": "the bucket gives a row whatever `version` it is of",
  "told-once": "a bucket gives its notice once, and not again when nobody came for the rows",
  "limit-per-bucket": "`maxRows` is compared with the rows of the bucket that sends",
  "full-refuses-changes": "a full table refuses the new value of a row that it has",
  "refused-is-forgotten": "nothing is kept of a row that did not fit",
  "refused-holds-the-page": "an answer with a row that did not fit is not confirmed",
  "forgotten-in-the-bucket": "a shard is reported as forgotten when the bucket forgot it",
  "forgotten-by-any-answer": "a shard is reported as forgotten at the next answer, also one from before",
  "nobody-asks-again": "a `global:main` that starts does not ask for what a bucket cannot know that it owes",
  "turn-never-moves-on": "a start asks the same bucket as the one before",
  "failed-lane-ignored": "a start does not ask a bucket whose last question came to nothing",
  "overflow-in-silence": "a feed that grew too long is emptied under the same token",
  "bad-row-fails-the-answer": "an answer with a row that the table cannot take is not applied",
  "bad-row-in-silence": "nothing is kept of a row that the table cannot take",
  "earlier-version-leaves-no-entry": "the bucket's code writes the entries, so an earlier version of it writes none",
  "late-no-drops-the-feed": "a feed is dropped by \"not followed\", whoever asked since",
  "empty-table-keeps-tokens": "a table that is made anew keeps the tokens when it was empty",
} as const;
export type HopBug = keyof typeof HOP_BUGS;

const FAULTS = ["write", "remove", "forget", "crash", "fail", "late", "markMain", "restoreMain", "markBucket", "restoreBucket", "wipe", "overflow", "version", "bad", "earlier"] as const;
export type HopFault = (typeof FAULTS)[number];
export type HopJob = {
  name: string;
  /** Each shard's bucket. */
  shards: readonly number[];
  maxRows: number;
  /** `new`: the buckets have a row of each shard, and `global:main` starts with the projection. `rest`: it has them. `empty`: there is no row. */
  start: "new" | "rest" | "empty";
  /** The versions of the deploys to come, in their order; 0: a code without the projection. */
  versions?: readonly number[];
  budget: Partial<Record<HopFault, number>>;
};

/** `dead`: from before its shard was forgotten. `bad`: the table cannot take it. */
type Row = { c: number; v: number; dead: number; bad: number };
type Rows = Array<Row | null>;
/** `entry`: 1: to be answered; 2: out with the last answer. */
type Bucket = { feed: HopFeed | null; entry: number[]; rows: Rows };
/** `code`: the version that the table was made by. `bad`: shards noted because the table cannot take their row; 2: from before the shard was forgotten. `failed`: lanes whose last question came to nothing. */
type Main = { code: number; rows: Rows; lanes: HopLane[]; bad: number[]; failed: number[] };
/** `erase`: the shard whose row an operator had deleted (-1: none). `kept`: of a wait that ended, or whose `global:main` is gone. */
type Msg = { b: number; ask: HopAsk; v: number; erase: number; waited: number; answer: HopAnswer<Named> | null };
type Named = Row & { s: number };
export type HopState = {
  bucket: Bucket[];
  bucketMark: Bucket[];
  main: Main;
  mainMark: Main;
  /** The version of `global:main`'s code, and of the shards'. */
  code: number;
  target: number;
  msgs: Msg[];
  /** In `global:main`'s memory: buckets to ask. */
  poke: number[];
  /** For "told-once". */
  told: number[];
  /** Per bucket: an answer "not followed" is on its way to it. 2: somebody asked since its notice. */
  no: number[];
  /** Per bucket: it runs the version before the feed, which gives no notice and answers nobody. */
  earlier: number[];
  /** `global:main` was set back, and the restore's last transaction is still to come: it asks nobody, and its table is what it was at the bookmark. */
  restoring: number;
  /**
   * A bucket lost what it owed: only a start of `global:main` finds it, and one that comes after a while asks a single bucket here (two in the
   * code), whose `turn` it is. `round`: it asks this bucket for that, in memory; once the bucket has answered, or its lane says that it did not, the turn moves on.
   * 2: the bucket lost it meanwhile, and the answer can be from before.
   */
  behind: number[];
  round: number[];
  turn: number;
  /** Per shard: 1: an operator waits for `global:main`; 2: reported as forgotten. */
  forgotten: number[];
  left: number[];
  fresh: number;
};

/** The tokens of "token-is-a-counter" begin here: they are equal because they are, whoever gave them. */
const COUNTER = 200;

export class HopModel implements Model<HopState> {
  readonly name: string;
  readonly vector: ReadonlyArray<readonly [string, number]>;
  private readonly has = (b: HopBug) => this.bugs.has(b);
  private readonly buckets: number;
  constructor(
    readonly j: HopJob,
    private readonly bugs: ReadonlySet<HopBug> = new Set(),
  ) {
    this.name = j.name;
    this.buckets = Math.max(...j.shards) + 1;
    this.vector = [...FAULTS.map((f) => [f, (j.budget[f] ?? 0) + 1] as const), ["rest", 2 ** 60]];
  }

  initial(): HopState[] {
    const { shards, start } = this.j;
    const of = <T>(x: () => T): T[] => Array.from({ length: this.buckets }, x);
    const rows: Rows = shards.map((_, s) => (start === "empty" ? null : { c: s + 1, v: 1, dead: 0, bad: 0 }));
    const rest = start !== "new";
    let fresh = shards.length + 1;
    const n: HopState = {
      bucket: of(() => ({ feed: rest ? { token: this.has("token-is-a-counter") ? `${COUNTER}` : `${fresh++}`, before: null, seen: true } : null, entry: shards.map(() => 0), rows: shards.map(() => null) })),
      bucketMark: [],
      main: { code: 1, rows: rest ? rows.map((r) => r && { ...r }) : shards.map(() => null), lanes: of(() => ({ ...hop.NO_LANE })), bad: shards.map(() => 0), failed: of(() => 0) },
      mainMark: { code: 1, rows: [], lanes: [], bad: [], failed: [] },
      code: 1,
      target: 1,
      msgs: [],
      poke: of(() => 0),
      told: of(() => 0),
      no: of(() => 0),
      earlier: of(() => 0),
      restoring: 0,
      behind: of(() => 0),
      round: of(() => 0),
      turn: 0,
      forgotten: shards.map(() => 0),
      left: FAULTS.map((f) => this.j.budget[f] ?? 0),
      fresh,
    };
    shards.forEach((b, s) => (n.bucket[b]!.rows[s] = rows[s]!));
    if (rest) n.main.lanes = n.bucket.map(({ feed }, b) => ({ token: feed!.token, step: "follow", at: "", rows: rows.filter((r, s) => r && shards[s] === b).length, short: false }));
    n.bucketMark = n.bucket.map(bucketOf);
    n.mainMark = mainOf(n.main);
    return [n];
  }

  // ---- the bucket

  private token = (n: HopState, b: number) => () => (this.has("token-is-a-counter") ? `${Number(n.bucket[b]!.feed?.token ?? COUNTER - 1) + 1}` : `${n.fresh++}`);
  /** What a reader would see of the shard changed. */
  private changed(n: HopState, s: number, row: Row | null) {
    const b = this.j.shards[s]!;
    const at = n.bucket[b]!;
    at.rows[s] = row;
    if (n.earlier[b] && this.has("earlier-version-leaves-no-entry")) return;
    // The shard's call says that the projection has a target.
    if (!at.feed && row && n.target && !n.earlier[b]) at.feed = { token: this.token(n, b)(), before: null, seen: false };
    if (at.feed) at.entry[s] = 1;
    n.told[b] = 0;
  }
  private owes = (n: HopState, b: number) => hop.feedOwes(n.bucket[b]!.feed ?? undefined, n.bucket[b]!.entry.some((e) => e > 0)) && !(this.has("told-once") && n.told[b]);
  private readable = (row: Row | null, v: number): Row | null => (row && (row.v === v || this.has("version-not-looked-at")) ? row : null);
  private answer(n: HopState, m: Msg) {
    const at = n.bucket[m.b]!;
    const { ask, v } = m;
    if (n.no[m.b]) n.no[m.b] = 2;
    const page = (names: readonly number[]) => {
      const found = names.map((s) => ({ s, row: this.readable(at.rows[s]!, v) }));
      return { rows: found.flatMap(({ s, row }) => (row ? [{ ...row, s }] : [])), gone: found.flatMap(({ s, row }) => (row ? [] : [`${s}`])) };
    };
    const heard = hop.heardOf(at.feed ?? undefined, ask.token);
    at.feed = hop.feedAfter(at.feed ?? undefined, ask.token, this.token(n, m.b));
    if (heard === "unknown") {
      at.entry.fill(0);
      m.answer = { over: true, token: at.feed.token };
      return;
    }
    at.entry = at.entry.map((e) => (heard === "before" ? Math.min(e, 1) : e === 2 || this.has("receipt-takes-all") ? 0 : e));
    let show: number[];
    let next: string | null = null;
    if ("names" in ask) show = ask.names.map(Number);
    else if ("fill" in ask) {
      const after = at.rows.map((_, s) => s).filter((s) => `${s}` > ask.fill && this.readable(at.rows[s]!, v));
      show = after.slice(0, 1);
      if (after.length > 1) next = `${after[0]}`;
    } else {
      show = at.entry.flatMap((e, s) => (e === 1 ? [s] : [])).slice(0, 1);
      for (const s of show) at.entry[s] = this.has("receipt-at-the-answer") ? 0 : 2;
    }
    if (show.length && !("follow" in ask) ? !this.has("token-of-the-feed-only") : show.length) at.feed = hop.feedAnswered(at.feed, this.token(n, m.b));
    m.answer = { token: at.feed.token, ...page(show), next };
  }

  // ---- `global:main`

  private own = (n: HopState, b: number) => n.main.rows.flatMap((r, s) => (r && this.j.shards[s] === b ? [s] : []));
  private ask(n: HopState, b: number, erase = -1) {
    const lane = n.main.lanes[b]!;
    const ask: HopAsk = erase >= 0 ? { token: lane.token, names: [`${erase}`] } : hop.askOf(lane, () => this.own(n, b).map(String).filter((s) => s > lane.at).slice(0, 1));
    if (erase < 0) n.poke[b] = 0;
    n.msgs.push({ b, ask, v: n.code, erase, waited: 1, answer: null });
  }
  /**
   * There is something to ask. The request goes out in the same step: it only reads what `global:main` has, so it is the same
   * after any other step. But for one where an operator waits: that request may go first.
   */
  private go(n: HopState, b: number) {
    n.poke[b] = 1;
    if (n.code && !n.restoring && !n.msgs.some((m) => m.b === b && m.waited) && !n.forgotten.some((f, s) => f === 1 && this.j.shards[s] === b)) this.ask(n, b);
  }
  private apply(n: HopState, { b, ask, erase, answer: a }: Msg) {
    const { main } = n;
    let refused = 0;
    if (!("over" in a!)) {
      for (const s of a!.gone) main.rows[Number(s)] = null, (main.bad[Number(s)] = 0);
      const count = this.has("limit-per-bucket") ? this.own(n, b).length : main.rows.filter(Boolean).length;
      const put = ({ s, ...row }: Named) => {
        main.rows[s] = row.bad ? null : row;
        main.bad[s] = row.bad && !this.has("bad-row-in-silence") ? 1 + row.dead : 0;
        return !row.bad;
      };
      for (const { s } of a!.rows) main.bad[s] = 0;
      refused = hop.admit(a!.rows, (r) => !!main.rows[r.s] && !(this.has("full-refuses-changes") && count >= this.j.maxRows), this.j.maxRows - count, put).length;
    } else this.j.shards.forEach((of, s) => of === b && (main.bad[s] = 0));
    // Under a new token the question is asked again.
    if (erase >= 0 && !("over" in a!) && n.forgotten[erase]) n.forgotten[erase] = 2;
    if (n.round[b]) {
      if (n.round[b] === 1) n.behind[b] = 0;
      this.next(n, b);
    }
    const lane = hop.laneAfter(main.lanes[b]!, ask, a!, { rows: this.own(n, b).length, refused: refused > 0 && !this.has("refused-is-forgotten"), full: main.rows.filter(Boolean).length >= this.j.maxRows, page: 1, aside: erase >= 0 });
    if ("over" in a! && lane.step === "check" && this.has("over-without-check")) lane.step = "fill";
    if (refused && this.has("refused-holds-the-page")) lane.token = main.lanes[b]!.token;
    main.lanes[b] = lane;
    main.failed[b] = 0;
    if (this.has("forgotten-by-any-answer")) n.forgotten = n.forgotten.map((f, s) => (f === 1 && this.j.shards[s] === b ? 2 : f));
    if (n.poke[b] || hop.goesOn(lane, ask, a!)) this.go(n, b);
  }
  /**
   * A question came to nothing. Its lane says so on disk, and asks again: a little later, and at every start until there is an answer. So that finds what the bucket
   * has lost until now, and the turn need not wait for it, nor come to it again.
   */
  private failed(n: HopState, b: number) {
    n.main.failed[b] = 1;
    n.behind[b] = 0;
    if (n.round[b]) this.next(n, b);
    n.poke[b] = 1;
  }
  /** The start's question to this bucket is over. */
  private next(n: HopState, b: number) {
    n.round[b] = 0;
    if (!this.has("turn-never-moves-on")) n.turn = (b + 1) % this.buckets;
  }
  /** The isolate is gone, or a transaction began a new life: nobody waits any more. */
  private restart(n: HopState) {
    n.poke.fill(0);
    n.round.fill(0);
    if (!this.has("late-answer-applied")) n.msgs = n.msgs.filter((m) => !m.answer);
    for (const m of n.msgs) m.waited = 0;
  }
  private blank(n: HopState, o: { rows?: boolean; lanes?: boolean } = {}) {
    n.main.bad.fill(0);
    n.main.failed.fill(0);
    if (!o.rows) n.main.rows.fill(null);
    if (!o.lanes) n.main.lanes = n.main.lanes.map((_, b) => ({ ...hop.NO_LANE, rows: this.own(n, b).length }));
    else n.main.lanes.forEach((l, b) => (l.rows = this.own(n, b).length));
  }

  /** `global:main` starts: its migration makes a table of another version anew, or drops it, with all that is known of the buckets. */
  private migrate(n: HopState) {
    if (n.main.code === n.code) return;
    const was = n.main.lanes;
    const empty = n.main.rows.every((r) => !r);
    this.blank(n, { rows: this.has("version-keeps-rows") });
    if (empty && this.has("empty-table-keeps-tokens")) n.main.lanes = was;
    n.main.code = n.code;
  }

  // ---- steps

  steps(n: HopState): Step<HopState>[] {
    return this.all(n, true);
  }
  private all(st: HopState, faults: boolean): Step<HopState>[] {
    const out: Step<HopState>[] = [];
    const step = (kind: "progress" | "fault", label: string, run: (n: HopState) => void) => {
      const next = faults ? clone(st) : st;
      if (faults) run(next);
      out.push({ label, actor: "*", chans: ["*"], kind, next });
    };
    const fault = (f: HopFault, label: string, run: (n: HopState) => void) => {
      const at = FAULTS.indexOf(f);
      if (faults && st.left[at]! > 0)
        step("fault", label, (n) => {
          n.left[at]!--;
          run(n);
        });
    };
    const full = st.main.rows.filter(Boolean).length >= this.j.maxRows;
    const waits = (b: number) => st.msgs.some((m) => m.b === b && m.waited);

    st.bucket.forEach((at, b) => {
      // One that comes while `global:main` waits for this bucket is remembered there. Here it comes again afterwards.
      if (this.owes(st, b) && !st.poke[b] && !waits(b) && !st.no[b] && !st.earlier[b] && !st.restoring)
        step("progress", `bucket ${b} gives notice${st.code ? "" : ', and the answer will be "not followed"'}`, (n) => {
          n.told[b] = 1;
          if (n.code) this.go(n, b);
          else n.no[b] = 1;
        });
      if (st.no[b])
        step("progress", `"not followed" arrives at bucket ${b}`, (n) => {
          if (n.no[b] === 1 || this.has("late-no-drops-the-feed")) (n.bucket[b]!.feed = null), n.bucket[b]!.entry.fill(0);
          n.no[b] = 0;
        });
      if (st.earlier[b]) step("progress", `bucket ${b} runs this version again`, (n) => (n.earlier[b] = 0));
      // Whoever waited for an answer there is gone.
      else fault("earlier", `bucket ${b} runs the version before the feed`, (n) => ((n.earlier[b] = 1), (n.no[b] = 0)));
      const lane = st.main.lanes[b]!;
      if (st.code && !st.restoring && !waits(b)) {
        if (st.poke[b] || lane.step !== "follow" || (st.main.failed[b] && !this.has("failed-lane-ignored"))) step("progress", `main asks bucket ${b}`, (n) => this.ask(n, b));
        else if (lane.short && !full) step("progress", `main has room again for bucket ${b}`, (n) => (n.main.lanes[b] = hop.refill(n.main.lanes[b]!)));
        // A wait that ends in an error is asked again by the same means.
        st.forgotten.forEach((f, s) => {
          if (f === 1 && this.j.shards[s] === b) step("progress", `main asks bucket ${b} about s${s}, which was forgotten`, (n) => this.ask(n, b, s));
        });
      }
      fault("markBucket", `a bookmark of bucket ${b}`, (n) => (n.bucketMark[b] = bucketOf(n.bucket[b]!)));
      const lost = (n: HopState) => {
        n.behind[b] = 1;
        n.no[b] = 0;
        if (n.round[b]) n.round[b] = 2;
        n.told[b] = 0;
        // Who sets a bucket back to where it has the shard has the shard.
        n.bucket[b]!.rows.forEach((r, s) => r?.dead && (n.forgotten[s] = 0));
      };
      fault("restoreBucket", `bucket ${b} is set back`, (n) => ((n.bucket[b] = bucketOf(n.bucketMark[b]!)), lost(n)));
      fault("wipe", `bucket ${b} loses its data`, (n) => ((n.bucket[b] = { feed: null, entry: at.entry.map(() => 0), rows: at.rows.map(() => null) }), lost(n)));
      if (at.entry.some((e) => e > 0))
        fault("overflow", `the feed of bucket ${b} is too long`, (n) => {
          const x = n.bucket[b]!;
          x.entry.fill(0);
          if (!this.has("overflow-in-silence")) x.feed = { token: this.token(n, b)(), before: null, seen: false };
        });
    });
    // Only while there is something to find: it may start as often as it likes, and finds nothing. With two buckets not while it waits for an
    // answer, to keep the states few: minutes went by since the last check, and `crash` stops it at any moment.
    if (st.behind.some(Boolean) && (this.buckets === 1 || !st.msgs.some((m) => m.waited)) && !st.round.some(Boolean) && st.code && !st.restoring && !this.has("nobody-asks-again"))
      step("progress", `main starts after a while, and asks bucket ${st.turn}`, (n) => (this.restart(n), (n.round[n.turn] = 1), this.go(n, n.turn)));
    st.msgs.forEach((m, i) => {
      const who = `${"names" in m.ask ? "names" : "fill" in m.ask ? "fill" : "follow"} to bucket ${m.b}${m.waited ? "" : ", which nobody waits for,"}`;
      // An earlier version answers with an error, and then the question comes again. Here it waits.
      if (!m.answer && st.earlier[m.b]) void 0;
      else if (!m.answer)
        step("progress", `${who} arrives`, (n) => {
          const x = n.msgs[i]!;
          this.answer(n, x);
          if (!x.waited && !this.has("late-answer-applied")) n.msgs.splice(i, 1);
        });
      else
        step("progress", `the answer of ${who} arrives`, (n) => {
          const [x] = n.msgs.splice(i, 1);
          if (!n.code) return;
          // It is asked again, by the lane's step or by the bucket's next notice.
          if (this.has("bad-row-fails-the-answer") && !("over" in x!.answer!) && x!.answer!.rows.some((r) => r.bad)) return;
          this.apply(n, x!);
        });
      if (!m.waited) return;
      fault("fail", `${who} is lost`, (n) => {
        n.msgs.splice(i, 1);
        this.failed(n, m.b);
      });
      if (!m.answer) fault("late", `main gives up on ${who}, which is still on its way`, (n) => {
        n.msgs[i]!.waited = 0;
        this.failed(n, m.b);
      });
    });
    fault("crash", "main stops", (n) => {
      if (this.has("token-before-rows")) for (const m of n.msgs) if (m.waited && m.answer?.token) n.main.lanes[m.b]!.token = m.answer.token;
      this.restart(n);
    });
    fault("markMain", "a bookmark of main", (n) => (n.mainMark = mainOf(n.main)));
    fault("restoreMain", "main is restored", (n) => {
      n.main = mainOf(n.mainMark);
      this.restart(n);
      this.migrate(n);
      n.restoring = 1;
    });
    if (st.restoring)
      step("progress", "the restore of main ends", (n) => {
        n.restoring = 0;
        if (n.code) this.blank(n, { rows: this.has("restore-keeps-rows"), lanes: this.has("restore-keeps-tokens") });
      });
    st.bucket.forEach((at, b) =>
      this.j.shards.forEach((of, s) => {
        if (of !== b) return;
        if (st.target) fault("write", `s${s} has another value`, (n) => this.changed(n, s, { c: n.fresh++, v: n.target, dead: 0, bad: 0 }));
        if (st.target) fault("bad", `s${s} has a value that the table cannot take`, (n) => this.changed(n, s, { c: n.fresh++, v: n.target, dead: 0, bad: 1 }));
        if (at.rows[s]) fault("remove", `s${s} has no rows any more`, (n) => this.changed(n, s, null));
        if (at.rows[s])
          fault("forget", `bucket ${b} forgets s${s}`, (n) => {
            this.changed(n, s, null);
            const dead = (r: Row | null | undefined) => r && (r.dead = 1);
            for (const x of [n.main, n.mainMark, ...n.bucketMark]) dead(x.rows[s]);
            for (const x of [n.main, n.mainMark]) if (x.bad[s]) x.bad[s] = 2;
            for (const m of n.msgs) if (m.answer && !("over" in m.answer)) for (const r of m.answer.rows) if (r.s === s) r.dead = 1;
            // Without the projection there is no table to ask about.
            n.forgotten[s] = !n.code || this.has("forgotten-in-the-bucket") ? 2 : 1;
          });
        const row = at.rows[s]!;
        if (row && st.target && row.v !== st.target) step("progress", `s${s} sends its row again, of version ${st.target}`, (n) => this.changed(n, s, { ...row, v: n.target }));
      }),
    );
    const next = (this.j.versions ?? [])[(this.j.budget.version ?? 0) - st.left[FAULTS.indexOf("version")]!];
    if (next !== undefined) fault("version", `version ${next} is deployed`, (n) => (n.target = next));
    if (st.code !== st.target && !st.restoring)
      step("progress", `main starts with version ${st.target}`, (n) => {
        n.code = n.target;
        this.restart(n);
        this.migrate(n);
        // The table is not there: nothing is left to ask about.
        if (!n.code) n.forgotten = n.forgotten.map((f) => (f === 1 ? 2 : f));
      });
    return out;
  }

  // ---- properties

  invariant(n: HopState): string | null {
    const { rows, lanes } = n.main;
    const count = rows.filter(Boolean).length;
    for (const [s, r] of rows.entries()) {
      if (r && r.v !== n.code) return `1: the table of version ${n.code} has a row of version ${r.v} for s${s}`;
      // Until its last transaction a restore shows what was, as in every other table.
      if (!n.restoring && r?.dead && n.forgotten[s] === 2) return `2: s${s} was reported as forgotten, and the table has it`;
      if (!n.restoring && n.main.bad[s] === 2 && n.forgotten[s] === 2) return `2: s${s} was reported as forgotten, and its name is noted`;
      if (r?.bad) return `5: the table took the row of s${s}`;
    }
    if (count > this.j.maxRows) return `3: the table has ${count} rows, of ${this.j.maxRows}`;
    if (lanes.some((l, b) => l.rows !== this.own(n, b).length)) return "3: the lanes do not count their rows";
    if (!this.goal(n)) return null;
    if (n.forgotten.includes(1)) return "2: at rest, and an operator waits for a shard to be forgotten";
    if (!n.code) return count ? "4: at rest, and the table is there without its projection" : null;
    const wanted = this.j.shards.map((b, s) => this.readable(n.bucket[b]!.rows[s]!, n.code));
    for (const [s, r] of rows.entries()) if (r && (r.c !== wanted[s]?.c || wanted[s]?.bad)) return `4: at rest, and the row of s${s} is ${wanted[s] ? "old" : "left over"}`;
    for (const [s, r] of wanted.entries()) if (!!r?.bad !== !!n.main.bad[s] && !(r?.bad && lanes[this.j.shards[s]!]!.short)) return `5: at rest, and nobody ${r?.bad ? "is told" : "takes back"} that the table cannot take the row of s${s}`;
    const all = wanted.filter((r) => r && !r.bad).length;
    return count === Math.min(all, this.j.maxRows) ? null : `4: at rest, and the table has ${count} of ${all} rows, though ${this.j.maxRows} fit`;
  }
  goal(n: HopState): boolean {
    return this.all(n, false).length === 0;
  }

  // ---- encoding: a byte per number. Contents and tokens are only compared, so they are named by first appearance.

  canonical(n: HopState): { bytes: Uint8Array; rename: (label: string) => string } {
    const out: number[] = [];
    const names = new Map<number, number>();
    const name = (x: number) => {
      if (x >= COUNTER && this.has("token-is-a-counter")) return x;
      let y = names.get(x);
      if (y === undefined) names.set(x, (y = names.size + 1));
      return y;
    };
    const token = (t: string | null | undefined) => void out.push(t ? name(Number(t)) : 0);
    const row = (x: Row | null) => (x ? out.push(name(x.c), x.v, x.dead + 2 * x.bad) : out.push(0));
    const bucket = (x: Bucket) => {
      out.push(x.feed ? 1 + Number(x.feed.seen) : 0);
      if (x.feed) token(x.feed.token), token(x.feed.before);
      out.push(...x.entry);
      x.rows.forEach(row);
    };
    const main = (x: Main) => {
      out.push(x.code, ...x.bad, ...x.failed);
      x.rows.forEach(row);
      for (const l of x.lanes) token(l.token), out.push(STEPS.indexOf(l.step), place(l.at), l.rows, Number(l.short));
    };
    n.bucket.forEach(bucket);
    n.bucketMark.forEach(bucket);
    main(n.main);
    main(n.mainMark);
    out.push(n.code, n.target, ...n.poke, ...n.told, ...n.no, ...n.earlier, n.restoring, ...n.behind, ...n.round, n.turn, ...n.forgotten, ...n.left, n.msgs.length);
    for (const { b, ask, v, erase, waited, answer: a } of n.msgs) {
      out.push(b, v, erase + 1, waited);
      if ("names" in ask) out.push(0, place(ask.names[0] ?? ""));
      else out.push("fill" in ask ? 1 : 2, "fill" in ask ? place(ask.fill) : 0);
      token(ask.token);
      out.push(!a ? 0 : "over" in a ? 1 : 2);
      if (a) token(a.token);
      if (a && !("over" in a)) {
        out.push(a.rows.length);
        for (const x of a.rows) out.push(x.s), row(x);
        out.push(place(a.gone[0] ?? ""), place(a.next ?? ""));
      }
    }
    for (const x of out) if (!(x >= 0 && x < 256)) throw new Error(`${this.name}: ${x} does not fit a byte`);
    return { bytes: Uint8Array.from(out), rename: (l) => l };
  }
  decode(bytes: Uint8Array): HopState {
    let at = 0;
    let fresh = 1;
    const get = () => bytes[at++]!;
    const name = () => {
      const x = get();
      if (x < COUNTER) fresh = Math.max(fresh, x + 1);
      return x;
    };
    const list = <T>(n: number, of: () => T): T[] => {
      const l: T[] = [];
      while (n--) l.push(of());
      return l;
    };
    const token = () => {
      const x = name();
      return x ? `${x}` : null;
    };
    const place = () => {
      const x = get();
      return x ? `${x - 1}` : "";
    };
    const row = (): Row | null => {
      const c = name();
      if (!c) return null;
      const [v, flags] = [get(), get()];
      return { c, v, dead: flags & 1, bad: flags >> 1 };
    };
    const k = this.j.shards.length;
    const bucket = (): Bucket => {
      const f = get();
      return { feed: f ? { token: token()!, before: token(), seen: f === 2 } : null, entry: list(k, get), rows: list(k, row) };
    };
    const main = (): Main => ({ code: get(), bad: list(k, get), failed: list(this.buckets, get), rows: list(k, row), lanes: list(this.buckets, () => ({ token: token(), step: STEPS[get()]!, at: place(), rows: get(), short: get() === 1 })) });
    const each = <T>(of: () => T) => list(this.buckets, of);
    const n = {
      bucket: each(bucket), bucketMark: each(bucket), main: main(), mainMark: main(), code: get(), target: get(), poke: each(get), told: each(get), no: each(get), earlier: each(get), restoring: get(), behind: each(get), round: each(get), turn: get(),
      forgotten: list(k, get), left: list(FAULTS.length, get),
      msgs: list(get(), (): Msg => {
        const [b, v, erase, waited, kind] = [get(), get(), get() - 1, get(), get()];
        const p = place();
        const named = { token: token() };
        const ask: HopAsk = kind === 0 ? { ...named, names: p ? [p] : [] } : kind === 1 ? { ...named, fill: p } : { ...named, follow: true };
        const said = get();
        const t = said ? token()! : "";
        const answer: Msg["answer"] = !said ? null : said === 1 ? { over: true, token: t } : { token: t, rows: list(get(), () => ({ s: get(), ...row()! })), ...ended(place(), place()) };
        return { b, ask, v, erase, waited, answer };
      }),
    };
    return { ...n, fresh };
  }
  show(n: HopState): string {
    return Object.entries(n).map(([k, v]) => `${k}: ${JSON.stringify(v)}`).join("\n        ");
  }
}

const STEPS = ["start", "check", "fill", "follow"] as const;
/** A shard's name, which is its number, and "" for none. */
const place = (s: string) => (s === "" ? 0 : Number(s) + 1);
const ended = (gone: string, next: string) => ({ gone: gone ? [gone] : [], next: next || null });
const bucketOf = (x: Bucket): Bucket => ({ feed: x.feed && { ...x.feed }, entry: [...x.entry], rows: x.rows.map((r) => r && { ...r }) });
const mainOf = (x: Main): Main => ({ code: x.code, bad: [...x.bad], failed: [...x.failed], rows: x.rows.map((r) => r && { ...r }), lanes: x.lanes.map((l) => ({ ...l })) });
const clone = (n: HopState): HopState => ({
  ...n,
  bucket: n.bucket.map(bucketOf), bucketMark: n.bucketMark.map(bucketOf), main: mainOf(n.main), mainMark: mainOf(n.mainMark),
  poke: [...n.poke], told: [...n.told], no: [...n.no], earlier: [...n.earlier], behind: [...n.behind], round: [...n.round], forgotten: [...n.forgotten], left: [...n.left],
  msgs: n.msgs.map((m) => ({ ...m, answer: m.answer && ("over" in m.answer ? m.answer : { ...m.answer, rows: m.answer.rows.map((r) => ({ ...r })) }) })),
});

export const runHop = (job: HopJob, bugs: readonly HopBug[] = [], opts: { budget?: number } = {}): CheckStats => check(new HopModel(job, new Set(bugs)), { budget: opts.budget ?? 2_000_000, por: false, liveness: true });
