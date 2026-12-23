// R26 (#505): a job that is always killed, on Ember with the fix. Plan, rules and resources: ../killed-jobs-r26.md (written
// before the run). The account's part of this file is R25's (turn-guard-2.ts).
//
//   bun --conditions=@freecorps/ember-source run docs/spikes/remote/scripts/killed-jobs.ts local [shard]     # `ember dev`
//   bun --conditions=@freecorps/ember-source run docs/spikes/remote/scripts/killed-jobs.ts remote    # FreeCorps account
//   ... killed-jobs.ts selftest            # the rules and the end of a run, over made-up results: no build, no network
//   ... killed-jobs.ts destroy <run id>    # the teardown alone (idempotent)
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadProject } from "../../../../packages/cli/src/config.ts";
import { CfClient, resolveToken } from "../../../../packages/cli/src/deploy/cf.ts";
import { deploy } from "../../../../packages/cli/src/deploy/index.ts";
import { destroy } from "../../../../packages/cli/src/destroy.ts";
import { dev, type DevSession } from "../../../../packages/cli/src/dev.ts";
import { init } from "../../../../packages/cli/src/init.ts";
import { streamLogs, type TailEvent } from "../../../../packages/cli/src/logs.ts";
import { bootsOf, guarded, judge, selftest, type Check, type Result } from "./killed-jobs-rules.ts";

const MODE = process.argv[2] ?? "";
if (!["local", "remote", "destroy", "selftest"].includes(MODE)) throw new Error("usage: killed-jobs.ts selftest|local|remote|destroy <run id>");
if (MODE === "selftest") {
  console.log(`selftest: ${await selftest()} cases judged as the plan says`);
  process.exit(0);
}
const LOCAL = MODE === "local";
/** Local: this shard alone, to check the harness. It writes no evidence. */
const ONLY = LOCAL ? process.argv[3] : undefined;
const RUN = MODE === "destroy" ? (process.argv[3] ?? "") : randomBytes(3).toString("hex");
if (!/^[0-9a-f]{6}$/.test(RUN)) throw new Error("not a run id");
const PREFIX = "ember-bench-505-";
const OURS = `${PREFIX}${RUN}-`;
const REGISTRY = `${OURS}registry`;
const ENV = "run";
const PROJECT = `bench-505-${RUN}-jobs`;
const WORKER = `ember-${PROJECT}-${ENV}`;
const HERE = import.meta.dirname;
const TMP = join(HERE, "../../../../packages/cli/.tmp");
const ROOT = join(TMP, `ember-${PROJECT}`);
const EVIDENCE = join(HERE, "../evidence");
/** Each run writes files of its own: no run replaces another's evidence. */
const FILE = `killed-jobs-r26${LOCAL ? "-local" : ""}-${RUN}`;
const RUNTIME = join(HERE, "../../../../packages/runtime/src");
const TOKEN = randomBytes(24).toString("base64url"); // memory only
/** What stops a run (the plan's caps): the time from the first shard on, the alarm turns of one shard, and all rows written as Cloudflare counts them. */
const MAX_MS = 60 * 60_000;
const MAX_TURNS = 500;
const MAX_ROWS = 20_000;
const began = Date.now();
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, Math.max(0, ms)));

// ------------------------------------------------------------------ log, evidence, redaction

let account = "";
let subdomain = "";
const short = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 6);
const redact = (s: string) => {
  let out = s.split(TOKEN).join("<token>").split(TMP).join("<tmp>");
  if (account) out = out.split(account).join("<ACCOUNT_ID>");
  if (subdomain) out = out.split(subdomain).join("<subdomain>");
  // A uuid or an id keeps a mark of its own, so that two states can still be compared.
  return out.replace(/https?:\/\/[^\s"',)]*workers\.dev[^\s"',)]*/g, "<url>").replace(/\b[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/g, (x) => `<uuid ${short(x)}>`).replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, "<email>").replace(/\/(?:Users|private)\/[^\s"']+/g, "<path>").replace(/\b[0-9a-f]{64}\b|\b[0-9a-f]{32}\b/g, (x) => `<id ${short(x)}>`);
};
const log: string[] = [];
const say = (...xs: unknown[]) => {
  const line = redact(`[${new Date().toISOString()}] ${xs.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(" ")}`);
  log.push(line);
  console.log(line);
};
const ev: Record<string, any> = { mode: MODE, run: RUN, startedAt: new Date().toISOString(), checks: [] as Check[], invalid: [] as string[] };
const invalid = (why: string) => {
  (ev.invalid as string[]).push(why);
  say("INVALID:", why);
};

function flush() {
  if (ONLY) return;
  mkdirSync(EVIDENCE, { recursive: true });
  writeFileSync(join(EVIDENCE, `${FILE}.json`), redact(JSON.stringify(ev, null, 1)) + "\n");
  writeFileSync(join(EVIDENCE, `${FILE}-log.txt`), log.join("\n") + "\n");
}

// ------------------------------------------------------------------ the app

const SCHEMA = `import { defineSchema, defineShard, defineTable, v } from "@freecorps/ember-server";
import { internal } from "./_generated/api";
export default defineSchema({
  shards: { org: defineShard({ key: v.string(), locationHint: "enam" }) },
  tables: {
    ran: defineTable({ n: v.number() }),
    wakes: defineTable({ at: v.union(v.number(), v.null()), deliveries: v.number() }).index("by_at", ["at"]).due("at", internal.bench.wake, { batch: 10 }),
  },
});
`;
const APP = `import { v } from "@freecorps/ember-server";
import { internal } from "./_generated/api";
import { dueArgs, internalAction, internalMutation, internalQuery } from "./_generated/server";
import { burn, die, kept, started } from "./hook";

const args = { s: v.string(), n: v.number() };
export const cpu = internalMutation({ args, handler: (ctx, { s, n }) => { started(s, "cpu", n); ctx.db.insert("ran", { n }); die("cpu"); } });
export const mem = internalMutation({ args, handler: (ctx, { s, n }) => { started(s, "mem", n); ctx.db.insert("ran", { n }); die("mem"); } });
export const act = internalAction({ args, handler: async (_ctx, { s, n }) => { started(s, "act", n); die("cpu"); return null; } });
export const quick = internalAction({ args, handler: async (_ctx, { s, n }) => { started(s, "quick", n); return null; } });
export const good = internalMutation({ args, handler: (ctx, { s, n }) => { started(s, "good", n); ctx.db.insert("ran", { n }); } });
export const costly = internalMutation({ args: { ...args, rounds: v.number() }, handler: (ctx, { s, n, rounds }) => { started(s, "costly", n); if (burn(rounds) !== 0.5) ctx.db.insert("ran", { n }); } });
export const wake = internalMutation({ args: dueArgs("wakes"), handler: (ctx, { ids }) => { for (const id of ids) ctx.db.patch(id, { at: null, deliveries: ctx.db.get(id)!.deliveries + 1 }); } });
export const load = internalMutation({ args: { s: v.string(), jobs: v.array(v.object({ fn: v.string(), n: v.number(), at: v.number() })), rounds: v.number(), wakes: v.number(), far: v.number(), at: v.number() }, handler: (ctx, a) => {
  for (const { fn, n, at } of a.jobs) {
    if (fn === "costly") ctx.scheduler.runAt(at, internal.bench.costly, { s: a.s, n, rounds: a.rounds });
    else ctx.scheduler.runAt(at, fn === "cpu" ? internal.bench.cpu : fn === "mem" ? internal.bench.mem : fn === "act" ? internal.bench.act : fn === "quick" ? internal.bench.quick : internal.bench.good, { s: a.s, n });
  }
  for (let i = 0; i < a.wakes; i++) ctx.db.insert("wakes", { at: a.at, deliveries: 0 });
  for (let i = 0; i < a.far; i++) ctx.db.insert("wakes", { at: a.at + 86_400_000, deliveries: 0 });
} });
export const burned = internalMutation({ args: { rounds: v.number() }, handler: (_ctx, { rounds }) => burn(rounds) });
export const look = internalQuery({ args: { nonce: v.number(), s: v.string() }, handler: (ctx, { s }) => ({
  kept: kept(s),
  jobs: ctx.scheduler.list({ limit: 200 }).map((j) => ({ fn: j.name, n: (j.args as { n: number }).n, state: j.state, attempts: j.attempts })),
  ran: ctx.db.query("ran").collect().map((r) => r.n),
  wakes: ctx.db.query("wakes").collect().map((w) => ({ due: w.at !== null, far: w.at !== null && w.at > Date.now() + 3_600_000, deliveries: w.deliveries })),
}) });
`;
const complaints: string[] = [];
const heedful = (l: string) => {
  if (/ember\/\w+\.ts:\d+:\d+ /.test(l)) complaints.push(l.slice(0, 300));
  if (!LOCAL || /error|warn/i.test(l)) say(`  ${l.slice(0, 300)}`);
};
function writeProject() {
  mkdirSync(ROOT, { recursive: true });
  init({ dir: ROOT, project: PROJECT });
  for (const f of ["ember/messages.ts", "ember/crons.ts", "ember/errors.ts"]) rmSync(join(ROOT, f), { force: true });
  const cfg = JSON.parse(readFileSync(join(ROOT, "ember.json"), "utf8"));
  if (account) cfg.account = account;
  cfg.resources = { actions: false, files: false };
  cfg.metrics = { enabled: false };
  cfg.dashboard = false;
  cfg.limits = { cpuMs: 2000 };
  cfg.environments = { [ENV]: {} };
  writeFileSync(join(ROOT, "ember.json"), JSON.stringify(cfg, null, 2) + "\n");
  writeFileSync(join(ROOT, "ember/schema.ts"), SCHEMA);
  writeFileSync(join(ROOT, "ember/bench.ts"), APP);
  writeFileSync(join(ROOT, "ember/hook.ts"), readFileSync(join(HERE, "../workers/killed-jobs-hook.ts"), "utf8").replaceAll("__RUNTIME__", RUNTIME).replace('"__LOCAL__"', LOCAL ? '"yes"' : '"no"'));
}

// ------------------------------------------------------------------ calls, and what is heard

let url = "";
let adminToken = TOKEN;
async function run(shard: string, fn: string, args: unknown = {}): Promise<any> {
  const res = await fetch(new URL("/api/_ember/run", url), { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${adminToken}` }, body: JSON.stringify({ shard, fn: `bench:${fn}`, args }), signal: AbortSignal.timeout(30_000) });
  const body = (await res.json().catch(() => ({}))) as any;
  if (res.status !== 200 || !body.ok) throw new Error(`${fn} ${shard}: ${res.status} ${JSON.stringify(body.error ?? body).slice(0, 300)}`);
  return body.value;
}
type Line = { kind: "boot" | "turn" | "try" | "arm"; alarm?: number | null; shard: string; at: number; fn?: string; n?: number; wait?: number | null; found?: string | number | null };
/** By its text: two tails listen, and a line counts once. */
const lines = new Map<string, Line>();
const lastHeard = new Map<string, number>();
/** How each shard's alarm turns ended, as the tail tells it. */
const outcomes = new Map<string, Record<string, number>>();
function heard(ls: string[], outcome: string) {
  for (const l of ls) {
    const [, kind, rest] = /^r26 (boot|turn|try|arm) (\{.*?\})/.exec(l) ?? [];
    if (!kind) continue;
    if (lines.has(l)) continue;
    const x = { kind, ...JSON.parse(rest!) } as Line;
    lines.set(l, x);
    lastHeard.set(x.shard, Date.now());
    if (!outcome || kind !== "turn") continue;
    const of = outcomes.get(x.shard) ?? {};
    outcomes.set(x.shard, { ...of, [outcome]: (of[outcome] ?? 0) + 1 });
  }
}
const of = (shard: string) => [...lines.values()].filter((l) => l.shard === shard).sort((a, b) => a.at - b.at);
const stopTails: Array<() => void> = [];
const tail = () =>
  new Promise<void>((opened, failed) => {
    void streamLogs(cf, WORKER, {
      until: new Promise<void>((r) => stopTails.push(r)), banner: false, print: () => {}, openTimeoutMs: 20_000, onOpen: opened,
      onEvent: (e: TailEvent) => heard((e.logs ?? []).flatMap((l) => l.message).filter((m): m is string => typeof m === "string"), e.outcome ?? ""),
    }).catch(failed);
  });

// ------------------------------------------------------------------ the shards

type Job = { fn: string; n: number; at: number };
type Look = { kept: string[]; jobs: Array<{ fn: string; n: number; state: { kind: string; error?: string }; attempts: number }>; ran: number[]; wakes: Array<{ due: boolean; far: boolean; deliveries: number }> };
const results: Record<string, Result> = (ev.shards = {});
const range = (n: number) => Array.from({ length: n }, (_, i) => i);
/** Why the run stops here: no other shard starts. */
let stopped: string | null = null;
let measuring = 0;
let rowsAsked = 0;
async function caps(shard: string) {
  const turns = of(shard).filter((l) => l.kind === "turn").length;
  if (Date.now() - measuring > MAX_MS) stopped = "over the plan's time limit";
  else if (turns > MAX_TURNS) stopped = `over ${MAX_TURNS} alarm turns of one shard`;
  else if (!LOCAL && Date.now() - rowsAsked > 60_000) {
    rowsAsked = Date.now();
    const rows = (await billed().catch(() => null))?.rowsWritten ?? 0;
    if (rows > MAX_ROWS) stopped = `over ${MAX_ROWS} rows written (${rows})`;
  }
  if (stopped) throw new Error(stopped);
}
/** Runs one shard to its end without a request to it: only the tail says when it is quiet. `atLeastMs`: it is quiet for minutes on the way. */
async function shardRun(name: string, jobs: Array<{ fn: string; after?: number }>, o: { wakes?: number; far?: number; rounds?: number; limitMs?: number; atLeastMs?: number } = {}): Promise<Look | null> {
  if ((ONLY && name !== ONLY) || stopped) return null;
  const shard = `org:${name}-${RUN}`;
  const r: Result = (results[name] = { shard: name });
  try {
    await caps(shard);
    const at = Date.now() + 5_000;
    await run(shard, "load", { s: shard, jobs: jobs.map((j, n): Job => ({ fn: j.fn, n, at: at + (j.after ?? 0) })), rounds: o.rounds ?? 0, wakes: o.wakes ?? 0, far: o.far ?? 0, at });
    const latest = at + Math.max(LOCAL ? 0 : (o.atLeastMs ?? 0), ...jobs.map((j) => j.after ?? 0));
    const quiet = 60_000;
    // Locally there is no tail: the lines come with a read, which is a request (rule 3 is not shown there).
    const over = async () => (await run(shard, "look", { s: shard, nonce: Math.random() }).catch(() => null) as Look | null)?.jobs.every((j) => j.state.kind === "success" || j.state.kind === "failed") ?? false;
    if (LOCAL) while (Date.now() < latest + 2_000 || (!(await over()) && Date.now() - at < 180_000)) await caps(shard), await sleep(2_000);
    else while (Date.now() < latest + 20_000 || (Date.now() - (lastHeard.get(shard) ?? 0) < quiet && Date.now() - at < (o.limitMs ?? 8 * 60_000))) await caps(shard), await sleep(1_000);
    r.quietMs = Date.now() - (lastHeard.get(shard) ?? 0);
    const asked = Date.now();
    const seen = (await run(shard, "look", { s: shard, nonce: Math.random() })) as Look;
    heard(seen.kept, "");
    const ls = of(shard);
    const ends = ls.filter((l) => l.kind === "arm");
    r.overMs = (ends.at(-1)?.at ?? NaN) - at;
    const killer = (fn: string) => /:(cpu|mem|act)$/.test(fn);
    r.killers = seen.jobs.filter((j) => killer(j.fn)).map((j) => ({ n: j.n, state: j.state.kind, ...(j.state.error ? { error: j.state.error } : {}), attempts: j.attempts, starts: ls.filter((l) => l.kind === "try" && l.n === j.n).length }));
    r.starts = ls.filter((l) => l.kind === "try" && (l.fn === "cpu" || l.fn === "mem" || l.fn === "act")).length;
    r.outcomes = outcomes.get(shard) ?? {};
    r.boots = bootsOf(ls.filter((l) => l.at < asked));
    const quick = seen.jobs.find((j) => /:quick$/.test(j.fn));
    if (quick) r.quick = { state: quick.state.kind, attempts: quick.attempts, starts: ls.filter((l) => l.kind === "try" && l.fn === "quick").length };
    const good = seen.jobs.filter((j) => !killer(j.fn) && j !== quick);
    // The row a day away is no work left: it is there so that an alarm set for it alone would show.
    const wakes = seen.wakes.filter((w) => !w.far);
    r.good = good.length;
    r.notSucceeded = good.filter((j) => j.state.kind !== "success").length;
    // What the first request found unfinished, and the jobs that started only because it woke the shard.
    r.open = seen.jobs.filter((j) => j.state.kind !== "success" && j.state.kind !== "failed").length + wakes.filter((w) => w.due).length;
    r.woken = ls.filter((l) => l.kind === "try" && l.at >= asked).length;
    r.goodWrong = good.filter((j) => j.state.kind !== "success" || j.attempts !== 1 || seen.ran.filter((n) => n === j.n).length !== 1).slice(0, 20);
    r.due = { rows: wakes.length, far: seen.wakes.length - wakes.length, wrong: wakes.filter((w) => w.due || w.deliveries !== 1).length };
    // Turns that set no alarm were killed; the most of them in a row.
    let row = 0;
    r.worst = 0;
    r.kills = 0;
    const turns = ls.filter((l) => l.kind === "turn");
    turns.forEach((t, i) => {
      const next = turns[i + 1]?.at ?? Infinity;
      const ended = ends.some((e) => e.at >= t.at && e.at <= next);
      row = ended ? 0 : row + 1;
      if (!ended) r.kills!++;
      r.worst = Math.max(r.worst!, row);
    });
    r.tries = turns.map((t) => t.at - at);
    return seen;
  } catch (e) {
    r.error = (e as Error).message;
    invalid(`${name}: ${r.error}`);
    return null;
  } finally {
    say(`${name}:`, r);
    flush();
  }
}
const q = (xs: number[], p: number) => xs.sort((a, b) => a - b)[Math.max(0, Math.ceil(xs.length * p) - 1)] ?? null;

async function measure() {
  measuring = Date.now();
  const n = LOCAL ? 1 : 4;
  const bad = [...range(n).map((i) => ["cpu", i] as const), ...range(n).map((i) => ["mem", i] as const)];
  for (const [how, i] of bad) await shardRun(`${how}-${i}`, [{ fn: how }, ...range(69).map(() => ({ fn: "good" }))], { wakes: 5, far: i < 2 ? 1 : 0 });
  await shardRun("acted", [{ fn: "quick" }, { fn: "cpu" }, ...range(20).map(() => ({ fn: "good" }))]);
  // Its turn is found 5 minutes after it was lost, twice.
  await shardRun("act", [{ fn: "act" }, ...range(20).map(() => ({ fn: "good" }))], { atLeastMs: 11 * 60_000, limitMs: 15 * 60_000 });
  await shardRun("eight", [...range(8).map(() => ({ fn: "cpu" })), ...range(42).map(() => ({ fn: "good" }))], { limitMs: 12 * 60_000 });
  if (stopped) throw new Error(`stopped: ${stopped}`);
  // 100 ms of CPU, measured from outside: the difference between a long and a short call, over warm ones.
  await run(`org:burn-${RUN}`, "burned", { rounds: 1 });
  const took = async (rounds: number) => {
    const xs: number[] = [];
    for (let i = 0; i < 5; i++) {
      const t = performance.now();
      await run(`org:burn-${RUN}`, "burned", { rounds });
      xs.push(performance.now() - t);
    }
    return q(xs, 0.5)!;
  };
  const probe = 200_000_000;
  const rounds = Math.round((probe * 100) / Math.max(1, (await took(probe)) - (await took(1))));
  ev.rounds = rounds;
  await shardRun("together", range(50).map(() => ({ fn: "costly" })), { rounds });
  await shardRun("timed", range(100).map((i) => ({ fn: "good", after: i * 250 })));
  if (stopped) throw new Error(`stopped: ${stopped}`);
}
function rules() {
  for (const c of judge(results, LOCAL)) {
    (ev.checks as Check[]).push(c);
    say(`${c.ok === null ? "NOT SHOWN" : c.ok ? "PASS" : "FAIL"} ${c.q}: ${c.rule}`, c.got);
  }
  ev.boots = Object.fromEntries(Object.entries(results).map(([k, r]) => [k, r.boots]));
  say("reported: what each boot read from getAlarm():", ev.boots);
  const waits = of(`org:timed-${RUN}`).filter((l) => l.kind === "try" && typeof l.wait === "number").map((l) => l.wait!);
  ev.sync = { samples: waits.length, p50: q(waits, 0.5), p95: q(waits, 0.95), max: q(waits, 1) };
  say("5, reported: a marker's sync() inside an alarm (ms):", ev.sync);
}

// ------------------------------------------------------------------ Cloudflare

let cf: CfClient;
async function connect() {
  const token = resolveToken();
  const accounts = (await (await fetch("https://api.cloudflare.com/client/v4/accounts", { headers: { authorization: `Bearer ${token}` } })).json()) as any;
  const mine = (accounts.result ?? []).filter((a: any) => /freecorps/i.test(a.name));
  if (mine.length !== 1) throw new Error("the FreeCorps account was not found for this login (or is ambiguous): nothing was done");
  account = mine[0].id;
  cf = new CfClient({ accountId: account, token });
  subdomain = ((await cf.request<{ subdomain?: string }>("GET", "/workers/subdomain")).result?.subdomain ?? "") as string;
}
/** The account's resources whose name starts with `prefix`; a listing that fails throws. */
async function listed(prefix: string) {
  const is = (n: string | undefined) => !!n && n.startsWith(prefix);
  const queues: Array<{ queue_name: string; queue_id: string }> = [];
  for (let page = 1; ; page++) {
    const r = await cf.request<any[]>("GET", `/queues?per_page=100&page=${page}`);
    if (!r.success) throw new Error(`GET /queues: ${r.status}`);
    queues.push(...(r.result ?? []));
    if (page >= ((r as any).result_info?.total_pages ?? 1)) break;
  }
  const buckets = await cf.request<any>("GET", `/r2/buckets?per_page=1000&name_contains=${prefix}`);
  if (!buckets.success) throw new Error(`GET /r2/buckets: ${buckets.status}`);
  const d1 = await cf.call<Array<{ name: string; uuid: string }>>("GET", `/d1/database?per_page=100&name=${prefix}`);
  const ns = await cf.call<Array<{ id: string; name: string; script?: string; class?: string }>>("GET", "/workers/durable_objects/namespaces?per_page=1000");
  return { workers: (await cf.call<Array<{ id: string }>>("GET", "/workers/scripts")).map((s) => s.id).filter(is), queues: queues.filter((q) => is(q.queue_name)), buckets: (buckets.result?.buckets ?? []).map((b: any) => b.name as string).filter(is) as string[], d1: d1.filter((d) => is(d.name)), namespaces: ns.filter((n) => is(n.script) || is(n.name)) };
}
const names = (l: Awaited<ReturnType<typeof listed>>) => ({ workers: l.workers, queues: l.queues.map((q) => q.queue_name), buckets: l.buckets, d1: l.d1.map((d) => d.name), namespaces: l.namespaces.map((n) => `${n.script}/${n.class ?? n.name}`) });
/** The machine's lock for heavy jobs, held for a build only: the run itself is waiting, mostly. */
async function locked<T>(fn: () => Promise<T>): Promise<T> {
  const dir = "/tmp/ember-heavy.lock";
  for (;;) {
    try {
      mkdirSync(dir);
      break;
    } catch {
      say("the heavy lock is held; waiting");
      await sleep(10_000);
    }
  }
  try {
    writeFileSync(join(dir, "pid"), `${process.pid}\n`);
    return await fn();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
let nsId = "";
/** What Cloudflare counted for the run's namespace so far. It lags by minutes. */
async function billed(): Promise<Record<string, number>> {
  const r = await fetch("https://api.cloudflare.com/client/v4/graphql", { method: "POST", headers: { authorization: `Bearer ${resolveToken()}`, "content-type": "application/json" }, body: JSON.stringify({ query: "query($a:String!,$s:Time!,$e:Time!,$n:String!){viewer{accounts(filter:{accountTag:$a}){durableObjectsPeriodicGroups(limit:9000,filter:{datetimeMinute_geq:$s,datetimeMinute_leq:$e,namespaceId:$n}){sum{rowsWritten rowsRead exceededMemoryErrors exceededCpuErrors}}}}}", variables: { a: account, n: nsId, s: new Date(began - 60_000).toISOString(), e: new Date().toISOString() } }), signal: AbortSignal.timeout(20_000) });
  const j = (await r.json()) as any;
  if (j.errors?.length) throw new Error(JSON.stringify(j.errors));
  return (j.data.viewer.accounts[0].durableObjectsPeriodicGroups as Array<{ sum: Record<string, number> }>).reduce<Record<string, number>>((a, g) => (Object.entries(g.sum).forEach(([k, v]) => (a[k] = (a[k] ?? 0) + v)), a), {});
}
let torn: Promise<boolean> | null = null;
const teardown = () =>
  (torn ??= (async () => {
    await connect(); // a login token lasts under an hour
    const before = names(await listed(OURS));
    say("teardown: before", before);
    if (existsSync(join(ROOT, "ember.json")) && before.workers.includes(WORKER)) await destroy(loadProject(ROOT), { env: ENV, yes: true, token: resolveToken(), registryName: REGISTRY, log: (l) => say(`  destroy: ${l}`) }).catch((e: Error) => say(`  destroy failed: ${e.message}`));
    const left = await listed(OURS);
    for (const w of left.workers) await cf.request("DELETE", `/workers/scripts/${w}?force=true`);
    for (const x of left.queues) await cf.request("DELETE", `/queues/${x.queue_id}`);
    for (const x of left.buckets) await cf.request("DELETE", `/r2/buckets/${x}`);
    for (const d of left.d1) await cf.request("DELETE", `/d1/database/${d.uuid}`);
    await sleep(5_000);
    const after = names(await listed(OURS));
    const gone = Object.values(after).every((x) => x.length === 0);
    ev.teardown = { at: new Date().toISOString(), before, after, gone };
    say(gone ? `teardown verified by listing: no ${OURS}* resource is left` : "TEARDOWN INCOMPLETE", after);
    if (gone) rmSync(ROOT, { recursive: true, force: true });
    return gone;
  })());

// ------------------------------------------------------------------ main

if (MODE === "destroy") process.exit((await teardown()) ? 0 : 1);
const finish = () => {
  rules();
  ev.endedAt = new Date().toISOString();
  const n = (ok: boolean | null) => (ev.checks as Check[]).filter((c) => c.ok === ok).length;
  say(`rules: ${n(true)} passed, ${n(false)} failed, ${n(null)} not shown; ${ev.invalid.length} invalid conditions`);
  flush();
};
const typed = () => {
  if (complaints.length) throw new Error(`the app does not typecheck: ${complaints.join(" | ")}`);
};
if (LOCAL) {
  let session: DevSession | undefined;
  const print = console.log;
  try {
    writeProject();
    session = await dev(loadProject(ROOT), { port: 0, persist: true, log: heedful });
    url = session.url.origin;
    adminToken = session.adminToken;
    typed();
    await measure();
  } catch (e) {
    invalid(`${(e as Error).stack ?? e}`);
  } finally {
    console.log = print;
    await session?.close();
    rmSync(ROOT, { recursive: true, force: true });
    finish();
  }
  process.exit((ev.checks as Check[]).some((c) => c.ok === false) || ev.invalid.length ? 1 : 0);
}
const onSignal = () => {
  say("stopped by a signal: tearing down");
  void teardown().finally(() => (flush(), process.exit(1)));
};
process.once("SIGINT", onSignal);
process.once("SIGTERM", onSignal);
let mineToDelete = false;
await guarded(async () => {
  await connect();
  const found = names(await listed(PREFIX));
  if (Object.values(found).flat().length) throw new Error(`${PREFIX}* resources already exist, and this run did not create them: ${JSON.stringify(found)}`);
  mineToDelete = true;
  say("inventory, before anything is created: Worker", WORKER, "with its namespaces, D1", REGISTRY);
  flush();
  writeProject();
  await locked(async () => {
    const r = await deploy(loadProject(ROOT), { env: ENV, adminToken: TOKEN, registryName: REGISTRY, token: resolveToken(), wait: { timeoutMs: 180_000 }, message: "R26", log: heedful });
    if (!r.url) throw new Error("the deploy gave no URL");
    url = r.url;
  });
  typed();
  const l = await listed(OURS);
  ev.inventory = names(l);
  nsId = l.namespaces.find((n) => (n.class ?? n.name).includes("Shard"))!.id;
  say("inventory after the deploy, before any load:", ev.inventory);
  flush();
  await Promise.all([tail(), tail()]);
  await measure();
  if (!lines.size) invalid("the tail heard nothing");
  await sleep(60_000);
  ev.billed = await billed().catch((e: Error) => `not read: ${e.message}`);
  say("rows, as Cloudflare counts them (they lag by minutes):", ev.billed);
}, () => {
  for (const stop of stopTails) stop();
  finish();
}, async () => {
  if (mineToDelete) await teardown().catch((e: Error) => say("TEARDOWN FAILED:", e.message));
  flush();
}, (e) => invalid(`${(e as Error)?.stack ?? e}`));
process.exit(ev.teardown?.gone ? 0 : 1);
