// `ctx.meta.getTransactionMetrics()` (#236) in a mutation run by a real Shard (DO SQLite): synchronous, Convex's shape,
// the counters of this transaction, and `remaining: Infinity` (what Ember does not limit) across the wire.
import { runInDurableObject } from "cloudflare:test";
import { DEFAULT_LIMITS } from "@freecorps/ember-server";
import { fromJSONValue, valueSize } from "@freecorps/ember-values";
import { afterEach, describe, expect, it, vi } from "vitest";
import { recordExecution, usageMetrics, type AnalyticsEngineDatasetLike } from "../src/metrics.ts";
import { api, connect, hello, is, shardStub } from "./helpers.ts";

afterEach(() => vi.restoreAllMocks());

type Metric = { used: number; remaining: number };
type Out = { rows: number; metrics: Record<"bytesRead" | "bytesWritten" | "databaseQueries" | "documentsRead" | "documentsWritten" | "functionsScheduled" | "scheduledFunctionArgsBytes" | "rowsRead" | "rowsWritten", Metric> };

describe("ctx.meta in a Shard", () => {
  it("a mutation reads its own transaction's metrics (HTTP and WebSocket)", async () => {
    const shard = "meta:1";
    const body = "metered body";
    const http = await api("mutation", { fn: "misc:metered", args: { channel: "meta", body }, shard });
    expect(http.status).toBe(200);
    const first = fromJSONValue(http.body.value) as Out;
    expect(first.rows).toBe(1);
    const m = first.metrics;
    expect(Object.keys(m)).toEqual(["bytesRead", "bytesWritten", "databaseQueries", "documentsRead", "documentsWritten", "functionsScheduled", "scheduledFunctionArgsBytes", "rowsRead", "rowsWritten"]);
    const written = valueSize({ channel: "meta", body });
    expect(m.documentsWritten).toEqual({ used: 1, remaining: Infinity });
    expect(m.bytesWritten).toEqual({ used: written, remaining: DEFAULT_LIMITS.bytesWritten - written });
    expect(m.databaseQueries).toEqual({ used: 2, remaining: Infinity });
    // db.get from the read cache, then the index scan returning the same document.
    expect(m.documentsRead.used).toBe(2);
    expect(m.bytesRead.used).toBeGreaterThan(2 * body.length);
    expect(m.bytesRead.remaining).toBe(DEFAULT_LIMITS.bytesRead - m.bytesRead.used);
    expect(m.functionsScheduled).toEqual({ used: 1, remaining: Infinity });
    expect(m.scheduledFunctionArgsBytes.used).toBe(valueSize({ label: body }));
    expect(m.rowsWritten.used).toBeGreaterThan(0);

    // Over the socket, on the same shard: one more row in the channel, the same transaction-local counts otherwise.
    const c = await connect(shard);
    await hello(c);
    c.send({ t: "mut", mid: "m1", fn: "misc:metered", args: { channel: "meta", body } });
    const r = await c.waitFor(is("mres", (x) => x.mid === "m1"), 5000);
    if (r.t !== "mres" || !r.ok) throw new Error(`misc:metered: ${JSON.stringify(r)}`);
    const second = fromJSONValue(r.value) as Out;
    expect(second.rows).toBe(2);
    expect(second.metrics.documentsWritten.used).toBe(1);
    expect(second.metrics.documentsRead.used).toBe(3);
    expect(second.metrics.bytesRead.used).toBeGreaterThan(m.bytesRead.used);
    c.ws.close();
  });
});

describe("the byte limits' 70% warning", () => {
  it("ember dev warns once per function at 70% of bytesRead or bytesWritten", async () => {
    const shard = "meta:dev";
    await runInDurableObject(shardStub(shard), (instance) => {
      (instance as unknown as { env: Record<string, unknown> }).env.EMBER_DEV_PERF = "1";
    });
    const logs: string[] = [];
    vi.spyOn(console, "warn").mockImplementation((...xs: unknown[]) => void logs.push(xs.join(" ")));
    vi.spyOn(console, "log").mockImplementation(() => {});
    const c = await connect(shard);
    await hello(c);
    c.send({ t: "mut", mid: "w1", fn: "misc:bigWrite", args: { channel: "big" } });
    const w = await c.waitFor(is("mres", (m) => m.mid === "w1"), 5000);
    expect(w).toMatchObject({ ok: true });
    c.send({ t: "sub", qid: 1, fn: "misc:bigRead", args: { channel: "big" } });
    await c.waitFor(is("snap", (m) => m.qid === 1), 5000);
    expect(logs.filter((l) => l.startsWith("ember perf: misc:bigWrite: used ") && l.includes("of its bytes written limit (TooManyBytesWritten at 100%)"))).toHaveLength(1);
    expect(logs.filter((l) => l.startsWith("ember perf: misc:bigRead: used ") && l.includes("of its bytes read limit (TooManyBytesRead at 100%)"))).toHaveLength(1);
    c.ws.close();
  });

  it("the metrics point carries the byte peaks (double16/17) for the dashboard; a TooManyBytes* error is 1 on its limit", () => {
    const points: Array<{ doubles?: number[] }> = [];
    const ds: AnalyticsEngineDatasetLike = { writeDataPoint: (p) => void points.push(p ?? {}) };
    const limits = { ...DEFAULT_LIMITS, bytesRead: 1000, bytesWritten: 2000 };
    const usage = { rowsRead: 1, documentsRead: 1, rowsWritten: 0, bytesRead: 750, bytesWritten: 500, limits };
    recordExecution({ EMBER_METRICS: ds }, { fn: "q:big", kind: "query", shard: "x:1", status: "ok", durationMs: 0, ...usageMetrics(usage) });
    recordExecution({ EMBER_METRICS: ds }, { fn: "m:big", kind: "mutation", shard: "x:1", status: "error", errorCode: "TooManyBytesWritten", durationMs: 0, ...usageMetrics(undefined, { code: "TooManyBytesWritten" }) });
    recordExecution({ EMBER_METRICS: ds }, { fn: "q:small", kind: "query", shard: "x:1", status: "ok", durationMs: 0, ...usageMetrics({ ...usage, bytesRead: 0, bytesWritten: 0 }) });
    expect(points[0]!.doubles!.slice(13)).toEqual([0, 0, 0.75, 0.25]);
    expect(points[1]!.doubles!.slice(13)).toEqual([0, 0, 0, 1]);
    // No byte used: the point keeps its 13 doubles (a missing double reads 0).
    expect(points[2]!.doubles).toHaveLength(13);
  });
});
