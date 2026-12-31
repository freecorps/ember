/**
 * #1011's model (contracts.md "Cross-shard replication", `packages/runtime/src/restore-witness.ts`): an Auth object S that sends
 * organizations' rows to their shards, and asks one of them, its witness, whether it was restored. Every order of the steps,
 * breadth first. The decisions are the runtime's own functions; the rest models the rules of `replication.ts`.
 *
 * **S** (what its storage holds): each organization's value, the journal of changes with no number yet, the rows that wait (each
 * with its number; `v: null` tells the witness and nothing else), the counter, per shard the last confirmed number and whether
 * a resync is asked for, the witness, and the generation it keeps. **`p`** is the running object: whether the generation
 * moved, up to where the witness confirmed (`told`), the resyncs read but not sent, and which calls it waits for. **`net`**: calls
 * under way. They land whether or not the object that sent them still runs, in any order, but for one: no ask overtakes
 * a resync's page sent to the same shard before it. **`T`**: a shard's mark, its value, and the `at` of its last resync.
 *
 * Faults: the object sleeps (idle) or dies (anywhere) and starts again, each time with the next generation; a bookmark of S and
 * a restore to it; a shard that does not answer for a time. The two signs that #602 reads in answers (`seq` too high, rows
 * skipped at their first try) are left out: they repair only a shard that is sent something later.
 *
 * Checked: from every state, with no further write and every shard up, each shard ends with S's value (`finish`). With
 * `quiet`, also that no resync of all is asked for: there was no restore.
 */
import { askedUpTo, oneStep, witnessAsk, witnessSays, type WitnessAsk } from "../../../runtime/src/restore-witness.ts";
import { clone, completion, explore as check, type Model, type Result, type Step, type Violation } from "../commands-model/checker.ts";

export type Seed = {
  /** Ask a shard's mark with no rule: the others are sent numbers it was never told. */
  noRule?: boolean;
  /** A resync's rows may hold a change with no number, and leave under the last number given. */
  noOwnNumber?: boolean;
  /** Another witness, and the one before is not told. */
  noFarewell?: boolean;
  /** Nobody can be told, and the witness keeps its name. */
  keepsName?: boolean;
  /** The ask lifts the witness's mark over rows that wait for it, and no resync follows. */
  skipsWaiting?: boolean;
  /** The ask reads the mark and lifts it by nothing. */
  noLift?: boolean;
};
export interface Options {
  shards: string[];
  writes: string[];
  restore?: boolean;
  sleeps?: number;
  deaths?: number;
  /** The shard that may stop answering for a time. */
  down?: string;
  /** This shard asks for its rows again, once (it lost some, or an operator asks). */
  asks?: string;
  /** Only the first shard can be the witness: the others are not known to answer. */
  noOther?: boolean;
  /** No restore: a resync of all is a violation. */
  quiet?: boolean;
  /** The known hole: the restore may also come while the witness that its state names, changed since, still waits for its last number. */
  hole?: boolean;
}

type Row = { n: number; t: string; v: number | null };
interface Stored {
  src: Record<string, number>;
  journal: string[];
  out: Row[];
  seq: number;
  last: Record<string, number>;
  snap: Record<string, boolean>;
  w: string | null;
  gen: number;
}
interface Running {
  id: number;
  moved: boolean;
  told: number;
  pages: Record<string, { v: number; cut: number } | null>;
  /** Per shard, whether an answer is waited for. */
  out: Record<string, boolean>;
}
type Msg = { t: string; id: number } & ({ rows: Row[]; prev: number } | { page: { v: number; cut: number; at: number } });
export interface State {
  s: Stored;
  p: Running | null;
  net: Msg[];
  T: Record<string, { mark: number; v: number; at: number }>;
  bookmark: Stored | null;
  gen: number;
  id: number;
  clock: number;
  writes: string[];
  asked: boolean;
  sleeps: number;
  deaths: number;
  restored: boolean;
  /** Of `Options.down`: not yet, now, over. */
  down: "up" | "down" | "over";
}

const ALL = 2 ** 52;
const ROW = { table: "auth:organization", id: "" };
/** The runtime's numbers may go up to about here in the model: no job comes near. */
const HIGHEST = 2 ** 53 - 2 ** 40;
const RESTORE_GAP = 2 ** 32;

function model(o: Options, seed: Seed): Model<State> {
  const each = <V>(v: V): Record<string, V> => Object.fromEntries(o.shards.map((t) => [t, v]));
  const up = (st: State, t: string) => !(o.down === t && st.down === "down");
  const waits = (s: Stored, t: string) => s.out.filter((r) => r.t === t);
  const number = (s: Stored, t: string, v: number | null) => void s.out.push({ n: ++s.seq, t, v });
  const setWitness = (s: Stored, to: string | null) => {
    if (s.w === to) return;
    if (s.w !== null && !seed.noFarewell) number(s, s.w, null);
    s.w = to;
  };
  /** The rule: what may leave for `t`. */
  const covered = (st: State, t: string, n: number) => !!seed.noRule || st.s.w === t || n <= st.p!.told;
  const work = (st: State, t: string) => (st.s.snap[t] || waits(st.s, t).length > 0) && !st.p!.out[t];
  /** The shard's side (server `replica.ts`): the answer. */
  const apply = (st: State, t: string, rows: Array<{ n: number; v: number | null }>, prev: number): { seq: number; applied: number; skipped: number; resync?: true } => {
    const x = st.T[t]!;
    if (x.mark < prev) return { seq: x.mark, applied: 0, skipped: rows.length, resync: true };
    let applied = 0;
    for (const r of rows) {
      if (r.n <= x.mark) continue;
      x.mark = r.n;
      if (r.v !== null) x.v = r.v;
      applied++;
    }
    return { seq: x.mark, applied, skipped: rows.length - applied };
  };

  const steps = (st: State): Step<State>[] => {
    const out: Step<State>[] = [];
    const step = (name: string, run: Step<State>["run"], fault = false) => void out.push({ name, run, fault });
    const { s, p } = st;

    if (p === null) {
      step("start", (x) => {
        x.p = { id: ++x.id, moved: x.gen !== x.s.gen, told: x.s.w === null || x.s.snap[x.s.w] ? 0 : x.s.last[x.s.w]!, pages: each(null), out: each(false) };
      });
    } else {
      if (st.writes.length) {
        // The app writes at any time, also while the ask is out.
        const t = st.writes[0]!;
        step(`write ${t}`, (x) => {
          x.writes.shift();
          x.s.src[t]!++;
          x.s.journal.push(t);
        }, true);
      }
      if (o.asks && !st.asked) step(`resync ${o.asks}`, (x) => {
        x.asked = true;
        x.s.snap[o.asks!] = true;
      }, true);
      if (p.moved) {
        const w = s.w;
        const doubt = (x: State, viol: Violation[], c: Record<string, number>, why: string) => {
          c[`restored: ${why}`] = 1;
          if (o.quiet) viol.push(`a resync of all with no restore (${why})`);
          for (const t of o.shards) x.s.snap[t] = true;
          x.s.seq += RESTORE_GAP;
          x.s.gen = x.gen;
          x.p!.moved = false;
          x.p!.told = 0;
        };
        if (!oneStep(s.gen.toString(16), st.gen.toString(16))) step("ask", (x, v, c) => doubt(x, v, c, "step"));
        else if (w === null || s.last[w] === 0) step("ask", (x, v, c) => doubt(x, v, c, "no witness"));
        else if (s.snap[w]) step("ask", (x, v, c) => doubt(x, v, c, "it waits for its rows"));
        else if (!up(st, w)) step("ask", (x, v, c) => doubt(x, v, c, "no answer"));
        else if (!st.net.some((m) => m.t === w && "page" in m)) {
          const ask = witnessAsk(ROW, s.last[w]!, s.seq, HIGHEST)!;
          const sent = (x: State) => {
            // Without the lift: the first row alone says whether the mark is above, and nothing is kept there.
            if (!seed.noLift) return apply(x, w, ask.rows.map((r) => ({ n: r.seq, v: null })), ask.prev);
            const { mark } = x.T[w]!;
            return mark < ask.prev ? { seq: mark, applied: 0, skipped: 2, resync: true } : mark > x.s.seq ? { seq: mark, applied: 1, skipped: 1 } : { seq: askedUpTo(ask as WitnessAsk), applied: 2, skipped: 0 };
          };
          step("ask", (x, v, c) => {
            const why = witnessSays(ask, sent(x));
            if (why !== null) return doubt(x, v, c, why.includes("lost") ? "it lost rows" : "its mark is above");
            c["no restore"] = 1;
            if (!seed.noLift) x.s.seq = x.s.last[w] = askedUpTo(ask);
            if (waits(x.s, w).length && !seed.skipsWaiting) x.s.snap[w] = true;
            x.s.gen = x.gen;
            x.p!.moved = false;
            x.p!.told = x.s.snap[w] ? 0 : x.s.last[w]!;
          });
          if (st.deaths && !seed.noLift) step("ask, and die before the answer", (x) => {
            sent(x);
            x.p = null;
            x.gen++;
            x.deaths--;
          }, true);
        }
      } else {
        if (s.journal.length) step("number", (x) => {
          const t = x.s.journal.shift()!;
          number(x.s, t, x.s.src[t]!);
        });
        const busy = o.shards.some((t) => t !== s.w && work(st, t));
        const w = s.w;
        if (!seed.noRule && busy && p.told < s.seq && !(w !== null && (p.out[w] || waits(s, w).some((r) => r.v === null)) && up(st, w))) {
          // The witness, or another when it does not answer: one that answers and that nothing is under way to.
          const next = w !== null && up(st, w) ? w : (o.noOther ? null : o.shards.find((t) => t !== w && up(st, t) && !p.out[t])) ?? null;
          step(next === null ? "tell nobody" : next === w ? "tell" : "tell another", (x) => {
            if (next !== null || !seed.keepsName) setWitness(x.s, next);
            if (next === null) x.p!.told = ALL;
            else {
              number(x.s, next, null);
              x.p!.told = x.s.snap[next] ? 0 : x.s.last[next]!;
            }
          });
        }
        for (const t of o.shards) {
          if (!work(st, t) || !up(st, t)) continue;
          if (s.snap[t]) {
            const page = p.pages[t];
            if (!page) step(`read ${t}`, (x) => {
              if (x.s.journal.length && !seed.noOwnNumber) x.s.seq++;
              x.p!.pages[t] = { v: x.s.src[t]!, cut: x.s.seq };
            });
            else if (covered(st, t, page.cut)) step(`send all ${t}`, (x) => {
              x.net.push({ t, id: x.p!.id, page: { ...page, at: ++x.clock } });
              x.p!.out[t] = true;
              x.p!.pages[t] = null;
            });
          } else {
            const rows = waits(s, t);
            if (covered(st, t, rows.at(-1)!.n)) step(`send ${t}`, (x) => {
              x.net.push({ t, id: x.p!.id, rows: clone(rows), prev: x.s.last[t]! });
              x.p!.out[t] = true;
            });
          }
        }
      }
      const idle = !p.moved && !s.journal.length && !st.net.length && o.shards.every((t) => !work(st, t) && !p.out[t]);
      const stop = (x: State) => {
        x.p = null;
        x.gen++;
      };
      if (st.sleeps && idle) step("sleep", (x) => {
        stop(x);
        x.sleeps--;
      }, true);
      if (st.deaths) step("die", (x) => {
        stop(x);
        x.deaths--;
      }, true);
      if (o.restore && !st.restored) {
        if (!st.bookmark) step("bookmark", (x) => void (x.bookmark = clone(x.s)), true);
        else {
          const named = st.bookmark.w;
          const owed = named !== null && named !== s.w && (waits(s, named).length > 0 || st.net.some((m) => m.t === named));
          if (!owed || o.hole) step("restore", (x) => {
            x.s = x.bookmark!;
            x.bookmark = null;
            x.restored = true;
            x.writes = [];
            stop(x);
          }, true);
        }
      }
    }
    st.net.forEach((m, i) => {
      if (!up(st, m.t)) return;
      step(`land ${i}`, (x, _v, c) => {
        x.net.splice(i, 1);
        const { t } = m;
        const mine = x.p !== null && x.p.id === m.id;
        if (!mine) c["late"] = 1;
        if (mine) x.p!.out[t] = false;
        let last: number;
        if ("page" in m) {
          if (m.page.at < x.T[t]!.at) return;
          x.T[t] = { mark: m.page.cut, v: m.page.v, at: m.page.at };
          last = m.page.cut;
          if (mine) x.s.snap[t] = false;
        } else {
          const r = apply(x, t, m.rows, m.prev);
          if (r.resync) {
            if (mine) x.s.snap[t] = true;
            return;
          }
          last = m.rows.at(-1)!.n;
        }
        if (!mine) return;
        x.s.out = x.s.out.filter((r) => r.t !== t || r.n > last);
        x.s.last[t] = Math.max(x.s.last[t]!, last);
        if (x.s.w === t && x.p!.told !== ALL) x.p!.told = x.s.last[t]!;
      });
    });
    if (o.down && st.down === "up") step("down", (x) => void (x.down = "down"), true);
    if (o.down && st.down === "down") step("up", (x) => void (x.down = "over"), true);
    return out;
  };

  const finish = completion<State>({ enabled: steps }, ["land", "start", "ask", "number", "tell", "read", "send"], (st) => {
    const wrong = o.shards.filter((t) => st.T[t]!.v !== st.s.src[t]);
    return wrong.map((t) => `shard ${t} has ${st.T[t]!.v}, and the Auth object ${st.s.src[t]}`);
  }, { begin: (st) => void (st.down = "over") });
  return {
    initial: () => ({
      // Every shard has its first rows, and the first of them is the witness.
      s: { src: each(1), journal: [], out: [], seq: o.shards.length, last: Object.fromEntries(o.shards.map((t, i) => [t, o.shards.length - i])), snap: each(false), w: o.shards[0]!, gen: 1 },
      p: { id: 1, moved: false, told: o.shards.length, pages: each(null), out: each(false) },
      net: [],
      T: Object.fromEntries(o.shards.map((t, i) => [t, { mark: o.shards.length - i, v: 1, at: 0 }])),
      bookmark: null,
      gen: 1,
      id: 1,
      clock: 0,
      writes: [...o.writes],
      asked: false,
      sleeps: o.sleeps ?? 0,
      deaths: o.deaths ?? 0,
      restored: false,
      down: "up",
    }),
    enabled: steps,
    finish,
  };
}

export const explore = (o: Options, seed: Seed = {}): Result => check(model(o, seed), 3_000_000);
