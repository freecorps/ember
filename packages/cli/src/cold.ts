// `ember cold` (docs/design/cold-tier.md §7.6): the old rows that left shards for R2 (`.retain()`). What an archive has, whether R2 still has it as
// it was written, and rows put back into their shard. A shard is asked for a few files at a time, so none of it keeps a request open for long.

import { promptYesNo } from "./restore.ts";
import { type NotDone, type ShardWalkReport, walkShards } from "./shard-walk.ts";
import { AdminApiError, adminRequest, type AdminTarget, bytes, table } from "./shards.ts";

/** Shards per second (`--rate`). */
const COLD_RATE = 50;
/** Files of R2 are read behind an answer, each for a minute at most. */
const TIMEOUT_MS = 180_000;
/** Shards and files that are printed. */
const SHOWN = 10;
const DAY_MS = 86_400_000;
/** How long rows that were put back stay, unless `--for` says so. */
export const RESTORED_MS = 7 * DAY_MS;

/** `GET /api/_ember/cold` (runtime `ColdStatusAnswer`, redeclared). */
export interface ColdStatusAnswer {
  tables: Array<{ table: string; files: number; documents: number; bytes: number; by: string; from: number | null; to: number | null }>;
  held: { restored: number; tooLarge: number };
  deleting: { files: number; bytes: number };
  next: number | null;
  waitsFor: string | null;
  lastError: string | null;
}
type WrongFile = { file: number; key: string; table: string; problem: string };
type VerifyAnswer = { files: number; documents: number; bytes: number; wrong: WrongFile[]; next: number | null };
type EraseAnswer = { groups: number; documents: number; next: number | null; damaged?: WrongFile & { documents: number } };
type RestoreAnswer = { groups: number; documents: number; moved: number; next: number | null; held?: string };

export interface ColdOptions {
  target: AdminTarget;
  /** The shards: one, or every one of the catalog that `kind` names (null: of all kinds). */
  shard?: string;
  kind?: string | null;
  catalog(): Promise<string[]>;
  problems?(): Promise<string[]>;
  /** Asks a shard that the catalog does not have. */
  force?: boolean;
  json?: boolean;
  rate?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  log?: (line: string) => void;
}
export interface ColdEraseOptions extends ColdOptions {
  shard: string;
  /** One group, by the id of its top row, those of a table whose time is in `[from, to)`, or everything. */
  which: { id: string } | { table: string; from: number; to: number } | { all: true };
  yes?: boolean;
  confirm?: (question: string) => Promise<boolean>;
}
export interface ColdRestoreOptions extends ColdOptions {
  shard: string;
  /** One document's group, or those of a table whose time is in `[from, to)`. */
  which: { id: string } | { table: string; from: number; to: number };
  holdMs?: number;
  yes?: boolean;
  confirm?: (question: string) => Promise<boolean>;
}

const count = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;
const time = (t: number | null) => (t === null ? "-" : Number.isFinite(t) && Math.abs(t) <= 8.64e15 ? new Date(t).toISOString().slice(0, 16).replace("T", " ") : String(t));
const some = <T>(xs: readonly T[], line: (x: T) => string) => [...xs.slice(0, SHOWN).map((x) => `  ${line(x)}`), ...(xs.length > SHOWN ? [`  ... and ${xs.length - SHOWN} more (--json has them all)`] : [])];
const walkLines = (r: ShardWalkReport) => [
  ...(r.failed.length ? [`${count(r.failed.length, "shard")} not done:`, ...some(r.failed, (f) => `${f.shard}: ${f.error}`)] : []),
  ...(r.stopped ? [`stopped: ${r.stopped}`] : []),
  ...(r.incomplete ? ["the shard catalog may miss shards, which were not asked:", ...some(r.incomplete, (x) => x)] : []),
];
const complete = (r: ShardWalkReport) => !r.failed.length && !r.stopped && !r.incomplete;

/** (`unlisted`: the names come from the catalog and the registry, or `known` asked them.) */
async function request<T>(o: ColdOptions, method: "GET" | "POST", path: string, body?: object): Promise<T> {
  try {
    return (await adminRequest<{ value: T }>({ ...o.target, unlisted: true, timeoutMs: o.target.timeoutMs ?? TIMEOUT_MS }, method, `/api/_ember/${path}`, body)).value;
  } catch (e) {
    if (e instanceof AdminApiError && e.status === 404) throw new Error(`the deployed runtime has no such command for old rows (it needs admin API level ${path === "cold/erase" ? 52 : 51}): deploy a newer one`);
    throw e;
  }
}

/** Asking a shard that does not exist would create it. */
async function known(o: ColdOptions): Promise<void> {
  if (o.shard === undefined || o.shard === "global:main" || o.force) return;
  const names = await o.catalog().catch((e: unknown) => {
    throw new Error(`the shard catalog could not be read (${(e as Error).message}), so ${o.shard} may not exist; --force asks it anyway`);
  });
  if (!names.includes(o.shard)) throw new Error(`${o.shard} is not in the shard catalog: asking for it would create it (--force does it anyway)`);
}

/** `f` for each shard that was chosen. What it throws of the shard's own is that shard's failure. */
async function walk(o: ColdOptions, words: { doing: string; done: string }, f: (shard: string) => Promise<void>): Promise<ShardWalkReport> {
  await known(o);
  const ask = async (shard: string): Promise<NotDone | null> => {
    try {
      await f(shard);
      return null;
    } catch (e) {
      if (!(e instanceof AdminApiError) || e.status === 401 || e.status === 403) throw e;
      return { error: e.message, ...(e.status >= 400 && e.status < 500 ? { refused: true as const } : {}) };
    }
  };
  // (`global:main` is always there, and a runtime's own catalog does not name it.)
  const chosen = async () => (o.shard !== undefined ? [o.shard] : [...new Set(["global:main", ...(await o.catalog())])].filter((s) => !o.kind || s.startsWith(`${o.kind}:`)));
  // It is asked before the walk, which leaves it out.
  const first = await chosen();
  if (!first.length) throw new Error(`the shard catalog has no shard of kind ${JSON.stringify(o.kind)}`);
  const main = first.includes("global:main") ? await ask("global:main") : null;
  return walkShards({
    label: "old rows", ...words, main, ask, catalog: chosen, rate: o.rate ?? COLD_RATE,
    ...(o.shard === undefined && o.problems ? { problems: o.problems } : {}),
    ...(o.sleep ? { sleep: o.sleep } : {}), ...(o.now ? { now: o.now } : {}), ...(o.log && !o.json ? { log: o.log } : {}),
  });
}

/** Whether every shard answered, and none of them says that rows cannot leave. */
export async function coldStatus(o: ColdOptions): Promise<boolean> {
  const log = o.log ?? ((l: string) => console.log(l));
  const shards: Array<{ shard: string } & ColdStatusAnswer> = [];
  const r = await walk({ ...o, log }, { doing: "asking", done: "asked" }, async (shard) => void shards.push({ shard, ...(await request<ColdStatusAnswer>(o, "GET", `cold?shard=${encodeURIComponent(shard)}`)) }));
  const failing = shards.filter((s) => s.lastError !== null);
  if (o.json) log(JSON.stringify({ ...r, shards }, null, 2));
  else {
    const totals = new Map<string, { shards: number; files: number; documents: number; bytes: number; from: number | null; to: number | null }>();
    for (const s of shards)
      for (const t of s.tables) {
        const x = totals.get(t.table) ?? { shards: 0, files: 0, documents: 0, bytes: 0, from: null, to: null };
        totals.set(t.table, x);
        x.shards++;
        for (const k of ["files", "documents", "bytes"] as const) x[k] += t[k];
        if (t.from !== null) x.from = Math.min(x.from ?? t.from, t.from);
        if (t.to !== null) x.to = Math.max(x.to ?? t.to, t.to);
      }
    const sum = (f: (s: ColdStatusAnswer) => number) => shards.reduce((n, s) => n + f(s), 0);
    const [restored, tooLarge, deleting] = [sum((s) => s.held.restored), sum((s) => s.held.tooLarge), sum((s) => s.deleting.files)];
    const next = shards.flatMap((s) => (s.next === null ? [] : [s.next]));
    const waiting = shards.filter((s) => s.waitsFor !== null);
    log(
      [
        ...(totals.size
          ? [table(["table", "shards", "files", "documents", "in R2", "from", "to"], [...totals].map(([name, t]) => [name, String(t.shards), t.files.toLocaleString("en-US"), t.documents.toLocaleString("en-US"), bytes(t.bytes), time(t.from), time(t.to)]), [1, 2, 3, 4])]
          : [`${count(shards.length, "shard")}: no old rows in R2`]),
        ...(next.length ? [`next rows leave: ${Math.min(...next) <= (o.now ?? Date.now)() ? "now" : time(Math.min(...next))}`] : []),
        ...(restored ? [`${count(restored, "group")} put back into a shard, which stay there for now`] : []),
        ...(tooLarge ? [`${count(tooLarge, "group")} too large for a file, which stay in their shard`] : []),
        ...(deleting ? [`${count(deleting, "file")} that no shard reads any more, ${bytes(sum((s) => s.deleting.bytes))}, to be deleted 30 days after the last use`] : []),
        ...(waiting.length ? [`${count(waiting.length, "shard")} waiting:`, ...some(waiting, (s) => `${s.shard}: for ${s.waitsFor}`)] : []),
        ...(failing.length ? [`${count(failing.length, "shard")} with an error:`, ...some(failing, (s) => `${s.shard}: ${s.lastError}`)] : []),
        ...walkLines(r),
      ].join("\n"),
    );
  }
  return complete(r) && !failing.length;
}

/** Whether every file of every shard is in R2 as it was written, and each of its documents is in one place. */
export async function coldVerify(o: ColdOptions): Promise<boolean> {
  const log = o.log ?? ((l: string) => console.log(l));
  const all = { files: 0, documents: 0, bytes: 0 };
  const wrong: Array<{ shard: string } & WrongFile> = [];
  // How far each shard is: one that failed goes on from there when the walk asks it again.
  const at = new Map<string, number>();
  const r = await walk({ ...o, log }, { doing: "checking", done: "checked" }, async (shard) => {
    for (let after: number | null = at.get(shard) ?? 0; after !== null; ) {
      const a: VerifyAnswer = await request<VerifyAnswer>(o, "GET", `cold/verify?shard=${encodeURIComponent(shard)}&after=${after}`);
      for (const k of ["files", "documents", "bytes"] as const) all[k] += a[k];
      wrong.push(...a.wrong.map((w) => ({ shard, ...w })));
      after = a.next;
      if (after !== null) at.set(shard, after);
    }
  });
  if (o.json) log(JSON.stringify({ ...r, ...all, wrong }, null, 2));
  else
    log(
      [
        `${count(all.files, "file")} read, with ${count(all.documents, "document")}: ${wrong.length ? `${count(wrong.length, "file")} wrong` : complete(r) ? "all as they were written" : "no file wrong among them"}`,
        ...some(wrong, (w) => `${w.shard}: file ${w.file} of ${w.table} (${w.key}): ${w.problem}`),
        ...walkLines(r),
      ].join("\n"),
    );
  return complete(r) && !wrong.length;
}

/** Deletes old rows for good, one file for each request. False: something of it may still be there, or there was none. */
export async function coldErase(o: ColdEraseOptions): Promise<boolean> {
  const log = o.log ?? ((l: string) => console.log(l));
  if (o.json && !o.yes) throw new Error("cold erase --json needs --yes: it prints the answer only, not what it is about to do");
  await known(o);
  const { which } = o;
  const what = "all" in which ? "every old row" : "id" in which ? `${which.id}, with the rows of its group` : `the groups of ${which.table} from ${time(which.from)} to ${time(which.to)} (UTC)`;
  if (!o.yes) {
    const status = await request<ColdStatusAnswer>(o, "GET", `cold?shard=${encodeURIComponent(o.shard)}`);
    const tables = status.tables.filter((t) => !("table" in which) || t.table === which.table);
    if (!tables.length) {
      log(`${o.shard} has no old rows${"table" in which ? ` of ${which.table}` : ""} in R2`);
      return "all" in which;
    }
    log(`${o.shard} has ${count(tables.reduce((n, t) => n + t.documents, 0), "document")} in R2. No command brings back what is erased. For 30 days a restore of the whole shard to a time before does, and R2 keeps the files of before for that. Rows that are still in the shard are not touched.`);
    if (!(await (o.confirm ?? promptYesNo)(`Erase ${what} from the archive of ${o.shard}?`))) {
      log("cancelled");
      return false;
    }
  }
  const all = { groups: 0, documents: 0 };
  const damaged: Array<WrongFile & { documents: number }> = [];
  const said = () => `${count(all.documents, "document")} in ${count(all.groups, "group")}`;
  for (let after: number | null = 0; after !== null; ) {
    let a: EraseAnswer;
    try {
      a = await request<EraseAnswer>(o, "POST", "cold/erase", { shard: o.shard, ...which, after });
    } catch (e) {
      if (all.documents && !o.json) log(`${said()} are erased; the same command goes on with the others`);
      throw e;
    }
    for (const k of ["groups", "documents"] as const) all[k] += a[k];
    if (a.damaged) damaged.push(a.damaged);
    after = a.next;
  }
  if (o.json) log(JSON.stringify({ shard: o.shard, ...all, damaged }, null, 2));
  else {
    const files = `${count(damaged.length, "file")} not in R2 as written`;
    log(
      [
        ...(all.documents ? [`${said()} erased from the archive of ${o.shard}`] : damaged.length ? [] : ["all" in which ? `${o.shard} has no old rows in R2` : `nothing of it is in R2 (${"id" in which ? "it is in the shard, or nowhere" : "no group of that time"})`]),
        ...(damaged.length ? ["all" in which ? `${files}, which the shard has let go of with the ${count(damaged.reduce((n, f) => n + f.documents, 0), "document")} that they had:` : `${files}, of which nothing was erased (--all lets go of them whole):`] : []),
        ...some(damaged, (f) => `file ${f.file} of ${f.table} (${f.key}): ${f.problem}`),
      ].join("\n"),
    );
  }
  return "all" in which || (all.documents > 0 && !damaged.length);
}

/** Puts rows back into their shard, one file for each request. */
export async function coldRestore(o: ColdRestoreOptions): Promise<boolean> {
  const log = o.log ?? ((l: string) => console.log(l));
  if (o.json && !o.yes) throw new Error("cold restore --json needs --yes: it prints the answer only, not what it is about to do");
  await known(o);
  const holdMs = o.holdMs ?? RESTORED_MS;
  const until = (o.now ?? Date.now)() + holdMs;
  const { which } = o;
  const what = "id" in which ? `the group of ${which.id}` : `the groups of ${which.table} from ${time(which.from)} to ${time(which.to)} (UTC)`;
  if (!o.yes) {
    const status = await request<ColdStatusAnswer>(o, "GET", `cold?shard=${encodeURIComponent(o.shard)}`);
    const tables = status.tables.filter((t) => "id" in which || t.table === which.table);
    if (!tables.length && !("id" in which)) {
      log(`${o.shard} has no old rows of ${which.table} in R2`);
      return false;
    }
    if (tables.length) log(`${o.shard} has ${count(tables.reduce((n, t) => n + t.documents, 0), "document")} in R2 (${bytes(tables.reduce((n, t) => n + t.bytes, 0))} compressed; as rows they take several times that of the 10 GB a shard has). What comes back leaves again after ${time(until)} (UTC).`);
    else log(`${o.shard} has no old rows in R2. A group that has not left yet stays until ${time(until)} (UTC), and may be changed until then.`);
    if (!(await (o.confirm ?? promptYesNo)(tables.length ? `Put ${what} back into ${o.shard}?` : `Hold ${what} in ${o.shard}?`))) {
      log("cancelled");
      return false;
    }
  }
  const all = { groups: 0, documents: 0, moved: 0 };
  let held: string | undefined;
  const said = () => `${count(all.documents, "document")} in ${count(all.groups, "group")}`;
  for (let after: number | null = 0; after !== null; ) {
    let a: RestoreAnswer;
    try {
      a = await request<RestoreAnswer>(o, "POST", "cold/restore", { shard: o.shard, ...which, holdMs: Math.max(0, until - (o.now ?? Date.now)()), after });
    } catch (e) {
      // What is back stays, and is passed over the next time.
      if (all.documents && !o.json) log(`${said()} are back; the same command goes on with the others`);
      throw e;
    }
    for (const k of ["groups", "documents", "moved"] as const) all[k] += a[k];
    held = a.held;
    after = a.next;
  }
  if (o.json) log(JSON.stringify({ shard: o.shard, ...all, ...(held === undefined ? {} : { held }), until }, null, 2));
  else if (held !== undefined) log(`${held} had not left ${o.shard}, or was back already: its group stays, and may be changed, until ${time(until)} (UTC)`);
  else if (!all.documents) log(`nothing of it is in R2 (${"id" in which ? "nor is it an old row of the shard" : "no group of that time has left; --id holds one that is still in the shard"})`);
  else log([`${said()} back in ${o.shard}, until ${time(until)} (UTC)`, ...(all.moved ? [`${count(all.moved, "document")} got another _creationTime, less than a millisecond away: another one had taken its place`] : [])].join("\n"));
  return all.documents > 0 || held !== undefined;
}
