/**
 * The criterion of #237: 200,000 rows of 20 columns in workerd, with V8's heap held to 128 MB, on synthetic files. Run it
 * alone: `bun run bench` (about a minute). V8's limit does not count what is outside of its heap (the shared strings, the
 * zlib buffers); whether production's 128 MB does is open (PLAN R17), so what the process takes is reported too.
 */
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { parts, zip } from "../test/make.ts";

const exec = promisify(execFile);
const ROWS = Number(process.env.ROWS ?? 200_000);
const HEAP_MB = Number(process.env.HEAP_MB ?? 128);
const letters = Array.from({ length: 20 }, (_, i) => String.fromCharCode(65 + i));

/** 10 columns of text, a date, 9 numbers. `distinct`: no text twice, close to the worst that a file can be. */
function file(distinct: boolean): Uint8Array {
  const texts = distinct ? ROWS * 10 : 20_000;
  const rows: string[] = [];
  for (let r = 1; r <= ROWS; r++) {
    const cells = letters.map((c, i) => (i < 10 ? `<c r="${c}${r}" t="s"><v>${((r - 1) * 10 + i) % texts}</v></c>` : i === 10 ? `<c r="K${r}" s="0"><v>${45_000 + (r % 900)}</v></c>` : `<c r="${c}${r}"><v>${((r * i * 37) % 100_000) / 100}</v></c>`));
    rows.push(`<row r="${r}" spans="1:20">${cells.join("")}</row>`);
  }
  return zip(parts({ sheets: [rows.join("")], strings: Array.from({ length: texts }, (_, i) => `<t>Customer ${Math.floor(i / 10)} field ${i % 10} São &amp; co</t>`), formats: [14] }));
}

async function measure(name: string, data: Uint8Array, limits: object, code: string) {
  process.env.MINIFLARE_WORKERD_V8_FLAGS = `--max-heap-size=${HEAP_MB}`;
  const before = new Set((await exec("pgrep", ["-x", "workerd"]).catch(() => ({ stdout: "" }))).stdout.trim().split("\n"));
  const mf = new Miniflare(convertV4MiniflareOptions({ modules: [{ type: "ESModule", path: "worker.mjs", contents: code }], compatibilityDate: "2026-10-01", compatibilityFlags: ["nodejs_compat"], r2Buckets: ["FILES"], host: "127.0.0.1", port: 0 } as never));
  try {
    const url = await mf.ready;
    await fetch(new URL("/f", url), { method: "PUT", body: data as never, headers: { "content-length": String(data.length) } });
    const pid = (await exec("pgrep", ["-P", String(process.pid), "-x", "workerd"])).stdout.trim().split("\n").find((p) => !before.has(p))!;
    const sample = async () => {
      const [rss, time] = (await exec("ps", ["-o", "rss=,time=", "-p", pid])).stdout.trim().split(/\s+/);
      const [m, s] = time!.split(":");
      return { mb: Number(rss) / 1024, cpu: Number(m) * 60 + Number(s) };
    };
    const base = await sample();
    let [peak, going] = [base.mb, true];
    const sampling = (async () => {
      while (going) {
        peak = Math.max(peak, (await sample().catch(() => base)).mb);
        await new Promise((r) => setTimeout(r, 25));
      }
    })();
    const got = await fetch(new URL(`/run?limits=${encodeURIComponent(JSON.stringify(limits))}`, url)).then((r) => r.json(), (e: Error) => ({ died: e.message.slice(0, 200) }));
    going = false;
    await sampling;
    const after = await sample().catch(() => null);
    console.log(JSON.stringify({ file: name, heapMB: HEAP_MB, fileMB: +(data.length / 1e6).toFixed(1), ...(got as object), cpuS: after && +(after.cpu - base.cpu).toFixed(1), processGrewMB: Math.round(peak - base.mb) }));
  } finally {
    await mf.dispose();
  }
}

const { outputFiles } = await build({ entryPoints: [fileURLToPath(new URL("worker.ts", import.meta.url))], bundle: true, minify: true, write: false, format: "esm", target: "es2022", external: ["node:*"], conditions: ["@freecorps/ember-source"] });
const code = outputFiles[0]!.text;
const [repeated, distinct] = [file(false), file(true)];
await measure("texts that repeat, default limits", repeated, {}, code);
await measure("2,000,000 distinct texts, default limits", distinct, {}, code);
await measure("2,000,000 distinct texts, sharedStringsBytes 128 MiB", distinct, { sharedStringsBytes: 128 << 20 }, code);
