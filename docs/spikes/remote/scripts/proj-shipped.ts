// R28 (#249 slice B5): projections as shipped, with a named target. A small Ember app, deployed with the CLI's own `deploy`, on this
// branch's runtime. The questions, the pass rules, the row count and the cleanup inventory are in ../proj-shipped-r28.md (written
// before the run).
//
//   bun --conditions=@freecorps/ember-source run docs/spikes/remote/scripts/proj-shipped.ts local    # `ember dev`, 40 tenants
//   bun --conditions=@freecorps/ember-source run docs/spikes/remote/scripts/proj-shipped.ts remote   # FreeCorps account
//   ... proj-shipped.ts destroy   # the teardown alone (idempotent)
//
// `remote` always tears down before it exits, after an error or a signal too. The run's name and admin token are in
// packages/cli/.tmp (gitignored, 0600) until then. `local` checks the driver and the rules, not the platform: it has no
// point-in-time restore and no tail.
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { EmberClient } from "../../../../packages/client/src/index.ts";
import { runtimeCatalog } from "../../../../packages/cli/src/catalog.ts";
import { loadProject } from "../../../../packages/cli/src/config.ts";
import { CfClient, resolveToken } from "../../../../packages/cli/src/deploy/cf.ts";
import { deploy } from "../../../../packages/cli/src/deploy/index.ts";
import { destroy } from "../../../../packages/cli/src/destroy.ts";
import { dev, type DevSession } from "../../../../packages/cli/src/dev.ts";
import { indexForget } from "../../../../packages/cli/src/index-commands.ts";
import { init } from "../../../../packages/cli/src/init.ts";
import { streamLogs, type TailEvent } from "../../../../packages/cli/src/logs.ts";
import { recordBookmark, restoreShard } from "../../../../packages/cli/src/restore.ts";
import { partitionOf } from "../../../../packages/server/src/hash.ts";
import { settledCount } from "./settled-count.ts";

const MODE = process.argv[2] ?? "";
if (!["local", "plan", "remote", "destroy"].includes(MODE)) throw new Error("usage: proj-shipped.ts local|plan|remote|destroy");
const LOCAL = MODE === "local";
const TMP = join(import.meta.dir, "../../../../packages/cli/.tmp");
const STATE = join(TMP, "ember-bench-proj-state.json");
const EVIDENCE = join(import.meta.dir, "../evidence");
const EV_FILE = join(EVIDENCE, `proj-shipped-r28${LOCAL ? "-local" : ""}.json`);
const LOG_FILE = join(EVIDENCE, `proj-shipped-r28${LOCAL ? "-local" : ""}-log.txt`);
const RAW_FILE = join(EVIDENCE, `proj-shipped-r28${LOCAL ? "-local" : ""}-raw.jsonl`);
const ACCOUNT_NAME = /freecorps/i;

/** The load: tenants, changes of each (`deployTicks`: while version 2 goes live), and the time between two. `probes`: tenants whose first row is timed. */
const LOAD = LOCAL ? { orgs: 40, ticks: 8, deployTicks: 8, everyMs: 2_000, probes: 6 } : { orgs: 500, ticks: 40, deployTicks: 60, everyMs: 2_000, probes: 20 };
const WINDOW = 5_000;
/** Index buckets of a new environment (packages/cli/src/deploy/directory.ts `NEW_ENV_BUCKETS`). */
const BUCKETS = 32;

type State = { id: string; adminToken: string; url: string; startedAt: number };
let st: State;
if (MODE !== "destroy") {
  if (MODE === "remote" && existsSync(STATE)) throw new Error("an earlier run was not torn down: run `proj-shipped.ts destroy` first");
  st = { id: randomBytes(3).toString("hex"), adminToken: randomBytes(24).toString("base64url"), url: "", startedAt: Date.now() };
} else {
  if (!existsSync(STATE)) throw new Error("no run to tear down");
  st = JSON.parse(readFileSync(STATE, "utf8")) as State;
}
const PROJECT = `bench-proj-${st.id}`;
const ENV = "run";
const WORKER = `ember-${PROJECT}-${ENV}`;
const REGISTRY = `ember-${PROJECT}-registry`;
const OURS = `ember-${PROJECT}-`;
const ROOT = join(TMP, `ember-${PROJECT}`);
if (!/^ember-bench-proj-[0-9a-f]{6}-/.test(OURS)) throw new Error("not an ember-bench-proj-* name");

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, Math.max(0, ms)));
const sleepUntil = (t: number) => sleep(t - Date.now());

// ------------------------------------------------------------------ log, evidence, redaction

let account = "";
let subdomain = "";
const redact = (s: string) => {
  let out = s.split(st.adminToken).join("<admin>").split(ROOT).join("<project>");
  if (account) out = out.split(account).join("<ACCOUNT_ID>");
  if (subdomain) out = out.split(subdomain).join("<subdomain>");
  return out.replace(/https?:\/\/[^\s"',)]*workers\.dev[^\s"',)]*/g, "<url>").replace(/\b[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/g, "<uuid>").replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, "<email>").replace(/\/Users\/[^\s"']+/g, "<path>").replace(/\b[0-9a-f]{32}\b/g, "<id>").replace(/\b[0-9a-f]{64}\b/g, "<id>");
};
const old = MODE === "destroy";
const logLines: string[] = old && existsSync(LOG_FILE) ? readFileSync(LOG_FILE, "utf8").split("\n").filter(Boolean) : [];
const say = (...xs: unknown[]) => {
  const line = redact(`[${new Date().toISOString()}] ${xs.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(" ")}`);
  logLines.push(line);
  console.log(line);
};
type Check = { q: string; rule: string; ok: boolean; got: unknown };
const ev: Record<string, any> = old && existsSync(EV_FILE) ? JSON.parse(readFileSync(EV_FILE, "utf8")) : { mode: MODE, startedAt: new Date(st.startedAt).toISOString(), worker: WORKER, checks: [] as Check[], invalid: [] as string[] };
/** Every probe, answer, push and call as it was seen, a line each (`t`: ms of the driver's clock): an aggregate does not say where a slow one was. */
const raw: Array<{ q: string } & Record<string, unknown>> = [];
const flush = () => {
  mkdirSync(EVIDENCE, { recursive: true });
  writeFileSync(EV_FILE, redact(JSON.stringify(ev, null, 1)) + "\n");
  writeFileSync(LOG_FILE, logLines.join("\n") + "\n");
  if (raw.length) writeFileSync(RAW_FILE, redact(raw.map((r) => JSON.stringify(r)).join("\n")) + "\n");
};
/** A pass rule of the plan, with what was read. A failed one is a result, never retried. */
const check = (q: string, rule: string, ok: boolean, got: unknown) => {
  (ev.checks as Check[]).push({ q, rule, ok, got });
  say(`${ok ? "PASS" : "FAIL"} ${q}: ${rule}`, got);
};
const invalid = (why: string) => {
  (ev.invalid as string[]).push(why);
  say("INVALID:", why);
};

// ------------------------------------------------------------------ the app

const SCHEMA = `import { defineSchema, defineShard, defineTable, v } from "@freecorps/ember-server";
import { internal } from "./_generated/api";

// Placed in eastern North America whatever the first caller's location, as R20's and R21's objects were.
export default defineSchema({
  shards: { org: defineShard({ key: v.string(), locationHint: "enam" }) },
  tables: {
    orders: defineTable({ total: v.number() }).aggregate("all", { by: [], sum: ["total"] }),
    ticks: defineTable({ at: v.union(v.number(), v.null()), left: v.number() }).index("by_at", ["at"]).due("at", internal.bench.tick, { batch: 1 }),
    pings: defineTable({ n: v.number() }),
  },
});
`;
const PROJECTION = (version: number) => `import { v } from "@freecorps/ember-server";
import { defineProjection } from "./_generated/server";

export const VERSION = ${version};
/** \`v\`: the version of the code that ran \`map\`, so that a row can be told from another version's. */
export const stats = defineProjection("stats", {
  from: ["orders"], shard: "org", version: VERSION,
  value: v.object({ v: v.number(), n: v.number(), sum: v.number() }),
  orderBy: ["sum"], to: "global:main", maxRows: 1000,
  map: ({ db }) => {
    const a = db.aggregate("orders", "all").get([]);
    return { v: VERSION, n: a?.count ?? 0, sum: a?.sum.total ?? 0 };
  },
});
`;
const CONFIG = `import { defineApp } from "@freecorps/ember-server";
import { stats } from "./projections";
export default defineApp({ projections: [stats] });
`;
const APP = `import { v } from "@freecorps/ember-server";
import { internal } from "./_generated/api";
import { dueArgs, internalAction, internalMutation, internalQuery, query } from "./_generated/server";
import { stats, VERSION } from "./projections";

/** A change in \`orders\`, then the next one: the load needs no request of the driver. */
export const tick = internalMutation({ args: dueArgs("ticks"), handler: (ctx, { ids, now }) => {
  for (const id of ids) {
    const { left } = ctx.db.get(id)!;
    const order = ctx.db.query("orders").first()!;
    ctx.db.patch(order._id, { total: order.total + 1 });
    ctx.db.patch(id, { at: left > 1 ? now + ${LOAD.everyMs} : null, left: left - 1 });
  }
} });
export const start = internalMutation({ shard: "org", args: { ticks: v.number(), at: v.optional(v.number()) }, handler: (ctx, { ticks, at }) => {
  if (!ctx.db.query("orders").first()) ctx.db.insert("orders", { total: 1 });
  else ctx.db.insert("orders", { total: 10 });
  if (ticks) ctx.db.insert("ticks", { at: at ?? ctx.now, left: ticks });
} });
export const wipe = internalMutation({ shard: "org", args: {}, handler: (ctx) => {
  for (const o of ctx.db.query("orders").collect()) ctx.db.delete(o._id);
} });
export const truth = internalQuery({ shard: "org", args: {}, handler: (ctx) => {
  const orders = ctx.db.query("orders").collect();
  return { n: orders.length, sum: orders.reduce((a, o) => a + o.total, 0), left: ctx.db.query("ticks").collect().reduce((a, t) => a + t.left, 0) };
} });
export const truths = internalAction({ args: {}, handler: async (ctx) => await ctx.shards.fanOut("org", internal.bench.truth, {}, { concurrency: 32 }) as unknown[] });

/** Synthetic data, so it is public here. In an app it is every tenant's: check the operator. */
export const board = query({ shard: "global", args: {}, handler: (ctx) => ({ code: VERSION, rows: ctx.db.query("projection:stats").withIndex("by_sum").order("desc").collect().map((r) => ({ shard: r.shard, v: r.v, n: r.n, sum: r.sum })) }) });
export const list = internalAction({ args: {}, handler: async (ctx) => {
  const p = ctx.directory.projection(stats);
  const rows: Array<{ shard: string; v: number; n: number; sum: number }> = [];
  let complete = true;
  let failing = 0;
  let cursor: string | null = null;
  do {
    const page: Awaited<ReturnType<typeof p.list>> = await p.list({ limit: 100, ...(cursor ? { cursor } : {}) });
    rows.push(...page.rows.map((r) => ({ shard: r.shard, ...r.value })));
    complete &&= page.complete;
    failing = Math.max(failing, page.failing);
    cursor = page.cursor;
  } while (cursor);
  return { code: VERSION, rows, complete, failing };
} });
/** Work of \`global:main\` that has nothing to do with the projection. */
export const ping = internalMutation({ args: {}, handler: (ctx) => {
  const p = ctx.db.query("pings").first();
  if (p) ctx.db.patch(p._id, { n: p.n + 1 });
  else ctx.db.insert("pings", { n: 1 });
} });
`;

function writeProject(version: number) {
  if (!existsSync(join(ROOT, "ember.json"))) {
    mkdirSync(ROOT, { recursive: true });
    init({ dir: ROOT, project: PROJECT });
    for (const f of ["ember/messages.ts", "ember/crons.ts", "ember/errors.ts"]) rmSync(join(ROOT, f), { force: true });
    const cfg = JSON.parse(readFileSync(join(ROOT, "ember.json"), "utf8"));
    if (account) cfg.account = account;
    cfg.metrics = { enabled: false };
    cfg.dashboard = false;
    cfg.environments = { [ENV]: {} };
    writeFileSync(join(ROOT, "ember.json"), JSON.stringify(cfg, null, 2) + "\n");
    writeFileSync(join(ROOT, "ember/schema.ts"), SCHEMA);
    writeFileSync(join(ROOT, "ember/bench.ts"), APP);
    writeFileSync(join(ROOT, "ember/ember.config.ts"), CONFIG);
  }
  writeFileSync(join(ROOT, "ember/projections.ts"), PROJECTION(version));
}

// ------------------------------------------------------------------ transport

let session: DevSession | null = null;
async function admin(path: string, shard: string, body?: unknown, colo?: (c: string) => void): Promise<any> {
  const url = new URL(`/api/_ember/${path}`, st.url);
  if (!body) url.searchParams.set("shard", shard);
  const res = await fetch(url, { method: body ? "POST" : "GET", headers: { authorization: `Bearer ${st.adminToken}`, "content-type": "application/json" }, ...(body ? { body: JSON.stringify({ ...body, shard }) } : {}), signal: AbortSignal.timeout(60_000) });
  colo?.(res.headers.get("cf-ray")?.split("-")[1] ?? "local");
  const text = await res.text();
  let out: any;
  try {
    out = JSON.parse(text);
  } catch {
    throw new Error(`${path} ${shard}: ${res.status} ${text.slice(0, 200)}`);
  }
  if (!res.ok || !out.ok) throw new Error(`${path} ${shard}: ${res.status} ${JSON.stringify(out.error ?? out).slice(0, 300)}`);
  return out;
}
const MAIN = "global:main";
const run = async (shard: string, fn: string, args: unknown = {}) => (await admin("run", shard, { fn: `bench:${fn}`, args })).value;
const inspect = async (shard: string) => (await admin("inspect", shard)).shard as any;
/** `f` over `xs`, `k` at a time. */
async function each<T>(xs: readonly T[], k: number, f: (x: T, i: number) => Promise<unknown>) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(k, xs.length) }, async () => {
    for (let i = next++; i < xs.length; i = next++) await f(xs[i]!, i);
  }));
}
const pct = (xs: readonly number[], p: number) => [...xs].sort((a, b) => a - b)[Math.max(0, Math.ceil((p / 100) * xs.length) - 1)] ?? NaN;

type Row = { shard: string; v: number; n: number; sum: number };
type Board = { code: number; rows: Row[] };
const board = (): Promise<Board> => run(MAIN, "board");
const list = (): Promise<Board & { complete: boolean; failing: number }> => run(MAIN, "list");
/** What the tenants' own rows say now. `left`: changes still to come. */
async function truth() {
  const all = (await run(MAIN, "truths")) as Array<{ shard: string; ok: boolean; value: { n: number; sum: number; left: number }; error?: unknown }>;
  const bad = all.filter((r) => !r.ok);
  if (bad.length) throw new Error(`${bad.length} shards did not answer: ${JSON.stringify(bad[0])}`);
  return { left: all.reduce((a, r) => a + r.value.left, 0), rows: all.filter((r) => r.value.n > 0).map((r) => `${r.shard} ${r.value.n} ${r.value.sum}`).sort() };
}
const flat = (rows: readonly Row[]) => rows.map((r) => `${r.shard} ${r.n} ${r.sum}`).sort();
const same = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((x, i) => x === b[i]);
/** Waits until the table and the list have what the tenants have, all of `version`. */
async function converge(q: string, version: number, withinMs: number) {
  const from = Date.now();
  let got: Record<string, unknown> = {};
  for (;;) {
    const [want, b, l, t] = [await truth(), await board(), await list(), (await inspect(MAIN)).projectionTargets?.[0]];
    const whole = !!t && t.complete && t.rows === want.rows.length && t.invalid.n === 0 && t.failing.length === 0;
    const ok = whole && want.left === 0 && same(flat(b.rows), want.rows) && same(flat(l.rows), want.rows) && l.complete && l.failing === 0 && [b, l].every((x) => x.code === version && x.rows.every((r) => r.v === version));
    got = { tenants: want.rows.length, left: want.left, table: b.rows.length, list: l.rows.length, complete: l.complete, failing: l.failing, target: t, afterMs: Date.now() - from };
    if (ok || Date.now() - from > withinMs) {
      check(q, `within ${withinMs / 1_000} s the table and the list have exactly the tenants' own numbers, of version ${version}, and the list and the table's status say complete`, ok, got);
      return;
    }
    await sleep(1_000);
  }
}

// ------------------------------------------------------------------ the tail (remote only)

type Seen = { t: number; entrypoint: string; outcome: string; kind: string };
const tail: Seen[] = [];
let stopTail: () => void = () => {};
let tailing: Promise<unknown> = Promise.resolve();
async function startTail() {
  const until = new Promise<void>((r) => (stopTail = r));
  await new Promise<void>((opened, failed) => {
    tailing = streamLogs(cf, WORKER, {
      until,
      banner: false,
      print: () => {},
      openTimeoutMs: 20_000,
      onOpen: opened,
      onEvent: (e: TailEvent) => {
        const rpc = (e.event as { rpcMethod?: string } | undefined)?.rpcMethod;
        const kind = e.event?.scheduledTime !== undefined ? "alarm" : e.event?.queue ? "queue" : e.event?.request ? "fetch" : rpc ? `rpc:${rpc}` : "other";
        tail.push({ t: e.eventTimestamp ?? Date.now(), entrypoint: e.entrypoint ?? "", outcome: e.outcome ?? "", kind });
        const { wallTime, cpuTime, durableObjectId } = e as { wallTime?: number; cpuTime?: number; durableObjectId?: string };
        raw.push({ q: "tail", t: e.eventTimestamp ?? null, kind, outcome: e.outcome, wall: wallTime, cpu: cpuTime, object: durableObjectId?.slice(0, 8), ...(e.exceptions?.length ? { threw: e.exceptions.map((x) => x.message.slice(0, 200)) } : {}) });
      },
    }).catch(failed);
  });
}
const seen = (from: number, to: number, f: (e: Seen) => boolean = () => true) => tail.filter((e) => e.t >= from && e.t <= to && f(e));

// ------------------------------------------------------------------ the questions

/** Every state of the table that a subscriber was shown. */
const shown: Array<{ t: number; code: number; rows: Row[] }> = [];
let client: EmberClient;
const watch = () => {
  client = new EmberClient({ url: st.url, WebSocket: globalThis.WebSocket as never });
  client.subscribe("bench:board" as never, {} as never, { shard: MAIN } as never, ((s: { status: string; value?: Board }) => void (s.status === "success" && shown.push({ t: Date.now(), ...s.value! }))) as never);
};
/** Of a code and a row of another version, in one answer: must be none. */
const mixed = (xs: readonly Board[]) => xs.filter((x) => x.rows.some((r) => r.v !== x.code)).length;

const probe = (i: number) => `org:probe-${i}`;
const org = (i: number) => `org:t${i}`;

/** 1: from a tenant's first commit to a subscriber of the table. */
async function q1Fresh() {
  const at: Record<string, number> = {};
  await each(Array.from({ length: LOAD.probes }, (_, i) => i), LOAD.probes, async (i) => {
    await sleep(i * 700);
    const sent = Date.now();
    let colo = "";
    await admin("run", probe(i), { fn: "bench:start", args: { ticks: 0 } }, (c) => (colo = c));
    at[probe(i)] = sent;
    raw.push({ q: "1", shard: probe(i), bucket: partitionOf(probe(i), BUCKETS), t: sent, answered: Date.now(), colo });
  });
  await sleep(WINDOW + 10_000);
  for (const r of raw.filter((x) => x.q === "1")) {
    // `attempts` and `lastError` are of a send that has not worked yet.
    const p = (await inspect(r.shard as string)).projections?.[0];
    Object.assign(r, { shown: shown.find((s) => s.rows.some((x) => x.shard === r.shard))?.t ?? null, attempts: p?.attempts, lastError: p?.lastError });
  }
  const lag = Object.entries(at).map(([shard, sent]) => (shown.find((s) => s.rows.some((r) => r.shard === shard))?.t ?? Infinity) - sent);
  ev.q1 = { probes: lag.length, lagMs: { min: Math.min(...lag), p50: pct(lag, 50), p95: pct(lag, 95), max: Math.max(...lag) } };
  say("q1:", ev.q1);
  check("1", "each tenant's row reaches a subscriber of the table within 10 s of the request that made it", lag.every((l) => l <= 10_000), ev.q1.lagMs);
}

/** Latency of a mutation of `global:main`, as the driver sees it, until `on` says stop. `colos`: where the requests came in. */
async function pings(q: string, on: (n: number) => boolean) {
  const ms: number[] = [];
  const colos = new Set<string>();
  let failed = 0;
  while (on(ms.length + failed)) {
    const [t, at] = [performance.now(), Date.now()];
    let colo = "";
    const ok = await admin("run", MAIN, { fn: "bench:ping", args: {} }, (c) => colos.add((colo = c))).then(() => ms.push(performance.now() - t) > 0, () => (failed++, false));
    raw.push({ q, t: at, ms: Math.round(performance.now() - t), colo, ok });
    await sleep(250);
  }
  return { n: ms.length, failed, colos: [...colos].sort(), p50: Math.round(pct(ms, 50)), p95: Math.round(pct(ms, 95)), max: Math.round(Math.max(...ms)) };
}

/** 2: every tenant changes in every window. */
async function q2Load() {
  const idle = await pings("2 idle", (n) => n < (LOCAL ? 20 : 120));
  const orgs = Array.from({ length: LOAD.orgs }, (_, i) => org(i));
  const at = Date.now() + (LOCAL ? 3_000 : 30_000);
  await each(orgs, 25, (o, i) => run(o, "start", { ticks: LOAD.ticks, at: at + (i % 20) * 100 }));
  if (Date.now() > at) return invalid("q2: the tenants were not ready before the load's start");
  await sleepUntil(at + 2_000);
  // Of three tenants during the load: what a change costs, without a shard's first boot.
  const tenants = async () => (await Promise.all([org(0), org(1), org(2)].map(inspect))).map((x) => ({ commits: x.version as number, rows: x.rows.written as number }));
  const mid = await tenants();
  const [a, t0] = [await inspect(MAIN), Date.now()];
  const end = at + LOAD.ticks * LOAD.everyMs;
  const busy = await pings("2 load", () => Date.now() < end);
  const [b, t1] = [await inspect(MAIN), Date.now()];
  ev.tenants = (await tenants()).map((x, i) => ({ ...x, commitsInLoad: x.commits - mid[i]!.commits, rowsInLoad: x.rows - mid[i]!.rows }));
  const seconds = (t1 - t0) / 1_000;
  // Each page that `global:main` applied is a commit of its own, and so is each ping.
  const commits = b.version - a.version - busy.n;
  ev.q2 = { orgs: orgs.length, changesPerSecond: Math.round((orgs.length * 1_000) / LOAD.everyMs), seconds, idle, busy, main: { commitsPerSecond: commits / seconds, rowsWrittenPerSecond: (b.rows.written - a.rows.written) / seconds, restarted: a.epoch !== b.epoch || b.rows.written < a.rows.written }, noticesInTail: LOCAL ? null : seen(t0, t1, (e) => e.kind === "rpc:projNotice").length, tailEvents: LOCAL ? null : seen(t0, t1).length };
  say("q2:", ev.q2);
  if (idle.n < (LOCAL ? 20 : 100)) return invalid(`q2: ${idle.n} idle pings are too few for a p95`);
  if (String(idle.colos) !== String(busy.colos) || idle.colos.length !== 1) return invalid(`q2: the pings came in at ${idle.colos} before the load and at ${busy.colos} during it, so the two p95 do not compare`);
  if (ev.q2.main.restarted) return invalid("q2: global:main was started again meanwhile, so its counters do not cover the load");
  check("2", `global:main applies at most one page a second for each of the ${BUCKETS} buckets, whatever the number of tenants`, commits / seconds <= BUCKETS, { commitsPerSecond: commits / seconds });
  check("2", "its other work goes on: no ping fails, and their p95 is at most twice the idle one plus 50 ms", busy.failed === 0 && busy.p95 <= 2 * idle.p95 + 50, { idle, busy });
  await converge("2", 1, 30_000);
}

/** 3: a tenant is erased, and `global:main` goes back to before that. */
async function q3Erase() {
  const target = { url: st.url, adminToken: st.adminToken };
  const gone = org(0);
  const mark = LOCAL ? null : await recordBookmark(target, MAIN, "before the erase");
  await sleep(2_000);
  await run(gone, "wipe");
  await sleep(WINDOW + 5_000);
  const done = await indexForget({ target, env: ENV, log: (l) => say(`  forget: ${l}`), known: () => runtimeCatalog(target) }, gone, true);
  const after = await board();
  check("3", "`ember index forget` says that the tenant is gone, and then the table does not have it", done && after.rows.length > 0 && !after.rows.some((r) => r.shard === gone), { done, rows: after.rows.length });
  if (!mark) return say("q3: no point-in-time restore here: the second half is the remote run's");
  const at = Date.now();
  const answers: Array<{ ms: number; rows: number; has: boolean }> = [];
  let [errors, on] = [0, true];
  // From before the restore, so that what is read between the restart at the bookmark and the end of the command is seen too.
  const polling = [0, 1, 2, 3].map(async () => {
    while (on) {
      await board().then((b) => answers.push({ ms: Date.now() - at, rows: b.rows.length, has: b.rows.some((r) => r.shard === gone) }), () => errors++);
      await sleep(20);
    }
  });
  await restoreShard(target, MAIN, mark.bookmark, "r28");
  const returned = Date.now() - at;
  await sleep(60_000);
  on = false;
  await Promise.all(polling);
  raw.push(...answers.map((a) => ({ q: "3", t: at + a.ms, rows: a.rows, has: a.has })));
  const live = shown.filter((s) => s.t >= at).map((s) => ({ ms: s.t - at, has: s.rows.some((r) => r.shard === gone) }));
  // An answer counts from when it arrived: one that was asked for before the command returned may arrive just after it.
  const [before, after60] = [answers.filter((a) => a.ms <= returned), answers.filter((a) => a.ms > returned)];
  const early = [...before, ...live.filter((l) => l.ms <= returned)].filter((x) => x.has).map((x) => x.ms).sort((a, b) => a - b);
  ev.q3 = { returnedAfterMs: returned, errors, answersBefore: before.length, answersAfter: after60.length, withTheTenantBefore: { n: early.length, firstMs: early[0] ?? null, lastMs: early.at(-1) ?? null }, fullAfterMs: after60.find((a) => a.rows === after.rows.length)?.ms ?? null, pushed: live.length };
  say("q3:", ev.q3);
  check("3", "from the return of `ember restore`, for 60 s, no answer and no push has the erased tenant", after60.length > 50 && !after60.some((a) => a.has) && !live.some((l) => l.ms > returned && l.has), { answers: after60.length, pushed: live.filter((l) => l.ms > returned).length });
  await converge("3", 1, 30_000);
}

/** 4: another `version` goes live while tenants change. */
async function q4Version() {
  const busy = Array.from({ length: Math.min(100, LOAD.orgs - 1) }, (_, i) => org(i + 1));
  await each(busy, 25, (o) => run(o, "start", { ticks: LOAD.deployTicks }));
  await sleep(WINDOW);
  const want = (await truth()).rows.length;
  const from = Date.now();
  let on = true;
  const lists: Array<Board & { t: number; complete: boolean }> = [];
  let errors = 0;
  const polling = (async () => {
    while (on) {
      await list().then((l) => lists.push({ t: Date.now() - from, ...l }), () => errors++);
      await sleep(1_000);
    }
  })();
  writeProject(2);
  if (session) await session.reload("code");
  else await doDeploy("version 2 of the projection");
  const deployed = Date.now();
  await sleepUntil(Math.max(deployed + 10_000, from + LOAD.deployTicks * LOAD.everyMs + WINDOW + 5_000));
  on = false;
  await polling;
  raw.push(...lists.map((l) => ({ q: "4", t: from + l.t, code: l.code, rows: l.rows.length, complete: l.complete })));
  const pushed = shown.filter((s) => s.t >= from);
  const early = lists.filter((l) => l.complete && l.rows.length !== want);
  ev.q4 = { deployMs: deployed - from, lists: lists.length, errors, incomplete: lists.filter((l) => !l.complete).length, codes: [...new Set(lists.map((l) => l.code))], pushed: pushed.length, pushedCodes: [...new Set(pushed.map((p) => p.code))], fewestRowsPushed: Math.min(...pushed.map((p) => p.rows.length)) };
  say("q4:", ev.q4);
  check("4", "no answer and no push has a row of another version than the code that gave it", mixed(lists) === 0 && mixed(pushed) === 0 && ev.q4.codes.includes(2) && ev.q4.pushedCodes.includes(2), ev.q4);
  check("4", "no list that says complete lacks a tenant", early.length === 0, early.slice(0, 3).map((l) => ({ t: l.t, code: l.code, rows: l.rows.length })));
  await converge("4", 2, 30_000);
}

/** 5: nothing changes, nothing is called. */
async function q5Idle() {
  await sleep(LOCAL ? 5_000 : 75_000);
  const [a, from] = [await inspect(MAIN), Date.now()];
  await sleep(LOCAL ? 10_000 : 300_000);
  const [b, to] = [await inspect(MAIN), Date.now()];
  await sleep(3_000);
  const calls = seen(from, to, (e) => /^rpc:proj/.test(e.kind)).length;
  ev.q5 = { seconds: (to - from) / 1_000, commits: b.version - a.version, projectionCallsInTail: LOCAL ? null : calls, tailAliveAfter: LOCAL ? null : seen(to - 1_000, Date.now()).length };
  say("q5:", ev.q5);
  if (!LOCAL && !ev.q5.tailAliveAfter) return invalid("q5: the tail showed nothing after the quiet time, so an empty one proves nothing");
  check("5", `in ${ev.q5.seconds} s without a change global:main commits nothing, and no call of a projection is made`, b.version === a.version && calls === 0, ev.q5);
}

// ------------------------------------------------------------------ Cloudflare

let cf: CfClient;
let token = "";
async function connect() {
  token = resolveToken();
  const accounts = (await (await fetch("https://api.cloudflare.com/client/v4/accounts", { headers: { authorization: `Bearer ${token}` } })).json()) as any;
  const mine = (accounts.result ?? []).filter((a: any) => ACCOUNT_NAME.test(a.name));
  if (mine.length !== 1) throw new Error("the FreeCorps account was not found for this login (or is ambiguous): nothing was done");
  account = mine[0].id;
  cf = new CfClient({ accountId: account, token });
  subdomain = ((await cf.request<{ subdomain?: string }>("GET", "/workers/subdomain")).result?.subdomain ?? "") as string;
}

/** Names of the account's resources that start with `prefix`; a listing that fails throws. */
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
  return {
    workers: (await cf.call<Array<{ id: string }>>("GET", "/workers/scripts")).map((s) => s.id).filter(is),
    queues: queues.filter((q) => is(q.queue_name)),
    buckets: (buckets.result?.buckets ?? []).map((b: any) => b.name as string).filter(is) as string[],
    d1: d1.filter((d) => is(d.name)),
    namespaces: ns.filter((n) => is(n.script) || is(n.name)),
  };
}
const names = (l: Awaited<ReturnType<typeof listed>>) => ({ workers: l.workers, queues: l.queues.map((q) => q.queue_name), buckets: l.buckets, d1: l.d1.map((d) => d.name), namespaces: l.namespaces.map((n) => `${n.script}/${n.class ?? n.name}`) });

async function doDeploy(message: string) {
  const lines: string[] = [];
  const r = await deploy(loadProject(ROOT), { env: ENV, adminToken: st.adminToken, registryName: REGISTRY, token, wait: { timeoutMs: 180_000 }, message, log: (l) => (lines.push(l), say(`  deploy: ${l}`)) });
  (ev.deploys ??= []).push({ message, log: lines });
  if (r.url) st.url = r.url;
  return r;
}

async function teardown(): Promise<boolean> {
  await connect();
  const before = await listed(OURS);
  say("teardown: before", names(before));
  if (existsSync(join(ROOT, "ember.json")) && before.workers.length) await destroy(loadProject(ROOT), { env: ENV, yes: true, token, registryName: REGISTRY, log: (l) => say(`  destroy: ${l}`) }).catch((e: Error) => say(`  destroy failed: ${e.message}`));
  // What is left of this run, by its own prefix: the registry (which `destroy` keeps), or everything if it failed.
  const left = await listed(OURS);
  for (const w of left.workers) {
    for (const q of left.queues) for (const c of (await cf.request<any[]>("GET", `/queues/${q.queue_id}/consumers`)).result ?? []) if ((c.script ?? c.script_name) === w) await cf.request("DELETE", `/queues/${q.queue_id}/consumers/${c.consumer_id}`);
    await cf.request("DELETE", `/workers/scripts/${w}?force=true`);
  }
  for (const q of left.queues) await cf.request("DELETE", `/queues/${q.queue_id}`);
  for (const b of left.buckets) await cf.request("DELETE", `/r2/buckets/${b}`);
  for (const d of left.d1) await cf.request("DELETE", `/d1/database/${d.uuid}`);
  await sleep(5_000);
  const after = names(await listed(OURS));
  const gone = Object.values(after).every((x) => x.length === 0);
  ev.teardown = { at: new Date().toISOString(), before: names(before), after, gone };
  say(gone ? `teardown verified by listing: no ${OURS}* resource is left` : "TEARDOWN INCOMPLETE", after);
  if (gone) {
    rmSync(STATE, { force: true });
    rmSync(ROOT, { recursive: true, force: true });
  }
  flush();
  return gone;
}

/** Rows written, as Cloudflare counted them (its analytics lag some minutes). */
async function billedRows() {
  const ids = (await listed(OURS)).namespaces.map((n) => n.id);
  const r = await fetch("https://api.cloudflare.com/client/v4/graphql", { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ query: "query($a:String!,$s:Time!,$e:Time!,$n:[String!]){viewer{accounts(filter:{accountTag:$a}){durableObjectsPeriodicGroups(limit:1000,filter:{datetimeMinute_geq:$s,datetimeMinute_leq:$e,namespaceId_in:$n}){sum{rowsRead rowsWritten}}}}}", variables: { a: account, s: new Date(st.startedAt - 60_000).toISOString(), e: new Date().toISOString(), n: ids } }) });
  const groups = ((await r.json()) as any).data?.viewer?.accounts?.[0]?.durableObjectsPeriodicGroups as any[] | undefined;
  return groups ? { rowsWritten: groups.reduce((a, g) => a + g.sum.rowsWritten, 0), rowsRead: groups.reduce((a, g) => a + g.sum.rowsRead, 0) } : null;
}

// ------------------------------------------------------------------ main

async function questions() {
  watch();
  await sleep(2_000);
  await q1Fresh();
  await q2Load();
  await q3Erase();
  await q4Version();
  await q5Idle();
  client.close();
}
const passed = () => (ev.checks as Check[]).every((c) => c.ok) && ev.invalid.length === 0;

if (LOCAL) {
  process.env.EMBER_ADMIN_TOKEN = st.adminToken;
  writeProject(1);
  session = await dev(loadProject(ROOT), { port: 0, persist: false, log: (l) => say(`  dev: ${l}`) });
  st.url = session.url.origin;
  try {
    await questions();
  } catch (e) {
    invalid(`${(e as Error).stack ?? e}`);
  } finally {
    await session.close();
    rmSync(ROOT, { recursive: true, force: true });
    flush();
  }
  say(passed() ? "local: every check passed" : "local: FAILED");
  process.exit(passed() ? 0 : 1);
}

// The remote deploy's dry run: it reads the account and creates nothing.
if (MODE === "plan") {
  await connect();
  writeProject(1);
  try {
    const r = await deploy(loadProject(ROOT), { env: ENV, adminToken: st.adminToken, registryName: REGISTRY, token, dryRun: true, log: (l) => say(`  deploy: ${l}`) });
    say("the deploy's dry run went through:", { bindings: r.plan.metadata.bindings.length, resourcesOfThisRun: names(await listed(OURS)) });
  } finally {
    rmSync(ROOT, { recursive: true, force: true });
  }
  process.exit(0);
}
if (MODE === "destroy") process.exit((await teardown()) ? 0 : 1);

// remote
const onSignal = () => {
  say("stopped by a signal: tearing down");
  void teardown().finally(() => process.exit(1));
};
process.once("SIGINT", onSignal);
process.once("SIGTERM", onSignal);
let clean = false;
try {
  await connect();
  const found = names(await listed("ember-bench-proj-"));
  if (Object.values(found).flat().length) throw new Error(`ember-bench-proj-* resources already exist, and this run did not create them: ${JSON.stringify(found)}`);
  mkdirSync(TMP, { recursive: true });
  writeFileSync(STATE, JSON.stringify(st), { mode: 0o600 });
  writeProject(1);
  await doDeploy("version 1 of the projection");
  ev.inventory = names(await listed(OURS));
  say("inventory after the first deploy, before any load:", ev.inventory);
  flush();
  await startTail();
  await questions();
  // Cloudflare's own count lags some minutes: it is read each minute until it stops moving.
  await sleep(180_000);
  const count = await settledCount(billedRows, (r) => r.rowsWritten, () => sleep(60_000));
  ev.billed = { ...count.last, settled: count.settled, highest: count.highest, reads: count.reads, ceiling: 900_000 };
  say("rows as Cloudflare counted them:", ev.billed);
} catch (e) {
  invalid(`${(e as Error).stack ?? e}`);
} finally {
  stopTail();
  await Promise.race([tailing.catch(() => {}), sleep(5_000)]);
  ev.tail = Object.fromEntries([...new Set(tail.map((e) => `${e.entrypoint} ${e.kind} ${e.outcome}`))].sort().map((k) => [k, tail.filter((e) => `${e.entrypoint} ${e.kind} ${e.outcome}` === k).length]));
  flush();
  clean = await teardown();
}
say(passed() ? "remote: every check passed" : "remote: NOT every check passed (or the run is invalid)");
flush();
process.exit(passed() && clean ? 0 : 1);
