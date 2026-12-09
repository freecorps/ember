// #217 c4a (docs/design/auth-sharding.md §18 c4a row): sign-up, sign-in and `sensitive` rates through the Worker at
// N = 1, 4 and 16 Auth shards, with Better Auth's limiter on (#285's defaults, database storage: at N > 1 each client's
// key counted on its own shard, D-c9). Local Miniflare, one workerd process: every shard shares this machine's cores,
// so the rates measure the routing's cost, not a deployment's scale-out.
//
//   bun --conditions=@freecorps/ember-source run docs/spikes/local-bench/auth-shards.ts
//
// Env: SHARDS (default "1,4,16"), CONCURRENCY (in-flight requests, 16), SECONDS (per operation, 6), OUT (append the
// summary there). Each request comes from its own address (`x-bench-ip`, the limiter's IP header here), so the limiter counts every request and
// refuses none. Reported per operation: requests/s, the median and range of its 1-second windows, and the p50 latency.
import { appendFileSync } from "node:fs";
import { join, resolve } from "node:path";
import * as esbuild from "../../../packages/cli/node_modules/esbuild/lib/main.js";
import { convertV4MiniflareOptions, Miniflare } from "../../../packages/cli/node_modules/miniflare/dist/src/index.js";

const REPO = resolve(import.meta.dir, "../../..");
const SHARDS = (process.env.SHARDS ?? "1,4,16").split(",").map(Number);
const C = Number(process.env.CONCURRENCY ?? 16);
const SECONDS = Number(process.env.SECONDS ?? 6);
const say = (s: string) => {
  console.log(s);
  if (process.env.OUT) appendFileSync(process.env.OUT, s + "\n");
};
const sorted = (xs: number[]) => [...xs].sort((a, b) => a - b);
const median = (xs: number[]) => (xs.length ? sorted(xs)[Math.floor(xs.length / 2)]! : NaN);
/** Failed requests across the run: reported per operation, and the exit status is 1 when there is any. */
let failures = 0;
let ipSeq = 0;
const ip = () => `10.${(ipSeq >> 16) & 255}.${(ipSeq >> 8) & 255}.${ipSeq++ & 255}`;

async function bundle(n: number): Promise<string> {
  const out = await esbuild.build({
    entryPoints: [join(REPO, "docs/spikes/local-bench/auth-shards-worker.ts")],
    bundle: true,
    format: "esm",
    platform: "neutral",
    target: "es2022",
    conditions: ["@freecorps/ember-source", "workerd", "worker", "browser", "import"],
    mainFields: ["module", "main"],
    external: ["cloudflare:*", "node:*"],
    define: { __AUTH_SHARDS__: String(n) },
    write: false,
    minify: true,
    logLevel: "error",
  });
  return out.outputFiles[0]!.text;
}

/** Runs `op` from C workers for SECONDS: completions per 1-second window, latencies, failures. */
async function load(op: (i: number) => Promise<Response>): Promise<{ windows: number[]; p50: number; failed: Record<string, number> }> {
  const start = performance.now();
  const end = start + SECONDS * 1000;
  const windows: number[] = Array(SECONDS).fill(0);
  const lat: number[] = [];
  const failed: Record<string, number> = {};
  let i = 0;
  await Promise.all(
    Array.from({ length: C }, async () => {
      while (performance.now() < end) {
        const t = performance.now();
        // A request that throws (a reset connection, a restarted workerd), on its send or while its body is read, is a
        // failure counted as `error`, never the end of the run: the windows measured so far are kept.
        const status = await op(i++).then(
          async (res) => {
            try {
              await res.arrayBuffer();
              return res.status;
            } catch {
              return "error";
            }
          },
          () => "error",
        );
        const done = performance.now();
        if (status === "error" || status >= 400) {
          failed[status] = (failed[status] ?? 0) + 1;
          failures++;
        } else if (done < end) {
          windows[Math.floor((done - start) / 1000)]!++;
          lat.push(done - t);
        }
      }
    }),
  );
  return { windows, p50: median(lat), failed };
}

const fmt = (r: Awaited<ReturnType<typeof load>>) =>
  `${(r.windows.reduce((a, b) => a + b, 0) / SECONDS).toFixed(0)}/s (windows median ${median(r.windows)}, range ${sorted(r.windows)[0]}–${sorted(r.windows).at(-1)}), p50 ${r.p50.toFixed(1)} ms${Object.keys(r.failed).length ? `, failed ${JSON.stringify(r.failed)}` : ""}`;

say(`auth-shards bench ${new Date().toISOString()}: CONCURRENCY ${C}, ${SECONDS} s per operation, limiter on (database storage)`);
for (const n of SHARDS) {
  // Miniflare 5's config shape, from the v4 options as the CLI builds them (`packages/cli/src/local.ts`).
  const mf = new Miniflare(
    convertV4MiniflareOptions({
      workers: [
        {
          name: "auth-shards-bench",
          modules: [{ type: "ESModule", path: "worker.mjs", contents: await bundle(n) }],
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
  // The issuer the shards were given; requests go to the address Miniflare listens on.
  const url = "http://localhost:8787";
  const base = (await mf.ready).href.replace(/\/$/, "");
  const post = (path: string, body: unknown) =>
    fetch(`${base}/api/auth${path}`, { method: "POST", headers: { "content-type": "application/json", origin: url, "x-bench-ip": ip() }, body: JSON.stringify(body) });
  const users: Array<{ email: string; token: string }> = [];
  const run = `${n}-${Date.now()}`;
  // Warm-up: every shard started (its Better Auth and migration), outside the windows.
  await Promise.allSettled(Array.from({ length: 4 * n }, (_, i) => post("/sign-up/email", { email: `warm-${run}-${i}@bench.test`, password: "password-123456", name: "W" })));
  const signUp = await load(async (i) => {
    const email = `u-${run}-${i}@bench.test`;
    const res = await post("/sign-up/email", { email, password: "password-123456", name: "U" });
    if (res.status === 200) {
      const j = (await res.clone().json()) as { token: string };
      users.push({ email, token: j.token });
    }
    return res;
  });
  say(`N = ${n}: sign-up ${fmt(signUp)}`);
  // No user signed up: nothing to sign in or check; reported, and the next N runs.
  if (users.length === 0) {
    say(`N = ${n}: sign-in and sensitive not run: no sign-up succeeded`);
    failures++;
    await mf.dispose();
    continue;
  }
  const signIn = await load((i) => post("/sign-in/email", { email: users[i % users.length]!.email, password: "password-123456" }));
  const sensitive = await load(
    (i) => fetch(`${base}/whoami?sensitive`, { headers: { authorization: `Bearer ${users[i % users.length]!.token}` } }),
  );
  say(`N = ${n}: sign-in ${fmt(signIn)}`);
  say(`N = ${n}: sensitive ${fmt(sensitive)}`);
  await mf.dispose();
}
if (failures > 0) {
  say(`auth-shards bench: ${failures} failed request(s) or skipped operation(s), see above`);
  process.exitCode = 1;
}
