/**
 * The explicit-state checker the #235 models share (docs/design/auth-commands.md §12): breadth first over every
 * reachable state (each state once, by its JSON), the per-step invariants after every transition, and each model's
 * end check (`finish`: a deterministic completion with every fault off) from every state. It stops at the first
 * violation, whose path is then a shortest one. The five models here and the lineage model
 * (`../lineage-model/model.ts`) share it.
 *
 * **How a state is kept.** A state is a record with a fixed set of fields (and of fields of the records in
 * `Model.records`): its columns. Each distinct value of a column (by its JSON) is stored once, frozen, under a number,
 * and a state is the tuple of its columns' numbers: two states are equal exactly when their JSON is, with no hash to
 * collide. A step runs on a *draft*, which copies a column when it is first read, so only the columns a step uses are
 * copied and written out again. `peek` reads a draft without copying (for the invariants, which change nothing: a write
 * through it throws). The fields are fixed: to add one or to delete one throws, in a draft, a peek and their records.
 *
 * **The completions.** A completion is a function of the state it starts from, and those of neighbouring states run into
 * each other. `completion` keeps the states from which one ended well, and stops at the first of them it meets.
 */

export type Violation = string;
/** How often each mechanism ran on the transitions into new states (shown to run, pinned by the tests). */
export type Counts = Record<string, number>;

export interface Step<S> {
  name: string;
  /** A fault or an environment choice: never taken by `finish`'s completion. */
  fault?: boolean;
  run(s: S, out: Violation[], c: Counts): void;
}

export interface Model<S> {
  /** Every field a state ever has, each with a JSON value (`null`, not `undefined`, for none). */
  initial(): S;
  enabled(s: S): Step<S>[];
  /** The invariants of one state, checked on every state a step leads to (once for each state: they read only it). */
  check?(s: S, out: Violation[]): void;
  /** End checks from a state (the completion runs on a copy). */
  finish(s: S): Violation[];
  /**
   * Rewrites a copy of a state into the form it shares with every state no rule can tell from it: those count as one,
   * the first one met, which is explored as it is.
   */
  canonical?(s: S): void;
  /**
   * The state's records whose keys never change (`{ homes: { A: {}, B: {} } }`: `homes`, and each home in it), so that a
   * step copies only the field of them it uses. Nothing a model finds depends on it, only the time.
   */
  records?: Records;
}

export interface Result {
  states: number;
  failing: { path: string[]; violations: Violation[] } | null;
  counts: Counts;
}

type Json = null | boolean | number | string | Json[] | { [key: string]: Json | undefined };

/** What a JSON round trip answers, for a tree of plain records and arrays. */
function copy(v: Json): Json {
  if (typeof v !== "object" || v === null) return v;
  if (Array.isArray(v)) {
    const out: Json[] = new Array<Json>(v.length);
    for (let i = 0; i < v.length; i++) out[i] = copy(v[i]!);
    return out;
  }
  const out: Record<string, Json> = {};
  for (const k in v) {
    const x = v[k];
    if (x !== undefined) out[k] = typeof x === "object" ? copy(x) : x;
  }
  return out;
}

function freeze<T extends Json>(v: T): T {
  if (typeof v === "object" && v !== null) for (const x of Object.values(Object.freeze(v))) freeze(x as Json);
  return v;
}

/** The distinct values of one field, each under its number. */
class Values {
  readonly values: Json[] = [];
  private scalars = new Map<Json, number>();
  private trees = new Map<string, number>();
  id(v: Json): number {
    const tree = typeof v === "object" && v !== null;
    const key = tree ? JSON.stringify(v) : v;
    const ids = (tree ? this.trees : this.scalars) as Map<Json, number>;
    let id = ids.get(key);
    if (id === undefined) {
      if (v === undefined) throw new Error("a state's field is undefined");
      id = this.values.length;
      // Read back from its JSON: equal states hold equal values, whichever was met first.
      this.values.push(tree ? freeze(JSON.parse(key as string) as Json) : v);
      ids.set(key, id);
    }
    return id;
  }
}

/** A set of tuples of `width` numbers, each under its number (from 0, in the order they came). */
class Tuples {
  size = 0;
  private data: Int32Array;
  private slots = new Int32Array(1 << 12).fill(-1);
  constructor(readonly width: number) {
    this.data = new Int32Array(width << 11);
  }
  private slot(t: ArrayLike<number>, at: number): number {
    let h = 0;
    for (let i = 0; i < this.width; i++) h = Math.imul(h ^ t[at + i]!, 0x9e3779b1) ^ (h >>> 15);
    return (h ^ (h >>> 13)) & (this.slots.length - 1);
  }
  /** The number of `t`, or -1. */
  find(t: ArrayLike<number>): number {
    const { width, data, slots } = this;
    for (let s = this.slot(t, 0); ; s = (s + 1) & (slots.length - 1)) {
      const n = slots[s]!;
      if (n < 0) return -1;
      let i = 0;
      while (i < width && data[n * width + i] === t[i]) i++;
      if (i === width) return n;
    }
  }
  /** Adds `t`, which is not in the set. */
  add(t: ArrayLike<number>): number {
    if ((this.size + 1) * this.width > this.data.length) {
      const d = new Int32Array(this.data.length * 2);
      d.set(this.data);
      this.data = d;
    }
    if (2 * (this.size + 1) > this.slots.length) {
      this.slots = new Int32Array(this.slots.length * 2).fill(-1);
      for (let n = 0; n < this.size; n++) this.put(n);
    }
    const n = this.size++;
    for (let i = 0; i < this.width; i++) this.data[n * this.width + i] = t[i]!;
    this.put(n);
    return n;
  }
  private put(n: number): void {
    let s = this.slot(this.data, n * this.width);
    while (this.slots[s]! >= 0) s = (s + 1) & (this.slots.length - 1);
    this.slots[s] = n;
  }
  get(n: number): Int32Array {
    return this.data.slice(n * this.width, (n + 1) * this.width);
  }
}

/** The records of a state that `Model.records` names: each of their keys is a column. */
export interface Records {
  [key: string]: Records;
}

/** Not copied yet. */
const UNREAD = Symbol("unread");
const SPACE = Symbol("space");
const IDS = Symbol("ids");
const OWN = Symbol("own");
const READ = Symbol("read");
const PARTS = Symbol("parts");
const PEEK = Symbol("peek");
const OF = Symbol("of");

/** A state to write to: the numbers of its columns, and the copies of those read or written since. */
interface Draft {
  [SPACE]: Space;
  [IDS]: Int32Array;
  [OWN]: Array<Json | typeof UNREAD>;
  /** The columns with a copy in `OWN`. */
  [READ]: number[];
  /** Its records, whose keys are columns of their own. */
  [PARTS]: Part[];
  [PEEK]: Peek;
}
/** What `peek` answers for a draft: it has no setter, so a write to a field throws, as one inside a frozen value does. */
interface Peek {
  [OF]: Draft;
  [PARTS]: Part[];
}
/** A record of a draft, or of a peek. */
interface Part {
  [OF]: Draft;
}
const isDraft = (v: unknown): v is Draft => typeof v === "object" && v !== null && SPACE in v;

/** The accessors of a state, or of one of its records: `[to write, to read only]`. */
type Fields = [PropertyDescriptorMap, PropertyDescriptorMap];

/**
 * An object with these accessors as its own, listed as a plain record's fields are, and never another: neither added nor
 * deleted. `inside`: what the accessors go by.
 */
function sealed<T extends object>(fields: PropertyDescriptorMap, inside: T): T {
  const o = {} as T;
  for (const k of Object.getOwnPropertySymbols(inside)) Object.defineProperty(o, k, { value: inside[k as keyof T], writable: true });
  return Object.seal(Object.defineProperties(o, fields)) as T;
}

/** One exploration's values, and the drafts over them. */
class Space {
  readonly columns: Values[] = [];
  /** Of the records, each under its number. */
  private readonly parts: Fields[] = [];
  private readonly top: Fields;
  constructor(initial: object, records: Records) {
    this.top = this.fields(initial, records, true);
  }
  private fields(record: object, records: Records, top: boolean): Fields {
    const draft: PropertyDescriptorMap = {};
    const peeked: PropertyDescriptorMap = {};
    for (const [name, value] of Object.entries(record)) {
      const inner = records[name];
      if (inner) {
        const names = Object.keys(value as object);
        const n = this.parts.push(this.fields(value as object, inner, false)) - 1;
        const part = (of: Draft): Part => of[PARTS][n]!;
        const set = (of: Draft, v: Record<string, Json>): void => {
          for (const k in v) if (!names.includes(k)) throw new Error(`${name} has no field ${k}: its keys are ${names.join(", ")}`);
          const to = part(of) as unknown as Record<string, Json>;
          for (const k of names) to[k] = v[k]!;
        };
        draft[name] = {
          enumerable: true,
          get: top ? function (this: Draft) { return part(this); } : function (this: Part) { return part(this[OF]); },
          set: top ? function (this: Draft, v: Record<string, Json>) { set(this, v); } : function (this: Part, v: Record<string, Json>) { set(this[OF], v); },
        };
        peeked[name] = { enumerable: true, get(this: Peek | Part) { return this[OF][PEEK][PARTS][n]!; } };
        continue;
      }
      const i = this.columns.length;
      const column = new Values();
      this.columns.push(column);
      const { values } = column;
      const read = (of: Draft): Json => {
        const own = of[OWN][i]!;
        if (own !== UNREAD) return own as Json;
        of[READ].push(i);
        return (of[OWN][i] = copy(values[of[IDS][i]!]!));
      };
      const write = (of: Draft, v: Json): void => {
        if (of[OWN][i] === UNREAD) of[READ].push(i);
        of[OWN][i] = v;
      };
      draft[name] = {
        enumerable: true,
        get: top ? function (this: Draft) { return read(this); } : function (this: Part) { return read(this[OF]); },
        set: top ? function (this: Draft, v: Json) { write(this, v); } : function (this: Part, v: Json) { write(this[OF], v); },
      };
      peeked[name] = {
        enumerable: true,
        get(this: Peek | Part) {
          const own = this[OF][OWN][i]!;
          return own === UNREAD ? values[this[OF][IDS][i]!]! : own;
        },
      };
    }
    return [draft, peeked];
  }
  /** Costs some microseconds: what runs for every state goes over one draft again (`reset`). */
  draft(ids: Int32Array): Draft {
    const own = new Array<Json | typeof UNREAD>(this.columns.length).fill(UNREAD);
    const d = sealed<Draft>(this.top[0], { [SPACE]: this, [IDS]: ids, [OWN]: own, [READ]: [], [PARTS]: [], [PEEK]: undefined as unknown as Peek });
    d[PEEK] = sealed<Peek>(this.top[1], { [OF]: d, [PARTS]: [] });
    for (const [to, only] of this.parts) {
      d[PARTS].push(sealed<Part>(to, { [OF]: d }));
      d[PEEK][PARTS].push(sealed<Part>(only, { [OF]: d }));
    }
    return d;
  }
  /** Makes `d` the state of these numbers, whatever was written to it. */
  reset(d: Draft, ids: Int32Array): Draft {
    for (const i of d[READ]) d[OWN][i] = UNREAD;
    d[READ].length = 0;
    d[IDS] = ids;
    return d;
  }
  /** Numbers the columns `d` read (they may have changed), and starts it afresh from them. */
  settle(d: Draft): Int32Array {
    let ids = d[IDS];
    for (const i of d[READ]) {
      const id = this.columns[i]!.id(d[OWN][i] as Json);
      d[OWN][i] = UNREAD;
      if (id === ids[i]) continue;
      if (ids === d[IDS]) ids = ids.slice();
      ids[i] = id;
    }
    d[READ].length = 0;
    return (d[IDS] = ids);
  }
  /** The numbers of a state's columns. */
  intern(s: object): Int32Array {
    const d = this.draft(new Int32Array(this.columns.length)) as Draft & Record<string, unknown>;
    for (const [k, v] of Object.entries(s)) d[k] = v;
    return this.settle(d);
  }
}

/** `s` to read only: its fields as they are now, without the copy a draft makes for a step that may write to them. */
export function peek<S>(s: S): S {
  return isDraft(s) ? (s[PEEK] as S) : s;
}

/** A copy of a state (or of a part of one) to write to. */
export function clone<T>(v: T): T {
  if (isDraft(v)) return v[SPACE].draft(v[SPACE].settle(v)) as T;
  return copy(v as Json) as T;
}

const sorted = (c: Counts): Counts => Object.fromEntries(Object.entries(c).sort(([a], [b]) => a.localeCompare(b)));

/** What was wrong at a state (its number, in the order they were found): with it, at its end, or with a step from it. */
export interface Found {
  state: number;
  step: string | null;
  violations: Violation[];
}

/**
 * Every reachable state, breadth first; stops at the first violation, or with `found`, tells it every one and goes on (a
 * state's invariants are told with the first step that led to it).
 */
export function explore<S>(m: Model<S>, limit = 3_000_000, found?: (f: Found) => void): Result {
  const start = m.initial() as object;
  const space = new Space(start, m.records ?? {});
  /** The states, and what tells them apart: themselves, or their canonical forms. */
  const states = new Tuples(space.columns.length);
  const seen = m.canonical ? new Tuples(space.columns.length) : states;
  states.add(space.intern(start));
  // Every state is read on the first of these drafts, every step runs on the second, set back to the state it starts
  // from, and the last is for the canonical forms.
  const [at, x, y] = [0, 0, 0].map(() => space.draft(states.get(0))) as [Draft, Draft, Draft];
  const form = (ids: Int32Array): Int32Array => {
    if (!m.canonical) return ids;
    m.canonical(space.reset(y, ids) as S);
    return space.settle(y);
  };
  if (seen !== states) seen.add(form(states.get(0)));
  /** For each state but the first, the state it was found from and the step taken. */
  const from: number[] = [-1];
  const by: string[] = [""];
  const pathTo = (n: number): string[] => {
    const path: string[] = [];
    for (; from[n]! >= 0; n = from[n]!) path.push(by[n]!);
    return path.reverse();
  };
  const counts: Counts = {};
  let failing: Result["failing"] = null;
  /** Whether to stop. */
  const wrong = (state: number, step: string | null, violations: Violation[]): boolean => {
    if (!violations.length) return false;
    failing ??= { path: step === null ? pathTo(state) : [...pathTo(state), step], violations };
    found?.({ state, step, violations });
    return !found;
  };
  const answer = (): Result => ({ states: seen.size, failing, counts: sorted(counts) });
  const first: Violation[] = [];
  m.check?.(peek(at) as S, first);
  if (wrong(0, null, first)) return answer();
  // The states' numbers are in the order they were found, which is breadth first.
  for (let n = 0; n < seen.size; n++) {
    const ids = states.get(n);
    if (wrong(n, null, m.finish(space.reset(at, ids) as S))) return answer();
    for (const step of m.enabled(peek(space.reset(at, ids)) as S)) {
      space.reset(x, ids);
      const out: Violation[] = [];
      const c: Counts = {};
      step.run(x as S, out, c);
      const to = space.settle(x);
      // A state met as it is needs no form to be known.
      let known = states.find(to) >= 0;
      const key = known ? to : form(to);
      if (!known && seen !== states) known = seen.find(key) >= 0;
      if (!known) m.check?.(peek(x) as S, out);
      if (wrong(n, step.name, out)) return answer();
      if (known) continue;
      seen.add(key);
      if (seen !== states) states.add(to);
      if (seen.size > limit) throw new Error(`state space over ${limit}`);
      for (const k in c) counts[k] = (counts[k] ?? 0) + c[k]!;
      from.push(n);
      by.push(step.name);
    }
  }
  return answer();
}

interface CompletionOptions<S> {
  budget?: number;
  skip?: (name: string) => boolean;
  /** What to answer when `budget` steps were not enough. */
  late?: (st: S) => Violation[];
  /** What the copy is changed in before it is completed. */
  begin?: (st: S) => void;
  /** Named after a violation that a step raised. */
  by?: string;
  memo?: boolean;
}

/**
 * The completion a model's `finish` runs on a copy of the state: the enabled non-fault steps, the first one by `order` (a
 * step name's prefix) each time, until none is enabled, and then the check `end` of the state it ends in. It answers the
 * violations of the steps, of the invariants or of `end`, or that `budget` steps were not enough.
 *
 * It keeps the states of the completions with no violation, with the steps each had left, and answers at the first one
 * it meets again. So `m.enabled`, `m.check`, `skip` and `end` must read nothing but the state (`end` may go on writing to
 * it); a model where they do says `memo: false`.
 */
export function completion<S>(m: Pick<Model<S>, "enabled" | "check">, order: readonly string[], end: (st: S) => Violation[], o: CompletionOptions<S> = {}): (st: S) => Violation[] {
  const { budget = 300, skip, by = "completion" } = o;
  /** The numbers in a tuple are one space's: another exploration of the model starts with none. */
  let space: Space | undefined;
  let good: Tuples;
  let left: number[];
  /** The copy that every completion runs on. */
  let own: Draft;
  return (of) => {
    const draft = isDraft(of);
    const memo = draft && o.memo !== false;
    if (draft && of[SPACE] !== space) {
      space = of[SPACE];
      good = new Tuples(space.columns.length);
      left = [];
      own = space.draft(space.settle(of));
    }
    const st = draft ? (space!.reset(own, space!.settle(of)) as S & Draft) : clone(of);
    o.begin?.(st);
    const met: Int32Array[] = [];
    const passed = (rest: number): Violation[] => {
      for (let i = met.length - 1; i >= 0; i--) if (good.find(met[i]!) < 0) left[good.add(met[i]!)] = ++rest;
      return [];
    };
    for (let i = 0; ; i++) {
      if (memo) {
        const ids = space!.settle(own);
        const known = good.find(ids);
        // One known to end well, but past the budget from here, goes on to fail as it would have.
        if (known >= 0 && i + left[known]! <= budget) return passed(left[known]!);
        met.push(ids);
      }
      if (m.check && (i > 0 || memo)) {
        const out: Violation[] = [];
        m.check(peek(st), out);
        if (out.length && i > 0) return out.map((v) => `${v} (${by})`);
        // The invariants are of the states a step leads to: the first one may break them, and is then not kept as good.
        if (out.length) met.pop();
      }
      const steps = m.enabled(peek(st)).filter((s) => !s.fault && !skip?.(s.name));
      if (!steps.length) {
        const out = end(st);
        // `left` counts the steps after a state: none after this one.
        return out.length || !memo ? out : passed(-1);
      }
      if (i >= budget) return o.late?.(st) ?? [`no convergence within ${budget} steps (enabled: ${steps.map((s) => s.name).join(" | ")})`];
      const next = order.map((k) => steps.find((s) => s.name.startsWith(k))).find((s) => s !== undefined) ?? steps[0]!;
      const out: Violation[] = [];
      next.run(st, out, {});
      if (out.length) return out.map((v) => `${v} (${by})`);
    }
  };
}

/** Runs one trace by its steps' names (each must be enabled), then the end checks. */
export function replay<S>(m: Model<S>, path: readonly string[]): Violation[] {
  const st = m.initial();
  const first: Violation[] = [];
  m.check?.(st, first);
  if (first.length) return first;
  for (const name of path) {
    const step = m.enabled(st).find((s) => s.name === name);
    if (!step) throw new Error(`replay: "${name}" is not enabled (enabled: ${m.enabled(st).map((s) => s.name).join(" | ")})`);
    const out: Violation[] = [];
    step.run(st, out, {});
    m.check?.(st, out);
    if (out.length) return out;
  }
  return m.finish(st);
}
