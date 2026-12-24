// The app's server against Ember's real Worker: a page is rendered as its visitor, and nobody else ever gets it.
import { existsSync } from "node:fs";
import { chromium, type Browser, type Page } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { EmberClient, mutateOverHttp } from "@freecorps/ember-client";
import { api } from "../ember/_generated/api";
import { startApp, type App } from "./app.ts";

const executable = (() => {
  try {
    return chromium.executablePath();
  } catch {
    return "";
  }
})();
const hasBrowser = !!executable && existsSync(executable);
if (!hasBrowser && process.env.EMBER_REQUIRE_BROWSER === "1") throw new Error("EMBER_REQUIRE_BROWSER is set but playwright-core finds no Chromium; run `npx playwright-core install chromium`");


let app: App;
beforeAll(async () => void (app = await startApp()));
afterAll(() => app?.stop());

/** A visitor: the cookies, and requests to the web app only. */
function visitor() {
  const jar = new Map<string, string>();
  const send = async (path: string, body?: unknown) => {
    const headers = new Headers({ origin: app.web, ...(jar.size ? { cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; ") } : {}), ...(body === undefined ? {} : { "content-type": "application/json" }) });
    const answer = await app.fetch(new Request(`${app.web}${path}`, { method: body === undefined ? "GET" : "POST", headers, body: body === undefined ? null : JSON.stringify(body) }));
    for (const line of answer.headers.getSetCookie()) {
      const [, name, value] = /^([^=]+)=([^;]*)/.exec(line)!;
      if (value) jar.set(name!, value);
      else jar.delete(name!);
    }
    return answer;
  };
  return { jar, send };
}
const TOKEN = /eyJ[\w-]+\.[\w-]+\.[\w-]+/g;
const tokensOf = (html: string) => [...new Set(html.match(TOKEN) ?? [])];
const subject = (token: string) => (JSON.parse(atob(token.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/"))) as { sub: string }).sub;
let n = 0;
async function signedUp(name = "Ana") {
  const { send, jar } = visitor();
  const answer = await send("/api/auth/sign-up/email", { email: `v${++n}@start.test`, password: "correct horse", name });
  expect(answer.status).toBe(200);
  const { user } = (await answer.json()) as { user: { id: string } };
  const token = tokensOf(await (await send("/")).text())[0]!;
  const note = `note of ${user.id}`;
  await mutateOverHttp(new EmberClient({ url: app.ember, WebSocket: null, auth: () => token }), api.notes.add, { text: note });
  return { send, jar, id: user.id, note };
}
const cacheOf = (r: Response) => [r.headers.get("cache-control"), r.headers.get("cdn-cache-control"), r.headers.get("cloudflare-cdn-cache-control"), r.headers.get("netlify-cdn-cache-control")];
const NOBODYS = ["private, no-store", "no-store", "no-store", "no-store"];

describe("a page rendered on the server", () => {
  it("has its visitor's data and token, and no other's, with many at once", async () => {
    const all = await Promise.all([signedUp(), signedUp("</script><script>alert(1)</script>"), signedUp()]);
    const pages = await Promise.all(all.flatMap((v) => [v, v]).map(async (v) => ({ v, answer: await v.send("/notes") })));
    for (const { v, answer } of pages) {
      const html = await answer.text();
      expect([answer.status, cacheOf(answer)]).toEqual([200, NOBODYS]);
      expect(tokensOf(html).map(subject)).toEqual([v.id]);
      for (const other of all) expect(html.includes(other.note)).toBe(other === v);
      expect(html).not.toContain("<script>alert(1)");
    }
  });

  it("sends a visitor who is not signed in, or not any more, to the first page", async () => {
    const { send } = visitor();
    const answer = await send("/notes");
    expect([answer.status, answer.headers.get("location")]).toEqual([307, "/"]);
    const v = await signedUp();
    const before = new Map(v.jar);
    await v.send("/api/auth/sign-out", {});
    for (const [k, value] of before) v.jar.set(k, value);
    expect((await v.send("/notes")).status).toBe(307);
  });
});

it("a server function runs for the app's own pages, and not for another site with the visitor's cookie", async () => {
  const v = await signedUp();
  const url = /id="url">([^<]+)</.exec(await (await v.send("/act")).text())![1]!;
  const acted = () => (globalThis as { acted?: number }).acted ?? 0;
  const post = async (origin: string, site: string | null) => {
    const headers = { origin, "content-type": "application/x-www-form-urlencoded", cookie: [...v.jar].map(([k, x]) => `${k}=${x}`).join("; "), ...(site && { "sec-fetch-site": site }) };
    return (await app.fetch(new Request(new URL(url, app.web), { method: "POST", headers, body: "" }))).status;
  };
  expect([await post("https://evil.example", "cross-site"), await post("https://evil.example", null), acted()]).toEqual([403, 403, 0]);
  await post(app.web, "same-origin");
  expect(acted()).toBe(1);
});

describe("a route that wants its pages cached", () => {
  it.each(["/cached", "/cached?late=true"])("%s: not with a visitor's token in it, by any header; as it says without", async (path) => {
    const v = await signedUp();
    const mine = await v.send(path);
    const html = await mine.text();
    expect([html.includes("Everybody"), tokensOf(html).length, cacheOf(mine)]).toEqual([true, 1, NOBODYS]);
    const theirs = await visitor().send(path);
    expect([tokensOf(await theirs.text()), cacheOf(theirs)]).toEqual([[], ["public, max-age=60, s-maxage=3600", "max-age=3600", null, "max-age=3600"]]);
  });

  it("a token asked for once the page is on its way is one warning in production", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const v = await signedUp();
    const answer = await v.send("/late");
    expect(await answer.text()).toContain("got one");
    expect(warn.mock.calls.filter(([m]) => String(m).includes("after the page's headers were sent")).length).toBe(1);
    warn.mockRestore();
  });
});

// Skipped without a Playwright browser, unless EMBER_REQUIRE_BROWSER=1 (CI).
describe.skipIf(!hasBrowser)("the app in Chromium", () => {
  let browser: Browser;
  beforeAll(async () => void (browser = await chromium.launch({ headless: true })));
  afterAll(() => browser?.close());

  /** What the page asked for, and what came over its sockets. */
  function watch(page: Page) {
    const seen = { http: [] as string[], frames: [] as string[], sent: [] as string[], errors: [] as string[], private: [] as [string, string | null][] };
    page.on("request", (r) => {
      const { pathname } = new URL(r.url());
      if (!pathname.startsWith("/assets/")) seen.http.push(`${r.method()} ${pathname.replace(/^\/_serverFn\/.*/, "/_serverFn")}`);
    });
    page.on("response", (r) => {
      if (r.url().includes("/_serverFn/")) seen.private.push([r.status() === 200 ? "ok" : String(r.status()), r.headers()["cache-control"] ?? null]);
    });
    page.on("websocket", (ws) => {
      ws.on("framereceived", ({ payload }) => void seen.frames.push(String(payload)));
      ws.on("framesent", ({ payload }) => void seen.sent.push(String(payload)));
    });
    page.on("pageerror", (e) => void seen.errors.push(String(e)));
    page.on("console", (m) => void (m.type() === "error" && seen.errors.push(m.text())));
    return seen;
  }

  it("a page rendered as its visitor hydrates without a second download, stays live, and signs out", async () => {
    const page = await (await browser.newContext()).newPage();
    page.setDefaultTimeout(10_000);
    await page.goto(app.web);
    // Hydrated: until then a submit would be the browser's own.
    await page.waitForLoadState("networkidle");
    await page.fill("[name=email]", "ana@start.test");
    await page.fill("[name=password]", "correct horse");
    await page.check("[name=new]");
    await page.click("[type=submit]");
    await page.waitForURL("**/notes");
    await page.waitForLoadState("networkidle");
    await page.fill("[name=text]", "first note");
    await page.click("[type=submit]");
    await page.getByText("first note").waitFor();

    // The page again, from the server: the note is in its HTML.
    const seen = watch(page);
    const answer = await page.reload();
    expect(await answer!.text()).toContain("first note");
    await expect.poll(() => seen.frames.some((f) => f.includes("unchanged")), { timeout: 10_000 }).toBe(true);
    await page.waitForLoadState("networkidle");
    // One socket as the page's visitor, no query over HTTP, no token asked for, and the value not sent again.
    expect(seen.http).toEqual(["GET /notes", "GET /api/auth/get-session"]);
    expect(seen.frames.filter((f) => f.includes("first note"))).toEqual([]);
    expect(seen.errors).toEqual([]);
    expect(await page.locator("li").allTextContents()).toEqual(["first note"]);

    // Live.
    await page.fill("[name=text]", "second note");
    await page.click("[type=submit]");
    await page.getByText("second note").waitFor();
    expect(await page.locator("li").allTextContents()).toEqual(["first note", "second note"]);

    await page.getByRole("button", { name: "Sign out" }).click();
    await page.waitForURL(`${app.web}/`);
    await page.goto(`${app.web}/notes`);
    expect(new URL(page.url()).pathname).toBe("/");
    expect(await page.content()).not.toContain("first note");

    // Moving in the browser asks the server function for the token: its answer is as private as a page.
    await page.waitForLoadState("networkidle");
    await page.fill("[name=email]", "ana@start.test");
    await page.fill("[name=password]", "correct horse");
    await page.click("[type=submit]");
    await page.waitForURL("**/notes");
    await page.goto(app.web);
    seen.private.length = 0;
    await page.getByRole("link", { name: "Your notes" }).click();
    await page.getByText("second note").waitFor();
    expect(seen.private).toEqual([["ok", "private, no-store"]]);

    // A sign-out without a reload: nothing of the visitor stays on the page, nor in TanStack's cache.
    await page.goto(`${app.web}/stays`);
    await page.getByText("second note").waitFor();
    await page.waitForLoadState("networkidle");
    await page.getByRole("button", { name: "Sign out" }).click();
    await expect.poll(() => page.locator("li").count()).toBe(0);
    await page.getByRole("button", { name: "Look" }).click();
    expect(await page.locator("output").textContent()).toBe("[null]");
    expect(seen.errors).toEqual([]);
  });
});
