// Live logs (tail.ts): the dashboard Worker opens the tail session with its own token, relays filtered events as
// NDJSON, never hands the tail URL or the token to the browser, and deletes the session when the stream ends.
import { describe, expect, it, vi } from "vitest";
import { tailRecord, workersTailConnector, type TailConnector, type TailEvent, type TailSocket } from "../src/tail.ts";
import { handleApi, type DashboardEnv } from "../src/worker.ts";
import { jobHistorySql, parseJobHistory } from "../src/metrics-sql.ts";
import { seeded } from "./helpers.ts";

const exec = (o: Record<string, unknown>) => `ember:exec ${JSON.stringify({ project: "chat", env: "prod", kind: "mutation", status: "ok", errorCode: "", durationMs: 3, rowsRead: 1, rowsWritten: 1, bytesOut: 10, ...o })}`;
const event = (logs: string[], extra: Partial<TailEvent> = {}): TailEvent => ({
  outcome: "ok",
  eventTimestamp: 1000,
  event: { request: { url: "https://ember-chat-prod.x.workers.dev/api/mutation?token=SECRET", method: "POST" } },
  logs: logs.map((m, i) => ({ message: [m], level: m.startsWith("boom") ? "error" : "log", timestamp: 1000 + i })),
  ...extra,
});

describe("tail records", () => {
  it("filters like ember logs and never keeps the request's query string", () => {
    const ev = event([exec({ fn: "messages:send", shard: "org:acme" }), exec({ fn: "rooms:list", shard: "org:beta", status: "error", errorCode: "Boom" }), "boom: something"]);
    const all = tailRecord(ev)!;
    expect(all.head).toBe("POST /api/mutation");
    expect(JSON.stringify(all)).not.toContain("SECRET");
    expect(all.lines.map((l) => l.kind)).toEqual(["exec", "exec", "log"]);
    expect(tailRecord(ev, { fn: "messages:send" })!.lines).toMatchObject([{ kind: "exec", fn: "messages:send" }]);
    expect(tailRecord(ev, { shard: "org" })!.lines.filter((l) => l.kind === "exec")).toHaveLength(2);
    expect(tailRecord(ev, { shard: "org:beta", errors: true })!.lines).toMatchObject([{ kind: "exec", fn: "rooms:list", errorCode: "Boom" }]);
    expect(tailRecord(ev, { fn: "nope:nope" })).toBeNull();
    // Not a parseable URL: the query string is still left out.
    expect(tailRecord({ ...ev, event: { request: { url: "not a url?token=SECRET#x", method: "GET" } } })!.head).toBe("GET not a url");
  });

  it("uploads are bounded while they stream, with or without content-length", async () => {
    const { readLimited } = await import("../src/http.ts");
    const chunks = (n: number, size: number) =>
      new ReadableStream<Uint8Array>({
        start(c) {
          for (let i = 0; i < n; i++) c.enqueue(new Uint8Array(size));
          c.close();
        },
      });
    expect((await readLimited(chunks(3, 10), 30))!.byteLength).toBe(30);
    let pulled = 0;
    const endless = new ReadableStream<Uint8Array>({ pull: (c) => void (pulled++, c.enqueue(new Uint8Array(1024))) });
    expect(await readLimited(endless, 4096)).toBeNull();
    expect(pulled).toBeLessThan(10);
    expect((await readLimited(null, 10))!.byteLength).toBe(0);
  });
});

class FakeSocket implements TailSocket {
  sent: string[] = [];
  closed = false;
  private listeners = new Map<string, Array<(e: { data?: unknown }) => void>>();
  addEventListener(type: string, fn: (e: { data?: unknown }) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
  }
  send(d: string) {
    this.sent.push(d);
  }
  close() {
    this.closed = true;
  }
  emit(type: string, data?: unknown) {
    for (const f of this.listeners.get(type) ?? []) f({ data });
  }
}

function setup(env: Partial<DashboardEnv> = {}, drop: string[] = []) {
  const calls: Array<{ method: string; url: string; auth: string | null; redirect: unknown }> = [];
  // A function, not an arrow: like Workers' global fetch, it refuses to be called as a method of another object.
  const fetchImpl = async function (this: unknown, input: RequestInfo | URL, init?: RequestInit) {
    if (this !== undefined && this !== globalThis) throw new TypeError("Illegal invocation");
    const url = String(input);
    calls.push({ method: init?.method ?? "GET", url, auth: new Headers(init?.headers).get("authorization"), redirect: init?.redirect });
    if (url.endsWith("/tails") && init?.method === "POST") return Response.json({ success: true, result: { id: "tail-1", url: "wss://tail.example/secret-capability" } });
    return Response.json({ success: true, result: null });
  } as typeof fetch;
  const socket = new FakeSocket();
  const connected: string[] = [];
  const connectTail: TailConnector = async (u) => {
    connected.push(u);
    return socket;
  };
  const e: DashboardEnv = { DASHBOARD_TOKEN: "dash", REGISTRY: seeded().binding, CF_ACCOUNT_ID: "acc", CF_TAIL_TOKEN: "tail-token", ...env };
  for (const k of drop) delete e[k];
  const get = (path: string, token = "dash") => {
    const url = new URL(`https://dash.example${path}`);
    return handleApi(new Request(url, { headers: { authorization: `Bearer ${token}` } }), e, url, fetchImpl, { connectTail });
  };
  return { calls, socket, connected, get };
}

async function readLines(res: Response, n: number): Promise<Array<Record<string, unknown>>> {
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  let buf = "";
  const out: Array<Record<string, unknown>> = [];
  while (out.length < n) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      out.push(JSON.parse(buf.slice(0, i)));
      buf = buf.slice(i + 1);
    }
  }
  reader.releaseLock();
  return out;
}

describe("GET /api/logs", () => {
  it("relays filtered events as NDJSON; the tail URL and token stay in the Worker; the session is deleted at the end", async () => {
    const t = setup();
    const res = await t.get("/api/logs?project=chat&env=prod&fn=messages:send");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/x-ndjson");
    expect(t.calls[0]).toMatchObject({ method: "POST", url: "https://api.cloudflare.com/client/v4/accounts/acc/workers/scripts/ember-chat-prod/tails", auth: "Bearer tail-token", redirect: "manual" });
    expect(t.connected).toEqual(["wss://tail.example/secret-capability"]);
    t.socket.emit("message", JSON.stringify(event([exec({ fn: "messages:send", shard: "org:acme" })])));
    t.socket.emit("message", JSON.stringify(event([exec({ fn: "rooms:list", shard: "org:acme" })])));
    t.socket.emit("message", "not json");
    t.socket.emit("close");
    const lines = await readLines(res, 3);
    expect(lines.map((l) => l.type)).toEqual(["open", "event", "end"]);
    expect((lines[1]!.record as { lines: Array<{ fn: string }> }).lines[0]!.fn).toBe("messages:send");
    expect(JSON.stringify(lines)).not.toMatch(/secret-capability|tail-token|SECRET/);
    expect(t.calls.at(-1)).toMatchObject({ method: "DELETE", url: expect.stringMatching(/\/tails\/tail-1$/), redirect: "manual" });
    expect(t.socket.closed).toBe(true);
  });

  it("a redirect starts no tail, and nothing of its answer or of its address goes to the browser", async () => {
    const asked: unknown[] = [];
    const fetchImpl = (async (_: unknown, init?: RequestInit) => {
      asked.push(init?.redirect);
      return Response.json({ success: true, result: { id: "t", url: "wss://x" }, errors: [{ message: "SECRET" }] }, { status: 307, headers: { location: "https://elsewhere.test/p?token=SECRET" } });
    }) as typeof fetch;
    const url = new URL("https://dash.example/api/logs?project=chat&env=prod");
    const env: DashboardEnv = { DASHBOARD_TOKEN: "dash", REGISTRY: seeded().binding, CF_ACCOUNT_ID: "acc", CF_TAIL_TOKEN: "tail-token" };
    const res = await handleApi(new Request(url, { headers: { authorization: "Bearer dash" } }), env, url, fetchImpl, { connectTail: () => Promise.reject(new Error("connected")) });
    const text = await res.text();
    expect([res.status, text]).toEqual([502, expect.stringContaining("HTTP 307: a redirect to https://elsewhere.test, not an answer of the Cloudflare API")]);
    expect(text).not.toContain("SECRET");
    expect(asked).toEqual(["manual"]);
  });

  it("the tail's socket, whose address is a credential, is opened there and nowhere else", async () => {
    const asked: Array<[string, unknown]> = [];
    vi.stubGlobal("fetch", async (u: string, init?: RequestInit) => (asked.push([u, init?.redirect]), new Response(null, { status: 307, headers: { location: "https://elsewhere.test/p?token=SECRET" } })));
    try {
      await expect(workersTailConnector("wss://tail.example/capability")).rejects.toThrow(/^tail WebSocket refused \(307\)$/);
    } finally {
      vi.unstubAllGlobals();
    }
    expect(asked).toEqual([["https://tail.example/capability", "manual"]]);
  });

  it("the browser going away closes the tail and deletes the session", async () => {
    const t = setup();
    const res = await t.get("/api/logs?project=chat&env=prod");
    await res.body!.cancel();
    await new Promise((r) => setTimeout(r, 0));
    expect(t.socket.closed).toBe(true);
    expect(t.calls.some((c) => c.method === "DELETE")).toBe(true);
  });

  it("needs a token with Workers Tail: Read; unknown environments are 404", async () => {
    const t = setup({}, ["CF_TAIL_TOKEN", "CF_API_TOKEN"]);
    const r = await t.get("/api/logs?project=chat&env=prod");
    expect([r.status, ((await r.json()) as { error: { code: string } }).error.code]).toEqual([412, "logs_unavailable"]);
    expect((await setup().get("/api/logs?project=chat&env=nope")).status).toBe(404);
  });
});

describe("job history", () => {
  it("queries job points of the environment, newest first", () => {
    const sql = jobHistorySql({ dataset: "ember_metrics", project: "chat", env: "prod", sinceHours: 24 });
    expect(sql).toContain("blob5 = 'job'");
    expect(sql).toContain("ORDER BY t DESC");
    expect(parseJobHistory({ data: [{ t: "2026-11-14 10:00:00", fn: "jobs:record", shard: "org:a", status: "error", code: "Boom", ms: 3 }] })).toEqual([
      { t: Date.UTC(2026, 10, 14, 10), fn: "jobs:record", shard: "org:a", status: "error", code: "Boom", ms: 3 },
    ]);
  });
});
