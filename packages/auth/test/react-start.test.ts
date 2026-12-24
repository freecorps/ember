/**
 * `@freecorps/ember-auth/react-start` over the real Auth DO: what the web app's server sends, takes and hides. The
 * framework's own part (a page, its cache headers) is in examples/tanstack-start.
 */
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { APP, EMBER, failure, inPage, signedUp, sql, start } from "./react-start-helpers.ts";
import { auth } from "./worker.ts";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("getToken", () => {
  it("gives the token of the session in the page's cookie", async () => {
    const { app, browser, userId } = await signedUp();
    const { value } = await inPage(browser.page(), app.getToken);
    expect(value).toMatch(/^[\w-]+\.[\w-]+\.[\w-]+$/);
    expect((await auth.verify(value!, env as never))?.subject).toBe(userId);
  });

  it("sends the cookie and a bearer, and nothing else of the page's request", async () => {
    const { app, browser } = await signedUp();
    await inPage(browser.page({ "user-agent": "x", referer: `${APP}/secret`, "x-forwarded-for": "1.2.3.4", authorization: "Basic c3RhZ2luZw==" }), app.getToken);
    await inPage(new Request(`${APP}/`, { headers: { authorization: "Bearer nobody" } }), app.getToken);
    expect(app.sent.map((r) => [r.method, r.url, [...r.headers.keys()].sort()])).toEqual([
      ["GET", `${EMBER}/api/auth/token?disableRefresh=true`, ["accept", "cookie"]],
      ["GET", `${EMBER}/api/auth/token?disableRefresh=true`, ["accept", "authorization"]],
    ]);
  });

  it("asks nothing for a visitor without a cookie", async () => {
    const app = start();
    const { value, headers } = await inPage(new Request(`${APP}/`, { headers: { authorization: "Basic c3RhZ2luZw==" } }), app.getToken);
    expect([value, app.sent.length, headers.get("cache-control")]).toEqual([undefined, 0, null]);
  });

  it("asks once for one page, and never gives a visitor the token of another whose page is rendered at the same time", async () => {
    const app = start();
    const visitors = [await signedUp(app), await signedUp(app), await signedUp(app)];
    app.sent.length = 0;
    const pages = await Promise.all(visitors.map(({ browser }) => inPage(browser.page(), () => Promise.all([app.getToken(), Promise.resolve().then(app.getToken), app.getToken()]))));
    expect(app.sent.length).toBe(3);
    for (const [i, { value }] of pages.entries()) {
      expect(new Set(value).size).toBe(1);
      expect((await auth.verify(value[0]!, env as never))?.subject).toBe(visitors[i]!.userId);
    }
    // The same visitor's next page asks again.
    await inPage(visitors[0]!.browser.page(), app.getToken);
    expect(app.sent.length).toBe(4);
  });

  it("two backends of one app do not share a page's token", async () => {
    const [a, b] = [start({ answer: () => Response.json({ token: "a.a.a" }) }), start({ answer: () => Response.json({ token: "b.b.b" }) })];
    const { value } = await inPage(new Request(APP, { headers: { cookie: "x=1" } }), () => Promise.all([a.getToken(), b.getToken()]));
    expect(value).toEqual(["a.a.a", "b.b.b"]);
  });

  it("nobody is signed in once the session has ended", async () => {
    const { app, browser } = await signedUp();
    const page = browser.page();
    await browser.req("/api/auth/sign-out", { body: {} });
    const { value, headers } = await inPage(page, app.getToken);
    expect([value, headers.get("cache-control")]).toEqual([undefined, null]);
  });

  it("a redirect is not followed, with the visitor's cookie", async () => {
    const app = start({ answer: () => Response.json({ token: "a.b.c" }) });
    await inPage(new Request(APP, { headers: { cookie: "x=1" } }), app.getToken);
    expect(app.sent.map((r) => r.redirect)).toEqual(["manual"]);
  });

  it("an Ember that does not answer ends the wait, by a limit of time or because the visitor left", async () => {
    let limit!: AbortController;
    const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation(() => (limit = new AbortController()).signal);
    const seen: AbortSignal[] = [];
    // (One that hangs whatever the signal says; and one whose body does.)
    const hangs = [() => new Promise<Response>(() => {}), () => new Response(new ReadableStream())];
    for (const [i, answer] of [...hangs, ...hangs].entries()) {
      const visitor = new AbortController();
      const app = start({ fetch: async (r) => (seen.push(r.signal), answer()) });
      const wait = failure(inPage(new Request(APP, { headers: { cookie: "x=1" }, signal: visitor.signal }), app.getToken));
      await new Promise((r) => setTimeout(r, 5));
      if (i < 2) visitor.abort();
      else limit.abort();
      expect((await wait).message).toContain(i < 2 ? "no answer from /api/auth/token" : "/api/auth/token did not answer within 10 s");
      expect(seen.at(-1)!.aborted).toBe(true);
    }
    expect(timeout.mock.calls[0]).toEqual([10_000]);
  });

  it("a visitor who had left before the call waits for nothing", async () => {
    const app = start({ fetch: () => new Promise<Response>(() => {}) });
    const wait = failure(inPage(new Request(APP, { headers: { cookie: "x=1" }, signal: AbortSignal.abort() }), app.getToken));
    const late = new Promise<Error>((r) => setTimeout(r, 1_000, new Error("still waiting")));
    expect((await Promise.race([wait, late])).message).toContain("no answer from /api/auth/token");
  });

  it("an answer that says nothing of the session is an error, with no secret in it", async () => {
    const cookie = "acme.session_token=s3cret";
    const answers: [string, () => Response | Promise<Response>][] = [
      ["answered 500", () => new Response("s3cret", { status: 500 })],
      ["answered 302", () => Response.redirect("https://elsewhere.test/?s3cret", 302)],
      ["answered 429", () => new Response(null, { status: 429 })],
      ["no answer", () => Promise.reject(new Error("connect s3cret"))],
      ["gave no token", () => new Response("<s3cret>")],
      ["gave no token", () => Response.json({ token: "a.b.c</script><script>s3cret" })],
      ["gave no token", () => Response.json({ token: "a.b.c\n" })],
      ["gave no token", () => Response.json({ token: 3 })],
    ];
    for (const [says, answer] of answers) {
      const e = await failure(inPage(new Request(APP, { headers: { cookie } }), start({ answer }).getToken));
      expect(e.message).toContain(says);
      expect(`${e.message}${e.stack}${String(e.cause)}`).not.toContain("s3cret");
    }
  });
});

/** What a page with a token leaves with. */
const NOBODYS = { "cache-control": "private, no-store", "cdn-cache-control": "no-store", "cloudflare-cdn-cache-control": "no-store", "netlify-cdn-cache-control": "no-store", "surrogate-control": "no-store", "vercel-cdn-cache-control": "no-store", "x-accel-expires": "0" };

describe("the page that a token was given to is nobody else's", () => {
  const app = () => start({ answer: () => Response.json({ token: "a.b.c" }) });
  const page = () => new Request(APP, { headers: { cookie: "x=1" } });
  const set = async (value: string) => (await import("@tanstack/react-start/server")).setResponseHeader("cache-control", value);

  it("whatever is set before or after the token", async () => {
    const { headers } = await inPage(page(), async () => {
      await set("public, s-maxage=60");
      await app().getToken();
      await set("public, s-maxage=3600");
    });
    expect(Object.fromEntries(headers)).toEqual(NOBODYS);
  });

  it("nor by a header that one CDN reads before the others", async () => {
    const { setResponseHeader } = await import("@tanstack/react-start/server");
    const { headers } = await inPage(page(), async () => {
      await app().getToken();
      for (const name of ["Netlify-CDN-Cache-Control", "Vercel-CDN-Cache-Control", "Surrogate-Control", "CDN-Cache-Control", "Cloudflare-CDN-Cache-Control"]) setResponseHeader(name as "cache-control", "public, max-age=3600");
      setResponseHeader("X-Accel-Expires" as "cache-control", "3600");
    });
    expect(Object.fromEntries(headers)).toEqual(NOBODYS);
  });

  it("also when a middleware before it handed on another request", async () => {
    const at = page();
    const { headers } = await inPage(at, async () => void (await app().getToken(), await set("public")), true, new Request(at));
    expect(headers.get("cache-control")).toBe("private, no-store");
  });

  it("also when the page fails after it", async () => {
    const { headers } = await inPage(page(), async () => {
      await app().getToken();
      await set("public");
      throw new Error("the page");
    }).catch((e: unknown) => ({ headers: (e as { headers: Headers }).headers }));
    expect(headers.get("cache-control")).toBe("private, no-store");
  });

  it("a page without a token keeps the app's own header", async () => {
    const { headers } = await inPage(new Request(APP), async () => {
      await app().getToken();
      await set("public, s-maxage=60");
    });
    expect(Object.fromEntries(headers)).toEqual({ "cache-control": "public, s-maxage=60" });
  });

  it("a token asked for when the headers are gone: an error in development, one warning in production", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const late = async () => {
      let ask!: () => Promise<string | undefined>;
      const at = page();
      await inPage(at, async () => void (ask = app().getToken));
      return inPage(at, ask, false);
    };
    expect((await failure(late())).message).toContain("after the page's headers were sent");
    vi.stubEnv("NODE_ENV", "production");
    expect((await late()).value).toBe("a.b.c");
    await late();
    expect(warn.mock.calls.map(([m]) => String(m).slice(0, 80))).toEqual(["emberAuthReactStart: getToken() was called after the page's headers were sent, t"]);
  });

  it("without `keepTokenPrivate`: an error in development, one warning in production and the headers all the same", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const bare = () => inPage(page(), app().getToken, false);
    expect((await failure(bare())).message).toMatch(/put createMiddleware\(\)\.server\(keepTokenPrivate\) first in the list you have\. .*createCsrfMiddleware\(\{ filter: \(c\) => c\.handlerType === "serverFn" \}\)/);
    vi.stubEnv("NODE_ENV", "production");
    expect((await bare()).headers.get("cache-control")).toBe("private, no-store");
    await bare();
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("without `keepTokenPrivate`, in production: over what was set before the token, but what is set after it wins", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.stubEnv("NODE_ENV", "production");
    const before = await inPage(page(), async () => { await set("public, s-maxage=60"); await app().getToken(); }, false);
    expect(Object.fromEntries(before.headers)).toEqual(NOBODYS);
    // What the warning is about. (The CDNs' own headers still say `no-store`.)
    const after = await inPage(page(), async () => { await app().getToken(); await set("public, s-maxage=60"); }, false);
    expect(Object.fromEntries(after.headers)).toEqual({ ...NOBODYS, "cache-control": "public, s-maxage=60" });
    warn.mockRestore();
  });
});

describe("a session that only pages rendered on the server use", () => {
  const DAY = 86_400_000;
  const expiry = async (userId: string) => Date.parse((await sql<{ e: string }>(`SELECT "expiresAt" AS e FROM "session" WHERE "userId" = ?`, userId))[0]!.e);

  // Better Auth's defaults: 7 days, extended once a day.
  it("is extended by the browser's `/get-session` once a day is over, never by the page itself", async () => {
    const { app, browser, userId } = await signedUp();
    const age = async (ms: number) => {
      const end = Date.now() + 7 * DAY - ms;
      await sql(`UPDATE "session" SET "expiresAt" = ? WHERE "userId" = ?`, new Date(end).toISOString(), userId);
      return end;
    };
    // Before a day: neither.
    let end = await age(DAY - 60_000);
    await inPage(browser.page(), app.getToken);
    expect((await browser.req("/api/auth/get-session")).status).toBe(200);
    expect(await expiry(userId)).toBe(end);
    // After it: the page gives a token and leaves the session as it is, so its cookie is not lost with the answer.
    end = await age(DAY + 60_000);
    expect((await inPage(browser.page(), app.getToken)).value).toBeDefined();
    expect(await expiry(userId)).toBe(end);
    // The page's script asks for the session (`useSession`): extended, with a cookie that lasts as long.
    const before = Date.now();
    const answer = await browser.req("/api/auth/get-session");
    expect(await expiry(userId)).toBeGreaterThanOrEqual(before + 7 * DAY - 1000);
    expect(answer.headers.getSetCookie().find((c) => c.includes("session_token="))).toMatch(/max-age=604800/i);
  });
});
