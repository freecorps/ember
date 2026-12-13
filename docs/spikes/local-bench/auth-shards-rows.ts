// #217 c6a (D-101 item 8): rows written per user created by a sign-up through the Worker, at N = 1 and N = 8 Auth
// shards, so the remote c6 run (docs/design/auth-sharding.md §18 c6 row) can be sized inside its ≈ 1M-row envelope.
// Local Miniflare, Better Auth's limiter on at its deployed defaults, as B1. Counted by each Auth DO from workerd's
// `cursor.rowsWritten` (index entries and trigger writes included), summed over the shards once every queue between
// shards is empty (the deliveries' writes count). Profile sync is off (no runtime here): B1 measured it at +3 per user
// at N = 1.
//
//   bun --conditions=@freecorps/ember-source run docs/spikes/local-bench/auth-shards-rows.ts
//
// Env: SHARDS (default "1,8"), REFRESH (`ember.refresh.mode`s, default "do,worker"), USERS (sign-ups measured per run,
// 2000), CONCURRENCY (8), OUT (append the summary there).
import { appendFileSync } from "node:fs";
import { join, resolve } from "node:path";
import * as esbuild from "../../../packages/cli/node_modules/esbuild/lib/main.js";
import { convertV4MiniflareOptions, Miniflare } from "../../../packages/cli/node_modules/miniflare/dist/src/index.js";

const REPO = resolve(import.meta.dir, "../../..");
const SHARDS = (process.env.SHARDS ?? "1,8").split(",").map(Number);
const MODES = (process.env.REFRESH ?? "do,worker").split(",");
const USERS = Number(process.env.USERS ?? 2000);
const C = Number(process.env.CONCURRENCY ?? 8);
const say = (s: string) => {
  console.log(s);
  if (process.env.OUT) appendFileSync(process.env.OUT, s + "\n");
};
let ipSeq = 0;
const ip = () => `10.${(ipSeq >> 16) & 255}.${(ipSeq >> 8) & 255}.${ipSeq++ & 255}`;

async function bundle(n: number, mode: string): Promise<string> {
  const out = await esbuild.build({
    entryPoints: [join(REPO, "docs/spikes/local-bench/auth-shards-rows-worker.ts")],
    bundle: true,
    format: "esm",
    platform: "neutral",
    target: "es2022",
    conditions: ["@freecorps/ember-source", "workerd", "worker", "browser", "import"],
    mainFields: ["module", "main"],
    external: ["cloudflare:*", "node:*"],
    define: { __AUTH_SHARDS__: String(n), __AUTH_REFRESH__: JSON.stringify(mode) },
    write: false,
    minify: true,
    logLevel: "error",
  });
  return out.outputFiles[0]!.text;
}

type Rows = Array<{ written: number; queue: number }>;
say(`auth-shards rows ${new Date().toISOString()}: ${USERS} sign-ups per N, CONCURRENCY ${C}, limiter on, profile sync off`);
let failed = 0;
for (const mode of MODES) for (const n of SHARDS) {
  const mf = new Miniflare(
    convertV4MiniflareOptions({
      workers: [
        {
          name: "auth-shards-rows",
          modules: [{ type: "ESModule", path: "worker.mjs", contents: await bundle(n, mode) }],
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
  const base = (await mf.ready).href.replace(/\/$/, "");
  const run = `${n}-${Date.now()}`;
  const signUp = (email: string) =>
    fetch(`${base}/api/auth/sign-up/email`, { method: "POST", headers: { "content-type": "application/json", origin: "http://localhost:8787", "x-bench-ip": ip() }, body: JSON.stringify({ email, password: "password-123456", name: "U" }) }).then(async (r) => (await r.arrayBuffer(), r.status));
  const rows = async (reset = false) => (await (await fetch(`${base}/__rows${reset ? "?reset" : ""}`)).json()) as Rows;
  /** Until every queue between shards is empty (bounded: 600 polls of 100 ms). */
  const drained = async () => {
    for (let i = 0; i < 600; i++) {
      const r = await rows();
      if (r.every((s) => s.queue === 0)) return r;
      await new Promise((res) => setTimeout(res, 100));
    }
    throw new Error(`N = ${n}: queues still hold ${JSON.stringify((await rows()).map((s) => s.queue))} after 60 s`);
  };
  // Warm-up: every shard booted (Better Auth, migrations, keys) outside the count.
  await Promise.all(Array.from({ length: 4 * n }, (_, i) => signUp(`warm-${run}-${i}@bench.test`)));
  await drained();
  await rows(true);
  let next = 0;
  await Promise.all(
    Array.from({ length: C }, async () => {
      while (next < USERS) {
        const status = await signUp(`u-${run}-${next++}@bench.test`);
        if (status !== 200) failed++;
      }
    }),
  );
  const r = await drained();
  const total = r.reduce((t, s) => t + s.written, 0);
  say(`refresh ${mode}, N = ${n}: ${(total / USERS).toFixed(2)} rows written per user (${total} for ${USERS}); per shard ${r.map((s) => (s.written / USERS).toFixed(2)).join(", ")}`);
  await mf.dispose();
}
if (failed) {
  say(`auth-shards rows: ${failed} sign-up(s) failed; the counts above include none of their rows`);
  process.exitCode = 1;
}
