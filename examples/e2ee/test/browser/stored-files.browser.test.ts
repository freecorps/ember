// Files that users stored, opened by their URL in a real browser from the app's own origin (proxy mode, as `ember dev`
// and a deployment without S3 credentials serve them): a page does not run there, and what a browser shows still shows.
import { existsSync } from "node:fs";
import { chromium, type APIRequestContext, type Browser, type BrowserContext } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { front, startRuntime, type Runtime } from "./runtime.ts";

const executable = (() => {
  try {
    return chromium.executablePath();
  } catch {
    return "";
  }
})();
const hasBrowser = !!executable && existsSync(executable);
if (!hasBrowser && process.env.EMBER_REQUIRE_BROWSER === "1") {
  throw new Error(`EMBER_REQUIRE_BROWSER is set but playwright-core finds no Chromium (${executable || "no executable path"}); run \`npx playwright-core install chromium\``);
}

const JSON_BODY = { "content-type": "application/json" };

describe.skipIf(!hasBrowser)("stored files in Chromium, by their URL", () => {
  let runtime: Runtime;
  let browser: Browser;
  let site: { origin: string; close(): void } | undefined;
  beforeAll(async () => {
    runtime = await startRuntime();
    browser = await chromium.launch({ headless: true });
  }, 180_000);
  afterAll(async () => {
    await browser?.close();
    site?.close();
    await runtime?.stop();
  }, 60_000);

  const signUp = async (ctx: BrowserContext, name: string) => {
    const r = await ctx.request.post(`${runtime.url}/api/auth/sign-up/email`, { headers: { ...JSON_BODY, origin: runtime.url }, data: { email: `${name}-${Date.now()}@example.test`, password: "correct horse battery", name } });
    expect(r.status(), await r.text()).toBe(200);
    return ((await r.json()) as { user: { id: string } }).user.id;
  };
  const token = async (rq: APIRequestContext) => ((await (await rq.get(`${runtime.url}/api/auth/token`)).json()) as { token: string }).token;

  /** A member of an organization who stores files in its shard and gets their URLs, all through the public API. */
  const uploader = async () => {
    const ctx = await browser.newContext();
    await signUp(ctx, "uploader");
    const org = (await (await ctx.request.post(`${runtime.url}/api/auth/organization/create`, { headers: { ...JSON_BODY, origin: runtime.url }, data: { name: "Files", slug: `files-${Date.now()}` } })).json()) as { id: string };
    const shard = `org:${org.id}`;
    const jwt = await token(ctx.request);
    const call = async (kind: string, fn: string, args: unknown) => {
      const r = await ctx.request.post(`${runtime.url}/api/${kind}`, { headers: { ...JSON_BODY, authorization: `Bearer ${jwt}` }, data: { fn, args, shard } });
      const b = (await r.json()) as { ok: boolean; value: never; error?: unknown };
      if (!b.ok) throw new Error(JSON.stringify(b.error));
      return b.value as Record<string, string> & string;
    };
    const store = async (body: Buffer, contentType: string) => {
      const t = await call("mutation", "docs:generateUploadUrl", { contentType, size: body.length });
      const at = (u: string) => new URL(u, runtime.url).href;
      expect((await ctx.request.put(at(t.url!), { headers: { "content-type": contentType }, data: body })).status()).toBe(200);
      expect((await ctx.request.post(at("/api/storage/confirm"), { headers: JSON_BODY, data: { shard, storageId: t.storageId, token: t.token } })).status()).toBe(200);
      return at(await call("query", "docs:fileUrl", { id: t.storageId }));
    };
    // The membership reaches the organization's shard shortly after the organization exists.
    await expect.poll(() => call("query", "docs:list", {}).then(() => "ok", String), { timeout: 15_000 }).toBe("ok");
    return store;
  };

  it("a stored page runs nothing: no script reaches the session of the user who opens it", async () => {
    const store = await uploader();
    const script = `fetch("/api/auth/token").then((r) => r.text()).then((t) => { document.documentElement.setAttribute("data-ran", t); })`;
    const urls = {
      html: await store(Buffer.from(`<!doctype html><title>x</title><script>${script}</script>`), "text/html"),
      svg: await store(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="30" height="20"><script>${script}</script></svg>`), "image/svg+xml"),
    };
    const ctx = await browser.newContext();
    const reader = await signUp(ctx, "reader");
    // The session is there for a page of this origin to use.
    expect(JSON.parse(Buffer.from((await token(ctx.request)).split(".")[1]!, "base64url").toString()).sub).toBe(reader);
    for (const [name, url] of Object.entries(urls)) {
      const page = await ctx.newPage();
      const download = page.waitForEvent("download", { timeout: 5_000 }).then(() => "download", () => "no download");
      await page.goto(url).catch(() => null);
      const ran = await page.waitForFunction(() => document.documentElement?.getAttribute("data-ran"), undefined, { timeout: 2_000 }).then((h) => h.jsonValue(), () => null);
      expect({ name, ran, download: await download }).toEqual({ name, ran: null, download: "download" });
      await page.close();
    }
    await ctx.close();
  });

  it("what a browser shows still shows: an image, an SVG in an <img>, a video with a seek, a video opened by its URL", async () => {
    const store = await uploader();
    const ctx = await browser.newContext();
    const page = await ctx.newPage();
    // A page of another origin: files are often shown by a site that is not the Worker's.
    site = await front(runtime, new Map([["/index.html", ["text/html", new TextEncoder().encode("<body>")]]]));
    await page.goto(site.origin);
    const made = await page.evaluate(async () => {
      const c = document.createElement("canvas");
      c.width = 64;
      c.height = 48;
      const x = c.getContext("2d")!;
      const png = c.toDataURL("image/png").split(",")[1]!;
      let i = 0;
      const paint = setInterval(() => ((x.fillStyle = `rgb(${(i += 9) % 255},0,0)`), x.fillRect(0, 0, 64, 48)), 40);
      const rec = new MediaRecorder(c.captureStream(25), { mimeType: "video/webm" });
      const parts: Blob[] = [];
      rec.ondataavailable = (e) => parts.push(e.data);
      const done = new Promise((r) => (rec.onstop = r));
      rec.start();
      setTimeout(() => rec.stop(), 1_500);
      await done;
      clearInterval(paint);
      return { png, webm: btoa(String.fromCharCode(...new Uint8Array(await new Blob(parts).arrayBuffer()))) };
    });
    const png = await store(Buffer.from(made.png, "base64"), "image/png");
    const svg = await store(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="30" height="20"><rect width="30" height="20"/></svg>'), "image/svg+xml");
    const webm = await store(Buffer.from(made.webm, "base64"), "video/webm");
    const width = (src: string) =>
      page.evaluate((u) => new Promise((r) => { const e = new Image(); e.onload = () => r(e.naturalWidth); e.onerror = () => r("error"); e.src = u; }), src);
    expect([await width(png), await width(svg)]).toEqual([64, 30]);
    const seeked = await page.evaluate((u) => new Promise((r) => {
      const e = document.createElement("video");
      e.onloadedmetadata = () => ((e.onseeked = () => r(e.videoWidth)), (e.currentTime = 0.5));
      e.onerror = () => r("error");
      e.src = u;
    }), webm);
    expect(seeked).toBe(64);
    const own = await ctx.newPage();
    await own.goto(webm);
    await expect.poll(() => own.evaluate(() => document.querySelector("video")?.videoWidth)).toBe(64);
    await own.goto(png);
    expect(await own.evaluate(() => document.images[0]?.naturalWidth)).toBe(64);
    await ctx.close();
  });
});
