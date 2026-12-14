// #250 (D-109): where N > 1's Auth Durable Object CPU per operation goes. R8's bench app as R8 builds it (the CLI's
// project, `ember.shards`, the bench shim `auth-r8/shim.ts` without its probe), on Miniflare, with the Auth DO moved
// into a Worker of its own so that it runs in its own V8 isolate (as on Cloudflare, where an Auth shard is never in the
// app Worker's isolate). Every operation of R8's mix is sent one at a time (no overlap: each request's CPU is its own)
// and the Auth isolate is profiled through the V8 inspector: the busy time of its samples per operation is the Auth DO's
// CPU per operation (JavaScript, the SQLite and crypto calls made from it, GC; not workerd's own C++ outside V8).
// Synthetic users only (auth-r8/derive.ts). Write-up: auth-shards-cpu.md.
//
//   /tmp/claude-501/heavy.sh bun --conditions=@freecorps/ember-source run docs/spikes/local-bench/auth-shards-cpu.ts
//   bun --conditions=@freecorps/ember-source run docs/spikes/local-bench/auth-shards-cpu.ts analyze      (re-reads the profiles, prints the tables)
//
// Env: SHARDS ("1,8"), OPS ("gs,r,si,su,lk"), USERS (seeded, 4000), ROUNDS (5), K (ops per round, 300; si/su: K / 2),
// WARMUP (ops per op before the rounds, 300), INTERVAL (sampling µs, 50), ORDER ("ab": N = 1 then 8; "aba" repeats N = 1
// last, the drift check). Profiles and the summary go to packages/cli/.tmp/auth-cpu/ (not committed); the summary is
// copied to docs/spikes/local-bench/evidence/auth-shards-cpu-<LABEL>.json. WINDOWS ("100,100,200,…") and LABEL: see below.
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { createServer } from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Miniflare } from "../../../packages/cli/node_modules/miniflare/dist/src/index.js";
import { loadProject } from "../../../packages/cli/src/config.ts";
import { init, SAMPLE_AUTH_CONFIG, SAMPLE_USERS } from "../../../packages/cli/src/init.ts";
import { codegen } from "../../../packages/cli/src/codegen/index.ts";
import { buildWorker } from "../../../packages/cli/src/build.ts";
import { WORKER_BUILD_OPTIONS } from "../../../packages/cli/src/worker-bundle.ts";
import { miniflareOptions } from "../../../packages/cli/src/local.ts";
import { defaultHasher } from "../../../packages/auth/src/password.ts";
import { authConfigEmber, configureBuild } from "../remote/auth-r8/adapter.ts";
import { credsOf, layoutOf, type Creds } from "../remote/auth-r8/derive.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, "../../..");
const TMP = join(REPO, "packages/cli/.tmp/auth-cpu");
const EVIDENCE = (label: string) => join(HERE, `evidence/auth-shards-cpu-${label}.json`);
const SHIM = join(REPO, "docs/spikes/remote/auth-r8/shim.ts");
const env = (k: string, d: string) => process.env[k] ?? d;
const SHARDS = env("SHARDS", "1,8").split(",").map(Number);
const ORDER = env("ORDER", "ab");
const OPS = env("OPS", "gs,r,si,su,lk").split(",") as Op[];
const USERS = Number(env("USERS", "4000"));
const ROUNDS = Number(env("ROUNDS", "5"));
const K = Number(env("K", "300"));
const WARMUP = Number(env("WARMUP", "300"));
const INTERVAL = Number(env("INTERVAL", "50"));
/** Window sizes (ops) measured from a fresh isolate, no warm-up (the warm-up curve), in place of WARMUP and ROUNDS × K. */
const WINDOWS = process.env.WINDOWS ? process.env.WINDOWS.split(",").map(Number) : null;
/** The run's name: packages/cli/.tmp/auth-cpu/summary-<LABEL>.json and evidence/auth-shards-cpu-<LABEL>.json. */
const LABEL = env("LABEL", "main");
const HINT = "enam";
const PLACE_KEY = "5a".repeat(32);
const ADMIN = "bench-admin-token-0123456789";
const SEED_KEY = "auth-shards-cpu-seed-key";
const PASSWORD = "bench-password-0123456789";
const RUN = "cpu";

type Op = "gs" | "r" | "si" | "su" | "lk";
const say = (s: string) => console.log(s);

// ------------------------------------------------------------------ the bench app (R8's, scripts/auth-r8.ts)

// R8's schema and `bench.ts` (the `se` step's mutation; not driven here) and its auth.config.ts patch, verbatim.
const SCHEMA = `import { defineSchema, defineShard, defineTable, v } from "@freecorps/ember-server";

export default defineSchema({
  shards: { u: defineShard({ key: v.string(), locationHint: "enam" }) },
  tables: {
    profiles: defineTable({ userId: v.string(), email: v.string(), name: v.string(), credits: v.number() }).index("by_user", ["userId"]),
  },
});
`;
const BENCH = `import { mutation } from "./_generated/server";
export const check = mutation({ sensitive: true, args: {}, handler: (ctx) => { ctx.auth.require(); return null; } });
`;
function authConfig(n: number): string {
  const out = SAMPLE_AUTH_CONFIG.replace(
    "  plugins: [organization()],",
    `  plugins: [organization()],
  advanced: { ipAddress: { ipAddressHeaders: ["x-bench-ip"] } },
  ember: { ${authConfigEmber({ n, locationHint: HINT })}jwtTtl: "30m", refresh: { mode: "worker" } },`,
  );
  if (out === SAMPLE_AUTH_CONFIG) throw new Error("could not patch the sample auth config");
  return out;
}

function writeProject(n: number, tag: string): string {
  const root = join(TMP, `app-${tag}-n${n}`);
  rmSync(root, { recursive: true, force: true });
  mkdirSync(root, { recursive: true });
  init({ dir: root, project: "bench-auth", auth: true });
  for (const f of ["ember/messages.ts", "ember/crons.ts"]) rmSync(join(root, f), { force: true });
  const cfg = JSON.parse(readFileSync(join(root, "ember.json"), "utf8"));
  cfg.metrics = { enabled: true, dataset: "ember_bench_metrics" };
  cfg.environments = { local: {} };
  writeFileSync(join(root, "ember.json"), JSON.stringify(cfg, null, 2) + "\n");
  writeFileSync(join(root, "ember/schema.ts"), SCHEMA);
  writeFileSync(join(root, "ember/bench.ts"), BENCH);
  // Profile sync off, as R8 (D-103).
  const users = SAMPLE_USERS.replace("export const sync = internalMutation(", "const syncOffForR8 = internalMutation(");
  if (users === SAMPLE_USERS) throw new Error("could not patch the sample users module");
  writeFileSync(join(root, "ember/users.ts"), users);
  writeFileSync(join(root, "ember/auth.config.ts"), authConfig(n));
  return root;
}

const freePort = () =>
  new Promise<number>((ok) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const p = (s.address() as { port: number }).port;
      s.close(() => ok(p));
    });
  });

type Binding = { type?: string; worker?: string; exportName?: string };
type V5Worker = { config: { name: string; env: Record<string, unknown>; exports: Record<string, unknown>; triggers?: unknown }; dev?: Record<string, unknown> };

async function start(n: number, tag: string) {
  const root = writeProject(n, tag);
  configureBuild(WORKER_BUILD_OPTIONS as Record<string, unknown>, { shim: SHIM, n, locationHint: HINT, probe: false });
  const project = loadProject(root);
  const gen = await codegen(project);
  // The deploy's build (minified, `NODE_ENV` "production", no keepNames: esbuild's `__name` would add a call per closure
  // created, more of them at N > 1); the profile's frames are mapped back to the sources through its source maps.
  // MINIFY=0 builds unminified with names kept (readable frames, not the deployed cost).
  const minify = process.env.MINIFY !== "0";
  const build = await buildWorker(project, { outDir: join(project.stateDir, "build", "local"), env: "local", loaded: gen.loaded, minify, keepNames: !minify });
  if (n > 1) {
    mkdirSync(project.stateDir, { recursive: true });
    writeFileSync(join(project.stateDir, "auth-place-key"), `${PLACE_KEY}\n`, { mode: 0o600 });
  }
  const port = await freePort();
  const inspectorPort = await freePort();
  const opts = miniflareOptions(project, build, { persist: false, port, vars: { EMBER_ADMIN_TOKEN: ADMIN, EMBER_LOCAL_DEV: "0" } }) as unknown as { workers: V5Worker[]; inspectorPort?: number };
  const app = opts.workers[0]!;
  // As R8's dry run: the Cache API off (workers.dev has no colo tier, so every no-grant `/token` takes the Auth DO).
  app.dev = { ...app.dev, cacheAPI: false };
  // The Auth DO in a Worker of its own (its own isolate): the same modules and bindings; its Auth binding is itself,
  // every other Durable Object binding the app's.
  const name = app.config.name;
  const auth: V5Worker = { config: { ...app.config, name: "auth-iso", env: {}, exports: { Auth: app.config.exports.Auth } }, dev: { ...app.dev } };
  delete auth.config.triggers;
  for (const [k, v] of Object.entries(app.config.env)) {
    const b = v as Binding;
    auth.config.env[k] = b && b.type === "durable-object" ? { ...b, worker: b.exportName === "Auth" ? "auth-iso" : name } : v;
  }
  app.config.env.AUTH = { type: "durable-object", worker: "auth-iso", exportName: "Auth" };
  delete app.config.exports.Auth;
  opts.workers.push(auth);
  opts.inspectorPort = inspectorPort;
  const mf = new Miniflare(opts as never);
  const url = (await mf.ready).href.replace(/\/$/, "");
  return { mf, url, inspectorPort, buildBytes: build.bytes, buildDir: join(project.stateDir, "build", "local") };
}

// ------------------------------------------------------------------ the inspector (CDP)

type Profile = { nodes: PNode[]; samples: number[]; timeDeltas: number[]; startTime: number; endTime: number };
type PNode = { id: number; callFrame: { functionName: string; url: string; lineNumber: number; columnNumber: number }; children?: number[] };

async function inspector(port: number, title: string) {
  const targets = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()) as Array<{ webSocketDebuggerUrl: string; title: string; id: string }>;
  const t = targets.find((x) => x.title.includes(title));
  if (!t) throw new Error(`no inspector target "${title}" in ${targets.map((x) => x.title).join(", ")}`);
  const ws = new WebSocket(t.webSocketDebuggerUrl);
  await new Promise((r, j) => {
    ws.addEventListener("open", r, { once: true });
    ws.addEventListener("error", j, { once: true });
  });
  let id = 0;
  const waiting = new Map<number, (v: unknown) => void>();
  ws.addEventListener("message", (e) => {
    const m = JSON.parse(String(e.data)) as { id?: number; result?: unknown; error?: unknown };
    if (m.id && waiting.has(m.id)) waiting.get(m.id)!(m.error ? Promise.reject(new Error(JSON.stringify(m.error))) : m.result);
  });
  const call = <T = unknown>(method: string, params: Record<string, unknown> = {}) =>
    new Promise<T>((r) => {
      const i = ++id;
      waiting.set(i, r as (v: unknown) => void);
      ws.send(JSON.stringify({ id: i, method, params }));
    });
  await call("Profiler.enable");
  await call("Profiler.setSamplingInterval", { interval: INTERVAL });
  return { call, close: () => ws.close() };
}

/**
 * A profile's busy samples (every sample but `(idle)`) and its tick (the median time between samples). workerd runs
 * every isolate on one thread and uses V8's Locker, so V8 skips a sample whenever the Auth isolate is not locked (the app
 * Worker's isolate runs): the next sample's time delta then spans the other isolate's work (a sign-in's scrypt, in the
 * Worker, showed up as 35 ms "in" the Auth DO). So time is busy samples × tick, never the sum of the deltas.
 */
function samplesOf(p: Profile): { samples: number; tick: number } {
  const idle = new Set(p.nodes.filter((n) => n.callFrame.functionName === "(idle)").map((n) => n.id));
  let busy = 0;
  for (const s of p.samples) if (!idle.has(s)) busy++;
  const short = p.timeDeltas.slice(1).filter((d) => d > 0 && d < 4 * INTERVAL).sort((x, y) => x - y);
  return { samples: busy, tick: short.length ? short[Math.floor(short.length / 2)]! : NaN };
}

/** The sampler's tick for a set of rounds: the median of their ticks, each weighted by its samples. */
function tickOf(rounds: Round[]): number {
  const xs = rounds.filter((r) => Number.isFinite(r.tick)).sort((a, b) => a.tick - b.tick);
  const total = xs.reduce((a, r) => a + r.samples, 0);
  let acc = 0;
  for (const r of xs) if ((acc += r.samples) >= total / 2) return r.tick;
  return NaN;
}

// ------------------------------------------------------------------ workerd's own CPU (the cross-check)

function workerdPids(): number[] {
  const out = execFileSync("ps", ["-A", "-o", "pid=,ppid=,comm="], { encoding: "utf8" });
  const rows = out.trim().split("\n").map((l) => l.trim().split(/\s+/, 3) as [string, string, string]);
  const mine = new Set([String(process.pid)]);
  // Descendants of this process whose command is workerd.
  let grew = true;
  while (grew) {
    grew = false;
    for (const [pid, ppid] of rows) if (mine.has(ppid) && !mine.has(pid)) (mine.add(pid), (grew = true));
  }
  return rows.filter(([pid, , comm]) => mine.has(pid) && pid !== String(process.pid) && /workerd/.test(comm)).map(([pid]) => Number(pid));
}
function cpuMs(pids: number[]): number {
  if (!pids.length) return NaN;
  const out = execFileSync("ps", ["-o", "time=", "-p", pids.join(",")], { encoding: "utf8" });
  return out
    .trim()
    .split("\n")
    .map((s) => {
      // macOS prints `MMM:SS.ss` (minutes keep growing); procps prints `[DD-]HH:MM:SS`. Every field before the
      // seconds is worth 60× the next, and a day prefix 24 hours.
      const [days, rest] = s.trim().includes("-") ? (s.trim().split("-") as [string, string]) : ["0", s.trim()];
      const secs = rest.split(":").reduce((a, f) => a * 60 + Number(f), 0) + Number(days) * 86400;
      if (!Number.isFinite(secs)) throw new Error(`ps time: cannot parse "${s.trim()}"`);
      return secs * 1000;
    })
    .reduce((a, b) => a + b, 0);
}

// ------------------------------------------------------------------ the operations

let ipSeq = 0;
const ip = () => `198.${18 + ((ipSeq >> 16) & 1)}.${(ipSeq >> 8) & 255}.${ipSeq++ & 255}`;
let rand = 0x2545f491;
const next = () => ((rand = (Math.imul(rand ^ (rand >>> 15), 0x2c1b3c6d) + 0x6d2b79f5) >>> 0), rand / 2 ** 32);
let signUps = 0;

function opsFor(url: string, creds: Creds[]): Record<Op, () => Promise<Response>> {
  const pick = () => creds[Math.floor(next() * creds.length)]!;
  return {
    gs: () => fetch(`${url}/api/auth/get-session`, { headers: { authorization: `Bearer ${pick().token}`, "x-ember-grant": "none" } }),
    r: () => fetch(`${url}/api/auth/token`, { headers: { authorization: `Bearer ${pick().token}` } }),
    si: () => fetch(`${url}/api/auth/sign-in/email`, { method: "POST", headers: { "content-type": "application/json", origin: url, "x-bench-ip": ip() }, body: JSON.stringify({ email: pick().email, password: PASSWORD }) }),
    su: () => {
      const c = signUps++;
      return fetch(`${url}/api/auth/sign-up/email`, { method: "POST", headers: { "content-type": "application/json", origin: url, "x-bench-ip": ip() }, body: JSON.stringify({ email: `bench-${RUN}-new-${process.pid}-${c}@example.com`, password: PASSWORD, name: `bench new ${c}` }) });
    },
    lk: () => fetch(`${url}/api/auth/_bench/lookup`, { headers: { "x-bench-token": ADMIN, "x-bench-sid": pick().sid } }),
  };
}

async function check(op: Op, r: Response): Promise<void> {
  const body = await r.text();
  if (r.status !== 200) throw new Error(`${op}: ${r.status} ${body.slice(0, 200)}`);
  if (op === "lk" && !JSON.parse(body).found) throw new Error("lk: session not found");
  if (op === "gs" && !JSON.parse(body)?.session?.id) throw new Error("gs: no session");
  if (op === "r" && !(typeof JSON.parse(body)?.token === "string")) throw new Error("r: no token");
}

// ------------------------------------------------------------------ one N

type Round = { ops: number; samples: number; tick: number; workerdMs: number; file: string };
type Result = { n: number; buildBytes: number; buildDir: string; ops: Record<string, Round[]> };

async function runN(n: number, tag: string): Promise<Result> {
  say(`N = ${n} (${tag}): building and starting`);
  const { mf, url, inspectorPort, buildBytes, buildDir } = await start(n, tag);
  let insp: Awaited<ReturnType<typeof inspector>> | undefined;
  try {
    const layout = await layoutOf(n, n > 1 ? PLACE_KEY : undefined);
    const hash = await defaultHasher.hash(PASSWORD);
    const t0 = Date.now();
    for (let from = 0; from < USERS; from += 500) {
      const r = await fetch(`${url}/api/auth/_bench/seed`, { method: "POST", headers: { "x-bench-token": ADMIN, "content-type": "application/json" }, body: JSON.stringify({ run: RUN, key: SEED_KEY, from, count: Math.min(500, USERS - from), hash, now: Date.now(), cls: "here" }) });
      const b = (await r.json()) as { ok: boolean; error?: string };
      if (!b.ok) throw new Error(`seed: ${b.error}`);
    }
    const creds: Creds[] = [];
    for (let i = 0; i < USERS; i++) creds.push(await credsOf(SEED_KEY, layout, RUN, i));
    const perShard = creds.reduce<Record<number, number>>((a, c) => ((a[c.home] = (a[c.home] ?? 0) + 1), a), {});
    say(`  seeded ${USERS} users in ${Date.now() - t0} ms, per shard ${JSON.stringify(perShard)}`);
    const ops = opsFor(url, creds);
    insp = await inspector(inspectorPort, "auth-iso");
    const pids = workerdPids();
    const out: Result = { n, buildBytes, buildDir, ops: {} };
    for (const op of OPS) {
      // Sign-ins and sign-ups cost the Worker a scrypt each (slow to send); a lookup is ~10× cheaper than the rest.
      const k = op === "si" || op === "su" ? Math.ceil(K / 2) : op === "lk" ? 3 * K : K;
      if (!WINDOWS) for (let i = 0; i < WARMUP; i++) await check(op, await ops[op]());
      const rounds: Round[] = [];
      const sizes = WINDOWS ?? Array<number>(ROUNDS).fill(k);
      for (const [round, k] of sizes.entries()) {
        await insp.call("Profiler.start");
        const c0 = cpuMs(pids);
        for (let i = 0; i < k; i++) await check(op, await ops[op]());
        const c1 = cpuMs(pids);
        const { profile } = await insp.call<{ profile: Profile }>("Profiler.stop");
        const file = join(TMP, "profiles", `${LABEL}-${tag}-n${n}-${op}-${round}.cpuprofile`);
        writeFileSync(file, JSON.stringify(profile));
        rounds.push({ ops: k, ...samplesOf(profile), workerdMs: c1 - c0, file });
      }
      out.ops[op] = rounds;
      // `out.ops` already holds this op's rounds: the tick is over every op this run has measured so far, each once.
      const tick = tickOf(Object.values(out.ops).flat());
      const per = rounds.map((r) => (r.samples * tick) / r.ops).sort((a, b) => a - b);
      say(`  ${op}: Auth DO ${per[Math.floor(per.length / 2)]!.toFixed(0)} µs/op (${per[0]!.toFixed(0)}–${per.at(-1)!.toFixed(0)}), tick ${tick} µs, workerd ${(rounds.reduce((a, r) => a + r.workerdMs, 0) * 1000 / rounds.reduce((a, r) => a + r.ops, 0)).toFixed(0)} µs/op`);
    }
    return out;
  } finally {
    insp?.close();
    await mf.dispose();
  }
}

// ------------------------------------------------------------------ the profiles' attribution

type Frame = PNode["callFrame"];
const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
/** A source map's segments per generated line: [generated column, source index, original line]. */
type Decoded = { sources: string[]; lines: Array<Array<[number, number, number]>> };
function decodeMap(file: string): Decoded {
  const m = JSON.parse(readFileSync(file, "utf8")) as { sources: string[]; mappings: string };
  const lines: Decoded["lines"] = [];
  let src = 0;
  let oLine = 0;
  let oCol = 0;
  let name = 0;
  for (const line of m.mappings.split(";")) {
    const segs: Array<[number, number, number]> = [];
    let gCol = 0;
    for (const seg of line ? line.split(",") : []) {
      const v: number[] = [];
      let shift = 0;
      let acc = 0;
      for (const ch of seg) {
        const d = B64.indexOf(ch);
        if (d < 0) throw new Error(`source map ${file}: "${ch}" is not a base64 VLQ digit`);
        acc += (d & 31) << shift;
        if (d & 32) shift += 5;
        else {
          v.push(acc & 1 ? -(acc >>> 1) : acc >>> 1);
          acc = 0;
          shift = 0;
        }
      }
      gCol += v[0]!;
      if (v.length >= 4) {
        src += v[1]!;
        oLine += v[2]!;
        oCol += v[3]!;
        if (v.length >= 5) name += v[4]!;
        segs.push([gCol, src, oLine]);
      }
    }
    lines.push(segs);
  }
  // A short, build-independent name per source: from `packages/` or the package inside `node_modules/`.
  const sources = m.sources.map((x) => (x.includes("node_modules/") ? x.slice(x.lastIndexOf("node_modules/") + 13) : x.includes("packages/") ? x.slice(x.indexOf("packages/")) : x.replace(/^(\.\.\/)+/, "")));
  return { sources, lines };
}
const maps = new Map<string, Map<string, Decoded | null>>();
function mapsOf(dir: string): Map<string, Decoded | null> {
  let m = maps.get(dir);
  if (!m) maps.set(dir, (m = new Map()));
  return m;
}
/**
 * A frame's function as `name original/file.ts:line` (the source map of its build). A frame the map cannot place (no
 * map beside the chunk, no segment on its line, a source index the map does not list) is pooled under its name and the
 * kind of file it ran in, `name (unmapped chunk.js)`: never its generated position, which differs between the N = 1 and
 * N = 8 builds and would make the same function a gain in one and a loss in the other.
 */
function keyOf(f: Frame, dir: string): string {
  // Minified names (one or two characters) say nothing: the source position names the function.
  const fn = f.functionName.length > 2 ? f.functionName : f.functionName ? "(fn)" : "(anonymous)";
  const base = f.url.split("/").pop() || "";
  if (!base.endsWith(".js")) return fn;
  const m = mapsOf(dir);
  if (!m.has(base)) m.set(base, existsSync(join(dir, `${base}.map`)) ? decodeMap(join(dir, `${base}.map`)) : null);
  const d = m.get(base);
  const segs = d?.lines[f.lineNumber];
  const unmapped = `${fn} (unmapped ${base.replace(/-[A-Z0-9]{8}\.js$/, ".js")})`;
  if (!d || !segs?.length) return unmapped;
  let best = segs[0]!;
  for (const s of segs) if (s[0] <= f.columnNumber) best = s;
  const source = d.sources[best[1]];
  return source === undefined ? unmapped : `${fn} ${source}:${best[2] + 1}`;
}

/** Per function key: self and inclusive samples (each sample counted once per distinct key on its stack). */
function attribute(p: Profile, dir: string) {
  const nodes = new Map(p.nodes.map((x) => [x.id, x]));
  const parent = new Map<number, number>();
  for (const x of p.nodes) for (const c of x.children ?? []) parent.set(c, x.id);
  const self = new Map<string, number>();
  const incl = new Map<string, number>();
  for (let i = 0; i < p.samples.length; i++) {
    const dt = 1;
    const leaf = nodes.get(p.samples[i]!)!;
    if (leaf.callFrame.functionName === "(idle)") continue;
    const k = keyOf(leaf.callFrame, dir);
    self.set(k, (self.get(k) ?? 0) + dt);
    const seen = new Set<string>();
    for (let cur: number | undefined = leaf.id; cur !== undefined; cur = parent.get(cur)) {
      const kk = keyOf(nodes.get(cur)!.callFrame, dir);
      if (seen.has(kk)) continue;
      seen.add(kk);
      incl.set(kk, (incl.get(kk) ?? 0) + dt);
    }
  }
  return { self, incl };
}

function sumMaps(files: Array<{ file: string; dir: string }>, ops: number, tick: number) {
  const self = new Map<string, number>();
  const incl = new Map<string, number>();
  for (const f of files) {
    const a = attribute(JSON.parse(readFileSync(f.file, "utf8")) as Profile, f.dir);
    for (const [k, v] of a.self) self.set(k, (self.get(k) ?? 0) + (v * tick) / ops);
    for (const [k, v] of a.incl) incl.set(k, (incl.get(k) ?? 0) + (v * tick) / ops);
  }
  return { self, incl };
}

/** The median; of an even count, the mean of the two middle values. */
const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
};
/** R8's mix (scripts/auth-r8.ts `MIX`): operations per second per unit u. */
const MIX: Record<Op, number> = { gs: 464, r: 116, si: 46.4, su: 4.8, lk: 464 };

function analyze(results: Result[]) {
  const byN = new Map<number, Result[]>();
  for (const r of results) byN.set(r.n, [...(byN.get(r.n) ?? []), r]);
  const ns = [...byN.keys()].sort((a, b) => a - b);
  const lines: string[] = [];
  lines.push(`| op | ${ns.map((n) => `N = ${n}: Auth DO µs/op, median (range)`).join(" | ")} | ratio | ${ns.map((n) => `N = ${n}: workerd µs/op`).join(" | ")} |`);
  lines.push(`|---|${ns.map(() => "---|").join("")}---|${ns.map(() => "---|").join("")}`);
  for (const op of OPS) {
    const per = ns.map((n) =>
      byN.get(n)!.flatMap((r) => {
        const tick = tickOf(Object.values(r.ops).flat());
        return (r.ops[op] ?? []).map((x) => (x.samples * tick) / x.ops);
      }),
    );
    const wd = ns.map((n) => {
      const rs = byN.get(n)!.flatMap((r) => r.ops[op] ?? []);
      return (rs.reduce((a, r) => a + r.workerdMs, 0) * 1000) / rs.reduce((a, r) => a + r.ops, 0);
    });
    if (per.some((p) => !p.length)) continue;
    const meds = per.map(median);
    lines.push(`| ${op} | ${per.map((p, i) => `${meds[i]!.toFixed(0)} (${Math.min(...p).toFixed(0)}–${Math.max(...p).toFixed(0)})`).join(" | ")} | ${(meds.at(-1)! / meds[0]!).toFixed(2)} | ${wd.map((w) => w.toFixed(0)).join(" | ")} |`);
  }
  say("\n" + lines.join("\n"));
  // The drift check: each pass of an N measured more than once (ORDER=aba), per op, and the larger over the smaller.
  for (const n of ns) {
    const runs = byN.get(n)!;
    if (runs.length < 2) continue;
    say(`\nN = ${n}, each pass: Auth DO µs/op, median (range)`);
    say(`| op | ${runs.map((_, i) => `pass ${i + 1}`).join(" | ")} | larger / smaller median |`);
    say(`|---|${runs.map(() => "---|").join("")}---|`);
    for (const op of OPS) {
      const per = runs.map((r) => (r.ops[op] ?? []).map((x) => (x.samples * tickOf(Object.values(r.ops).flat())) / x.ops));
      if (per.some((p) => !p.length)) continue;
      const meds = per.map(median);
      say(`| ${op} | ${per.map((p, i) => `${meds[i]!.toFixed(0)} (${Math.min(...p).toFixed(0)}–${Math.max(...p).toFixed(0)})`).join(" | ")} | ${(Math.max(...meds) / Math.min(...meds)).toFixed(2)} |`);
    }
  }
  // R8's mix, weighted by the medians above: µs per mix operation, and each op's share of the delta.
  if (!WINDOWS && ns.length >= 2 && OPS.every((op) => MIX[op] !== undefined)) {
    const medOf = (n: number, op: Op) => median(byN.get(n)!.flatMap((r) => (r.ops[op] ?? []).map((x) => (x.samples * tickOf(Object.values(r.ops).flat())) / x.ops)));
    const total = OPS.reduce((a, op) => a + MIX[op], 0);
    const mix = (n: number) => OPS.reduce((a, op) => a + MIX[op] * medOf(n, op), 0) / total;
    const [a, b] = [ns[0]!, ns.at(-1)!];
    say(`\nR8's mix (${OPS.map((op) => `${MIX[op]} ${op}`).join(", ")}): Auth DO ${mix(a).toFixed(1)} → ${mix(b).toFixed(1)} µs per mix op (${(mix(b) / mix(a)).toFixed(3)}×); share of the delta: ${OPS.map((op) => `${op} ${((100 * MIX[op] * (medOf(b, op) - medOf(a, op))) / total / (mix(b) - mix(a))).toFixed(1)}%`).join(", ")}`);
  }
  if (WINDOWS) {
    // The warm-up curve: µs per op in each window, by ops served before it (cumulative).
    for (const op of OPS) {
      say(`\n${op}: from a fresh isolate, Auth DO µs/op per window`);
      say(`| ops served before | window | ${ns.map((n) => `N = ${n}`).join(" | ")} |`);
      say(`|---|---|${ns.map(() => "---|").join("")}`);
      const ofN = ns.map((n) => byN.get(n)![0]!);
      let before = 0;
      for (const [i, w] of WINDOWS.entries()) {
        say(`| ${before} | ${w} | ${ofN.map((r) => ((r.ops[op]![i]!.samples * tickOf(Object.values(r.ops).flat())) / r.ops[op]![i]!.ops).toFixed(0)).join(" | ")} |`);
        before += w;
      }
    }
    return;
  }
  if (ns.length < 2) return;
  const [a, b] = [ns[0]!, ns.at(-1)!];
  for (const op of OPS) {
    const files = (n: number) => byN.get(n)!.flatMap((r) => (r.ops[op] ?? []).map((x) => ({ ...x, dir: r.buildDir, tick: tickOf(Object.values(r.ops).flat()) })));
    const fa = files(a);
    const fb = files(b);
    if (!fa.length || !fb.length) continue;
    const ma = sumMaps(fa, fa.reduce((s, r) => s + r.ops, 0), fa[0]!.tick);
    const mb = sumMaps(fb, fb.reduce((s, r) => s + r.ops, 0), fb[0]!.tick);
    const diff = (x: Map<string, number>, y: Map<string, number>) =>
      [...new Set([...x.keys(), ...y.keys()])].map((k) => ({ k, a: x.get(k) ?? 0, b: y.get(k) ?? 0, d: (y.get(k) ?? 0) - (x.get(k) ?? 0) })).sort((p, q) => q.d - p.d);
    say(`\n### ${op}: N = ${b} − N = ${a}, µs per op`);
    say(`inclusive (top 45 by delta):`);
    for (const r of diff(ma.incl, mb.incl).slice(0, 45)) say(`  ${r.d.toFixed(1).padStart(8)}  ${r.a.toFixed(1).padStart(8)} → ${r.b.toFixed(1).padStart(8)}  ${r.k}`);
    say(`self (top 30 by delta):`);
    for (const r of diff(ma.self, mb.self).slice(0, 30)) say(`  ${r.d.toFixed(1).padStart(8)}  ${r.a.toFixed(1).padStart(8)} → ${r.b.toFixed(1).padStart(8)}  ${r.k}`);
  }
}

/**
 * Each busy sample charged to the innermost frame of Ember's auth package (`packages/auth/src`) on its stack, the
 * library and native frames it called included; a sample with no such frame (a Better Auth continuation, the runtime)
 * to `(no Ember auth frame)`. Exclusive: the per-function times add up to the op's total.
 */
function emberOwned(p: Profile, dir: string): Map<string, number> {
  const nodes = new Map(p.nodes.map((x) => [x.id, x]));
  const parent = new Map<number, number>();
  for (const x of p.nodes) for (const c of x.children ?? []) parent.set(c, x.id);
  const memo = new Map<number, string>();
  const out = new Map<string, number>();
  for (const s of p.samples) {
    if (nodes.get(s)!.callFrame.functionName === "(idle)") continue;
    let k = memo.get(s);
    if (k === undefined) {
      k = "(no Ember auth frame)";
      for (let cur: number | undefined = s; cur !== undefined; cur = parent.get(cur)) {
        const kk = keyOf(nodes.get(cur)!.callFrame, dir);
        if (kk.includes(" packages/auth/src/") || kk.includes(" auth/src/")) {
          k = kk;
          break;
        }
      }
      memo.set(s, k);
    }
    out.set(k, (out.get(k) ?? 0) + 1);
  }
  return out;
}

/** `owned`: per op, N = b − N = a of `emberOwned`, µs per op, by function and by file. */
function owned(results: Result[]): void {
  const ns = [...new Set(results.map((r) => r.n))].sort((a, b) => a - b);
  const [a, b] = [ns[0]!, ns.at(-1)!];
  for (const op of OPS) {
    const of = (n: number) => {
      const m = new Map<string, number>();
      let ops = 0;
      for (const r of results.filter((x) => x.n === n)) {
        const tick = tickOf(Object.values(r.ops).flat());
        for (const x of r.ops[op] ?? []) {
          ops += x.ops;
          for (const [k, v] of emberOwned(JSON.parse(readFileSync(x.file, "utf8")) as Profile, r.buildDir)) m.set(k, (m.get(k) ?? 0) + v * tick);
        }
      }
      for (const [k, v] of m) m.set(k, v / ops);
      return m;
    };
    const ma = of(a);
    const mb = of(b);
    if (!ma.size || !mb.size) continue;
    const file = (k: string) => k.split(" ").at(-1)!.replace(/:\d+$/, "");
    const byFile = (m: Map<string, number>) => {
      const f = new Map<string, number>();
      for (const [k, v] of m) f.set(file(k), (f.get(file(k)) ?? 0) + v);
      return f;
    };
    const rows = (x: Map<string, number>, y: Map<string, number>, top: number) =>
      [...new Set([...x.keys(), ...y.keys()])]
        .map((k) => ({ k, a: x.get(k) ?? 0, b: y.get(k) ?? 0 }))
        .sort((p, q) => Math.abs(q.b - q.a) - Math.abs(p.b - p.a))
        .slice(0, top);
    const total = (m: Map<string, number>) => [...m.values()].reduce((s, v) => s + v, 0);
    say(`\n### ${op}: µs per op by innermost Ember auth frame, N = ${a} → N = ${b} (total ${total(ma).toFixed(0)} → ${total(mb).toFixed(0)})`);
    say("by file:");
    for (const r of rows(byFile(ma), byFile(mb), 14)) say(`  ${(r.b - r.a).toFixed(1).padStart(8)}  ${r.a.toFixed(1).padStart(8)} → ${r.b.toFixed(1).padStart(8)}  ${r.k}`);
    say("by function:");
    for (const r of rows(ma, mb, 30)) say(`  ${(r.b - r.a).toFixed(1).padStart(8)}  ${r.a.toFixed(1).padStart(8)} → ${r.b.toFixed(1).padStart(8)}  ${r.k}`);
  }
}

// ------------------------------------------------------------------ main

if (process.argv[2] === "owned") {
  owned(JSON.parse(readFileSync(join(TMP, `summary-${LABEL}.json`), "utf8")).results as Result[]);
} else if (process.argv[2] === "stacks") {
  const [, , , n, op, needle] = process.argv;
  stacks(JSON.parse(readFileSync(join(TMP, `summary-${LABEL}.json`), "utf8")).results as Result[], Number(n), op!, needle!);
} else if (process.argv[2] === "analyze") {
  analyze(JSON.parse(readFileSync(join(TMP, `summary-${LABEL}.json`), "utf8")).results as Result[]);
} else {
  mkdirSync(join(TMP, "profiles"), { recursive: true });
  for (const f of existsSync(join(TMP, "profiles")) ? readdirSync(join(TMP, "profiles")) : []) if (f.startsWith(`${LABEL}-`)) rmSync(join(TMP, "profiles", f));
  const plan = ORDER === "aba" ? [SHARDS[0]!, ...SHARDS.slice(1), SHARDS[0]!] : SHARDS;
  const results: Result[] = [];
  for (const [i, n] of plan.entries()) results.push(await runN(n, `p${i}`));
  const summary = { at: new Date().toISOString(), node: process.versions, bun: process.versions.bun, env: { SHARDS, OPS, USERS, ROUNDS, K, WARMUP, INTERVAL, ORDER, WINDOWS, LABEL }, results };
  writeFileSync(join(TMP, `summary-${LABEL}.json`), JSON.stringify(summary, null, 2));
  mkdirSync(join(HERE, "evidence"), { recursive: true });
  // The evidence: the summary without the local profile paths.
  writeFileSync(EVIDENCE(LABEL), JSON.stringify({ ...summary, results: results.map((r) => ({ n: r.n, buildBytes: r.buildBytes, ops: Object.fromEntries(Object.entries(r.ops).map(([op, rs]) => [op, rs.map(({ file: _f, ...x }) => x)])) })) }, null, 2) + "\n");
  analyze(results);
  if (!WINDOWS) owned(results);
  process.exit(0);
}

/** `stacks <n> <op> <substring>`: the distinct stacks (leaf first) whose frames include `substring`, with µs per op. */
function stacks(results: Result[], n: number, op: string, needle: string): void {
  const runs = results.filter((r) => r.n === n);
  const rounds = runs.flatMap((r) => (r.ops[op] ?? []).map((x) => ({ ...x, dir: r.buildDir })));
  const tick = tickOf(runs.flatMap((r) => Object.values(r.ops).flat()));
  const ops = rounds.reduce((a, r) => a + r.ops, 0);
  const out = new Map<string, number>();
  for (const r of rounds) {
    const p = JSON.parse(readFileSync(r.file, "utf8")) as Profile;
    const nodes = new Map(p.nodes.map((x) => [x.id, x]));
    const parent = new Map<number, number>();
    for (const x of p.nodes) for (const c of x.children ?? []) parent.set(c, x.id);
    for (const s of p.samples) {
      const chain: string[] = [];
      for (let cur: number | undefined = s; cur !== undefined; cur = parent.get(cur)) chain.push(keyOf(nodes.get(cur)!.callFrame, r.dir));
      const i = chain.findIndex((k) => k.includes(needle));
      if (i < 0) continue;
      const k = chain.slice(Math.max(0, i - 3), i + 12).join("  <  ");
      out.set(k, (out.get(k) ?? 0) + 1);
    }
  }
  for (const [k, c] of [...out].sort((a, b) => b[1] - a[1]).slice(0, 25)) say(`${((c * tick) / ops).toFixed(1).padStart(7)} µs/op  ${k}`);
}
