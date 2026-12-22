// R25 (#493 slice 3): what R24 did not measure or could not judge. The questions, the rules, the limits and the cleanup
// inventory are in ../turn-guard-r25.md (written before the run). The account's part of this file is R24's (turn-guard.ts).
//
//   bun --conditions=@freecorps/ember-source run docs/spikes/remote/scripts/turn-guard-2.ts local     # `ember dev`, and each rule failing
//   bun --conditions=@freecorps/ember-source run docs/spikes/remote/scripts/turn-guard-2.ts remote    # FreeCorps account
//   ... turn-guard-2.ts destroy <run id>    # the teardown alone, by the run's own prefix (idempotent)
//
// `remote` tears down before it exits, whatever happened.
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { loadProject } from "../../../../packages/cli/src/config.ts";
import { CfClient, resolveToken } from "../../../../packages/cli/src/deploy/cf.ts";
import { deploy } from "../../../../packages/cli/src/deploy/index.ts";
import { destroy } from "../../../../packages/cli/src/destroy.ts";
import { dev, type DevSession } from "../../../../packages/cli/src/dev.ts";
import { init } from "../../../../packages/cli/src/init.ts";
import { streamLogs, type TailEvent } from "../../../../packages/cli/src/logs.ts";
import { makeIdMicros } from "../../../../packages/server/src/ids.ts";
import { meta, tablesOf, verdict, type Case, type Verdict } from "./turn-guard-judge.ts";

const MODE = process.argv[2] ?? "";
if (!["local", "remote", "destroy"].includes(MODE)) throw new Error("usage: turn-guard-2.ts local|remote|destroy <run id>");
const LOCAL = MODE === "local";
const RUN = MODE === "destroy" ? (process.argv[3] ?? "") : randomBytes(3).toString("hex");
if (!/^[0-9a-f]{6}$/.test(RUN)) throw new Error("not a run id");
const PREFIX = "ember-bench-tg-";
const OURS = `${PREFIX}${RUN}-`;
const REGISTRY = `${OURS}registry`;
const ENV = "run";
const HERE = import.meta.dirname;
const TMP = join(HERE, "../../../../packages/cli/.tmp");
const EVIDENCE = join(HERE, "../evidence");
const FILE = `turn-guard-r25${LOCAL ? "-local" : ""}`;
const RUNTIME = join(HERE, "../../../../packages/runtime/src");
const TOKEN = randomBytes(24).toString("base64url"); // memory only
const MAX_MS = 60 * 60_000;
const started = Date.now();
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
/** A half-written state with the guard ends the run: it is a finding. */
let stopped = "";
const goOn = () => {
  if (stopped) throw new Error(`stopped: ${stopped}`);
  if (Date.now() - started > MAX_MS) throw new Error("over the plan's time limit");
};

// ------------------------------------------------------------------ the app

const SCHEMA = `import { defineSchema, defineShard, defineTable, v } from "@freecorps/ember-server";
import { internal } from "./_generated/api";
export default defineSchema({
  shards: { org: defineShard({ key: v.string(), locationHint: "enam" }) },
  tables: {
    notes: defineTable({ tag: v.string(), n: v.number(), body: v.string() }).index("by_tag", ["tag"]),
    wakes: defineTable({ at: v.union(v.number(), v.null()), deliveries: v.number() }).index("by_at", ["at"]).due("at", internal.bench.wake, { batch: 10 }),
    ran: defineTable({ tag: v.string() }),
  },
});
`;
const APP = `import { v } from "@freecorps/ember-server";
import { internal } from "./_generated/api";
import { dueArgs, internalMutation, internalQuery, mutation, type MutationCtx } from "./_generated/server";
import { here, mark, type Arm } from "./hook";

const put = (ctx: MutationCtx, tag: string, n: number) => ctx.db.insert("notes", { tag, n, body: "synthetic" });
/** Every shard starts with these rows; the import deletes the second one. */
export const seed = mutation({ args: {}, handler: (ctx) => { put(ctx, "base", 0); return ctx.db.insert("notes", { tag: "gone", n: 0, body: "synthetic" }); } });
export const wakeAt = internalMutation({ args: { at: v.number() }, handler: (ctx, { at }) => { for (let i = 0; i < 3; i++) ctx.db.insert("wakes", { at, deliveries: 0 }); } });
export const wake = internalMutation({ args: dueArgs("wakes"), handler: (ctx, { ids }) => {
  mark();
  for (const id of ids) ctx.db.patch(id, { at: null, deliveries: ctx.db.get(id)!.deliveries + 1 });
  put(ctx, "woken", ids.length);
} });
/** The job that is killed on every try until its shard's time (the hook). */
export const stuckAt = internalMutation({ args: { at: v.number() }, handler: (ctx, { at }) => void ctx.scheduler.runAt(at, internal.bench.stuck, {}) });
export const stuck = internalMutation({ args: {}, handler: (ctx) => { mark(); ctx.db.insert("ran", { tag: "stuck" }); } });

// The driver's own. \`nonce\`: never answered from a cache.
export const armKill = internalQuery({ args: { arm: v.any(), nonce: v.number() }, handler: (ctx, { arm }) => { ctx.db.query("notes").first(); return here.arm(arm as Arm); } });
export const look = internalQuery({ args: { nonce: v.number() }, handler: (ctx) => { ctx.db.query("notes").first(); return here.look(); } });
`;
/** `late` and `early` are the build \`on\`, one Worker each: a kill ends every object of its isolate. `noarm`: local, a planted fault. */
type Build = "on" | "off" | "late" | "early" | "noarm";
const BUILDS: Build[] = LOCAL ? ["on", "off", "noarm"] : ["on", "off", "late", "early"];
const projectOf = (b: Build) => `bench-tg-${RUN}-${b}`;
const workerOf = (b: Build) => `ember-${projectOf(b)}-${ENV}`;
const rootOf = (b: Build) => join(TMP, `ember-${projectOf(b)}`);
function writeProject(b: Build) {
  const root = rootOf(b);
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
  const yes = (x: boolean) => (x ? '"yes"' : '"no"');
  writeFileSync(join(root, "ember/schema.ts"), SCHEMA);
  writeFileSync(join(root, "ember/bench.ts"), APP);
  writeFileSync(join(root, "ember/hook.ts"), readFileSync(join(HERE, "../workers/turn-guard-2-hook.ts"), "utf8").replaceAll("__RUNTIME__", RUNTIME).replace('"__OFF__"', yes(b === "off")).replace('"__LOCAL__"', yes(LOCAL)).replace('"__NOARM__"', yes(b === "noarm")));
}
/** What a build says that would have shown R24's `ctx.shard`: such a run is not started. */
const complaints: string[] = [];
const heedful = (b: Build) => (l: string) => {
  if (/ember\/\w+\.ts:\d+:\d+ /.test(l)) complaints.push(`${b}: ${l.slice(0, 300)}`);
  if (!LOCAL || /error|warn/i.test(l)) say(`  ${b}: ${l}`);
};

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
type Boot = { shard: string; boot: string; isolate: string; at: number; digest: string; alarm: number | null; guardOpen: boolean; dump: string };
type Look = Omit<Boot, "shard"> & { alarmNow: number | null; now: string; nowDump: string; plan: string[] | null; kept: string[] };
async function look(b: Build, shard: string): Promise<Look> {
  const l = (await run(b, shard, "look", { nonce: Math.random() })) as Look;
  for (const line of l.kept) heard(b, [line], "", "");
  return l;
}

// ------------------------------------------------------------------ what is heard: the tail (twice), and the isolate itself

type State = { digest: string; tables: string[]; gone?: string[] };
type Death = { id: string; how: string; boot: string; isolate: string; at: number; write: number | string; next?: string; kill: State; between: State[]; outcome: string; error: string };
const deaths = new Map<string, Death>();
const boots = new Map<string, Boot>();
const survived = new Set<string>();
const alive: Record<string, number> = {};
const FK = /constraints? (?:were|was) violated: FOREIGN KEY constraint failed/i;
function heard(worker: string, lines: string[], outcome: string, error: string) {
  for (const l of lines) {
    const [, kind, rest] = /^r25 (\w+) (.*)$/s.exec(l) ?? [];
    if (kind === "dying") {
      const d = JSON.parse(rest!) as Death;
      const key = `${d.id} ${d.boot}`;
      const was = deaths.get(key);
      deaths.set(key, { ...d, outcome: outcome || was?.outcome || "", error: error || was?.error || "" });
    } else if (kind === "boot") {
      const x = JSON.parse(rest!) as Boot;
      boots.set(x.boot, x);
    } else if (kind === "survived") survived.add(rest!);
  }
  if (outcome) alive[worker] = Date.now();
}
const deathsOf = (id: string) => [...deaths.values()].filter((d) => d.id === id).sort((a, b) => a.at - b.at);
const stopTails: Array<() => void> = [];
async function tail(worker: string) {
  await new Promise<void>((opened, failed) => {
    void streamLogs(cf, worker, {
      until: new Promise<void>((r) => stopTails.push(r)), banner: false, print: () => {}, openTimeoutMs: 20_000, onOpen: opened,
      onEvent: (e: TailEvent) => heard(worker, (e.logs ?? []).flatMap((l) => l.message).filter((m): m is string => typeof m === "string" && m.startsWith("r25 ")), e.outcome ?? "", (e.exceptions ?? []).map((x) => x.message).join(" | ")),
    }).catch(failed);
  });
}

// ------------------------------------------------------------------ the states, saved in full

/** Every table line once; a state is the list of its lines. */
const lines = new Map<string, string>();
const saved = (dump: string) => dump.split("\n").map((l) => {
  const k = short(l);
  lines.set(k, l);
  return k;
});
/** The dump of a state that the hook gave as a difference. */
const full = (armed: string, s: State) => {
  const now = new Map(armed.split("\n").map((l) => [l.split(" ")[0]!, l]));
  for (const l of s.tables) now.set(l.split(" ")[0]!, l);
  for (const n of s.gone ?? []) now.delete(n);
  return [...now.values()].join("\n");
};

// ------------------------------------------------------------------ the repeats

type Cut = "first" | "mid" | "last" | "after";
type How = "heap" | "buffer" | "cpu";
type Repeat = {
  id: string; build: Build; case: Case; cut: Cut; how: How; n: number; shard: string; at: number;
  invalid?: string; armed?: string; armedBoot?: string; armedAlarm?: number | null; answer?: Answer; backMs?: number; own?: Boot;
  final?: { ok: boolean; verdict: Verdict; dump: string; alarm: number | null; answer?: Answer };
  partial?: boolean;
};
type Judged = {
  /** What the first boot after the kill found. `later`: the whole result of a try after the kill, so an earlier boot was missed. */
  found: Verdict["is"] | "later" | "unknown";
  why: string[]; counted: boolean; fails: string[]; outcome: string; error: string; write?: number | string;
  /** The state is one the hook had logged between two transactions, or the one at the kill. */
  logged: string; boots: number;
  /** Whether the boot after the kill is in another isolate. Reported, not a rule. */
  isolate?: "new" | "the same"; marker: unknown; alarm: number | null;
};
const repeats: Repeat[] = [];
const DOCS = 3;
const TEXT = "the shard was reset before a transaction finished, possibly by its memory limit: nothing of that transaction was saved: retry";
const rightAnswer = (a: Answer | undefined) => a?.status === 503 && a.retryAfter === "1" && a.body?.error?.code === "unavailable" && a.body.error.message === TEXT;

function judge(r: Repeat): Judged {
  const d = deathsOf(r.id)[0];
  const chain = [...boots.values(), ...(r.own ? [r.own] : [])].filter((x) => x.shard === r.shard && x.boot !== r.armedBoot && x.at >= (d?.at ?? r.at)).sort((a, b) => a.at - b.at).filter((x, i, all) => all.findIndex((y) => y.boot === x.boot) === i);
  const armed = tablesOf(r.armed!);
  const of = (dump: string) => verdict(r.case, tablesOf(dump), { armed, docs: DOCS });
  const out: Judged = { write: d?.write ?? "no line", found: "unknown", why: [], counted: false, fails: [], outcome: d?.outcome ?? "", error: (d?.error ?? "").slice(0, 200), logged: "", boots: chain.length, marker: null, alarm: null };
  const first = chain[0];
  if (first) {
    const v = of(first.dump);
    out.found = v.is;
    out.why = v.why;
    // A due batch tried again leaves a note made after the kill.
    if ((v.is === "whole" || v.is === "some") && r.case === "due" && r.cut !== "after") {
      const made = (tablesOf(first.dump).notes ?? []).find((x) => x[3] === "woken")?.[2] as number;
      if (!d) out.found = "unknown";
      else if (made > d.at) out.found = "later";
    }
    out.marker = meta(tablesOf(first.dump), "due_inflight") ?? null;
    out.alarm = first.alarm;
    if (d) out.isolate = first.isolate === d.isolate ? "the same" : "new";
    const i = d ? d.between.findIndex((s) => s.digest === first.digest) : -1;
    out.logged = !d ? "no line" : i >= 0 ? `between ${i + 1} of ${d.between.length}` : first.digest === d.kill.digest ? "at the kill" : "no";
    if (i >= 0 && v.is === "half") out.fails.push("the judge and the log disagree");
  }
  out.counted = !!d && !survived.has(r.id) && !["later", "unknown"].includes(out.found) && (LOCAL || d.outcome === (r.how === "cpu" ? "exceededCpu" : "exceededMemory") || (d.outcome === "exception" && (FK.test(d.error) || rightAnswer(r.answer))));
  chain.forEach((x, i) => {
    const v = of(x.dump);
    if (v.is === "half") out.fails.push(`boot ${i + 1} found a half-written state: ${v.why.join("; ")}`);
    if (x.guardOpen) out.fails.push(`boot ${i + 1} found a guard stored open`);
  });
  if (r.partial) out.fails.push("served with PartialWrite");
  if ((out.found === "whole" || out.found === "some") && r.cut !== "after") out.fails.push("the killed transaction is there");
  if (out.found === "absent" && r.answer?.status === 200) out.fails.push("answered ok, and nothing is there");
  if (r.final && !r.final.ok) out.fails.push(`not done once: ${r.final.verdict.is} ${r.final.verdict.why.join("; ")} ${r.final.answer ? JSON.stringify(r.final.answer.body).slice(0, 200) : ""}`);
  return out;
}

/** A shard with its two rows, once nothing changes in it any more (its registration in the catalog). */
async function fresh(b: Build, shard: string): Promise<string> {
  const r = await post(b, "/api/mutation", { shard, fn: "bench:seed", args: {} });
  if (r.status !== 200) throw new Error(`seed: ${r.status} ${JSON.stringify(r.body).slice(0, 200)}`);
  let was = "";
  for (let i = 0; i < 20; i++, await sleep(LOCAL ? 50 : 200)) {
    const l = await look(b, shard);
    if (l.now === was) return r.body.value as string;
    was = l.now;
  }
  throw new Error("the shard did not settle");
}
/** The writes of the import's transaction and of the due batch, from their dry run. */
const writesOf: Record<string, string[]> = {};
const batchOf = (shard: string, gone: string) => {
  const now = Date.now() * 1000;
  return { shard, table: "notes", docs: Array.from({ length: DOCS }, (_, i) => ({ _id: makeIdMicros("notes", now + i, Math.random), _creationTime: (now + i) / 1000, tag: "import", n: i + 1, body: "synthetic" })), deletes: [gone] };
};
const importOk = (a: Answer) => a.status === 200 && a.body?.value?.written === DOCS && a.body.value.invalid.length === 0;
const failed = (e: Error): Answer => ({ status: 0, retryAfter: null, body: e.message });
/** Arms (or a dry run) and runs one case. */
async function drive(b: Build, c: Case, shard: string, arm: Record<string, unknown>, gone: string) {
  const at = Date.now() + (LOCAL ? 400 : 1_500);
  if (c === "due") await run(b, shard, "wakeAt", { at });
  else {
    const r = await post(b, "/api/_ember/import/begin", { shard, tables: ["notes"] }, true);
    if (r.status !== 200) throw new Error(`import/begin: ${r.status} ${JSON.stringify(r.body)}`);
  }
  await look(b, shard); // reads the alarm for the next line
  const armed = (await run(b, shard, "armKill", { arm: { ...arm, ...(c === "import" ? { match: "notes" } : {}) }, nonce: Math.random() })) as { boot: string; dump: string; alarm: number | null };
  const batch = c === "import" ? batchOf(shard, gone) : null;
  const answer = batch ? await post(b, "/api/_ember/import/batch", batch, true).catch(failed) : undefined;
  if (c === "due") await sleep(at + (LOCAL ? 300 : 400) - Date.now());
  return { armed, answer, batch };
}
async function dryRuns(b: Build) {
  for (const c of ["due", "import"] as const) {
    const shard = `org:dry-${b}-${c}`;
    const gone = await fresh(b, shard);
    const { answer, armed } = await drive(b, c, shard, { id: shard, how: "dry", at: 0 }, gone);
    let l = await look(b, shard);
    for (let i = 0; i < 20 && !l.plan; i++, await sleep(200)) l = await look(b, shard);
    if (!l.plan) throw new Error(`the dry run of ${c} found no transaction: ${JSON.stringify(answer)}`);
    // R24's import wrote no document, and only its status was looked at.
    if (answer && !importOk(answer)) throw new Error(`the dry run's import did not write its documents: ${JSON.stringify(answer.body)}`);
    const v = verdict(c, tablesOf(l.nowDump), { armed: tablesOf(armed.dump), docs: DOCS });
    if (v.is !== "whole") throw new Error(`the dry run of ${c} is ${v.is}: ${v.why.join("; ")}`);
    if (b === "on") writesOf[c] = l.plan;
    else if (JSON.stringify(l.plan) !== JSON.stringify(writesOf[c])) throw new Error(`the builds differ in ${c}: ${JSON.stringify({ on: writesOf[c], [b]: l.plan })}`);
  }
}
const armOf = (c: Case, cut: Cut): Record<string, unknown> => {
  const w = writesOf[c]!.length;
  return { at: cut === "after" ? "after" : cut === "first" ? 1 : cut === "last" ? w - 1 : Math.max(2, Math.floor(w / 2)) };
};
async function repeat(b: Build, c: Case, cut: Cut, how: How, n: number): Promise<Repeat> {
  const id = `${b}/${c}/${cut}/${how}/${n}`;
  const shard = `org:${id.replaceAll("/", "-")}`;
  const r: Repeat = { id, build: b, case: c, cut, how, n, shard, at: Date.now() };
  let got: Awaited<ReturnType<typeof drive>>;
  try {
    got = await drive(b, c, shard, { id, how, ...armOf(c, cut) }, await fresh(b, shard));
  } catch (e) {
    return { ...r, invalid: `not prepared: ${(e as Error).message}` };
  }
  Object.assign(r, { armed: got.armed.dump, armedBoot: got.armed.boot, armedAlarm: got.armed.alarm, answer: got.answer });
  const t0 = Date.now();
  let error = "";
  for (let same = 0; !r.own && Date.now() < t0 + 30_000 && same < 40; await sleep(LOCAL ? 50 : 250)) {
    try {
      const l = await look(b, shard);
      if (l.boot !== got.armed.boot) r.own = { shard, boot: l.boot, isolate: l.isolate, at: l.at, digest: l.digest, alarm: l.alarm, guardOpen: l.guardOpen, dump: l.dump };
      else same++;
      error = "the kill did not happen";
    } catch (e) {
      error = (e as Error).message;
      if ((r.partial = /PartialWrite/.test(error))) return r;
    }
  }
  if (!r.own) return { ...r, invalid: error };
  r.backMs = Date.now() - t0;
  // To the end: the importer sends its batch again; the due rows are delivered by the alarm.
  let answer: Answer | undefined;
  if (got.batch) answer = await post(b, "/api/_ember/import/batch", got.batch, true).catch(failed);
  for (let i = 0; i < 20; i++, await sleep(LOCAL ? 250 : 1_000)) {
    const l = await look(b, shard).catch(() => null);
    if (!l) continue;
    const v = verdict(c, tablesOf(l.nowDump), { armed: tablesOf(got.armed.dump), docs: DOCS });
    const ok = v.is === "whole" && (!answer || importOk(answer));
    if (ok || i === 19 || (b === "off" && i > 3)) {
      r.final = { ok, verdict: v, dump: l.nowDump, alarm: (await look(b, shard).catch(() => l)).alarmNow, ...(answer ? { answer } : {}) };
      break;
    }
  }
  r.final ??= { ok: false, verdict: { is: "half", why: ["not readable at the end"] }, dump: "", alarm: null };
  return r;
}
type Plan = [Case, Cut, How, number];
const MEMORY: How[] = ["heap", "buffer"];
function schedule(b: "on" | "off"): Plan[] {
  const [mem, cpu, due] = b === "on" ? (LOCAL ? [2, 1, 8] : [8, 5, 60]) : LOCAL ? [2, 1, 0] : [3, 2, 0];
  const all: Plan[] = [];
  for (let n = 0; n < mem!; n++) for (const cut of (b === "on" ? ["first", "mid", "last", "after"] : ["first", "mid", "last"]) as Cut[]) all.push(["import", cut, MEMORY[n % 2]!, n]);
  for (let n = 0; n < cpu!; n++) all.push(["import", "last", "cpu", n]);
  for (let n = 0; n < due!; n++) all.push(["due", "last", "cpu", n]);
  return all;
}
async function load(b: "on" | "off", plans: Plan[] = schedule(b)) {
  for (const [i, [c, cut, how, n]] of plans.entries()) {
    goOn();
    const r = await repeat(b, c, cut, how, n).catch((e: Error): Repeat => ({ id: `${b}/${c}/${cut}/${how}/${n}`, build: b, case: c, cut, how, n, shard: "", at: Date.now(), invalid: e.message }));
    repeats.push(r);
    if (r.invalid) say(`invalid: ${r.id}: ${r.invalid}`);
    else {
      const j = judge(r);
      if (b === "on" && j.fails.length) {
        say(`${r.id}:`, j.fails);
        if (j.fails.some((f) => /half-written|stored open|PartialWrite|is there/.test(f)) && r.how !== undefined) stopped = `${r.id}: ${j.fails[0]}`;
      }
    }
    if (i % 10 === 9) (say(`${b}: ${i + 1} of ${plans.length}`), flush());
  }
}

// ------------------------------------------------------------------ a job that is always killed

type Stuck = { build: Build; kind: "late" | "early"; shard: string; tries: number[]; outcomes: string[]; isolates?: string[]; askedMs?: number; quietMs?: number; bootAlarm?: number | null | string; ranBefore?: number; ranAfter?: number; ranMs?: number | null; jobAfter?: unknown; alarmAfter?: number | null; error?: string; dumps?: string[] };
const stucks: Stuck[] = [];
/** How long after `at` the shard's job is killed: past the platform's last try (R24: 151 to 157 s). */
const KILL_MS = 200_000;
async function stuck(b: Build, kind: "late" | "early", i: number) {
  const at = Date.now() + 8_000;
  const until = at + KILL_MS;
  const shard = `org:stuck-${until}-${b}${i}`;
  const s: Stuck = { build: b, kind, shard: `stuck-${kind}-${i}`, tries: [], outcomes: [] };
  stucks.push(s);
  try {
    await fresh(b, shard);
    await run(b, shard, "stuckAt", { at });
    await run(b, shard, "armKill", { arm: { id: shard, how: "heap", at: 1 }, nonce: Math.random() });
    const quiet = kind === "late" ? 330_000 : 100_000;
    const tries = () => deathsOf(shard);
    // Locally there is no tail: the lines come with the reads, and a read is a request. So the clock alone decides.
    while (Date.now() < (LOCAL ? until + quiet : Math.max(until + 5_000, (tries().at(-1)?.at ?? at) + quiet))) {
      goOn();
      await sleep(2_000);
    }
    if (!LOCAL && !tries().length) throw new Error("no try was seen");
    s.askedMs = Date.now() - at;
    const asked = Date.now();
    s.quietMs = asked - (tries().at(-1)?.at ?? at);
    // One request, and nothing else for a minute.
    const l = await look(b, shard);
    await sleep(60_000);
    const m = await look(b, shard);
    Object.assign(s, { tries: tries().map((d) => d.at - at), outcomes: tries().map((d) => d.outcome), isolates: [...tries().map((d) => d.isolate), l.isolate] });
    s.bootAlarm = l.alarm === null ? null : l.alarm - at;
    const ran = (dump: string) => tablesOf(dump).ran ?? [];
    s.ranBefore = ran(l.dump).length;
    s.ranAfter = ran(m.nowDump).length;
    s.ranMs = s.ranAfter ? (ran(m.nowDump)[0]![2] as number) - asked : null;
    s.jobAfter = (tablesOf(m.nowDump)._jobs ?? []).map((x) => x[5]);
    s.alarmAfter = m.alarmNow === null ? null : m.alarmNow - at;
    s.dumps = [l.dump, m.nowDump];
  } catch (e) {
    s.error = (e as Error).message;
  }
  say(`stuck ${b} ${kind} ${i}:`, { ...s, dumps: undefined });
  flush();
}
/** Pass, fail, or `null`: the platform had not given up, so there was nothing to test. */
const stuckRule = (ss: Stuck[], of: number): boolean | null => {
  const shown = ss.filter((s) => !s.error && s.ranBefore === 0);
  return shown.some((s) => s.ranAfter !== 1) ? false : shown.length < of ? null : true;
};

// ------------------------------------------------------------------ the rules

const tally = (xs: Array<string | number | boolean>) => xs.reduce<Record<string, number>>((a, x) => ((a[String(x)] = (a[String(x)] ?? 0) + 1), a), {});
/** 1 and 2: no failure, and enough of the planned repeats counted. */
function stateRule(rs: Repeat[], share: number) {
  const js = rs.filter((r) => !r.invalid).map((r) => ({ r, j: judge(r) }));
  const fails = js.filter(({ j }) => j.fails.length);
  const counted = js.filter(({ j }) => j.counted).length;
  return { ok: fails.length ? false : !counted || counted < rs.length * share ? null : true, got: { counted: `${counted}/${rs.length}`, found: tally(js.map(({ j }) => j.found)), logged: tally(js.map(({ j }) => j.logged)), outcomes: tally(js.map(({ j }) => j.outcome || "no line")), isolates: tally(js.map(({ j }) => j.isolate ?? "not known")), fails: fails.slice(0, 10).map(({ r, j }) => `${r.id}: ${j.fails.join("; ")}`) } };
}
const pick = (b: Build, c: Case, f: (r: Repeat) => boolean = () => true) => repeats.filter((r) => r.build === b && r.case === c && f(r));
const memory = (r: Repeat) => r.how !== "cpu";
/** A caller whose import was ended inside its transaction by memory. */
const callers = (b: Build) => pick(b, "import", (r) => memory(r) && r.cut !== "after" && !r.invalid && judge(r).outcome !== "exceededCpu");
function rules() {
  const off = pick("off", "import", (r) => memory(r) && !r.invalid).map((r) => judge(r).found);
  const half = off.filter((f) => f === "half").length;
  const shown = off.length > 0 && half >= off.length / 2;
  const imp = stateRule(pick("on", "import"), 0.75);
  check("1", "import: a killed batch is wholly absent or wholly there, and the batch sent again is whole", imp.ok && !shown ? null : imp.ok, { ...imp.got, withoutTheGuard: `${half}/${off.length} half-written` });
  const cs = callers("on");
  check("1b", "import: the caller gets 503, Retry-After, `unavailable` and the reset text", cs.length ? cs.every((r) => rightAnswer(r.answer)) : null, { right: `${cs.filter((r) => rightAnswer(r.answer)).length}/${cs.length}`, others: tally(cs.filter((r) => !rightAnswer(r.answer)).map((r) => JSON.stringify(r.answer))) });
  const due = stateRule(pick("on", "due"), 0.9);
  check("2", "due batch, killed by CPU: no boot finds a half-written state, and every row is delivered once", due.ok, due.got);
  for (const kind of (LOCAL ? ["late"] : ["late", "early"]) as Array<"late" | "early">) {
    const ss = stucks.filter((s) => s.kind === kind && s.build !== "noarm");
    check("3", `a job killed on every try, one request ${kind === "late" ? "5.5 minutes" : "100 s"} after the last: it runs once within 60 s`, stuckRule(ss, LOCAL ? 1 : 3), ss.map((s) => ({ tries: s.tries.length, lastTryMs: s.tries.at(-1), bootAlarm: s.bootAlarm, ranBefore: s.ranBefore, ranAfter: s.ranAfter, ranMs: s.ranMs, error: s.error })));
  }
  const bad = repeats.filter((r) => r.invalid).length;
  if (bad > repeats.length * 0.1) invalid(`${bad} of ${repeats.length} repeats are invalid`);
  if (!LOCAL) return;
  // Local: the same rules over what is wrong on purpose. Each must fail.
  const planted = (q: string, what: string, ok: boolean | null, got: unknown) => check(q, `PLANTED, must be caught: ${what}`, ok === false, got);
  const wrong = stateRule(pick("off", "import", memory), 0.75);
  planted("1", "import without the guard, by rule 1", wrong.ok, wrong.got);
  const theirs = callers("off");
  planted("1b", "its callers, by rule 1b", theirs.every((r) => rightAnswer(r.answer)), tally(theirs.map((r) => JSON.stringify(r.answer))));
  const wrongDue = stateRule(pick("off", "due"), 0.9);
  planted("2", "a due batch without the guard, by rule 2", wrongDue.ok, wrongDue.got);
  const noarm = stucks.filter((s) => s.build === "noarm");
  planted("3", "an instance whose alarm is never set, by rule 3", stuckRule(noarm, 1), noarm.map((s) => ({ ...s, dumps: undefined })));
}
function flush() {
  mkdirSync(EVIDENCE, { recursive: true });
  ev.writes = writesOf;
  const states: Record<string, unknown> = {};
  const rows = repeats.map((r) => {
    const { armed, own, final, ...rest } = r;
    if (!armed) return `  ${JSON.stringify(rest)}`;
    const j = judge(r);
    const d = deathsOf(r.id)[0];
    const chain = [...boots.values()].filter((x) => x.shard === r.shard && x.boot !== r.armedBoot).sort((a, b) => a.at - b.at);
    states[r.id] = { armed: { alarm: r.armedAlarm, state: saved(armed) }, ...(d ? { between: d.between.map((s) => saved(full(armed, s))), kill: { at: d.at, state: saved(full(armed, d.kill)) } } : {}), boots: (chain.length ? chain : own ? [own] : []).map((x) => ({ at: x.at, alarm: x.alarm, state: saved(x.dump) })), final: final ? { alarm: final.alarm, state: saved(final.dump) } : null };
    return `  ${JSON.stringify({ ...rest, killAt: d?.at, next: d?.next, judged: { ...j, marker: j.marker ? "in flight" : null }, final: final && { ok: final.ok, is: final.verdict.is, why: final.verdict.why, alarm: final.alarm, answer: final.answer } })}`;
  });
  ev.stucks = stucks.map(({ dumps, ...s }) => {
    if (dumps) states[s.shard + (s.build === "noarm" ? "-noarm" : "")] = dumps.map(saved);
    return s;
  });
  writeFileSync(join(EVIDENCE, `${FILE}.json`), redact(JSON.stringify(ev, null, 1).replace(/\n}$/, `,\n "repeats": [\n${rows.join(",\n")}\n ]\n}`)) + "\n");
  writeFileSync(join(EVIDENCE, `${FILE}-states.json.gz`), gzipSync(redact(JSON.stringify({ lines: Object.fromEntries(lines), states }))));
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
async function put(b: Build) {
  tokens[b] = TOKEN;
  const r = await deploy(loadProject(rootOf(b)), { env: ENV, adminToken: TOKEN, registryName: REGISTRY, token: resolveToken(), wait: { timeoutMs: 180_000 }, message: "R25", log: heedful(b) });
  if (r.url) urls[b] = r.url;
}
const nsIds: Record<string, string> = {};
/** Rows written, for the plan's ceiling. */
async function written() {
  for (const b of BUILDS) {
    const r = await fetch("https://api.cloudflare.com/client/v4/graphql", { method: "POST", headers: { authorization: `Bearer ${resolveToken()}`, "content-type": "application/json" }, body: JSON.stringify({ query: "query($a:String!,$s:Time!,$e:Time!,$n:String!){viewer{accounts(filter:{accountTag:$a}){durableObjectsPeriodicGroups(limit:9000,filter:{datetimeMinute_geq:$s,datetimeMinute_leq:$e,namespaceId:$n}){sum{rowsWritten rowsRead exceededMemoryErrors exceededCpuErrors}}}}}", variables: { a: account, s: new Date(started - 60_000).toISOString(), e: new Date().toISOString(), n: nsIds[b] } }) });
    const j = (await r.json()) as any;
    if (j.errors?.length) return say("rows written:", j.errors);
    const gs = j.data.viewer.accounts[0].durableObjectsPeriodicGroups as Array<{ sum: Record<string, number> }>;
    (ev.billed ??= {})[b] = gs.reduce<Record<string, number>>((a, g) => (Object.entries(g.sum).forEach(([k, v]) => (a[k] = (a[k] ?? 0) + v)), a), {});
  }
  say("rows, as Cloudflare counts them (they lag by minutes):", ev.billed);
}
let torn: Promise<boolean> | null = null;
const teardown = () =>
  (torn ??= (async () => {
    await connect(); // a login token lasts under an hour
    const before = names(await listed(OURS));
    say("teardown: before", before);
    for (const b of BUILDS) {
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
    if (gone) for (const b of BUILDS) rmSync(rootOf(b), { recursive: true, force: true });
    return gone;
  })());

// ------------------------------------------------------------------ main

if (MODE === "destroy") {
  const gone = await teardown();
  process.exit(gone ? 0 : 1);
}
const finish = () => {
  rules();
  if (stopped) invalid(`stopped early: ${stopped}`);
  ev.endedAt = new Date().toISOString();
  const n = (ok: boolean | null) => (ev.checks as Check[]).filter((c) => c.ok === ok).length;
  say(`rules: ${n(true)} passed, ${n(false)} failed, ${n(null)} not shown; ${ev.invalid.length} invalid conditions; ${repeats.filter((r) => r.invalid).length} of ${repeats.length} repeats invalid`);
  flush();
};
/** One part that fails does not stop the others: each is reported. */
const settle = async (parts: Array<Promise<unknown>>) => {
  for (const p of await Promise.allSettled(parts)) if (p.status === "rejected") invalid(`${(p.reason as Error).stack ?? p.reason}`);
};
const typed = () => {
  if (complaints.length) throw new Error(`the app does not typecheck: ${complaints.join(" | ")}`);
};

if (LOCAL) {
  try {
    for (const b of BUILDS) {
      writeProject(b);
      const s = (sessions[b] = await dev(loadProject(rootOf(b)), { port: 0, persist: true, log: heedful(b) }));
      urls[b] = s.url.origin;
      tokens[b] = s.adminToken;
    }
    typed();
    await dryRuns("on");
    await dryRuns("off");
    say("writes:", writesOf);
    // Rule 2 is about CPU kills, which leave nothing here either: its planted fault is a memory kill without the guard.
    const wrongDue: Plan[] = [0, 1, 2].map((n) => ["due", "last", "heap", n]);
    await settle([load("on"), load("off", [...schedule("off"), ...wrongDue]), ...(process.env.R25_NO_STUCK ? [] : [stuck("on", "late", 0), stuck("noarm", "late", 0)])]);
  } catch (e) {
    invalid(`${(e as Error).stack ?? e}`);
  } finally {
    for (const b of BUILDS) {
      await sessions[b]?.close();
      rmSync(rootOf(b), { recursive: true, force: true });
    }
    finish();
  }
  process.exit((ev.checks as Check[]).some((c) => c.ok !== true) || ev.invalid.length ? 1 : 0);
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
  say("inventory, before anything is created: Workers", BUILDS.map(workerOf), "with their namespaces, D1", REGISTRY);
  flush();
  mkdirSync(TMP, { recursive: true });
  for (const b of BUILDS) {
    writeProject(b);
    await locked(() => put(b));
    typed();
  }
  const l = await listed(OURS);
  ev.inventory = names(l);
  for (const b of BUILDS) nsIds[b] = l.namespaces.find((n) => n.script === workerOf(b) && (n.class ?? n.name).includes("Shard"))!.id;
  say("inventory after the deploys, before any load:", ev.inventory);
  flush();
  // Each Worker twice: R24 lost lines, and one lost line is enough to misread a repeat.
  await Promise.all([...BUILDS, ...BUILDS].map((b) => tail(workerOf(b))));
  await dryRuns("on");
  await dryRuns("off");
  say("writes:", writesOf);
  const three = async (b: "late" | "early") => {
    for (let i = 0; i < 3; i++) (goOn(), await stuck(b, b, i));
  };
  await settle([load("on"), load("off"), three("late"), three("early")]);
  await sleep(5_000);
  for (const b of BUILDS) if (!alive[workerOf(b)]) invalid(`the tail of ${workerOf(b)} heard nothing`);
  await sleep(60_000);
  await written();
} catch (e) {
  invalid(`${(e as Error).stack ?? e}`);
} finally {
  for (const stop of stopTails) stop();
  finish();
  if (mineToDelete) await teardown().catch((e: Error) => say("TEARDOWN FAILED:", e.message));
  flush();
}
process.exit(ev.teardown?.gone ? 0 : 1);
