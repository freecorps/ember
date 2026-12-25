// #244 (docs/design/blob-fields.md §6): the memory of the worst batch of `v.blob()` bodies in the real shard, in workerd through
// Miniflare with SQLite on disk. Each case has a process of its own; the number is the most memory that the process ever had,
// asked of the kernel, less what it had with the shard open and no body yet. V8 has no limit here and collects when it likes, and the
// Worker shares the process, so this is above what the bodies need. Synthetic data.
//
//   bun --conditions=@freecorps/ember-source run docs/spikes/local-bench/blob-memory.ts
//
// macOS and Linux. Env: RUNS (5).
import { dlopen, FFIType, ptr } from "bun:ffi";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { loadavg, tmpdir } from "node:os";
import { join } from "node:path";
import { build } from "../../../packages/cli/node_modules/esbuild/lib/main.js";
import { convertV4MiniflareOptions, Miniflare } from "../../../packages/cli/node_modules/miniflare/dist/src/index.js";

const HERE = import.meta.dirname;
const RUNS = Number(process.env.RUNS ?? "5");
const MIB = 1024 * 1024;

const worker = `
import { createEmberWorker, Shard as Base, System } from ${JSON.stringify(join(HERE, "../../../packages/runtime/src/index.ts"))};
import { defineSchema, defineTable, mutationGeneric, v } from "@freecorps/ember-server";
export { System };
const schema = defineSchema({ unfinishedBlobs: true, tables: { pages: defineTable({ body: v.blob() }), plain: defineTable({ n: v.number() }) } });
/** \`size\` bytes of UTF-8 that JavaScript holds with 2 bytes for each character: one that is not Latin-1 is enough. */
const text = (size) => { const s = "x".repeat(size - 2) + "\\u0416"; s.charCodeAt(1); return s; };
const functions = { t: {
  put: mutationGeneric({ args: { bodies: v.number(), size: v.number(), fail: v.optional(v.boolean()) }, handler: (ctx, a) => {
    // All at once in memory, as the arguments of a call are.
    const all = Array.from({ length: a.bodies }, () => text(a.size));
    for (const body of all) ctx.db.insert("pages", { body });
    if (a.fail) throw new Error("the item failed");
    return null;
  } }),
  one: mutationGeneric({ args: {}, handler: (ctx) => { ctx.db.insert("plain", { n: 1 }); return null; } }),
} };
export class Shard extends Base {
  async bench({ items, copy }) {
    const run = (fn, args) => this.mutation("org:a", fn, args, null, true);
    // The bodies of a batch before are on their way to an R2 that does not answer.
    if (copy) { this.env = { ...this.env, EMBER_FILES: { put: () => new Promise(() => {}), delete: async () => {} } }; }
    const before = this.stats.batches;
    const out = await Promise.all(items.map((a) => run(a.bodies ? "t:put" : "t:one", a.bodies ? a : {})));
    await this.ctx.storage.sync();
    return { ok: out.map((r) => r.ok), batches: this.stats.batches - before, waiting: items[0].bodies ? this.ctx.storage.sql.exec("SELECT count(*) AS n FROM _ember_blobs_new").one().n : 0 };
  }
}
const app = createEmberWorker({ schema, functions });
export default { async fetch(req, env, ctx) {
  const o = await req.json();
  return Response.json(await env.SHARD.get(env.SHARD.idFromName("org:a")).bench(o));
} };`;
const out = await build({ stdin: { contents: worker, resolveDir: join(HERE, "../../../packages/runtime"), loader: "js" }, bundle: true, write: false, format: "esm", target: "es2023", conditions: ["@freecorps/ember-source", "workerd", "worker"], external: ["cloudflare:*", "node:*"], logLevel: "error" });

/** The most physical memory a process has had, in bytes. */
const peak: (pid: number) => number =
  process.platform === "darwin"
    ? (() => {
        const lib = dlopen("libproc.dylib", { proc_pid_rusage: { args: [FFIType.i32, FFIType.i32, FFIType.ptr], returns: FFIType.i32 } });
        return (pid) => {
          // struct rusage_info_v4: ri_lifetime_max_phys_footprint is its 29th field of 8 bytes, after the uuid of 16.
          const b = new BigUint64Array(64);
          if (lib.symbols.proc_pid_rusage(pid, 4, ptr(b)) !== 0) throw new Error(`no process ${pid}`);
          return Number(b[2 + 28]);
        };
      })()
    : (pid) => Number(/VmHWM:\s+(\d+)/.exec(readFileSync(`/proc/${pid}/status`, "utf8"))![1]) * 1024;
const children = (pid: number): number[] => {
  try {
    return execFileSync("pgrep", ["-P", String(pid)], { encoding: "utf8" }).trim().split("\n").map(Number);
  } catch {
    return [];
  }
};

type Item = { bodies?: number; size?: number; fail?: boolean };
const big = 2 * MIB - 16;
/** With one of `big`, a little under the 8 MiB (each byte counts twice) after which a batch starts no further item. */
const less = big - 65_536;
const CASES: Record<string, { items: Item[]; copy?: boolean; first?: Item[] }> = {
  "one body of 2 MiB": { items: [{ bodies: 1, size: big }] },
  "one mutation with 8 MiB of bodies": { items: [{ bodies: 4, size: big }] },
  "the worst batch: two of 2 MiB, then one with 8 MiB": { items: [{ bodies: 1, size: big }, { bodies: 1, size: less }, { bodies: 4, size: big }] },
  "the same, and the last one fails, so the batch runs again": { items: [{ bodies: 1, size: big }, { bodies: 1, size: less }, { bodies: 4, size: big, fail: true }] },
  "that, while the copy holds 4 bodies of 2 MiB": { items: [{ bodies: 1, size: big }, { bodies: 1, size: less }, { bodies: 4, size: big, fail: true }], copy: true, first: [{ bodies: 4, size: big }] },
};
async function once(c: (typeof CASES)[string]) {
  const dir = mkdtempSync(join(tmpdir(), "ember-blob-memory-"));
  const known = new Set(children(process.pid));
  const mf = new Miniflare(convertV4MiniflareOptions({
    defaultPersistRoot: dir,
    workers: [{ name: "blob-memory", modules: [{ type: "ESModule", path: "worker.mjs", contents: out.outputFiles[0]!.text }], compatibilityDate: "2026-10-01", compatibilityFlags: ["nodejs_compat"], durableObjects: { SHARD: { className: "Shard", useSQLite: true }, SYSTEM: { className: "System", useSQLite: true } }, r2Buckets: ["EMBER_FILES"], bindings: { EMBER_STORAGE_SECRET: "s".repeat(32) } }],
    host: "127.0.0.1",
    port: 0,
  } as never));
  try {
    const base = (await mf.ready).href;
    const ask = async (o: object) => {
      const r = await fetch(base, { method: "POST", body: JSON.stringify(o) });
      if (!r.ok) throw new Error(await r.text());
      return (await r.json()) as { ok: boolean[]; batches: number; waiting: number };
    };
    await ask({ items: [{}] });
    const pid = children(process.pid).filter((p) => !known.has(p)).at(-1)!;
    const before = peak(pid);
    if (c.first) await ask({ items: c.first, copy: true });
    const r = await ask({ items: c.items, copy: true });
    return { before: before / MIB, more: (peak(pid) - before) / MIB, ...r };
  } finally {
    await mf.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
}

console.log(`load ${loadavg().map((x) => x.toFixed(0)).join(" ")}, ${RUNS} runs, ${process.platform}`);
for (const [name, c] of Object.entries(CASES)) {
  const runs = [];
  for (let i = 0; i < RUNS; i++) runs.push(await once(c));
  const more = runs.map((r) => r.more).sort((a, b) => a - b);
  console.log(name.padEnd(62), `more ${more[more.length >> 1]!.toFixed(0)} MiB (${more[0]!.toFixed(0)} to ${more.at(-1)!.toFixed(0)})`.padEnd(32), `before ${runs[0]!.before.toFixed(0)}`, JSON.stringify({ ok: runs[0]!.ok, batches: runs[0]!.batches, waiting: runs[0]!.waiting }));
}
process.exit(0);
