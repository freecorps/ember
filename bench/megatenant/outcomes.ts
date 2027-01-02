import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { checkStats, verify, type Audit, type Config, type Phase, type Stats } from "./outcomes/check.ts";

export async function outcomeBundle(pinnedLookup?: string) {
  let replaced = 0;
  const result = await build({ absWorkingDir: import.meta.dirname, entryPoints: ["outcomes/worker.ts"],
    plugins: pinnedLookup === undefined ? [] : [{
      name: "pinned-lookup",
      setup(plugin) {
        plugin.onLoad({ filter: /\/packages\/runtime\/src\/range-outcomes\.ts$/ }, () => {
          replaced++;
          return { contents: pinnedLookup, loader: "ts" };
        });
      },
    }],
    bundle: true, write: false, format: "esm", target: "es2022", minify: true, platform: "neutral",
    conditions: ["@freecorps/ember-source", "workerd", "worker"], external: ["cloudflare:*", "node:*"] });
  if (pinnedLookup !== undefined && replaced !== 1) throw new Error("Missing or repeated lookup substitution");
  return result.outputFiles[0]!.text;
}

export async function measureOutcomes(script: string, config: Config) {
  const n = config.perWeek;
  if (!Number.isSafeInteger(n) || n < 1) throw new Error("Invalid week size");
  const mf = new Miniflare(convertV4MiniflareOptions({ host: "127.0.0.1", logRequests: false,
    workers: [{ name: "outcomes", modules: true, script, compatibilityDate: "2026-10-01", compatibilityFlags: ["nodejs_compat"],
      durableObjects: { OWNERS: { className: "OutcomeOwner", useSQLite: true } } }] }));
  try {
    const call = async (path: string, body?: object) => {
      const response = await mf.dispatchFetch("https://localhost/" + path, { method: "POST", body: JSON.stringify(body) });
      const text = await response.text();
      if (!response.ok) throw new Error(`${path}: ${response.status} ${text.slice(0, 1000)}`);
      return text;
    };
    const audit = async (effects: number, tables: Audit["tables"]) => {
      const result = JSON.parse(await call("audit")) as Audit;
      verify(result, effects, tables);
      return result.bytes;
    };
    const measure = async (phase: Phase, count: number) => {
      const total = { calls: 0, statements: 0, read: 0, written: 0, guardWrites: 0 };
      const t = performance.now();
      for (let start = 0; start < count; start += 250) {
        const end = Math.min(start + 250, count);
        const sample = JSON.parse(await call("batch", { phase, start, end })) as Stats;
        checkStats(phase, sample, end - start);
        for (const key of Object.keys(total) as (keyof Stats)[]) total[key] += sample[key];
      }
      const elapsedMs = performance.now() - t;
      checkStats(phase, total, count);
      if (!(elapsedMs > 0)) throw new Error("Invalid elapsed time");
      return { ...total, elapsedMs };
    };
    await call("setup", config);
    const empty = await audit(0, [[1, 0], [2, 0]]);
    const write = await measure("write", 2 * n);
    const full = await audit(2 * n, [[2, n], [3, n]]);
    const replay = await measure("replay", 2 * n);
    if (await audit(2 * n, [[2, n], [3, n]]) !== full) throw new Error("Replay changed storage size");
    const inspect = config.path === "range" ? await measure("inspect", 2 * n) : null;
    const rotate = await measure("rotate", 1);
    const rotated = await audit(2 * n + 1, [[3, n], [4, 1]]);
    const idle = config.path === "range" ? await measure("idle", 1) : null;
    const afterIdle = idle ? await audit(2 * n + 2, [[7, 0], [8, 1]]) : null;
    return { ...config, empty, full, rotated, afterIdle, bytesPerResult: (full - empty) / (2 * n),
      write, replay, inspect, rotate, idle };
  } finally {
    await mf.dispose();
  }
}
