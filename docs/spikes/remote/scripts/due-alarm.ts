// R20 (#247 slice 0): the driver of ../workers/due-alarm.js. The plan, the cases and the decision rule are in
// ../due-alarm-r20.md (written before the run).
//
//   bun --conditions=@freecorps/ember-source run docs/spikes/remote/scripts/due-alarm.ts local    # Miniflare smoke
//   bun --conditions=@freecorps/ember-source run docs/spikes/remote/scripts/due-alarm.ts remote   # FreeCorps account
//
// `local` runs the harness on Miniflare at a small scale (no CPU or memory limit there, so no kill case) and writes
// evidence/due-alarm-r20-local.json. `remote` refuses while any `ember-bench-due-r20-*` Worker exists, uploads one
// Worker under a fresh name with the CLI's `CfClient`, runs every case, then deletes it with `wrangler delete --force`
// in a `finally` and checks the account's script list; evidence/due-alarm-r20.json and due-alarm-r20-log.txt.
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CfClient, resolveToken } from "../../../../packages/cli/src/deploy/cf.ts";
import { workerForm } from "../../../../packages/cli/src/deploy/index.ts";
import { Miniflare, convertV4MiniflareOptions } from "../../../../packages/cli/node_modules/miniflare/dist/src/index.js";

const MODE = process.argv[2];
if (MODE !== "local" && MODE !== "remote") throw new Error("usage: due-alarm.ts local|remote");
const LOCAL = MODE === "local";
const EVIDENCE = join(import.meta.dir, "../evidence");
const CODE = readFileSync(join(import.meta.dir, "../workers/due-alarm.js"), "utf8");
const TOKEN = randomBytes(24).toString("base64url"); // memory only: the Worker's secret and our bearer
const NAME = `ember-bench-due-r20-${randomBytes(3).toString("hex")}`;
const PREFIX = "ember-bench-due-r20-";
const CPU_MS = 1000;
const F = LOCAL ? 3_000 : 20_000; // the fallback offset the failing invocation sets
const TURNS = LOCAL ? 10 : 100;
const REQS = LOCAL ? 10 : 100;
const OBJECTS = LOCAL ? 1 : 3;
const FAIL_ALL_WINDOW = LOCAL ? 20_000 : 200_000;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const tag = Date.now().toString(36);
const log: string[] = [];
let redact = (s: string) => s;
const say = (...xs: unknown[]) => {
  const line = redact(xs.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(" "));
  log.push(`${new Date().toISOString()} ${line}`);
  console.log(line);
};
const ev: Record<string, unknown> = { mode: MODE, startedAt: new Date().toISOString(), name: NAME, cpuMs: CPU_MS, fallbackMs: F, invalid: [] as string[] };
const invalid = (why: string) => {
  (ev.invalid as string[]).push(why);
  say("INVALID:", why);
};

// ------------------------------------------------------------------ transport

let base = "";
let mf: Miniflare | null = null;
async function call(path: string, init: { method?: string; body?: unknown; timeoutMs?: number } = {}): Promise<any> {
  const headers = { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" };
  const opts = { method: init.method ?? "GET", headers, ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }) };
  const signal = AbortSignal.timeout(init.timeoutMs ?? 60_000);
  const res = await fetch(base + path, { ...opts, signal });
  const text = await res.text();
  if (res.status !== 200) throw new Error(`${path}: ${res.status} ${text.slice(0, 200)}`);
  return JSON.parse(text);
}

// ------------------------------------------------------------------ stats

const pct = (xs: number[], p: number) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1))]! : null;
};
const summary = (xs: number[]) => ({ n: xs.length, p50: pct(xs, 50), p95: pct(xs, 95), max: xs.length ? Math.max(...xs) : null, min: xs.length ? Math.min(...xs) : null });

// ------------------------------------------------------------------ sync cost

async function syncCost() {
  const objs = Array.from({ length: OBJECTS }, (_, i) => `turns-${tag}-${i}`);
  const where: Record<string, unknown> = {};
  for (const o of objs) where[o] = LOCAL ? { colo: "local" } : await call(`/where?o=${o}`);
  say("sync objects:", where);
  await Promise.all(objs.map((o, i) => call(`/arm?o=${o}`, { method: "POST", body: { kind: "turns", turns: TURNS, order: i % 2 ? ["turn-nosync", "turn-sync"] : ["turn-sync", "turn-nosync"] } })));
  // Each object runs two chains (turn-sync, turn-nosync) of TURNS turns: the wait covers both at the plan's 120 s each;
  // the plan's rule itself (100 turns within 120 s) is checked per chain below, from the samples.
  const deadline = Date.now() + 120_000 * 2;
  for (const o of objs) {
    for (;;) {
      const s = await call(`/state?o=${o}`);
      if (s.cfg.idx >= 2) break;
      if (Date.now() > deadline) {
        invalid(`sync chain ${o} did not finish its turns (idx ${s.cfg.idx}, samples ${JSON.stringify(s.samples)})`);
        break;
      }
      await sleep(2000);
    }
  }
  for (const o of objs) {
    for (const v of ["req-meta", "req-meta-alarm"]) await call(`/req?o=${o}&variant=${v}&n=${REQS}`, { method: "POST", timeoutMs: 120_000 });
  }
  const after: Record<string, unknown> = {};
  for (const o of objs) after[o] = LOCAL ? { colo: "local" } : await call(`/where?o=${o}`);
  const raw: Record<string, any[]> = {};
  for (const o of objs) raw[o] = await call(`/samples?o=${o}`);
  const out: Record<string, any> = { objects: where, after, perObject: {}, pooled: {} };
  for (const o of objs) {
    if ((where[o] as any).colo !== (after[o] as any).colo) invalid(`colo of ${o} changed: ${(where[o] as any).colo} → ${(after[o] as any).colo}`);
    for (const v of ["turn-sync", "turn-nosync", "req-meta", "req-meta-alarm"]) {
      const rows = raw[o]!.filter((r) => r.variant === v);
      out.perObject[`${o}/${v}`] = { ms: summary(rows.filter((r) => r.ms !== null).map((r) => r.ms)), gap: summary(rows.filter((r) => r.gap !== null).map((r) => r.gap)), turnsFor100: rows.filter((r) => r.gap !== null).reduce((a, r) => a + r.gap, 0) };
      if (v.startsWith("turn-") && out.perObject[`${o}/${v}`].turnsFor100 > 120_000) invalid(`sync chain ${o}/${v} took ${out.perObject[`${o}/${v}`].turnsFor100} ms for its turns (> 120 s)`);
    }
  }
  for (const v of ["turn-sync", "turn-nosync", "req-meta", "req-meta-alarm"]) {
    const rows = objs.flatMap((o) => raw[o]!.filter((r) => r.variant === v));
    out.pooled[v] = { ms: summary(rows.filter((r) => r.ms !== null).map((r) => r.ms)), gap: summary(rows.filter((r) => r.gap !== null).map((r) => r.gap)) };
  }
  out.raw = raw;
  say("sync pooled:", out.pooled);
  return out;
}

// ------------------------------------------------------------------ failure cases

type Case = { name: string; how: "throw" | "cpu" | "oom"; fail: number; set: number | null; sync: boolean; objects: number; windowMs: number };
const CASES: Case[] = [
  { name: "throw-none", how: "throw", fail: 99, set: null, sync: false, objects: Math.min(2, OBJECTS), windowMs: FAIL_ALL_WINDOW },
  { name: "throw-set", how: "throw", fail: 2, set: F, sync: false, objects: OBJECTS, windowMs: 3 * F + 15_000 },
  { name: "throw-set-sync", how: "throw", fail: 2, set: F, sync: true, objects: OBJECTS, windowMs: 3 * F + 15_000 },
  { name: "cpu-none", how: "cpu", fail: 2, set: null, sync: true, objects: OBJECTS, windowMs: 25_000 },
  { name: "cpu-none-all", how: "cpu", fail: 99, set: null, sync: true, objects: 1, windowMs: FAIL_ALL_WINDOW },
  { name: "cpu-set-sync", how: "cpu", fail: 2, set: F, sync: true, objects: OBJECTS, windowMs: 3 * F + 15_000 },
  { name: "cpu-set", how: "cpu", fail: 1, set: F, sync: false, objects: OBJECTS, windowMs: 2 * F + 15_000 },
  { name: "oom-set-sync", how: "oom", fail: 1, set: F, sync: true, objects: OBJECTS, windowMs: 2 * F + 15_000 },
];

/** One object of a case: arm, observe for the window (polling the state), read the end state. */
async function runObject(c: Case, o: string) {
  const armed = await call(`/arm?o=${o}`, { method: "POST", body: { kind: "fail", how: c.how, fail: c.fail, set: c.set, sync: c.sync } });
  const t0 = armed.at as number;
  const polls: any[] = [];
  let first: number | null = null;
  const end = Date.now() + c.windowMs;
  while (Date.now() < end) {
    await sleep(1000);
    try {
      const s = await call(`/state?o=${o}`, { timeoutMs: 45_000 });
      polls.push({ t: s.now - t0, alarm: s.alarm === null ? null : s.alarm - t0, runs: s.runs.length, boots: s.boots.length });
      if (first === null && s.runs.length) first = s.runs[0].at - t0;
    } catch (e) {
      // A request queued behind a CPU loop can fail with the kill; outside a kill case it makes the run invalid.
      polls.push({ t: Date.now() - t0, error: String((e as Error).message).slice(0, 200) });
      if (c.how === "throw") invalid(`${c.name}/${o}: request failed outside a kill case: ${(e as Error).message}`);
    }
  }
  const s = await call(`/state?o=${o}`, { timeoutMs: 45_000 });
  if (first === null && s.runs.length) first = s.runs[0].at - t0;
  if (first === null || first > 10_000) invalid(`${c.name}/${o}: the first invocation did not start within 10 s (${first})`);
  if (c.how === "throw" && s.boots.length > 1) invalid(`${c.name}/${o}: the object rebooted ${s.boots.length - 1} time(s) in a throw case`);
  const rel = (x: number | null) => (x === null ? null : x - t0);
  const runs = s.runs.map((r: any, i: number) => ({
    n: r.n,
    at: rel(r.at),
    sincePrev: i ? r.at - s.runs[i - 1].at : null,
    alarmAtStart: rel(r.alarm_at_start),
    isRetry: !!r.is_retry,
    retryCount: r.retry_count,
    outcome: r.outcome ?? (r.n <= c.fail ? "failed" : "unknown"),
    boot: r.boot,
  }));
  const sets = s.sets.map((x: any) => ({ n: x.n, at: rel(x.at), target: rel(x.target) }));
  // "Kept": the next invocation after a failed one that set the alarm starts at the target (±1 s), not as a retry.
  const kept = runs
    .filter((r: any) => r.outcome === "failed" && c.set !== null)
    .map((r: any) => {
      const target = r.at + c.set!;
      const next = runs.find((x: any) => x.n === r.n + 1) ?? null;
      return { n: r.n, target, setRecorded: sets.some((x: any) => x.n === r.n), next: next && { at: next.at, isRetry: next.isRetry, retryCount: next.retryCount }, kept: !!next && Math.abs(next.at - target) <= 1000 && !next.isRetry };
    });
  const result = { case: c.name, object: o, armedAt: new Date(t0).toISOString(), runs, sets, boots: s.boots.map((b: any) => ({ boot: b.boot, at: rel(b.at) })), alarmAtEnd: rel(s.alarm), markerAtEnd: s.marker, kept, polls };
  say(`${c.name}/${o}:`, { runs: runs.map((r: any) => `${r.n}@${r.at}${r.isRetry ? `R${r.retryCount}` : ""}:${r.outcome}`).join(" "), kept: kept.map((k: any) => k.kept), alarmAtEnd: result.alarmAtEnd, boots: s.boots.length });
  return result;
}

async function failures() {
  const out: any[] = [];
  const cases = CASES.filter((c) => !LOCAL || c.how === "throw");
  // Throw cases run in parallel; kill cases one object at a time, after them (a kill must not reset another object).
  const throws = cases.filter((c) => c.how === "throw");
  out.push(...(await Promise.all(throws.flatMap((c) => Array.from({ length: c.objects }, (_, i) => runObject(c, `${c.name}-${tag}-${i}`))))));
  for (const c of cases.filter((x) => x.how !== "throw")) {
    for (let i = 0; i < c.objects; i++) out.push(await runObject(c, `${c.name}-${tag}-${i}`));
  }
  return out;
}

// ------------------------------------------------------------------ setup and teardown

async function remoteSetup(): Promise<{ cf: CfClient; account: string }> {
  const token = resolveToken();
  const accounts = (await (await fetch("https://api.cloudflare.com/client/v4/accounts", { headers: { authorization: `Bearer ${token}` } })).json()) as any;
  const account = accounts.result?.[0]?.id as string | undefined;
  if (!account) throw new Error("no account visible to the token (wrangler login?)");
  const cf = new CfClient({ accountId: account, token });
  const subdomain = ((await cf.request<{ subdomain?: string }>("GET", "/workers/subdomain")).result?.subdomain ?? "") as string;
  redact = (s) => {
    let out = s.split(account).join("<ACCOUNT_ID>");
    if (subdomain) out = out.split(subdomain).join("<subdomain>");
    return out.replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, "<email>");
  };
  base = `https://${NAME}.${subdomain}.workers.dev`;
  return { cf, account };
}

async function ourScripts(cf: CfClient): Promise<string[]> {
  const r = await cf.call<Array<{ id: string }>>("GET", "/workers/scripts");
  return r.map((s) => s.id).filter((id) => id.startsWith(PREFIX));
}

async function deploy(cf: CfClient) {
  const metadata = {
    main_module: "index.js",
    compatibility_date: "2026-10-01",
    compatibility_flags: [],
    bindings: [
      { type: "durable_object_namespace", name: "PROBE", class_name: "Probe" },
      { type: "secret_text", name: "TOKEN", text: TOKEN },
    ],
    exports: { Probe: { type: "durable-object", storage: "sqlite", state: "created" } },
    observability: { enabled: false },
    keep_bindings: [],
    limits: { cpu_ms: CPU_MS },
  };
  const r = await cf.request("PUT", `/workers/scripts/${NAME}`, workerForm(metadata as never, CODE));
  say(`PUT ${NAME}:`, r.success ? "ok" : r.errors);
  if (!r.success) throw new Error("upload failed");
  await cf.call("POST", `/workers/scripts/${NAME}/subdomain`, { enabled: true, previews_enabled: false });
  for (let i = 0; i < 60; i++) {
    const res = await fetch(`${base}/`, { headers: { authorization: `Bearer ${TOKEN}` } }).catch(() => null);
    if (res?.status === 200) return say("reachable:", await res.json());
    await sleep(2000);
  }
  throw new Error("not reachable");
}

async function teardown(cf: CfClient, account: string) {
  let how = "wrangler delete --force";
  try {
    const out = execFileSync("npx", ["--yes", "wrangler", "delete", "--name", NAME, "--force"], { cwd: tmpdir(), env: { ...process.env, CLOUDFLARE_ACCOUNT_ID: account }, stdio: ["ignore", "pipe", "pipe"], timeout: 120_000 }).toString();
    say("wrangler delete:", out.split("\n").filter((l) => /delet|success/i.test(l)).join(" | "));
  } catch (e) {
    how = "REST DELETE ?force=true (wrangler failed)";
    say("wrangler delete failed:", String((e as Error).message).slice(0, 300));
    const r = await cf.request("DELETE", `/workers/scripts/${NAME}?force=true`);
    say(`DELETE ${NAME}:`, r.success ? "ok" : r.errors);
  }
  const left = await ourScripts(cf);
  const ns = (await cf.call<Array<{ name: string; script?: string }>>("GET", "/workers/durable_objects/namespaces?per_page=1000")).filter((n) => (n.script ?? n.name ?? "").startsWith(PREFIX));
  ev.cleanup = { how, scriptsLeft: left, namespacesLeft: ns.map((n) => n.name), at: new Date().toISOString() };
  say("cleanup:", ev.cleanup);
}

// ------------------------------------------------------------------ main

let remote: { cf: CfClient; account: string } | null = null;
try {
  if (LOCAL) {
    mf = new Miniflare(convertV4MiniflareOptions({ workers: [{ name: "due-alarm", modules: [{ type: "ESModule", path: "index.js", contents: CODE }], compatibilityDate: "2026-10-01", durableObjects: { PROBE: { className: "Probe", useSQLite: true } }, bindings: { TOKEN } }], host: "127.0.0.1", port: 0 } as never));
    base = (await mf.ready).href.replace(/\/$/, "");
  } else {
    remote = await remoteSetup();
    const before = await ourScripts(remote.cf);
    if (before.length) throw new Error(`refusing: ${before.join(", ")} already exist(s)`);
    ev.inventory = { creates: [`Worker ${NAME}`, `DO namespace ${NAME}_Probe`], before: "no ember-bench-due-r20-* Worker" };
    await deploy(remote.cf);
  }
  ev.sync = await syncCost();
  ev.failures = await failures();
} catch (e) {
  invalid(`aborted: ${(e as Error).stack ?? e}`);
} finally {
  if (remote) await teardown(remote.cf, remote.account).catch((e) => invalid(`teardown: ${(e as Error).message}`));
  if (mf) await mf.dispose();
  ev.endedAt = new Date().toISOString();
  mkdirSync(EVIDENCE, { recursive: true });
  const file = LOCAL ? "due-alarm-r20-local" : "due-alarm-r20";
  writeFileSync(join(EVIDENCE, `${file}.json`), redact(JSON.stringify(ev, null, 2)));
  writeFileSync(join(EVIDENCE, `${file}-log.txt`), log.join("\n") + "\n");
  say(`wrote evidence/${file}.json; invalid: ${(ev.invalid as string[]).length}`);
}
