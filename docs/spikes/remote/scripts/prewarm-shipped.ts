// R30 (#243): the pre-warm as shipped. A small Ember app with Better Auth organizations, deployed with the CLI's own `deploy`
// and this branch's runtime. The questions, the pass rules, the row count and the cleanup inventory are in ../prewarm-shipped-r30.md
// (written before the run).
//
//   bun --conditions=@freecorps/ember-source run docs/spikes/remote/scripts/prewarm-shipped.ts local    # `ember dev`, a few orgs
//   bun --conditions=@freecorps/ember-source run docs/spikes/remote/scripts/prewarm-shipped.ts remote   # FreeCorps account
//   ... prewarm-shipped.ts plan      # the remote deploy's dry run: it reads the account and creates nothing
//   ... prewarm-shipped.ts destroy   # the teardown alone (idempotent)
//
// `remote` always tears down before it exits, after an error or a signal too. The run's name and admin token are in
// packages/cli/.tmp (gitignored, 0600) until then. `local` checks the driver and the rules, not the platform.
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { loadavg } from "node:os";
import { join } from "node:path";
import { loadProject } from "../../../../packages/cli/src/config.ts";
import { CfClient, resolveToken } from "../../../../packages/cli/src/deploy/cf.ts";
import { deploy } from "../../../../packages/cli/src/deploy/index.ts";
import { destroy } from "../../../../packages/cli/src/destroy.ts";
import { dev, type DevSession } from "../../../../packages/cli/src/dev.ts";
import { init } from "../../../../packages/cli/src/init.ts";
import { EmberClient, type FunctionReference } from "../../../../packages/client/src/index.ts";

const MODE = process.argv[2] ?? "";
if (!["local", "plan", "remote", "destroy"].includes(MODE)) throw new Error("usage: prewarm-shipped.ts local|plan|remote|destroy");
const LOCAL = MODE === "local";
const TMP = join(import.meta.dir, "../../../../packages/cli/.tmp");
const STATE = join(TMP, "ember-bench-prewarm-state.json");
const EVIDENCE = join(import.meta.dir, "../evidence");
const EV_FILE = join(EVIDENCE, `prewarm-shipped-r30${LOCAL ? "-local" : ""}.json`);
const LOG_FILE = join(EVIDENCE, `prewarm-shipped-r30${LOCAL ? "-local" : ""}-log.txt`);
const ACCOUNT_NAME = /freecorps/i;

/**
 * Organizations of each cell (client by pre-warm): each is asked once while it sleeps, and once more awake. How many the first
 * question needs was simulated before the run, from the spread of an earlier harness (../prewarm-shipped-r30.md).
 */
const PER_CELL = LOCAL ? { unknown: 5, known: 5 } : { unknown: 200, known: 60 };
/** The cells take turns in this many blocks, each with its share of every cell in a shuffled order: a drift meets all four. */
const BLOCKS = LOCAL ? 5 : 20;
/**
 * An organization is left alone this long before its trial: R8's wakes were after about 75 s, workerd evicts after about 10 s,
 * and the Worker wakes no shard that it reached in the last 30 s.
 */
const IDLE_MS = LOCAL ? 32_000 : 100_000;
type State = { id: string; adminToken: string; url: string; startedAt: number };
let st: State;
if (MODE !== "destroy") {
  if (MODE === "remote" && existsSync(STATE)) throw new Error("an earlier run was not torn down: run `prewarm-shipped.ts destroy` first");
  st = { id: randomBytes(3).toString("hex"), adminToken: randomBytes(24).toString("base64url"), url: "", startedAt: Date.now() };
} else {
  if (!existsSync(STATE)) throw new Error("no run to tear down");
  st = JSON.parse(readFileSync(STATE, "utf8")) as State;
}
const PROJECT = `bench-prewarm-${st.id}`;
const ENV = "run";
const WORKER = `ember-${PROJECT}-${ENV}`;
const REGISTRY = `ember-${PROJECT}-registry`;
const OURS = `ember-${PROJECT}-`;
const ROOT = join(TMP, `ember-${PROJECT}`);
if (!/^ember-bench-prewarm-[0-9a-f]{6}-/.test(OURS)) throw new Error("not an ember-bench-prewarm-* name");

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
/** The commit that runs, which is what is deployed: nothing under packages/ may differ from it. */
const git = (...args: string[]) => execFileSync("git", args, { cwd: import.meta.dir, encoding: "utf8" }).trim();
if (!old) {
  if (git("status", "--porcelain", "--", ":/packages", ":/bun.lock", ":/package.json")) throw new Error("packages/ differs from its commit: what would be deployed has no name");
  ev.commit = git("rev-parse", "HEAD");
  ev.runtimeCommit = git("log", "-1", "--format=%H", "--", ":/packages");
  ev.load = { start: loadavg() };
}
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

const FILES: Record<string, string> = {
  "ember/schema.ts": `import { defineSchema, defineShard, defineTable, v } from "@freecorps/ember-server";
// Placed in eastern North America whatever the first caller's location, as the objects of R20, R21, R28 and R29 were.
export default defineSchema({
  shards: { org: defineShard({ key: v.string(), locationHint: "enam" }) },
  tables: { notes: defineTable({ n: v.number(), text: v.string() }).index("by_n", ["n"]) },
});
`,
  "ember/bench.ts": `import { fromAuth, mutation, query } from "./_generated/server";
export const seed = mutation({ shard: { org: fromAuth("org") }, args: {}, handler: (ctx) => { for (let n = 0; n < 20; n++) ctx.db.insert("notes", { n, text: "synthetic note " + n }); } });
export const first = query({ shard: { org: fromAuth("org") }, args: {}, handler: (ctx) => ctx.db.query("notes").withIndex("by_n").take(20).map((x) => x.n) });
`,
  "ember/auth.config.ts": `import { defineAuth } from "@freecorps/ember-auth";
import { organization } from "better-auth/plugins";
export default defineAuth({
  emailAndPassword: { enabled: true },
  // No limiter: every sign-in of the run comes from one address.
  rateLimit: { enabled: false },
  plugins: [organization()],
  ember: {
    // The two groups of the run, told apart by the app's own mapping: a token of the group "off" names no shard to wake.
    claims: ({ user, session }): { warmOrg?: string } => (user.name.startsWith("on ") && session.activeOrganizationId ? { warmOrg: session.activeOrganizationId } : {}),
    prewarm: { org: "warmOrg" },
  },
});
`,
  "ember/ember.config.ts": `import { defineApp } from "@freecorps/ember-server";
export default defineApp({});
`,
};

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
  for (const [f, text] of Object.entries(FILES)) writeFileSync(join(ROOT, f), text);
  // What `npm install better-auth` would put there: the copy that the auth package uses.
  mkdirSync(join(ROOT, "node_modules"), { recursive: true });
  symlinkSync(realpathSync(join(import.meta.dir, "../../../../packages/auth/node_modules/better-auth")), join(ROOT, "node_modules/better-auth"));
}

// ------------------------------------------------------------------ transport

async function admin(path: string, shard: string, body?: unknown): Promise<any> {
  const url = new URL(`/api/_ember/${path}`, st.url);
  if (!body) url.searchParams.set("shard", shard);
  const res = await fetch(url, { method: body ? "POST" : "GET", headers: { authorization: `Bearer ${st.adminToken}`, "content-type": "application/json" }, ...(body ? { body: JSON.stringify({ ...body, shard }) } : {}), signal: AbortSignal.timeout(60_000) });
  const text = await res.text();
  const out = JSON.parse(text) as any;
  if (!res.ok || !out.ok) throw new Error(`${path} ${shard}: ${res.status} ${JSON.stringify(out.error ?? out).slice(0, 300)}`);
  return out;
}
const inspect = async (shard: string) => (await admin("inspect", shard)).shard as { rows: { written: number }; stats: { prewarms: number } };
async function auth(path: string, o: { body?: unknown; session?: string } = {}) {
  const res = await fetch(new URL(`/api/auth${path}`, st.url), {
    method: o.body === undefined ? "GET" : "POST",
    headers: { origin: new URL(st.url).origin, ...(o.body === undefined ? {} : { "content-type": "application/json" }), ...(o.session ? { authorization: `Bearer ${o.session}` } : {}) },
    ...(o.body === undefined ? {} : { body: JSON.stringify(o.body) }),
    signal: AbortSignal.timeout(60_000),
  });
  const json = (await res.json().catch(() => null)) as any;
  if (!res.ok) throw new Error(`auth ${path}: ${res.status} ${JSON.stringify(json).slice(0, 200)}`);
  return { json, session: res.headers.get("set-auth-token"), colo: res.headers.get("cf-ray")?.split("-")[1] ?? "local" };
}
/**
 * Waits until the address answered every probe for `quietMs`: a new workers.dev name is served in some places before others, and
 * Cloudflare's own 404 page answers in the rest (the first attempt's setup met one 1.4 s after the deploy). Only before the
 * setup: no request of the setup or of a trial is ever sent again.
 */
async function served(url: string, quietMs: number, maxMs: number) {
  const started = Date.now();
  let [since, probes, refused] = [started, 0, 0];
  while (Date.now() - since < quietMs) {
    if (Date.now() - started > maxMs) throw new Error(`the address does not answer everywhere after ${maxMs / 1000} s (${refused} of ${probes} probes refused)`);
    const ok = await Promise.all(Array.from({ length: 8 }, () => fetch(new URL("/health", url), { headers: { connection: "close" }, signal: AbortSignal.timeout(10_000) }).then(async (r) => r.status === 200 && ((await r.json()) as { ok?: boolean }).ok === true).catch(() => false)));
    probes += ok.length;
    const no = ok.filter((x) => !x).length;
    if (no) [refused, since] = [refused + no, Date.now()];
    await sleep(500);
  }
  return { probes, refused, afterMs: since - started, quietMs };
}
/** `f` over `xs`, `k` at a time. */
async function each<T>(xs: readonly T[], k: number, f: (x: T, i: number) => Promise<unknown>) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(k, xs.length) }, async () => {
    for (let i = next++; i < xs.length; i = next++) await f(xs[i]!, i);
  }));
}
const pct = (xs: readonly number[], p: number) => [...xs].sort((a, b) => a - b)[Math.max(0, Math.ceil((p / 100) * xs.length) - 1)] ?? NaN;

// ------------------------------------------------------------------ the questions

/** `unknown`: the client learns its shard from the token (`fromAuth`). `known`: the app names it, so its socket opens during the token request. */
type Cell = { client: "unknown" | "known"; prewarm: boolean };
const CELLS: Cell[] = [{ client: "unknown", prewarm: true }, { client: "unknown", prewarm: false }, { client: "known", prewarm: true }, { client: "known", prewarm: false }];
const nameOf = (c: Cell) => `${c.client}, ${c.prewarm ? "on" : "off"}`;
/** The cell of each trial, in the order they run. */
function turns(): Cell[] {
  const block = CELLS.flatMap((c) => Array.from({ length: PER_CELL[c.client] / BLOCKS }, () => c));
  const rnd = seededRandom(0x51ed270b);
  return Array.from({ length: BLOCKS }, () => block.map((c) => ({ c, at: rnd() })).sort((a, b) => a.at - b.at).map((x) => x.c)).flat();
}
type Tenant = { org: string; email: string; password: string; seeded: number; readyAt: number };
/** One client, from the start of its token request to its first value. */
type Sample = { ms: number; token: number; colo: string };
type Trial = Cell & { idleMs: number; cold: Sample; warm: Sample; signInMs: number; prewarms: number; writtenSinceStart: number; seeded: number };

/** What the app's generated `api.bench.first` is: its shard is the token's `org` claim. */
const first = { [Symbol.for("ember.functionName")]: "bench:first", [Symbol.for("ember.functionShard")]: { kind: "org", fromClaim: "org" } } as unknown as FunctionReference<"query">;

async function makeTenant(i: number, c: Cell): Promise<Tenant> {
  const [email, password] = [`u${i}-${st.id}@bench.example`, randomBytes(12).toString("base64url")];
  const session = (await auth("/sign-up/email", { body: { email, password, name: `${c.prewarm ? "on" : "off"} ${i}` } })).session!;
  const org = (await auth("/organization/create", { session, body: { name: `Org ${i}`, slug: `o${i}-${st.id}` } })).json.id as string;
  // This wakes the shards of the group "on" too, long before their trials.
  const jwt = (await auth("/token", { session })).json.token as string;
  const res = await fetch(new URL("/api/mutation", st.url), { method: "POST", headers: { authorization: `Bearer ${jwt}`, "content-type": "application/json" }, body: JSON.stringify({ fn: "bench:seed", args: {}, shard: `org:${org}` }) });
  if (!res.ok) throw new Error(`seed: ${res.status} ${(await res.text()).slice(0, 200)}`);
  const seeded = (await inspect(`org:${org}`)).rows.written;
  return { org, email, password, seeded, readyAt: Date.now() };
}

/** A new client. Both groups send the same requests: only the claims of their tokens differ. */
async function firstValue(t: Tenant, c: Cell, session: string): Promise<Sample> {
  let [token, colo] = [NaN, ""];
  const started = performance.now();
  const client = new EmberClient({
    url: st.url,
    auth: async () => {
      const at = performance.now();
      const r = await auth("/token", { session });
      if (Number.isNaN(token)) [token, colo] = [performance.now() - at, r.colo];
      return r.json.token as string;
    },
  });
  try {
    const value = await new Promise<unknown>((ok, no) => {
      const timer = setTimeout(() => no(new Error("no value in 30 s")), 30_000);
      client.subscribe(first, {}, c.client === "known" ? { shard: `org:${t.org}` } : {}, (u) => {
        if (u.status === "success") (clearTimeout(timer), ok(u.value));
        else if (u.status === "error") (clearTimeout(timer), no(u.error));
      });
    });
    const ms = performance.now() - started;
    if ((value as number[]).length !== 20) throw new Error(`a wrong answer: ${JSON.stringify(value)}`);
    return { ms, token, colo };
  } finally {
    client.close();
  }
}

/** mulberry32: the same seed gives the same numbers, so the same samples give the same interval. */
function seededRandom(seed: number) {
  let a = seed | 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
}
/** `f` of the medians of `groups`, with a 95 % bootstrap interval. */
function interval(groups: readonly (readonly number[])[], f: (...medians: number[]) => number) {
  const rnd = seededRandom(0x9e3779b9);
  const draw = (xs: readonly number[]) => pct(xs.map(() => xs[Math.floor(rnd() * xs.length)]!), 50);
  const ds = Array.from({ length: 4_000 }, () => f(...groups.map(draw)));
  return { median: +f(...groups.map((xs) => pct(xs, 50))).toFixed(1), low: +pct(ds, 2.5).toFixed(1), high: +pct(ds, 97.5).toFixed(1) };
}
const medianDiff = (a: readonly number[], b: readonly number[]) => interval([a, b], (x, y) => x - y);
const dist = (xs: readonly number[]) => ({ n: xs.length, p50: +pct(xs, 50).toFixed(1), p95: +pct(xs, 95).toFixed(1), min: +Math.min(...xs).toFixed(1), max: +Math.max(...xs).toFixed(1) });

async function questions() {
  const order = turns();
  const count = order.length;
  const tenants: Tenant[] = [];
  await each(Array.from({ length: count }), 4, async (_, i) => (tenants[i] = await makeTenant(i, order[i]!)));
  ev.setup = { organizations: count, rowsWrittenInTheirShards: tenants.reduce((a, t) => a + t.seeded, 0) };
  say("setup:", ev.setup);
  const trials: Trial[] = (ev.trials = []);
  for (let i = 0; i < count; i++) {
    const c = order[i]!;
    const t = tenants[i]!;
    await sleepUntil(t.readyAt + IDLE_MS);
    const at = performance.now();
    const session = (await auth("/sign-in/email", { body: { email: t.email, password: t.password } })).session!;
    const signInMs = performance.now() - at;
    await auth("/organization/set-active", { session, body: { organizationId: t.org } });
    const idleMs = Date.now() - t.readyAt;
    const cold = await firstValue(t, c, session);
    const warm = await firstValue(t, c, session);
    // Counters of the object's instance: one that wrote nothing is not the one that the setup wrote with.
    const after = await inspect(`org:${t.org}`);
    trials.push({ ...c, idleMs, cold, warm, signInMs, prewarms: after.stats.prewarms, writtenSinceStart: after.rows.written, seeded: t.seeded });
    if (i % 20 === 19) (say(`${i + 1} of ${count} trials`), flush());
  }

  const of = (c: Cell) => trials.filter((x) => x.client === c.client && x.prewarm === c.prewarm);
  const asleep = trials.filter((x) => x.writtenSinceStart < x.seeded);
  ev.cells = Object.fromEntries(CELLS.map((c) => [nameOf(c), { cold: dist(of(c).map((x) => x.cold.ms)), warm: dist(of(c).map((x) => x.warm.ms)), token: dist(of(c).map((x) => x.cold.token)), asleep: of(c).filter((x) => asleep.includes(x)).length, prewarmed: of(c).filter((x) => x.prewarms > 0).length }]));
  ev.colos = [...new Set(trials.flatMap((x) => [x.cold.colo, x.warm.colo]))].sort();
  for (const [k, v] of Object.entries(ev.cells)) say(k, v);

  // Whether the run measured what it says.
  for (const c of CELLS) if (of(c).filter((x) => asleep.includes(x)).length < 0.9 * PER_CELL[c.client]) invalid(`${nameOf(c)}: fewer than 90 % of its shards were asleep`);
  // The other client's socket may reach the shard first, and then there is nothing to wake: counted above, no rule.
  const [slept, woken] = [of(CELLS[0]!).filter((x) => asleep.includes(x)), of(CELLS[0]!).filter((x) => asleep.includes(x) && x.prewarms > 0)];
  if (woken.length < 0.95 * slept.length) invalid(`${nameOf(CELLS[0]!)}: only ${woken.length} of ${slept.length} sleeping shards were woken by the Worker`);
  if (trials.some((x) => !x.prewarm && x.prewarms > 0)) invalid("a trial with the pre-warm off woke its shard");

  const cells = (client: Cell["client"]) => {
    const [on, off] = [of({ client, prewarm: true }), of({ client, prewarm: false })];
    const [coldOn, coldOff] = [on.map((x) => x.cold.ms), off.map((x) => x.cold.ms)];
    // The second client of a trial finds the shard awake in both groups: one set of times.
    const warm = [...on, ...off].map((x) => x.warm.ms);
    return {
      saved: medianDiff(coldOff, coldOn),
      penaltyOff: medianDiff(coldOff, warm),
      penaltyOn: medianDiff(coldOn, warm),
      // Under 0: the penalty that is left is less than half of the one without the pre-warm.
      overHalf: interval([coldOn, coldOff, warm], (a, b, w) => a - w - (b - w) / 2),
    };
  };
  const [unknown, known] = [cells("unknown"), cells("known")];
  const got = (r: ReturnType<typeof cells>) => ({ savedMs: r.saved, penaltyOffMs: r.penaltyOff, penaltyOnMs: r.penaltyOn, overHalfMs: r.overHalf });
  check("1a", "a client that learns its shard from the token: the first value of a sleeping shard comes sooner with the pre-warm (the whole 95 % interval above 0)", unknown.saved.low > 0, got(unknown));
  const half = unknown.overHalf;
  check("1b", `its cold penalty is at most half of the one without it (the whole 95 % interval at or under 0): ${half.high <= 0 ? "shown" : half.low > 0 ? "it is more than half" : "undecided"}`, half.high <= 0, half);
  check("2", "a client that knows its shard: not slower with it (the 95 % interval is not all below 0)", known.saved.high >= 0, got(known));
  const token = medianDiff(trials.filter((x) => x.prewarm).map((x) => x.cold.token), trials.filter((x) => !x.prewarm).map((x) => x.cold.token));
  check("3", "the token request takes no longer with it: the median's difference is under 10 ms, or its 95 % interval has 0 in it", token.median < 10 || token.low <= 0, token);
  ev.load.end = loadavg();
  ev.signIn = dist(trials.map((x) => x.signInMs));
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
  // Of any run of this script: how many of each kind.
  const ofAnyRun = Object.fromEntries(Object.entries(names(await listed("ember-bench-prewarm-"))).map(([k, v]) => [k, v.length]));
  ev.teardown = { at: new Date().toISOString(), before: names(before), after, ofAnyRun, gone };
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

/** On a laptop the times are noise, and there is no network for a wake to hide behind: `local` asks only whether the run is valid. */
const passed = () => (LOCAL || (ev.checks as Check[]).every((c) => c.ok)) && ev.invalid.length === 0;

if (LOCAL) {
  process.env.EMBER_ADMIN_TOKEN = st.adminToken;
  writeProject();
  const session: DevSession = await dev(loadProject(ROOT), { port: 0, persist: false, log: (l) => say(`  dev: ${l}`) });
  st.url = session.url.origin;
  try {
    // An address that answers one probe in three with a page of another server for its first 3 s: the wait ends 2 s after the last.
    const until = Date.now() + 3_000;
    let n = 0;
    const late = Bun.serve({ port: 0, fetch: () => (Date.now() < until && n++ % 3 === 0 ? new Response("<!DOCTYPE html>", { status: 404 }) : Response.json({ ok: true })) });
    const gate = await served(late.url.origin, 2_000, 20_000);
    await late.stop(true);
    if (!gate.refused || gate.afterMs < 2_000) invalid(`the wait for the address did not see its refusals: ${JSON.stringify(gate)}`);
    ev.served = { lateAddress: gate, dev: await served(st.url, 1_000, 20_000) };
    say("the address answers:", ev.served);
    await questions();
  } catch (e) {
    invalid(`${(e as Error).stack ?? e}`);
  } finally {
    await session.close();
    rmSync(ROOT, { recursive: true, force: true });
    flush();
  }
  say(passed() ? "local: a valid run (its times are not judged)" : "local: INVALID");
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
  const found = names(await listed("ember-bench-prewarm-"));
  if (Object.values(found).flat().length) throw new Error(`ember-bench-prewarm-* resources already exist, and this run did not create them: ${JSON.stringify(found)}`);
  mkdirSync(TMP, { recursive: true });
  writeFileSync(STATE, JSON.stringify(st), { mode: 0o600 });
  writeProject();
  await doDeploy("the app with organizations");
  ev.inventory = names(await listed(OURS));
  say("inventory after the first deploy, before any trial:", ev.inventory);
  flush();
  ev.served = await served(st.url, 60_000, 600_000);
  say("the address answers:", ev.served);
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
