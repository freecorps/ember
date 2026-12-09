// `ember metrics` and the shard catalog's directory points (#218 slice 7a′1, catalog §15 row 49): the points the
// runtime's writer (`recordExecution`, packages/runtime/src/metrics.ts) produces for a directory object and for an app
// shard, filtered by the execution predicates of the SQL `ember metrics` actually sends (the dashboard's
// `functionStatsSql`), so the `_dir` exclusion is checked against the blob the writer fills, not against a string.
import { afterEach, describe, expect, it, vi } from "vitest";
import { main } from "../src/main.ts";

type Point = { blobs?: (string | null)[] };
// The runtime's writer, from its source (the package root reaches `cloudflare:workers`); loaded by path so this
// project's typecheck stays within its own root.
const WRITER = new URL("../../runtime/src/metrics.ts", import.meta.url).href;
const { recordExecution, setMetricsSink } = (await import(/* @vite-ignore */ WRITER)) as {
  recordExecution(env: Record<string, string>, e: { fn: string; kind: string; shard: string | null; status: "ok" | "error"; durationMs: number; timing: string }, random: () => number): boolean;
  setMetricsSink(sink: { writeDataPoint(p?: Point): void } | null): void;
};

/** The `blobN != 'v'` / `blobN = 'v'` predicates of `sql`, applied to one point's blobs. */
function passes(sql: string, p: Point): boolean {
  const where = sql.slice(sql.indexOf("WHERE"), sql.indexOf("GROUP BY"));
  for (const m of where.matchAll(/blob(\d+) (!=|=) '([^']*)'/g)) {
    const v = p.blobs?.[Number(m[1]) - 1] ?? "";
    if (m[2] === "!=" ? v === m[3] : v !== m[3]) return false;
  }
  return true;
}

afterEach(() => {
  setMetricsSink(null);
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("ember metrics and the directory objects' points", () => {
  it("leaves `_dir` executions out unless --directory, and keeps an app shard's either way", async () => {
    const points: Point[] = [];
    setMetricsSink({ writeDataPoint: (p) => void points.push(p ?? {}) });
    const env = { EMBER_PROJECT: "chat", EMBER_ENV: "prod" };
    recordExecution(env, { fn: "_dir.dirReport", kind: "directory", shard: "_dir:3", status: "ok", durationMs: 1, timing: "wall" }, () => 0);
    recordExecution(env, { fn: "_dir.alarm", kind: "directory", shard: "_dir:root", status: "ok", durationMs: 1, timing: "wall" }, () => 0);
    recordExecution(env, { fn: "messages:send", kind: "mutation", shard: "org:a1", status: "ok", durationMs: 1, timing: "commit" }, () => 0);
    expect(points).toHaveLength(3);

    const sent: string[] = [];
    vi.stubEnv("CLOUDFLARE_API_TOKEN", "t");
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      sent.push(String(init.body));
      return Response.json({ data: [], rows: 0 });
    });
    vi.spyOn(console, "log").mockImplementation(() => {});
    expect(await main(["metrics", "--all", "--account", "acc", "--json"])).toBe(0);
    expect(await main(["metrics", "--all", "--account", "acc", "--json", "--directory"])).toBe(0);
    expect(sent).toHaveLength(2);
    const [plain, all] = sent as [string, string];
    expect(points.map((p) => passes(plain, p))).toEqual([false, false, true]);
    expect(points.map((p) => passes(all, p))).toEqual([true, true, true]);
  });
});
