// R21 (#247 slice 6): due indexes as shipped. A small Ember app, deployed with the CLI's own `deploy`, on this branch's
// runtime. The questions, the pass rules, the row count and the cleanup inventory are in ../due-shipped-r21.md (written
// before the run).
//
//   bun --conditions=@freecorps/ember-source run docs/spikes/remote/scripts/due-shipped.ts local    # `ember dev`
//   bun --conditions=@freecorps/ember-source run docs/spikes/remote/scripts/due-shipped.ts remote   # FreeCorps account
//   ... due-shipped.ts idle      # >= 2 h after `remote`: the idle shard's alarm, the billed rows, then the teardown
//   ... due-shipped.ts destroy   # the teardown alone (idempotent)
//
// `remote` keeps the deployment for `idle` only when every check passed; otherwise, or on an error or a signal, it tears
// down before it exits. The run's name and admin token are in packages/cli/.tmp (gitignored, 0600) until the teardown.
// `local` cannot kill an isolate by a limit: the killers throw there, which checks the driver, not the platform.
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadProject } from "../../../../packages/cli/src/config.ts";
import { CfClient, resolveToken } from "../../../../packages/cli/src/deploy/cf.ts";
import { deploy } from "../../../../packages/cli/src/deploy/index.ts";
import { destroy } from "../../../../packages/cli/src/destroy.ts";
import { dev, type DevSession } from "../../../../packages/cli/src/dev.ts";
import { init } from "../../../../packages/cli/src/init.ts";
import { streamLogs, type TailEvent } from "../../../../packages/cli/src/logs.ts";

const MODE = process.argv[2] ?? "";
if (!["local", "remote", "idle", "destroy"].includes(MODE)) throw new Error("usage: due-shipped.ts local|remote|idle|destroy");
const LOCAL = MODE === "local";
const TMP = join(import.meta.dir, "../../../../packages/cli/.tmp");
const STATE = join(TMP, "ember-bench-due-state.json");
const EVIDENCE = join(import.meta.dir, "../evidence");
const EV_FILE = join(EVIDENCE, `due-shipped-r21${LOCAL ? "-local" : ""}.json`);
const LOG_FILE = join(EVIDENCE, `due-shipped-r21${LOCAL ? "-local" : ""}-log.txt`);
const ACCOUNT_NAME = /freecorps/i;

type State = { id: string; adminToken: string; url: string; startedAt: number; emptyAt?: number };
let st: State;
if (MODE === "local" || MODE === "remote") {
  if (MODE === "remote" && existsSync(STATE)) throw new Error("an earlier run was not torn down: run `due-shipped.ts destroy` first");
  st = { id: randomBytes(3).toString("hex"), adminToken: randomBytes(24).toString("base64url"), url: "", startedAt: Date.now() };
} else {
  if (!existsSync(STATE)) throw new Error("no run to continue");
  st = JSON.parse(readFileSync(STATE, "utf8")) as State;
}
const PROJECT = `bench-due-${st.id}`;
const ENV = "run";
const WORKER = `ember-${PROJECT}-${ENV}`;
const REGISTRY = `ember-${PROJECT}-registry`;
const OURS = `ember-${PROJECT}-`;
const ROOT = join(TMP, `ember-${PROJECT}`);
if (!/^ember-bench-due-[0-9a-f]{6}-/.test(OURS)) throw new Error("not an ember-bench-due-* name");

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
const old = MODE === "idle" || MODE === "destroy";
const logLines: string[] = old && existsSync(LOG_FILE) ? readFileSync(LOG_FILE, "utf8").split("\n").filter(Boolean) : [];
const say = (...xs: unknown[]) => {
  const line = redact(`[${new Date().toISOString()}] ${xs.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(" ")}`);
  logLines.push(line);
  console.log(line);
};
type Check = { q: string; rule: string; ok: boolean; got: unknown };
const ev: Record<string, any> = old && existsSync(EV_FILE) ? JSON.parse(readFileSync(EV_FILE, "utf8")) : { mode: MODE, startedAt: new Date(st.startedAt).toISOString(), worker: WORKER, checks: [] as Check[], invalid: [] as string[] };
const flush = () => {
  mkdirSync(EVIDENCE, { recursive: true });
  writeFileSync(EV_FILE, redact(JSON.stringify(ev, null, 1)) + "\n");
  writeFileSync(LOG_FILE, logLines.join("\n") + "\n");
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

const schema = (late: boolean) => `import { defineSchema, defineShard, defineTable, v } from "@freecorps/ember-server";
import { internal } from "./_generated/api";

const at = v.union(v.number(), v.null());
// Placed in eastern North America whatever the first caller's location, as R20's objects were.
export default defineSchema({
  shards: { org: defineShard({ key: v.string(), locationHint: "enam" }) },
  tables: {
    drain: defineTable({ at, deliveries: v.number() }).index("by_at", ["at"]).due("at", internal.bench.drain, { batch: 100 }),
    stubborn: defineTable({ at }).index("by_at", ["at"]).due("at", internal.bench.leave),
    // Declared before \`killers\`: in a turn with both, its batch commits first, and the kill takes it back.
    bystander: defineTable({ at, leave: v.boolean() }).index("by_at", ["at"]).due("at", internal.bench.stand, { batch: 10, maxAttempts: 2 }),
    killers: defineTable({ at, how: v.string() }).index("by_at", ["at"]).due("at", internal.bench.kill, { batch: 4, maxAttempts: 2 }),
    leased: defineTable({ at, doneAt: v.optional(v.number()) }).index("by_at", ["at"]).due("at", internal.bench.lease),
    ticks: defineTable({ at, left: v.number() }).index("by_at", ["at"]).due("at", internal.bench.tick),
    late: defineTable({ at, doneAt: v.optional(v.number()) }).index("by_at", ["at"])${late ? '.due("at", internal.bench.lateDue)' : ""},
    calls: defineTable({ fn: v.string(), ids: v.array(v.string()), n: v.number(), now: v.number() }),
  },
});
`;
const APP = `import { v } from "@freecorps/ember-server";
import { internal } from "./_generated/api";
import { dueArgs, internalAction, internalMutation, internalQuery, type MutationCtx } from "./_generated/server";

/** One row per delivery that committed. \`ids\`: only for the small tables. */
const called = (ctx: MutationCtx, fn: string, ids: readonly string[], now: number, keep = true) => void ctx.db.insert("calls", { fn, ids: keep ? [...ids] : [], n: ids.length, now });

export const drain = internalMutation({ args: dueArgs("drain"), handler: (ctx, { ids, now }) => {
  for (const id of ids) ctx.db.patch(id, { at: null, deliveries: ctx.db.get(id)!.deliveries + 1 });
  called(ctx, "drain", ids, now, false);
} });
export const leave = internalMutation({ args: dueArgs("stubborn"), handler: (ctx, { ids, now }) => called(ctx, "leave", ids, now) });
export const stand = internalMutation({ args: dueArgs("bystander"), handler: (ctx, { ids, now }) => {
  for (const id of ids) if (!ctx.db.get(id)!.leave) ctx.db.patch(id, { at: null });
  called(ctx, "stand", ids, now);
} });
export const kill = internalMutation({ args: dueArgs("killers"), handler: (ctx, { ids, now }) => {
  for (const id of ids) {
    const { how } = ctx.db.get(id)!;
    if (how === "throw") throw new Error("the local stand-in for a kill");
    if (how === "cpu") for (let x = 0; ; ) x = (x + 1) | 0;
    if (how === "mem") for (const keep: Float64Array[] = []; ; ) keep.push(new Float64Array(1 << 20).fill(keep.length));
    ctx.db.patch(id, { at: null });
  }
  called(ctx, "kill", ids, now);
} });
export const lease = internalMutation({ args: dueArgs("leased"), handler: (ctx, { ids, now }) => {
  called(ctx, "lease", ids, now);
  return { leaseJob: ctx.scheduler.runAfter(0, internal.bench.slow, { ids, ms: ${LOCAL ? 5_000 : 30_000} }) };
} });
export const slow = internalAction({ args: { ids: v.array(v.id("leased")), ms: v.number() }, handler: async (ctx, { ids, ms }) => {
  await new Promise((r) => setTimeout(r, ms));
  await ctx.runMutation(internal.bench.finish, { ids });
} });
export const finish = internalMutation({ args: { ids: v.array(v.id("leased")) }, handler: (ctx, { ids }) => {
  for (const id of ids) ctx.db.patch(id, { at: null, doneAt: ctx.now });
} });
export const tick = internalMutation({ args: dueArgs("ticks"), handler: (ctx, { ids, now }) => {
  for (const id of ids) {
    const { left } = ctx.db.get(id)!;
    ctx.db.patch(id, { at: left > 1 ? now + ${LOCAL ? 200 : 1_000} : null, left: left - 1 });
  }
  called(ctx, "tick", ids, now);
} });
export const lateDue = internalMutation({ args: v.object({ ids: v.array(v.id("late")), now: v.number() }).fields, handler: (ctx, { ids, now }) => {
  for (const id of ids) ctx.db.patch(id, { at: null, doneAt: now });
} });

// The driver's own.
export const fill = internalMutation({ args: { n: v.number(), at: v.number() }, handler: (ctx, { n, at }) => {
  for (let i = 0; i < n; i++) ctx.db.insert("drain", { at, deliveries: 0 });
} });
export const drained = internalQuery({ args: { cursor: v.union(v.string(), v.null()) }, handler: (ctx, { cursor }) => {
  const p = ctx.db.query("drain").paginate({ cursor, numItems: 1000 });
  return { n: p.page.length, once: p.page.filter((r) => r.deliveries === 1 && r.at === null).length, cursor: p.isDone ? null : p.continueCursor };
} });
export const put = internalMutation({ args: { stubborn: v.optional(v.number()), kill: v.optional(v.object({ at: v.number(), how: v.string() })), lease: v.optional(v.object({ at: v.number(), ticks: v.number() })), late: v.optional(v.array(at())) }, handler: (ctx, a) => {
  if (a.stubborn !== undefined) ctx.db.insert("stubborn", { at: a.stubborn });
  if (a.kill) {
    for (const leave of [false, true]) ctx.db.insert("bystander", { at: a.kill.at, leave });
    for (const how of ["none", "none", a.kill.how, "none"]) ctx.db.insert("killers", { at: a.kill.at, how });
  }
  if (a.lease) {
    ctx.db.insert("leased", { at: a.lease.at });
    ctx.db.insert("ticks", { at: a.lease.at, left: a.lease.ticks });
  }
  for (const x of a.late ?? []) ctx.db.insert("late", { at: x });
} });
function at() {
  return v.union(v.number(), v.null());
}
export const rows = internalQuery({ args: { table: v.union(v.literal("stubborn"), v.literal("bystander"), v.literal("killers"), v.literal("leased"), v.literal("ticks"), v.literal("late"), v.literal("calls")) }, handler: (ctx, { table }) => ctx.db.query(table).collect() as unknown[] });
`;

function writeProject(late: boolean) {
  if (!existsSync(join(ROOT, "ember.json"))) {
    mkdirSync(ROOT, { recursive: true });
    init({ dir: ROOT, project: PROJECT });
    for (const f of ["ember/messages.ts", "ember/crons.ts", "ember/errors.ts"]) rmSync(join(ROOT, f), { force: true });
    const cfg = JSON.parse(readFileSync(join(ROOT, "ember.json"), "utf8"));
    if (account) cfg.account = account;
    // The queue: an action job that runs in the shard would hold its alarm, and no other turn could show the lease.
    cfg.resources = { actions: true };
    cfg.metrics = { enabled: false };
    cfg.dashboard = false;
    cfg.limits = { cpuMs: 1000 };
    cfg.environments = { [ENV]: { vars: { EMBER_TRACE: "1" } } };
    writeFileSync(join(ROOT, "ember.json"), JSON.stringify(cfg, null, 2) + "\n");
  }
  writeFileSync(join(ROOT, "ember/schema.ts"), schema(late));
  writeFileSync(join(ROOT, "ember/bench.ts"), late ? APP.replace('args: v.object({ ids: v.array(v.id("late")), now: v.number() }).fields', 'args: dueArgs("late")') : APP);
}

// ------------------------------------------------------------------ transport

let session: DevSession | null = null;
/** Every request the driver sends to the app, so a window without any can be shown. */
const sent: Array<{ at: number; shard: string; what: string }> = [];
async function admin(path: string, shard: string, body?: unknown): Promise<any> {
  sent.push({ at: Date.now(), shard, what: path });
  const url = new URL(`/api/_ember/${path}`, st.url);
  if (!body) url.searchParams.set("shard", shard);
  const res = await fetch(url, { method: body ? "POST" : "GET", headers: { authorization: `Bearer ${st.adminToken}`, "content-type": "application/json" }, ...(body ? { body: JSON.stringify({ ...body, shard }) } : {}), signal: AbortSignal.timeout(60_000) });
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
const run = async (shard: string, fn: string, args: unknown = {}) => (await admin("run", shard, { fn: `bench:${fn}`, args })).value;
const table = (shard: string, name: string): Promise<any[]> => run(shard, "rows", { table: name });
const dueOf = async (shard: string, name: string) => ((await admin("due", shard)).value as any[]).find((d) => d.table === name);
const parkedOf = async (shard: string, name: string) => (await admin(`due/parked?table=${name}&index=by_at`, shard)).value.rows as any[];
const inspect = async (shard: string) => (await admin("inspect", shard)).shard as any;
/**
 * The shard's stored alarm and the times the rest of the runtime wants it at: the hourly tick, and what a shard of a
 * bucketed environment owes the catalog (one report within an hour of a new schema, a re-registration).
 */
async function alarmOf(shard: string) {
  const { rows } = (await admin("sql", shard, { sql: "SELECT k, v FROM _ember_rt_meta WHERE k IN ('next_maint', 'dir_report_due', 'dir_report_at', 'dir_rereg_at')" })).value;
  const m = Object.fromEntries((rows as unknown[]).map((x) => (Array.isArray(x) ? [x[0], x[1]] : [(x as any).k, (x as any).v]))) as Record<string, string>;
  const others = { hourly: m.next_maint, report: m.dir_report_due === undefined ? undefined : m.dir_report_at, reregister: m.dir_rereg_at };
  return { alarm: (await inspect(shard)).alarm as number | null, others: Object.fromEntries(Object.entries(others).flatMap(([k, v]) => (v === undefined ? [] : [[k, Number(v)]]))) as Record<string, number> };
}
/** Rows written per shard since its object started, read while it is still the one that wrote them. */
const written: Record<string, number> = {};
const countRows = async (shard: string) => void (written[shard] = (await inspect(shard)).rows.written);

// ------------------------------------------------------------------ the tail (remote only)

type Seen = { t: number; entrypoint: string; outcome: string; kind: string; scheduledTime?: number; exec: Array<{ shard: string; fn: string; kind: string; status: string }> };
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
        const exec = (e.logs ?? []).flatMap((l) => (typeof l.message[0] === "string" && l.message[0].startsWith("ember:exec ") ? [JSON.parse(l.message[0].slice(11))] : [])).map((x: any) => ({ shard: x.shard, fn: x.fn, kind: x.kind, status: x.status }));
        const kind = e.event?.scheduledTime !== undefined ? "alarm" : e.event?.queue ? "queue" : e.event?.request ? "fetch" : e.event && "rpcMethod" in e.event ? "rpc" : "other";
        tail.push({ t: e.eventTimestamp ?? Date.now(), entrypoint: e.entrypoint ?? "", outcome: e.outcome ?? "", kind, ...(e.event?.scheduledTime !== undefined ? { scheduledTime: Number(new Date(e.event.scheduledTime)) } : {}), exec });
      },
    }).catch(failed);
  });
}
const seen = (from: number, to: number, f: (e: Seen) => boolean = () => true) => tail.filter((e) => e.t >= from && e.t <= to && f(e));
const isAlarm = (e: Seen) => e.kind === "alarm" && e.entrypoint === "Shard";

// ------------------------------------------------------------------ the questions

/** 5, first half: rows due from the start in a shard whose version has no binding for them, and a shard with none due. */
async function seedIdle() {
  const now = Date.now();
  await run("org:late", "put", { late: [now, now + 1, now + 2, now + 3, now + 4] });
  await run("org:empty", "put", { late: [null] });
  st.emptyAt = Date.now();
}

async function q1Drain() {
  const N = 10_000;
  const shard = "org:drain";
  const lead = LOCAL ? 8_000 : 60_000;
  const at = Date.now() + lead;
  for (let i = 0; i < N; i += 500) await run(shard, "fill", { n: 500, at });
  const loaded = Date.now();
  say(`q1: ${N} rows due at once in ${at - loaded} ms`);
  if (loaded > at - 2_000) return invalid("q1: the rows were not loaded 2 s before their due time");
  // Nothing is sent until well after a drain of the expected length: every turn after the first is the alarm's own.
  await sleepUntil(at + (LOCAL ? 4_000 : 45_000));
  const quiet = sent.filter((s) => s.shard === shard && s.at > at - 2_000).length;
  if (LOCAL) await countRows(shard);
  let batches: any[] = [];
  for (const end = at + 180_000; ; await sleep(5_000)) {
    batches = (await table(shard, "calls")).filter((c) => c.fn === "drain");
    if (batches.reduce((a, c) => a + c.n, 0) >= N || Date.now() > end) break;
  }
  let n = 0;
  let once = 0;
  for (let cursor: string | null = null; ; ) {
    const p = await run(shard, "drained", { cursor });
    n += p.n;
    once += p.once;
    if ((cursor = p.cursor) === null) break;
  }
  const nows = batches.map((c) => c.now as number);
  const gaps = nows.slice(1).map((x, i) => x - nows[i]!).sort((a, b) => a - b);
  const pct = (p: number) => gaps[Math.ceil((p / 100) * gaps.length) - 1];
  const wall = nows.at(-1)! - at;
  const d = await dueOf(shard, "drain");
  const alarms = seen(at - 1_000, nows.at(-1)! + 1_000, isAlarm).length;
  ev.q1 = { rows: N, firstBatchAfterDueMs: nows[0]! - at, wallMs: wall, gapMs: { p50: pct(50), p95: pct(95), max: gaps.at(-1) }, tailShardAlarms: LOCAL ? null : alarms, due: d };
  say("q1:", ev.q1);
  check("1", `every one of ${N} rows delivered exactly once, none left due`, n === N && once === N, { rows: n, once });
  check("1", `${N / 100} batches of 100`, batches.length === N / 100 && batches.every((c) => c.n === 100), { batches: batches.length });
  check("1", "one batch per turn, the alarm re-armed between: every batch has its own clock, and the driver sent nothing", quiet === 0 && new Set(nows).size === nows.length, { distinct: new Set(nows).size, requests: quiet });
  check("1", "nothing is left retrying, parked or due", d.retrying === 0 && d.parked === 0 && d.dueNow === 0 && d.next === null, { retrying: d.retrying, parked: d.parked, dueNow: d.dueNow, next: d.next });
}

async function q3Kill(how: "cpu" | "mem" | "throw") {
  const shard = `org:${how}`;
  const at = Date.now() + (LOCAL ? 1_500 : 10_000);
  await run(shard, "put", { kill: { at, how } });
  // Requests would wake the shard after a crash: the fallback alarm is what must.
  await sleepUntil(at + (LOCAL ? 5_000 : 100_000));
  if (LOCAL) await countRows(shard);
  // Not settled yet (a backoff still running) is not a result: up to two more minutes, noted.
  let extra = 0;
  for (; extra < 2 && ((await admin("due", shard)).value as any[]).some((d) => d.next !== null); extra++) await sleep(60_000);
  const end = Date.now();
  const calls = await table(shard, "calls");
  const killers = await table(shard, "killers");
  const by = await table(shard, "bystander");
  const parkedKillers = await parkedOf(shard, "killers");
  const parkedBy = await parkedOf(shard, "bystander");
  const deaths = seen(at - 1_000, end, (e) => e.kind === "alarm" && e.outcome !== "ok");
  const killer = killers.find((k) => k.how === how)!;
  const others = killers.filter((k) => k.how !== how);
  const times = (fn: string, id: string) => calls.filter((c) => c.fn === fn && c.ids.includes(id)).length;
  const [quick, slow] = [by.find((b) => !b.leave)!, by.find((b) => b.leave)!];
  ev[`q3_${how}`] = { extraMinutes: extra, calls: calls.map((c) => ({ fn: c.fn, n: c.n, afterDueMs: c.now - at })), parkedKillers, parkedBy, deaths: deaths.map((e) => ({ afterDueMs: e.t - at, outcome: e.outcome, entrypoint: e.entrypoint })), due: (await admin("due", shard)).value.filter((d: any) => ["killers", "bystander"].includes(d.table)) };
  say(`q3 ${how}:`, ev[`q3_${how}`]);
  const q = `3 (${how})`;
  if (!LOCAL) {
    const want = how === "cpu" ? "exceededCpu" : "exceededMemory";
    // R20 got no reason from the platform for a memory kill: then the cause is inferred, and the results say so.
    const named = deaths.length > 0 && deaths.every((e) => e.outcome === want);
    ev[`q3_${how}`].cause = named ? `named by the platform: ${want}` : `inferred: ${JSON.stringify(deaths.map((e) => e.outcome))}`;
    check(q, how === "cpu" ? "the platform reports every failed alarm as exceededCpu" : "the platform reports failed alarms, none of them as a CPU kill or an exception", how === "cpu" ? named : deaths.length > 0 && deaths.every((e) => !["exceededCpu", "exception"].includes(e.outcome)), deaths.map((e) => e.outcome));
  }
  check(q, "the killer parks after 2 charged attempts, with the crash as its error", parkedKillers.length === 1 && parkedKillers[0].id === killer._id && parkedKillers[0].attempts === 2 && (LOCAL || /^crashed: /.test(parkedKillers[0].lastError)), parkedKillers);
  check(q, "the three other rows of its batch are delivered once", others.length === 3 && others.every((o) => o.at === null && times("kill", o._id) === 1), others.map((o) => times("kill", o._id)));
  check(q, "the other binding: its healthy row is delivered once and does not park", quick.at === null && times("stand", quick._id) === 1 && !parkedBy.some((p) => p.id === quick._id), { delivered: times("stand", quick._id) });
  check(q, "the other binding: no crash is charged (a row always left due parks after exactly 2 committed deliveries)", times("stand", slow._id) === 2 && parkedBy.length === 1 && parkedBy[0].attempts === 2 && parkedBy[0].lastError === "left due", { delivered: times("stand", slow._id), parkedBy });
}

async function q4Lease() {
  const shard = "org:lease";
  const at = Date.now() + (LOCAL ? 1_000 : 5_000);
  await run(shard, "put", { lease: { at, ticks: LOCAL ? 40 : 45 } });
  await sleepUntil(at + (LOCAL ? 2_500 : 15_000));
  const mid = await dueOf(shard, "leased");
  await sleepUntil(at + (LOCAL ? 14_000 : 60_000));
  if (LOCAL) await countRows(shard);
  const calls = await table(shard, "calls");
  const [row] = await table(shard, "leased");
  const after = await dueOf(shard, "leased");
  const leases = calls.filter((c) => c.fn === "lease");
  const between = calls.filter((c) => c.fn === "tick" && c.now > leases[0]?.now && c.now < (row.doneAt ?? 0)).length;
  ev.q4 = { leaseMs: (row.doneAt ?? NaN) - leases[0]?.now, deliveries: leases.length, otherTurnsMeanwhile: between, mid, after };
  say("q4:", ev.q4);
  // `ember dev` has no queue: the action runs inside the shard's alarm, which then has no other turn to show.
  check("4", LOCAL ? "the row is delivered once" : "the row is delivered once, although its job runs through at least 10 other turns", leases.length === 1 && (LOCAL || between >= 10) && ev.q4.leaseMs >= (LOCAL ? 5_000 : 30_000), { deliveries: leases.length, otherTurns: between, leaseMs: ev.q4.leaseMs });
  check("4", "it is leased meanwhile, and has no entry after", mid.leased === 1 && mid.next === null && after.leased === 0 && after.retrying === 0 && after.parked === 0 && row.at === null, { mid: mid.leased, after: after.leased });
}

async function q2Park() {
  const shard = "org:park";
  const at = Date.now() + 2_000;
  await run(shard, "put", { stubborn: at });
  await sleepUntil(at + 40_000);
  const first = await parkedOf(shard, "stubborn");
  if (LOCAL) await countRows(shard);
  const QUIET = LOCAL ? 5_000 : 300_000;
  let a = await alarmOf(shard);
  // The window must not hold the shard's own hourly tick or catalog report: it starts after one that is close.
  while (a.alarm !== null && a.alarm < Date.now() + QUIET + 30_000) {
    say("q2: another subsystem's alarm is close; the window starts after it", a);
    await sleepUntil(a.alarm + 15_000);
    a = await alarmOf(shard);
  }
  const from = Date.now();
  say(`q2: parked ${first.length}; quiet from here`, a);
  await sleepUntil(from + QUIET);
  const to = Date.now();
  const calls = (await table(shard, "calls")).filter((c) => c.fn === "leave");
  const b = await alarmOf(shard);
  await sleep(3_000);
  const alarms = seen(from + 1_000, to - 1_000, isAlarm);
  const alive = seen(to - 1_000, Date.now()).length;
  const d = await dueOf(shard, "stubborn");
  ev.q2 = { deliveriesAfterDueMs: calls.map((c) => c.now - at), parked: first, before: a, after: b, quietMs: to - from, requestsInQuiet: sent.filter((s) => s.at > from && s.at < to).length, alarmsOfAnyShardInQuiet: LOCAL ? null : alarms.map((e) => ({ scheduledTime: e.scheduledTime, exec: e.exec.length })), tailEventsAfterQuiet: LOCAL ? null : alive, due: d };
  say("q2:", ev.q2);
  check("2", "the row is delivered 5 times (the default maxAttempts), then parks", calls.length === 5 && first.length === 1 && first[0].attempts === 5 && first[0].lastError === "left due", { deliveries: calls.length, attempts: first[0]?.attempts });
  if (!LOCAL && !alive) return invalid("q2: the tail showed nothing after the quiet window, so an empty window proves nothing");
  // An alarm that had fired would be spent: the same stored time, still ahead, is a shard that did not wake.
  const same = a.alarm === b.alarm && (b.alarm === null || (b.alarm > to && Object.values(b.others).includes(b.alarm)));
  check("2", `nothing fires in the ${QUIET / 1000} s after: no due time, the stored alarm unchanged and another subsystem's, no function run by any alarm`, d.next === null && same && alarms.every((e) => e.exec.length === 0), { next: d.next, alarm: b, alarmsOfAnyShard: alarms.length });
}

/** 5, second half: the version that adds the binding, through the CLI's deploy and its arm walk. */
async function q5Arm() {
  writeProject(true);
  const from = Date.now();
  let report: any = null;
  if (session) await session.reload("code");
  else report = (await doDeploy("v2: adds late.by_at's .due()")).dueArm;
  const deployed = Date.now();
  await sleep(LOCAL ? 2_000 : 20_000);
  const touched = sent.filter((s) => s.shard === "org:late" && s.at >= from).length;
  const read = Date.now();
  const late = await table("org:late", "late");
  const empty = await alarmOf("org:empty");
  const emptyDue = (await admin("due", "org:empty")).value as any[];
  ev.q5 = { deployMs: deployed - from, report, lateDoneAfterDeployStartMs: late.map((r) => (r.doneAt ?? NaN) - from), empty };
  st.emptyAt = read;
  say("q5:", ev.q5);
  if (!LOCAL) check("5", "the deploy's arm walk reached every shard (the run's 7), and none failed", report?.report?.failed?.length === 0 && report.report.stopped === undefined && report.report.shards >= 7, report);
  check("5", "the idle shard's 5 rows, due before the binding existed, are delivered before any request of the driver", touched === 0 && late.length === 5 && late.every((r) => r.at === null && r.doneAt >= from && r.doneAt < read), { delivered: late.filter((r) => r.doneAt).length, requests: touched });
  check("5", "the shard with nothing due has no due time, and its stored alarm, if any, is another subsystem's", emptyDue.length > 0 && emptyDue.every((d) => d.next === null && d.dueNow === 0) && (empty.alarm === null || Object.values(empty.others).includes(empty.alarm)), { ...empty, next: emptyDue.map((d) => d.next) });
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
  (ev.deploys ??= []).push({ message, log: lines, dueArm: r.dueArm ?? null });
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
  await seedIdle();
  if (LOCAL) await Promise.all([q1Drain(), q3Kill("throw"), q4Lease(), q2Park()]);
  else {
    // One at a time: a kill must not reset another question's object, and the quiet window is the last.
    await q1Drain();
    await q3Kill("cpu");
    await q3Kill("mem");
    await q4Lease();
    await q2Park();
  }
  await q5Arm();
}
const passed = () => (ev.checks as Check[]).every((c) => c.ok) && ev.invalid.length === 0;

if (LOCAL) {
  process.env.EMBER_ADMIN_TOKEN = st.adminToken;
  writeProject(false);
  session = await dev(loadProject(ROOT), { port: 0, persist: false, log: (l) => say(`  dev: ${l}`) });
  st.url = session.url.origin;
  try {
    await questions();
    ev.rowsWritten = written;
    say("rows written:", written);
  } finally {
    await session.close();
    rmSync(ROOT, { recursive: true, force: true });
    flush();
  }
  say(passed() ? "local: every check passed" : "local: FAILED");
  process.exit(passed() ? 0 : 1);
}

if (MODE === "destroy") process.exit((await teardown()) ? 0 : 1);

if (MODE === "idle") {
  let ok = false;
  try {
    await connect();
    const since = Date.now() - st.emptyAt!;
    const empty = await alarmOf("org:empty");
    ev.idle = { sinceLastReadMs: since, ...empty, billed: await billedRows() };
    if (since < 2 * 3_600_000 + 600_000) invalid("idle: read before the hourly ticks and the catalog report had time to run");
    check("5", "two idle hours after the last request the shard with nothing due has no alarm at all", empty.alarm === null, ev.idle);
  } catch (e) {
    invalid(`idle: ${(e as Error).message}`);
  } finally {
    ok = await teardown();
  }
  process.exit(ok && passed() ? 0 : 1);
}

// remote
let keep = false;
const onSignal = () => {
  say("stopped by a signal: tearing down");
  void teardown().finally(() => process.exit(1));
};
process.once("SIGINT", onSignal);
process.once("SIGTERM", onSignal);
try {
  await connect();
  const found = names(await listed("ember-bench-due-"));
  if (Object.values(found).flat().length) throw new Error(`ember-bench-due-* resources already exist, and this run did not create them: ${JSON.stringify(found)}`);
  mkdirSync(TMP, { recursive: true });
  writeFileSync(STATE, JSON.stringify(st), { mode: 0o600 });
  writeProject(false);
  await doDeploy("v1: late has no .due()");
  ev.inventory = names(await listed(OURS));
  say("inventory after the first deploy, before any load:", ev.inventory);
  flush();
  await startTail();
  await questions();
  writeFileSync(STATE, JSON.stringify(st), { mode: 0o600 });
  keep = passed();
} catch (e) {
  invalid(`${(e as Error).stack ?? e}`);
} finally {
  stopTail();
  await Promise.race([tailing.catch(() => {}), sleep(5_000)]);
  ev.tail = tail.filter((e) => e.entrypoint === "Shard" && (e.kind === "alarm" || e.outcome !== "ok")).map((e) => ({ t: e.t, kind: e.kind, outcome: e.outcome, scheduledTime: e.scheduledTime, exec: e.exec.map((x) => `${x.shard} ${x.fn} ${x.status}`) }));
  flush();
  if (!keep) await teardown();
}
say(keep ? "remote: every check passed; the deployment stays for `idle`" : "remote: NOT every check passed (or the run is invalid); torn down");
flush();
process.exit(keep ? 0 : 1);
