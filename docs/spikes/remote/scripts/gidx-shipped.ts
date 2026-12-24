// R29 (#248 slice 2d): global indexes as shipped. A small Ember app, deployed with the CLI's own `deploy` and this branch's
// runtime. The questions, the pass rules, the row count and the cleanup inventory are in ../gidx-shipped-r29.md (written before
// the run).
//
//   bun --conditions=@freecorps/ember-source run docs/spikes/remote/scripts/gidx-shipped.ts local    # `ember dev`, a small load
//   bun --conditions=@freecorps/ember-source run docs/spikes/remote/scripts/gidx-shipped.ts remote   # FreeCorps account
//   ... gidx-shipped.ts plan      # the remote deploy's dry run: it reads the account and creates nothing
//   ... gidx-shipped.ts destroy   # the teardown alone (idempotent)
//
// `remote` always tears down before it exits, after an error or a signal too. The run's name and admin token are in
// packages/cli/.tmp (gitignored, 0600) until then. `local` checks the driver and the rules, and measures the rows, not the platform.
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { loadavg } from "node:os";
import { join } from "node:path";
import { loadProject } from "../../../../packages/cli/src/config.ts";
import { CfClient, resolveToken } from "../../../../packages/cli/src/deploy/cf.ts";
import { deploy } from "../../../../packages/cli/src/deploy/index.ts";
import { destroy } from "../../../../packages/cli/src/destroy.ts";
import { dev, type DevSession } from "../../../../packages/cli/src/dev.ts";
import { init } from "../../../../packages/cli/src/init.ts";

const MODE = process.argv[2] ?? "";
if (!["local", "plan", "remote", "destroy"].includes(MODE)) throw new Error("usage: gidx-shipped.ts local|plan|remote|destroy");
const LOCAL = MODE === "local";
const TMP = join(import.meta.dir, "../../../../packages/cli/.tmp");
const STATE = join(TMP, "ember-bench-gidx-state.json");
const EVIDENCE = join(import.meta.dir, "../evidence");
const EV_FILE = join(EVIDENCE, `gidx-shipped-r29${LOCAL ? "-local" : ""}.json`);
const LOG_FILE = join(EVIDENCE, `gidx-shipped-r29${LOCAL ? "-local" : ""}-log.txt`);
const ACCOUNT_NAME = /freecorps/i;

/**
 * Two phases of writes: `orgs` tenants write `rows` indexed rows each, once a second, `seconds` times. `probers`: how many
 * probes are under way at a time, each a write of its own in one of those tenants, looked up until it is found.
 */
type Phase = { name: "steady" | "burst"; orgs: number; rows: number; seconds: number; probers: number };
const PHASES: Phase[] = LOCAL
  ? [{ name: "steady", orgs: 10, rows: 1, seconds: 10, probers: 2 }, { name: "burst", orgs: 40, rows: 10, seconds: 5, probers: 6 }]
  : [{ name: "steady", orgs: 100, rows: 1, seconds: 120, probers: 3 }, { name: "burst", orgs: 500, rows: 10, seconds: 10, probers: 60 }];
const ORGS = Math.max(...PHASES.map((p) => p.orgs));
/** Probes that a p99 needs, in each phase. */
const MIN_PROBES = LOCAL ? 10 : 300;
/** After the end of a phase, until every row has to be found. */
const SETTLE_MS = LOCAL ? 5_000 : 30_000;
type State = { id: string; adminToken: string; url: string; startedAt: number };
let st: State;
if (MODE !== "destroy") {
  if (MODE === "remote" && existsSync(STATE)) throw new Error("an earlier run was not torn down: run `gidx-shipped.ts destroy` first");
  st = { id: randomBytes(3).toString("hex"), adminToken: randomBytes(24).toString("base64url"), url: "", startedAt: Date.now() };
} else {
  if (!existsSync(STATE)) throw new Error("no run to tear down");
  st = JSON.parse(readFileSync(STATE, "utf8")) as State;
}
const PROJECT = `bench-gidx-${st.id}`;
const ENV = "run";
const WORKER = `ember-${PROJECT}-${ENV}`;
const REGISTRY = `ember-${PROJECT}-registry`;
const OURS = `ember-${PROJECT}-`;
const ROOT = join(TMP, `ember-${PROJECT}`);
if (!/^ember-bench-gidx-[0-9a-f]{6}-/.test(OURS)) throw new Error("not an ember-bench-gidx-* name");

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

const SCHEMA = `import { defineSchema, defineShard, defineTable, v } from "@freecorps/ember-server";
import { internal } from "./_generated/api";

// Placed in eastern North America whatever the first caller's location, as R20's, R21's and R28's objects were.
export default defineSchema({
  shards: { org: defineShard({ key: v.string(), locationHint: "enam" }) },
  tables: {
    /** \`at\`: the clock of the commit. */
    items: defineTable({ key: v.string(), phase: v.string(), at: v.number() }).index("by_key", ["key"], { global: true }),
    ticks: defineTable({ at: v.union(v.number(), v.null()), left: v.number(), rows: v.number(), phase: v.string(), late: v.number() }).index("by_at", ["at"]).due("at", internal.bench.tick, { batch: 1 }),
  },
});
`;
const CONFIG = `import { defineApp } from "@freecorps/ember-server";
export default defineApp({});
`;
const APP = `import { EmberError, v } from "@freecorps/ember-server";
import { internal } from "./_generated/api";
import { dueArgs, internalAction, internalMutation, internalQuery } from "./_generated/server";

/**
 * One second of a tenant's load, then the next, a second after this one was due: a late turn does not slow the load down. One that
 * is more than a second late writes the seconds it missed too (\`late\`): a row left at a time that has passed would be put off, with a backoff.
 */
export const tick = internalMutation({ args: dueArgs("ticks"), handler: (ctx, { ids }) => {
  for (const id of ids) {
    const { at, left, rows, phase, late } = ctx.db.get(id)!;
    let [next, n] = [at!, left];
    do {
      for (let j = 0; j < rows; j++) ctx.db.insert("items", { key: \`\${phase}:\${ctx.shard}:\${n}:\${j}\`, phase, at: ctx.now });
      [next, n] = [next + 1_000, n - 1];
    } while (n > 0 && next <= ctx.now + 20);
    ctx.db.patch(id, { at: n > 0 ? next : null, left: n, late: late + left - n - 1 });
  }
} });
export const start = internalMutation({ shard: "org", args: { at: v.number(), seconds: v.number(), rows: v.number(), phase: v.string() }, handler: (ctx, { at, seconds, rows, phase }) => void ctx.db.insert("ticks", { at, left: seconds, rows, phase, late: 0 }) });
export const put = internalMutation({ shard: "org", args: { key: v.string(), phase: v.string() }, handler: (ctx, a) => void ctx.db.insert("items", { ...a, at: ctx.now }) });
export const keys = internalQuery({ shard: "org", args: { phase: v.string() }, handler: (ctx, { phase }) => ctx.db.query("items").collect().filter((i) => i.phase === phase).map((i) => i.key) });
/** Rows of the load (no probes) by the second of their commit, what is still to come, and the seconds that a late turn wrote with its own. */
export const load = internalQuery({ shard: "org", args: { phase: v.string() }, handler: (ctx, { phase }) => {
  const seconds: Record<string, number> = {};
  for (const i of ctx.db.query("items").collect()) if (i.phase === phase && i.key.startsWith(phase + ":")) seconds[Math.floor(i.at / 1_000)] = (seconds[Math.floor(i.at / 1_000)] ?? 0) + 1;
  const ticks = ctx.db.query("ticks").collect();
  return { seconds, left: ticks.reduce((a, t) => a + t.left, 0), late: ticks.reduce((a, t) => a + (t.phase === phase ? t.late : 0), 0) };
} });
export const loads = internalAction({ args: { phase: v.string() }, handler: async (ctx, a) => await ctx.shards.fanOut("org", internal.bench.load, a, { concurrency: 32 }) as unknown[] });

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
/**
 * Writes a row and looks it up until it is found, again and again until \`until\`. All times are of this one clock. \`fromSend\`
 * began before the commit and \`fromAck\` after it, so the time from the commit to the lookup's answer is between the two.
 */
export const probe = internalAction({ args: { tag: v.string(), phase: v.string(), orgs: v.array(v.string()), until: v.number() }, handler: async (ctx, { tag, phase, orgs, until }) => {
  const out: Array<{ fromSend: number; fromAck: number; found: boolean; early: number; earlyMs: number }> = [];
  const lookups: number[] = [];
  let errors = 0;
  // Of the 1,000 Durable Object calls that an invocation may make.
  let calls = 0;
  for (let n = 0; Date.now() < until && calls < 700; n++) {
    const shard = orgs[n % orgs.length]!;
    const key = \`probe:\${tag}:\${n}\`;
    const sent = Date.now();
    await ctx.onShard(shard).runMutation(internal.bench.put, { key, phase });
    const acked = Date.now();
    calls++;
    let [found, early, earlyMs, now] = [false, 0, 0, acked];
    while (!found && now - acked < 10_000 && calls < 950) {
      const from = Date.now();
      calls++;
      try {
        const r = await ctx.directory.lookup("items.by_key", [key]);
        found = r.claimants.some((c) => c.shard === shard);
        now = Date.now();
        if (!found && r.complete) [early, earlyMs] = [early + 1, now - acked];
      } catch (e) {
        if (!(e instanceof EmberError)) throw e;
        errors++;
        now = Date.now();
      }
      lookups.push(now - from);
      if (!found) await wait(20);
    }
    out.push({ fromSend: now - sent, fromAck: now - acked, found, early, earlyMs });
    // At most 5 probes a second from each prober: what they write is bounded.
    await wait(sent + 200 - Date.now());
  }
  return { out, lookups, errors };
} });
/** Every row of a tenant, looked up once. */
export const sweep = internalAction({ args: { org: v.string(), phase: v.string() }, handler: async (ctx, { org, phase }) => {
  const mine = await ctx.onShard(org).runQuery(internal.bench.keys, { phase });
  const r = { n: mine.length, missing: 0, missingComplete: 0, others: 0, incomplete: 0, errors: 0 };
  for (let i = 0; i < mine.length; i += 10) {
    await Promise.all(mine.slice(i, i + 10).map(async (key) => {
      try {
        const page = await ctx.directory.lookup("items.by_key", [key]);
        const has = page.claimants.some((c) => c.shard === org);
        if (!page.complete) r.incomplete++;
        if (!has) r.missing++;
        if (!has && page.complete) r.missingComplete++;
        if (page.claimants.some((c) => c.shard !== org)) r.others++;
      } catch (e) {
        if (!(e instanceof EmberError)) throw e;
        r.errors++;
      }
    }));
  }
  return r;
} });
/** Whether the index is complete in every bucket that these keys go to. */
export const ready = internalAction({ args: {}, handler: async (ctx) => {
  const all = await Promise.all(Array.from({ length: 200 }, (_, i) => ctx.directory.lookup("items.by_key", [\`none:\${i}\`])));
  return all.every((r) => r.complete && r.claimants.length === 0);
} });
`;

function writeProject() {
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

// ------------------------------------------------------------------ transport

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

// ------------------------------------------------------------------ the questions

const org = (i: number) => `org:t${i}`;
type Probe = { fromSend: number; fromAck: number; found: boolean; early: number; earlyMs: number };
const spread = (xs: readonly number[]) => ({ n: xs.length, p50: pct(xs, 50), p99: pct(xs, 99), max: Math.max(...xs) });

/** The rows of a phase's load by the second of their commit, over every tenant. */
async function committed(phase: string) {
  const all = (await run(MAIN, "loads", { phase })) as Array<{ shard: string; ok: boolean; value: { seconds: Record<string, number>; left: number; late: number }; error?: unknown }>;
  const bad = all.filter((r) => !r.ok);
  if (bad.length) throw new Error(`${bad.length} shards did not answer: ${JSON.stringify(bad[0])}`);
  const seconds = new Map<number, number>();
  for (const r of all) for (const [s, n] of Object.entries(r.value.seconds)) seconds.set(Number(s), (seconds.get(Number(s)) ?? 0) + n);
  return { seconds, left: all.reduce((a, r) => a + r.value.left, 0), late: all.reduce((a, r) => a + r.value.late, 0) };
}

const writtenBy = async (orgs: readonly string[]) => {
  const out: number[] = [];
  await each(orgs, 25, async (o, i) => (out[i] = (await inspect(o)).rows.written));
  return out;
};
/** Rows that the plan expects of a phase: its table, for these tenants and seconds. Alarms count for Cloudflare alone. */
function estimate(p: Phase, probes: number) {
  const commits = p.orgs * p.seconds;
  const tenants = commits * (p.rows === 1 ? 14 : 57) + probes * 7;
  // 32 buckets: 10 rows go to about 9 of them. First contact: 3 rows for each tenant and bucket.
  const rest = commits * (p.rows + Math.min(p.rows, 9)) + probes * 2 + commits * 2 + (p.name === "steady" ? p.orgs : p.orgs - PHASES[0]!.orgs) * 32 * 3;
  return { tenants, all: tenants + rest };
}
/** The most rows that this run may write. */
const CEILING = 900_000;

/**
 * Before the burst: what is written so far, all of it (tenants, buckets, alarms), as Cloudflare counts it, against what the plan
 * expected of it. The burst's own estimate grows by the same factor, and does not start if the sum passes the ceiling, nor when
 * the count cannot be had. Index buckets have no counter that an operator could read, so the engine's is the tenants' only: a
 * count of Cloudflare's below that one is not whole yet.
 */
async function mayBurst(burst: Phase): Promise<boolean> {
  const engine = ev.steady.rowsWrittenByTenants as number;
  let written: number | null = null;
  if (LOCAL) written = engine;
  else {
    let last = -1;
    for (const from = Date.now(); written === null && Date.now() - from < 12 * 60_000; ) {
      await sleep(60_000);
      const now = (await billedRows())?.rowsWritten ?? -1;
      say("rows written so far, as Cloudflare counts them:", now);
      // It lags some minutes: whole once it no longer grows.
      if (now >= engine && now - last <= now * 0.005) written = now;
      last = now;
    }
  }
  const boots = ORGS * (120 + 14 + 2 + 3);
  const planned = LOCAL ? estimate(PHASES[0]!, ev.steady.probes).tenants : boots + estimate(PHASES[0]!, ev.steady.probes).all;
  const atMost = estimate(burst, burst.probers * 5 * burst.seconds).all;
  const factor = written === null ? null : Math.max(1, written / planned);
  const total = written === null ? null : Math.round(written + atMost * factor!);
  ev.budget = { engineTenantsSteady: engine, written, planned, factor, burstEstimate: atMost, total, ceiling: CEILING };
  say("before the burst:", ev.budget);
  flush();
  if (total !== null && total <= CEILING) return true;
  invalid(total === null ? "the burst was not started: Cloudflare's count of the rows did not settle, so the ceiling could not be checked" : `the burst was not started: with it the run would write about ${total} rows, over ${CEILING}`);
  return false;
}

async function phase(p: Phase) {
  const orgs = Array.from({ length: p.orgs }, (_, i) => org(i));
  const rate = p.orgs * p.rows;
  // On a whole second, so that the seconds of the commits are those of the plan.
  const at = Math.ceil((Date.now() + (LOCAL ? 3_000 : 25_000)) / 1_000) * 1_000;
  const before = await writtenBy(orgs);
  await each(orgs, 25, (o, i) => run(o, "start", { at: at + Math.floor((i * 700) / p.orgs), seconds: p.seconds, rows: p.rows, phase: p.name }));
  if (Date.now() > at) return invalid(`${p.name}: the tenants were not ready before the load's start`);
  await sleepUntil(at + 200);
  const end = at + p.seconds * 1_000;
  const probes: Probe[] = [];
  const lookups: number[] = [];
  const colos = new Set<string>();
  let errors = 0;
  await Promise.all(Array.from({ length: p.probers }, async (_, k) => {
    // The probers' tenants are apart, and are those of the load.
    const mine = orgs.filter((_, i) => i % p.probers === k);
    for (let n = 0; Date.now() < end - 500; n++) {
      const r = (await admin("run", mine[0]!, { fn: "bench:probe", args: { tag: `${p.name}:${k}:${n}`, phase: p.name, orgs: mine, until: Math.min(end - 200, Date.now() + 20_000) } }, (c) => colos.add(c))).value as { out: Probe[]; lookups: number[]; errors: number };
      probes.push(...r.out);
      lookups.push(...r.lookups);
      errors += r.errors;
    }
  }));
  // Now, while the objects are awake: the counters are of an instance, and begin again with it.
  await sleepUntil(end + 1_500);
  const tenants = (await writtenBy(orgs)).map((n, i) => (n >= before[i]! ? n - before[i]! : n)).reduce((a, n) => a + n, 0);
  await sleepUntil(end + SETTLE_MS);
  const swept = { n: 0, missing: 0, missingComplete: 0, others: 0, incomplete: 0, errors: 0 };
  const from = Date.now();
  await each(orgs, 10, async (o) => {
    const r = (await run(o, "sweep", { org: o, phase: p.name })) as typeof swept;
    for (const k of Object.keys(swept) as Array<keyof typeof swept>) swept[k] += r[k];
  });
  const sweepMs = Date.now() - from;
  const { seconds, left, late } = await committed(p.name);
  const perSecond = Array.from({ length: p.seconds }, (_, i) => seconds.get(at / 1_000 + i) ?? 0);
  const all = [...seconds.values()].reduce((a, n) => a + n, 0);
  const [bySend, byAck] = [spread(probes.map((x) => x.fromSend)), spread(probes.map((x) => x.fromAck))];
  const early = probes.filter((x) => x.early > 0).map((x) => x.earlyMs);
  const got = {
    offeredPerSecond: rate, acceptedPerSecond: perSecond, accepted: all, left, lateSeconds: late, colos: [...colos].sort(), probes: probes.length, notFound: probes.filter((x) => !x.found).length,
    commitToLookup: { fromSend: bySend, fromAck: byAck }, lookupMs: spread(lookups), lookupErrors: errors,
    completeWithoutTheRow: { probes: early.length, lastMsAfterAck: early.length ? Math.max(...early) : null },
    sweep: { afterMs: from - end, tookMs: sweepMs, ...swept },
    rowsWrittenByTenants: tenants, estimateOfTenants: estimate(p, probes.length).tenants, loadAverage: loadavg().map((x) => Math.round(x)),
  };
  ev[p.name] = got;
  say(`${p.name}:`, got);
  flush();
  // The load has to be the load that is claimed.
  const planned = rate * p.seconds;
  if (left !== 0 || all !== planned) return invalid(`${p.name}: ${all} of ${planned} rows were committed (${left} turns are missing)`);
  if (perSecond.reduce((a, n) => a + n, 0) < planned * 0.95 || Math.min(...perSecond) < rate * 0.8) return invalid(`${p.name}: the load did not reach ${rate} rows a second: ${perSecond}`);
  if (probes.length < MIN_PROBES) return invalid(`${p.name}: ${probes.length} probes are too few for a p99`);
  check(p.name, "from before the write is sent to the answer that has the row: p99 under 1 s, and every probe found", bySend.p99 < 1_000 && got.notFound === 0, { fromSend: bySend, fromAck: byAck, notFound: got.notFound });
  check(p.name, `${SETTLE_MS / 1_000} s after the last write, a lookup of each row finds it in its tenant and in no other`, swept.n === planned + probes.length && swept.missing === 0 && swept.others === 0 && swept.errors === 0, swept);
  check(p.name, `and none of those lookups says complete without the row`, swept.missingComplete === 0, swept);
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
  // A new index is complete once the deploy's walk is done.
  for (let i = 0; !(await run(MAIN, "ready")); i++) {
    if (i === 30) return invalid("the index did not become complete before the load");
    await sleep(1_000);
  }
  // Every tenant exists before the load: its first boot is not what is measured.
  await each(Array.from({ length: ORGS }, (_, i) => org(i)), 25, (o) => run(o, "put", { key: `warm:${o}`, phase: "warm" }));
  await sleep(LOCAL ? 1_000 : 15_000);
  const [steady, burst] = [PHASES[0]!, PHASES[1]!];
  await phase(steady);
  if (ev.invalid.length || !(await mayBurst(burst))) return;
  await phase(burst);
}
const passed = () => (ev.checks as Check[]).every((c) => c.ok) && ev.invalid.length === 0;

if (LOCAL) {
  process.env.EMBER_ADMIN_TOKEN = st.adminToken;
  writeProject();
  const session: DevSession = await dev(loadProject(ROOT), { port: 0, persist: false, log: (l) => say(`  dev: ${l}`) });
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

if (MODE === "plan") {
  await connect();
  writeProject();
  try {
    const r = await deploy(loadProject(ROOT), { env: ENV, adminToken: st.adminToken, registryName: REGISTRY, token, dryRun: true, log: (l) => say(`  deploy: ${l}`) });
    say("the deploy's dry run went through; rows can be counted:", { bindings: r.plan.metadata.bindings.length, resourcesOfThisRun: names(await listed(OURS)), billed: await billedRows() });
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
  const found = names(await listed("ember-bench-gidx-"));
  if (Object.values(found).flat().length) throw new Error(`ember-bench-gidx-* resources already exist, and this run did not create them: ${JSON.stringify(found)}`);
  mkdirSync(TMP, { recursive: true });
  writeFileSync(STATE, JSON.stringify(st), { mode: 0o600 });
  writeProject();
  await doDeploy("the app with its global index");
  ev.inventory = names(await listed(OURS));
  say("inventory after the first deploy, before any load:", ev.inventory);
  flush();
  await questions();
  // Cloudflare's own count lags some minutes.
  await sleep(300_000);
  ev.billed = await billedRows();
  say("rows as Cloudflare counted them:", ev.billed);
} catch (e) {
  invalid(`${(e as Error).stack ?? e}`);
} finally {
  flush();
  clean = await teardown();
}
say(passed() ? "remote: every check passed" : "remote: NOT every check passed (or the run is invalid)");
flush();
process.exit(passed() && clean ? 0 : 1);
