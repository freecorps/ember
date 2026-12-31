// `ember shards upgrade` (docs/design/key-format-4.md §6): the tables of shards that exist are stored in key format 4. Each shard does it by
// itself, in steps of its alarm, while it serves; the command asks for it, says before what it takes, and waits. Nothing of it is kept outside
// the shards: run again, those that are done answer at once.

import { promptYesNo } from "./restore.ts";
import { type NotDone, type ShardWalkReport, walkShards } from "./shard-walk.ts";
import { AdminApiError, adminRequest, type AdminTarget, bytes, table } from "./shards.ts";

/** Shards per second (`--rate`). */
const UPGRADE_RATE = 50;
/** How long the command waits for the shards that are at work. They go on without it. */
const WORKING_MS = 60 * 60_000;
/** Notes and shards that are printed. */
const SHOWN = 10;
/** Counting the rows of a table reads all of it. */
const PLAN_TIMEOUT_MS = 60_000;

/** `POST /api/_ember/storage/upgrade` (runtime `StorageUpgradeAnswer`, server `UpgradeEstimate`, redeclared). */
export interface UpgradeTable {
  table: string;
  format: "classic" | 2 | 3 | 4;
  without?: string;
  state: "ready" | "current" | "skipped" | "queued" | "copy" | "verify" | "clean" | "failed";
  note?: string;
  rows?: number;
  bytes?: number;
  after?: number;
  writes?: number;
}
export interface UpgradeAnswer {
  databaseSize: number;
  working: boolean;
  tables: UpgradeTable[];
}

export interface UpgradeOptions {
  target: AdminTarget;
  /** The shards: one, or every one of the catalog that `kind` names (null: of all kinds). */
  shard?: string;
  kind?: string | null;
  catalog(): Promise<string[]>;
  problems?(): Promise<string[]>;
  tables?: readonly string[];
  dryRun?: boolean;
  stop?: boolean;
  /** Asks a shard that the catalog does not have. */
  force?: boolean;
  yes?: boolean;
  json?: boolean;
  rate?: number;
  confirm?: (question: string) => Promise<boolean>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  log?: (line: string) => void;
}

/** A table over the shards that were asked. */
export type UpgradeTotals = { table: string; ready: number; current: number; skipped: number; rows: number; bytes: number; after: number; writes: number };
export type UpgradeReport = ShardWalkReport & {
  /** Shards that answered, and what they store. */
  shards: number;
  databaseSize: number;
  tables: UpgradeTotals[];
  /** Why a table is not, or will not be, as small as it could. */
  notes: Array<{ shard: string; table: string; note: string }>;
};

const count = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;

/** One walk: what each shard would do, or its upgrade until the shard has done it, or its end. */
async function walk(o: UpgradeOptions, action: "plan" | "start" | "stop"): Promise<UpgradeReport> {
  const totals = new Map<string, UpgradeTotals>();
  const notes: UpgradeReport["notes"] = [];
  let [shards, databaseSize] = [0, 0];
  const started = new Set<string>();
  // (`unlisted`: the names come from the catalog and the registry, or were asked of them.)
  const request = (shard: string, what: typeof action) =>
    adminRequest<{ value: UpgradeAnswer }>({ ...o.target, unlisted: true, timeoutMs: o.target.timeoutMs ?? PLAN_TIMEOUT_MS }, "POST", "/api/_ember/storage/upgrade", { shard, action: what, ...(o.tables ? { tables: o.tables } : {}) }).then((r) => r.value);
  const ask = async (shard: string): Promise<NotDone | null> => {
    let a: UpgradeAnswer;
    try {
      // Asked for once: a table that could not be upgraded would be tried again by each other time.
      a = await request(shard, started.has(shard) ? "plan" : action);
    } catch (e) {
      // What no shard would answer otherwise.
      if (e instanceof AdminApiError && e.status === 404) throw new Error("the deployed runtime cannot upgrade a shard's storage (it needs admin API level 49): deploy a newer one");
      if (!(e instanceof AdminApiError) || e.status === 401 || e.status === 403) throw e;
      return { error: e.message, ...(e.status >= 400 && e.status < 500 ? { refused: true as const } : {}) };
    }
    started.add(shard);
    if (a.working && action === "start") return { error: `still at work (${a.tables.filter((t) => t.state !== "current" && t.state !== "skipped").map((t) => `${t.table}: ${t.state}`).join(", ") || "another table's upgrade"})`, working: true };
    shards++;
    databaseSize += a.databaseSize;
    for (const t of a.tables) {
      const x = totals.get(t.table) ?? { table: t.table, ready: 0, current: 0, skipped: 0, rows: 0, bytes: 0, after: 0, writes: 0 };
      totals.set(t.table, x);
      x[t.state === "current" ? "current" : t.state === "skipped" ? "skipped" : "ready"]++;
      for (const k of ["rows", "bytes", "after", "writes"] as const) x[k] += t[k] ?? 0;
      if (t.note && t.state !== "skipped") notes.push({ shard, table: t.table, note: t.note });
    }
    const failed = action === "start" ? a.tables.filter((t) => t.state === "failed") : [];
    return failed.length ? { error: failed.map((t) => `${t.table}: ${t.note ?? "it was given up"}`).join("; "), refused: true } : null;
  };
  // (`global:main` is always there, and a runtime's own catalog does not name it.)
  const chosen = async () => (o.shard !== undefined ? [o.shard] : [...new Set(["global:main", ...(await o.catalog())])].filter((s) => !o.kind || s.startsWith(`${o.kind}:`)));
  // It is asked before the walk, which leaves it out.
  const main = (await chosen()).includes("global:main") ? await ask("global:main") : null;
  const r = await walkShards({
    label: "storage", doing: action === "plan" ? "asking" : action === "stop" ? "stopping" : "upgrading", done: action === "plan" ? "asked" : action === "stop" ? "stopped" : "upgraded",
    main, ask, catalog: chosen, rate: o.rate ?? UPGRADE_RATE, workingMs: WORKING_MS,
    ...(o.shard === undefined && o.problems ? { problems: o.problems } : {}),
    ...(o.sleep ? { sleep: o.sleep } : {}), ...(o.now ? { now: o.now } : {}), ...(o.log && !o.json ? { log: o.log } : {}),
  });
  return { ...r, shards, databaseSize, tables: [...totals.values()].sort((a, b) => b.bytes - b.after - (a.bytes - a.after) || (a.table < b.table ? -1 : 1)), notes };
}

/** What a plan says. */
export function planLines(r: UpgradeReport): string[] {
  const will = r.tables.filter((t) => t.ready);
  const all = (k: "rows" | "bytes" | "after" | "writes") => will.reduce((n, t) => n + t[k], 0);
  const skipped = r.tables.filter((t) => t.skipped);
  return [
    ...(will.length
      ? [
          table(["table", "shards", "rows", "now", "after", "rows written"], will.map((t) => [t.table, String(t.ready), t.rows.toLocaleString("en-US"), bytes(t.bytes), bytes(t.after), t.writes.toLocaleString("en-US")]), [1, 2, 3, 4, 5]),
          `${count(r.shards, "shard")}: about ${bytes(all("bytes"))} -> ${bytes(all("after"))} of ${bytes(r.databaseSize)} stored, for ${count(all("writes"), "row")} written (Cloudflare bills them). While a table is copied, its shard stores both.`,
        ]
      : [`${count(r.shards, "shard")}: nothing to upgrade`]),
    ...(skipped.length ? [`stay as they are, in classic storage, as they are copies or too large to convert: ${skipped.map((t) => t.table).join(", ")}`] : []),
    ...noteLines(r),
  ];
}

const some = <T>(xs: readonly T[], line: (x: T) => string) => [...xs.slice(0, SHOWN).map((x) => `  ${line(x)}`), ...(xs.length > SHOWN ? [`  ... and ${xs.length - SHOWN} more (--json has them all)`] : [])];
const noteLines = (r: UpgradeReport) => some(r.notes, (n) => `${n.shard}: ${n.table}: ${n.note}`);
const problemLines = (r: UpgradeReport) => [
  ...(r.failed.length ? [`${count(r.failed.length, "shard")} not done:`, ...some(r.failed, (f) => `${f.shard}: ${f.error}`)] : []),
  ...(r.stopped ? [`stopped: ${r.stopped}`] : []),
  ...(r.incomplete ? ["the shard catalog may miss shards, which were not asked:", ...some(r.incomplete, (x) => x)] : []),
];

/** Whether everything that was asked is done. */
export async function upgradeCommand(o: UpgradeOptions): Promise<boolean> {
  const log = o.log ?? ((l: string) => console.log(l));
  if (o.json && !o.yes && !o.dryRun && !o.stop) throw new Error("shards upgrade --json needs --yes or --dry-run: it prints the answer only, not what it is about to do");
  if (o.shard !== undefined && o.shard !== "global:main" && !o.force) {
    const known = await o.catalog().catch((e: unknown) => {
      throw new Error(`the shard catalog could not be read (${(e as Error).message}), so ${o.shard} may not exist; --force asks it anyway`);
    });
    if (!known.includes(o.shard)) throw new Error(`${o.shard} is not in the shard catalog: asking for it would create it (--force does it anyway)`);
  }
  const end = (r: UpgradeReport, lines: string[]) => {
    log(o.json ? JSON.stringify(r, null, 2) : [...lines, ...problemLines(r)].join("\n"));
    return !r.failed.length && !r.stopped && !r.incomplete;
  };
  const w: UpgradeOptions = { ...o, log };
  if (o.stop) {
    const r = await walk(w, "stop");
    return end(r, [`${count(r.shards, "shard")}: no upgrade goes on. A table that had its new format already keeps it; what the others had copied is being deleted.`]);
  }
  if (o.dryRun || !o.yes) {
    const r = await walk(w, "plan");
    if (o.dryRun) return end(r, planLines(r));
    log([...planLines(r), ...problemLines(r)].join("\n"));
    if (!r.tables.some((t) => t.ready)) return !r.failed.length && !r.stopped && !r.incomplete;
    log("The shards serve meanwhile. From its first step on, a shard is not opened by an Ember older than key format 4: a rollback to one needs `ember restore` too.");
    if (!(await (o.confirm ?? promptYesNo)(`Upgrade ${o.shard ?? (o.kind ? `the shards of ${o.kind}` : "every shard")}?`))) {
      log("cancelled");
      return false;
    }
  }
  const r = await walk(w, "start");
  const working = r.failed.some((f) => f.error.startsWith("still at work"));
  return end(r, [`${count(r.shards, "shard")} done, ${bytes(r.databaseSize)} stored`, ...noteLines({ ...r, notes: r.notes.filter((n) => !r.failed.some((f) => f.shard === n.shard)) }), ...(working ? ["The shards still at work go on by themselves: the same command says when they are done."] : [])]);
}
