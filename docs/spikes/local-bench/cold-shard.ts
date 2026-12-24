// #243: what a request pays to a shard that is asleep, and what the time is spent on, for a schema of 271 tables and
// 1,830 functions next to a small one (cold-shard-app.ts: synthetic, no app's schema). The app is built as `ember deploy`
// builds it (minified) and served by workerd (Miniflare) with the shards' SQLite on disk. Three ways to be asleep:
//   process   workerd starts again: the Worker's modules are evaluated and nothing is compiled yet, then the shard boots.
//             An org's shard after a night, whose isolate is gone. One sample per start, on its first shard;
//   object    the isolate lives, and this object starts for the first time in it (its schema is checked);
//   again     the isolate lives and has checked this object before (an idle eviction).
// The boot's parts come from marks that an esbuild plugin writes into shard.ts for this bench alone. What Cloudflare adds
// (placement, loading the script and the database) is not in these numbers.
//
//   bun --conditions=@freecorps/ember-source run docs/spikes/local-bench/cold-shard.ts
//
//   next      the next deploy adds an index to NEXT tables: the wake migrates (#503).
// Env: SIZES ("5x20,27x183,271x1830"), STARTS (12), SHARDS (24), BODY (10), ROWS (200), NEXT (5). Evidence: evidence/cold-shard.json.
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { loadavg } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Plugin } from "../../../packages/cli/node_modules/esbuild/lib/main.js";
import { Miniflare } from "../../../packages/cli/node_modules/miniflare/dist/src/index.js";
import { buildWorker, type WorkerBuild } from "../../../packages/cli/src/build.ts";
import { codegen } from "../../../packages/cli/src/codegen/index.ts";
import { loadProject, type Project } from "../../../packages/cli/src/config.ts";
import { miniflareOptions } from "../../../packages/cli/src/local.ts";
import { WORKER_BUILD_OPTIONS } from "../../../packages/cli/src/worker-bundle.ts";
import { writeApp } from "./cold-shard-app.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const TMP = resolve(HERE, "../../../packages/cli/.tmp/cold");
const env = (k: string, d: string) => process.env[k] ?? d;
const STARTS = Number(env("STARTS", "12"));
const SHARDS = Number(env("SHARDS", "24"));
const BODY = Number(env("BODY", "10"));
/** Rows in each of the tables the bench fills, and how many of those the next deploy gives an index. */
const ROWS = Number(env("ROWS", "200"));
const NEXT = Number(env("NEXT", "5"));
const SIZES = env("SIZES", "5x20,27x183,271x1830").split(",").map((s) => s.split("x").map(Number) as [number, number]);

/** `[what is in shard.ts, what the bench's build has there]`: each must be found once, else the marks would lie. */
const MARKS: Array<[string, string]> = [
  ["    installSingletonHook();\n    this.cfg = getEmberConfig();", '    __cold(ctx, "constructor");\n    installSingletonHook();\n    this.cfg = getEmberConfig();'],
  ["    void ctx.blockConcurrencyWhile(() => this.boot());", '    void ctx.blockConcurrencyWhile(async () => {\n      await this.boot();\n      __cold(ctx, "booted");\n    });'],
  ["forgetProjectionTargets(this.driver));\n\n    this.engine = create({", 'forgetProjectionTargets(this.driver));\n\n    __cold(this.ctx, "engine");\n    this.engine = create({'],
  ["    this.index = createMatchIndex<string>(this.cfg.schema);\n    // Known before the migration", '    __cold(this.ctx, "matchIndex");\n    this.index = createMatchIndex<string>(this.cfg.schema);\n    __cold(this.ctx, "check");\n    // Known before the migration'],
  ["    // The newest change-log entry carries the version", '    __cold(this.ctx, "state");\n    // The newest change-log entry carries the version'],
];
const marks: Plugin = {
  name: "cold-shard-marks",
  setup(b) {
    b.onLoad({ filter: /packages\/runtime\/src\/shard\.ts$/ }, (a) => {
      let text = readFileSync(a.path, "utf8");
      for (const [from, to] of MARKS) {
        if (text.split(from).length !== 2) throw new Error(`cold-shard: not found once in shard.ts: ${from}`);
        text = text.replace(from, () => to);
      }
      const helper = "const __cold = (ctx: DurableObjectState, what: string): void => void ((globalThis as any).__coldMarks ??= []).push([ctx.id.name, what, performance.now()]);\n";
      return { contents: `${text}\n${helper}`, loader: "ts" };
    });
  },
};

/** The Worker's entry: the app's, and `/cold`, which calls a shard and says when each part of its boot began. */
const entry = (main: string) => `import { env } from "cloudflare:workers";
import "./cold-before.js";
import app from "./${main}";
export * from "./${main}";
const evaluated = performance.now() - globalThis.__evalAt;
const call = async (f) => { const t = performance.now(); let error; try { const r = await f(); if (r && r.ok === false) error = r.error; } catch (e) { error = { message: String(e) }; } return { ms: performance.now() - t, ...(error ? { error } : {}) }; };
export default { ...app, async fetch(req, e, ctx) {
  const url = new URL(req.url);
  if (url.pathname !== "/cold") return app.fetch(req, e, ctx);
  const shard = url.searchParams.get("shard");
  const s = env.SHARD.get(env.SHARD.idFromName(shard));
  globalThis.__coldMarks = [];
  const at = performance.now();
  const out = { evaluated, warm: await call(() => s.warm(shard)) };
  for (const step of (url.searchParams.get("then") ?? "").split(";").filter(Boolean)) {
    const [kind, fn, args] = step.split("|");
    (out.calls ??= []).push({ fn, ...(await call(() => s[kind](shard, fn, args ? JSON.parse(args) : {}, null, true, { system: true }))) });
  }
  out.marks = globalThis.__coldMarks.filter((m) => m[0] === shard).map(([, what, t]) => [what, t - at]);
  return Response.json(out);
} };
`;

type Reply = { evaluated: number; warm: { ms: number; error?: unknown }; calls?: Array<{ fn: string; ms: number; error?: { code?: string; message: string } }>; marks: Array<[string, number]> };

async function app(tables: number, functions: number) {
  const root = join(TMP, `app-${tables}x${functions}-b${BODY}`);
  (WORKER_BUILD_OPTIONS as { plugins: Plugin[] }).plugins = [...WORKER_BUILD_OPTIONS.plugins.filter((p) => p.name !== marks.name), marks];
  if (!existsSync(join(root, "ember/_generated"))) {
    rmSync(root, { recursive: true, force: true });
    mkdirSync(root, { recursive: true });
    writeApp(root, { tables, functions, body: BODY });
    console.log(`${tables}x${functions}: codegen (once; kept in ${root})`);
    await codegen(loadProject(root));
  }
  const project = loadProject(root);
  return { ...(await built(project)), root, project };
}

async function built(project: Project) {
  const build = await buildWorker(project, { minify: true });
  const main = basename(build.outFile);
  const wrapped = { ...build, outFile: join(dirname(build.outFile), "cold-entry.js"), code: entry(main), modules: [{ name: "cold-before.js", code: "globalThis.__evalAt = performance.now();" }, { name: main, code: build.code }, ...(build.modules ?? [])] } as WorkerBuild;
  const kib = Math.round([build.code, ...(build.modules ?? []).map((m) => m.code)].reduce((a, c) => a + c.length, 0) / 1024);
  return { build: wrapped, kib };
}

/** The app's next deploy, over the same shards: `NEXT` of the tables that hold rows get one index more (#503). */
async function nextDeploy(a: Awaited<ReturnType<typeof app>>, tables: number, functions: number) {
  const root = `${a.root}-next`;
  rmSync(root, { recursive: true, force: true });
  cpSync(a.root, root, { recursive: true, filter: (f) => !f.includes("/.ember") });
  writeApp(root, { tables, functions, body: BODY, newIndexes: NEXT });
  const project = { ...loadProject(root), stateDir: a.project.stateDir };
  return { ...(await built(project)), root, project };
}

async function serve(a: { project: Project; build: WorkerBuild }) {
  const t0 = performance.now();
  const mf = new Miniflare(miniflareOptions(a.project, a.build, { persist: true }));
  const url = await mf.ready;
  const ready = performance.now() - t0;
  const cold = async (shard: string, then: string[] = []): Promise<Reply & { http: number }> => {
    const t = performance.now();
    const res = await fetch(new URL(`/cold?shard=${encodeURIComponent(shard)}&then=${encodeURIComponent(then.join(";"))}`, url));
    if (!res.ok) throw new Error(`${res.status} ${await res.text()}`);
    const r = (await res.json()) as Reply;
    if (r.warm.error) throw new Error(JSON.stringify(r.warm.error));
    return { ...r, http: performance.now() - t };
  };
  return { cold, ready, stop: () => mf.dispose() };
}

const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)] ?? NaN;
const stat = (xs: number[]) => ({ n: xs.length, median: +median(xs).toFixed(2), min: +Math.min(...xs).toFixed(2), max: +Math.max(...xs).toFixed(2) });
const tally = (xs: string[]) => xs.reduce<Record<string, number>>((a, x) => ({ ...a, [x]: (a[x] ?? 0) + 1 }), {});
/** The parts of a boot: from each mark to the next. */
function parts(rs: Reply[]) {
  const col = (f: (m: Map<string, number>) => number) => stat(rs.map((r) => f(new Map(r.marks))));
  const between = (a: string, b: string) => col((m) => m.get(b)! - m.get(a)!);
  return {
    warm: stat(rs.map((r) => r.warm.ms)),
    "before the constructor": col((m) => m.get("constructor")!),
    "guard, runtime tables": between("constructor", "engine"),
    "engine (tables, codecs, functions)": between("engine", "matchIndex"),
    "match index": between("matchIndex", "check"),
    "schema check or migration": between("check", "state"),
    "rest of the boot": between("state", "booted"),
    ...Object.fromEntries((rs[0]!.calls ?? []).map((c, i) => [`${i === 0 ? "first" : "then"} ${c.fn}`, stat(rs.map((r) => r.calls![i]!.ms))])),
  };
}

const result: Record<string, unknown> = { at: new Date().toISOString().slice(0, 10), commit: execFileSync("git", ["rev-parse", "--short", "HEAD"], { cwd: HERE, encoding: "utf8" }).trim(), starts: STARTS, shards: SHARDS, body: BODY, loadavg: loadavg().map((x) => +x.toFixed(1)) };
const print = (title: string, p: Record<string, { n: number; median: number; min: number; max: number }>) => {
  console.log(`\n${title}`);
  for (const [k, s] of Object.entries(p)) console.log(`  ${k.padEnd(38)} ${String(s.median).padStart(8)}  (${s.min} to ${s.max}, n ${s.n})`);
};
const seed = `mutation|bench:seed|${JSON.stringify({ tables: Math.min(...SIZES.map(([t]) => t), 40), rows: ROWS })}`;
const first = ["query|bench:first", "query|bench:first", "query|bench:other"];
for (const [tables, functions] of SIZES) {
  const a = await app(tables, functions);
  rmSync(join(a.project.stateDir, "state"), { recursive: true, force: true });
  const name = (i: number) => `org:${i}`;
  let s = await serve(a);
  // One shard to compile the code, then new ones: their tables are made.
  await s.cold("org:jit", first);
  const born: Reply[] = [];
  for (let i = 0; i < SHARDS; i++) born.push(await s.cold(name(i), [seed]));
  await s.stop();
  const cold: Array<Reply & { http: number }> = [];
  const object: Reply[] = [];
  const ready: number[] = [];
  const warmHttp: number[] = [];
  for (let k = 0; k < STARTS; k++) {
    s = await serve(a);
    ready.push(s.ready);
    cold.push(await s.cold(name(k % SHARDS), first));
    // The last start serves the other two kinds.
    if (k === STARTS - 1) for (let i = STARTS; i < SHARDS; i++) object.push(await s.cold(name(i), first));
    for (let i = 0; i < 3; i++) warmHttp.push((await s.cold(name(k % SHARDS))).http);
    if (k < STARTS - 1) await s.stop();
  }
  // workerd evicts an object idle for about 10 s.
  await new Promise((ok) => setTimeout(ok, 25_000));
  const again: Reply[] = [];
  for (let i = STARTS; i < SHARDS; i++) again.push(await s.cold(name(i), first));
  await s.stop();
  // The next deploy finds the shards asleep: each migrates as it wakes. One start for all, whose first is not counted.
  s = await serve(await nextDeploy(a, tables, functions));
  await s.cold("org:jit", first);
  const deployed: Reply[] = [];
  for (let i = 0; i < SHARDS; i++) deployed.push(await s.cold(name(i), [...first, "query|bench:next"]));
  await s.stop();
  const evicted = again.filter((r) => r.marks.length > 0);
  const out = {
    workerKiB: a.kib,
    "workerd ready": stat(ready),
    "modules evaluated": stat(cold.map((r) => r.evaluated)),
    "first HTTP answer": stat(cold.map((r) => r.http)),
    "HTTP answer, awake": stat(warmHttp),
    process: parts(cold),
    object: parts(object),
    again: evicted.length ? parts(evicted) : null,
    born: parts(born),
    "next deploy": parts(deployed),
    // What the first query on a new index answers on that wake (#503).
    "next deploy, first query on a new index": tally(deployed.map((r) => r.calls!.find((c) => c.fn === "bench:next")!.error?.code ?? "ok")),
  };
  result[`${tables}x${functions}`] = out;
  console.log(`\n=== ${tables} tables, ${functions} functions, ${a.kib} KiB`);
  print("workerd", { ready: out["workerd ready"], "modules evaluated": out["modules evaluated"], "first HTTP answer": out["first HTTP answer"], "HTTP answer, awake": out["HTTP answer, awake"] });
  for (const k of ["process", "object", "again", "born", "next deploy"] as const) if (out[k]) print(k, out[k]);
  console.log("\nfirst query on a new index:", JSON.stringify(out["next deploy, first query on a new index"]));
}
mkdirSync(join(HERE, "evidence"), { recursive: true });
writeFileSync(join(HERE, "evidence/cold-shard.json"), `${JSON.stringify(result, null, 1)}\n`);
process.exit(0);
