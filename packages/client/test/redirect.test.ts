// A redirect is no answer of Ember's (#731): two real HTTP servers, and the one that the redirects point at is never
// asked. Chromium's part is in examples/tanstack-start/test/origins.test.ts.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { redirected } from "@freecorps/ember-values";
import { EmberClient, mutateOverHttp, unsafeRef, uploadFile, type EmberClientOptions } from "../src/index.ts";
import { RumCollector } from "../src/rum.ts";
import { makeClient, messagesServer, SHARD, until } from "./helpers.ts";

const QUERY = unsafeRef<"query">("messages:list");
const MUTATION = unsafeRef<"mutation">("messages:send");
const ACTION = unsafeRef<"action">("messages:shout");
const SECRET = "/other?token=secret";

let status = 307;
let location: string | undefined;
/** What the redirect itself says, and the other server: an answer that would do for a call and for a first value. */
const VALUE = { ok: true, value: "not Ember's", version: 1, epoch: "e", ik: "i" };
const FAKE = JSON.stringify({ ...VALUE, results: [VALUE, VALUE] });
const asked: string[] = [];
const elsewhere: string[] = [];
let ember: string;
let other: string;
const stops: Array<() => void> = [];

async function serve(answer: (rq: IncomingMessage, rs: ServerResponse) => void): Promise<string> {
  const server = createServer((rq, rs) => void rq.resume().on("end", () => answer(rq, rs)));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  stops.push(() => (server.close(), server.closeAllConnections()));
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}
beforeAll(async () => {
  other = await serve((rq, rs) => (elsewhere.push(`${rq.method} ${rq.url}`), rs.writeHead(200, { "content-type": "application/json" }).end(FAKE)));
  ember = await serve((rq, rs) => (asked.push(`${rq.method} ${rq.url!.split("?")[0]}`), rs.writeHead(status, location === undefined ? {} : { location }).end(FAKE)));
});
afterAll(() => stops.forEach((stop) => stop()));
beforeEach(() => {
  status = 307;
  location = other + SECRET;
  asked.length = elsewhere.length = 0;
});
afterEach(() => vi.unstubAllGlobals());

const http = (opts: Partial<EmberClientOptions> = {}) => new EmberClient({ url: ember, WebSocket: null, connectivity: null, defaultShard: SHARD, auth: () => "token", ...opts });
const failure = async (p: Promise<unknown>) => {
  const e = await p.then((value) => ({ value }), (e: unknown) => e);
  const { code, outcome, message } = e as { code?: string; outcome?: string; message?: string };
  return code ? { code, outcome, message } : e;
};

describe.each([
  ["the platform's fetch", {}],
  ["a fetch of the app", { fetch: ((input, init) => fetch(input, init)) as typeof fetch }],
])("%s", (_, opts) => {
  it.each([301, 302, 303, 307, 308])("%i: a query, a batch, a mutation and an action fail, and nobody else is asked", async (s) => {
    status = s;
    const c = http(opts);
    const bad = { code: "bad_response", outcome: undefined, message: `HTTP ${s}: a redirect to ${other}, not an answer of Ember's` };
    expect(await failure(c.query(QUERY, { channel: "a" }))).toEqual(bad);
    expect(await Promise.all(["a", "b"].map((channel) => failure(c.query(QUERY, { channel }))))).toEqual([bad, bad]);
    expect(await failure(mutateOverHttp(c, MUTATION, { channel: "a", body: "x" }))).toEqual({ ...bad, outcome: "unknown" });
    expect(await failure(c.action(ACTION, { text: "x" }))).toEqual({ ...bad, outcome: "unknown" });
    // (Each of them once: the batch is not asked again one by one.)
    expect(asked).toEqual(["POST /api/query", "POST /api/query/batch", "POST /api/mutation", "POST /api/action"]);
    expect(elsewhere).toEqual([]);
  });

  it("the first values over HTTP, one and two: they come over the socket", async () => {
    const server = messagesServer({ openDelayMs: 50 });
    const writer = makeClient(server);
    await writer.mutation(MUTATION, { channel: "a", body: "hello" });
    writer.close();
    for (const channels of [["a"], ["a", "b"]]) {
      const c = makeClient(server, { url: ember, httpFirst: true, fetch: undefined as never, ...opts });
      const seen: Record<string, unknown[]> = {};
      for (const channel of channels) c.subscribe(QUERY, { channel }, {}, (s) => s.status === "success" && (seen[channel] ??= []).push(s.value));
      await until(() => Object.keys(seen).length === channels.length);
      expect(seen).toEqual(channels.length === 1 ? { a: [["hello"]] } : { a: [["hello"]], b: [[]] });
      c.close();
    }
    expect(asked).toEqual(["POST /api/query", "POST /api/query/batch"]);
    expect(elsewhere).toEqual([]);
  });

  it("an upload, whole and in parts: the file and its token stay, and a part is not sent again", async () => {
    const ticket = { storageId: "f", token: "t", shard: SHARD };
    const upload = (more: object, size: number) => {
      const client = { url: ember, mutation: async () => ({ ...ticket, ...more }) } as unknown as EmberClient;
      return failure(uploadFile(client, new Uint8Array(size), { ...opts, sha256: false, multipartThreshold: 8, retryDelayMs: 1 }));
    };
    const bad = { code: "bad_response", outcome: undefined, message: `upload failed: HTTP 307: a redirect to ${other}, not an answer of Ember's` };
    expect(await upload({ url: "/api/storage/put" }, 1)).toEqual(bad);
    expect(await upload({ multipart: { partSize: 10 } }, 10)).toEqual(bad);
    expect(asked).toEqual(["PUT /api/storage/put", "POST /api/storage/multipart"]);
    // The parts alone: their address redirects, Ember's does not.
    const parts = await serve((rq, rs) => rs.end(JSON.stringify({ uploadId: "u", partSize: 10, partUrls: [{ partNumber: 1, url: `${ember}/part` }] })));
    const client = { url: parts, mutation: async () => ({ ...ticket, multipart: { partSize: 10 } }) } as unknown as EmberClient;
    asked.length = 0;
    expect(await failure(uploadFile(client, new Uint8Array(10), { ...opts, multipartThreshold: 8, retryDelayMs: 1 }))).toEqual(bad);
    expect(asked).toEqual(["PUT /part"]);
    expect(elsewhere).toEqual([]);
  });
});

it("what is measured of the page (RUM) goes to nobody else", async () => {
  const rum = new RumCollector(`${ember}/api/_ember/rum`, { sampleRate: 1 }, fetch);
  rum.record("rtt", SHARD, "GRU", 5);
  rum.stop();
  await until(() => asked.length);
  // (Time for a redirect to be followed: another request to the same server, there and back.)
  await fetch(ember, { redirect: "manual" });
  await fetch(ember, { redirect: "manual" });
  expect(elsewhere).toEqual([]);
});

describe("what the error says", () => {
  const said = async (opts: Partial<EmberClientOptions> = {}) => ((await failure(http(opts).query(QUERY, {}))) as { message: string }).message;

  it("names an origin and no more, on a server only", async () => {
    location = other.replace("//", "//user:password@") + SECRET;
    expect(await said()).toBe(`HTTP 307: a redirect to ${other}, not an answer of Ember's`);
    location = "/login?token=secret";
    expect(await said()).toBe(`HTTP 307: a redirect to ${ember}, not an answer of Ember's`);
    for (location of ["http://", "app:secret", undefined]) expect(await said()).toBe("HTTP 307: a redirect, not an answer of Ember's");
    location = other + SECRET;
    vi.stubGlobal("window", globalThis);
    expect(await said()).toBe("HTTP 307: a redirect, not an answer of Ember's");
  });

  it("a browser's opaque answer: a redirect, without a status", async () => {
    const opaque = { type: "opaqueredirect", status: 0, url: `${ember}/api/query`, headers: new Headers(), body: null, text: async () => "" };
    expect(await said({ fetch: (async () => opaque) as unknown as typeof fetch })).toBe("a redirect, not an answer of Ember's");
  });

  it("a body that knows no `cancel` (a stream of Node's): the same error, and whether it may have run", async () => {
    const res = { type: "default", status: 307, url: "", headers: new Headers({ location: other }), body: { pipe() {} }, text: async () => FAKE };
    const c = http({ fetch: (async () => res) as unknown as typeof fetch });
    expect(await failure(mutateOverHttp(c, MUTATION, { channel: "a", body: "x" }))).toEqual({ code: "bad_response", outcome: "unknown", message: `HTTP 307: a redirect to ${other}, not an answer of Ember's` });
  });

  it("another status is no redirect", async () => {
    for (const s of [200, 304, 400, 404, 502]) expect(redirected(new Response(null, { status: s }), ember, true)).toBeUndefined();
  });
});

describe("a fetch that follows them all the same", () => {
  it("React Native's own, which knows no `redirect` and does not say so: the answer of another origin is refused", async () => {
    const native = (async (url: string, init: RequestInit) => {
      const res = await fetch(url, { ...init, redirect: "follow" });
      return { type: "default", status: res.status, ok: res.ok, url: res.url, headers: res.headers, text: () => res.text() };
    }) as unknown as typeof fetch;
    vi.stubGlobal("window", globalThis);
    const real = fetch;
    vi.stubGlobal("fetch", (url: string, init: RequestInit) => (init.redirect === "follow" ? real(url, init) : native(url, init)));
    const c = http();
    expect(await failure(c.action(ACTION, {}))).toEqual({ code: "bad_response", outcome: "unknown", message: "a redirect, not an answer of Ember's" });
    expect(elsewhere).toEqual([`POST ${SECRET}`]);
  });

  it("one of the app that says so (`redirected`): refused; one whose answers have another address: its own affair", async () => {
    const follows = ((url: string, init: RequestInit) => fetch(url, { ...init, redirect: "follow" })) as typeof fetch;
    expect(await failure(http({ fetch: follows }).query(QUERY, {}))).toMatchObject({ code: "bad_response" });
    const elsewhere = ((url: string, init: RequestInit) => fetch(url.replace(ember, other), init)) as typeof fetch;
    expect(await http({ fetch: elsewhere }).query(QUERY, {})).toBe("not Ember's");
  });
});
