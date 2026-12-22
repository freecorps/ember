// R22 (#247): the driver of ../workers/memory-kill.js. The plan, the variants and the pass rule are in
// ../memory-kill-r22.md (written before the run).
//
//   bun --conditions=@freecorps/ember-source run docs/spikes/remote/scripts/memory-kill.ts local    # Miniflare
//   bun --conditions=@freecorps/ember-source run docs/spikes/remote/scripts/memory-kill.ts remote   # FreeCorps account
//
// `local` has no memory or CPU limit: it runs the caught RangeError and `ctx.abort()` as the kill, to check the harness.
// `remote` refuses while an `ember-bench-mem-*` Worker exists, creates one Worker, and deletes it in a `finally` (also on a
// signal), verified by listing.
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CfClient, resolveToken } from "../../../../packages/cli/src/deploy/cf.ts";
import { workerForm } from "../../../../packages/cli/src/deploy/index.ts";
import { streamLogs, type TailEvent } from "../../../../packages/cli/src/logs.ts";
import { Miniflare, convertV4MiniflareOptions } from "../../../../packages/cli/node_modules/miniflare/dist/src/index.js";

const MODE = process.argv[2];
if (MODE !== "local" && MODE !== "remote") throw new Error("usage: memory-kill.ts local|remote");
const LOCAL = MODE === "local";
const EVIDENCE = join(import.meta.dir, "../evidence");
const FILE = `memory-kill-r22${LOCAL ? "-local" : ""}`;
const CODE = readFileSync(join(import.meta.dir, "../workers/memory-kill.js"), "utf8");
const TOKEN = randomBytes(24).toString("base64url"); // memory only
const PREFIX = "ember-bench-mem-";
const NAME = `${PREFIX}${randomBytes(3).toString("hex")}`;
const CPU_MS = 2000;
const REPEATS = LOCAL ? 1 : 10;
const MAX_MS = 60 * 60_000;

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, Math.max(0, ms)));
let redact = (s: string) => s;
const log: string[] = [];
const say = (...xs: unknown[]) => {
  const line = redact(`[${new Date().toISOString()}] ${xs.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(" ")}`);
  log.push(line);
  console.log(line);
};

// ------------------------------------------------------------------ variants

type Variant = { how: string; where: "one" | "nested" | "plain"; event: "alarm" | "request"; sync: boolean; alarm: boolean };
const AROUND: Array<Pick<Variant, "event" | "sync" | "alarm">> = [
  { event: "alarm", sync: false, alarm: false },
  { event: "alarm", sync: true, alarm: false },
  { event: "alarm", sync: true, alarm: true }, // the due turn
  { event: "request", sync: false, alarm: false },
  { event: "request", sync: true, alarm: false },
];
const WHERE = ["one", "nested", "plain"] as const;
const VARIANTS: Variant[] = (LOCAL ? ["abort"] : ["cpu", "heap", "buffer"]).flatMap((how) => WHERE.flatMap((where) => AROUND.map((a) => ({ how, where, ...a }))));
for (const where of WHERE) VARIANTS.push({ how: "range", where, event: "alarm", sync: true, alarm: true });
const nameOf = (v: Variant) => `${v.how}/${v.where}/${v.event}${v.sync ? "+sync" : ""}${v.alarm ? "+alarm" : ""}`;

type Row = { id: string; k: number | null; v: string };
type Repeat = {
  variant: string;
  object?: string;
  n: number;
  at: number;
  outcome: string;
  /** The tail has the line written after A and before the kill (null: no tail, local). */
  reached: boolean | null;
  answer?: string;
  restarted: boolean;
  caught: string | null;
  insertKept: boolean;
  updateKept: boolean;
  bKept: boolean;
  byKept: boolean;
  preKept: boolean;
  alarmKept: boolean;
  consistent: boolean;
  again: "same" | "changed";
  reads: number;
  rows: string;
  invalid?: string;
};
const repeats: Repeat[] = [];
const ev: Record<string, any> = { mode: MODE, startedAt: new Date().toISOString(), worker: NAME, cpuMs: CPU_MS, repeatsPerVariant: REPEATS, invalid: [] as string[] };

// ------------------------------------------------------------------ transport, tail

let base = "";
let requests = 0;
async function call(op: string, o: string, body?: unknown): Promise<any> {
  requests++;
  const res = await fetch(`${base}/${op}?o=${o}`, { method: "POST", headers: { authorization: `Bearer ${TOKEN}` }, ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(30_000) });
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    return { error: `HTTP ${res.status} ${text.slice(0, 120)}` };
  }
}
/** The outcome of each Durable Object invocation that is not `ok`, and of each alarm. */
const tail = new Map<string, string>();
let stopTail = () => {};

async function repeat(v: Variant, n: number): Promise<Repeat> {
  const variant = nameOf(v);
  const t0 = Date.now();
  // Preparing may meet the isolate the last kill left: tried again with a new object, before anything of the case runs.
  let o = "";
  let armed: any;
  for (let i = 0; i < 5; i++) {
    o = `${variant}/${n}/${i}`;
    armed = await call("arm", o, { ...v, o });
    if (!armed.error) break;
    await sleep(1_000);
  }
  const bad = (why: string): Repeat => ({ variant, n, at: t0, outcome: "none", reached: null, restarted: false, caught: null, insertKept: false, updateKept: false, bKept: false, byKept: false, preKept: false, alarmKept: false, consistent: true, again: "same", reads: 0, rows: "", invalid: why });
  if (armed.error) return bad(`arm: ${armed.error}`);
  let answer: string | undefined;
  if (v.event === "request") {
    const r = await call("go", o);
    answer = r.error ?? "ok";
  } else await sleep(armed.at + 500 - Date.now());
  // Read until the case has run: by an instance that ran it (it caught the error), or by a new one (it was killed).
  let r: any;
  let reads = 0;
  for (; ; await sleep(400)) {
    r = await call("read", o);
    reads++;
    if (!r.error && (r.ran || r.boot !== armed.boot)) break;
    if (reads >= 30) return bad(`the case did not run, or could not be read: ${r.error ?? "not run"}`);
  }
  await sleep(150);
  const r2 = await call("read", o);
  const rows = r.rows as Row[];
  const has = (id: string) => rows.some((x) => x.id === id);
  const flat = (x: any) => ((x.rows ?? []) as Row[]).map((y) => `${y.id}:${y.k}`).join(" ");
  const caught = rows.find((x) => x.id.startsWith("caught"));
  await call("end", o);
  return {
    variant, n, at: t0, outcome: "unseen", reached: null, object: o, ...(answer ? { answer } : {}),
    restarted: r.boot !== armed.boot, caught: caught ? `${caught.id}: ${caught.v}` : null,
    insertKept: has("A"), updateKept: rows.find((x) => x.id === "base")?.k === null, bKept: has("B"), byKept: has("by"), preKept: has("pre"),
    alarmKept: r.alarm !== null && r.alarm > armed.at + 60_000, consistent: r.consistent && r2.consistent !== false, again: !r2.error && flat(r2) !== flat(r) ? "changed" : "same", reads, rows: flat(r),
    ...(has("base") ? {} : { invalid: "the prepared row is gone" }),
  };
}
/** The tail lags the answers: read at the end of each round and of the run. */
function outcomes() {
  if (!LOCAL) for (const r of repeats) if (r.object) [r.reached, r.outcome] = [tail.has(r.object), tail.get(r.object) ?? "unseen"];
}
/** What the platform must report for the repeat to be one of its variant (the plan's "counted"). */
const WANT: Record<string, string> = { cpu: "exceededCpu", heap: "exceededMemory", buffer: "exceededMemory", range: "ok" };

// ------------------------------------------------------------------ table

function table() {
  const out: Array<Record<string, unknown>> = [];
  for (const v of VARIANTS) {
    const rs = repeats.filter((r) => r.variant === nameOf(v) && !r.invalid);
    const n = (f: (r: Repeat) => boolean) => rs.filter(f).length;
    const count = (f: (r: Repeat) => string) => Object.entries(rs.reduce<Record<string, number>>((a, r) => ((a[f(r)] = (a[f(r)] ?? 0) + 1), a), {})).map(([k, c]) => `${k} ${c}`).join(", ");
    // The plan's rule: one A (either write) without B is a failure of the variant. A caught error without a transaction
    // keeps A by design (nothing rolls it back): the `range/plain` control.
    const broken = n((r) => (!r.caught || v.where !== "plain") && (r.insertKept || r.updateKept) && !r.bKept);
    const counted = LOCAL ? rs.length : n((r) => r.reached === true && r.outcome === WANT[v.how]);
    out.push({ variant: nameOf(v), repeats: rs.length, counted, outcome: count((r) => r.outcome), restarted: n((r) => r.restarted), caught: n((r) => r.caught !== null), insertKept: n((r) => r.insertKept), updateKept: n((r) => r.updateKept), B: n((r) => r.bKept), byKept: n((r) => r.byKept), preKept: v.sync ? n((r) => r.preKept) : null, alarmKept: v.alarm ? n((r) => r.alarmKept) : null, indexMismatch: n((r) => !r.consistent), changedLater: n((r) => r.again === "changed"), broken, verdict: v.how === "range" ? "control" : broken ? "NOT ATOMIC" : counted < REPEATS ? "too few" : "atomic" });
  }
  return out;
}
const flush = () => {
  outcomes();
  ev.table = table();
  ev.repeats = repeats;
  ev.requests = requests;
  mkdirSync(EVIDENCE, { recursive: true });
  writeFileSync(join(EVIDENCE, `${FILE}.json`), redact(JSON.stringify({ ...ev, repeats: undefined }, null, 1).replace(/\n}$/, `,\n "repeats": [\n${repeats.map((r) => "  " + JSON.stringify(r)).join(",\n")}\n ]\n}`)) + "\n");
  writeFileSync(join(EVIDENCE, `${FILE}-log.txt`), log.join("\n") + "\n");
};

// ------------------------------------------------------------------ Cloudflare

let cf: CfClient | null = null;
let accountId = "";
async function ours() {
  const scripts = (await cf!.call<Array<{ id: string }>>("GET", "/workers/scripts")).map((s) => s.id).filter((id) => id.startsWith(PREFIX));
  const namespaces = (await cf!.call<Array<{ name: string; script?: string }>>("GET", "/workers/durable_objects/namespaces?per_page=1000")).map((x) => x.script ?? x.name ?? "").filter((x) => x.startsWith(PREFIX));
  return { scripts, namespaces };
}
async function setup() {
  const token = resolveToken();
  const accounts = (await (await fetch("https://api.cloudflare.com/client/v4/accounts", { headers: { authorization: `Bearer ${token}` } })).json()) as any;
  const mine = (accounts.result ?? []).filter((a: any) => /freecorps/i.test(a.name));
  if (mine.length !== 1) throw new Error("the FreeCorps account was not found for this login: nothing was done");
  const account = mine[0].id as string;
  accountId = account;
  const client = new CfClient({ accountId: account, token });
  const subdomain = ((await client.request<{ subdomain?: string }>("GET", "/workers/subdomain")).result?.subdomain ?? "") as string;
  redact = (s) => s.split(account).join("<ACCOUNT_ID>").split(subdomain).join("<subdomain>").split(TOKEN).join("<token>").replace(/https?:\/\/[^\s"',)]*workers\.dev[^\s"',)]*/g, "<url>");
  cf = client;
  const before = await ours();
  if (before.scripts.length || before.namespaces.length) {
    cf = null; // not this run's: the teardown must not touch them
    throw new Error(`refusing: ${JSON.stringify(before)} already exist(s)`);
  }
  ev.inventory = [`Worker ${NAME}`, `its Durable Object namespace (class Probe)`];
  say("inventory, written before the upload:", ev.inventory);
  base = `https://${NAME}.${subdomain}.workers.dev`;
  const metadata = { main_module: "index.js", compatibility_date: "2026-10-01", compatibility_flags: [], bindings: [{ type: "durable_object_namespace", name: "PROBE", class_name: "Probe" }, { type: "secret_text", name: "TOKEN", text: TOKEN }], exports: { Probe: { type: "durable-object", storage: "sqlite", state: "created" } }, observability: { enabled: false }, keep_bindings: [], limits: { cpu_ms: CPU_MS } };
  const r = await cf.request("PUT", `/workers/scripts/${NAME}`, workerForm(metadata as never, CODE));
  if (!r.success) throw new Error(`upload failed: ${JSON.stringify(r.errors)}`);
  await cf.call("POST", `/workers/scripts/${NAME}/subdomain`, { enabled: true, previews_enabled: false });
  for (let i = 0; ; i++, await sleep(2000)) {
    if ((await fetch(`${base}/`, { headers: { authorization: `Bearer ${TOKEN}` } }).catch(() => null))?.status === 200) break;
    if (i > 60) throw new Error("not reachable");
  }
  await sleep(5_000);
  await new Promise<void>((opened, failed) => {
    void streamLogs(client, NAME, {
      until: new Promise<void>((r) => (stopTail = r)), banner: false, print: () => {}, openTimeoutMs: 20_000, onOpen: opened,
      onEvent: (e: TailEvent) => {
        if (e.entrypoint !== "Probe") return;
        const line = (e.logs ?? []).flatMap((l) => l.message).find((m): m is string => typeof m === "string" && m.startsWith("r22 dying "));
        if (line) tail.set(line.slice(10), e.outcome ?? "");
        else if (e.outcome !== "ok") (ev.otherDeaths ??= []).push({ t: e.eventTimestamp, outcome: e.outcome });
      },
    }).catch(failed);
  });
  say("deployed, tail open");
}
let torn: Promise<void> | null = null;
const teardown = () =>
  (torn ??= (async () => {
    if (!cf) return;
    // A login token lasts under an hour, and this run is about that long: read again here (R22's own teardown met a 401).
    cf = new CfClient({ accountId, token: resolveToken() });
    const r = await cf.request("DELETE", `/workers/scripts/${NAME}?force=true`);
    say(`delete ${NAME}:`, r.success ? "ok" : r.errors);
    await sleep(5_000);
    const left = await ours();
    ev.teardown = { at: new Date().toISOString(), left, gone: !left.scripts.length && !left.namespaces.length };
    say(ev.teardown.gone ? "teardown verified by listing: nothing left" : "TEARDOWN INCOMPLETE", left);
  })());

// ------------------------------------------------------------------ main

let mf: Miniflare | null = null;
const onSignal = () => {
  say("stopped by a signal");
  void teardown().finally(() => (flush(), process.exit(1)));
};
process.once("SIGINT", onSignal);
process.once("SIGTERM", onSignal);
try {
  if (LOCAL) {
    mf = new Miniflare(convertV4MiniflareOptions({ workers: [{ name: "memory-kill", modules: [{ type: "ESModule", path: "index.js", contents: CODE }], compatibilityDate: "2026-10-01", durableObjects: { PROBE: { className: "Probe", useSQLite: true } }, bindings: { TOKEN } }], host: "127.0.0.1", port: 0 } as never));
    base = (await mf.ready).href.replace(/\/$/, "");
  } else await setup();
  const started = Date.now();
  // One object at a time (a kill resets every object of its isolate), and one repeat of each variant per round.
  for (let n = 0; n < REPEATS; n++) {
    for (const v of VARIANTS) {
      if (Date.now() - started > MAX_MS) throw new Error("over the plan's time limit");
      if (!LOCAL) await sleep(300);
      const r = await repeat(v, n).catch((e: Error): null => (ev.invalid.push(`${nameOf(v)}/${n}: ${e.message}`), null));
      if (r) repeats.push(r);
      if (r?.invalid) ev.invalid.push(`${r.variant}/${n}: ${r.invalid}`);
      if (LOCAL && r) say(`${r.variant}:`, { rows: r.rows, restarted: r.restarted, caught: r.caught, answer: r.answer, alarm: r.alarmKept, invalid: r.invalid });
    }
    if (!LOCAL) await sleep(3_000);
    outcomes();
    say(`round ${n + 1}/${REPEATS}:`, repeats.slice(-VARIANTS.length).reduce<Record<string, number>>((a, r) => ((a[r.outcome] = (a[r.outcome] ?? 0) + 1), a), {}), `A without B so far: ${repeats.filter((r) => !r.caught && (r.insertKept || r.updateKept) && !r.bKept).length}/${repeats.length}`);
    flush();
  }
  await sleep(LOCAL ? 0 : 8_000);
} catch (e) {
  ev.invalid.push(`aborted: ${(e as Error).stack ?? e}`);
  say("ABORTED", String(e));
} finally {
  stopTail();
  await teardown().catch((e: Error) => say("teardown failed:", e.message));
  await mf?.dispose();
  ev.endedAt = new Date().toISOString();
  flush();
  for (const t of ev.table) say(t);
  say(`invalid: ${ev.invalid.length}`);
  flush();
}
process.exit(0);
