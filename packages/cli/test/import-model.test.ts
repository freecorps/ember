// `ember import convex <snapshot.zip>` run at random (#223): the command's own code, on the real files, with a shard kept in memory. A run
// is killed at any write to the disk or request, in the middle of a write too; the power is cut, and what was not flushed is lost in part;
// answers and requests are lost, and copies of them come runs later; between runs the app writes, the runtime is upgraded (from one that
// does not know numbered requests) or rolled back, and import.config.ts, `--only`, `--fresh`, `--strict` and the size of batches change.
// Some walks are of two machines (`--partition`), each with its own runs of all this, in one folder.
// What holds is in `World.write` (at each request) and the end of `walk`.
//
//   SEED=17 bunx vitest run test/import-model.test.ts          one walk, with what it did
//   WALKS=20000 bunx vitest run test/import-model.test.ts      more of them
import type * as Fs from "node:fs";
import { createHash } from "node:crypto";
import { basename, dirname, join } from "node:path";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { decodeJson } from "@freecorps/ember-values";
import { defineImport, defineSchema, defineShard, defineTable, makeConvexId, seededRandom, v } from "@freecorps/ember-server";
import type { Project } from "../src/config.ts";
import { importConvex, type ConvexImportReport, type ImportTarget } from "../src/import-convex.ts";
import { isMine, PlanDigest } from "../src/import-partition.ts";
import { ZipWriter } from "../src/zip.ts";
import { TMP } from "./helpers.ts";

const real = await vi.importActual<typeof Fs>("node:fs");
const root = join(TMP, `import-model-${process.pid}`);
const dir = join(root, ".ember", "import");

// ------------------------------------------------------------------------------------------------ the disk

class Killed extends Error {}

/** A file, whatever its name: what is on the disk for sure, and where it is (gone: what it had). */
type File = { flushed: Buffer; path: string | null; last: Buffer };
/** A change of names, in the order made: `path` has `file` now, or nothing. A folder: null. */
type Change = { path: string; file: File | null | undefined };

/** What of the import's folder a power cut leaves. */
const disk = {
  files: new Map<string, File>(),
  names: new Map<string, File | null>(),
  changes: [] as Change[],
  fds: new Map<number, File | string>(),
  /** Counts down to the end of the run; -1: it goes on. */
  left: -1,
  dead: false,
  random: Math.random,
  onLog: (_line: string) => {},
  onFlush: () => {},
  reset() {
    real.rmSync(dir, { recursive: true, force: true });
    this.files.clear();
    this.names.clear();
    this.changes = [];
    this.fds.clear();
    this.revive();
  },
  revive() {
    [this.left, this.dead] = [-1, false];
  },
  /** One more thing done. true: this is the last one, done in part or not at all. */
  step(): boolean {
    if (this.dead) throw new Killed("killed");
    if (this.left < 0 || this.left-- > 0) return false;
    return (this.dead = true);
  },
  content: (f: File) => (f.path === null ? f.last : real.readFileSync(f.path)),
  flush(f: File) {
    f.flushed = this.content(f);
  },
  flushNames(folder: string) {
    this.changes = this.changes.filter((c) => {
      if (dirname(c.path) !== folder) return true;
      this.apply(this.names, c);
      return false;
    });
  },
  apply(names: Map<string, File | null>, { path, file }: Change) {
    if (file !== undefined) return void names.set(path, file);
    names.delete(path);
    for (const p of [...names.keys()]) if (p.startsWith(`${path}/`)) names.delete(p);
  },
  make(path: string): File {
    let f = this.files.get(path);
    if (!f) {
      this.files.set(path, (f = { flushed: Buffer.alloc(0), path, last: Buffer.alloc(0) }));
      this.changes.push({ path, file: f });
    }
    return f;
  },
  gone(path: string) {
    const f = this.files.get(path);
    if (!f) return;
    f.last = real.readFileSync(path);
    f.path = null;
    this.files.delete(path);
  },
  cut() {
    const names = new Map(this.names);
    for (const c of this.changes.slice(0, Math.floor(this.random() * (this.changes.length + 1)))) this.apply(names, c);
    const out: Array<[string, Buffer | null]> = [];
    for (const [path, f] of names) {
      if (dirname(path) !== dir && !names.has(dirname(path))) continue;
      if (f === null) {
        out.push([path, null]);
        continue;
      }
      const now = this.content(f);
      const grown = now.subarray(0, f.flushed.length).equals(f.flushed);
      const keep = this.random();
      out.push([path, grown ? now.subarray(0, f.flushed.length + Math.floor(this.random() * (now.length - f.flushed.length + 1))) : keep < 0.5 ? f.flushed : now]);
    }
    this.reset();
    real.mkdirSync(dir, { recursive: true });
    for (const [path, bytes] of out.sort(([a], [b]) => (a < b ? -1 : 1))) {
      if (bytes === null) real.mkdirSync(path, { recursive: true });
      else real.writeFileSync(path, bytes);
      this.names.set(path, bytes === null ? null : { flushed: bytes, path, last: bytes });
      if (bytes !== null) this.files.set(path, this.names.get(path)!);
    }
  },
};
const mine = (path: unknown): path is string => typeof path === "string" && path.startsWith(`${dir}/`);

vi.mock("node:fs", async (original) => {
  const fs = await original<typeof Fs>();
  const bytesOf = (x: unknown) => (typeof x === "string" ? Buffer.from(x) : Buffer.from(x as Uint8Array));
  const part = (b: Buffer) => b.subarray(0, Math.floor(disk.random() * (b.length + 1)));
  const over = {
    openSync(path: string, flags: string) {
      if (path !== dir && !mine(path)) return fs.openSync(path, flags);
      if (disk.dead) throw new Killed("killed");
      if (flags !== "r" && disk.step()) throw new Killed("killed");
      const fd = fs.openSync(path, flags);
      disk.fds.set(fd, fs.statSync(path).isDirectory() ? path : disk.make(path));
      return fd;
    },
    writeSync(fd: number, b: Uint8Array, at = 0, length = b.length - at, position?: number | null) {
      const f = disk.fds.get(fd);
      if (!f) return fs.writeSync(fd, b, at, length, position);
      const last = disk.step();
      const bytes = Buffer.from(b.buffer, b.byteOffset + at, last ? Math.floor(disk.random() * (length + 1)) : length);
      fs.writeSync(fd, bytes, 0, bytes.length, position);
      if (last) throw new Killed("killed");
      if (typeof f !== "string" && f.path && basename(f.path) === "log.jsonl") disk.onLog(bytes.toString("utf8"));
      return length;
    },
    writeFileSync(path: string | number, x: unknown) {
      if (typeof path === "number") return void over.writeSync(path, bytesOf(x));
      if (!mine(path)) return fs.writeFileSync(path, x as string);
      const last = disk.step();
      disk.make(path);
      fs.writeFileSync(path, last ? part(bytesOf(x)) : bytesOf(x));
      if (last) throw new Killed("killed");
    },
    appendFileSync(path: string, x: unknown, o?: { flush?: boolean }) {
      const last = disk.step();
      const f = disk.make(path);
      fs.appendFileSync(path, last ? part(bytesOf(x)) : bytesOf(x));
      if (last) throw new Killed("killed");
      if (o?.flush) disk.flush(f);
    },
    renameSync(from: string, to: string) {
      if (disk.step()) throw new Killed("killed");
      if (!disk.files.has(from)) throw new Error(`the model does not know how to rename ${from}`);
      disk.gone(to);
      fs.renameSync(from, to);
      const f = disk.files.get(from)!;
      disk.files.delete(from);
      f.path = to;
      disk.files.set(to, f);
      disk.changes.push({ path: to, file: f }, { path: from, file: undefined });
    },
    rmSync(path: string, o?: Fs.RmOptions) {
      if (!fs.existsSync(path)) return;
      if (disk.step()) throw new Killed("killed");
      const inside = [...disk.files.keys()].filter((p) => p.startsWith(`${path}/`));
      // (A folder goes file by file.)
      for (const p of inside) {
        if (disk.step()) throw new Killed("killed");
        disk.gone(p);
        fs.rmSync(p);
        disk.changes.push({ path: p, file: undefined });
      }
      disk.gone(path);
      fs.rmSync(path, o);
      disk.changes.push({ path, file: undefined });
    },
    mkdirSync(path: string, o?: Fs.MakeDirectoryOptions) {
      if (mine(path) && disk.step()) throw new Killed("killed");
      fs.mkdirSync(path, o);
      if (mine(path)) disk.changes.push({ path, file: null });
    },
    ftruncateSync(fd: number, n: number) {
      if (disk.step()) throw new Killed("killed");
      fs.ftruncateSync(fd, n);
    },
    fsyncSync(fd: number) {
      if (disk.step()) throw new Killed("killed");
      const f = disk.fds.get(fd);
      if (typeof f === "string") return disk.flushNames(f);
      if (!f) return;
      disk.flush(f);
      if (f.path && basename(f.path) === "log.jsonl") disk.onFlush();
    },
    fsync(fd: number, done: (e: Error | null) => void) {
      const f = disk.fds.get(fd) as File;
      setImmediate(() => {
        if (disk.dead || disk.step()) return done(new Killed("killed"));
        disk.flush(f);
        if (f.path && basename(f.path) === "log.jsonl") disk.onFlush();
        done(null);
      });
    },
    closeSync(fd: number) {
      disk.fds.delete(fd);
      fs.closeSync(fd);
    },
  };
  return { ...fs, ...over };
});

// One run at a time here, and a killed one leaves no lock.
vi.mock("../src/import-files.ts", async (original) => ({ ...(await original<typeof import("../src/import-files.ts")>()), onlyRun: () => () => {} }));

// ------------------------------------------------------------------------------------------------ the project

const schema = defineSchema({
  shards: { org: defineShard({ key: v.string() }) },
  tables: {
    plans: defineTable({ name: v.string() }).replicated(),
    projects: defineTable({ org: v.string(), name: v.string() }),
    tasks: defineTable({ projectId: v.id("projects"), title: v.string(), note: v.optional(v.blob()) }),
    teams: defineTable({ org: v.string(), name: v.string(), logo: v.optional(v.file()) }),
  },
});
const TABLES = ["plans", "projects", "tasks", "teams"] as const;
type Table = (typeof TABLES)[number];
type Doc = { _id: string; _creationTime: number; [k: string]: unknown };

/** `import.config.ts`. `text`: a change that has no effect. `kept`: teams go where a `Map` says that `transform` fills from the projects. */
type Config = { text: number; to: string; nowhere: boolean; kept: boolean; /** One organization has another shard. */ one: boolean };
/** Something that the config reads and its text does not tell. */
let outside = "";
let config: Config;
const shardOf = (c: Config, t: Table, d: Doc, org: (id: string) => string | undefined): string | null => {
  const at = (o: string | undefined, x = "") => (o === undefined || o === "none" ? null : `org:${c.to}${x}${c.one && o === "initech" ? "one-" : ""}${o}`);
  if (t === "plans") return "global:main";
  if (t === "tasks") return at(org(String(d.projectId)));
  if (t === "teams") return c.nowhere ? null : at(String(d.org), outside);
  return at(String(d.org));
};
vi.mock("../src/build.ts", async (original) => ({
  ...(await original<typeof import("../src/build.ts")>()),
  loadProjectCode: async () => {
    // (Each run is a new process: what the config keeps is gone.)
    const c = config;
    const kept = new Map<string, string>();
    return {
      schema,
      codeHash: JSON.stringify(c),
      importConfig: defineImport({
        via: { tasks: "projectId" },
        transform: (table, doc) => {
          if ((table as Table) === "projects") kept.set(String(doc.org), String(doc.org));
          return doc;
        },
        route: (table, doc) => shardOf(c, table as Table, c.kept && (table as Table) === "teams" ? { ...(doc as Doc), org: kept.get(String(doc.org)) ?? "none" } : (doc as Doc), () => undefined),
      }),
    };
  },
}));

// ------------------------------------------------------------------------------------------------ the snapshots

type Snapshot = { zip: string; docs: Record<Table, Doc[]>; files: string[]; org: Map<string, string> };
const NUMBERS = { plans: 10001, projects: 10002, tasks: 10003, teams: 10004, _storage: 10005 };
const pick = <T>(r: () => number, xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;

async function snapshot(n: number): Promise<Snapshot> {
  const r = seededRandom(1000 + n);
  const doc = (t: keyof typeof NUMBERS, x: object): Doc => ({ _id: makeConvexId(NUMBERS[t], r), _creationTime: 1690000000000 + Math.floor(r() * 5), ...x });
  const some = (most: number) => Array.from({ length: Math.floor(r() * (most + 1)) });
  const org = () => pick(r, ["acme", "globex", "initech", "umbrella", "none"]);
  const files = some(4).map(() => makeConvexId(NUMBERS._storage, r));
  const projects = some(8).map((_, i) => doc("projects", { org: org(), name: r() < 0.1 ? "bad" : `p${i}` }));
  const docs = {
    plans: some(3).map((_, i) => doc("plans", { name: `f${i}` })),
    projects,
    tasks: some(16).map((_, i) => doc("tasks", { projectId: projects.length && r() < 0.9 ? pick(r, projects)._id : makeConvexId(NUMBERS.projects, r), title: r() < 0.1 ? "bad" : `t${i}`, ...(r() < 0.3 ? { note: r() < 0.2 ? 5 : `note ${i}` } : {}) })),
    teams: some(8).map((_, i) => doc("teams", { org: org(), name: `m${i}`, ...(files.length && r() < 0.5 ? { logo: pick(r, files) } : {}) })),
  };
  const zip = join(root, `s${n}.zip`);
  const w = new ZipWriter(zip);
  await w.add("_tables/documents.jsonl", Object.entries(NUMBERS).map(([name, id]) => `${JSON.stringify({ name, id })}\n`).join(""));
  for (const [t, ds] of Object.entries(docs)) await w.add(`${t}/documents.jsonl`, ds.map((d) => `${JSON.stringify(d)}\n`).join(""));
  await w.add("_storage/documents.jsonl", files.map((_id) => `${JSON.stringify({ _id, _creationTime: 1 })}\n`).join(""));
  for (const f of files) await w.add(`_storage/${f}`, `bytes of ${f}`);
  await w.close();
  return { zip, docs, files, org: new Map(projects.map((d) => [d._id, String(d.org)])) };
}

// ------------------------------------------------------------------------------------------------ the environment

/** `age`: how many --fresh had begun when the request that wrote it was sent. -1: nothing keeps it from being written again (an older runtime wrote it). */
type Row = { table: string; doc: Doc; edited: boolean; age: number };
/** What a shard keeps of a plan (`import-load.ts` of the server). `ids`: of the documents of its last request. */
type Load = { number: number; answer: object[] | null; replaced: boolean; ids: string[] };
type Shard = { rows: Map<string, Row>; files: Set<string>; bodies: Set<string>; begun: Set<string>; loads: Map<string, Load>; open: boolean };
type Body = { shard: string; table: string; tables: unknown[]; docs: Doc[]; rows: Array<{ id: string }>; strict?: boolean; plan: string; number: number; replaces?: string[]; close?: boolean; foreignIds?: object };

class World {
  readonly shards = new Map<string, Shard>();
  /** Of this run: every request, and those that are for more than asking. */
  calls = 0;
  requests = 0;
  fresh = false;
  /** The runtime takes numbered requests. */
  modern = true;
  /** Two machines load it, or one (0). */
  machines: 0 | 2 = 0;
  /** Whose run this is: 1 or 2, and 0 for the one that loads all. */
  machine = 0;
  /** How many --fresh of each have begun to send. */
  readonly ages = [0, 0, 0];
  /** Machine and table → where the documents of all machines went when it sent some of it. It may not send another part of it by another `route`. */
  private readonly went = new Map<string, string>();
  /** Numbered requests that may come once more, whenever. */
  late: Array<() => void> = [];
  /** The request of this run whose answer is lost, or that never comes. */
  lose: { n: number; done: boolean } | null = null;
  /** Shard → the ids of its request under way. */
  private readonly sent = new Map<string, string[]>();
  /** Machine and document whose answer a run wrote down: no later one may send them. `noted`: not flushed, so a power cut may lose it. */
  readonly sure = new Set<string>();
  noted = new Set<string>();
  readonly snap: Snapshot;
  private readonly random: () => number;
  constructor(snap: Snapshot, random: () => number) {
    this.snap = snap;
    this.random = random;
    disk.onLog = (line) => {
      const e = JSON.parse(line) as { a?: string; no?: true };
      if (e.a === undefined || e.no) return;
      for (const id of this.sent.get(e.a) ?? []) this.noted.add(`${this.machine} ${id}`);
    };
    disk.onFlush = () => this.flushed();
  }
  forget(): void {
    this.ages[this.machine]!++;
    for (const of of [this.sure, this.noted, this.went]) for (const x of of.keys()) if (x.startsWith(`${this.machine} `)) of.delete(x);
  }
  flushed(): void {
    // (Each machine has a log of its own.)
    for (const x of this.noted) if (x.startsWith(`${this.machine} `)) this.sure.add(x), this.noted.delete(x);
  }
  at(name: string): Shard {
    let s = this.shards.get(name);
    if (!s) this.shards.set(name, (s = { rows: new Map(), files: new Set(), bodies: new Set(), begun: new Set(), loads: new Map(), open: false }));
    return s;
  }
  readonly target: ImportTarget = {
    url: "http://127.0.0.1:2/",
    adminToken: "t",
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const n = ++this.calls;
      const { pathname, searchParams } = new URL(String(input));
      const path = pathname.split("/").at(-1)!;
      const b = path === "blob" || !init?.body ? null : (decodeJson(typeof init.body === "string" ? init.body : new TextDecoder().decode(init.body as Uint8Array)) as Body);
      const asks = path === "capabilities" || b?.close === true;
      if (!asks && ++this.requests === 1 && this.fresh) this.forget();
      const to = b?.shard ?? searchParams.get("shard");
      if (to !== null && this.machines && !isMine({ i: this.machine, n: this.machines })(to)) throw new Error(`machine ${this.machine} sends ${path} to ${to}`);
      const age = this.ages[this.machine]!;
      const again = () => {
        if (path === "load" && this.random() < 0.7) this.late.push(() => void this.load(b!, age, true));
      };
      this.arrive(0.1);
      if (disk.step()) {
        // Killed as it was sent: the shard has it, or not.
        again();
        if (this.random() < 0.5) this.answer(path, b, age);
        throw new Killed("killed");
      }
      for (let i = Math.floor(this.random() * 3); i > 0; i--) await new Promise((f) => setImmediate(f));
      if (disk.dead && this.random() < 0.5) throw (again(), new Killed("killed"));
      if (this.lose?.n === n && !this.lose.done) throw (again(), new Error("lost"));
      const r = this.answer(path, b, age);
      for (let i = Math.floor(this.random() * 3); i > 0; i--) await new Promise((f) => setImmediate(f));
      if (disk.dead) throw (again(), new Killed("killed"));
      if (this.lose?.n === n) throw (again(), new Error("lost"));
      if (path === "capabilities") return Response.json(r);
      return "code" in r ? Response.json({ ok: false, error: r }, { status: 400 }) : Response.json({ ok: true, value: r });
    }) as typeof fetch,
  };
  /** Each copy that is on its way comes now, or later. */
  arrive(p: number): void {
    const now = this.late.filter(() => this.random() < p);
    this.late = this.late.filter((x) => !now.includes(x));
    for (const f of now) f();
  }
  private answer(path: string, b: Body | null, age: number): object {
    if (path === "capabilities") return { features: this.modern ? ["import/load"] : [] };
    if (path === "blob") return { key: "k", exists: false };
    if (!b) throw new Error(path);
    const s = this.at(b.shard);
    if (path === "finish") {
      s.open = false;
      const lacks = this.lacks(s).map((x) => x.id);
      return { missingFiles: { count: lacks.length, ids: lacks } };
    }
    if (path === "load") return this.load(b, age, false);
    s.open = true;
    if (path === "begin") return ((b.tables as string[]).forEach((t) => s.begun.add(t)), { converted: [] });
    if (path === "bodies") return (b.rows.forEach((x) => s.bodies.add(x.id)), { written: b.rows.length, need: [] });
    if (path === "files") return (b.rows.forEach((x) => s.files.add(x.id)), { here: [] });
    if (path !== "batch" || this.modern) throw new Error(path);
    if (!s.begun.has(b.table)) throw new Error(`${b.shard} got ${b.table} before its begin`);
    return this.write(s, b, [b], -1, false)?.[0] ?? { code: "ValidationError", message: "invalid document" };
  }
  /** As `Importer.load`. `copy`: nobody waits for the answer. */
  private load(b: Body, age: number, copy: boolean): object {
    if (!this.modern) throw new Error("an older runtime has no import/load");
    const s = this.at(b.shard);
    // A number that a power cut takes from the log would be given to another request, which the shard then takes for this one.
    const line = `{"s":${JSON.stringify(b.shard)},"n":${b.number},`;
    if (!copy && ![...disk.files].some(([path, f]) => path.includes(`.plan-${b.plan}/`) && f.flushed.includes(line))) throw new Error(`${b.shard} got request ${b.number}, which is not on the disk`);
    const was = s.loads.get(b.plan);
    if (was?.replaced && !b.close) {
      if (!copy) throw new Error(`${b.shard} refused the plan that is being sent`);
      return {};
    }
    if (was && was.number >= b.number) {
      if (was.number > b.number) {
        if (!copy) throw new Error(`${b.shard} had a later request than ${b.number}`);
        return { state: "late" };
      }
      if (!copy) this.sent.set(b.shard, was.ids);
      return was.answer ? { state: "applied", tables: was.answer } : { state: "closed" };
    }
    if (b.close) {
      s.loads.set(b.plan, { number: b.number, answer: null, replaced: was?.replaced ?? false, ids: [] });
      this.replace(s, b);
      return { state: "closed" };
    }
    if (!b.foreignIds) throw new Error(`${b.shard} got no foreign-id map`);
    const parts = b.tables as Array<{ table: string; docs: Doc[] }>;
    const answer = this.write(s, b, parts, age, copy);
    if (!answer) return { code: "ValidationError", message: "invalid document" };
    s.open = true;
    s.loads.set(b.plan, { number: b.number, answer, replaced: false, ids: parts.flatMap((t) => t.docs.map((d) => d._id)) });
    this.replace(s, b);
    return { state: "applied", tables: answer };
  }
  private replace(s: Shard, b: Body): void {
    for (const plan of b.replaces ?? []) s.loads.set(plan, { number: 0, answer: null, ids: [], ...s.loads.get(plan), replaced: true });
  }
  /** What documents of `s` name and it does not have. */
  lacks(s: Shard): Array<{ doc: string; id: string }> {
    return [...s.rows.values()].flatMap(({ doc }) => [doc.logo, (doc.note as { id: string } | undefined)?.id].filter((x): x is string => typeof x === "string" && !s.files.has(x) && !s.bodies.has(x)).map((id) => ({ doc: doc._id, id })));
  }
  /** null: refused whole. */
  private write(s: Shard, b: Body, parts: Array<{ table: string; docs: Doc[] }>, age: number, copy: boolean): object[] | null {
    if (!copy) this.sent.set(b.shard, parts.flatMap((t) => t.docs.map((d) => d._id)));
    const isBad = (d: Doc) => d.title === "bad" || d.name === "bad";
    if (b.strict && parts.some((t) => t.docs.some(isBad))) return null;
    for (const { table } of copy ? [] : parts) {
      const [k, now] = [`${this.machine} ${table}`, JSON.stringify(this.want(table as Table).map((x) => [x.doc._id, x.shard]))];
      if (this.machines && (this.went.get(k) ?? now) !== now) throw new Error(`machine ${this.machine} sends ${table} by another route than before`);
      this.went.set(k, now);
    }
    return parts.map(({ table, docs }) => {
      let last: Doc | null = null;
      for (const d of docs) {
        if (last && (last._creationTime > d._creationTime || (last._creationTime === d._creationTime && last._id >= d._id))) throw new Error(`${b.shard} got ${table} out of order`);
        last = d;
        if (!copy) {
          if (!this.fresh && [this.sure, this.noted].some((x) => x.has(`${this.machine} ${d._id}`))) throw new Error(`${d._id} was sent again: the answer of ${b.shard} was on the disk`);
          const elsewhere = [...this.shards].filter(([name, x]) => name !== b.shard && x.rows.has(d._id)).map(([name]) => name);
          const named = this.named().get(d._id) ?? [];
          // (One in a shard of the other machine: `went`. That one's own --fresh, which names it, may come later.)
          const others = (name: string) => this.machines > 0 && !isMine({ i: this.machine, n: this.machines })(name);
          for (const name of elsewhere) if (!named.includes(name) && !others(name)) throw new Error(`${d._id} goes to ${b.shard}, is in ${name}, and no file names it`);
        }
        const note = (d.note as { id: string } | undefined)?.id;
        if (note !== undefined && !s.bodies.has(note)) throw new Error(`${d._id} came before its body`);
        // The app may have changed it since.
        const row = s.rows.get(d._id);
        if (age >= 0 && row && row.age >= age) throw new Error(`${d._id} was written to ${b.shard} twice${copy ? ", by a copy that came late" : ""}${row.edited ? ", over what the app wrote" : ""}`);
        if (!isBad(d)) s.rows.set(d._id, { table, doc: d, edited: false, age });
      }
      return { table, written: docs.filter((d) => !isBad(d)).length, invalid: docs.filter(isBad).map((d) => ({ index: 0, id: d._id, message: "bad" })) };
    });
  }
  /** The other shards that the files of `--fresh` name for each document, or `one` of them. */
  named(one?: string): Map<string, string[]> {
    const out = new Map<string, string[]>();
    for (const f of one === undefined ? real.readdirSync(dir).filter((x) => x.includes(".moved-")) : [basename(one)]) {
      for (const l of real.readFileSync(join(dir, f), "utf8").split("\n").slice(0, -1)) {
        const { id, from } = JSON.parse(l) as { id: string; from: string[] };
        out.set(id, [...(out.get(id) ?? []), ...from]);
      }
    }
    return out;
  }
  /** Where each document of the snapshot belongs. */
  want(t: Table): Array<{ doc: Doc; shard: string }> {
    const orgs = new Set(this.snap.docs.projects.map((d) => d.org));
    return this.snap.docs[t].flatMap((doc) => {
      const shard = config.kept && t === "teams" && !orgs.has(doc.org) ? null : shardOf(config, t, doc, (id) => this.snap.org.get(id));
      return shard ? [{ doc, shard }] : [];
    });
  }
}

/** What `--plan` says of the snapshot under the config of now. */
function digestOf(w: World, only?: string[]): string {
  const [d, files] = [new PlanDigest(), new Map<string, Set<string>>()];
  for (const t of TABLES) {
    for (const { doc, shard } of w.want(t)) {
      if (!only || only.includes(t)) d.add(t, doc._id, shard);
      if (typeof doc.logo === "string") files.set(doc.logo, (files.get(doc.logo) ?? new Set()).add(shard));
    }
  }
  if (!only || only.includes("_storage")) for (const id of w.snap.files) for (const shard of files.get(id) ?? [`org:${config.to}undefined`]) d.add("_storage", id, shard);
  return d.toString();
}

/** An import that the CLI before plans left, half done or whole: its state file, and its record, which runs past the checkpoint. */
function before(w: World, chance: (p: number) => boolean): string {
  const st = real.statSync(w.snap.zip);
  const key = createHash("sha256").update(`${w.snap.zip}\n${st.size}\n${st.mtimeMs}\n${w.target.url}`).digest("hex").slice(0, 16);
  const whole = chance(0.4);
  const tables: Record<string, { line: number; done: boolean; imported: number; invalid: number }> = {};
  const [begun, prepared, record] = [new Set<string>(), new Set<string>(), [] as string[]];
  for (const t of TABLES) {
    const want = new Map(w.want(t).map((x) => [x.doc._id, x.shard]));
    const x = (tables[t] = { line: 0, done: false, imported: 0, invalid: 0 });
    let stopped = false;
    let block: Array<() => void> = [];
    for (const [i, doc] of w.snap.docs[t].entries()) {
      const shard = want.get(doc._id) ?? null;
      record.push(`${JSON.stringify({ t, l: i + 1, s: [[shard]], p: [0] })}\n`);
      const bad = doc.title === "bad" || doc.name === "bad" || doc.note === 5;
      if (shard) {
        const s = w.at(shard);
        begun.add(shard);
        prepared.add(`${shard} ${t}`);
        s.begun.add(t);
        s.open = true;
        if (!bad) s.rows.set(doc._id, { table: t, doc: { ...doc, note: undefined }, edited: false, age: -1 });
        block.push(() => (w.sure.add(doc._id), bad ? x.invalid++ : x.imported++));
      }
      if (!whole && chance(0.08)) {
        stopped = true;
        break;
      }
      if ((i + 1) % 4 === 0) {
        for (const f of block) f();
        [block, x.line] = [[], i + 1];
      }
    }
    if (stopped) break;
    for (const f of block) f();
    Object.assign(x, { line: w.snap.docs[t].length, done: true });
  }
  if (whole) {
    for (const s of w.shards.values()) {
      s.open = false;
      for (const { doc } of s.rows.values()) if (typeof doc.logo === "string") s.files.add(doc.logo);
    }
  }
  const state = { version: 1, zip: { path: w.snap.zip, size: st.size, mtimeMs: st.mtimeMs }, url: w.target.url, tables, files: { line: whole ? w.snap.files.length : 0, done: whole, imported: 0 }, begun: [...begun], prepared: [...prepared], finished: whole ? [...begun] : [] };
  real.mkdirSync(dir, { recursive: true });
  for (const [f, text] of [["json", JSON.stringify(state)], ["sent.jsonl", record.join("")]] as const) {
    const path = join(dir, `convex-${key}.${f}`);
    real.writeFileSync(path, text);
    disk.flush(disk.make(path));
  }
  disk.flushNames(dir);
  return `an import of the CLI before: ${JSON.stringify(state)}`;
}

const project = { root, dir: join(root, "ember"), stateDir: join(root, ".ember") } as unknown as Project;
const snaps: Snapshot[] = [];
beforeAll(async () => {
  real.rmSync(root, { recursive: true, force: true });
  real.mkdirSync(root, { recursive: true });
  for (let i = 0; i < 24; i++) snaps.push(await snapshot(i));
});
afterAll(() => real.rmSync(root, { recursive: true, force: true }));

async function walk(seed: number, say: (l: string) => void): Promise<void> {
  const r = seededRandom(seed);
  const chance = (p: number) => r() < p;
  disk.reset();
  disk.random = r;
  outside = "";
  config = { text: 0, to: "", nowhere: chance(0.2), kept: chance(0.3), one: false };
  const w = new World(pick(r, snaps), r);
  /** The plans that the state file names: the one that is sent, and the one that the known set is of ("0": of the CLI before). */
  const plans = (): string[] => {
    const f = real.existsSync(dir) ? real.readdirSync(dir).find((x) => (w.machine ? new RegExp(`^convex-\\w+-${w.machine}of2\\.json$`) : /^convex-\w+\.json$/).test(x)) : undefined;
    const { plan, known } = f ? (JSON.parse(real.readFileSync(join(dir, f), "utf8")) as { plan?: string; known?: string }) : {};
    return [plan, known?.split("known-")[1]].filter((x): x is string => x !== undefined && x !== "0");
  };
  if (chance(0.3)) w.modern = false;
  const run = async (o: { fresh?: boolean; strict?: boolean; only?: string[]; plan?: boolean }): Promise<ConvexImportReport | Error> => {
    w.requests = w.calls = 0;
    w.fresh = o.fresh === true;
    const sizes = { batchDocs: 1 + Math.floor(r() * 4), concurrency: 1 + Math.floor(r() * 6), partBytes: pick(r, [200, 2000, 1e6]), sortBytes: pick(r, [300, 1e6]) };
    const out = await importConvex({ project, zip: w.snap.zip, target: w.target, patienceMs: 0, ...sizes, ...(w.machine ? { partition: { i: w.machine, n: 2 }, digest: digestOf(w, o.only) } : {}), ...o, log: () => {} }).catch((e: Error) => e);
    say(`${w.machine ? `machine ${w.machine}: ` : ""}${JSON.stringify(o)} ${JSON.stringify(sizes)}: ${w.requests} request(s) of ${w.calls}, ${out instanceof Error ? (disk.dead ? "killed" : out.message.slice(0, 300)) : "done"}`);
    return out;
  };
  /** What each run went by since the first, or since a --fresh that sends all again. */
  const by = [0, 1, 2].map(() => new Set<string>());
  const now = () => JSON.stringify([config, outside]);
  if (chance(0.25)) {
    w.machines = 2;
    // (It sent nothing: its files are in nobody's way, and go.)
    if (chance(0.5)) expect(await run({ plan: true })).not.toBeInstanceOf(Error);
  } else if (chance(0.25)) (say(before(w, chance)), by[0]!.add(now()));
  let moved = false;
  for (let step = 1 + Math.floor(r() * 7); step > 0; step--) {
    if (w.machines) w.machine = pick(r, [1, 2]);
    if (chance(0.35)) {
      const change = pick(r, ["text", "to", "nowhere", "kept", "outside", "one", "one"] as const);
      if (change === "text") config = { ...config, text: config.text + 1 };
      else if (change === "to") config = { ...config, to: pick(r, ["", "v2-", "v3-"]) };
      else if (change === "outside") [outside, moved] = [pick(r, ["", "x-"]), true];
      else config = { ...config, [change]: !config[change] };
      say(`the config: ${JSON.stringify(config)}, outside ${JSON.stringify(outside)}`);
    }
    if (chance(w.modern ? 0.04 : 0.25)) {
      // (An older one cannot be asked, so what it has may be written again. Nor does a copy outlive one that does not know what it is.)
      [w.modern, w.late] = [!w.modern, []];
      if (!w.modern) for (const s of w.shards.values()) for (const row of s.rows.values()) row.age = -1;
      say(`the runtime is ${w.modern ? "upgraded" : "an older one"}`);
    }
    const fault = pick(r, ["none", "kill", "kill", "cut", "cut", "lost"] as const);
    // (Early and late moments alike.)
    const at = Math.floor(2 ** (r() * 8.5));
    if (fault === "kill" || fault === "cut") disk.left = at;
    w.lose = fault === "lost" ? { n: 1 + (at % 24), done: chance(0.5) } : null;
    const only = chance(0.3) ? [pick(r, [...TABLES, "_storage"])] : undefined;
    const had = plans();
    const out = await run({ ...(chance(0.12) ? { fresh: true } : {}), ...(chance(0.12) ? { strict: true } : {}), ...(only ? { only } : {}) });
    const killed = disk.dead;
    const known = out instanceof Error && !killed && /another shard now|^lost|invalid document|has the digest/.test(out.message);
    if (out instanceof Error && !killed && !known) throw out;
    if (out instanceof Error && !killed && /another shard now|has the digest/.test(out.message)) {
      expect(w.requests).toBe(0);
      expect([...by[w.machine]!], "nothing has another shard now").not.toEqual([now()]);
    }
    if (killed && fault === "cut") {
      w.noted.clear();
      disk.cut();
      say(`the power is cut: ${real.readdirSync(dir).join(" ")}`);
    }
    disk.revive();
    if (process.env.SEED !== undefined) for (const f of real.readdirSync(dir)) if (f.endsWith(".json")) say(`   ${real.readFileSync(join(dir, f), "utf8").replace(/\s+/g, "")}`);
    // A --fresh that came to an import of its own sends all again from then on. One that did not leaves the import before it as it was.
    if (w.fresh && w.requests === 0 && (!(out instanceof Error) || plans().some((x) => !had.includes(x)))) w.forget();
    if (w.fresh && (w.requests || !(out instanceof Error) || plans().some((x) => !had.includes(x)))) by[w.machine]!.clear();
    by[w.machine]!.add(now());
    w.arrive(0.3);
    for (const s of w.shards.values()) for (const row of s.rows.values()) if (chance(0.2)) [row.edited, row.doc] = [true, { ...row.doc, name: "edited" }];
  }

  // In the end one run goes through, with --fresh where the config has moved documents.
  // (A plan that was sent from is gone on with, whatever `outside` is by now: only another text makes a new one.)
  if (moved) config = { ...config, text: config.text + 1 };
  w.lose = null;
  const machines = w.machines ? [1, 2] : [0];
  const ends: ConvexImportReport[] = [];
  for (w.machine of machines) {
    let last = await run({});
    if (last instanceof Error && /another shard now/.test(last.message)) {
      expect([...by[w.machine]!], "nothing has another shard now").not.toEqual([now()]);
      // It is right to say so: a document is, or may be, where the config does not put it now.
      expect(w.requests).toBe(0);
      last = await run({ fresh: true });
    }
    if (last instanceof Error) throw last;
    ends.push(last);
  }
  // (The last file alone: it is the one that each run names.)
  const named = new Map<string, string[]>();
  for (const x of ends) if (x.movedFile !== undefined) for (const [id, from] of w.named(x.movedFile)) named.set(id, [...(named.get(id) ?? []), ...from]);
  for (const t of TABLES) {
    const want = w.want(t);
    const good = want.filter(({ doc }) => doc.title !== "bad" && doc.name !== "bad" && doc.note !== 5);
    for (const { doc, shard } of good) {
      expect(w.shards.get(shard)?.rows.has(doc._id), `${t} ${doc._id} is in ${shard}`).toBe(true);
      for (const [name, s] of w.shards) if (name !== shard && s.rows.has(doc._id)) expect(named.get(doc._id) ?? [], `${doc._id} is in ${name} too`).toContain(name);
    }
    const sum = (of: "imported" | "invalid") => ends.reduce((n, x) => n + x.tables[t]![of], 0);
    expect([t, ...ends.map((x) => x.tables[t]!.read), sum("imported"), sum("invalid")]).toEqual([t, ...ends.map(() => w.snap.docs[t].length), good.length, want.length - good.length]);
  }
  expect([...w.shards].filter(([, s]) => s.open).map(([name]) => name), "not finished").toEqual([]);
  // A copy that --fresh left somewhere may lack its file: the file goes where the document is now.
  const lacking = [...w.shards].filter(([, s]) => w.lacks(s).length > 0);
  for (const [name, s] of lacking) for (const { doc } of w.lacks(s)) expect(named.get(doc) ?? [], `${doc} in ${name} lacks a file`).toContain(name);
  for (const last of ends) {
    for (const name of last.missing ?? []) expect(lacking.map(([n]) => n)).toContain(name);
    expect(last.interrupted).toBeUndefined();
  }
  // And then there is nothing left to do, nor to keep.
  for (const [i, machine] of machines.entries()) {
    w.machine = machine;
    const again = await run({ ...(chance(0.3) ? { only: [pick(r, TABLES)] } : {}) });
    if (again instanceof Error) throw again;
    if (!ends[i]!.missing) expect(w.calls).toBe(0);
  }
  // Copies that come after the end change nothing.
  const all = () => JSON.stringify([...w.shards].map(([name, s]) => [name, s.open, [...s.rows]]));
  const then = all();
  w.arrive(1);
  expect(all()).toBe(then);
  expect(real.readdirSync(dir).filter((f) => /\.plan-|\.tmp$/.test(f))).toEqual([]);
  expect(real.readdirSync(dir).filter((f) => f.includes(".known-")).length).toBeLessThanOrEqual(machines.length);
  // Nor does it go on as another division, once something was sent.
  if (w.machines && w.shards.size) {
    w.machine = 0;
    expect(await run({ fresh: chance(0.5) })).toMatchObject({ message: expect.stringMatching(/as one of 2 machines/) });
    expect(w.calls).toBe(0);
  }
}

it("an import that is stopped, changed and run again at random ends whole, and sends nothing twice that a shard has answered", async () => {
  const one = process.env.SEED === undefined ? null : Number(process.env.SEED);
  const [from, walks] = [one ?? Number(process.env.FROM ?? 1), one === null ? Number(process.env.WALKS ?? 400) : 1];
  for (let seed = from; seed < from + walks; seed++) {
    const did: string[] = [];
    await walk(seed, (l) => void did.push(l)).catch((e: Error) => {
      e.message = `SEED=${seed}: ${e.message}\n${did.join("\n")}`;
      throw e;
    });
    if (one !== null) console.log(did.join("\n"));
  }
}, 3_600_000);
