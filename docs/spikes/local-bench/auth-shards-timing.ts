// #217 c4a (review A, A-5): can a client tell, from a sign-in's timing, whether an email is registered on another
// shard than its directory shard D (the keyed request is answered by D with the redirect the Worker follows once, then
// served by the home), registered on D itself, or unknown (served on D with Better Auth's dummy hash)?
//
//   bun --conditions=@freecorps/ember-source run docs/spikes/local-bench/auth-shards-timing.ts
//
// Method: the bench Worker (auth-shards-worker.ts) at N = 4 on local Miniflare; USERS users per registered class,
// each signed up on a chosen shard through the Worker's `/__seed` (D itself, or D + 1 mod N), D computed here with the
// bench's K_place. Then SAMPLES wrong-password sign-ins per class over real HTTP, one at a time, the three classes
// interleaved in a seeded random order, each from its own address (the limiter counts and refuses none), timed by the
// client's wall clock (workerd's own timers do not advance during CPU). Two-sided Mann-Whitney U per pair (normal
// approximation with the tie correction): a pair is distinguishable when p < ALPHA. SHARDS=1 is the baseline: registered
// (signed up through the Worker) against unknown, no routing. Env: SHARDS (4), USERS (40),
// SAMPLES (400), ALPHA (0.01), OUT (append the summary there).
import { appendFileSync } from "node:fs";
import { join, resolve } from "node:path";
import * as esbuild from "../../../packages/cli/node_modules/esbuild/lib/main.js";
import { convertV4MiniflareOptions, Miniflare } from "../../../packages/cli/node_modules/miniflare/dist/src/index.js";
import { importPlaceKey, place } from "../../../packages/auth/src/routing.ts";

const REPO = resolve(import.meta.dir, "../../..");
const N = Number(process.env.SHARDS ?? 4);
const USERS = Number(process.env.USERS ?? 40);
const SAMPLES = Number(process.env.SAMPLES ?? 400);
const ALPHA = Number(process.env.ALPHA ?? 0.01);
const say = (s: string) => {
  console.log(s);
  if (process.env.OUT) appendFileSync(process.env.OUT, s + "\n");
};
let ipSeq = 0;
const ip = () => `10.${(ipSeq >> 16) & 255}.${(ipSeq >> 8) & 255}.${ipSeq++ & 255}`;
// A seeded generator (mulberry32): the order is reproducible.
let seed = 0x217c4a;
const rand = () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

const bundle = async (): Promise<string> =>
  (
    await esbuild.build({
      entryPoints: [join(REPO, "docs/spikes/local-bench/auth-shards-worker.ts")],
      bundle: true,
      format: "esm",
      platform: "neutral",
      target: "es2022",
      conditions: ["@freecorps/ember-source", "workerd", "worker", "browser", "import"],
      mainFields: ["module", "main"],
      external: ["cloudflare:*", "node:*"],
      define: { __AUTH_SHARDS__: String(N) },
      write: false,
      minify: true,
      logLevel: "error",
    })
  ).outputFiles[0]!.text;

/** Two-sided Mann-Whitney U, normal approximation with the tie correction: { z, p }. */
function mannWhitney(a: number[], b: number[]): { z: number; p: number } {
  const all = [...a.map((v) => ({ v, g: 0 })), ...b.map((v) => ({ v, g: 1 }))].sort((x, y) => x.v - y.v);
  const ranks = new Array<number>(all.length);
  let ties = 0;
  for (let i = 0; i < all.length; ) {
    let j = i;
    while (j + 1 < all.length && all[j + 1]!.v === all[i]!.v) j++;
    const t = j - i + 1;
    ties += t ** 3 - t;
    for (let k = i; k <= j; k++) ranks[k] = (i + j) / 2 + 1;
    i = j + 1;
  }
  const n1 = a.length;
  const n2 = b.length;
  const r1 = all.reduce((s, x, i) => s + (x.g === 0 ? ranks[i]! : 0), 0);
  const u = r1 - (n1 * (n1 + 1)) / 2;
  const nn = n1 + n2;
  const sigma = Math.sqrt(((n1 * n2) / 12) * (nn + 1 - ties / (nn * (nn - 1))));
  const z = (u - (n1 * n2) / 2) / sigma;
  return { z, p: 2 * (1 - phi(Math.abs(z))) };
}
// The standard normal CDF (Abramowitz and Stegun 26.2.17).
function phi(x: number): number {
  const t = 1 / (1 + 0.2316419 * x);
  const d = Math.exp((-x * x) / 2) / Math.sqrt(2 * Math.PI);
  return 1 - d * t * (0.31938153 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
}
const q = (xs: number[], f: number) => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(f * xs.length))]!;

const mf = new Miniflare(
  convertV4MiniflareOptions({
    workers: [
      {
        name: "auth-shards-timing",
        modules: [{ type: "ESModule", path: "worker.mjs", contents: await bundle() }],
        compatibilityDate: "2026-10-01",
        compatibilityFlags: ["nodejs_compat"],
        durableObjects: { AUTH: { className: "Auth", useSQLite: true } },
        bindings: { EMBER_AUTH_SECRET: "bench-secret-bench-secret-bench-secret-0123456789", EMBER_AUTH_URL: "http://localhost:8787" },
      },
    ],
    host: "127.0.0.1",
    port: 0,
  } as never),
);
let failed = 0;
try {
  const origin = "http://localhost:8787";
  const base = (await mf.ready).href.replace(/\/$/, "");
  const headers = () => ({ "content-type": "application/json", origin, "x-bench-ip": ip() });
  const key = await importPlaceKey("5a".repeat(32));
  const dirOf = async (email: string) => (await place(key, `email:${email}`)) % N;
  const run = Date.now().toString(36);
  const classes = { here: [] as string[], elsewhere: [] as string[], unknown: [] as string[] };
  for (let i = 0; i < USERS; i++) {
    // At N = 1 (the baseline) there is no other shard: "here" is a registered user, signed up through the Worker.
    for (const c of N === 1 ? (["here"] as const) : (["here", "elsewhere"] as const)) {
      const email = `${c}-${run}-${i}@bench.test`;
      const d = await dirOf(email);
      const shard = c === "here" ? d : (d + 1) % N;
      const body = JSON.stringify({ email, password: "password-123456", name: "T" });
      const res = await fetch(N === 1 ? `${base}/api/auth/sign-up/email` : `${base}/__seed?shard=${shard}`, { method: "POST", headers: headers(), body });
      if (res.status !== 200) throw new Error(`seed ${c} ${email} on ${shard}: ${res.status} ${await res.text()}`);
      classes[c].push(email);
    }
    classes.unknown.push(`unknown-${run}-${i}@bench.test`);
  }
  const signIn = (email: string, password: string) =>
    fetch(`${base}/api/auth/sign-in/email`, { method: "POST", headers: headers(), body: JSON.stringify({ email, password }) });
  // The seeds are where they should be: each registered class signs in with the right password through the Worker.
  for (const c of N === 1 ? (["here"] as const) : (["here", "elsewhere"] as const)) {
    const res = await signIn(classes[c][0]!, "password-123456");
    if (res.status !== 200) throw new Error(`sanity ${c}: ${res.status} ${await res.text()}`);
  }
  // Warm-up outside the samples: every shard's isolate and every path once more.
  const CLASSES = N === 1 ? (["here", "unknown"] as const) : (["here", "elsewhere", "unknown"] as const);
  // A sign-in that throws (a reset connection, a restarted workerd), on its send or while its body is read, answers
  // `undefined`: counted as a failure, never the end of the run.
  const attempt = async (email: string): Promise<number | undefined> => {
    try {
      const res = await signIn(email, "wrong-password-0");
      await res.arrayBuffer();
      return res.status;
    } catch {
      return undefined;
    }
  };
  for (let i = 0; i < 30; i++) if ((await attempt(classes[CLASSES[i % CLASSES.length]!][i % USERS]!)) === undefined) failed++;
  const order = CLASSES.flatMap((c) => Array.from({ length: SAMPLES }, (_, i) => ({ c, i })));
  for (let i = order.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [order[i], order[j]] = [order[j]!, order[i]!];
  }
  const ms = { here: [] as number[], elsewhere: [] as number[], unknown: [] as number[] };
  for (const { c, i } of order) {
    const email = classes[c][i % USERS]!;
    const t = performance.now();
    const status = await attempt(email);
    const dt = performance.now() - t;
    if (status !== 401) failed++;
    else ms[c].push(dt);
  }
  say(`auth-shards timing ${new Date().toISOString()}: N = ${N}, ${USERS} users per registered class, ${SAMPLES} wrong-password sign-ins per class, interleaved; ${failed} not 401 (an error or another status, warm-up included)`);
  for (const c of CLASSES) {
    const xs = ms[c];
    say(`  ${c.padEnd(9)} n ${xs.length}  p25 ${q(xs, 0.25).toFixed(2)}  median ${q(xs, 0.5).toFixed(2)}  p75 ${q(xs, 0.75).toFixed(2)}  p95 ${q(xs, 0.95).toFixed(2)} ms`);
  }
  for (const [a, b] of N === 1 ? ([["here", "unknown"]] as const) : ([["elsewhere", "unknown"], ["elsewhere", "here"], ["here", "unknown"]] as const)) {
    const { z, p } = mannWhitney(ms[a], ms[b]);
    say(`  ${a} vs ${b}: median difference ${(q(ms[a], 0.5) - q(ms[b], 0.5)).toFixed(2)} ms, Mann-Whitney z ${z.toFixed(2)}, p ${p.toExponential(2)}: ${p < ALPHA ? "distinguishable" : "not distinguishable"} at ${ALPHA}`);
  }
} finally {
  await mf.dispose();
}
if (failed > 0) process.exitCode = 1;
