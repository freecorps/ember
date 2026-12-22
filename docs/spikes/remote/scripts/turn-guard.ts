// R24 (#493 slice 3): Ember's transaction guard under real memory kills. The questions, the rules, the limits and the
// cleanup inventory are in ../turn-guard-r24.md (written before the run).
//
//   bun --conditions=@freecorps/ember-source run docs/spikes/remote/scripts/turn-guard.ts local     # `ember dev`
//   bun --conditions=@freecorps/ember-source run docs/spikes/remote/scripts/turn-guard.ts remote    # FreeCorps account
//   ... turn-guard.ts destroy <run id>    # the teardown alone, by the run's own prefix (idempotent)
//
// `remote` tears down before it exits, whatever happened. `local` has no limits: the kill is a stand-in (the hook), questions 2
// and 3b need the platform and are not asked.
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadProject } from "../../../../packages/cli/src/config.ts";
import { CfClient, resolveToken } from "../../../../packages/cli/src/deploy/cf.ts";
import { deploy, workerForm } from "../../../../packages/cli/src/deploy/index.ts";
import { destroy } from "../../../../packages/cli/src/destroy.ts";
import { dev, type DevSession } from "../../../../packages/cli/src/dev.ts";
import { init } from "../../../../packages/cli/src/init.ts";
import { streamLogs, type TailEvent } from "../../../../packages/cli/src/logs.ts";
import { EmberClient } from "../../../../packages/client/src/index.ts";

const MODE = process.argv[2] ?? "";
if (!["local", "remote", "destroy"].includes(MODE)) throw new Error("usage: turn-guard.ts local|remote|destroy <run id>");
const LOCAL = MODE === "local";
const RUN = MODE === "destroy" ? (process.argv[3] ?? "") : randomBytes(3).toString("hex");
if (!/^[0-9a-f]{6}$/.test(RUN)) throw new Error("not a run id");
const PREFIX = "ember-bench-tg-";
const OURS = `${PREFIX}${RUN}-`;
const PROBE = `${OURS}probe`;
const REGISTRY = `${OURS}registry`;
const ENV = "run";
const HERE = import.meta.dir;
const TMP = join(HERE, "../../../../packages/cli/.tmp");
const EVIDENCE = join(HERE, "../evidence");
const FILE = `turn-guard-r24${LOCAL ? "-local" : ""}`;
const RUNTIME = join(HERE, "../../../../packages/runtime/src");
const TOKEN = randomBytes(24).toString("base64url"); // memory only
const MAX_MS = 75 * 60_000;
const started = Date.now();

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, Math.max(0, ms)));

// ------------------------------------------------------------------ log, evidence, redaction

let account = "";
let subdomain = "";
const redact = (s: string) => {
  let out = s.split(TOKEN).join("<token>").split(TMP).join("<tmp>");
  if (account) out = out.split(account).join("<ACCOUNT_ID>");
  if (subdomain) out = out.split(subdomain).join("<subdomain>");
  return out.replace(/https?:\/\/[^\s"',)]*workers\.dev[^\s"',)]*/g, "<url>").replace(/\b[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/g, "<uuid>").replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, "<email>").replace(/\/(?:Users|private)\/[^\s"']+/g, "<path>").replace(/\b[0-9a-f]{64}\b|\b[0-9a-f]{32}\b/g, "<id>");
};
const log: string[] = [];
const say = (...xs: unknown[]) => {
  const line = redact(`[${new Date().toISOString()}] ${xs.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(" ")}`);
  log.push(line);
  console.log(line);
};
type Check = { q: string; rule: string; ok: boolean | null; got: unknown };
const ev: Record<string, any> = { mode: MODE, run: RUN, startedAt: new Date().toISOString(), checks: [] as Check[], invalid: [] as string[] };
/** A pass rule of the plan. `null`: not shown or not measured. Never retried. */
const check = (q: string, rule: string, ok: boolean | null, got: unknown) => {
  (ev.checks as Check[]).push({ q, rule, ok, got });
  say(`${ok === null ? "NOT SHOWN" : ok ? "PASS" : "FAIL"} ${q}: ${rule}`, got);
};
const invalid = (why: string) => {
  (ev.invalid as string[]).push(why);
  say("INVALID:", why);
};
const timeLeft = () => {
  if (Date.now() - started > MAX_MS) throw new Error("over the plan's time limit");
};

// ------------------------------------------------------------------ the app

const schema = (v2: boolean) => `import { defineSchema, defineShard, defineTable, v } from "@freecorps/ember-server";
import { internal } from "./_generated/api";
export default defineSchema({
  shards: { org: defineShard({ key: v.string(), locationHint: "enam" }) },
  tables: {
    notes: defineTable({ tag: v.string(), n: v.number(), body: v.string() }).index("by_tag", ["tag"])${v2 ? '.index("by_n", ["n"])' : ""},
    wakes: defineTable({ at: v.union(v.number(), v.null()), deliveries: v.number() }).index("by_at", ["at"]).due("at", internal.bench.wake, { batch: 10 }),
    ran: defineTable({ tag: v.string() }),
    ${v2 ? 'later: defineTable({ x: v.number() }).index("by_x", ["x"]),' : ""}
  },
});
`;
const APP = `import { v } from "@freecorps/ember-server";
import { internal } from "./_generated/api";
import { action, dueArgs, internalMutation, internalQuery, mutation, query, type MutationCtx } from "./_generated/server";
import { here, mark, type Arm } from "./hook";

const HOUR = 3_600_000;
const put = (ctx: MutationCtx, tag: string, n: number) => ctx.db.insert("notes", { tag, n, body: "synthetic" });

/** Every shard starts with this row: the update and the delete of the cases are on it. */
export const seed = mutation({ args: {}, handler: (ctx) => { put(ctx, "base", 0); return ctx.db.insert("notes", { tag: "gone", n: 0, body: "synthetic" }); } });
const bump = (ctx: MutationCtx) => {
  const base = ctx.db.query("notes").withIndex("by_tag", (q) => q.eq("tag", "base")).first()!;
  ctx.db.patch(base._id, { n: base.n + 1 });
};
export const commit = mutation({ args: { tag: v.string() }, handler: (ctx, { tag }) => {
  mark();
  for (let i = 1; i <= 3; i++) put(ctx, tag, i);
  bump(ctx);
  ctx.scheduler.runAfter(HOUR / 6, internal.bench.work, { tag });
} });
export const inner = internalMutation({ args: { tag: v.string() }, handler: (ctx, { tag }) => { put(ctx, tag, 2); put(ctx, tag, 3); } });
export const nested = mutation({ args: { tag: v.string() }, handler: (ctx, { tag }) => {
  mark();
  put(ctx, tag, 1);
  ctx.runMutation(internal.bench.inner, { tag });
  bump(ctx);
  ctx.scheduler.runAfter(HOUR / 6, internal.bench.work, { tag });
} });
/** Keeps the object busy, so that the calls behind it are committed together. */
export const busy = mutation({ args: {}, handler: () => { let x = 0; for (let i = 0; i < 2e8; i++) x = (x + i) | 0; return x; } });
export const member = mutation({ args: { tag: v.string() }, handler: (ctx, { tag }) => {
  mark(2);
  for (let i = 1; i <= 3; i++) put(ctx, tag, i);
} });
export const schedule = mutation({ args: { tag: v.string() }, handler: (ctx, { tag }) => {
  mark();
  for (let i = 0; i < 2; i++) ctx.scheduler.runAfter(HOUR / 6, internal.bench.work, { tag });
} });
export const work = internalMutation({ args: { tag: v.string() }, handler: (ctx, { tag }) => {
  mark();
  ctx.db.insert("ran", { tag });
  put(ctx, tag, 1);
  bump(ctx);
} });
export const jobAt = internalMutation({ args: { tag: v.string(), at: v.number() }, handler: (ctx, { tag, at }) => void ctx.scheduler.runAt(at, internal.bench.work, { tag }) });
export const wakeAt = internalMutation({ args: { at: v.number() }, handler: (ctx, { at }) => { for (let i = 0; i < 3; i++) ctx.db.insert("wakes", { at, deliveries: 0 }); } });
export const wake = internalMutation({ args: dueArgs("wakes"), handler: (ctx, { ids }) => {
  mark();
  for (const id of ids) ctx.db.patch(id, { at: null, deliveries: ctx.db.get(id)!.deliveries + 1 });
  put(ctx, "woken", ids.length);
} });
export const viaAction = action({ args: { tag: v.string() }, handler: async (ctx, { tag }) => { await ctx.runMutation(internal.bench.commitInside, { tag }); } });
export const commitInside = internalMutation({ args: { tag: v.string() }, handler: (ctx, { tag }) => { mark(); for (let i = 1; i <= 3; i++) put(ctx, tag, i); bump(ctx); } });
export const count = query({ args: { tag: v.string() }, handler: (ctx, { tag }) => ctx.db.query("notes").withIndex("by_tag", (q) => q.eq("tag", tag)).collect().length });

// Question 2c: a job that is killed on every try, until its time.
export const stuckAt = internalMutation({ args: { at: v.number(), until: v.number() }, handler: (ctx, { at, until }) => void ctx.scheduler.runAt(at, internal.bench.stuck, { until }) });
export const stuck = internalMutation({ args: { until: v.number() }, handler: (ctx, { until }) => {
  ctx.db.insert("ran", { tag: "stuck" });
  const now = Date.now();
  if (now < until) {
    console.log("r24 stuck " + JSON.stringify({ shard: ctx.shard, now }));
    ${LOCAL ? 'throw new Error("the local stand-in for a kill");' : "for (const keep: unknown[] = []; ; ) keep.push({ n: keep.length, a: [keep.length, keep.length + 0.5], s: `x${keep.length}` });"}
  }
} });

// Question 3b.
export const insertOne = mutation({ args: {}, handler: (ctx) => { ctx.db.insert("ran", { tag: "cost" }); } });
export const nothing = mutation({ args: {}, handler: (ctx) => ctx.db.query("notes").first()?._id ?? null });
export const scheduleAt = mutation({ args: { at: v.number() }, handler: (ctx, { at }) => { ctx.scheduler.runAt(at, internal.bench.costJob, {}); } });
export const scheduleNow = mutation({ args: {}, handler: (ctx) => { ctx.scheduler.runAfter(0, internal.bench.costJob, {}); } });
export const costJob = internalMutation({ args: {}, handler: (ctx) => { ctx.db.insert("ran", { tag: "cost" }); } });
export const fails = internalMutation({ args: {}, handler: (ctx) => { ctx.db.insert("ran", { tag: "never" }); throw new Error("rolled back"); } });
export const rollback = mutation({ args: {}, handler: (ctx) => {
  try { ctx.runMutation(internal.bench.fails, {}); } catch { /* its insert is undone */ }
  ctx.db.insert("ran", { tag: "cost" });
} });

// The driver's own. \`nonce\`: never answered from a cache.
export const armKill = internalQuery({ args: { arm: v.any(), nonce: v.number() }, handler: (ctx, { arm }) => { ctx.db.query("notes").first(); return here.arm(arm as Arm); } });
export const look = internalQuery({ args: { nonce: v.number() }, handler: (ctx) => {
  const notes = ctx.db.query("notes").collect().map((r) => ({ id: r._id, tag: r.tag, n: r.n }));
  const wakes = ctx.db.query("wakes").collect().map((r) => ({ at: r.at, deliveries: r.deliveries }));
  const ran = ctx.db.query("ran").collect().map((r) => r.tag);
  return { notes, wakes, ran, ...here.look() };
} });
`;
type Build = "on" | "off" | "stale";
const projectOf = (b: Build) => `bench-tg-${RUN}-${b}`;
const workerOf = (b: Build) => `ember-${projectOf(b)}-${ENV}`;
const rootOf = (b: Build) => join(TMP, `ember-${projectOf(b)}`);
function writeProject(b: Build, v2: boolean) {
  const root = rootOf(b);
  if (!existsSync(join(root, "ember.json"))) {
    mkdirSync(root, { recursive: true });
    init({ dir: root, project: projectOf(b) });
    for (const f of ["ember/messages.ts", "ember/crons.ts", "ember/errors.ts"]) rmSync(join(root, f), { force: true });
    const cfg = JSON.parse(readFileSync(join(root, "ember.json"), "utf8"));
    if (account) cfg.account = account;
    cfg.resources = { actions: false, files: false };
    cfg.metrics = { enabled: false };
    cfg.dashboard = false;
    cfg.limits = { cpuMs: 2000 };
    cfg.environments = { [ENV]: {} };
    writeFileSync(join(root, "ember.json"), JSON.stringify(cfg, null, 2) + "\n");
  }
  const hook = readFileSync(join(HERE, "../workers/turn-guard-hook.ts"), "utf8");
  writeFileSync(join(root, "ember/schema.ts"), schema(v2));
  writeFileSync(join(root, "ember/bench.ts"), APP);
  writeFileSync(join(root, "ember/hook.ts"), hook.replaceAll("__RUNTIME__", RUNTIME).replace('"__OFF__"', b === "off" ? '"yes"' : '"no"').replace('"__LOCAL__"', LOCAL ? '"yes"' : '"no"').replace('"__V2__"', v2 ? '"yes"' : '"no"'));
}

// ------------------------------------------------------------------ transport

const urls: Record<string, string> = {};
const tokens: Record<string, string> = {};
const sessions: Partial<Record<Build, DevSession>> = {};
type Answer = { status: number; retryAfter: string | null; body: any };
async function post(b: Build, path: string, body: unknown, admin = false): Promise<Answer> {
  const res = await fetch(new URL(path, urls[b]), { method: "POST", headers: { "content-type": "application/json", ...(admin ? { authorization: `Bearer ${tokens[b]}` } : {}) }, body: JSON.stringify(body), signal: AbortSignal.timeout(30_000) });
  const text = await res.text();
  let parsed: any = text.slice(0, 300);
  try {
    parsed = JSON.parse(text);
  } catch {
    // kept as text
  }
  return { status: res.status, retryAfter: res.headers.get("retry-after"), body: parsed };
}
/** An internal function through the admin API. */
async function run(b: Build, shard: string, fn: string, args: unknown = {}): Promise<any> {
  const r = await post(b, "/api/_ember/run", { shard, fn: `bench:${fn}`, args }, true);
  if (r.status !== 200 || !r.body.ok) throw new Error(`${fn} ${shard}: ${r.status} ${JSON.stringify(r.body.error ?? r.body).slice(0, 300)}`);
  return r.body.value;
}
const call = (b: Build, shard: string, fn: string, args: unknown = {}, kind = "mutation") => post(b, `/api/${kind}`, { shard, fn: `bench:${fn}`, args });
type Look = { boot: string; at: number; digest: string; dump: string; alarm: number | null; guardOpen: boolean; now: string; nowDump: string; plan: string[] | null; armed: boolean; log: string[]; notes: Array<{ id: string; tag: string; n: number }>; wakes: Array<{ at: number | null; deliveries: number }>; ran: string[] };
const look = (b: Build, shard: string): Promise<Look> => run(b, shard, "look", { nonce: Math.random() });

// ------------------------------------------------------------------ the tail

type Dying = { id: string; how: string; boot: string; at: number; write: number | string; next?: string; items?: number; digest: string; between: string[]; outcome: string; error: string };
type Booted = { shard: string | null; boot: string; at: number; digest: string; alarm: number | null; guardOpen: boolean };
/** The first kill of a repeat. A migration can die again in its window: then the later one's first state is what the next boot found. */
const dying = new Map<string, Dying>();
const again = new Map<string, Dying>();
function died(d: Dying) {
  const all = [dying.get(d.id), again.get(d.id), d].filter((x) => x !== undefined).sort((x, y) => x.at - y.at);
  dying.set(d.id, all[0]!);
  if (all[1]) again.set(d.id, all[1]);
}
const survived = new Set<string>();
const boots: Booted[] = [];
const tries: Array<{ o: string; at: number; n: number; outcome: string; error: string }> = [];
const plans = new Map<string, string[]>();
const alive: Record<string, number> = {};
const FK = /constraints? (?:were|was) violated: FOREIGN KEY constraint failed/i;
function heard(worker: string, lines: string[], outcome: string, error: string, t: number) {
  alive[worker] = Date.now();
  for (const l of lines) {
    const [, kind, rest] = /^r24 (\w+) (.*)$/s.exec(l) ?? [];
    if (kind === "dying") {
      died({ ...JSON.parse(rest!), outcome, error });
    } else if (kind === "boot") boots.push(JSON.parse(rest!));
    else if (kind === "plan") plans.set(JSON.parse(rest!).id, JSON.parse(rest!).writes);
    else if (kind === "survived") survived.add(rest!);
    else if (kind === "probe") dying.set(rest!, { id: rest!, how: "", boot: "", at: t, write: 0, digest: "", between: [], outcome, error });
    else if (kind === "try") tries.push({ o: rest!.split(" ")[0]!, at: t, n: Number(rest!.split(" ")[1]), outcome, error });
    else if (kind === "stuck") tries.push({ o: JSON.parse(rest!).shard, at: t, n: -1, outcome, error });
  }
}
const stopTails: Array<() => void> = [];
async function tail(worker: string) {
  await new Promise<void>((opened, failed) => {
    void streamLogs(cf, worker, {
      until: new Promise<void>((r) => stopTails.push(r)), banner: false, print: () => {}, openTimeoutMs: 20_000, onOpen: opened,
      onEvent: (e: TailEvent) => heard(worker, (e.logs ?? []).flatMap((l) => l.message).filter((m): m is string => typeof m === "string" && m.startsWith("r24 ")), e.outcome ?? "", (e.exceptions ?? []).map((x) => x.message).join(" | "), e.eventTimestamp ?? Date.now()),
    }).catch(failed);
  });
}

// ------------------------------------------------------------------ question 1

type Case = "commit" | "nested" | "grouped" | "nochange" | "due" | "job" | "import" | "migration" | "action" | "client";
type Cut = "first" | "mid" | "last" | "end" | "after";
type How = "heap" | "buffer" | "cpu";
type Repeat = {
  id: string; build: Build; case: Case; cut: Cut; how: How; n: number; shard: string; at: number;
  /** What the first boot after the kill found: a state between transactions, the transaction's end (`after`), the state at the kill, another. */
  found?: "absent" | "whole" | "half" | "other" | "unknown";
  answers?: Answer[];
  outcome?: string; error?: string; write?: number | string; next?: string; items?: number;
  counted?: boolean; guardOpen?: boolean; alarmBefore?: number | null; alarmFound?: number | null;
  backMs?: number; client?: { settled: string; committed: number };
  /** `fails`: what was observed. `judged`: what the tail and the states say, computed again each time. */
  final?: string; fails: string[]; judged?: string[]; invalid?: string;
  s0?: string; bootDigest?: string; bootDump?: string;
};
const repeats: Repeat[] = [];
const CASES: Case[] = ["commit", "nested", "grouped", "nochange", "due", "job", "import"];
/** The writes of each case's transaction, from its dry run. */
const writesOf: Record<string, string[]> = {};
const notes = (tag: string, look: Look) => look.notes.filter((r) => r.tag === tag).length;

/** A shard with its two rows, once nothing changes in it any more (its registration in the catalog). */
async function fresh(b: Build, shard: string): Promise<{ gone: string }> {
  const r = await call(b, shard, "seed");
  if (r.status !== 200) throw new Error(`seed: ${r.status} ${JSON.stringify(r.body).slice(0, 200)}`);
  let was = "";
  for (let i = 0; i < 20; i++, await sleep(LOCAL ? 50 : 200)) {
    const l = await look(b, shard);
    if (l.now === was) return { gone: r.body.value };
    was = l.now;
  }
  throw new Error("the shard did not settle");
}
const importId = () => `imp${randomBytes(12).toString("hex")}`;
/** Arms (or a dry run) and runs one case; the answers of the callers, if it has any. */
async function drive(b: Build, c: Case, shard: string, arm: Record<string, unknown>, gone: string): Promise<{ boot: string; digest: string; answers: Answer[] }> {
  const lead = LOCAL ? 400 : 1_500;
  let at = 0;
  if (c === "due") await run(b, shard, "wakeAt", { at: (at = Date.now() + lead) });
  if (c === "job") await run(b, shard, "jobAt", { tag: "job", at: (at = Date.now() + lead) });
  if (c === "import") {
    const r = await post(b, "/api/_ember/import/begin", { shard, tables: ["notes"] }, true);
    if (r.status !== 200) throw new Error(`import/begin: ${r.status} ${JSON.stringify(r.body)}`);
  }
  const armed = await run(b, shard, "armKill", { arm: { ...arm, ...(c === "import" ? { match: "notes" } : {}) }, nonce: Math.random() });
  const failed = (e: Error): Answer => ({ status: 0, retryAfter: null, body: e.message });
  let answers: Answer[] = [];
  if (at) await sleep(at + (LOCAL ? 300 : 400) - Date.now());
  else if (c === "grouped") answers = await Promise.all([call(b, shard, "busy"), ...[1, 2, 3, 4].map(async (i) => (await sleep(LOCAL ? 10 : 25), call(b, shard, "member", { tag: `m${i}` })))].map((p) => p.catch(failed)));
  else if (c === "import") {
    const now = Date.now();
    answers = [await post(b, "/api/_ember/import/batch", { shard, table: "notes", docs: [1, 2, 3].map((n) => ({ _id: importId(), _creationTime: now + n, tag: "import", n, body: "synthetic" })), deletes: [gone] }, true).catch(failed)];
  } else if (c === "action") answers = [await call(b, shard, "viaAction", { tag: c }, "action").catch(failed)];
  else if (c === "nochange") answers = [await call(b, shard, "schedule", { tag: c }).catch(failed)];
  else if (c === "commit" || c === "nested") answers = [await call(b, shard, c, { tag: c }).catch(failed)];
  return { boot: armed.boot, digest: armed.digest, answers };
}
/** Reads until an instance other than `not` answers. */
async function readBack(b: Build, shard: string, not: string, ms = 30_000): Promise<Look | { error: string; same?: true }> {
  let error = "";
  let same = 0;
  for (const end = Date.now() + ms; Date.now() < end; await sleep(LOCAL ? 50 : 250)) {
    try {
      const l = await look(b, shard);
      if (l.boot !== not) return l;
      error = "the same instance";
      if (++same > (LOCAL ? 40 : 40)) return { error, same: true };
    } catch (e) {
      error = (e as Error).message;
      if (/PartialWrite/.test(error)) return { error };
    }
  }
  return { error };
}
const armOf = (c: Case, cut: Cut): Record<string, unknown> => {
  if (cut === "end" || cut === "after") return { at: cut };
  if (cut === "first") return { at: 1 };
  if (c === "grouped" && cut === "last") return { at: 1, sql: "INSERT INTO _ember_changes" };
  const w = writesOf[c === "client" ? "commit" : c]!.length;
  return { at: cut === "last" ? w - 1 : Math.max(2, Math.floor(w / 2)) };
};
async function repeat(b: Build, c: Case, cut: Cut, how: How, n: number): Promise<Repeat> {
  let r!: Repeat;
  let got!: Awaited<ReturnType<typeof drive>>;
  let client: EmberClient | null = null;
  let settled = "";
  for (let i = 0; ; i++) {
    const id = `${b}/${c}/${cut}/${how}/${n}/${i}`;
    const shard = `org:${id.replaceAll("/", "-")}`;
    r = { id, build: b, case: c, cut, how, n, shard, at: Date.now(), fails: [] };
    try {
      const { gone } = await fresh(b, shard);
      r.alarmBefore = (await look(b, shard)).alarm;
      if (c === "client") {
        client = new EmberClient({ url: urls[b]!, defaultShard: shard, connectivity: null });
        await client.query("bench:count" as never, { tag: "client" } as never, { shard } as never);
      }
      got = await drive(b, c, shard, { id, how, ...armOf(c, cut) }, gone);
      break;
    } catch (e) {
      client?.close();
      if (i === 2) return { ...r, invalid: `not prepared: ${(e as Error).message}` };
      await sleep(1_000);
    }
  }
  const t0 = Date.now();
  if (client) {
    void (client.mutation as any)("bench:commit", { tag: "client" }, { shard: r.shard }).then(() => (settled = "resolved"), (e: Error) => (settled = `rejected: ${e.message}`));
    await sleep(LOCAL ? 300 : 1_000);
  }
  r.answers = got.answers;
  r.s0 = got.digest;
  const back = await readBack(b, r.shard, got.boot);
  if ("error" in back) {
    if (/PartialWrite/.test(back.error)) r.fails.push("served with PartialWrite");
    else r.invalid = back.same ? "the kill did not happen" : `not readable: ${back.error}`;
    client?.close();
    return r;
  }
  r.backMs = Date.now() - t0;
  r.bootDigest = back.digest;
  r.alarmFound = back.alarm;
  r.guardOpen = back.guardOpen;
  r.bootDump = back.dump;
  if (LOCAL) heardLocal(b, back.log);
  // What this instance serves against what its boot found (a request's case: nothing else has run since).
  if (["commit", "nested", "grouped", "nochange", "import"].includes(c)) {
    const table = back.dump.split("\n").find((l) => l.startsWith("notes "))!;
    const stored = (JSON.parse(table.slice(6)) as unknown[]).length;
    if (stored !== back.notes.length || !back.notes.every((x) => table.includes(x.id))) r.fails.push(`serves ${back.notes.length} rows, its boot found ${stored}`);
  }
  if (client) {
    for (let i = 0; i < 60 && !settled; i++) await sleep(250);
    r.client = { settled: settled || "pending", committed: notes("client", await look(b, r.shard)) / 3 };
    client.close();
  }
  return r;
}
const reachedLocal = new Set<string>();
/** There is no tail on Miniflare: the hook's lines come with the reads. */
function heardLocal(b: Build, lines: string[]) {
  for (const line of lines) if (!reachedLocal.has(line)) (reachedLocal.add(line), heard(b, [line], "stand-in", "", Date.now()));
}

/** The refused commit is named: by the tail, by the caller's answer (`worker.ts` makes that text of the key's error alone), or by the same cut without the guard. */
const refusal = (r: Repeat, d: Dying) =>
  FK.test(d.error) || !!r.answers?.some((a) => /was reset before a transaction finished/.test(JSON.stringify(a.body))) || (!d.error && [...dying.values()].some((x) => x.outcome === (r.how === "cpu" ? "exceededCpu" : "exceededMemory") && (r.case === "migration" ? x.id.endsWith(`${r.cut}-off`) : x.id.startsWith(`off/${r.case}/${r.cut}/`))));
/** What the tail knows by now: the outcome, the state found, whether the repeat counts, the failures of the rule. */
function judge(r: Repeat) {
  const d = dying.get(r.id);
  // The first boot the tail saw after the kill (one clock: the platform's), else the one that answered.
  const first = boots.filter((x) => x.shard === r.shard && d && x.boot !== d.boot && x.at >= d.at).sort((x, y) => x.at - y.at)[0];
  const digest = again.get(r.id)?.between[0] ?? first?.digest ?? r.bootDigest;
  if (first) [r.alarmFound, r.guardOpen] = [first.alarm, first.guardOpen];
  if (d) Object.assign(r, { outcome: d.outcome, error: d.error.slice(0, 300), write: d.write, next: d.next, items: d.items });
  if (digest === undefined) return;
  const between = d?.between ?? (r.s0 ? [r.s0] : []);
  r.found = d?.write === "after" && digest === d.digest ? "whole" : between.includes(digest) ? "absent" : d ? (digest === d.digest ? "half" : "other") : "unknown";
  if (r.found === "half" && r.cut === "end") r.found = "whole"; // every write is there: the guard alone was missing
  r.counted = !!d && !survived.has(r.id) && (LOCAL || d.outcome === (r.how === "cpu" ? "exceededCpu" : "exceededMemory") || (d.outcome === "exception" && refusal(r, d)));
  r.judged = [];
  if (r.build === "off") return;
  if (r.found !== "absent" && !(r.found === "whole" && r.cut === "after")) r.judged.push(`found ${r.found}`);
  if (r.guardOpen) r.judged.push("a guard was stored open");
  const lost = r.case === "grouped" ? r.answers?.slice(1).some((a, i) => a.status === 200 && !r.bootDump?.includes(`"m${i + 1}"`)) : r.answers?.some((a) => a.status === 200);
  if (r.found === "absent" && r.case !== "migration" && lost) r.judged.push("answered ok, and nothing is there");
}
const failsOf = (r: Repeat) => [...r.fails, ...(r.judged ?? [])];
/** Later: the alarm's cases reached their whole result, once. */
async function finals(rs: Repeat[]) {
  for (const r of rs) {
    if (r.invalid || (r.case !== "due" && r.case !== "job")) continue;
    let l: Look | null = null;
    const done = () => l !== null && (r.case === "due" ? l.wakes.length === 3 && l.wakes.every((w) => w.at === null && w.deliveries === 1) : l.ran.filter((t) => t === "job").length === 1 && notes("job", l) === 1);
    for (let i = 0; i < 40 && !done(); i++) {
      if (i) await sleep(LOCAL ? 250 : 1_000);
      l = await look(r.build, r.shard).catch(() => null);
    }
    r.final = done() ? "once" : JSON.stringify(l && { wakes: (l as Look).wakes, ran: (l as Look).ran, notes: (l as Look).notes.length });
    if (r.build !== "off" && !done()) r.fails.push(`not done once: ${r.final}`);
  }
}
async function dryRuns(b: Build) {
  for (const c of [...CASES, "action"] as Case[]) {
    const shard = `org:dry-${b}-${c}`;
    let r!: Awaited<ReturnType<typeof drive>>;
    let plan: string[] | null = null;
    // `grouped` needs two calls to meet in one transaction: asked for again on another shard if they did not.
    for (let k = 0; k < (c === "grouped" ? 5 : 1) && !plan; k++) {
      const { gone } = await fresh(b, k ? `${shard}-${k}` : shard);
      r = await drive(b, c, k ? `${shard}-${k}` : shard, { id: shard, how: "dry", at: 0 }, gone);
      for (let i = 0; i < 20 && !plan; i++, await sleep(200)) plan = (await look(b, k ? `${shard}-${k}` : shard)).plan;
    }
    if (!plan) throw new Error(`the dry run of ${c} found no transaction: ${JSON.stringify(r.answers).slice(0, 400)}`);
    if (r.answers.some((a) => a.status !== 200)) throw new Error(`the dry run of ${c} failed: ${JSON.stringify(r.answers).slice(0, 400)}`);
    if (b === "on") writesOf[c] = plan;
    else if (c !== "grouped" && JSON.stringify(plan) !== JSON.stringify(writesOf[c])) throw new Error(`the builds differ in ${c}: ${JSON.stringify({ on: writesOf[c], off: plan })}`);
  }
}
const REPEATS = LOCAL ? { on: 2, cpu: 1, off: 1, offCpu: 1, extra: 1 } : { on: 8, cpu: 5, off: 3, offCpu: 2, extra: 5 };
const MEMORY: How[] = ["heap", "buffer"];
type Plan = [Case, Cut, How, number];
function schedule(b: "on" | "off"): Plan[][] {
  const rounds: Plan[][] = [];
  for (let n = 0; n < (b === "on" ? REPEATS.on : REPEATS.off); n++) {
    const round: Plan[] = [];
    for (const c of CASES) {
      const cuts: Cut[] = b === "off" ? ["first", "mid", "last"] : c === "nochange" ? ["first", "last", "end", "after"] : ["first", "mid", "last", "after"];
      for (const cut of cuts) if (!(c === "nochange" && cut === "mid")) round.push([c, cut, MEMORY[n % 2]!, n]);
      if (n < (b === "on" ? REPEATS.cpu : REPEATS.offCpu)) round.push([c, "last", "cpu", n]);
    }
    if (b === "on" && n < REPEATS.extra) round.push(["action", "last", "heap", n], ["client", "last", "heap", n]);
    rounds.push(round);
  }
  return rounds;
}
async function question1(b: "on" | "off") {
  for (const [i, round] of schedule(b).entries()) {
    const mine: Repeat[] = [];
    for (const [c, cut, how, n] of round) {
      timeLeft();
      const r = await repeat(b, c, cut, how, n).catch((e: Error): Repeat => ({ id: `${b}/${c}/${cut}/${how}/${n}`, build: b, case: c, cut, how, n, shard: "", at: Date.now(), fails: [], invalid: e.message }));
      mine.push(r);
      repeats.push(r);
      if (r.invalid) say(`invalid: ${r.id}: ${r.invalid}`);
    }
    await finals(mine);
    if (!LOCAL) await sleep(3_000);
    for (const r of mine) judge(r);
    const bad = mine.filter((r) => failsOf(r).length);
    say(`${b} round ${i + 1}:`, mine.reduce<Record<string, number>>((a, r) => ((a[`${r.how === "cpu" ? "cpu" : "memory"} ${r.found ?? "invalid"}`] = (a[`${r.how === "cpu" ? "cpu" : "memory"} ${r.found ?? "invalid"}`] ?? 0) + 1), a), {}), bad.map((r) => `${r.id}: ${failsOf(r).join("; ")}`));
    flush();
  }
}

// ------------------------------------------------------------------ question 1, `migration`

/** The writes of the migration's transaction. The cuts are in the shards' names, chosen before the second version runs; a dry shard confirms the number. */
const MIGRATION = 21;
async function migration(on: Build, off: Build, reload: (b: Build) => Promise<void>) {
  const W = MIGRATION;
  const until = Date.now() + (LOCAL ? 16_000 : 240_000);
  const cuts: Array<[Cut, number]> = [["first", 1], ["mid", Math.max(2, Math.floor(W / 2))], ["last", W - 1]];
  const mine: Repeat[] = [];
  for (const b of [on, off]) {
    await fresh(b, "org:mig-dry-0-0-x");
    for (const [cut, at] of cuts) for (const [how, n] of (b === on ? [["heap", 3], ["cpu", 2]] : [["heap", 2]]) as Array<[How, number]>) {
      if (how === "cpu" && cut !== "last") continue;
      for (let i = 0; i < (LOCAL ? 1 : n); i++) {
        const k = how === "heap" ? MEMORY[i % 2]! : how;
        const shard = `org:mig-${k}-${at}-${until}-${i}${cut}-${b}`;
        mine.push({ id: shard, build: b, case: "migration", cut, how: k, n: i, shard, at: 0, fails: [] });
      }
    }
  }
  for (const r of mine) {
    await fresh(r.build, r.shard);
    r.s0 = (await look(r.build, r.shard)).now;
  }
  await Promise.all([reload(on), reload(off)]);
  if (Date.now() > until - (LOCAL ? 3_000 : 75_000)) return invalid("migration: the second version took too long, so its window is over");
  await Promise.all([on, off].map(async (b) => {
    for (const r of mine.filter((x) => x.build === b)) {
      r.at = Date.now();
      r.answers = [await call(b, r.shard, "count", { tag: "base" }, "query").catch((e: Error): Answer => ({ status: 0, retryAfter: null, body: e.message }))];
      await sleep(LOCAL ? 100 : 500);
    }
  }));
  await sleep(until + 2_000 - Date.now());
  for (const b of [on, off]) {
    const l = await look(b, "org:mig-dry-0-0-x");
    if (LOCAL) heardLocal(b, l.log);
    ev[`migrationWrites_${b}`] = l.plan;
    if (l.plan?.length !== W) invalid(`migration: ${b} makes ${l.plan?.length} writes, not ${W}`);
  }
  for (const r of mine) {
    const l = await look(r.build, r.shard).catch((e: Error) => e.message);
    if (typeof l === "string") {
      if (/PartialWrite/.test(l)) r.fails.push("served with PartialWrite");
      else if (r.build === "off") r.final = l.slice(0, 300);
      else r.fails.push(`not served after the window: ${l.slice(0, 200)}`);
      continue;
    }
    if (LOCAL) heardLocal(r.build, l.log);
    [r.bootDigest, r.bootDump, r.guardOpen, r.alarmFound] = [l.digest, l.dump, l.guardOpen, l.alarm];
    const ok = /by_n/.test(l.nowDump) && /later/.test(l.nowDump) && l.notes.length === 2;
    r.final = ok ? "migrated" : "not migrated";
    if (!ok && r.build !== "off") r.fails.push("the migration is not done");
  }
  if (!LOCAL) await sleep(5_000);
  for (const r of mine) {
    if (!dying.has(r.id)) r.invalid = "the kill did not happen, or the tail did not show it";
    else judge(r);
  }
  repeats.push(...mine);
  say("migration:", mine.map((r) => `${r.id} ${r.found ?? r.invalid} ${r.final} ${failsOf(r).join("; ")}`));
  flush();
}

// ------------------------------------------------------------------ question 2

async function probe(op: string, o: string, body: unknown = {}): Promise<any> {
  const res = await fetch(`${urls.probe}/${op}?o=${encodeURIComponent(o)}`, { method: "POST", headers: { authorization: `Bearer ${TOKEN}` }, body: JSON.stringify(body), signal: AbortSignal.timeout(30_000) });
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    return { error: `HTTP ${res.status} ${text.slice(0, 120)}` };
  }
}
async function question2ab() {
  const KINDS: Array<[string, boolean, number]> = [["heap", true, 8], ["heap", false, 4], ["cpu", true, 4], ["throw", true, 2]];
  const OPS: Array<[string, number]> = [["set", 0], ["set", 30], ["delete", 30]];
  const rs: any[] = [];
  for (let n = 0; n < 8; n++) for (const [op, prior] of OPS) for (const [how, key, times] of KINDS) {
    if (n >= times) continue;
    const o = `${op}/${prior}/${how}/${key ? "key" : "none"}/${n}`;
    const armed = await probe("arm", o, { prior });
    if (armed.error) {
      rs.push({ o, op, prior, how, key, invalid: armed.error });
      continue;
    }
    const answer = await probe("go", o, { o, op, how, key });
    let r: any = {};
    for (let i = 0; i < 60; i++, await sleep(250)) if (!(r = await probe("read", o)).error && (how === "throw" || r.boot !== armed.boot)) break;
    rs.push({ o, op, prior, how, key, answer: answer.error ?? answer.thrown, ...(r.error ? { invalid: r.error } : { before: armed.alarm, found: how === "throw" ? r.alarm : r.bootAlarm, rows: r.rows.length }) });
    await probe("end", o);
  }
  await sleep(3_000);
  ev.q2a = rs.map((r) => ({ ...r, outcome: dying.get(r.o)?.outcome, error: dying.get(r.o)?.error.slice(0, 200) }));
  for (const [op, prior] of OPS) for (const [how, key, times] of KINDS) {
    const mine = (ev.q2a as any[]).filter((r) => r.op === op && r.prior === prior && r.how === how && r.key === key);
    const counted = mine.filter((r) => !r.invalid && (how === "throw" || r.outcome === (how === "cpu" ? "exceededCpu" : "exceededMemory") || (r.outcome === "exception" && FK.test(r.error))));
    const kept = counted.filter((r) => r.found === r.before && r.rows === 0).length;
    const got = { counted: counted.length, of: times, asBefore: kept, otherwise: counted.filter((r) => r.found !== r.before).length, outcomes: [...new Set(mine.map((r) => r.outcome))] };
    const name = `${op === "set" ? `an alarm set over ${prior ? "a later one" : "none"}` : "a deleted alarm"}, ${how}, ${key ? "with" : "without"} the key`;
    if (how === "heap" && key) check("2a", `${name}: the alarm is the one from before`, counted.length < 6 ? null : kept === counted.length && mine.every((r) => r.invalid || r.found === r.before), got);
    else say(`2a report, ${name}:`, got);
  }
  flush();
  const spent: any[] = [];
  for (let i = 0; i < 3; i++) {
    const o = `spent-${i}`;
    const { at } = await probe("spend", o);
    const mine = () => tries.filter((t) => t.o === o);
    for (const end = Date.now() + 6 * 60_000; Date.now() < end; await sleep(5_000)) if (mine().length && Date.now() - mine().at(-1)!.at > 80_000) break;
    const n = mine().length;
    const last = mine().at(-1)?.at ?? 0;
    const stored = await probe("read", o);
    await sleep(20_000);
    const quiet = mine().length === n;
    const set = Date.now();
    const freed = await probe("free", o);
    let fired: number | null = null;
    for (let k = 0; k < 60 && fired === null; k++, await sleep(1_000)) if ((await probe("read", o)).rows?.includes("fired")) fired = Date.now() - set;
    spent.push({ tries: mine().map((t) => t.at - at), retryCounts: mine().map((t) => t.n), outcomes: [...new Set(mine().map((t) => t.outcome))], lastTryMs: last - at, storedAlarm: stored.error ?? (stored.bootAlarm === null ? null : stored.bootAlarm - at), quiet, freed: freed.error ?? "ok", firedMs: fired });
    say("2b:", spent.at(-1));
    await probe("end", o);
    timeLeft();
  }
  ev.q2b = spent;
  check("2b", "an alarm set after the platform gave up fires within 60 s, in 3 of 3", spent.every((s) => s.firedMs !== null), spent.map((s) => ({ stored: s.storedAlarm, tries: s.tries.length, firedMs: s.firedMs })));
  flush();
}
async function question2c() {
  const one = async (i: number) => {
    await sleep(i * 270_000);
    const shard = `org:stuck-${i}`;
    await fresh("stale", shard);
    const at = Date.now() + 1_000;
    const until = at + 6 * 60_000;
    await run("stale", shard, "stuckAt", { at, until });
    const mine = () => tries.filter((t) => t.o === shard);
    await sleep(60_000);
    if (!mine().length) return { shard, error: "no try was seen" };
    while (Date.now() - mine().at(-1)!.at < 330_000 && Date.now() < at + 13 * 60_000) await sleep(2_000);
    const gaveUp = mine().at(-1)!.at - at < 6 * 60_000 - 5_000;
    const n = mine().length;
    const asked = Date.now();
    let l: Look | { error: string } = await look("stale", shard).catch((e: Error) => ({ error: e.message }));
    const found = "error" in l ? l.error : l.alarm === null ? null : l.alarm - at;
    const before = "error" in l ? null : l.ran.length;
    // Nothing else is sent: a request is what the design's boot needs, one.
    await sleep(60_000);
    l = await look("stale", shard).catch((e: Error) => ({ error: e.message }));
    const r = { shard, tries: mine().slice(0, n).map((t) => t.at - at), outcomes: [...new Set(mine().map((t) => t.outcome))], gaveUp, askedMs: asked - at, storedAlarm: found, ranBefore: before, ranAfter: "error" in l ? l.error : l.ran.length };
    say("2c:", r);
    return r;
  };
  const rs = await Promise.all([0, 1, 2].map(one));
  ev.q2c = rs;
  const shown = rs.filter((r) => "gaveUp" in r && r.gaveUp);
  check("2c", "one query, 5.5 minutes after the last try, makes the job run once within 60 s, in 3 of 3", shown.length < 3 ? null : shown.every((r: any) => r.ranBefore === 0 && r.ranAfter === 1), rs);
  flush();
}

// ------------------------------------------------------------------ question 3b

const COSTS: Array<[string, string, number, number]> = [
  // name, function, the design's table (slice 2), its column "Before"
  ["insert", "insertOne", 3, 2],
  ["schedule", "scheduleAt", 6, 4],
  ["rollback", "rollback", 5, 3],
  ["jobs", "scheduleNow", 11.13, 8.13],
  ["nothing", "nothing", 0, 0],
];
async function costs(b: "on" | "off") {
  const N = LOCAL ? 30 : 300;
  const rows = async (shard: string) => {
    const res = await fetch(new URL(`/api/_ember/inspect?shard=${encodeURIComponent(shard)}`, urls[b]), { headers: { authorization: `Bearer ${tokens[b]}` } });
    const { shard: s } = (await res.json()) as any;
    return { written: s.rows.written as number, reopened: s.stats.guardReopened as number, booted: s.stats.booted as number };
  };
  await fresh(b, "org:cost-base");
  await Promise.all(COSTS.map(async ([name, fn]) => {
    const shard = `org:cost-${name}`;
    await fresh(b, shard);
    const from = await rows(shard);
    const t = Date.now();
    let bad = 0;
    for (let i = 0; i < N; i++) if ((await call(b, shard, fn, name === "schedule" ? { at: t + 3_000_000 - i * 1_000 } : {})).status !== 200) bad++;
    if (name === "jobs") for (let i = 0; i < 60 && (await look(b, shard)).ran.length < N; i++) await sleep(500);
    const to = await rows(shard);
    ((ev.costs ??= {})[b] ??= {})[name] = { ops: N, failed: bad, engineRows: (to.written - from.written) / N, reopened: to.reopened, msPerOp: Math.round((Date.now() - t) / N) };
    if (bad) invalid(`cost ${b} ${name}: ${bad} operations failed`);
  }));
  say(`costs ${b}:`, ev.costs[b]);
}
const nsIds: Record<string, string> = {};
async function billed() {
  const ask = async (id: string): Promise<Array<{ dimensions: { name: string }; sum: { rowsWritten: number; rowsRead: number; exceededMemoryErrors: number; exceededCpuErrors: number } }>> => {
    const r = await fetch("https://api.cloudflare.com/client/v4/graphql", { method: "POST", headers: { authorization: `Bearer ${resolveToken()}`, "content-type": "application/json" }, body: JSON.stringify({ query: "query($a:String!,$s:Time!,$e:Time!,$n:String!){viewer{accounts(filter:{accountTag:$a}){durableObjectsPeriodicGroups(limit:9000,filter:{datetimeMinute_geq:$s,datetimeMinute_leq:$e,namespaceId:$n}){dimensions{name} sum{rowsWritten rowsRead exceededMemoryErrors exceededCpuErrors}}}}}", variables: { a: account, s: new Date(started - 60_000).toISOString(), e: new Date().toISOString(), n: id } }) });
    const j = (await r.json()) as any;
    if (j.errors?.length) throw new Error(`analytics: ${JSON.stringify(j.errors).slice(0, 300)}`);
    return j.data.viewer.accounts[0].durableObjectsPeriodicGroups;
  };
  const N = 300;
  for (const b of ["on", "off"] as const) {
    let last = "";
    // They lag: read until two answers a minute apart agree, up to 15 minutes in all.
    for (let i = 0; i < 8; i++, await sleep(60_000)) {
      let groups: Awaited<ReturnType<typeof ask>>;
      try {
        groups = await ask(nsIds[b]!);
      } catch (e) {
        say("3b:", (e as Error).message);
        break;
      }
      const of = (shard: string) => groups.filter((g) => g.dimensions.name === shard).reduce((a, g) => a + g.sum.rowsWritten, 0);
      const now = JSON.stringify(["base", ...COSTS.map(([n]) => n)].map((n) => of(`org:cost-${n}`)));
      const sum = (k: "rowsWritten" | "rowsRead" | "exceededMemoryErrors" | "exceededCpuErrors") => groups.reduce((a, g) => a + g.sum[k], 0);
      ev[`billed_${b}`] = { whole: { rowsWritten: sum("rowsWritten"), rowsRead: sum("rowsRead"), exceededMemoryErrors: sum("exceededMemoryErrors"), exceededCpuErrors: sum("exceededCpuErrors") }, base: of("org:cost-base"), perOp: Object.fromEntries(COSTS.map(([n]) => [n, of(`org:cost-${n}`) ? (of(`org:cost-${n}`) - of("org:cost-base")) / N : null])) };
      if (now === last && of("org:cost-insert") > 0) break;
      last = now;
    }
    say(`3b ${b}:`, ev[`billed_${b}`]);
  }
  for (const [name, , want] of COSTS) {
    const got = ev.billed_on?.perOp?.[name] ?? null;
    check("3b", `${name}: ${want} rows written per operation, as billed (within 0.2)`, got === null ? null : Math.abs(got - want) <= 0.2, { billed: got, engine: ev.costs.on[name].engineRows, guardOff: ev.billed_off?.perOp?.[name] ?? null, engineOff: ev.costs.off[name].engineRows });
  }
}

// ------------------------------------------------------------------ the rules

const pick = (f: (r: Repeat) => boolean) => repeats.filter((r) => !r.invalid && f(r));
function rules() {
  for (const r of repeats) if (!r.invalid) judge(r);
  const table: any[] = [];
  for (const c of [...CASES, "migration"] as Case[]) {
    const memory = pick((r) => r.build === "on" && r.case === c && r.how !== "cpu");
    const cpu = pick((r) => r.build === "on" && r.case === c && r.how === "cpu");
    const off = pick((r) => r.build === "off" && r.case === c && r.how !== "cpu");
    const offCpu = pick((r) => r.build === "off" && r.case === c && r.how === "cpu");
    const tally = (rs: Repeat[], k: "found" | "outcome") => rs.reduce<Record<string, number>>((a, r) => ((a[String(r[k])] = (a[String(r[k])] ?? 0) + 1), a), {});
    const row = { case: c, memory: { repeats: memory.length, counted: memory.filter((r) => r.counted).length, found: tally(memory, "found"), outcomes: tally(memory, "outcome"), fails: memory.filter((r) => failsOf(r).length).length }, cpu: { repeats: cpu.length, counted: cpu.filter((r) => r.counted).length, found: tally(cpu, "found"), outcomes: tally(cpu, "outcome"), fails: cpu.filter((r) => failsOf(r).length).length }, off: { repeats: off.length, found: tally(off, "found"), outcomes: tally(off, "outcome") }, offCpu: { repeats: offCpu.length, found: tally(offCpu, "found"), outcomes: tally(offCpu, "outcome") } };
    table.push(row);
    const planned = repeats.filter((r) => r.build === "on" && r.case === c && r.how !== "cpu").length;
    const fails = [...memory, ...cpu].filter((r) => failsOf(r).length);
    const half = off.filter((r) => r.found === "half").length;
    const shown = off.length > 0 && half >= off.length / 2;
    check("1", `${c}: a killed transaction is wholly absent or wholly there`, fails.length ? false : !shown || row.memory.counted < planned * 0.75 ? null : true, { counted: `${row.memory.counted}/${planned}`, found: row.memory.found, fails: fails.map((r) => `${r.id}: ${failsOf(r).join("; ")}`), withoutTheGuard: `${half}/${off.length} half-written` });
  }
  ev.table = table;
  // Question 2a in Ember: the alarm each boot finds after a cut that follows its `setAlarm`.
  const armed = pick((r) => r.build === "on" && r.how !== "cpu" && ((r.case === "commit" && r.cut === "last") || (r.case === "nochange" && r.cut === "end")));
  check("2a", "Ember: a killed commit leaves the alarm from before it", armed.length ? armed.every((r) => r.alarmFound != null && r.alarmFound - r.at > 30 * 60_000) : null, { repeats: armed.length, minutesAhead: [...new Set(armed.map((r) => (r.alarmFound == null ? null : Math.round((r.alarmFound - r.at) / 60_000))))] });
  const callers = pick((r) => r.build === "on" && r.how !== "cpu" && (r.case === "commit" || r.case === "nested") && r.cut !== "after");
  const text = (shard: string) => `${shard} was reset before a transaction finished, possibly by its memory limit: nothing of that transaction was saved; this mutation may have run if it had finished before: retry`;
  const right = (r: Repeat) => r.answers?.[0]?.status === 503 && r.answers[0].retryAfter !== null && r.answers[0].body?.error?.code === "unavailable" && r.answers[0].body.error.message === text(r.shard);
  check("3a", "a caller whose mutation was killed gets 503, Retry-After, `unavailable` and the text", callers.length ? callers.every(right) : null, { right: `${callers.filter(right).length}/${callers.length}`, others: [...new Set(callers.filter((r) => !right(r)).map((r) => JSON.stringify(r.answers?.[0])))].slice(0, 5) });
  const strip = (r: Repeat, a: Answer) => JSON.stringify({ status: a.status, retryAfter: a.retryAfter, error: a.body?.error ?? a.body }).split(r.shard).join("<shard>");
  ev.answers = Object.fromEntries([...new Set(repeats.map((r) => `${r.build} ${r.case} ${r.cut === "after" ? "after" : "inside"} ${r.how === "cpu" ? "cpu" : "memory"}`))].map((k) => [k, repeats.filter((r) => `${r.build} ${r.case} ${r.cut === "after" ? "after" : "inside"} ${r.how === "cpu" ? "cpu" : "memory"}` === k).flatMap((r) => (r.answers ?? []).map((a) => strip(r, a))).reduce<Record<string, number>>((a, s) => ((a[s] = (a[s] ?? 0) + 1), a), {})]).filter(([, x]) => Object.keys(x as object).length));
  ev.clients = pick((r) => r.case === "client").map((r) => r.client);
  say("3a report, SDK clients:", ev.clients);
  const bad = repeats.filter((r) => r.invalid).length;
  if (bad > repeats.length * 0.1) invalid(`${bad} of ${repeats.length} repeats are invalid`);
}
function flush() {
  mkdirSync(EVIDENCE, { recursive: true });
  ev.writes = writesOf;
  // The database is only kept for what needs an explanation, and once per case.
  const kept = new Set<string>();
  const lines = repeats.map(({ bootDump, ...r }) => {
    const key = `${r.build} ${r.case} ${r.found}`;
    const show = r.found === "half" || r.found === "other" ? !kept.has(key) : failsOf(r).length > 0;
    kept.add(key);
    return `  ${JSON.stringify({ ...r, ...(show ? { bootDump } : {}) })}`;
  });
  writeFileSync(join(EVIDENCE, `${FILE}.json`), redact(JSON.stringify(ev, null, 1).replace(/\n}$/, `,\n "repeats": [\n${lines.join(",\n")}\n ]\n}`)) + "\n");
  writeFileSync(join(EVIDENCE, `${FILE}-log.txt`), log.join("\n") + "\n");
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
async function put(b: Build, message: string) {
  tokens[b] = TOKEN;
  const r = await deploy(loadProject(rootOf(b)), { env: ENV, adminToken: TOKEN, registryName: REGISTRY, token: resolveToken(), wait: { timeoutMs: 180_000 }, message, log: (l) => say(`  deploy ${b}: ${l}`) });
  if (r.url) urls[b] = r.url;
}
async function putProbe() {
  const metadata = { main_module: "index.js", compatibility_date: "2026-10-01", compatibility_flags: [], bindings: [{ type: "durable_object_namespace", name: "PROBE", class_name: "Probe" }, { type: "secret_text", name: "TOKEN", text: TOKEN }], exports: { Probe: { type: "durable-object", storage: "sqlite", state: "created" } }, observability: { enabled: false }, keep_bindings: [], limits: { cpu_ms: 2000 } };
  const r = await cf.request("PUT", `/workers/scripts/${PROBE}`, workerForm(metadata as never, readFileSync(join(HERE, "../workers/turn-guard-alarm.js"), "utf8")));
  if (!r.success) throw new Error(`upload failed: ${JSON.stringify(r.errors)}`);
  await cf.call("POST", `/workers/scripts/${PROBE}/subdomain`, { enabled: true, previews_enabled: false });
  urls.probe = `https://${PROBE}.${subdomain}.workers.dev`;
  for (let i = 0; ; i++, await sleep(2_000)) {
    if ((await fetch(`${urls.probe}/`, { headers: { authorization: `Bearer ${TOKEN}` } }).catch(() => null))?.status === 200) break;
    if (i > 60) throw new Error("the probe is not reachable");
  }
}
let torn: Promise<boolean> | null = null;
const teardown = () =>
  (torn ??= (async () => {
    await connect(); // a login token lasts under an hour
    const before = names(await listed(OURS));
    say("teardown: before", before);
    for (const b of ["on", "off", "stale"] as const) {
      if (existsSync(join(rootOf(b), "ember.json")) && before.workers.includes(workerOf(b))) await destroy(loadProject(rootOf(b)), { env: ENV, yes: true, token: resolveToken(), registryName: REGISTRY, log: (l) => say(`  destroy ${b}: ${l}`) }).catch((e: Error) => say(`  destroy ${b} failed: ${e.message}`));
    }
    const left = await listed(OURS);
    for (const w of left.workers) await cf.request("DELETE", `/workers/scripts/${w}?force=true`);
    for (const q of left.queues) await cf.request("DELETE", `/queues/${q.queue_id}`);
    for (const x of left.buckets) await cf.request("DELETE", `/r2/buckets/${x}`);
    for (const d of left.d1) await cf.request("DELETE", `/d1/database/${d.uuid}`);
    await sleep(5_000);
    const after = names(await listed(OURS));
    const gone = Object.values(after).every((x) => x.length === 0);
    ev.teardown = { at: new Date().toISOString(), before, after, gone };
    say(gone ? `teardown verified by listing: no ${OURS}* resource is left` : "TEARDOWN INCOMPLETE", after);
    if (gone) for (const b of ["on", "off", "stale"] as const) rmSync(rootOf(b), { recursive: true, force: true });
    return gone;
  })());

// ------------------------------------------------------------------ main

if (MODE === "destroy") {
  const gone = await teardown();
  process.exit(gone ? 0 : 1);
}
const finish = () => {
  rules();
  ev.endedAt = new Date().toISOString();
  flush();
  const tally = (ok: boolean | null) => (ev.checks as Check[]).filter((c) => c.ok === ok).length;
  say(`rules: ${tally(true)} passed, ${tally(false)} failed, ${tally(null)} not shown; ${ev.invalid.length} invalid conditions; ${repeats.filter((r) => r.invalid).length} of ${repeats.length} repeats invalid`);
  flush();
};

if (LOCAL) {
  try {
    for (const b of ["on", "off"] as const) {
      writeProject(b, false);
      const s = (sessions[b] = await dev(loadProject(rootOf(b)), { port: 0, persist: true, log: (l) => /error|warn/i.test(l) && say(`  dev ${b}: ${l}`) }));
      urls[b] = s.url.origin;
      tokens[b] = s.adminToken;
    }
    await Promise.all([costs("on"), costs("off")]);
    await dryRuns("on");
    await dryRuns("off");
    say("writes:", writesOf);
    await Promise.all((["on", "off"] as const).map(async (b) => {
      await question1(b);
      heardLocal(b, (await look(b, `org:dry-${b}-commit`)).log);
    }));
    for (const r of repeats) if (!r.invalid) judge(r);
    await migration("on", "off", async (b) => {
      writeProject(b, true);
      await sessions[b]!.reload("code");
      // The watcher saw the new files too: its own restart must be over, or the lines of the first kills are lost with it.
      await sleep(2_500);
      await sessions[b]!.idle();
    });
  } catch (e) {
    invalid(`${(e as Error).stack ?? e}`);
  } finally {
    for (const b of ["on", "off"] as const) {
      await sessions[b]?.close();
      rmSync(rootOf(b), { recursive: true, force: true });
    }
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
try {
  await connect();
  const found = names(await listed(PREFIX));
  if (Object.values(found).flat().length) throw new Error(`${PREFIX}* resources already exist, and this run did not create them: ${JSON.stringify(found)}`);
  mineToDelete = true;
  say("inventory, before anything is created: Workers", [workerOf("on"), workerOf("off"), workerOf("stale"), PROBE], "with their namespaces, D1", REGISTRY);
  mkdirSync(TMP, { recursive: true });
  for (const b of ["on", "off", "stale"] as const) {
    writeProject(b, false);
    await locked(() => put(b, "R24 v1"));
  }
  await putProbe();
  const l = await listed(OURS);
  ev.inventory = names(l);
  for (const b of ["on", "off"] as const) nsIds[b] = l.namespaces.find((n) => n.script === workerOf(b) && (n.class ?? n.name).includes("Shard"))!.id;
  say("inventory after the deploys, before any load:", ev.inventory);
  flush();
  await Promise.all([workerOf("on"), workerOf("off"), workerOf("stale"), PROBE].map(tail));
  await Promise.all([costs("on"), costs("off")]);
  await dryRuns("on");
  await dryRuns("off");
  say("writes:", writesOf);
  const both = async () => {
    await Promise.all([question1("on"), question1("off")]);
    await migration("on", "off", async (b) => {
      writeProject(b, true);
      await locked(() => put(b, "R24 v2"));
    });
  };
  // One part that fails does not stop the others: each is reported.
  const parts = await Promise.allSettled([both(), question2ab(), question2c()]);
  for (const p of parts) if (p.status === "rejected") invalid(`${(p.reason as Error).stack ?? p.reason}`);
  for (const w of [workerOf("on"), workerOf("off"), PROBE]) if (!alive[w] || Date.now() - alive[w]! > 40 * 60_000) invalid(`the tail of ${w} is dead`);
  await billed();
} catch (e) {
  invalid(`${(e as Error).stack ?? e}`);
} finally {
  for (const stop of stopTails) stop();
  finish();
  if (mineToDelete) await teardown().catch((e: Error) => say("TEARDOWN FAILED:", e.message));
  flush();
}
process.exit(ev.teardown?.gone ? 0 : 1);
