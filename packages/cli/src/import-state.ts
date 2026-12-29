// What one import of a snapshot ZIP knows between its runs (docs/design/import-at-scale.md §4), beside `.ember/import/convex-<key>.json`:
//   .json          the state file (`ImportState`), changed last: what it does not name does not count, and goes with the next run
//   .sent.jsonl    where each document may be (import-record.ts)
//   .known-<id>    the lines whose documents an answer covers: they are not sent again
//   .plan-<id>/    the plan that is being loaded, with its log (import-plan.ts, import-log.ts). What was sent of it is in neither of the
//                  two above until the plan ends (`settle`)

import { createHash } from "node:crypto";
import { closeSync, existsSync, fsyncSync, mkdtempSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Partition } from "./import-partition.ts";
import type { Project } from "./config.ts";
import { replaceFile, syncFolder } from "./import-files.ts";
import { ImportLog, type LogEntry } from "./import-log.ts";
import { dropSpare, dropPieces, hashFile, readPlan, shardHash, sortPart, type PlanPart } from "./import-plan.ts";
import { SentRecord, type Place } from "./import-record.ts";

export type Left = { documents: number; shards: string[]; file: string };

export type ImportState = {
  version: 2;
  zip: { path: string; size: number; mtimeMs: number };
  url: string;
  /** What the plans before this one sent. `done`: every document of the table that has a shard was sent. */
  tables: Record<string, { done: boolean; imported: number; invalid: number }>;
  files: { line: number; done: boolean; imported: number };
  /** Shards that something was written to since their last `import/finish`. */
  open: string[];
  /** Something was sent by a plan before `plan`, also when `--fresh` started over since (`oneDivision`). */
  sent?: boolean;
  /** One machine of several: the digest (`PlanDigest`) of each table that it began to send, and of the files that no document names (`_storage`), with those of the others. */
  routes?: Record<string, string>;
  /** The name of the file with the lines whose documents were sent. (One without a shard is not among them.) */
  known?: string;
  /** The id of the plan that is being loaded. */
  plan?: string;
  /** Shards whose documents name files or bodies that they do not have: the next run sends those again, and no document that it has sent. */
  again?: string[];
  /** `invalid.jsonl.tmp`, if it is there, is to take the place of `invalid.jsonl`. */
  swap?: boolean;
  /** The documents that earlier runs sent to shards that `route` no longer names. `file` names them. */
  left?: Left | undefined;
};

/** The state file of the CLI before plans. */
type StateV1 = {
  version: 1;
  zip: ImportState["zip"];
  url: string;
  tables: Record<string, { line: number; done: boolean; imported: number; invalid: number }>;
  files: ImportState["files"];
  begun: string[];
  prepared?: string[];
  finished: string[];
  again?: string[];
  left?: Left;
};

/** What a pass over the snapshot found of a table. */
export type PassTable = { read: number; invalid: number; skipped: number; orphans: number; /** That other machines send. */ elsewhere?: number; shards: Record<string, number> };

/** `plan.json`. */
export type PlanMeta = {
  id: string;
  made: string;
  /** Of the schema and the code that made it. */
  print: string;
  /** The tables by number, and those that it sends. */
  tables: string[];
  sends: string[];
  parts: PlanPart[];
  pass: Record<string, PassTable>;
  /** Warnings of the pass. */
  warnings: string[];
  /** The SHA-256 of `refs.jsonl`, and of `places.jsonl`. */
  refs: string;
  places: string;
  /** Which document goes to which shard (`PlanDigest`), those that other machines send too, and which file. */
  digest: string;
  /** The same of each table that the pass read, and, where files are sent, of those that no document names (`_storage`). */
  routes: Record<string, string>;
  /** The ids of plans before this one that a request may still be on its way of. */
  replaces?: string[];
};

/** A set of line numbers. */
export class Lines {
  private bits: Uint8Array;
  last = 0;
  count = 0;
  constructor(bits: Uint8Array = new Uint8Array(0)) {
    this.bits = bits;
    for (let i = 0; i < bits.length; i++) {
      if (bits[i]) this.last = 8 * i + 32 - Math.clz32(bits[i]!);
      for (let b = bits[i]!; b; b &= b - 1) this.count++;
    }
  }
  has(line: number): boolean {
    return (this.bits[(line - 1) >> 3]! & (1 << ((line - 1) & 7))) !== 0;
  }
  add(line: number): void {
    const i = (line - 1) >> 3;
    if (i >= this.bits.length) {
      const more = new Uint8Array(Math.max(1024, i + 1, 2 * this.bits.length));
      more.set(this.bits);
      this.bits = more;
    }
    if (this.has(line)) return;
    this.bits[i]! |= 1 << ((line - 1) & 7);
    this.count++;
    this.last = Math.max(this.last, line);
  }
  bytes(): Uint8Array {
    return this.bits.subarray(0, (this.last + 7) >> 3);
  }
}

export type Known = Map<string, Lines>;

/** A file of its own name, whole and on disk when this returns: a line of JSON with the length of each table's bits, and the bits. */
function writeKnown(path: string, known: Known): void {
  const all = [...known].map(([t, l]) => [t, l.bytes()] as const);
  const fd = openSync(path, "w");
  try {
    const put = (b: Uint8Array) => {
      for (let n = 0; n < b.length; ) n += writeSync(fd, b, n, b.length - n);
    };
    put(Buffer.from(`${JSON.stringify(all.map(([t, b]) => [t, b.length]))}\n`));
    for (const [, b] of all) put(b);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function readKnown(path: string): Known {
  const damaged = (why: string) => new Error(`${path}, which says what earlier runs of this import sent, is damaged or gone (${why}). Nothing was sent. Run it again with --fresh: every document is then sent again, over what the app changed since`);
  let b: Buffer;
  try {
    b = readFileSync(path);
  } catch (e) {
    throw damaged((e as Error).message);
  }
  let at = b.indexOf(10) + 1;
  const out: Known = new Map();
  try {
    for (const [t, n] of JSON.parse(b.toString("utf8", 0, at)) as Array<[string, number]>) {
      if (at + n > b.length) throw new Error("it is too short");
      out.set(t, new Lines(new Uint8Array(b.subarray(at, at + n))));
      at += n;
    }
  } catch (e) {
    throw damaged((e as Error).message);
  }
  return out;
}

export type ImportPaths = ReturnType<typeof importPaths>;

/** The files of the import of `zip` into `url`: of one machine of several, its own. */
export function importPaths(project: Project, zip: string, url: string, partition?: Partition) {
  const st = statSync(zip);
  const key = createHash("sha256").update(`${resolve(zip)}\n${st.size}\n${st.mtimeMs}\n${url}`).digest("hex").slice(0, 16) + (partition ? `-${partition.i}of${partition.n}` : "");
  const dir = join(project.stateDir, "import");
  const at = (what: string) => join(dir, `convex-${key}.${what}`);
  return {
    dir,
    /** Without the partition. */
    whole: `convex-${key.slice(0, 16)}`,
    lock: join(dir, `convex-${key}`),
    state: at("json"),
    invalid: at("invalid.jsonl"),
    sent: at("sent.jsonl"),
    moved: (n: number) => at(`moved-${n}.jsonl`),
    known: (id: string) => `convex-${key}.known-${id}`,
    plan: (id: string) => at(`plan-${id}`),
    /** The plans and the known sets of this import that are there. */
    ids(): Array<{ path: string; id: string; plan: boolean }> {
      const mine = new RegExp(`^convex-${key}\\.(plan|known)-([0-9a-f]+)$`);
      return (existsSync(dir) ? readdirSync(dir) : []).flatMap((f) => {
        const m = mine.exec(f);
        return m ? [{ path: join(dir, f), id: m[2]!, plan: m[1] === "plan" }] : [];
      });
    },
    zip: { path: resolve(zip), size: st.size, mtimeMs: st.mtimeMs },
  };
}

/** The lines of a shard and table of the plan, in its order: the first `done` have an answer, and `tried` were sent. */
type Sent = { shard: string; table: string; done: number; tried: number };
/** A request without an answer. `before`: what was `tried` of each of its tables. */
type Pending = { n: number; d: Array<[table: string, from: number, to: number]>; old: boolean; before: number[] };

/** The plan that is being loaded. */
export class LivePlan {
  readonly dir: string;
  readonly meta: PlanMeta;
  readonly log: ImportLog;
  /** Whether a request of it was sent, in any run. */
  used = false;
  readonly totals = new Map<string, { imported: number; invalid: number }>();
  private readonly sent = new Map<string, Sent>();
  private readonly pending = new Map<string, Pending>();
  /** The number of each shard's last request. */
  private readonly last = new Map<string, number>();
  private readonly look: boolean;

  private constructor(dir: string, meta: PlanMeta, log: ImportLog, look = false) {
    this.look = look;
    this.dir = dir;
    this.meta = meta;
    this.log = log;
  }

  static create(dir: string, meta: PlanMeta): LivePlan {
    return new LivePlan(dir, meta, ImportLog.create(join(dir, "log.jsonl"), meta.id));
  }

  /** null: there is no whole plan in `dir`. */
  static async open(dir: string, look = false): Promise<LivePlan | null> {
    const meta = readPlan<PlanMeta>(dir);
    if (!meta || (await hashFile(join(dir, "places.jsonl"))) !== meta.places) return null;
    if (!look) dropPieces(dir);
    const entries: LogEntry[] = [];
    const log = await ImportLog.open(join(dir, "log.jsonl"), meta.id, (e) => void entries.push(e), look);
    if (!log) return null;
    const live = new LivePlan(dir, meta, log, look);
    for (const e of entries) live.apply(e);
    return live;
  }

  note(e: LogEntry): void {
    this.log.note(e);
    this.apply(e);
  }

  private apply(e: LogEntry): void {
    if ("plan" in e) return;
    const of = (shard: string, table: string): Sent => {
      let x = this.sent.get(`${shard} ${table}`);
      if (!x) this.sent.set(`${shard} ${table}`, (x = { shard, table, done: 0, tried: 0 }));
      return x;
    };
    if ("s" in e) {
      this.used = true;
      const all = e.d.map(([t]) => of(e.s, t));
      this.pending.set(e.s, { n: e.n, d: e.d, old: e.old === true, before: all.map((x) => x.tried) });
      this.last.set(e.s, e.n);
      for (const [i, x] of all.entries()) x.tried = Math.max(x.tried, e.d[i]![2]);
      return;
    }
    const p = this.pending.get(e.a);
    if (p?.n !== e.n) throw new Error(`the import's log has an answer to a request that it does not have (${e.a}, ${e.n})`);
    this.pending.delete(e.a);
    for (const [i, [t, , to]] of p.d.entries()) {
      const x = of(e.a, t);
      if ("no" in e) x.tried = p.before[i]!;
      else {
        x.done = to;
        const [n, [written, invalid]] = [this.totals.get(t) ?? { imported: 0, invalid: 0 }, e.r[i]!];
        this.totals.set(t, { imported: n.imported + written, invalid: n.invalid + invalid });
      }
    }
  }

  /** The number of the next request to `shard`. */
  next(shard: string): number {
    return (this.last.get(shard) ?? 0) + 1;
  }

  /** The requests of the runs before this one whose shards can be asked what became of them. */
  unanswered(): Array<{ shard: string; n: number }> {
    return [...this.pending].flatMap(([shard, p]) => (p.old ? [] : [{ shard, n: p.n }]));
  }

  done(shard: string, table: string): number {
    return this.sent.get(`${shard} ${table}`)?.done ?? 0;
  }

  /** The parts that are not sent whole, with their numbers. */
  left(): Array<[n: number, part: PlanPart]> {
    const { parts } = this.meta;
    const done = parts.map(() => 0);
    for (const x of this.sent.values()) done[shardHash(x.shard) % parts.length]! += x.done;
    return parts.flatMap((p, n) => (done[n]! < p.docs ? [[n, p] as [number, PlanPart]] : []));
  }

  /** How many of its lines have an answer. */
  sentLines(): number {
    let n = 0;
    for (const x of this.sent.values()) n += x.done;
    return n;
  }

  /** Shards that a request was sent to. */
  shards(): Set<string> {
    return new Set([...this.sent.values()].map((x) => x.shard));
  }

  /** The lines of the snapshot whose documents have an answer, and those that were sent. null: all that the plan has. */
  async lines(): Promise<{ done: Known | null; tried: Known | null }> {
    if (!this.left().length) return { done: null, tried: null };
    const [done, tried]: Known[] = [new Map(), new Map()];
    const touched = new Set([...this.sent.values()].filter((x) => x.tried).map((x) => shardHash(x.shard) % this.meta.parts.length));
    const each = async (n: number, scratch: string) => {
      const part = await sortPart(this.dir, n, this.meta.parts[n]!, undefined, scratch);
      try {
        let [shard, table, at] = ["", -1, 0];
        let x: Sent | undefined;
        for await (const d of part.docs()) {
          if (d.shard !== shard || d.table !== table) {
            [shard, table, at] = [d.shard, d.table, 0];
            x = this.sent.get(`${shard} ${this.meta.tables[table]}`);
          }
          at++;
          if (x && at <= x.done) linesOf(done!, x.table).add(d.line);
          if (x && at <= x.tried) linesOf(tried!, x.table).add(d.line);
        }
      } finally {
        part.close();
      }
    };
    // (A dry run writes nothing to a folder that a load beside it may be using, and delete. This one is its owner's alone too.)
    const scratch = this.look ? mkdtempSync(join(tmpdir(), "ember-import-")) : this.dir;
    try {
      for (const n of touched) await each(n, scratch);
    } finally {
      dropSpare();
      if (this.look) rmSync(scratch, { recursive: true, force: true });
    }
    return { done: done!, tried: tried! };
  }
}

const linesOf = (all: Known, table: string): Lines => {
  let l = all.get(table);
  if (!l) all.set(table, (l = new Lines()));
  return l;
};

/** Where documents may be, by table and line. */
export interface Places {
  tables(): string[];
  end(table: string): number;
  reader(table: string): (line: number) => Place | undefined;
  close(): void;
}

/** `old`, and what was sent of a plan: its documents' new shards first. */
function withPlan(old: Places | null, plan: Places, tried: Known | null): Places {
  const sent = (table: string, end: number) => tried === null ? end : Math.min(end, tried.get(table)?.last ?? 0);
  return {
    tables: () => [...new Set([...(old?.tables() ?? []), ...plan.tables()])].filter((t) => old?.end(t) || sent(t, plan.end(t))),
    end: (t) => Math.max(old?.end(t) ?? 0, sent(t, plan.end(t))),
    reader(t) {
      const [was, now, of] = [old?.reader(t), plan.reader(t), tried?.get(t)];
      return (line) => {
        const o = was?.(line);
        const to = (tried === null || of?.has(line) ? now(line)?.[0] : null) ?? null;
        return to === null ? o : ([to, ...new Set(o)].filter((s, i) => i === 0 || (s !== null && s !== to)) as unknown as Place);
      };
    },
    close() {
      old?.close();
      plan.close();
    },
  };
}

/** What the runs before this one left. `look`: no file is changed. */
export type Opened = {
  state: ImportState | null;
  known: Known;
  /** null: there is none. */
  places: Places | null;
  live: LivePlan | null;
  /** Documents were sent and the record does not say where: `route` cannot be compared for them. */
  gap: boolean;
  /** The id of the plan that the state names and that cannot be read (`--fresh`). */
  lost?: string;
  /** The known set cannot be read (`--fresh` alone goes on from that). */
  unread: boolean;
  close(): Promise<void>;
};

/** `fresh`: every document is sent again, so what is lost of the earlier runs stops nothing. */
export async function openImport(at: ImportPaths, { look, fresh }: { look: boolean; fresh: boolean }, check: (sent: Iterable<{ table: string; shard: string }>) => void, log: (l: string) => void): Promise<Opened> {
  const raw = existsSync(at.state) ? (JSON.parse(readFileSync(at.state, "utf8")) as ImportState | StateV1) : null;
  if (raw && raw.version !== 1 && raw.version !== 2) throw new Error(`${at.state} was written by a newer version of the ember CLI: update the CLI (@freecorps/ember-cli) and run this again. Nothing was sent`);
  let live: LivePlan | null = null;
  let record: SentRecord | null = null;
  let gap = false;
  let unread = false;
  /** The plan that the state names and cannot be read: its folder stays until `startPlan`. */
  let lost: string | undefined;
  try {
    if (raw?.version === 2 && raw.swap && !look) {
      swapInvalid(at);
      delete raw.swap;
      replaceFile(at.state, JSON.stringify(raw, null, 2));
    }
    if (raw?.version === 2 && raw.plan !== undefined) {
      const dir = at.plan(raw.plan);
      live = await LivePlan.open(dir, look);
      if (!live && !fresh) throw new Error(`${dir}, the plan of an earlier run of this import, is gone or damaged, and with it what that run sent. Nothing was sent now. Run the import again with --fresh: every document is then sent again, over what the app changed since`);
      gap = !live;
      if (!live) {
        lost = raw.plan;
        raw.sent = true;
        delete raw.plan;
      }
      // A stop between the state file and this.
      const next = join(dir, "sent.jsonl");
      if (existsSync(next) && !look) {
        renameSync(next, at.sent);
        syncFolder(at.dir);
        syncFolder(dir);
      }
      if (look && existsSync(next)) record = await SentRecord.open(next, true);
    }
    if (raw && !record && existsSync(at.sent)) record = await SentRecord.open(at.sent, look);
    let known: Known = new Map();
    let state: ImportState | null = null;
    if (raw && !record) gap = true;
    if (!raw && !look && existsSync(at.sent)) {
      if (statSync(at.sent).size) {
        const aside = `${at.sent}.${Date.now()}.old`;
        renameSync(at.sent, aside);
        log(`warning: the state file of an earlier run of this import is gone, but not its record of where it sent each document. ${CANNOT_TELL}. The record is kept: ${aside}`);
      } else rmSync(at.sent);
    }
    if (raw?.version === 1) {
      const { begun, finished, prepared, tables, ...rest } = raw;
      if (!fresh) check((prepared ?? []).map((k) => ({ shard: k.slice(0, k.lastIndexOf(" ")), table: k.slice(k.lastIndexOf(" ") + 1) })));
      for (const [t, x] of Object.entries(tables)) {
        const place = record?.reader(t);
        // (Not those that had no shard: nothing was sent of them.)
        for (let line = 1; line <= x.line; line++) if (place?.(line)?.[0] !== null) linesOf(known, t).add(line);
      }
      const over = new Set(finished);
      state = { ...rest, version: 2, tables: Object.fromEntries(Object.entries(tables).map(([t, { line: _l, ...x }]) => [t, x])), open: begun.filter((s) => !over.has(s)), sent: true };
      gap = begun.length > 0 && !record;
      if (!look) {
        const id = "0";
        writeKnown(join(at.dir, at.known(id)), known);
        syncFolder(at.dir);
        state.known = at.known(id);
        replaceFile(at.state, JSON.stringify(state, null, 2));
      }
    } else if (raw) {
      state = raw;
      try {
        if (state.known) known = readKnown(join(at.dir, state.known));
      } catch (e) {
        if (!fresh) throw e;
        unread = true;
      }
    }
    // (Each run says it: the record keeps such a hole, see `settle`.)
    if (record) for (const [t, lines] of known) gap ||= record.lacks(t, lines);
    if (!look) {
      for (const x of at.ids()) {
        if (x.plan ? x.id === state?.plan || x.id === lost : at.known(x.id) === state?.known) continue;
        // (Without a state file nobody knows what became of a plan that was sent from.)
        const left = x.plan && !state ? await LivePlan.open(x.path) : null;
        await left?.log.close();
        if (left?.used) {
          renameSync(x.path, `${x.path}.old`);
          log(`warning: the state file of an earlier run of this import is gone, but not the plan that it sent from. ${CANNOT_TELL}. The plan is kept: ${x.path}.old`);
        } else rmSync(x.path, { recursive: true, force: true });
      }
    }
    let places: Places | null = record;
    if (live && look) {
      const plan = await SentRecord.open(join(live.dir, "places.jsonl"), true);
      const tried = live.lines().then((x) => x.tried);
      places = withPlan(record, plan, await (fresh ? tried.catch(() => null) : tried));
    }
    const out: Opened = {
      state, known, places, live, gap, unread, ...(lost === undefined ? {} : { lost }),
      async close() {
        out.places?.close();
        await out.live?.log.close();
      },
    };
    return out;
  } catch (e) {
    record?.close();
    await live?.log.close();
    throw e;
  }
}

/** The documents that the pass of `--fresh` found invalid take the place of the older ones. (Without the file it is done already.) */
export function swapInvalid(at: ImportPaths): void {
  if (existsSync(`${at.invalid}.tmp`)) renameSync(`${at.invalid}.tmp`, at.invalid);
}

/**
 * Ends the plan of `o`: what was sent of it goes to the known set and the record, and then the state file no longer names it. A stop before
 * that finds the same plan again, and does the same. `done`: its tables are.
 *
 * `fresh`: that is in the memory of this run alone, and the files stay as they are until `startPlan`: a stop before it leaves a plan with a
 * request that nobody knows the end of to every later run, which has to ask for it too. A plan or a known set that cannot be read is no end
 * then. It goes on to stop every run without `--fresh`.
 */
export async function settle(at: ImportPaths, o: Opened, { done = false, fresh = false } = {}): Promise<void> {
  const { live, state } = o;
  if (!live || !state) return;
  if (live.used) state.sent = true;
  const plan = await SentRecord.open(join(live.dir, "places.jsonl"), true);
  const next = `${at.sent}.tmp`;
  const found = await live.lines().catch((e: unknown) => {
    if (fresh) return null;
    plan.close();
    throw e;
  });
  if (!found || fresh) {
    o.places = withPlan(o.places, plan, found ? found.tried : null);
    state.open = [...new Set([...state.open, ...live.shards()])].sort();
    delete state.plan;
    o.live = null;
    return live.log.close();
  }
  try {
    const { done: answered, tried } = found;
    for (const t of plan.tables()) {
      const place = plan.reader(t);
      const has = answered?.get(t);
      for (let line = 1, end = answered ? (has?.last ?? 0) : plan.end(t); line <= end; line++) if (answered ? has!.has(line) : (place(line)?.[0] ?? null) !== null) linesOf(o.known, t).add(line);
    }
    const places = withPlan(o.places, plan, tried);
    const record = SentRecord.create(next, true);
    try {
      for (const t of places.tables()) {
        const place = places.reader(t);
        for (let line = 1, end = places.end(t); line <= end; line++) {
          // (Sent, and nobody knows where: the record goes on not saying it. It would read as "has no shard".)
          const at = place(line) ?? (o.known.get(t)?.has(line) ? null : ([null] as const));
          if (at) record.add(t, line, at);
        }
      }
      record.sync();
    } finally {
      record.close();
    }
  } finally {
    plan.close();
  }
  o.places?.close();
  o.places = null;
  renameSync(next, at.sent);
  const name = at.known(live.meta.id);
  const old = state.known;
  writeKnown(join(at.dir, name), o.known);
  syncFolder(at.dir);
  for (const [t, n] of live.totals) {
    const x = (state.tables[t] ??= { done: false, imported: 0, invalid: 0 });
    x.imported += n.imported;
    x.invalid += n.invalid;
  }
  if (done) for (const t of live.meta.sends) (state.tables[t] ??= { done: false, imported: 0, invalid: 0 }).done = true;
  state.open = [...new Set([...state.open, ...live.shards()])].sort();
  state.known = name;
  delete state.plan;
  saveState(at, state);
  await live.log.close();
  o.live = null;
  rmSync(live.dir, { recursive: true, force: true });
  if (old && old !== name) rmSync(join(at.dir, old), { force: true });
  o.places = await SentRecord.open(at.sent);
}

/** Whole or not at all: neither a stop nor a power cut leaves half of it. */
export const saveState = (at: ImportPaths, state: ImportState): void => replaceFile(at.state, JSON.stringify(state, null, 2));

export const CANNOT_TELL = "This run cannot tell whether `route` has changed since; if it has, documents may be in two shards when it ends";
