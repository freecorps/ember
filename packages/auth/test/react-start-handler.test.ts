/** The web app's `/api/auth/*` of `@freecorps/ember-auth/react-start`: what goes through to Ember, and what comes back. */
import { describe, expect, it } from "vitest";
import { emberAuthReactStart } from "../src/react-start.ts";
import { rnd, worker } from "./helpers.ts";
import { APP, Browser, EMBER, inPage, PASSWORD, signedUp, sql, start } from "./react-start-helpers.ts";
import { takeMail } from "./auth.config.ts";

const echo = () => start({ answer: () => new Response("ok") });
const get = (path: string, init?: RequestInit) => new Request(`${APP}${path}`, init);

describe("the path", () => {
  it("under basePath goes to Ember as it is, query included", async () => {
    const app = echo();
    for (const path of ["/api/auth", "/api/auth/ok", "/api/auth/callback/google?code=a%2Fb&state=https://evil.example//x", "/api/auth/a%20b", "/x/../api/auth/ok", "/api\\auth/ok"]) await app.handler(get(path));
    expect(app.sent.map((r) => r.url.slice(EMBER.length))).toEqual(["/api/auth", "/api/auth/ok", "/api/auth/callback/google?code=a%2Fb&state=https://evil.example//x", "/api/auth/a%20b", "/api/auth/ok", "/api/auth/ok"]);
  });

  it("anywhere else is a 404, and nothing is sent", async () => {
    const app = echo();
    const paths = ["/", "/api/authx", "/api/authx/ok", "/api/AUTH/ok", "/_ember/admin", "/api/auth/../x", "/api/auth/%2e%2e/x", "/api/auth/.%2E/x", "/api/auth/..\\x", "/api/auth/..%2fx", "/api/auth/%2e%2e%2fx", "/api/auth/..%5cx", "/api/auth/a%2Fb", "/api/auth/a%5Cb", "/api/auth//evil.example", "/api/auth/a//b", "//evil.example/api/auth", "//evil.example//api/auth/ok", "/https://evil.example/api/auth/ok", "/api/auth%2fok"];
    for (const path of paths) expect([path, (await app.handler(get(path))).status]).toEqual([path, 404]);
    expect(app.sent).toEqual([]);
  });

  it("another host, as an absolute URL in the request line gives it, still goes to Ember's", async () => {
    const app = echo();
    for (const url of ["https://evil.example/api/auth/ok", "http://user:pass@evil.example:81/api/auth/ok#x"]) await app.handler(new Request(url));
    expect(app.sent.map((r) => r.url)).toEqual([`${EMBER}/api/auth/ok`, `${EMBER}/api/auth/ok`]);
  });

  it("basePath as the app writes it", async () => {
    for (const basePath of ["/auth", "auth/", "/auth/"]) {
      const app = start({ basePath, answer: () => new Response("ok") });
      expect([(await app.handler(get("/auth/ok"))).status, (await app.handler(get("/api/auth/ok"))).status, app.sent[0]?.url]).toEqual([200, 404, `${EMBER}/auth/ok`]);
    }
  });

  it("basePath is a path, as the URL parser reads it", () => {
    for (const basePath of ["/", "//", "/a?x=1", "/a#x", "/a/%2e%2e", "/a/../b", "/a/./b", "/a//b", "/a\\b", "/a%2fb", "/a b", "https://a.test/x", "\t/a"]) expect(() => emberAuthReactStart({ url: EMBER, basePath }), basePath).toThrow("`basePath` is a path");
    for (const basePath of ["", "/a/b-c_d.e", "/a%20b"]) expect(() => emberAuthReactStart({ url: EMBER, basePath })).not.toThrow();
  });

  it("the address of Ember is one, with no path", () => {
    for (const url of ["", "https://a.test/api", "https://u:p@a.test", "ftp://a.test", "https://a.test?x"]) expect(() => emberAuthReactStart({ url })).toThrow(/url/i);
    expect(() => emberAuthReactStart({ url: "https://a.test/" })).not.toThrow();
  });
});

describe("the headers", () => {
  const forged = { "cf-connecting-ip": "6.6.6.6", "x-real-ip": "6.6.6.6", "x-forwarded-for": "6.6.6.6", "x-forwarded-host": "evil.example", "x-forwarded-proto": "http", forwarded: "for=6.6.6.6", "true-client-ip": "6.6.6.6", "x-client-ip": "6.6.6.6", "cf-ray": "x", "cdn-loop": "x" };

  it("the visitor's address goes on only when the edge wrote it, and only to the app's own fetch", async () => {
    const app = echo();
    await app.handler(get("/api/auth/ok", { headers: forged }));
    await app.handler(get("/api/auth/ok", { headers: forged, cf: { colo: "LIS" } } as RequestInit));
    for (const cf of [undefined, { colo: "LIS" }]) await inPage(new Request(APP, { headers: { ...forged, cookie: "a=b" }, ...(cf && { cf }) } as RequestInit), app.getToken).catch(() => undefined);
    expect(app.sent.map((r) => [...r.headers].filter(([k]) => k in forged))).toEqual([[], [["cf-connecting-ip", "6.6.6.6"]], [], [["cf-connecting-ip", "6.6.6.6"]]]);
  });

  it("over the internet it is not sent at all", async () => {
    const sent: Request[] = [];
    const real = globalThis.fetch;
    globalThis.fetch = (async (r: Request) => (sent.push(r), new Response("ok"))) as typeof fetch;
    try {
      await emberAuthReactStart({ url: EMBER }).handler(get("/api/auth/ok", { headers: forged, cf: { colo: "LIS" } } as RequestInit));
    } finally {
      globalThis.fetch = real;
    }
    expect(sent.map((r) => [...r.headers.keys()])).toEqual([["accept-encoding"]]);
  });

  it("it is the address of the session, and of its rate limit", async () => {
    const browser = new Browser(start());
    const email = `${rnd()}@start.test`;
    await browser.req("/api/auth/sign-up/email", { body: { email, password: PASSWORD, name: "A" }, headers: { "cf-connecting-ip": "203.0.113.7" }, cf: { colo: "LIS" } });
    expect(await sql(`SELECT s."ipAddress" AS ip FROM "session" s JOIN "user" u ON u.id = s."userId" WHERE u.email = ?`, email)).toEqual([{ ip: "203.0.113.7" }]);
  });

  it("those of one hop stay on it, in both directions", async () => {
    const app = start({ answer: () => new Response("ok", { headers: { connection: "x-hop", "x-hop": "1", "keep-alive": "timeout=5", "x-kept": "1" } }) });
    const answer = await app.handler(get("/api/auth/ok", { headers: { connection: "x-mine, bad name", "x-mine": "1", te: "trailers", "x-kept": "1", "proxy-authorization": "x" } }));
    expect([...app.sent[0]!.headers.keys()]).toEqual(["accept-encoding", "x-kept"]);
    expect([...answer.headers.keys()]).toEqual(["cache-control", "content-type", "x-kept"]);
  });
});

describe("the message", () => {
  it("a body goes on as it comes, before its end is there", async () => {
    const seen: string[] = [];
    let more!: (chunk: string | null) => void;
    const body = new ReadableStream<Uint8Array>({ start: (c) => void (more = (chunk) => (chunk === null ? c.close() : c.enqueue(new TextEncoder().encode(chunk)))) });
    let first!: () => void;
    const arrived = new Promise<void>((r) => (first = r));
    const app = emberAuthReactStart({
      url: EMBER,
      fetch: async (request) => {
        const reader = request.body!.pipeThrough(new TextDecoderStream()).getReader();
        for (let r = await reader.read(); !r.done; r = await reader.read()) {
          seen.push(r.value);
          first();
        }
        return new Response("done");
      },
    });
    const answer = app.handler(get("/api/auth/x", { method: "POST", body, duplex: "half" } as RequestInit));
    more("one");
    await arrived;
    expect(seen).toEqual(["one"]);
    more("two");
    more(null);
    expect([await (await answer).text(), seen]).toEqual(["done", ["one", "two"]]);
  });

  it("an answer goes back as it comes", async () => {
    let more!: ReadableStreamDefaultController<Uint8Array>;
    const app = start({ answer: () => new Response(new ReadableStream<Uint8Array>({ start: (c) => void (more = c) })) });
    const reader = (await app.handler(get("/api/auth/x"))).body!.getReader();
    more.enqueue(new Uint8Array([1]));
    expect([...(await reader.read()).value!]).toEqual([1]);
    more.close();
    expect((await reader.read()).done).toBe(true);
  });

  it("every method, status and redirect as Ember has it", async () => {
    const app = start({ answer: (r) => (r.method === "GET" ? new Response(null, { status: 302, headers: { location: "https://accounts.example/x" } }) : new Response(null, { status: 204, headers: { "x-method": r.method } })) });
    for (const method of ["HEAD", "OPTIONS", "DELETE", "PUT"]) {
      const answer = await app.handler(get("/api/auth/x", { method }));
      expect([answer.status, answer.headers.get("x-method"), answer.body]).toEqual([204, method, null]);
    }
    const answer = await app.handler(get("/api/auth/x"));
    expect([answer.status, answer.headers.get("location"), app.sent.every((r) => r.redirect === "manual")]).toEqual([302, "https://accounts.example/x", true]);
  });

  // (An encoded answer needs a real `fetch`: test/node/react-start.test.ts.)
  it("the length is left to who sends the answer, and its cache header is Ember's", async () => {
    const app = start({ answer: () => new Response("plain", { headers: { "content-length": "999", "cache-control": "max-age=60" } }) });
    const real = await app.handler(get("/api/auth/x"));
    expect([await real.text(), real.headers.get("content-length"), real.headers.get("cache-control")]).toEqual(["plain", null, "max-age=60"]);
  });

  it("a visitor who leaves ends the call to Ember", async () => {
    const visitor = new AbortController();
    let seen!: AbortSignal;
    const app = start({ fetch: (r) => ((seen = r.signal), new Promise((_, no) => r.signal.addEventListener("abort", () => no(new Error("gone"))))) });
    const answer = app.handler(get("/api/auth/x", { signal: visitor.signal }));
    await new Promise((r) => setTimeout(r, 5));
    visitor.abort();
    expect([(await answer).status, seen.aborted]).toEqual([502, true]);
  });

  it("Ember out of reach is a 502 that says nothing of the request", async () => {
    const app = start({ answer: () => Promise.reject(new Error("connect to https://ember.internal/?token=s3cret")) });
    const answer = await app.handler(get("/api/auth/x?token=s3cret"));
    expect([answer.status, answer.headers.get("cache-control"), await answer.json()]).toEqual([502, "no-store", { code: "AUTH_UNAVAILABLE", message: "The auth server did not answer" }]);
  });
});

describe("Better Auth through it", () => {
  it("sign-up, sign-out and sign-in set and clear every cookie", async () => {
    const { app, browser, email } = await signedUp();
    expect([...browser.jar.keys()].sort()).toEqual(["acme.session_data", "acme.session_token"]);
    const direct = await worker.fetch(`${APP}/api/auth/sign-in/email`, { method: "POST", headers: { origin: APP, "content-type": "application/json" }, body: JSON.stringify({ email, password: PASSWORD }) });
    const names = (r: Response) => r.headers.getSetCookie().map((c) => c.replace(/=[^;]*/, "=")).sort();
    const out = await browser.req("/api/auth/sign-out", { body: {} });
    expect(out.headers.getSetCookie().length).toBeGreaterThan(1);
    expect(browser.jar.size).toBe(0);
    expect((await inPage(browser.page(), app.getToken)).value).toBeUndefined();
    expect(names(await browser.req("/api/auth/sign-in/email", { body: { email, password: PASSWORD } }))).toEqual(names(direct));
    expect((await inPage(browser.page(), app.getToken)).value).toBeDefined();
  });

  it("a link of a mail signs in with a redirect that has its cookies", async () => {
    const browser = new Browser(start());
    const email = `${rnd()}@start.test`;
    await browser.req("/api/auth/sign-in/magic-link", { body: { email, callbackURL: "/" } });
    const answer = await browser.req(`/api/auth/magic-link/verify?token=${takeMail("magic-link", email).token}&callbackURL=/`);
    expect([answer.status, new URL(answer.headers.get("location")!, APP).pathname, browser.jar.has("acme.session_token")]).toEqual([302, "/", true]);
  });

  it("another site's POST with the visitor's cookie is refused, as without the proxy", async () => {
    const { browser } = await signedUp();
    for (const headers of [{ origin: "https://evil.example" }, { origin: "null", "sec-fetch-site": "cross-site" }]) {
      const answer = await browser.req("/api/auth/update-user", { body: { name: "taken" }, headers });
      expect(answer.status).toBe(403);
    }
    expect((await browser.req("/api/auth/update-user", { body: { name: "mine" } })).status).toBe(200);
  });
});
