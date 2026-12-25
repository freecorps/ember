// Bodies of `v.blob()` fields in the dashboard, in real Chromium (#244 slice 4, docs/design/blob-fields.md §9): the Data Browser shows a
// kind and a size, loads a body only when asked and as text, and its editor keeps a reference or sends new content; the numbers per
// table are asked for by a button; the backlog is on the shard's page and on Health. The project is the usual fake: what the
// runtime answers and does with an edit is packages/runtime/test/blobs.test.ts.
import { createServer, type Server } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { existsSync, readFileSync } from "node:fs";
import { build } from "esbuild";
import { chromium, type Browser } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDashboard, type DashboardEnv } from "../../src/worker.ts";
import { seeded } from "../helpers.ts";
import { fakeProject } from "./fake-project.ts";

const here = dirname(fileURLToPath(import.meta.url));
const executable = (() => {
  try {
    return chromium.executablePath();
  } catch {
    return "";
  }
})();
const hasBrowser = !!executable && existsSync(executable);
if (!hasBrowser && process.env.EMBER_REQUIRE_BROWSER === "1") throw new Error(`EMBER_REQUIRE_BROWSER is set but playwright-core finds no Chromium (${executable || "no executable path"})`);

const HTML = `<!doctype html><html lang="en"><head><meta charset="utf-8" /><title>Ember Dashboard</title><link rel="stylesheet" href="/app.css" /></head><body><div id="root"></div><script type="module" src="/app.js"></script></body></html>`;
const id = (n: number) => `_storage_${String(n).padStart(26, "0")}`;
const field = (shape: object, optional = false) => ({ shape, optional });
const PAGES = {
  name: "pages",
  document: { kind: "object", fields: { url: field({ kind: "string" }), html: field({ kind: "union", members: [{ kind: "blob" }, { kind: "null" }] }), parts: field({ kind: "array", item: { kind: "object", fields: { raw: field({ kind: "blob" }) } } }, true) } },
  indexes: [],
  shard: null,
};
const ROWS = [
  { _id: "pages_1", _creationTime: 1, url: "/a", html: { id: id(1), size: 250_000 }, parts: [{ raw: { id: id(2), size: 3 } }] },
  { _id: "pages_2", _creationTime: 2, url: "/b", html: null },
];
const HTML_BODY = `<img src=x onerror="window.__ran = 1"><b>hello</b>`;
const BACKLOG = { bodies: 2400, bytes: 600 * 1024 ** 2, oldestAt: Date.now() - 7_200_000, limit: 1024 ** 3, lastError: "copy to R2: R2 failed (test)" };

function blobProject() {
  const base = fakeProject();
  const posts: Array<Record<string, unknown>> = [];
  const asked: string[] = [];
  const json = (b: unknown, status = 200) => Response.json(b, { status });
  const svc = {
    fetch: async (r: Request | string) => {
      const req = r as Request;
      const url = new URL(req.url);
      const p = url.pathname.replace("/api/_ember/", "");
      const usual = async () => (await (await base.svc.fetch(req.clone())).json()) as Record<string, any>;
      if (p === "capabilities") return json({ ...(await usual()), features: [...(await usual()).features, "blobs", "blobs/body"] });
      if (p === "schema") return json({ ...(await usual()), tables: [...(await usual()).tables, PAGES] });
      if (p === "data" && !url.searchParams.get("table")) return json({ ...(await usual()), tables: [...(await usual()).tables, { name: "pages", rows: 2, kind: "schema" }] });
      if (p === "data/list" && url.searchParams.get("table") === "pages") return json({ ok: true, value: { page: ROWS, isDone: true, continueCursor: "" } });
      if (req.method === "POST" && p === "data/replace") {
        const body = (await req.clone().json()) as Record<string, unknown>;
        posts.push(body);
        return json({ ok: true, value: { _id: body.id, _creationTime: 1, ...(body.doc as object) } });
      }
      if (p === "inspect") return json({ ok: true, shard: { ...(await usual()).shard, blobs: url.searchParams.get("shard") === "org:acme" ? null : BACKLOG } });
      if (p === "status") return json({ ...(await usual()), shards: (await usual()).shards.map((s: { shard: string }) => (s.shard === "global:main" ? { ...s, blobBacklog: BACKLOG } : s)) });
      if (p === "blobs" || p === "blobs/body") asked.push(`${p} ${url.searchParams.get("id") ?? url.searchParams.get("shard")}`);
      if (p === "blobs") return json({ ok: true, atLeast: true, tables: [{ table: "pages", bodies: 100_000, bytes: 2 * 1024 ** 3, hereBodies: 2400, hereBytes: 600 * 1024 ** 2, goneBodies: 7, goneBytes: 2048 }] });
      if (p === "blobs/body") {
        const text = url.searchParams.get("id") === id(1);
        return new Response(text ? HTML_BODY : "ABC", { headers: { "content-type": "application/octet-stream", "x-ember-content-type": text ? "text/plain" : "application/octet-stream" } });
      }
      return base.svc.fetch(req);
    },
  };
  return { svc, posts, asked };
}

describe.skipIf(!hasBrowser)("v.blob() in the dashboard (Chromium)", () => {
  let server: Server;
  let browser: Browser;
  let origin = "";
  const project = blobProject();
  const reg = seeded();
  let env: DashboardEnv;

  beforeAll(async () => {
    reg.db.exec("INSERT INTO shards VALUES ('chat', 'prod', 'global:main', 'global', 'main', 'abc', 2048, 1, 1)");
    const spa = await build({ entryPoints: [join(here, "../../src/app/main.tsx")], bundle: true, write: false, format: "esm", platform: "browser", target: "es2022", jsx: "automatic", minify: true, conditions: ["@freecorps/ember-source", "module"], define: { "process.env.NODE_ENV": '"production"' }, logLevel: "silent" });
    const app = createDashboard({ html: HTML, js: spa.outputFiles[0]!.text, css: readFileSync(join(here, "../../src/app/style.css"), "utf8") });
    env = { DASHBOARD_TOKEN: "admin-token-for-tests", REGISTRY: reg.binding, EMBER_ADMIN_TOKEN: "proj-admin", EMBER_SERVICES: JSON.stringify({ "ember-chat-prod": "EMBER_SVC_0" }), EMBER_SVC_0: project.svc };
    server = createServer(async (rq, rs) => {
      const chunks: Buffer[] = [];
      for await (const c of rq) chunks.push(c as Buffer);
      const headers = new Headers();
      for (const [k, v] of Object.entries(rq.headers)) if (typeof v === "string") headers.set(k, v);
      const method = rq.method ?? "GET";
      const res = await app.fetch(new Request(`${origin}${rq.url}`, { method, headers, ...(method !== "GET" && method !== "HEAD" ? { body: Buffer.concat(chunks) } : {}) }), env);
      rs.writeHead(res.status, Object.fromEntries(res.headers));
      rs.end(Buffer.from(await res.arrayBuffer()));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    browser = await chromium.launch({ headless: true });
  }, 60_000);

  afterAll(async () => {
    await browser?.close();
    server?.close();
  });

  const open = async (hash: string) => {
    const ctx = await browser.newContext({ viewport: { width: 1360, height: 860 } });
    const page = await ctx.newPage();
    page.setDefaultTimeout(8_000);
    const problems: string[] = [];
    page.on("pageerror", (e) => problems.push(String(e)));
    page.on("console", (m) => {
      if (m.type() === "error" && !/the server responded with a status of (4|5)\d\d/.test(m.text())) problems.push(m.text());
    });
    await page.goto(`${origin}/${hash}`);
    await page.getByLabel("Dashboard token").fill("admin-token-for-tests");
    await page.getByRole("button", { name: "Continue" }).click();
    await page.locator(".topbar .who").waitFor();
    return { page, problems, close: () => ctx.close() };
  };

  it("Data Browser: kind and size, a body only when asked and never rendered, and an edit that keeps it or writes a new one", async () => {
    const { page, problems, close } = await open("#/p/chat/prod/data/global%3Amain/pages");
    const t = page.getByRole("table", { name: "pages rows" });
    await t.getByText("blob · 244.1 KiB").waitFor();
    await t.getByText("/a", { exact: true }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByText("parts[0].raw").waitFor();
    expect(project.asked).toEqual([]);
    await dialog.getByRole("button", { name: "Load the body of html" }).click();
    expect(await dialog.getByLabel("Body of html", { exact: true }).inputValue()).toBe(HTML_BODY);
    await dialog.getByRole("button", { name: "Load the body of parts[0].raw" }).click();
    expect(await dialog.getByLabel("Body of parts[0].raw", { exact: true }).inputValue()).toBe("ABC");
    await dialog.getByText("Written as bytes").waitFor();
    expect(project.asked).toEqual([`blobs/body ${id(1)}`, `blobs/body ${id(2)}`]);
    expect([await page.evaluate(() => (window as unknown as { __ran?: number }).__ran), await dialog.locator("img, b").count()]).toEqual([undefined, 0]);
    await dialog.getByRole("button", { name: "Hide the body of html" }).click();
    expect(await dialog.getByLabel("Body of html", { exact: true }).count()).toBe(0);

    await dialog.getByRole("button", { name: "Edit" }).click();
    await page.getByText("Leave it so to keep its body").waitFor();
    const editor = page.getByLabel("Document JSON");
    const doc = JSON.parse(await editor.inputValue()) as Record<string, unknown>;
    expect(doc).toEqual({ url: "/a", html: ROWS[0]!.html, parts: ROWS[0]!.parts });
    await editor.fill(JSON.stringify({ ...doc, html: "<p>new</p>" }));
    await page.getByRole("button", { name: "Save" }).click();
    await page.getByText("Saved pages_1").waitFor();
    expect(project.posts.at(-1)!.doc).toEqual({ url: "/a", html: "<p>new</p>", parts: ROWS[0]!.parts });
    expect(problems).toEqual([]);
    await close();
  });

  it("a shard's page: what waits for its copy and why, the numbers per table on demand; nothing in a shard without bodies", async () => {
    const { page, problems, close } = await open("#/p/chat/prod/shards/global%3Amain");
    const section = page.locator("section", { has: page.getByRole("heading", { name: "Bodies (v.blob())" }) });
    await section.getByText("2,400 v.blob() bodies wait for their copy to R2: 600.0 MiB of 1.00 GiB").waitFor();
    await section.getByText("The oldest was written 2h ago; copy to R2: R2 failed (test)").waitFor();
    expect(project.asked.filter((x) => x.startsWith("blobs "))).toEqual([]);
    await section.getByRole("button", { name: "Count per table" }).click();
    const row = section.getByRole("table", { name: "Bodies per table" }).getByRole("row").filter({ hasText: "pages" });
    for (const x of ["at least 100,000", "at least 2.00 GiB", "2,400 · 600.0 MiB", "7 · 2.0 KiB"]) await row.getByText(x, { exact: true }).waitFor();
    expect(project.asked.filter((x) => x.startsWith("blobs "))).toEqual(["blobs global:main"]);
    await page.goto(`${origin}/#/p/chat/prod/shards/org%3Aacme`);
    await page.getByRole("heading", { name: "org:acme" }).waitFor();
    await page.getByText("Pending jobs").waitFor();
    expect(await section.count()).toBe(0);
    expect(problems).toEqual([]);
    await close();
  });

  it("Health: a live status over half of the limit needs attention", async () => {
    const { page, problems, close } = await open("#/p/chat/prod/health");
    await page.getByRole("button", { name: "Check live status" }).click();
    await page.locator(".attention li.warn", { hasText: "global:main" }).getByText("past which writes of bodies are refused", { exact: false }).waitFor();
    expect(problems).toEqual([]);
    await close();
  });
});
