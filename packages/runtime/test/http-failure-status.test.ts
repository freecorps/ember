// What the Worker answers when the platform, not the caller, fails a request (#424; found by R8's N = 8 re-run,
// attempt 1, its `se` step: 12 × `500 error code: 1101` and 3 × `401 invalid token` with valid JWTs;
// docs/spikes/remote/auth-shards-r8-results.md).
//
// 1. An exception from a Shard's RPC (an overloaded, reset or unreachable Durable Object: what Cloudflare's stubs
//    throw) is answered 503 `unavailable` with `Retry-After`, in Ember's JSON shape, and told to `onError`: never an
//    exception out of `fetch` (Cloudflare's bare 1101).
// 2. A token the auth hook could not check (it threw: the Auth DO's `lookupSession` RPC failed) is answered 503
//    `auth_unavailable` with `Retry-After`: fail-closed (nothing runs), but not 401 "invalid token", which a client
//    may take as a sign-out. A token found invalid still answers 401 exactly as before.
//
// The RPC failures are injected by replacing the Shard's method on its prototype (RPC dispatches through it) for one
// test, throwing what Cloudflare's stubs throw for a platform failure (`retryable` or `overloaded` set); a throw of the
// object's own code without those marks (`remote`) is a permanent failure, 500 `internal`; the auth failures by tokens of the test worker's hook (test/worker.ts): `unreachable:<subject>` throws on a
// sensitive check only, `down:<subject>` on every check.
import { runInDurableObject, SELF } from "cloudflare:test";
import type { FunctionErrorReport } from "@freecorps/ember-server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { labelOf, reportFunctionError } from "../src/on-error.ts";
import { PLATFORM_RETRY_AFTER_S } from "../src/worker.ts";
import { api, connect, hello, is, shardStub } from "./helpers.ts";
import { config } from "./worker.ts";

type Method = "query" | "queryBatch" | "mutation" | "checkIdentity" | "inspect" | "fileMeta";
type Proto = Record<Method, (...a: unknown[]) => Promise<unknown>>;

const restores: Array<() => void> = [];
afterEach(() => {
  while (restores.length) restores.pop()!();
});

/** What a platform failure of a Durable Object looks like to its caller (Cloudflare marks it `retryable`). */
const reset = () => Object.assign(new Error("injected: Durable Object reset because its code was updated"), { retryable: true });

/** The Shard's `method` fails, for this test (every shard: they share the prototype); `calls` counts the calls. */
async function failing(shard: string, method: Method, thrown: () => unknown = reset) {
  const proto = await runInDurableObject(shardStub(shard), (instance) => Object.getPrototypeOf(instance) as Proto);
  const original = proto[method];
  const probe = { calls: 0 };
  proto[method] = () => {
    probe.calls++;
    return Promise.reject(thrown());
  };
  restores.push(() => {
    proto[method] = original;
  });
  return probe;
}

/** Counts the Shard's `method` calls, running them as usual. */
async function counted(shard: string, method: Method) {
  const proto = await runInDurableObject(shardStub(shard), (instance) => Object.getPrototypeOf(instance) as Proto);
  const original = proto[method];
  const probe = { calls: 0 };
  proto[method] = function (this: unknown, ...a: unknown[]) {
    probe.calls++;
    return original.apply(this, a);
  };
  restores.push(() => {
    proto[method] = original;
  });
  return probe;
}

/**
 * `defineApp({ onError })` for this test: the reports it hears. It swaps the test Worker's one config (the Worker reads
 * no other) and `afterEach` puts it back: the tests of this file run one at a time (none is `concurrent`), and a second
 * swap in one test is refused rather than stacked.
 */
let swapped = false;
function onErrorReports(): FunctionErrorReport[] {
  if (swapped) throw new Error("onErrorReports: already swapped in this test");
  swapped = true;
  const prev = config.app!;
  const reports: FunctionErrorReport[] = [];
  config.app = Object.freeze({ ...prev, onError: (r: FunctionErrorReport) => void reports.push(r) });
  restores.push(() => {
    config.app = prev;
    swapped = false;
  });
  return reports;
}

async function call(path: string, body: unknown, token?: string, method = "POST") {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await SELF.fetch(`http://ember${path}`, { method, headers, ...(method === "GET" ? {} : { body: JSON.stringify(body) }) });
  const text = await res.text();
  return { status: res.status, retryAfter: res.headers.get("retry-after"), cacheControl: res.headers.get("cache-control"), body: JSON.parse(text) as { ok?: boolean; value?: unknown; error?: { code?: unknown; message?: unknown } } };
}

/** A 503 the platform caused: `code`, `Retry-After`, Ember's JSON shape, never stored by a cache. */
function expectRetryable(r: Awaited<ReturnType<typeof call>>, code: string) {
  expect(r).toMatchObject({ status: 503, retryAfter: String(PLATFORM_RETRY_AFTER_S), cacheControl: "no-store", body: { ok: false, error: { code } } });
  expect(typeof r.body.error?.message).toBe("string");
}

describe("a Shard RPC that throws (#424, 1): 503 unavailable, never an exception out of fetch", () => {
  it("POST /api/mutation, told to onError with the platform's message", async () => {
    const shard = "org:rpc-throws-mutation";
    const reports = onErrorReports();
    const probe = await failing(shard, "mutation");
    const r = await call("/api/mutation", { fn: "auth:transfer", args: { amount: 1 }, shard }, "good:rpc");
    expectRetryable(r, "unavailable");
    // The caller is told the outcome is unknown (an HTTP mutation has no id the shard deduplicates).
    expect(r.body.error?.message).toContain("may have run");
    expect(probe.calls).toBe(1);
    expect(reports).toEqual([expect.objectContaining({ fn: "auth:transfer", kind: "mutation", shard, code: "unavailable", message: expect.stringContaining("injected: Durable Object reset") })]);
  });

  it("POST /api/query and POST /api/query/<fn>", async () => {
    const shard = "org:rpc-throws-query";
    const reports = onErrorReports();
    await failing(shard, "query");
    expectRetryable(await call("/api/query", { fn: "auth:whoami", args: {}, shard }, "good:rpc"), "unavailable");
    expectRetryable(await call(`/api/query/auth:whoami?shard=${shard}`, {}), "unavailable");
    expect(reports.map((x) => [x.fn, x.kind, x.shard, x.code])).toEqual([
      ["auth:whoami", "query", shard, "unavailable"],
      ["auth:whoami", "query", shard, "unavailable"],
    ]);
  });

  it("POST /api/query/batch, and its one-RPC-per-query fallback", async () => {
    const shard = "org:rpc-throws-batch";
    const reports = onErrorReports();
    await failing(shard, "queryBatch");
    const body = { shard, queries: [{ fn: "auth:whoami", args: {} }, { fn: "messages:list", args: { channel: "c" } }] };
    expectRetryable(await call("/api/query/batch", body, "good:rpc"), "unavailable");
    expect(reports.map((x) => [x.fn, x.kind, x.shard, x.code])).toEqual([["auth:whoami, messages:list", "query", shard, "unavailable"]]);
    // A shard of the runtime before `queryBatch` (mid-deploy), whose `query` then fails as well.
    restores.pop()!();
    await failing(shard, "queryBatch", () => Object.assign(new Error('The RPC receiver does not implement the method "queryBatch".'), { remote: true }));
    const each = await failing(shard, "query");
    expectRetryable(await call("/api/query/batch", body, "good:rpc"), "unavailable");
    // The fallback ran, every query settled before the request failed, and the failure was told under the batch's label.
    expect(each.calls).toBe(2);
    expect(reports.map((x) => [x.fn, x.kind, x.shard, x.code, x.message])).toEqual([
      ["auth:whoami, messages:list", "query", shard, "unavailable", expect.stringContaining("injected: Durable Object reset")],
      ["auth:whoami, messages:list", "query", shard, "unavailable", expect.stringContaining("injected: Durable Object reset")],
    ]);
  });

  it("GET /api/query/<fn> of a cacheable query, signed in or anonymous", async () => {
    const shard = "org:rpc-throws-get";
    await failing(shard, "query");
    const url = `/api/query/cached:who?shard=${shard}`;
    expectRetryable(await call(url, undefined, "good:rpc", "GET"), "unavailable");
    expectRetryable(await call(url, undefined, undefined, "GET"), "unavailable");
  });

  it("POST /api/action: the shard's identity check before the action starts", async () => {
    const shard = "org:rpc-throws-action";
    const reports = onErrorReports();
    await failing(shard, "checkIdentity");
    expectRetryable(await call("/api/action", { fn: "auth:wipe", args: {}, shard }, "good:rpc"), "unavailable");
    expect(reports.map((x) => [x.fn, x.kind, x.shard, x.code])).toEqual([["auth:wipe", "action", shard, "unavailable"]]);
  });

  it("the socket's upgrade", async () => {
    const shard = "org:rpc-throws-ws";
    const proto = await runInDurableObject(shardStub(shard), (instance) => Object.getPrototypeOf(instance) as { fetch(r: Request): Promise<Response> });
    const original = proto.fetch;
    proto.fetch = () => Promise.reject(Object.assign(new Error("injected: Durable Object is overloaded"), { overloaded: true }));
    restores.push(() => {
      proto.fetch = original;
    });
    const res = await SELF.fetch(`http://ember/ws?shard=${shard}`, { headers: { Upgrade: "websocket" } });
    expect([res.status, res.headers.get("retry-after"), ((await res.json()) as { error: { code: string } }).error.code]).toEqual([503, "1", "unavailable"]);
  });

  it("a throw of the object's own code without a retry mark is permanent: 500 internal, no Retry-After, told to onError", async () => {
    const shard = "org:rpc-throws-permanent";
    const reports = onErrorReports();
    const bug = () => Object.assign(new Error("injected: a bug in the shard"), { remote: true });
    await failing(shard, "mutation", bug);
    await failing(shard, "queryBatch", bug);
    for (const r of [await call("/api/mutation", { fn: "auth:transfer", args: { amount: 1 }, shard }, "good:rpc"), await call("/api/query/batch", { shard, queries: [{ fn: "auth:whoami", args: {} }] }, "good:rpc")]) {
      expect(r).toMatchObject({ status: 500, retryAfter: null, body: { ok: false, error: { code: "internal", message: "internal error" } } });
    }
    expect(reports.map((x) => [x.fn, x.kind, x.shard, x.code, x.message])).toEqual([
      ["auth:transfer", "mutation", shard, "internal", "injected: a bug in the shard"],
      ["auth:whoami", "query", shard, "internal", "injected: a bug in the shard"],
    ]);
  });

  it("the platform's own internal error is worth a retry, though it is marked as the object's; the same words within the object's own error are not (#1062)", async () => {
    const shard = "org:rpc-throws-platform";
    const thrown = (message: string) => () => Object.assign(new Error(message), { remote: true });
    const mutate = () => call("/api/mutation", { fn: "auth:transfer", args: { amount: 1 }, shard }, "good:rpc");
    const page = (path: string) => SELF.fetch(`http://ember/api/_ember/${path}`, { headers: { authorization: "Bearer admin-secret" } });
    const words = "internal error; reference = beeq36v4u460ca9nkjl20ub4";
    for (const [message, status] of [[words, 503], [`could not charge: ${words}`, 500], [`${words}: gave up`, 500], ["internal error", 500]] as const) {
      await failing(shard, "mutation", thrown(message));
      await failing(shard, "inspect", thrown(message));
      await failing(shard, "fileMeta", thrown(message));
      // (The last one is a route with a catch of its own.)
      expect([message, (await mutate()).status, (await page(`inspect?shard=${shard}`)).status, (await page(`files/content?shard=${shard}&id=x`)).status]).toEqual([message, status, status, status]);
      restores.pop()!();
      restores.pop()!();
      restores.pop()!();
    }
    await failing(shard, "mutation", thrown(words));
    expectRetryable(await mutate(), "unavailable");
  });

  it("a token in the URL (`?token=`) never reaches the log nor onError, on the socket's upgrade or anywhere else", async () => {
    const reports = onErrorReports();
    const lines: string[] = [];
    const spy = vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => void lines.push(a.map(String).join(" ")));
    restores.push(() => spy.mockRestore());
    const secret = "down:frank-secret-token";
    const shard = "org:token-in-url";
    // The auth check fails on the upgrade, then the shard's own fetch.
    const ws = await SELF.fetch(`http://ember/ws?shard=${shard}&token=${secret}`, { headers: { Upgrade: "websocket" } });
    expect(ws.status).toBe(503);
    const proto = await runInDurableObject(shardStub(shard), (instance) => Object.getPrototypeOf(instance) as { fetch(r: Request): Promise<Response> });
    const original = proto.fetch;
    proto.fetch = () => Promise.reject(Object.assign(new Error("injected: Durable Object is overloaded"), { overloaded: true }));
    restores.push(() => {
      proto.fetch = original;
    });
    expect((await SELF.fetch(`http://ember/ws?shard=${shard}&token=good:frank-secret-token`, { headers: { Upgrade: "websocket" } })).status).toBe(503);
    // The catch-all, and a call whose token comes in the query.
    await failing(shard, "inspect", () => new Error("injected: a bug"));
    expect((await SELF.fetch(`http://ember/api/_ember/inspect?shard=${shard}&token=${secret}`, { headers: { authorization: "Bearer admin-secret" } })).status).toBe(500);
    expect((await SELF.fetch(`http://ember/api/query?token=${secret}`, { method: "POST", body: JSON.stringify({ fn: "auth:whoami", args: {}, shard }) })).status).toBe(503);
    expect(lines.length).toBeGreaterThanOrEqual(4);
    expect(lines.filter((l) => l.includes("frank-secret-token"))).toEqual([]);
    expect(lines.filter((l) => l.includes("GET /ws on org:token-in-url"))).toHaveLength(2);
    expect(JSON.stringify(reports)).not.toContain("frank-secret-token");
    expect(reports.map((x) => [x.fn, x.code])).toEqual([
      ["GET /api/_ember/inspect", "internal"],
      ["auth:whoami", "auth_unavailable"],
    ]);
  });

  it("a function name the caller chose reaches the log and onError escaped and bounded, never as sent (a forged line, a megabyte)", async () => {
    const shard = "org:unknown-fn";
    const reports = onErrorReports();
    const lines: string[] = [];
    const spy = vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => void lines.push(a.map(String).join(" ")));
    restores.push(() => spy.mockRestore());
    // The shard decides which functions exist (the Worker's map may be another version's mid-deploy): the name is
    // passed on, and the token's failed check is reported under it.
    const forged = "x\nember: forged line " + "y".repeat(100_000);
    for (const path of ["/api/query", "/api/mutation", "/api/action"]) expectRetryable(await call(path, { fn: forged, args: {}, shard }, "down:frank"), "auth_unavailable");
    expectRetryable(await call("/api/query/batch", { shard, queries: [{ fn: "auth:whoami", args: {} }, { fn: forged, args: {} }] }, "down:frank"), "auth_unavailable");
    expect(reports).toHaveLength(4);
    for (const r of reports) {
      expect(r.fn.length).toBeLessThanOrEqual(201);
      expect(r.fn).not.toContain("\n");
      expect(r.fn).toContain("\\x0aember: forged line");
    }
    expect(reports[3]!.fn.startsWith("auth:whoami, x\\x0aember")).toBe(true);
    expect(lines).toHaveLength(4);
    for (const l of lines) {
      expect(l).not.toContain("\n");
      expect(l.length).toBeLessThan(700);
    }
  });

  it("what onError and the log get of a request's names, a message and a stack is escaped and bounded", async () => {
    expect(labelOf("a\nb\u0000c\u007f")).toBe("a\\x0ab\\x00c\\x7f");
    expect(labelOf("z".repeat(500))).toBe(`${"z".repeat(200)}…`);
    // C1 controls (NEL, a terminal's CSI), the line and paragraph separators, bidi overrides and isolates, lone surrogates.
    expect(labelOf("a\u0085b\u009bc\u2028d\u2029e\u202ef\u2066g\u2069h\u202ai")).toBe("a\\x85b\\x9bc\\u2028d\\u2029e\\u202ef\\u2066g\\u2069h\\u202ai");
    expect(labelOf("x\ud800y\udfffz")).toBe("x\\ud800y\\udfffz");
    // What is not unsafe passes as is: accents, CJK, an emoji (a surrogate pair), U+00A0.
    expect(labelOf("é中😀\u00a0")).toBe("é中😀\u00a0");
    // The cut never splits an escape nor a surrogate pair.
    expect(labelOf(`${"a".repeat(198)}\n`)).toBe(`${"a".repeat(198)}…`);
    expect(labelOf(`${"a".repeat(199)}😀`)).toBe(`${"a".repeat(199)}…`);
    expect(labelOf(`${"a".repeat(198)}😀`)).toBe(`${"a".repeat(198)}😀`);
    expect(labelOf(`${"a".repeat(196)}\n`)).toBe(`${"a".repeat(196)}\\x0a`);
    for (const s of [`${"a".repeat(199)}😀b`, `${"\u2028".repeat(80)}`, `${"\n".repeat(60)}`]) {
      const l = labelOf(s);
      expect(l.length).toBeLessThanOrEqual(201);
      expect(() => encodeURIComponent(l)).not.toThrow();
    }
    const seen: FunctionErrorReport[] = [];
    const thrown = new Error("m".repeat(50_000));
    await reportFunctionError((r) => void seen.push(r), {}, { fn: "f\nforged", kind: "query", shard: "org:x", error: { code: "Error", message: "m".repeat(50_000) }, thrown });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.fn).toBe("f\\x0aforged");
    expect(seen[0]!.message.length).toBeLessThanOrEqual(1_001);
    expect(seen[0]!.stack!.length).toBeLessThanOrEqual(4_096);
    expect(seen[0]!.stack!.split("\n")[0]!.length).toBeLessThanOrEqual(1_001);
  });

  it("when answering a failure fails too: still the JSON 500, and one bounded log line without the request", async () => {
    const lines: string[] = [];
    const spy = vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => void lines.push(a.map(String).join(" ")));
    restores.push(() => spy.mockRestore());
    // An `onError` whose read throws: `failed` throws while it answers.
    const prev = config.app!;
    config.app = Object.freeze(
      Object.defineProperty({ ...prev }, "onError", {
        get() {
          throw new Error("injected: the onError getter failed\nforged");
        },
        enumerable: true,
      }),
    );
    restores.push(() => {
      config.app = prev;
    });
    const r = await call("/api/query?token=down:frank-secret-token", { fn: "auth:whoami", args: {}, shard: "org:answer-fails" });
    expect(r).toMatchObject({ status: 500, retryAfter: null, body: { ok: false, error: { code: "internal", message: "internal error" } } });
    expect(lines.filter((l) => l.startsWith("ember: answering a failed request failed: "))).toEqual(["ember: answering a failed request failed: injected: the onError getter failed\\x0aforged"]);
    expect(lines.join("\n")).not.toContain("frank-secret-token");
  });

  it("when answering a failure throws a value with no message and no string form: still the JSON 500", async () => {
    const lines: string[] = [];
    const spy = vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => void lines.push(a.map(String).join(" ")));
    restores.push(() => spy.mockRestore());
    const prev = config.app!;
    config.app = Object.freeze(
      Object.defineProperty({ ...prev }, "onError", {
        get() {
          throw Object.create(null);
        },
        enumerable: true,
      }),
    );
    restores.push(() => {
      config.app = prev;
    });
    const r = await call("/api/query?token=down:frank", { fn: "auth:whoami", args: {}, shard: "org:answer-fails-bare" });
    expect(r).toMatchObject({ status: 500, retryAfter: null, body: { ok: false, error: { code: "internal", message: "internal error" } } });
    expect(lines.filter((l) => l.startsWith("ember: answering a failed request failed: "))).toEqual(["ember: answering a failed request failed: ?"]);
  });

  it("an application error is still the function's outcome: its status and code unchanged, not reported as a platform failure", async () => {
    const reports = onErrorReports();
    const r = await call("/api/query", { fn: "typed:me", args: {}, shard: "errors:rpc-ok" });
    expect(r).toMatchObject({ status: 400, retryAfter: null, body: { ok: false, error: { code: "Unauthenticated" } } });
    expect(reports).toEqual([]);
  });
});

describe("a token the auth hook could not check (#424, 2): 503 auth_unavailable, fail-closed, never 401", () => {
  it("a sensitive mutation: 503, and the mutation never reaches the shard", async () => {
    const shard = "org:sensitive-unreachable";
    const reports = onErrorReports();
    const mutations = await counted(shard, "mutation");
    const r = await call("/api/mutation", { fn: "auth:transfer", args: { amount: 1 }, shard }, "unreachable:frank");
    expectRetryable(r, "auth_unavailable");
    expect(mutations.calls).toBe(0);
    expect(reports).toEqual([expect.objectContaining({ fn: "auth:transfer", kind: "mutation", shard, code: "auth_unavailable", message: expect.stringContaining("lookupSession") })]);
    // The same token, not sensitive: verified as usual.
    expect(await api("query", { fn: "auth:whoami", args: {}, shard }, "unreachable:frank")).toMatchObject({ status: 200, body: { value: "frank" } });
  });

  it("a sensitive action: 503, and the action never starts", async () => {
    const shard = "org:sensitive-unreachable-action";
    const checks = await counted(shard, "checkIdentity");
    expectRetryable(await call("/api/action", { fn: "auth:wipe", args: {}, shard }, "unreachable:frank"), "auth_unavailable");
    expect(checks.calls).toBe(0);
  });

  it("a fromAuth function, whose shard comes from the token: 503 before any shard is chosen", async () => {
    const reports = onErrorReports();
    expectRetryable(await call("/api/query", { fn: "tenant:list", args: {} }, "down:frank"), "auth_unavailable");
    expect(reports.map((x) => [x.fn, x.kind, x.shard, x.code])).toEqual([["tenant:list", "query", "", "auth_unavailable"]]);
  });

  it("every other path that checks a token: query, batch, GET, an HTTP route, the socket's upgrade", async () => {
    const shard = "org:auth-down";
    const queries = await counted(shard, "query");
    expectRetryable(await call("/api/query", { fn: "auth:whoami", args: {}, shard }, "down:frank"), "auth_unavailable");
    expectRetryable(await call("/api/query/batch", { shard, queries: [{ fn: "auth:whoami", args: {} }] }, "down:frank"), "auth_unavailable");
    expectRetryable(await call(`/api/query/cached:who?shard=${shard}`, undefined, "down:frank", "GET"), "auth_unavailable");
    expect(queries.calls).toBe(0);
    // An HTTP route runs anonymous without a token, or with an invalid one; with one that cannot be checked, not at all.
    expect((await SELF.fetch("http://ember/tally/dashboard/shadowed")).status).toBe(200);
    expect((await SELF.fetch("http://ember/tally/dashboard/shadowed", { headers: { authorization: "Bearer nope:x" } })).status).toBe(200);
    expectRetryable(await call("/tally/dashboard/shadowed", undefined, "down:frank", "GET"), "auth_unavailable");
    const ws = await SELF.fetch(`http://ember/ws?shard=${shard}&token=down:frank`, { headers: { Upgrade: "websocket" } });
    expect([ws.status, ((await ws.json()) as { error: { code: string } }).error.code]).toEqual([503, "auth_unavailable"]);
  });

  it("a token no header could carry (a newline, a NUL in `?token=`) is invalid: 401, never a check that throws, nothing told to onError", async () => {
    const shard = "org:auth-malformed";
    const reports = onErrorReports();
    const lines: string[] = [];
    const spy = vi.spyOn(console, "error").mockImplementation((...a: unknown[]) => void lines.push(a.map(String).join(" ")));
    restores.push(() => spy.mockRestore());
    const queries = await counted(shard, "query");
    // `down:` would make the hook throw: a control character answers before any hook runs.
    for (const tok of ["down:a%0Ab", "down:a%00b", "down:a%0D%0Aforged", "a%0Ab"]) {
      for (const [path, body] of [
        ["/api/query", { fn: "auth:whoami", args: {}, shard }],
        ["/api/mutation", { fn: "auth:transfer", args: { amount: 1 }, shard }],
        ["/api/action", { fn: "auth:wipe", args: {}, shard }],
        ["/api/query/batch", { shard, queries: [{ fn: "auth:whoami", args: {} }] }],
        ["/api/query", { fn: "tenant:list", args: {} }],
      ] as const) {
        const r = await call(`${path}?token=${tok}`, body);
        expect(r).toMatchObject({ status: 401, retryAfter: null, body: { ok: false, error: { code: "unauthenticated", message: "invalid token" } } });
      }
      expect((await call(`/api/query/cached:who?shard=${shard}&token=${tok}`, undefined, undefined, "GET")).status).toBe(401);
      // An HTTP route runs anonymous with an invalid token, as before.
      expect((await SELF.fetch(`http://ember/tally/dashboard/shadowed?token=${tok}`)).status).toBe(200);
      const ws = await SELF.fetch(`http://ember/ws?shard=${shard}&token=${tok}`, { headers: { Upgrade: "websocket" } });
      expect(ws.status).toBe(401);
      await ws.body?.cancel();
    }
    expect(queries.calls).toBe(0);
    expect(reports).toEqual([]);
    expect(lines).toEqual([]);
  });

  it("an invalid token still answers 401 unauthenticated 'invalid token', exactly as before", async () => {
    const shard = "org:auth-invalid";
    for (const [path, body] of [
      ["/api/query", { fn: "auth:whoami", args: {}, shard }],
      ["/api/mutation", { fn: "auth:transfer", args: { amount: 1 }, shard }],
      ["/api/query/batch", { shard, queries: [{ fn: "auth:whoami", args: {} }] }],
    ] as const) {
      const r = await call(path, body, "nope:frank");
      expect(r).toMatchObject({ status: 401, retryAfter: null, body: { ok: false, error: { code: "unauthenticated", message: "invalid token" } } });
    }
  });

  it("over a socket: a sensitive mutation whose session check cannot be made is refused as auth_unavailable, not as an ended session", async () => {
    const shard = "org:sensitive-unreachable-ws";
    const reports = onErrorReports();
    const c = await connect(shard, { token: "unreachable:gina" });
    try {
      await hello(c);
      c.send({ t: "mut", mid: 1, fn: "auth:transfer", args: { amount: 2 } });
      expect(await c.waitFor(is("mres", (m) => m.mid === 1))).toMatchObject({ ok: false, error: { code: "auth_unavailable" } });
      expect(reports).toEqual([expect.objectContaining({ fn: "auth:transfer", kind: "mutation", shard, code: "auth_unavailable" })]);
      // Not sensitive: runs.
      c.send({ t: "mut", mid: 2, fn: "messages:send", args: { channel: "c", body: "still" } });
      expect(await c.waitFor(is("mres", (m) => m.mid === 2))).toMatchObject({ ok: true });
    } finally {
      c.close();
    }
  });
});

describe("defence in depth: anything else that escapes fetch is answered in JSON", () => {
  it("500 internal for an unexpected throw, 503 unavailable for one the stub marked retryable; told to onError", async () => {
    const reports = onErrorReports();
    const shard = "org:escapes";
    const admin = { authorization: "Bearer admin-secret" };
    await failing(shard, "inspect", () => new Error("injected: a bug"));
    const bug = await SELF.fetch(`http://ember/api/_ember/inspect?shard=${shard}`, { headers: admin });
    expect([bug.status, await bug.json()]).toEqual([500, { ok: false, error: { code: "internal", message: "internal error" } }]);
    restores.pop()!();
    await failing(shard, "inspect", () => Object.assign(new Error("injected: overloaded"), { retryable: true, overloaded: true }));
    const busy = await SELF.fetch(`http://ember/api/_ember/inspect?shard=${shard}`, { headers: admin });
    expect([busy.status, busy.headers.get("retry-after"), ((await busy.json()) as { error: { code: string } }).error.code]).toEqual([503, "1", "unavailable"]);
    expect(reports.map((x) => [x.fn, x.kind, x.code])).toEqual([
      ["GET /api/_ember/inspect", "http", "internal"],
      ["GET /api/_ember/inspect", "http", "unavailable"],
    ]);
  });
});
