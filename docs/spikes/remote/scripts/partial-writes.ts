// R23 (#493): the driver of ../workers/partial-writes.js. The plan, the variants and the rules are in
// ../partial-writes-r23.md (written before the run).
//
//   bun --conditions=@freecorps/ember-source run docs/spikes/remote/scripts/partial-writes.ts local    # Miniflare
//   bun --conditions=@freecorps/ember-source run docs/spikes/remote/scripts/partial-writes.ts remote   # FreeCorps account
//
// `local` has no memory or CPU limit: there the transaction ends at the kill's place as if it had succeeded, and the object
// is aborted. That is the state R22 saw, so it checks the harness and the guard, not the platform's kill.
// `remote` refuses while an `ember-bench-pw-*` Worker exists, creates one Worker, and deletes it in a `finally` (also on a
// signal), verified by listing.
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CfClient, resolveToken } from "../../../../packages/cli/src/deploy/cf.ts";
import { workerForm } from "../../../../packages/cli/src/deploy/index.ts";
import { streamLogs, type TailEvent } from "../../../../packages/cli/src/logs.ts";
import { Miniflare, convertV4MiniflareOptions } from "../../../../packages/cli/node_modules/miniflare/dist/src/index.js";

const MODE = process.argv[2];
if (MODE !== "local" && MODE !== "remote") throw new Error("usage: partial-writes.ts local|remote");
const LOCAL = MODE === "local";
const EVIDENCE = join(import.meta.dir, "../evidence");
const FILE = `partial-writes-r23${LOCAL ? "-local" : ""}`;
const CODE = readFileSync(join(import.meta.dir, "../workers/partial-writes.js"), "utf8");
const TOKEN = randomBytes(24).toString("base64url"); // memory only
const PREFIX = "ember-bench-pw-";
const NAME = `${PREFIX}${randomBytes(3).toString("hex")}`;
const CPU_MS = 2000;
const REPEATS = LOCAL ? 1 : 15;
const MAX_MS = 38 * 60_000;

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, Math.max(0, ms)));
let redact = (s: string) => s;
const log: string[] = [];
const say = (...xs: unknown[]) => {
  const line = redact(`[${new Date().toISOString()}] ${xs.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(" ")}`);
  log.push(line);
  console.log(line);
};

// ------------------------------------------------------------------ variants

type Variant = { shape: "order" | "tx" | "txwait" | "fkrow" | "fkring" | "bmidle" | "bmbusy"; how: "heap" | "buffer" | "cpu" | "leave"; n: number; where: "one" | "nested"; event: "alarm" | "request" };
const v = (shape: Variant["shape"], how: Variant["how"] = "heap", n = 2, more: Partial<Variant> = {}): Variant => ({ shape, how: LOCAL ? "leave" : how, n, where: "one", event: "request", ...more });
const ALL: Variant[] = [
  v("order"), v("order", "buffer"), v("order", "heap", 150), v("order", "heap", 2, { where: "nested" }), v("order", "heap", 2, { event: "alarm" }),
  v("tx"), v("tx", "buffer"), v("tx", "heap", 150), v("tx", "heap", 2, { where: "nested" }), v("tx", "heap", 2, { event: "alarm" }), v("txwait"), v("tx", "cpu"),
  v("fkrow"), v("fkrow", "buffer"), v("fkrow", "heap", 150), v("fkrow", "heap", 2, { where: "nested" }), v("fkrow", "heap", 2, { event: "alarm" }),
  v("fkring"), v("fkring", "buffer"), v("fkring", "heap", 150),
  v("bmidle"), v("bmbusy"), v("bmbusy", "heap", 150),
];
const nameOf = (x: Variant) => `${x.shape}/${x.how}/${x.n}/${x.where}/${x.event}`;
const VARIANTS = ALL.filter((x, i) => ALL.findIndex((y) => nameOf(y) === nameOf(x)) === i); // local: one kind of kill

type State = { boot: string; ran: boolean; pre: boolean; by: boolean; update: boolean; caught: string | null; first: boolean; kept: number; last: boolean; open: number; turn: { bookmark: string; before: string } | null; check: number; digest: string; alarm: number | null; error?: string };
/**
 * `nothing`: no write of the killed transaction. `whole`: all of them, the last one too. `prefix`: the first, every row and
 * the update, not the last. `other`: anything else.
 */
type Found = "nothing" | "whole" | "prefix" | "other";
type Repeat = {
  variant: string;
  object?: string;
  n: number;
  at: number;
  outcome: string;
  /** The tail has the line written after the rows and before the kill (null: no tail, local). */
  reached: boolean | null;
  answer?: string;
  found?: Found;
  restarted?: boolean;
  /** Milliseconds from the kill's answer (or the alarm's time) to the first good read. */
  backMs?: number;
  state?: Omit<State, "turn"> & { turn: boolean };
  restore?: { exact: boolean; ms: number; by: boolean; pre: boolean; found: Found };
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

const foundIn = (s: State, x: Variant): Found => {
  if (!s.first && !s.kept && !s.update && !s.last) return "nothing";
  if (s.first && s.update && s.kept === x.n) return s.last ? "whole" : "prefix";
  return "other";
};
async function repeat(x: Variant, n: number): Promise<Repeat> {
  const variant = nameOf(x);
  const at = Date.now();
  // Preparing may meet the isolate the last kill left: tried again with a new object, before anything of the case runs.
  let o = "";
  let armed: any;
  for (let i = 0; i < 5; i++) {
    o = `${variant}/${n}/${i}`;
    armed = await call("arm", o, { ...x, o });
    if (!armed.error) break;
    await sleep(1_000);
  }
  const r: Repeat = { variant, n, at, outcome: "unseen", reached: null, object: o };
  if (armed.error) return { ...r, invalid: `arm: ${armed.error}` };
  if (x.event === "request") r.answer = (await call("go", o)).error ?? "ok";
  else await sleep(armed.at + 500 - Date.now());
  const t0 = Date.now();
  /** Reads until an instance other than `not` answers (or the one that ran the case, when `ran` counts). */
  const readBy = async (not: string, ran: boolean): Promise<State> => {
    for (let i = 1; ; i++, await sleep(250)) {
      const s: State = await call("read", o);
      if (!s.error && ((ran && s.ran) || s.boot !== not)) return s;
      if (i >= 40) return { ...s, error: s.error ?? "the same instance" };
    }
  };
  const s = await readBy(armed.boot, true);
  if (s.error) return { ...r, invalid: `the case did not run, or could not be read: ${s.error}` };
  r.backMs = Date.now() - t0;
  r.restarted = s.boot !== armed.boot;
  r.found = foundIn(s, x);
  r.state = { ...s, turn: !!s.turn };
  if (!s.pre) r.invalid = "the synced row is gone";
  if (x.shape.startsWith("bm") && s.turn) {
    const t = Date.now();
    const asked = await call("restore", o);
    if (asked.failed) return { ...r, invalid: `restore not scheduled: ${asked.failed}` };
    const after = await readBy(s.boot, false);
    if (after.error) return { ...r, invalid: `not readable after the restore: ${after.error}` };
    r.restore = { exact: after.digest === s.turn.before, ms: Date.now() - t, by: after.by, pre: after.pre, found: foundIn(after, x) };
  }
  await call("end", o);
  return r;
}
/** The tail lags the answers: read at the end of each round and of the run. */
function outcomes() {
  if (!LOCAL) for (const r of repeats) if (r.object) [r.reached, r.outcome] = [tail.has(r.object), tail.get(r.object) ?? "unseen"];
}
const WANT = { cpu: "exceededCpu", heap: "exceededMemory", buffer: "exceededMemory", leave: "" };

// ------------------------------------------------------------------ table

const MIN = LOCAL ? 1 : 10;
function table() {
  return VARIANTS.map((x) => {
    const rs = repeats.filter((r) => r.variant === nameOf(x) && !r.invalid);
    const n = (f: (r: Repeat) => boolean | undefined) => rs.filter(f).length;
    const ok = (r: Repeat) => LOCAL || (r.reached === true && r.outcome === WANT[x.how]);
    const counted = n(ok);
    // The plan's rules. A failure counts whatever the tail says.
    const fails =
      x.shape === "order" ? n((r) => r.found !== "prefix")
      : x.shape.startsWith("fk") ? n((r) => r.found !== "nothing" || !!r.state?.open || !!r.state?.check)
      : x.shape.startsWith("bm") ? n((r) => r.found !== "prefix" || !r.restore?.exact)
      : n((r) => r.found !== "nothing");
    const ms = (f: (r: Repeat) => number | undefined) => {
      const xs = rs.map(f).filter((y): y is number => y !== undefined).sort((a, b) => a - b);
      return xs.length ? `${xs[Math.ceil(xs.length / 2) - 1]} (${xs[0]}-${xs.at(-1)})` : null;
    };
    const found = Object.fromEntries((["nothing", "prefix", "whole", "other"] as const).map((f) => [f, n((r) => r.found === f)]).filter(([, c]) => c));
    return { variant: nameOf(x), repeats: rs.length, counted, outcomes: Object.fromEntries([...new Set(rs.map((r) => r.outcome))].map((y) => [y, n((r) => r.outcome === y)])), restarted: n((r) => r.restarted), caught: n((r) => !!r.state?.caught), found, byKept: n((r) => r.state?.by), alarmKept: x.event === "alarm" ? n((r) => r.state!.alarm !== null) : undefined, backMs: ms((r) => r.backMs), restoredExactly: x.shape.startsWith("bm") ? n((r) => r.restore?.exact) : undefined, restoreMs: ms((r) => r.restore?.ms) ?? undefined, fails, verdict: fails ? "FAILS" : counted < MIN ? "too few" : "holds" };
  });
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
        const line = (e.logs ?? []).flatMap((l) => l.message).find((m): m is string => typeof m === "string" && m.startsWith("r23 dying "));
        if (line) tail.set(line.slice(10), e.outcome ?? "");
        else if (e.outcome === "aborted") ev.intendedAborts = (ev.intendedAborts ?? 0) + 1; // the restores' own abort()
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

// ------------------------------------------------------------------ costs

const quantiles = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return { n: s.length, p50: s[Math.ceil(s.length * 0.5) - 1], p95: s[Math.ceil(s.length * 0.95) - 1], max: s.at(-1) };
};
async function costs() {
  const N = LOCAL ? 20 : 200;
  const by: Record<string, { rows: number[]; ms: number[]; clean: boolean }> = {};
  for (let i = 0; i < (LOCAL ? 1 : 5); i++) {
    for (const shape of ["none", "marker", "fkrow", "fkring", "tx"]) {
      const r = await call("cost", `cost/${shape}/${i}`, { shape, n: N });
      if (r.error) {
        ev.invalid.push(`cost/${shape}/${i}: ${r.error}`);
        continue;
      }
      const c = (by[shape] ??= { rows: [], ms: [], clean: true });
      c.rows.push(r.rows);
      c.ms.push(r.ms);
      c.clean &&= r.clean;
    }
  }
  ev.cost = { commits: N, shapes: Object.fromEntries(Object.entries(by).map(([k, c]) => [k, { rowsPerCommit: [...new Set(c.rows)], msPerRun: c.ms, clean: c.clean }])) };
  const all: Record<string, number[]> = { idle: [], busy: [], sync: [] };
  for (let i = 0; i < (LOCAL ? 1 : 3); i++) {
    const r = await call("bookmarks", `bookmarks/${i}`, { n: LOCAL ? 5 : 50 });
    if (r.error) ev.invalid.push(`bookmarks/${i}: ${r.error}`);
    else for (const k of Object.keys(all)) all[k]!.push(...r[k]);
  }
  ev.bookmarkMs = Object.fromEntries(Object.entries(all).map(([k, xs]) => [k, quantiles(xs)]));
  say("cost:", ev.cost, "getCurrentBookmark ms:", ev.bookmarkMs);
}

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
    mf = new Miniflare(convertV4MiniflareOptions({ workers: [{ name: "partial-writes", modules: [{ type: "ESModule", path: "index.js", contents: CODE }], compatibilityDate: "2026-10-01", durableObjects: { PROBE: { className: "Probe", useSQLite: true } }, bindings: { TOKEN } }], host: "127.0.0.1", port: 0 } as never));
    base = (await mf.ready).href.replace(/\/$/, "");
  } else await setup();
  const started = Date.now();
  await costs();
  // One object at a time (a kill resets every object of its isolate), and one repeat of each variant per round.
  for (let n = 0; n < REPEATS; n++) {
    for (const x of VARIANTS) {
      if (Date.now() - started > MAX_MS) throw new Error("over the plan's time limit");
      if (!LOCAL) await sleep(300);
      const r = await repeat(x, n).catch((e: Error): null => (ev.invalid.push(`${nameOf(x)}/${n}: ${e.message}`), null));
      if (r) repeats.push(r);
      if (r?.invalid) ev.invalid.push(`${r.variant}/${n}: ${r.invalid}`);
      if (LOCAL && r) say(`${r.variant}:`, { found: r.found, state: r.state, restore: r.restore, answer: r.answer, invalid: r.invalid });
    }
    if (!LOCAL) await sleep(3_000);
    outcomes();
    say(`round ${n + 1}/${REPEATS}:`, repeats.slice(-VARIANTS.length).reduce<Record<string, number>>((a, r) => ((a[r.outcome] = (a[r.outcome] ?? 0) + 1), a), {}), table().map((t) => `${t.variant} ${t.verdict} ${t.fails}/${t.repeats}`).filter((t) => !t.includes(" holds ")));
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
