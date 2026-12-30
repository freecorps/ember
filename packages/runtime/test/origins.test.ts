/**
 * `defineApp({ origins })` (#729): which answers a page on another origin may read. contracts.md "Origins".
 */
import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { defineApp } from "@freecorps/ember-server";
import { afterAll, describe, expect, it, vi } from "vitest";
import { getEmberConfig, setEmberConfig } from "../src/config.ts";
import { singletonScopesReady, singletonTotals } from "../src/singletons.ts";
import { createEmberWorker, type EmberWorker } from "../src/worker.ts";
import { connect, hello, is } from "./helpers.ts";
import plain, { input } from "./worker.ts";

const PAGE = "https://app.example.com";
const OTHER = "https://evil.example.com";
const original = getEmberConfig();
afterAll(() => setEmberConfig(original));

const withList = (origins: string[] | ((env: any) => string[]), more: object = {}) => {
  const { origins: list } = defineApp({ origins: origins as never });
  const worker = createEmberWorker({ ...input, app: Object.assign(Object.create(Object.getPrototypeOf(input.app!)), input.app, { origins: list }), ...more });
  setEmberConfig(original);
  return worker;
};
const listed = withList([PAGE]);

async function call(worker: EmberWorker, path: string, init: RequestInit = {}, bindings: object = env) {
  const ctx = createExecutionContext();
  const res = await worker.fetch(new Request(`https://ember.test${path}`, init), bindings as never, ctx);
  const body = await res.text();
  await waitOnExecutionContext(ctx);
  return { status: res.status, body, res, cors: [...res.headers].filter(([k]) => k.startsWith("access-control-")).map(([k, x]) => `${k}: ${x}`), vary: res.headers.get("vary") };
}
const post = (body: unknown, headers: Record<string, string> = {}): RequestInit => ({ method: "POST", headers: { "content-type": "application/json", ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) });
const READ = [`access-control-allow-origin: ${PAGE}`, "access-control-expose-headers: retry-after"];
const ask: RequestInit = { method: "OPTIONS", headers: { origin: PAGE, "access-control-request-method": "POST", "access-control-request-headers": "authorization,content-type" } };
/** An env in which any binding or secret asked for throws (but the switches of the metrics and the operators' host, which are read first). */
const nothing = new Proxy({}, {
  get(_, k) {
    if (k === "EMBER_TRACE" || k === "EMBER_METRICS" || k === "EMBER_ADMIN_HOST") return undefined;
    throw new Error(`asked for ${String(k)}`);
  },
});

const SHARD = "org:origins";
/** Each function route, with an answer of each kind. */
const ROUTES: [string, string, RequestInit, number][] = [
  ["a query", "/api/query", post({ fn: "messages:list", args: { channel: "c" }, shard: SHARD }), 200],
  ["a batch", "/api/query/batch", post({ shard: SHARD, queries: [{ fn: "messages:list", args: { channel: "c" } }] }), 200],
  ["a mutation", "/api/mutation", post({ fn: "messages:send", args: { channel: "c", body: "x" }, shard: SHARD }), 200],
  ["an action", "/api/action", post({ fn: "actions:nope", args: {}, shard: SHARD }), 400],
  ["a function's own route", "/api/query/messages:list?shard=org:origins", post({ channel: "c" }), 200],
  ["a cached query", "/api/query/cached:list?args=%7B%22channel%22%3A%22c%22%7D&shard=org:origins", {}, 200],
  ["an unknown function", "/api/query", post({ fn: "no:pe", args: {}, shard: SHARD }), 400],
  ["a body that is no JSON", "/api/mutation", post("{"), 400],
  ["a refused token", "/api/query", post({ fn: "messages:list", args: {}, shard: SHARD }, { authorization: "Bearer bad" }), 401],
  ["a token that cannot be checked", "/api/query", post({ fn: "messages:list", args: {}, shard: SHARD }, { authorization: "Bearer down:x" }), 503],
  ["a body too large", "/api/mutation", post("x".repeat(1024 * 1024 + 1)), 413],
  ["a wrong method", "/api/action", { method: "PUT" }, 405],
];

describe("an answer to a page of the list", () => {
  it.each(ROUTES)("%s: read by it, by no other, and the same body for all", async (_, path, init, status) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const from = (origin?: string) => call(listed, path, { ...init, headers: { ...(init.headers as object), ...(origin && { origin }) } });
    const [page, other, none, sandboxed] = [await from(PAGE), await from(OTHER), await from(), await from("null")];
    expect([page.status, page.cors]).toEqual([status, READ]);
    for (const o of [other, none, sandboxed]) expect([o.status, o.cors]).toEqual([status, []]);
    for (const o of [page, other, none, sandboxed]) expect(o.vary).toMatch(/(^|, )Origin$/);
    if (status !== 200 || !path.includes("mutation")) expect(new Set([page.body, other.body, none.body, sandboxed.body]).size).toBe(1);
    // Without the option, today's answer.
    const today = await call(plain, path, { ...init, headers: { ...(init.headers as object), origin: PAGE } });
    expect([today.status, today.cors, today.vary ?? ""]).toEqual([status, [], expect.not.stringMatching(/origin/i)]);
    vi.restoreAllMocks();
  });

  it("an origin that only looks like it is another", async () => {
    for (const origin of [`${PAGE}/`, `${PAGE}:443`, `${PAGE}:8443`, "http://app.example.com", "https://APP.example.com", "https://xapp.example.com", `${PAGE}.evil.com`, `${PAGE}, ${OTHER}`, "https://example.com", "https://sub.app.example.com"])
      expect((await call(listed, "/api/query", { ...ask, headers: { origin } })).cors, origin).toEqual([]);
  });
});

describe("the preflight", () => {
  it("is answered without a binding, so without a token, a Durable Object or a singleton", async () => {
    await singletonScopesReady();
    const before = singletonTotals();
    for (const path of ["/api/query", "/api/query/batch", "/api/mutation", "/api/action", "/api/action/actions:nope", "/api/query/cached:list"]) {
      const { status, cors, vary, body } = await call(listed, path, ask, nothing);
      expect([status, body, vary, cors]).toEqual([204, "", "Origin", ["access-control-allow-headers: authorization, content-type, x-ember-shard", "access-control-allow-methods: GET, POST", `access-control-allow-origin: ${PAGE}`, "access-control-max-age: 7200"]]);
    }
    expect(singletonTotals()).toEqual(before);
  });

  it("another origin gets no header of it, and an app without the option answers as before", async () => {
    for (const origin of [OTHER, "null"]) {
      const { status, cors, vary } = await call(listed, "/api/action", { ...ask, headers: { origin } });
      expect([status, cors, vary]).toEqual([204, [], "Origin"]);
    }
    const today = await call(plain, "/api/action", ask);
    expect([today.status, today.cors, today.vary]).toEqual([405, [], null]);
  });
});

it("no other route has a header of the option, whatever is asked: the admin endpoints with a valid token too", async () => {
  const admin = { authorization: "Bearer admin-secret" };
  const same = async (path: string, init: RequestInit = {}) => {
    const of = async (w: EmberWorker) => {
      const { status, cors, vary } = await call(w, path, { ...init, headers: { origin: PAGE, ...(init.headers as object) } });
      return { status, cors, vary };
    };
    const [now, today] = [await of(listed), await of(plain)];
    expect(now, path).toEqual(today);
    return now;
  };
  for (const path of ["/api/_ember/status", "/api/_ember/capabilities", "/api/_ember/data?table=messages&shard=org:origins", "/api/_ember/nope"]) {
    expect((await same(path, { headers: admin })).cors, path).toEqual([]);
    expect((await same(path, { ...ask, headers: { ...(ask.headers as object), ...admin } })).cors, path).toEqual([]);
  }
  expect((await same("/api/_ember/status", { headers: admin })).status).toBe(200);
  for (const path of ["/api/auth/get-session", "/api/auth/token", "/health", "/", "/api/query/", "/api/queryx", "/api/_ember/rum", "/api/storage/x", "/api", "/other", "//api/query"])
    for (const init of [{}, ask, post({})]) await same(path, init);
});

it("an edge-cached query asked for by two origins, in both orders: each its own header, and none in the cache", async () => {
  const path = (n: string) => `/api/query/cached:list?args=${encodeURIComponent(JSON.stringify({ channel: n }))}&shard=org:origins`;
  const both = withList([PAGE, "https://b.example.com"]);
  const from = async (n: string, origin?: string) => {
    const { res, cors, vary } = await call(both, path(n), { headers: { ...(origin && { origin }) } });
    return [res.headers.get("x-ember-cache"), cors[0]?.split(": ")[1], vary];
  };
  const vary = "authorization, cookie, x-ember-shard, Origin";
  const B = "https://b.example.com";
  expect([await from("one", PAGE), await from("one", B), await from("one", OTHER), await from("one")]).toEqual([["MISS", PAGE, vary], ["HIT", B, vary], ["HIT", undefined, vary], ["HIT", undefined, vary]]);
  expect([await from("two"), await from("two", OTHER), await from("two", B), await from("two", PAGE)]).toEqual([["MISS", undefined, vary], ["HIT", undefined, vary], ["HIT", B, vary], ["HIT", PAGE, vary]]);
});

it("a variable without a value takes nothing down: the others of the list are allowed", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  const w = withList((e) => [e.NOT_SET, PAGE]);
  for (let i = 0; i < 3; i++) expect((await call(w, "/api/query", { ...post({ fn: "messages:list", args: { channel: "c" }, shard: SHARD }, { origin: PAGE }) })).cors).toEqual(READ);
  expect(log.mock.calls).toEqual([["ember: defineApp({ origins }): entry 1 is not set (no value: NOT_SET): it is left out"]]);
  const none = withList(() => { throw new Error("no"); });
  const { status, cors } = await call(none, "/api/query", post({ fn: "messages:list", args: { channel: "c" }, shard: SHARD }, { origin: PAGE }));
  expect([status, cors]).toEqual([200, []]);
  vi.restoreAllMocks();
});

it("below a mount point: its own routes, and no path outside it", async () => {
  const w = withList([PAGE], { basePath: "/ember" });
  setEmberConfig({ ...original, basePath: "/ember" });
  expect((await call(w, "/ember/api/action", ask)).status).toBe(204);
  expect((await call(w, "/ember/api/query", post({ fn: "messages:list", args: { channel: "c" }, shard: SHARD }, { origin: PAGE }))).cors).toEqual(READ);
  for (const path of ["/api/action", "/emberx/api/action", "/other/api/action", "/ember/ember/api/action"]) {
    const { status, cors } = await call(w, path, ask);
    expect([status, cors], path).toEqual([404, []]);
  }
  setEmberConfig(original);
});

it("what a page reaches over HTTP is what it reaches over its socket: the same shards and functions, the same refusals", async () => {
  const token = "org:ana:mine";
  const cases: [fn: string, shard: string][] = ["org:mine", "org:theirs", "global:main", "org:never", "nokind", "a:b:c", ""].flatMap((shard) => (["tenant:list", "auth:whoami", "messages:secret", "messages:nope"] as const).map((fn) => [fn, shard] as [string, string]));
  const http = async (fn: string, shard: string, how: "header" | "query" | "body") => {
    const headers = { origin: PAGE, authorization: `Bearer ${token}`, ...(how === "header" && { "x-ember-shard": shard }) };
    const { cors, body } = await call(listed, how === "body" ? "/api/query" : `/api/query/${fn}${how === "query" ? `?shard=${encodeURIComponent(shard)}` : ""}`, post(how === "body" ? { fn, args: {}, shard } : {}, headers));
    expect(cors).toEqual(READ);
    const { value, error } = JSON.parse(body) as { value?: unknown; error?: { code: string } };
    return error ? error.code : JSON.stringify(value);
  };
  const socket = async (fn: string, shard: string) => {
    const c = await connect(shard, {}).catch((e: Error) => (/bad_shard/.test(e.message) ? null : Promise.reject(e)));
    if (!c) return "bad_shard";
    await hello(c, undefined, token);
    c.send({ t: "sub", qid: 1, fn, args: {} } as never);
    const m = await c.waitFor<any>((x) => is("snap")(x) || is("err")(x));
    c.close();
    return m.t === "snap" ? JSON.stringify(m.value) : (m.error?.code ?? m.code);
  };
  const seen = new Set<string>();
  for (const [fn, shard] of cases) {
    const over = await socket(fn, shard);
    seen.add(over);
    for (const how of ["header", "query", "body"] as const) expect(await http(fn, shard, how), `${fn} ${shard} ${how}`).toBe(over);
  }
  expect([...seen].sort()).toEqual(['"ana"', "FunctionNotFound", "WrongShard", "[]", "bad_shard"]);
});
