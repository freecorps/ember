// A redirect is a failed send, for every sender (#749): asked for with `redirect: "manual"`, not asked again, and never
// a word about a device or a key, whatever its body says. Over HTTP, with the platform's own `fetch`.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearApnsTokenCache, clearFcmTokenCache, createPushLimiter, checkPushReceipts, fcmAccessToken, sendApns, sendFcm, sendPush, type ApnsOptions, type FcmOptions, type PushTicket } from "../src/index.ts";
import { hexToken } from "./fakes.ts";
import { apnsKey, serviceAccount } from "./keys.ts";

/** What asked each of the two servers. */
let asked: string[] = [];
let reached: string[] = [];
let servers: Server[] = [];
let from = "";
let to = "";
/** The answer of the configured address; by default a 307 whose body would have a device deleted. */
let answer: { status: number; body: string; token?: string };

const listen = (handler: Parameters<typeof createServer>[1]) =>
  new Promise<string>((done) => {
    const s = createServer(handler!).listen(0, "127.0.0.1", () => done(`http://127.0.0.1:${(s.address() as AddressInfo).port}`));
    servers.push(s);
  });

beforeEach(async () => {
  asked = [];
  reached = [];
  answer = { status: 307, body: JSON.stringify({ reason: "Unregistered", error: { status: "NOT_FOUND", details: [{ errorCode: "UNREGISTERED" }] } }) };
  to = await listen((req, res) => {
    reached.push(`${req.method} ${req.url}`);
    req.resume().on("end", () => res.end(JSON.stringify({ name: "n", access_token: "elsewhere", data: [{ status: "ok", id: "x" }] })));
  });
  from = await listen((req, res) => {
    asked.push(`${req.method} ${req.url}`);
    req.resume().on("end", () => {
      if (req.url === "/token" && answer.token) return res.end(JSON.stringify({ access_token: answer.token, expires_in: 3600 }));
      res.writeHead(answer.status, { location: `${to}${req.url}?secret=1` }).end(answer.body);
    });
  });
});
afterEach(async () => {
  clearApnsTokenCache();
  clearFcmTokenCache();
  await Promise.all(servers.map((s) => new Promise((done) => (s.closeAllConnections(), s.close(done)))));
  servers = [];
});

/** An app's `fetch` that follows whatever it is asked. */
const following = ((u: string, init?: RequestInit) => fetch(u, { ...init, redirect: "follow" })) as typeof fetch;
const quick = { sleep: async () => {}, retryDelayMs: 1 };
const device = hexToken("ok", 1);
const android = `a:APA91b${"x".repeat(140)}`;
const expoToken = "ExponentPushToken[a]";

/** Each sender: what it asks, and its answer to a message. */
const senders: Array<[name: string, of: string, one: (o: { fetch?: typeof fetch; limiter?: ReturnType<typeof createPushLimiter> }) => Promise<PushTicket[]>, asks: () => string[]]> = [
  [
    "APNs",
    "APNs",
    async (o) => {
      const k = await apnsKey();
      const opts: ApnsOptions = { keyId: k.keyId, teamId: k.teamId, key: k.pem, topic: "dev.ember.mail", productionUrl: from, sandboxUrl: from, ...quick, ...o };
      return sendApns([{ to: device, body: "x" }], opts);
    },
    () => [`POST /3/device/${device}`],
  ],
  [
    "FCM",
    "Google",
    async (o) => {
      answer.token = "ours";
      const sa = await serviceAccount("mail-prod");
      const opts: FcmOptions = { serviceAccount: sa.text, tokenUrl: `${from}/token`, sendUrl: `${from}/send`, ...quick, ...o };
      return sendFcm([{ to: android, body: "x" }], opts);
    },
    () => ["POST /token", "POST /send"],
  ],
  ["Expo", "Expo", async (o) => (await sendPush([expoToken], { body: "x" }, { sendUrl: `${from}/send`, accessToken: "t", ...quick, ...o })).tickets, () => ["POST /send"]],
];

describe.each(senders)("%s", (name, of, send, asks) => {
  it.each([301, 302, 303, 307, 308])("%i: a failed send that says so, asked once", async (status) => {
    answer.status = status;
    const [t] = await send({});
    expect(t).toMatchObject({ status: "error", error: "RequestFailed" });
    const { message } = t as { message: string };
    expect(message).toContain(`HTTP ${status}: a redirect to ${to}, not an answer of ${of}`);
    expect(message).not.toMatch(/secret|send|device|unreachable|request failed/);
    if (name !== "Expo") expect(t).toMatchObject({ httpStatus: status });
    expect(t).not.toHaveProperty("reason");
    expect(asked).toEqual(asks());
    expect(reached).toEqual([]);
  });

  it("followed all the same by a custom fetch: no answer of the provider's either", async () => {
    const [t] = await send({ fetch: following });
    expect(t).toMatchObject({ status: "error", error: "RequestFailed", message: expect.stringContaining(`a redirect, not an answer of ${of}`) });
    // (The status is the other address's.)
    expect(t).not.toHaveProperty("httpStatus");
    expect((t as { message: string }).message).not.toContain("HTTP");
    expect(asked).toEqual(asks());
  });

  it("asks with `redirect: \"manual\"`, and gives its slot back", async () => {
    const seen: unknown[] = [];
    const limiter = createPushLimiter(1);
    const spy = ((u: string, init?: RequestInit) => (seen.push(init?.redirect), fetch(u, init))) as typeof fetch;
    for (let i = 0; i < 3; i++) await send({ fetch: spy, limiter });
    expect(new Set(seen)).toEqual(new Set(["manual"]));
    expect(asked.filter((a) => a !== "POST /token")).toHaveLength(3);
  });
});

describe("FCM's token exchange", () => {
  const exchange = async (o: Partial<FcmOptions> = {}): Promise<FcmOptions> => ({ serviceAccount: (await serviceAccount("mail-prod")).text, tokenUrl: `${from}/token`, sendUrl: `${from}/send`, ...quick, ...o });

  it.each<[string, typeof fetch | undefined, () => string]>([
    ["the platform's fetch", undefined, () => `Google token endpoint: HTTP 307: a redirect to ${to}, not an answer of Google`],
    ["a fetch that follows", following, () => "Google token endpoint: a redirect, not an answer of Google"],
  ])("%s: the send fails, and not for its key", async (_, custom, message) => {
    const o = await exchange(custom && { fetch: custom });
    expect(await sendFcm([{ to: android, body: "x" }], o)).toEqual([{ token: android, status: "error", error: "RequestFailed", message: message() }]);
    expect(asked).toEqual(["POST /token"]);
    // Alone, and nothing of the other answer was kept as a token.
    await expect(fcmAccessToken(o)).rejects.toThrow(message());
    answer.token = "ours";
    expect(await fcmAccessToken(o)).toBe("ours");
  });
});

it("Expo's receipts: asked once, and they stay pending", async () => {
  const tickets: PushTicket[] = [{ token: expoToken, status: "ok", id: "r1" }];
  answer.body = JSON.stringify({ data: { r1: { status: "error", details: { error: "DeviceNotRegistered" } } } });
  expect(await checkPushReceipts(tickets, { receiptsUrl: `${from}/receipts`, ...quick })).toEqual({ receipts: [], pending: [{ token: expoToken, id: "r1" }], unregisteredTokens: [] });
  expect(asked).toEqual(["POST /receipts"]);
  expect(reached).toEqual([]);
});

it("a platform's fetch that knows no `redirect`: the address that answered tells; an app's may have one of its own", async () => {
  const elsewhere = (async () => Object.defineProperty(Response.json({ data: [{ status: "ok", id: "x" }] }), "url", { value: `${to}/send` })) as typeof fetch;
  const o = { sendUrl: `${from}/send`, ...quick };
  vi.stubGlobal("fetch", elsewhere);
  try {
    expect((await sendPush([expoToken], { body: "x" }, o)).tickets).toMatchObject([{ status: "error", error: "RequestFailed", message: "a redirect, not an answer of Expo" }]);
  } finally {
    vi.unstubAllGlobals();
  }
  expect((await sendPush([expoToken], { body: "x" }, { ...o, fetch: elsewhere })).tickets).toMatchObject([{ status: "ok", id: "x" }]);
});
