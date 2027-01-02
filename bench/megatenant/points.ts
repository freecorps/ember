import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import type { Config, Counts } from "./points/check.ts";

type Result = Omit<Counts, "replays"> & {
  replays?: number; dispatchedGets?: number;
  completed: number; ownerRPCs: number; directoryRPCs: number; direct: number; verified: number;
  setupRPCs: number; controlRPCs: number; verificationRPCs: number;
};

export async function pointBundle(entry: "worker" | "browser-worker" = "worker") {
  const result = await build({ absWorkingDir: import.meta.dirname, entryPoints: [`points/${entry}.ts`],
    bundle: true, write: false, format: "esm", target: "es2022", minify: true, platform: "neutral",
    conditions: ["@freecorps/ember-source", "workerd", "worker"], external: ["cloudflare:*", "node:*"] });
  return result.outputFiles[0]!.text;
}

export async function measurePoints(script: string, config: Config) {
  const mf = new Miniflare(convertV4MiniflareOptions({ host: "127.0.0.1", logRequests: false,
    workers: [{ name: "points", modules: true, script, compatibilityDate: "2026-10-01", compatibilityFlags: ["nodejs_compat"],
    // The directory goes idle after the last refresh. Keep its counters
    // through the final audit without injecting traffic into the trace.
    durableObjects: { POINTS: { className: "PointOwner", useSQLite: true,
      ...(config.resident && { unsafePreventEviction: true }) } } }] }));
  try {
    const call = async (path: string, body = "") => {
      const response = await mf.dispatchFetch("https://localhost/" + path, { method: "POST", body });
      const text = await response.text();
      if (!response.ok) throw new Error(`${path}: ${response.status} ${text.slice(0, 1000)}`);
      return text;
    };
    await call("setup", JSON.stringify(config));
    const phase = async (name: string, size: number) => {
      const start = performance.now();
      for (let i = 0; i < size; i += 250)
        await call(`${name}?start=${i}&end=${Math.min(i + 250, size)}`);
      return Math.round(performance.now() - start);
    };
    const elapsedMs = await phase("batch", config.operations);
    const replay = config.retained ? { replayMs: await phase("replay", config.operations / 2) } : {};
    const result = JSON.parse(await call("finish")) as Result;
    if (result.completed !== config.operations || result.verified !== 1024) throw new Error("Incomplete point run");
    return { ...config, ...result, elapsedMs, ...replay };
  } finally {
    await mf.dispose();
  }
}
