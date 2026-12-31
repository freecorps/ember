// The dashboard SPA in a real browser (headless Chromium through playwright-core; reuses an installed Playwright
// browser, skipped when there is none). The real dashboard Worker (createDashboard) runs behind a Node HTTP server,
// over a node:sqlite registry and fake project Workers. Checks: token sign-in, the strict CSP holds (no violation,
// no inline code), keyboard navigation, the typed confirmation of a destructive action on a protected environment,
// the audit log, the read role, "update the runtime" for an older project, user data rendered as text, the theme.
// EMBER_DASHBOARD_SCREENSHOTS=<dir> saves screenshots of each screen.
import { mkdirSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { readFileSync, existsSync } from "node:fs";
import { chromium, type Browser, type Page } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { clearCapabilities, createDashboard, type DashboardEnv } from "../../src/worker.ts";
import { seeded } from "../helpers.ts";
import { fakeProject, LONG_CURSOR, ORPHANS, REFERENCED_ORPHAN, XSS } from "./fake-project.ts";

const here = dirname(fileURLToPath(import.meta.url));
const executable = (() => {
  try {
    return chromium.executablePath();
  } catch {
    return "";
  }
})();
const hasBrowser = !!executable && existsSync(executable);
// CI sets EMBER_REQUIRE_BROWSER=1 (.github/workflows/ci.yml): there a missing browser fails the run instead of skipping.
if (!hasBrowser && process.env.EMBER_REQUIRE_BROWSER === "1") {
  throw new Error(`EMBER_REQUIRE_BROWSER is set but playwright-core finds no Chromium (${executable || "no executable path"}); run \`npx playwright-core install chromium\``);
}
const shots = process.env.EMBER_DASHBOARD_SCREENSHOTS;

const HTML = `<!doctype html><html lang="en"><head><meta charset="utf-8" /><meta name="viewport" content="width=device-width, initial-scale=1" /><title>Ember Dashboard</title><link rel="stylesheet" href="/app.css" /></head><body><div id="root"></div><script type="module" src="/app.js"></script></body></html>`;

/** Analytics Engine SQL API, answered by the SQL's shape (the dashboard Worker calls the global fetch). */
const realFetch = globalThis.fetch;
function fakeAnalytics(): typeof fetch {
  const now = Date.now();
  const at = (i: number) => new Date(now - (12 - i) * 15 * 60_000).toISOString().replace("T", " ").slice(0, 19);
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const u = String(input instanceof Request ? input.url : input);
    if (!u.startsWith("https://api.cloudflare.com/client/v4/accounts/acc/analytics_engine/sql")) return realFetch(input, init);
    const sql = String(init?.body ?? "");
    let data: Array<Record<string, unknown>> = [];
    if (sql.includes("blob5 = 'rum'"))
      data = [
        { metric: "rtt", country: "BR", colo: "GRU", bucket: 11, n: 80 },
        { metric: "rtt", country: "BR", colo: "GRU", bucket: 13, n: 20 },
        { metric: "rtt", country: "BR", colo: "MIA", bucket: 15, n: 50 },
        { metric: "rtt", country: "US", colo: "MIA", bucket: 9, n: 40 },
        { metric: "ack", country: "BR", colo: "GRU", bucket: 14, n: 10 },
        { metric: "rtt", country: XSS, colo: "", bucket: 16, n: 1 },
      ];
    else if (sql.includes("toStartOfInterval")) data = Array.from({ length: 12 }, (_, i) => ({ t: at(i), calls: 10 + i * 3, errors: i % 4 === 0 ? 2 : 0, p50: 3 + (i % 3), p95: 12 + i, rows_read: 40 + i * 5, rows_written: i }));
    else if (sql.includes("blob7 AS code")) data = [{ t: at(11), code: "MessageTooLong", shard: "org:acme", kind: "mutation", ms: 4.2 }];
    // Health's unranked totals (`/api/functions?totals=1`): more than the ranked rows show, so the stat proves its source.
    else if (/GROUP BY kind\s*$/.test(sql)) data = [{ kind: "mutation", calls: 240, errors: 12, singleton_global: 4, singleton_system: 2, singleton_auth: 3 }];
    else if (sql.includes("blob8 AS shard")) data = [{ shard: "org:acme", calls: 300, errors: 3, rows_read: 900, rows_written: 40 }];
    else data = [{ project: "chat", env: "prod", fn: "messages:send", kind: "mutation", timing: "rpc", calls: 120, errors: 6, p50: 4, p95: 18, rows_read: 240, rows_written: 120, bytes_out: 9000, singleton_global: 2, singleton_system: 1 }];
    return new Response(JSON.stringify({ data, rows: data.length }));
  }) as typeof fetch;
}

describe.skipIf(!hasBrowser)("dashboard in Chromium", () => {
  let server: Server;
  let browser: Browser;
  let origin = "";
  const prod = fakeProject();
  const dev = fakeProject({ legacy: true });
  const reg = seeded();
  let env: DashboardEnv;
  const tailCalls: string[] = [];
  let closedTails = 0;

  beforeAll(async () => {
    reg.db.exec("INSERT INTO shards VALUES ('chat', 'prod', 'org:beta', 'org', 'beta', 'old', 4096, 1, 1), ('chat', 'prod', 'global:main', 'global', 'main', 'abc', 2048, 1, 1)");
    const spa = await build({
      entryPoints: [join(here, "../../src/app/main.tsx")],
      bundle: true,
      write: false,
      format: "esm",
      platform: "browser",
      target: "es2022",
      jsx: "automatic",
      minify: true,
      conditions: ["@freecorps/ember-source", "module"],
      define: { "process.env.NODE_ENV": '"production"' },
      logLevel: "silent",
    });
    // The Cloudflare APIs the Worker calls: the tails API here, Analytics Engine through the global fetch (patched per test).
    const cfFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const u = String(input instanceof Request ? input.url : input);
      if (/\/workers\/scripts\/[^/]+\/tails(\/|$)/.test(u)) {
        tailCalls.push(`${init?.method ?? "GET"} ${u.replace(/^.*\/tails/, "/tails")}`);
        return Response.json({ success: true, result: init?.method === "POST" ? { id: "tail-1", url: "wss://tail.example/capability" } : null });
      }
      return globalThis.fetch(input, init);
    }) as typeof fetch;
    const connectTail = async () => {
      const listeners = new Map<string, Array<(e: { data?: unknown }) => void>>();
      const emit = (t: string, data?: unknown) => listeners.get(t)?.forEach((f) => f({ data }));
      const exec = (fn: string, status = "ok") => `ember:exec ${JSON.stringify({ fn, shard: "org:acme", kind: "mutation", status, errorCode: status === "ok" ? "" : "Boom", durationMs: 4, rowsRead: 2, rowsWritten: 1 })}`;
      return {
        addEventListener: (t: string, f: (e: { data?: unknown }) => void) => void listeners.set(t, [...(listeners.get(t) ?? []), f]),
        send: () => {
          setTimeout(() => {
            emit("message", JSON.stringify({ outcome: "ok", eventTimestamp: Date.now(), event: { request: { url: "https://p.example/api/mutation?token=SECRET", method: "POST" } }, logs: [{ message: [exec("messages:send")], level: "log", timestamp: Date.now() }, { message: [`messages:send failed for ${XSS}`], level: "error", timestamp: Date.now() }] }));
            emit("message", JSON.stringify({ outcome: "ok", eventTimestamp: Date.now(), event: { request: { url: "https://p.example/api/query", method: "POST" } }, logs: [{ message: [exec("rooms:list")], level: "log", timestamp: Date.now() }] }));
          }, 50);
        },
        close: () => {
          closedTails++;
        },
      };
    };
    const app = createDashboard({ html: HTML, js: spa.outputFiles[0]!.text, css: readFileSync(join(here, "../../src/app/style.css"), "utf8") }, { fetch: cfFetch, connectTail });
    env = {
      DASHBOARD_TOKEN: "admin-token-for-tests",
      DASHBOARD_READ_TOKEN: "read-token-for-tests",
      REGISTRY: reg.binding,
      EMBER_ADMIN_TOKEN: "proj-admin",
      EMBER_SERVICES: JSON.stringify({ "ember-chat-prod": "EMBER_SVC_0", "ember-chat-dev": "EMBER_SVC_1" }),
      EMBER_SVC_0: prod.svc,
      EMBER_SVC_1: dev.svc,
      CF_ACCOUNT_ID: "acc",
      CF_TAIL_TOKEN: "tail-token",
    };
    server = createServer(async (rq, rs) => {
      const chunks: Buffer[] = [];
      for await (const c of rq) chunks.push(c as Buffer);
      const headers = new Headers();
      for (const [k, v] of Object.entries(rq.headers)) if (typeof v === "string") headers.set(k, v);
      const method = rq.method ?? "GET";
      const req = new Request(`${origin}${rq.url}`, { method, headers, ...(method !== "GET" && method !== "HEAD" ? { body: Buffer.concat(chunks) } : {}) });
      const res = await app.fetch(req, env);
      rs.writeHead(res.status, Object.fromEntries(res.headers));
      if (!res.body) return void rs.end();
      // Streamed as it comes (live logs), and cancelled when the browser goes away (as Workers do).
      const reader = res.body.getReader();
      rq.socket.once("close", () => void reader.cancel().catch(() => undefined));
      for (;;) {
        const { value, done } = await reader.read().catch(() => ({ value: undefined, done: true as const }));
        if (done) break;
        rs.write(value);
      }
      rs.end();
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    browser = await chromium.launch({ headless: true });
    if (shots) mkdirSync(shots, { recursive: true });
  }, 60_000);

  afterAll(async () => {
    await browser?.close();
    server?.close();
    globalThis.fetch = realFetch;
  });

  const open = async (hash: string, o: { token?: string; scheme?: "light" | "dark" } = {}) => {
    const ctx = await browser.newContext({ viewport: { width: 1360, height: 860 }, colorScheme: o.scheme ?? "light" });
    const page = await ctx.newPage();
    page.setDefaultTimeout(8_000);
    const problems: string[] = [];
    page.on("pageerror", (e) => problems.push(String(e)));
    page.on("console", (m) => {
      if (m.type() === "error" && !/the server responded with a status of (4|5)\d\d/.test(m.text())) problems.push(m.text());
    });
    await page.goto(`${origin}/${hash}`);
    await page.getByLabel("Dashboard token").fill(o.token ?? "admin-token-for-tests");
    await page.getByRole("button", { name: "Continue" }).click();
    await page.locator(".topbar .who").waitFor();
    return { page, problems, close: () => ctx.close() };
  };
  const shot = async (page: Page, name: string) => {
    if (shots) await page.screenshot({ path: join(shots, `${name}.png`), fullPage: false });
  };

  it("signs in with the token (kept in memory only), shows health, and holds the CSP", async () => {
    const { page, problems, close } = await open("#/p/chat/prod/health");
    await expect.poll(() => page.locator(".role").textContent()).toBe("admin");
    await page.getByText("Needs attention").waitFor();
    // Analytics is not configured: one notice says how to connect it.
    await page.getByText("Connect Analytics Engine").waitFor();
    // The catalog says org:beta reported an older schema; its live status (backfilling an index) is asked on demand.
    await page.locator(".attention li", { hasText: "org:beta" }).waitFor();
    await page.getByText("behind (catalog)").first().waitFor();
    await page.getByRole("button", { name: "Check live status" }).click();
    await page.locator("text=backfilling 1").first().waitFor();
    const storage = await page.evaluate(() => JSON.stringify({ local: { ...localStorage }, session: { ...sessionStorage } }));
    expect(storage).not.toContain("admin-token-for-tests");
    expect(page.url()).not.toContain("token");
    await shot(page, "health");
    expect(problems).toEqual([]);
    await close();
  });

  it("costs the project little: health and the shard search read the catalog; live status only on demand", async () => {
    const before = prod.calls.length;
    const { page, problems, close } = await open("#/p/chat/prod/health");
    await page.getByText("Needs attention").waitFor();
    await page.getByText("behind (catalog)").first().waitFor();
    // Opening Health asks the project for its capabilities only: no shard woken.
    const status = () => prod.calls.slice(before).filter((c) => c.startsWith("GET status"));
    expect(status()).toEqual([]);
    await page.keyboard.press("s");
    await page.getByRole("table", { name: "Shards" }).waitFor();
    // Typing in the filter: catalog queries (D1, debounced), never the live status of 50 shards per keystroke.
    await page.getByLabel("Filter shards").pressSequentially("org:b", { delay: 30 });
    await page.getByRole("table", { name: "Shards" }).getByText("org:beta").waitFor();
    await page.waitForTimeout(400);
    expect(status()).toEqual([]);
    // The button asks once for the listed shards.
    await page.getByRole("button", { name: "Check live status" }).click();
    await page.getByRole("table", { name: "Shards" }).getByText("backfilling 1").waitFor();
    expect(status()).toEqual(["GET status?org:beta"]);
    // Selecting a shard asks for that one only.
    await page.getByRole("table", { name: "Shards" }).getByText("org:beta").click();
    await page.getByRole("complementary", { name: "Shard org:beta" }).waitFor();
    await page.getByText("Re-runs since boot").waitFor();
    expect(status()).toEqual(["GET status?org:beta", "GET status?org:beta"]);
    expect(prod.calls.slice(before).filter((c) => c.startsWith("GET status") || c.startsWith("GET inspect")).every((c) => !c.includes(","))).toBe(true);
    expect(problems).toEqual([]);
    await close();
  });

  it("command palette (⌘K / Ctrl+K): environments, sections, screens, shards, tables, functions, users", async () => {
    const { page, problems, close } = await open("#/p/chat/prod/health");
    await page.getByText("Needs attention").waitFor();
    const dialog = page.getByRole("dialog", { name: "Command palette" });
    const box = dialog.getByRole("combobox", { name: "Go to" });
    const openPalette = async (combo: string) => {
      await page.keyboard.press(combo);
      await box.waitFor();
      await expect.poll(() => box.evaluate((el) => el === document.activeElement)).toBe(true);
    };
    // A function, by keyboard only. Typing "s" or "f" in the box is text, not a section shortcut.
    await openPalette("Control+k");
    // (A whole one is not taken for the name of a shard.)
    await box.pressSequentially("messages:send");
    await dialog.getByRole("option", { name: /^messages:send.*mutation/ }).waitFor();
    expect(await dialog.getByRole("listbox").getAttribute("aria-label")).toBe("Results");
    await page.keyboard.press("Enter");
    await expect.poll(() => page.url()).toContain("/functions/messages%3Asend");
    await dialog.waitFor({ state: "hidden" });

    // A shard, then a table (opened on the route's shard), arrows move the selection.
    await openPalette("Meta+k");
    await box.pressSequentially("beta");
    const beta = dialog.getByRole("option", { name: /org:beta/ });
    await beta.waitFor();
    await page.keyboard.press("Enter");
    await expect.poll(() => page.url()).toContain("/shards/org%3Abeta");
    await page.getByRole("complementary", { name: "Shard org:beta" }).waitFor();

    await openPalette("Control+k");
    await box.pressSequentially("messages");
    await dialog.getByRole("option", { name: /^messages.*data on/ }).waitFor();
    // Tables come after sections and screens: move to it with the arrows.
    const options = dialog.getByRole("option");
    const names = await options.allTextContents();
    const at = names.findIndex((n) => n.startsWith("messages") && n.includes("data on"));
    for (let i = 0; i < at; i++) await page.keyboard.press("ArrowDown");
    expect(await options.nth(at).getAttribute("aria-selected")).toBe("true");
    expect(await box.getAttribute("aria-activedescendant")).toBe(`palette-${at}`);
    await page.keyboard.press("Enter");
    await expect.poll(() => page.url()).toContain("/data/org%3Abeta/messages");
    await expect.poll(() => page.locator(".table-list button.active").textContent()).toContain("messages");

    // A declarative screen and a user (searched from 3 characters on).
    await openPalette("Control+k");
    await box.pressSequentially("work pool items");
    await dialog.getByRole("option", { name: /Work pool › Items/ }).click();
    await expect.poll(() => page.url()).toContain("/components/org%3Abeta/pool/items");
    await openPalette("Control+k");
    await box.pressSequentially("ana@");
    await dialog.getByRole("option", { name: /ana@acme\.test/ }).waitFor();
    await page.keyboard.press("Enter");
    await expect.poll(() => page.url()).toContain("/users/ana%40acme.test");
    await expect.poll(() => page.getByLabel("Search users").inputValue()).toBe("ana@acme.test");

    // An environment from anywhere; Esc closes and hands the keyboard back to the page.
    await openPalette("Control+k");
    await box.pressSequentially("chat/dev");
    await dialog.getByRole("option", { name: /chat\/dev/ }).waitFor();
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    await page.keyboard.press("h");
    await expect.poll(() => page.url()).toContain("/p/chat/prod/health");
    await shot(page, "palette");
    expect(problems).toEqual([]);
    await close();
    // The screen it opened ran its queries: the declarative screens' tests below count theirs from zero.
    prod.dashQueries.length = 0;
  });

  describe("Enter in the shard picker and in the palette (#330)", () => {
    /** The catalog's answer for `term` waits until the test lets it go. */
    const hold = async (page: Page, term: string) => {
      let release!: () => void;
      const held = new Promise<void>((r) => (release = r));
      let reached!: () => void;
      const asked = new Promise<void>((r) => (reached = r));
      const url = (u: URL) => u.pathname === "/api/shards" && u.searchParams.get("q") === term;
      await page.route(url, async (route) => (reached(), await held, await route.continue()));
      const answer = async () => {
        const answered = page.waitForResponse((r) => url(new URL(r.url())));
        release();
        await (await answered).finished();
      };
      return { asked, release, answer };
    };
    /** Both boxes, each opened with the first shards of the catalog on its list. */
    const boxes = [
      { name: "picker", key: "/", options: (page: Page) => page.locator("#shard-options").getByRole("option") },
      { name: "palette", key: "Control+k", options: (page: Page) => page.getByRole("dialog", { name: "Command palette" }).getByRole("option", { name: /^\w+:/ }) },
    ];
    /** Types `text` in the box, with the catalog's answer for it held. */
    const search = async (page: Page, box: (typeof boxes)[number], text: string) => {
      await page.keyboard.press("h");
      await page.getByRole("heading", { name: "Needs attention" }).waitFor();
      await page.keyboard.press("s");
      await page.getByRole("table", { name: "Shards" }).waitFor();
      expect(await detail(page).count()).toBe(0);
      await page.keyboard.press(box.key);
      await box.options(page).first().waitFor();
      const held = await hold(page, text);
      await page.keyboard.type(text);
      return held;
    };
    const detail = (page: Page) => page.getByRole("complementary", { name: /^Shard / });
    const opened = async (page: Page) => {
      await page.keyboard.press("Enter");
      return await detail(page).getAttribute("aria-label");
    };

    it("part of a name opens the shard on the list, before the catalog has answered for it too", async () => {
      const { page, problems, close } = await open("#/p/chat/prod/shards");
      await page.getByRole("table", { name: "Shards" }).waitFor();
      for (const box of boxes) {
        const beta = await search(page, box, "beta");
        await beta.asked;
        await expect.poll(() => box.options(page).allTextContents(), { message: box.name }).toEqual(["org:beta"]);
        expect(await opened(page), box.name).toBe("Shard org:beta");
        beta.release();
        await page.unrouteAll({ behavior: "wait" });
      }
      expect(problems).toEqual([]);
      await close();
    });

    it("a full name opens that shard, never a longer name: small among 600 large ones, not in the catalog, or below a larger one, answered or not", async () => {
      // More large shards than one answer of the catalog has, all with the small one's name in theirs.
      reg.db.exec("INSERT INTO shards VALUES ('chat', 'prod', 'org:7', 'org', '7', 'abc', 1, 1, 1)");
      for (let i = 71_000; i < 71_600; i++) reg.db.exec(`INSERT INTO shards VALUES ('chat', 'prod', 'org:${i}', 'org', '${i}', 'abc', ${2_000_000 - i}, 1, 1)`);
      reg.db.exec("INSERT INTO shards VALUES ('chat', 'prod', 'org:710009', 'org', '710009', 'abc', 3000000, 1, 1)");
      try {
        const { page, close } = await open("#/p/chat/prod/shards");
        await page.getByRole("table", { name: "Shards" }).waitFor();
        for (const box of boxes)
          for (const name of ["org:7", "org:71", "org:71000"])
            for (const when of ["at once", "pending", "answered"]) {
              const typed = await search(page, box, name);
              const what = `${box.name}, ${name}, ${when}`;
              if (when !== "at once") await typed.asked;
              if (when === "answered") await typed.answer();
              // (The name itself, once, and the longer ones after it.)
              if (when !== "at once") await expect.poll(async () => (await box.options(page).allTextContents()).map((t) => t.replace("open this shard", "")).slice(0, 2), { message: what }).toEqual([name, expect.stringMatching(/^org:71\d{3,}$/)]);
              expect(await opened(page), what).toBe(`Shard ${name}`);
              typed.release();
              await page.unrouteAll({ behavior: "wait" });
            }
        await close();
      } finally {
        reg.db.exec("DELETE FROM shards WHERE shard = 'org:7' OR shard LIKE 'org:71%'");
      }
    });

    it("a shard of the catalog comes before a name only typed that differs in case, and before the functions when the name is its own", async () => {
      reg.db.exec("INSERT INTO shards VALUES ('chat', 'prod', 'org:Twin', 'org', 'Twin', 'abc', 1, 1, 1), ('chat', 'prod', 'org:twin', 'org', 'twin', 'abc', 9000000, 1, 1), ('chat', 'prod', 'messages:s', 'messages', 's', 'abc', 1, 1, 1)");
      try {
        const { page, close } = await open("#/p/chat/prod/shards");
        await page.getByRole("table", { name: "Shards" }).waitFor();
        for (const box of boxes)
          for (const [typed, shard, also] of [["ORG:beta", "org:beta", /^ORG:beta/], ["org:Twin", "org:Twin", /^org:twin$/], ["messages:s", "messages:s", box.name === "palette" ? /^messages:send/ : /^messages:s$/]] as const)
            for (const when of ["pending", "answered"]) {
              const what = `${box.name}, ${typed}, ${when}`;
              const held = await search(page, box, typed);
              await held.asked;
              if (when === "answered") await held.answer();
              await expect.poll(() => box.options(page).allTextContents(), { message: what }).toContainEqual(expect.stringMatching(also));
              expect(await opened(page), what).toBe(`Shard ${shard}`);
              held.release();
              await page.unrouteAll({ behavior: "wait" });
            }
        await close();
      } finally {
        reg.db.exec("DELETE FROM shards WHERE shard IN ('org:Twin', 'org:twin', 'messages:s')");
      }
    });
  });

  it("keyboard: section keys, shard search, row navigation; destructive restore needs the typed name", async () => {
    const { page, problems, close } = await open("#/p/chat/prod/health");
    await page.keyboard.press("s");
    await page.getByRole("table", { name: "Shards" }).waitFor();
    // `/` focuses the shard picker; typing filters the catalog; Enter opens the shard.
    await page.keyboard.press("/");
    await page.keyboard.type("beta");
    await page.getByRole("option", { name: "org:beta" }).waitFor();
    await page.keyboard.press("Enter");
    await page.getByRole("complementary", { name: "Shard org:beta" }).waitFor();
    expect(page.url()).toContain("/shards/org%3Abeta");
    await page.getByText("Re-runs since boot").waitFor();
    await shot(page, "shard-detail");

    await page.getByRole("button", { name: "Record bookmark" }).click();
    await page.getByText("Bookmark recorded on org:beta").waitFor();
    expect(prod.posts.map((p) => p.path)).toEqual(["bookmark"]);

    await page.getByRole("button", { name: "Restore…" }).first().click();
    const dialog = page.getByRole("dialog");
    await dialog.waitFor();
    const confirm = dialog.getByRole("button", { name: "Restore shard" });
    expect(await confirm.isDisabled()).toBe(true);
    await dialog.getByRole("textbox").fill("org:bet");
    expect(await confirm.isDisabled()).toBe(true);
    await dialog.getByRole("textbox").fill("org:beta");
    await shot(page, "restore-confirm");
    await confirm.click();
    await page.getByText(/org:beta restored to bookmark/).waitFor();
    expect(prod.posts.map((p) => p.path)).toEqual(["bookmark", "restore"]);
    expect(prod.posts[1]!.body).toMatchObject({ shard: "org:beta" });

    // The audit log has both writes, newest first, attributed to the token.
    await page.keyboard.press("a");
    const audit = page.getByRole("table", { name: "Audit log" });
    await audit.waitFor();
    await expect.poll(async () => (await audit.locator("tbody tr").allTextContents()).map((t) => /shard\.restore|bookmark\.create/.exec(t)?.[0])).toEqual(["shard.restore", "bookmark.create"]);
    await audit.locator("tbody tr").first().focus();
    await page.keyboard.press("Enter");
    await page.getByRole("dialog").getByText("Arguments (secrets removed)").waitFor();
    await shot(page, "audit");
    await page.keyboard.press("Escape");
    expect(problems).toEqual([]);
    await close();
  });

  it("renders user data as text, never as markup", async () => {
    const { page, problems, close } = await open("#/p/chat/prod/data/global%3Amain");
    await page.getByRole("button", { name: /messages/ }).click();
    const t = page.getByRole("table", { name: "messages rows" });
    await t.waitFor();
    await expect.poll(() => t.locator("td", { hasText: "<img" }).count()).toBeGreaterThan(0);
    expect(await page.locator("img").count()).toBe(0);
    await t.locator("tbody tr").nth(1).click();
    await page.getByRole("dialog").locator("pre", { hasText: XSS.slice(0, 10) }).waitFor();
    expect(await page.evaluate(() => (window as unknown as { __xss?: number }).__xss)).toBeUndefined();
    await shot(page, "data");
    expect(problems).toEqual([]);
    await close();
  });

  it("data: filter by index, schema, create / edit / delete documents (typed table name on prod), engine errors shown", async () => {
    const { page, problems, close } = await open("#/p/chat/prod/data/global%3Amain");
    await page.getByRole("button", { name: /messages/ }).click();
    const t = page.getByRole("table", { name: "messages rows" });
    await t.waitFor();
    // Newest first by default.
    expect(prod.lists.at(-1)).toMatchObject({ table: "messages", order: "desc" });
    await page.getByLabel("Index").selectOption("by_author");
    await page.getByLabel("author equals").fill("ana");
    await page.getByLabel("Order").selectOption("asc");
    await page.getByRole("button", { name: "Apply" }).click();
    await expect.poll(() => t.locator("tbody tr").count()).toBe(1);
    expect(prod.lists.at(-1)).toMatchObject({ index: "by_author", eq: '["ana"]', order: "asc" });
    await page.getByRole("button", { name: "Schema" }).click();
    const schema = page.getByRole("complementary", { name: "Schema of messages" });
    await schema.getByText("pinned?").waitFor();
    await schema.getByText("search", { exact: true }).waitFor();
    await shot(page, "data-filter-schema");

    // New document: the template has the required fields; the engine's answer comes back.
    await page.getByRole("button", { name: "New document" }).click();
    const editor = page.getByRole("dialog").getByLabel("Document JSON");
    expect(JSON.parse(await editor.inputValue())).toEqual({ author: "", body: null });
    await editor.fill('{"author": "bo", "body": "hi"}');
    await page.getByRole("dialog").getByRole("button", { name: "Save" }).click();
    await page.getByText("Inserted into messages").waitFor();
    expect(prod.posts.at(-1)).toEqual({ path: "data/insert", body: { shard: "global:main", table: "messages", doc: { author: "bo", body: "hi" } } });

    // Edit: an invalid document shows the engine's error and stays open; a valid one saves.
    await t.locator("tbody tr").first().click();
    await page.getByRole("dialog").getByRole("button", { name: "Edit" }).click();
    const edit = page.getByRole("dialog").getByLabel("Document JSON");
    expect(JSON.parse(await edit.inputValue())).toEqual({ author: "ana", body: XSS });
    await edit.fill('{"author": 5, "body": "x"}');
    await page.getByRole("dialog").getByRole("button", { name: "Save" }).click();
    await page.getByRole("dialog").getByText("author: expected string").waitFor();
    await shot(page, "data-edit-error");
    await edit.fill("{not json");
    expect(await page.getByRole("dialog").getByRole("button", { name: "Save" }).isDisabled()).toBe(true);
    await edit.fill('{"author": "ana", "body": "edited"}');
    await page.getByRole("dialog").getByRole("button", { name: "Save" }).click();
    await page.getByText("Saved messages_1").waitFor();
    expect(prod.posts.at(-1)).toEqual({ path: "data/replace", body: { shard: "global:main", table: "messages", id: "messages_1", doc: { author: "ana", body: "edited" } } });

    // Delete on prod: type the table name.
    await page.getByRole("dialog").getByRole("button", { name: "Delete…" }).click();
    const confirm = page.getByRole("dialog").getByRole("button", { name: "Delete document" });
    expect(await confirm.isDisabled()).toBe(true);
    await page.getByRole("dialog").getByRole("textbox").fill("messages");
    await confirm.click();
    await page.getByText("Deleted messages_1 from messages").waitFor();
    expect(prod.posts.at(-1)).toEqual({ path: "data/delete", body: { shard: "global:main", table: "messages", ids: ["messages_1"] } });
    expect(problems).toEqual([]);
    await close();
  });

  it("data: a table that nobody writes in this shard offers no insert, edit or delete", async () => {
    const { page, problems, close } = await open("#/p/chat/prod/data/global%3Amain/messages");
    const writes = async (table: string) => {
      const rows = page.getByRole("table", { name: `${table} rows` });
      await rows.waitFor();
      const boxes = await rows.getByRole("checkbox").count();
      const create = await page.getByRole("button", { name: "New document" }).count();
      await rows.locator("tbody tr").first().click();
      const dialog = page.getByRole("dialog");
      await dialog.locator("pre").first().waitFor();
      const found = { badge: await page.getByText("read-only", { exact: true }).count(), boxes: boxes > 0, create, edit: await dialog.getByRole("button", { name: "Edit" }).count(), remove: await dialog.getByRole("button", { name: "Delete…" }).count() };
      await page.keyboard.press("Escape");
      return found;
    };
    // No flag in the runtime's answer (also what an older runtime gives for every table): as before.
    expect(await writes("messages")).toEqual({ badge: 0, boxes: true, create: 1, edit: 1, remove: 1 });
    // Its flag: copies that only their source writes.
    await page.getByRole("button", { name: /projection:orgSummary/ }).click();
    expect(await writes("projection:orgSummary")).toEqual({ badge: 1, boxes: false, create: 0, edit: 0, remove: 0 });
    expect(problems).toEqual([]);
    await close();
    // A `.replicated()` table is written in global:main, and in no other shard.
    const org = await open("#/p/chat/prod/data/org%3Aacme/messages");
    const t = org.page.getByRole("table", { name: "messages rows" });
    await t.waitFor();
    expect(await org.page.getByText("read-only", { exact: true }).count()).toBe(1);
    expect(await org.page.getByRole("button", { name: "New document" }).count()).toBe(0);
    expect(await t.getByRole("checkbox").count()).toBe(0);
    expect(org.problems).toEqual([]);
    await org.close();
  });

  it("data: a table waits for its schema: never read-only on the way, its rows asked for once; an internal one does not wait", async () => {
    const isTables = (u: URL) => u.pathname === "/api/data" && !u.searchParams.has("table");
    const isSchema = (u: URL) => u.pathname === "/api/schema";
    /** Opens `table` with the answers of `held` held back, until `let go`. */
    const wait = async (table: string, held: (u: URL) => boolean) => {
      const { page, problems, close } = await open("#/p/chat/prod/health");
      const asked: string[] = [];
      let go = () => {};
      const gone = new Promise<void>((r) => (go = r));
      let met = () => {};
      const asks = new Promise<void>((r) => (met = r));
      await page.route(held, async (route) => (met(), await gone, route.continue()));
      page.on("request", (r) => {
        const u = new URL(r.url());
        if (u.searchParams.get("table") === table) asked.push(u.pathname);
      });
      await page.goto(`${origin}/#/p/chat/prod/data/global%3Amain/${table}`);
      await asks;
      return { page, asked, go, rows: page.getByRole("table", { name: `${table} rows` }), done: async () => (expect(problems).toEqual([]), await close()) };
    };
    for (const held of [isSchema, isTables]) {
      const { page, asked, go, rows, done } = await wait("messages", held);
      // The other answer is there, and the page has had the time to ask for rows with it.
      if (held === isSchema) await page.getByRole("navigation", { name: "Tables" }).getByRole("button", { name: /messages/ }).waitFor();
      await page.waitForTimeout(300);
      expect([asked, await rows.count(), await page.getByText("read-only", { exact: true }).count()]).toEqual([[], 0, 0]);
      await page.locator(".table-view").getByRole("status").waitFor();
      go();
      await rows.waitFor();
      expect(await rows.getByRole("checkbox").count()).toBeGreaterThan(0);
      expect(asked).toHaveLength(1);
      await done();
    }
    const internal = await wait("_jobs", isSchema);
    await internal.rows.waitFor();
    expect(internal.asked).toHaveLength(1);
    internal.go();
    await internal.done();
    // A schema that fails: the rows by their id, read-only, below the error.
    const failed = await open("#/p/chat/prod/health");
    await failed.page.route(isSchema, (route) => route.fulfill({ status: 500, contentType: "application/json", body: '{"ok":false,"error":{"code":"internal","message":"no schema today"}}' }));
    await failed.page.goto(`${origin}/#/p/chat/prod/data/global%3Amain/messages`);
    await failed.page.getByRole("table", { name: "messages rows" }).waitFor();
    expect(await failed.page.getByText("no schema today").count()).toBe(1);
    expect(await failed.page.getByText("read-only", { exact: true }).count()).toBe(1);
    await failed.close();
  });

  it("data v2: open by _id, links of v.id() and v.file() fields, range bounds, full-text search, bulk delete (typed on prod), auto-refresh", async () => {
    const { page, problems, close } = await open("#/p/chat/prod/data/global%3Amain/messages");
    const t = page.getByRole("table", { name: "messages rows" });
    await t.waitFor();
    // _id search: a direct get, and its document opens.
    await page.getByLabel("Document _id").fill("messages_3");
    await page.getByRole("button", { name: "Open", exact: true }).click();
    await page.getByRole("dialog").locator("pre", { hasText: "deploy finished" }).waitFor();
    expect(prod.lists.at(-1)).toMatchObject({ table: "messages", id: "messages_3" });
    await page.keyboard.press("Escape");
    await expect.poll(() => t.locator("tbody tr").count()).toBe(1);
    await page.getByRole("button", { name: "Clear" }).click();
    await expect.poll(() => t.locator("tbody tr").count()).toBe(3);
    // From the full page (newest first: messages_3 on top), a lookup opens its own document, never the first row of
    // the page that was on screen before its answer.
    await page.getByLabel("Document _id").fill("messages_1");
    await page.getByRole("button", { name: "Open", exact: true }).click();
    const doc = page.getByRole("dialog").locator("pre").first();
    await page.getByRole("dialog").locator("pre", { hasText: "ana" }).waitFor();
    expect(await doc.textContent()).not.toContain("deploy finished");
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "Clear" }).click();
    await expect.poll(() => t.locator("tbody tr").count()).toBe(3);

    // A v.id() value links to its document; a v.file() value to the Files screen.
    await t.getByRole("link", { name: "messages_1" }).click();
    await expect.poll(() => page.url()).toContain("/data/global%3Amain/messages/messages_1");
    await page.getByRole("dialog").getByText("messages_1").first().waitFor();
    expect(prod.lists.at(-1)).toMatchObject({ id: "messages_1" });
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "Clear" }).click();
    await page.getByRole("table", { name: "messages rows" }).getByRole("link", { name: "_storage_png" }).click();
    await expect.poll(() => page.url()).toContain("/files/global%3Amain/_storage_png");
    await page.getByRole("dialog").locator("img").waitFor();
    await page.keyboard.press("Escape");
    await page.evaluate(() => void (location.hash = "#/p/chat/prod/data/global%3Amain/messages"));
    await t.waitFor();

    // Range on the field after the fixed prefix (by_author: author itself), as JSON values.
    await page.getByLabel("Index").selectOption("by_author");
    await page.getByLabel("author from").fill("b");
    await page.getByLabel("author upper bound").selectOption("lte");
    await page.getByLabel("author to").fill('"m"');
    await page.getByRole("button", { name: "Apply" }).click();
    await expect.poll(() => prod.lists.at(-1)).toMatchObject({ index: "by_author", gte: '"b"', lte: '"m"' });
    // Full-text search through the table's searchIndex.
    await page.getByLabel("Full-text search").fill("deploy");
    await page.getByRole("button", { name: "Search", exact: true }).click();
    await expect.poll(() => t.locator("tbody tr").count()).toBe(1);
    expect(prod.lists.at(-1)).toMatchObject({ index: "search_body", search: "deploy" });
    await page.getByRole("button", { name: "Clear" }).click();
    await page.getByLabel("Index").selectOption("by_creation_time");
    await page.getByRole("button", { name: "Apply" }).click();
    await expect.poll(() => t.locator("tbody tr").count()).toBe(3);

    // Bulk delete: select two rows, one confirmation with the count (prod: type the table name).
    await page.getByLabel("Select messages_1").check();
    await page.getByLabel("Select messages_3").check();
    await page.getByRole("button", { name: "Delete 2 selected…" }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByText("Delete 2 documents of messages?").waitFor();
    const confirm = dialog.getByRole("button", { name: "Delete 2 documents" });
    expect(await confirm.isDisabled()).toBe(true);
    await dialog.getByRole("textbox").fill("messages");
    await confirm.click();
    await page.getByText("Deleted 2 documents from messages").waitFor();
    expect(prod.posts.at(-1)).toEqual({ path: "data/delete", body: { shard: "global:main", table: "messages", ids: ["messages_3", "messages_1"] } });

    // Auto-refresh: the same page again every 5 s.
    const before = prod.lists.length;
    await page.getByLabel("Auto-refresh every 5 seconds").check();
    await expect.poll(() => prod.lists.length, { timeout: 8_000 }).toBeGreaterThan(before);
    await page.getByLabel("Auto-refresh every 5 seconds").uncheck();
    await shot(page, "data-v2");
    expect(problems).toEqual([]);
    await close();
  });

  it("SQL explorer: completion, run with ⌘↵, results as text, CSV and JSON export, EXPLAIN tree, audited; read role cannot run", async () => {
    const { page, problems, close } = await open("#/p/chat/prod/sql/global%3Amain");
    const editor = page.getByRole("textbox", { name: "SQL", exact: true });
    await editor.waitFor();
    await editor.fill("SELECT * FROM mess");
    const completions = page.getByRole("listbox", { name: "Completions" });
    await completions.getByRole("option", { name: /^messages table/ }).waitFor();
    await editor.press("Tab");
    await expect.poll(() => editor.inputValue()).toBe("SELECT * FROM messages");
    await editor.press("ControlOrMeta+Enter");
    const result = page.getByRole("table", { name: "SQL result" });
    await result.waitFor();
    expect(prod.posts.at(-1)).toEqual({ path: "sql", body: { shard: "global:main", sql: "SELECT * FROM messages", params: [], limit: 500 } });
    await page.getByText("truncated").waitFor();
    // User data is text.
    await expect.poll(() => result.locator("td", { hasText: "<img" }).count()).toBe(1);
    expect(await page.locator("img").count()).toBe(0);
    expect(await page.evaluate(() => (window as unknown as { __xss?: number }).__xss)).toBeUndefined();

    // Exports, built in the page from the result.
    const save = async (name: string) => {
      const [d] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name }).click()]);
      return { file: d.suggestedFilename(), text: readFileSync((await d.path())!, "utf8") };
    };
    const csv = await save("Export CSV");
    expect(csv.file).toBe("chat-prod-global_main.csv");
    expect(csv.text).toBe(`_id,author,body\r\nmessages_1,ana,"a, ""quoted"" ${XSS.replace(/"/g, '""')}"\r\nmessages_2,'=cmd(),\r\n`);
    const js = await save("Export JSON");
    expect(JSON.parse(js.text)).toEqual([
      { _id: "messages_1", author: "ana", body: `a, "quoted" ${XSS}` },
      { _id: "messages_2", author: "=cmd()", body: null },
    ]);

    // EXPLAIN QUERY PLAN as a tree; a refused statement shows the project's reason.
    await page.getByLabel("EXPLAIN QUERY PLAN").check();
    await page.getByRole("button", { name: /^Run/ }).click();
    await page.getByRole("list", { name: "Query plan" }).getByText("SCAN messages").waitFor();
    expect(prod.posts.at(-1)).toMatchObject({ path: "sql", body: { explain: true } });
    await page.getByLabel("EXPLAIN QUERY PLAN").uncheck();
    await editor.fill("DELETE FROM messages");
    await editor.press("Escape");
    await editor.press("ControlOrMeta+Enter");
    await page.getByText("SqlRefused").waitFor();
    await shot(page, "sql");
    // Every run is in the audit log with its text.
    const rows = reg.db.prepare("SELECT action, target, args, outcome FROM audit_log WHERE action = 'sql.run' ORDER BY id").all() as Array<{ args: string; outcome: string }>;
    expect(rows.map((r) => [JSON.parse(r.args).sql, r.outcome])).toEqual([
      ["SELECT * FROM messages", "ok"],
      ["SELECT * FROM messages", "ok"],
      ["DELETE FROM messages", "error"],
    ]);
    expect(problems).toEqual([]);
    await close();

    // The read role sees why it cannot run SQL.
    const r = await open("#/p/chat/prod/sql/global%3Amain", { token: "read-token-for-tests" });
    await r.page.getByText("Admins only").waitFor();
    expect(await r.page.getByRole("button", { name: /^Run/ }).isDisabled()).toBe(true);
    await r.close();
  });

  it("schema explorer: tables, shapes, indexes and flags from the deployed schema; counts and index state on demand", async () => {
    const before = prod.calls.length;
    const { page, problems, close } = await open("#/p/chat/prod/schema/org%3Abeta");
    const card = page.getByRole("region", { name: "Table messages" });
    await card.waitFor();
    await card.getByText("replicated → org").waitFor();
    await card.getByText("id<messages>").first().waitFor();
    await card.getByRole("table", { name: "Indexes of messages" }).getByText("search_body").waitFor();
    await page.getByText("pool$work").waitFor();
    // Opening the screen woke no shard; "Check" asks the picked one for counts and staged indexes.
    expect(prod.calls.slice(before).filter((c) => c.startsWith("GET status") || c.startsWith("GET data"))).toEqual([]);
    await page.getByRole("button", { name: /^Check/ }).click();
    await card.getByText("2 rows on this shard").waitFor();
    await card.getByRole("table", { name: "Indexes of messages" }).getByText("backfilling").waitFor();
    expect(prod.calls.slice(before).filter((c) => c.startsWith("GET status") || c.startsWith("GET data")).sort()).toEqual(["GET data?org:beta", "GET status?org:beta"]);
    // A table opens in the Data Browser.
    await card.getByRole("link", { name: "messages" }).click();
    await expect.poll(() => page.url()).toContain("/data/org%3Abeta/messages");
    await shot(page, "schema");
    expect(problems).toEqual([]);
    await close();
  });

  it("functions: charts and errors from Analytics Engine, the runner (form, JSON, run as a user), reactivity with the ember dev advice", async () => {
    env.CF_API_TOKEN = "cf";
    globalThis.fetch = fakeAnalytics();
    try {
      const { page, problems, close } = await open("#/p/chat/prod/functions");
      const list = page.getByRole("table", { name: "Functions" });
      await list.getByText("messages:secret").waitFor();
      await list.getByText("internal").waitFor();
      await list.locator("tr", { hasText: "messages:send" }).click();
      expect(page.url()).toContain("/functions/messages%3Asend");
      await expect.poll(() => page.locator(".chart svg").count()).toBe(3);
      await page.getByRole("table", { name: "Recent errors" }).getByText("MessageTooLong").waitFor();
      // The form comes from the args validators: a literal union is a select.
      await page.getByLabel("channel").fill("general");
      await page.getByLabel("body").fill("hello");
      await page.getByLabel("priority?").selectOption("high");
      await page.getByRole("button", { name: "Run mutation" }).click();
      // prod is protected: a mutation asks first.
      await page.getByRole("dialog").getByRole("button", { name: "Run mutation" }).click();
      await page.locator(".result").getByText('"high"').waitFor();
      expect(prod.posts.at(-1)).toEqual({ path: "run", body: { shard: "global:main", fn: "messages:send", args: { channel: "general", body: "hello", priority: "high" } } });
      await shot(page, "function");
      // JSON mode always works; a function error is shown as the result.
      await page.getByRole("tab", { name: "JSON" }).click();
      await page.getByLabel("Arguments JSON").fill('{"channel": 5, "body": "x"}');
      await page.getByRole("button", { name: "Run mutation" }).click();
      await page.getByRole("dialog").getByRole("button", { name: "Run mutation" }).click();
      await page.locator(".result").getByText("ValidationError").waitFor();

      // Run as a user: the identity goes to the project; the audit log names it.
      await page.goto(`${origin}/#/p/chat/prod/functions/auth%3Awhoami`);
      await page.getByText("Run as a user").click();
      await page.getByLabel("Run as user id").fill("user_ana");
      await page.getByRole("button", { name: "Run query" }).click();
      await page.locator(".result").getByText("as user_ana").waitFor();
      expect(prod.posts.at(-1)).toEqual({ path: "run", body: { shard: "global:main", fn: "auth:whoami", args: {}, as: { subject: "user_ana" } } });
      // Sensitive functions cannot run as someone else.
      await page.goto(`${origin}/#/p/chat/prod/functions/auth%3Atransfer`);
      await page.getByText("Run as a user").click();
      await page.getByLabel("Run as user id").fill("user_ana");
      expect(await page.getByRole("button", { name: "Run mutation" }).isDisabled()).toBe(true);
      // (Shortcuts are ignored while typing in a field: blur it first.)
      await page.locator("main").click({ position: { x: 5, y: 5 } });
      // The function name in the route is never taken for a shard by another section.
      await page.keyboard.press("r");
      await expect.poll(() => page.url()).toMatch(/\/reactivity$/);
      await page.keyboard.press("a");
      await page.getByRole("table", { name: "Audit log" }).getByText("function.run_as").waitFor();

      // Reactivity: live report, then one profiled run with the advice.
      await page.keyboard.press("r");
      const rx = page.getByRole("table", { name: "Cached queries" });
      await rx.getByText("per user").waitFor();
      await rx.locator("tr", { hasText: "messages:mine" }).getByRole("button", { name: "Profile" }).click();
      await page.getByRole("dialog").getByText(/narrow the scan with withIndex/).waitFor();
      await shot(page, "reactivity-profile");
      expect(problems).toEqual([]);
      await close();
    } finally {
      delete env.CF_API_TOKEN;
      globalThis.fetch = realFetch;
    }
  });

  it("estimated cost: a month projected from the metrics, by function and by shard, labelled as an estimate", async () => {
    env.CF_API_TOKEN = "cf";
    globalThis.fetch = fakeAnalytics();
    try {
      const { page, problems, close } = await open("#/p/chat/prod/health");
      await page.getByText("Needs attention").waitFor();
      // PLAN D16: 9 singleton RPCs over 240 operations, from the unranked totals, not the ranked rows' 3 over 120 (the
      // fake runtime lists metrics/singletons).
      await page.locator(".stat", { hasText: "Singleton RPCs / 1k ops" }).getByText("37.5", { exact: true }).waitFor();
      await page.locator(".stat", { hasText: "Singleton RPCs / 1k ops" }).getByText("global:main 4 · System 2 · Auth 3").waitFor();
      await page.keyboard.press("e");
      await expect.poll(() => page.url()).toMatch(/\/cost$/);
      await page.getByRole("note").getByText("Estimate, not a bill").waitFor();
      await page.getByRole("note").getByRole("link", { name: "Durable Objects" }).waitFor();
      const byFn = page.getByRole("table", { name: "Estimated cost by function" });
      await byFn.getByText("messages:send").waitFor();
      // 120 calls in 7 days → ×730/168 a month; prices as small as these show as <$0.01.
      await byFn.getByText("<$0.01").waitFor();
      const byShard = page.getByRole("table", { name: "Estimated cost by shard" });
      // From the metrics (org:acme) and from the catalog's storage (idle shards too).
      await byShard.getByText("org:acme").waitFor();
      await byShard.getByText("org:beta").waitFor();
      await page.getByRole("table", { name: "Cost breakdown" }).getByText("SQLite rows written").waitFor();
      await page.locator(".stat", { hasText: "With included usage" }).getByText("$5.00").waitFor();
      await shot(page, "cost");
      await byFn.locator("tr", { hasText: "messages:send" }).click();
      await expect.poll(() => page.url()).toContain("/functions/messages%3Asend");
      expect(problems).toEqual([]);
      await close();
    } finally {
      delete env.CF_API_TOKEN;
      globalThis.fetch = realFetch;
    }
  });

  it("real latency (RUM): p50/p95 per metric and a country × shard colo grid, from Analytics Engine", async () => {
    env.CF_API_TOKEN = "cf";
    globalThis.fetch = fakeAnalytics();
    try {
      const { page, problems, close } = await open("#/p/chat/prod/health");
      await page.getByText("Needs attention").waitFor();
      await page.keyboard.press("n");
      await expect.poll(() => page.url()).toMatch(/\/latency$/);
      // RTT over every country and colo: 191 weighted samples; p50 in bucket 11 (~53 ms), p95 in bucket 15 (~214 ms).
      await page.locator(".stat", { hasText: "RTT p50 / p95" }).getByText("53 ms / 214 ms").waitFor();
      const grid = page.getByRole("table", { name: "Latency by country and shard colo" });
      await grid.getByRole("columnheader", { name: "GRU" }).waitFor();
      await grid.getByRole("columnheader", { name: "?" }).waitFor();
      await grid.getByRole("row", { name: /^BR/ }).getByText("53 ms / 107 ms").waitFor();
      await grid.getByRole("row", { name: /^US/ }).getByText("26 ms / 26 ms").waitFor();
      // A country value is data: rendered as text.
      await grid.getByText(XSS).waitFor();
      await page.getByLabel("Metric").selectOption("ack");
      await grid.getByRole("row", { name: /^BR/ }).getByText("151 ms / 151 ms").waitFor();
      expect(await page.evaluate(() => (window as { __xss?: number }).__xss)).toBeUndefined();
      await shot(page, "latency");
      expect(problems).toEqual([]);
      await close();
    } finally {
      delete env.CF_API_TOKEN;
      globalThis.fetch = realFetch;
    }
  });

  it("logs: live through the Worker's tail, filtered, rendered as text; stopping ends the tail session", async () => {
    const { page, problems, close } = await open("#/p/chat/prod/logs");
    await page.getByLabel("Filter by function").fill("messages:send");
    await page.getByRole("button", { name: "Start" }).click();
    const log = page.getByRole("log", { name: "Log events" });
    await log.getByText("messages:send", { exact: true }).waitFor();
    await log.getByText(`messages:send failed for ${XSS}`).waitFor();
    expect(await log.getByText("rooms:list").count()).toBe(0);
    expect(await page.locator(".log-list img").count()).toBe(0);
    expect(await log.textContent()).not.toContain("SECRET");
    await shot(page, "logs");
    await page.getByRole("button", { name: "Stop" }).click();
    await expect.poll(() => tailCalls.some((c) => c.startsWith("DELETE /tails/tail-1"))).toBe(true);
    expect(closedTails).toBeGreaterThan(0);
    expect(problems).toEqual([]);
    await close();
  });

  it("schedules: run a cron now, cancel a pending job, run a failed one again", async () => {
    const { page, problems, close } = await open("#/p/chat/prod/crons");
    await page.getByRole("table", { name: "Crons" }).getByRole("button", { name: "Run now" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Run now" }).click();
    await page.getByText("cleanup scheduled now").waitFor();
    expect(prod.posts.at(-1)).toEqual({ path: "crons/run", body: { name: "cleanup" } });
    const jobs = page.getByRole("table", { name: "Jobs" });
    await jobs.locator("tr", { hasText: "job_pending" }).getByRole("button", { name: "Cancel" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Cancel job" }).click();
    await page.getByText("Cancelled job_pending").waitFor();
    expect(prod.posts.at(-1)).toEqual({ path: "jobs/cancel", body: { shard: "global:main", id: "job_pending" } });
    await jobs.locator("tr", { hasText: "mail:send" }).getByRole("button", { name: "Run again" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Run again" }).click();
    await page.getByText("mail:send scheduled again").waitFor();
    expect(prod.posts.at(-1)).toEqual({ path: "jobs/run", body: { shard: "global:main", fn: "mail:send", args: { to: "ana@x.test" } } });
    expect(problems).toEqual([]);
    await close();
  });

  it("schedules: the shard's due indexes, their parked rows by page with the errors as text, retried one by one and all at once", async () => {
    const { page, problems, close } = await open("#/p/chat/prod/crons");
    const due = page.getByRole("table", { name: "Due indexes" });
    const sessions = due.locator("tr", { hasText: "sessions.by_expiresAt" });
    await sessions.getByText("halted").waitFor();
    const tasks = due.locator("tr", { hasText: "tasks.by_state_at" });
    expect(await tasks.textContent()).toMatch(/held until/);
    expect(await tasks.textContent()).toContain("10,000+");
    // An app's "never", past what a Date holds.
    expect(await tasks.textContent()).toContain("past any date");
    const parked = page.getByRole("table", { name: "Parked rows of sessions.by_expiresAt" });
    await expect.poll(() => parked.locator("tbody tr").count()).toBe(50);
    expect(await parked.locator("tbody tr").first().textContent()).toContain("boom <img");
    expect(await parked.locator("img").count()).toBe(0);
    await shot(page, "due-indexes");
    const section = page.locator('section[aria-labelledby="due"]');
    await section.getByRole("button", { name: "Next →" }).click();
    await parked.locator("tr", { hasText: "sessions_p50" }).waitFor();
    // Refresh starts the parked rows over at their first page.
    await section.getByRole("button", { name: "Refresh" }).click();
    await expect.poll(() => parked.locator("tbody tr").count()).toBe(50);
    await section.getByText("page 1", { exact: true }).waitFor();
    await section.getByRole("button", { name: "Next →" }).click();
    await parked.locator("tr", { hasText: "sessions_p50" }).getByRole("button", { name: "Retry" }).click();
    expect(await page.getByRole("dialog").textContent()).toContain("sessions_p50");
    await page.getByRole("dialog").getByRole("button", { name: "Retry" }).click();
    await page.getByText("1 row of sessions.by_expiresAt will be delivered again").waitFor();
    expect(prod.posts.at(-1)).toEqual({ path: "due/retry", body: { shard: "global:main", table: "sessions", index: "by_expiresAt", ids: ["sessions_p50"] } });
    // Back on the first page, no longer halted.
    await expect.poll(() => parked.locator("tbody tr").count()).toBe(50);
    await expect.poll(() => sessions.getByText("halted").count()).toBe(0);
    await section.getByRole("button", { name: "Retry all…" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Retry all" }).click();
    await page.getByText("50 rows of sessions.by_expiresAt will be delivered again").waitFor();
    expect(prod.posts.at(-1)).toEqual({ path: "due/retry", body: { shard: "global:main", table: "sessions", index: "by_expiresAt" } });
    await expect.poll(() => parked.count()).toBe(0);
    expect(problems).toEqual([]);
    await close();
  });

  it("files: images and text previewed safely, HTML and SVG never rendered; upload; delete with the typed id on prod", async () => {
    const { page, problems, close } = await open("#/p/chat/prod/files/global%3Amain");
    const files = page.getByRole("table", { name: "Files" });
    await expect.poll(() => files.locator("tbody tr").count()).toBe(4);
    await files.locator("tr", { hasText: "_storage_png" }).click();
    const img = page.getByRole("dialog").getByRole("img", { name: "Preview of _storage_png" });
    await img.waitFor();
    expect(await img.getAttribute("src")).toMatch(/^blob:/);
    // Referenced by a document: delete is disabled.
    expect(await page.getByRole("dialog").getByRole("button", { name: "Delete…" }).isDisabled()).toBe(true);
    await shot(page, "files-preview");
    await page.keyboard.press("Escape");
    await files.locator("tr", { hasText: "_storage_txt" }).click();
    await page.getByRole("dialog").locator("pre", { hasText: "hello" }).waitFor();
    await page.keyboard.press("Escape");
    for (const id of ["_storage_html", "_storage_svg"]) {
      await files.locator("tr", { hasText: id }).click();
      await page.getByRole("dialog").getByText(/No preview for this type/).waitFor();
      await page.keyboard.press("Escape");
    }
    expect(await page.evaluate(() => (window as unknown as { __xss?: number }).__xss)).toBeUndefined();
    expect(await page.locator("iframe, object, embed").count()).toBe(0);

    await page.locator("#upload").setInputFiles({ name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("uploaded bytes") });
    await page.getByText(/Uploaded notes\.txt/).waitFor();
    expect(prod.posts.at(-1)).toEqual({ path: "files/upload", body: { query: { shard: "global:main", contentType: "text/plain" }, bytes: "uploaded bytes" } });

    await files.locator("tr", { hasText: "_storage_txt" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Delete…" }).click();
    const del = page.getByRole("dialog").getByRole("button", { name: "Delete file" });
    expect(await del.isDisabled()).toBe(true);
    await page.getByRole("dialog").getByRole("textbox").fill("_storage_txt");
    await del.click();
    await page.getByText("Deleted _storage_txt").waitFor();
    expect(problems).toEqual([]);
    await close();
  });

  it("settings: a secret revealed on purpose, shown once, never stored; key rotation needs <project>/<env> on prod", async () => {
    const { page, problems, close } = await open("#/p/chat/prod/settings");
    const vars = page.getByRole("table", { name: "Environment variables" });
    await vars.getByText("SMTP_PASSWORD").waitFor();
    // Managed names cannot be revealed.
    expect(await vars.locator("tr", { hasText: "EMBER_PROJECT" }).getByRole("button").count()).toBe(0);
    await vars.locator("tr", { hasText: "SMTP_PASSWORD" }).getByRole("button", { name: "Reveal…" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Reveal value" }).click();
    const value = page.getByRole("dialog").getByLabel("Value of SMTP_PASSWORD");
    expect(await value.inputValue()).toBe("smtp-pass-123");
    await page.keyboard.press("Escape");
    await expect.poll(() => page.content()).not.toContain("smtp-pass-123");
    const storage = await page.evaluate(() => JSON.stringify({ ...localStorage, ...sessionStorage }));
    expect(storage).not.toContain("smtp-pass-123");
    await page.getByRole("button", { name: "Rotate JWT key…" }).click();
    const rotate = page.getByRole("dialog").getByRole("button", { name: "Rotate key" });
    expect(await rotate.isDisabled()).toBe(true);
    await page.getByRole("dialog").getByRole("textbox").fill("chat/prod");
    await rotate.click();
    await page.getByText(/JWT signing key rotated/).waitFor();
    await shot(page, "settings");
    expect(problems).toEqual([]);
    await close();
  });

  it("users: search, sessions without tokens, revoke one, sign out everywhere", async () => {
    const { page, problems, close } = await open("#/p/chat/prod/users");
    const users = page.getByRole("table", { name: "Users" });
    await expect.poll(() => users.locator("tbody tr").count()).toBe(2);
    await page.getByLabel("Search users").fill("bo@");
    await expect.poll(() => users.locator("tbody tr").count()).toBe(1);
    await page.getByLabel("Search users").fill("");
    await expect.poll(() => users.locator("tbody tr").count()).toBe(2);
    // A name with markup is text.
    await users.getByText(XSS).waitFor();
    await users.locator("tr", { hasText: "ana@acme.test" }).click();
    const sessions = page.getByRole("dialog").getByRole("table", { name: "Sessions" });
    await sessions.getByText("203.0.113.9").waitFor();
    await shot(page, "users-sessions");
    await sessions.locator("tr", { hasText: "203.0.113.9" }).getByRole("button", { name: "Revoke" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Revoke session" }).click();
    await page.getByText(/Ended 1 session of ana@acme.test; 3 live connections cut/).waitFor();
    expect(prod.posts.at(-1)).toMatchObject({ path: "auth/revoke", body: { userId: "user_ana", sessionId: "sess_1" } });
    await page.getByRole("dialog").getByRole("button", { name: "Sign out everywhere…" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Sign out everywhere" }).click();
    await page.getByText(/Ended 2 sessions/).waitFor();
    // All sessions: no sessionId; the catalog's shards go along so live sockets are cut.
    const all = prod.posts.at(-1)!.body as { userId: string; sessionId?: string; shards: string[] };
    expect(all.userId).toBe("user_ana");
    expect(all.sessionId).toBeUndefined();
    expect([...all.shards].sort()).toEqual(["global:main", "org:acme", "org:beta"]);
    expect(problems).toEqual([]);
    await close();
  });

  it("users at N Auth shards (#217 c6b): a missing shard named with k of N, no count; the cursor followed; the shard picker", async () => {
    prod.userShards({ n: 3, missing: [2] });
    try {
      const { page, problems, close } = await open("#/p/chat/prod/users");
      const users = page.getByRole("table", { name: "Users" });
      await expect.poll(() => users.locator("tbody tr").count()).toBe(2);
      await page.getByText("Partial page: 2 of 3 Auth shards answered; shard 2 did not.", { exact: false }).waitFor();
      // A partial page shows no count: a sum of the shards that answered is not the total.
      expect(await page.getByText(/\d+ users$/).count()).toBe(0);
      await shot(page, "users-shards-partial");
      // Next: the opaque cursor as the runtime answered it; shard 2's user arrives, the count with it.
      await page.getByRole("button", { name: "Next →" }).click();
      await users.getByText("cy@acme.test").waitFor();
      await page.getByText("3 users").waitFor();
      expect(await page.getByText(/Partial page/).count()).toBe(0);
      expect(prod.userQueries.at(-1)).toMatchObject({ cursor: LONG_CURSOR });
      // The picker: one shard from its first page.
      const picker = page.getByLabel("Auth shard");
      expect(await picker.locator("option").allTextContents()).toEqual(["All 3 Auth shards", "Shard 0", "Shard 1", "Shard 2"]);
      await picker.selectOption("1");
      await expect.poll(() => users.locator("tbody tr").count()).toBe(1);
      await users.getByText("bo@acme.test").waitFor();
      expect(prod.userQueries.at(-1)).toEqual({ shard: "1" });
      expect(problems).toEqual([]);
      await close();
    } finally {
      prod.userShards(null);
    }
  });

  it("users at N Auth shards against a runtime without auth/users-cursor (#217 c6b, review A m3): Next names the update, never page 1 again", async () => {
    // An older runtime reads an opaque cursor as offset 0: following it would show the first page forever.
    prod.userShards({ n: 3, missing: [2], old: true });
    clearCapabilities();
    try {
      const { page, close } = await open("#/p/chat/prod/users");
      const users = page.getByRole("table", { name: "Users" });
      await expect.poll(() => users.locator("tbody tr").count()).toBe(2);
      const asked = prod.userQueries.length;
      await page.getByRole("button", { name: "Next →" }).click();
      await page.getByText(/without \/api\/_ember\/auth\/users-cursor: update the runtime and redeploy the project/).waitFor();
      // The cursor never reached the runtime.
      expect(prod.userQueries.slice(asked)).toEqual([]);
      await close();
    } finally {
      prod.userShards(null);
      clearCapabilities();
    }
  });

  it("users at N Auth shards when the runtime's capabilities cannot be read (#217 c6b, re-check B nit 2): the cursor is not forwarded", async () => {
    prod.userShards({ n: 3, missing: [2], capsDown: true });
    clearCapabilities();
    try {
      const { page, close } = await open("#/p/chat/prod/users");
      const users = page.getByRole("table", { name: "Users" });
      await expect.poll(() => users.locator("tbody tr").count()).toBe(2);
      const asked = prod.userQueries.length;
      await page.getByRole("button", { name: "Next →" }).click();
      await page.getByText(/capabilities unavailable/).waitFor();
      expect(prod.userQueries.slice(asked)).toEqual([]);
      await close();
    } finally {
      prod.userShards(null);
      clearCapabilities();
    }
  });

  it("remote auth: users and key rotation say where auth is handled, not an error", async () => {
    prod.remoteAuth("https://origin.example");
    clearCapabilities();
    try {
      const { page, problems, close } = await open("#/p/chat/prod/users");
      const notice = page.getByRole("status").filter({ hasText: "Auth is handled elsewhere" });
      await notice.getByText(/auth is handled by https:\/\/origin\.example: users, sessions, revocation and key rotation live there/).waitFor();
      expect(await page.locator(".notice.bad").count()).toBe(0);
      await shot(page, "users-remote-auth");
      await page.goto(`${origin}/#/p/chat/prod/settings`);
      await page.getByText(/its signing keys rotate there/).waitFor();
      expect(await page.getByRole("button", { name: "Rotate JWT key…" }).count()).toBe(0);
      expect(problems).toEqual([]);
      await close();
    } finally {
      prod.remoteAuth(null);
      clearCapabilities();
    }
  });

  it("a bucketed shard catalog (#218 slice 8): the Shards screen says where the shards are, decided by the layout, never listing the catalog's sentinel rows", async () => {
    // A real bucketed environment's registry is never empty (review A on #390, A-M1): the deploy's per-kind sentinels
    // (and the root's, at a kind's first occupancy) sit in `shards`, beside a migrated environment's older rows.
    const SENTINEL = "_ember catalog moved, upgrade the ember CLI";
    const saved = reg.db.prepare("SELECT * FROM shards WHERE project = 'chat' AND env = 'prod'").all() as Array<Record<string, unknown>>;
    for (const k of ["org", "team"]) reg.db.prepare("INSERT INTO shards VALUES ('chat', 'prod', ?, ?, ?, NULL, 0, NULL, 0)").run(`${k}:${SENTINEL}`, k, SENTINEL);
    const sentinelShown = (page: Awaited<ReturnType<typeof open>>["page"]) => page.getByText(SENTINEL, { exact: false }).count();
    prod.directory("buckets");
    clearCapabilities();
    try {
      // A migrated environment: the notice, and the rows registered before the move below it; never a sentinel.
      const migrated = await open("#/p/chat/prod/shards");
      const notice = migrated.page.getByRole("status", { name: "Bucketed shard catalog" });
      await notice.getByText("This environment's shard catalog is bucketed").waitFor();
      await notice.getByText(/only the shards registered before the catalog moved appear below/).waitFor();
      await notice.getByText("ember shards ls --env prod").waitFor();
      await notice.getByText(/#333/).waitFor();
      const table = migrated.page.getByRole("table", { name: "Shards" });
      await table.getByText("org:acme").waitFor();
      expect(await sentinelShown(migrated.page)).toBe(0);
      expect(migrated.problems).toEqual([]);
      await migrated.close();
      // A born environment: only sentinel rows in D1. The notice, no table, no sentinel.
      reg.db.prepare("DELETE FROM shards WHERE project = 'chat' AND env = 'prod' AND key IS NOT ?").run(SENTINEL);
      const { page, problems, close } = await open("#/p/chat/prod/shards");
      const born = page.getByRole("status", { name: "Bucketed shard catalog" });
      await born.getByText(/none appear here/).waitFor();
      expect(await page.getByText("No shard has reported yet.").count()).toBe(0);
      expect(await page.getByRole("table", { name: "Shards" }).count()).toBe(0);
      expect(await sentinelShown(page)).toBe(0);
      // A search shows the notice too, never an empty table (N6).
      await page.getByRole("searchbox").fill("acme");
      await born.waitFor();
      expect(await page.getByRole("table", { name: "Shards" }).count()).toBe(0);
      expect(problems).toEqual([]);
      await close();
      // The `global` layout with only sentinel rows (a reset that left them): the empty list, no notice, no sentinel.
      prod.directory("global");
      clearCapabilities();
      const again = await open("#/p/chat/prod/shards");
      await again.page.getByText("No shard has reported yet.").waitFor();
      expect(await again.page.getByRole("status", { name: "Bucketed shard catalog" }).count()).toBe(0);
      expect(await sentinelShown(again.page)).toBe(0);
      expect(again.problems).toEqual([]);
      await again.close();
    } finally {
      prod.directory(null);
      clearCapabilities();
      reg.db.exec("DELETE FROM shards WHERE project = 'chat' AND env = 'prod'");
      const ins = reg.db.prepare(`INSERT INTO shards VALUES (${Object.keys(saved[0] ?? {}).map(() => "?").join(", ")})`);
      for (const r of saved) ins.run(...(Object.values(r) as Array<string | number | null>));
    }
  });

  it("declarative screens: a component's spec rendered generically — stats, filters from v.*, pages, detail, inline toggle, actions, typed confirmation", async () => {
    const { page, problems, close } = await open("#/p/chat/prod/components/org%3Aacme");
    const list = page.getByRole("table", { name: "Components with screens" });
    await list.getByText("Work pool").click();
    await page.getByRole("heading", { name: "Work pool" }).waitFor();
    expect(page.url()).toContain("/components/org%3Aacme/pool");
    // Stats from the declared query, on the picked shard.
    await page.locator(".stat", { hasText: "Succeeded" }).getByText("12").waitFor();
    expect(prod.dashQueries.find((q) => q.fn === "@pool/lib:stats")).toMatchObject({ shard: "org:acme", args: {} });
    // The table: a page of 2, user data as text, the next page through the cursor.
    const t = page.getByRole("table", { name: "Work" });
    await expect.poll(() => t.locator("tbody tr").count()).toBe(2);
    await t.locator("td", { hasText: "<img" }).first().waitFor();
    expect(await page.locator("img").count()).toBe(0);
    await page.getByRole("button", { name: "Next →" }).click();
    await expect.poll(() => t.locator("tbody tr").count()).toBe(1);
    await t.getByText("ai:summarize").waitFor();
    // A filter generated from the query's v.union of literals.
    await page.getByLabel("status").selectOption("failed");
    await page.getByRole("button", { name: "Filter" }).click();
    await t.getByText("emails:send").waitFor();
    await expect.poll(() => t.locator("tbody tr").count()).toBe(1);
    expect(prod.dashQueries.at(-1)).toMatchObject({ fn: "@pool/lib:listWork", args: { status: "failed", paginationOpts: { numItems: 2, cursor: null } } });
    await shot(page, "screens-component");
    // A row opens its detail: key/values, a timeline and the stack trace.
    await t.getByText("emails:send").click();
    const detail = page.getByRole("dialog");
    await detail.getByText("attempt 2").waitFor();
    await detail.locator("pre.stacktrace", { hasText: "SMTP down" }).waitFor();
    await shot(page, "screens-detail");
    await page.keyboard.press("Escape");
    // `k` on a focused row moves between rows: it is not the Components shortcut.
    await t.locator("tbody tr").first().focus();
    await page.keyboard.press("k");
    await page.keyboard.press("j");
    expect(page.url()).toContain("/components/org%3Aacme/pool");
    await page.getByRole("heading", { name: "Work pool" }).waitFor();
    // Inline toggle (Enter on the switch: it flips, the row's detail stays closed): the declared mutation with the
    // row's id and the new value.
    await t.getByRole("switch", { name: "Paused" }).focus();
    await page.keyboard.press("Enter");
    // `pause` is destructive on prod: the Worker's 428 opens the typed confirmation (never the row's detail).
    const typed = page.getByRole("dialog");
    await typed.getByRole("textbox").waitFor();
    expect(await typed.getByText("attempt 2").count()).toBe(0);
    await typed.getByRole("textbox").fill("pause");
    await typed.getByRole("button", { name: "Turn off" }).click();
    await expect.poll(() => prod.posts.filter((x) => x.path === "dashboards/run").length).toBe(1);
    await expect.poll(() => page.getByRole("dialog").count()).toBe(0);
    // The project still says paused (this fake never changes it): once the reload arrives, the switch shows that.
    await expect.poll(() => t.getByRole("switch", { name: "Paused" }).getAttribute("aria-checked")).toBe("true");
    expect(prod.posts.at(-1)!.body).toMatchObject({ dashboard: "pool", fn: "@pool/lib:pause", args: { id: "work_2", paused: false }, shard: "org:acme", destructive: true });
    // A row action on prod: a plain confirmation (not destructive).
    await t.getByRole("button", { name: "Cancel" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Cancel", exact: true }).last().click();
    await expect.poll(() => prod.posts.filter((x) => x.path === "dashboards/run").length).toBe(2);
    expect(prod.posts.at(-1)!.body).toMatchObject({ fn: "@pool/lib:cancel", args: { id: "work_2" } });
    // A destructive action on prod: the function's name must be typed.
    await page.getByRole("button", { name: "Cancel all" }).click();
    const confirm = page.getByRole("dialog");
    const go = confirm.getByRole("button", { name: "Cancel all" });
    expect(await go.isDisabled()).toBe(true);
    await confirm.getByRole("textbox").fill("cancelAll");
    await go.click();
    await page.getByText("Cancel all: done").waitFor();
    // The Worker checked the typed text (it answers 428 without it); the project only gets the call.
    expect(prod.posts.at(-1)!.body).toEqual({ shard: "org:acme", dashboard: "pool", fn: "@pool/lib:cancelAll", args: {}, destructive: true });
    // An action form generated from the action's args.
    await page.getByRole("button", { name: "Enqueue" }).click();
    await page.getByRole("dialog").getByLabel("label").fill("nightly");
    await page.getByRole("dialog").getByRole("button", { name: "Enqueue" }).click();
    await expect.poll(() => (prod.posts.at(-1)!.body as { fn: string }).fn).toBe("@pool/lib:enqueueTest");
    expect(prod.posts.at(-1)!.body).toMatchObject({ args: { label: "nightly" } });
    await page.getByText("Enqueue: done").waitFor();
    // The audit log has every write as dashboard.run.
    await page.keyboard.press("a");
    const audit = page.getByRole("table", { name: "Audit log" });
    await expect.poll(async () => (await audit.locator("tbody tr").allTextContents()).filter((x) => x.includes("dashboard.run")).length).toBe(4);
    expect(await page.evaluate(() => (window as unknown as { __xss?: number }).__xss)).toBeUndefined();
    expect(problems).toEqual([]);
    await close();
  });

  it("embed blocks: the sandboxed page queries, its writes are confirmed and audited, other frames are ignored", async () => {
    const { page, problems, close } = await open("#/p/chat/prod/components/org%3Aacme/lab");
    await page.getByRole("heading", { name: "Lab" }).waitFor();
    const frame = page.frameLocator('iframe[title="Playground"]');
    // The handshake: the page learns where it is and the dashboard's theme.
    await frame.getByText("lab/play on org:acme as admin").waitFor();
    await frame.locator("#theme", { hasText: /^light #/ }).waitFor();
    const iframe = page.locator('iframe[title="Playground"]');
    expect(await iframe.getAttribute("sandbox")).toBe("allow-scripts");
    // A query the block allows: the result arrives (user data stays text in the page too).
    const before = prod.dashQueries.length;
    await frame.getByRole("button", { name: "Load" }).click();
    await frame.locator("#out", { hasText: "it_1" }).waitFor();
    expect(prod.dashQueries.slice(before)).toEqual([{ fn: "@lab/lib:list", args: {}, shard: "org:acme" }]);
    // A mutation: the dashboard asks first, showing the component, the function and the args.
    const runs = () => prod.posts.filter((x) => x.path === "dashboards/run").length;
    const n0 = runs();
    await frame.getByRole("button", { name: "Add", exact: true }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByText("@lab/lib:add").waitFor();
    await dialog.getByText("from embed").waitFor();
    expect(await dialog.textContent()).toContain("lab");
    expect(runs()).toBe(n0);
    await shot(page, "embed-confirm");
    await dialog.getByRole("button", { name: "Run" }).click();
    await frame.locator("#out", { hasText: 'added "it_2"' }).waitFor();
    expect(prod.posts.at(-1)!.body).toEqual({ shard: "org:acme", dashboard: "lab", fn: "@lab/lib:add", args: { label: "from embed" }, destructive: false });
    // Declined: the page gets `cancelled`, nothing runs.
    await frame.getByRole("button", { name: "Add", exact: true }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Cancel" }).click();
    await frame.locator("#out", { hasText: "error cancelled" }).waitFor();
    expect(runs()).toBe(n0 + 1);
    // One confirmation at a time: a second write meanwhile is refused `busy`.
    await frame.getByRole("button", { name: "Add twice" }).click();
    await frame.locator("#out2", { hasText: "error busy" }).waitFor();
    expect(await page.getByRole("dialog").count()).toBe(1);
    await page.getByRole("dialog").getByRole("button", { name: "Cancel" }).click();
    await frame.locator("#out", { hasText: "error cancelled" }).waitFor();
    // Functions the block does not list (even one of the same spec), or of another kind: refused, never asked.
    await frame.getByRole("button", { name: "Secret" }).click();
    await frame.locator("#out", { hasText: "error not_allowed" }).waitFor();
    await frame.getByRole("button", { name: "As action" }).click();
    await frame.locator("#out", { hasText: "error not_allowed" }).waitFor();
    expect(prod.dashQueries.some((q) => q.fn === "@lab/lib:secret")).toBe(false);
    // A message from another frame (or the dashboard itself) is ignored: no dialog, nothing runs.
    await page.evaluate(() => {
      const f = document.createElement("iframe");
      f.name = "intruder";
      document.body.append(f);
    });
    const intruder = page.frames().find((f) => f.name() === "intruder")!;
    const forged = { ember: "dashboard-embed", v: 1, type: "request", id: "x1", op: "mutate", name: "lib:add", args: { label: "forged" } };
    await intruder.evaluate((m) => parent.postMessage(m, "*"), forged);
    await page.evaluate((m) => window.postMessage(m, "*"), forged);
    await page.waitForTimeout(300);
    expect(await page.getByRole("dialog").count()).toBe(0);
    expect(runs()).toBe(n0 + 1);
    // The sandbox: an opaque origin, no access to the dashboard's DOM, cookies or storage, and no network.
    const embedded = page.frames().find((f) => f.url().includes("/embed/"))!;
    const probe = await embedded.evaluate(async () => {
      const tryIt = (f: () => unknown) => {
        try {
          f();
          return "allowed";
        } catch {
          return "blocked";
        }
      };
      const net = await fetch("/api/me").then(
        () => "allowed",
        () => "blocked",
      );
      return { origin: self.origin, parentDoc: tryIt(() => parent.document.title), cookie: tryIt(() => document.cookie), storage: tryIt(() => localStorage.length), net };
    });
    expect(probe).toEqual({ origin: "null", parentDoc: "blocked", cookie: "blocked", storage: "blocked", net: "blocked" });
    // The theme follows the dashboard's.
    // (The toggle cycles auto → light → dark: click it until the dashboard is dark.)
    for (let i = 0; i < 3 && (await page.evaluate(() => document.documentElement.getAttribute("data-theme"))) !== "dark"; i++) await page.getByRole("button", { name: /^Theme:/ }).click();
    await frame.locator("#theme", { hasText: /^dark #/ }).waitFor();
    // The write is in the audit log as its own action.
    await page.getByRole("heading", { name: "Lab" }).click();
    await page.keyboard.press("a");
    const audit = page.getByRole("table", { name: "Audit log" });
    await expect.poll(async () => (await audit.locator("tbody tr").allTextContents()).filter((x) => x.includes("dashboard.embed.run")).length).toBe(1);
    // No script of the page was refused (its inline scripts match their hashes). The only other console errors may be
    // the probe's own fetch, refused by the page's CSP (connect-src 'none'); their wording is the browser's.
    expect(problems.some((p) => /inline script|script-src/i.test(p))).toBe(false);
    for (const p of problems) expect(p).toMatch(/\/api\/me|connect-src|Content Security Policy|Failed to fetch/i);
    await close();
  });

  it("embed blocks: a page that navigates away is cut off; the read role's writes are refused", async () => {
    const { page, close } = await open("#/p/chat/prod/components/org%3Aacme/lab", { token: "read-token-for-tests" });
    const frame = page.frameLocator('iframe[title="Playground"]');
    await frame.getByText("lab/play on org:acme as read").waitFor();
    await frame.getByRole("button", { name: "Add", exact: true }).click();
    await frame.locator("#out", { hasText: "error forbidden" }).waitFor();
    expect(await page.getByRole("dialog").count()).toBe(0);
    await frame.getByRole("button", { name: "Load" }).click();
    await frame.locator("#out", { hasText: "it_1" }).waitFor();
    const embedded = page.frames().find((f) => f.url().includes("/embed/"))!;
    await embedded.evaluate(() => void (location.href = "/embed/chat/prod/elsewhere?dashboard=lab"));
    await page.getByText("The page navigated away").waitFor();
    await close();
  });

  it("embed blocks: Refresh and another shard load the page again; a confirmed write in flight cannot be cancelled", async () => {
    const { page, close } = await open("#/p/chat/prod/components/org%3Aacme/lab");
    const frame = page.frameLocator('iframe[title="Playground"]');
    const iframe = page.locator('iframe[title="Playground"]');
    await frame.getByText("lab/play on org:acme as admin").waitFor();
    // The page's own confirmed write keeps the page (it has the answer), even while the in-flight write is held.
    await frame.getByRole("button", { name: "Slow add" }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByText("slow").waitFor();
    await dialog.getByRole("button", { name: "Run" }).click();
    await expect.poll(() => prod.held.length).toBe(1);
    // Sent: Cancel is disabled, and Escape or × do not report `cancelled` for a write that may run.
    expect(await dialog.getByRole("button", { name: "Cancel" }).isDisabled()).toBe(true);
    await page.keyboard.press("Escape");
    await dialog.getByRole("button", { name: "Close" }).click();
    await page.waitForTimeout(100);
    expect(await page.getByRole("dialog").count()).toBe(1);
    expect(await frame.locator("#out").textContent()).toBe("idle");
    const src = await iframe.getAttribute("src");
    prod.release();
    await frame.locator("#out", { hasText: 'slow "it_2"' }).waitFor();
    expect(await page.getByRole("dialog").count()).toBe(0);
    expect(await iframe.getAttribute("src")).toBe(src);
    // Refresh: a new ticket, a new page (its state is gone) and a new bridge.
    await page.getByRole("button", { name: "Refresh" }).click();
    await expect.poll(() => iframe.getAttribute("src")).not.toBe(src);
    await frame.getByText("lab/play on org:acme as admin").waitFor();
    expect(await frame.locator("#out").textContent()).toBe("idle");
    // Another shard: a new page whose context and requests both name it.
    await page.goto(`${origin}/#/p/chat/prod/components/org%3Abeta/lab`);
    await frame.getByText("lab/play on org:beta as admin").waitFor();
    const before = prod.dashQueries.length;
    await frame.getByRole("button", { name: "Load" }).click();
    await frame.locator("#out", { hasText: "it_1" }).waitFor();
    expect(prod.dashQueries.slice(before)).toEqual([{ fn: "@lab/lib:list", args: {}, shard: "org:beta" }]);
    await close();
  });

  it("a cursor that the project refuses after a deploy: the rows and a screen's table go back to their first page", async () => {
    const at = (list: Array<{ cursor?: unknown }>) => list.map((x) => x.cursor ?? null);
    prod.cursors("next");
    const { page, close } = await open("#/p/chat/prod/data/global%3Amain/messages");
    try {
      const t = page.getByRole("table", { name: "messages rows" });
      await page.getByRole("button", { name: /Next/ }).click();
      await page.getByText("page 2").waitFor();
      await expect.poll(() => at(prod.lists).at(-1)).toBe("c1");
      prod.cursors("refused");
      const lists = prod.lists.length;
      await page.getByRole("button", { name: /Next/ }).click();
      await page.getByText("page 1").waitFor();
      await t.waitFor();
      expect(at(prod.lists.slice(lists))).toEqual(["c2", null]);

      prod.cursors(null);
      await page.goto(`${origin}/#/p/chat/prod/components/org%3Aacme/pool`);
      const work = page.getByRole("table", { name: "Work" });
      await expect.poll(() => work.locator("tbody tr").count()).toBe(2);
      prod.cursors("refused");
      await page.getByRole("button", { name: "Next →" }).click();
      await expect.poll(() => at(prod.dashQueries.filter((q) => q.fn === "@pool/lib:listWork").map((q) => (q.args as { paginationOpts: { cursor: unknown } }).paginationOpts)).slice(-2)).toEqual(["2", null]);
      await page.getByText("page 1").waitFor();
      await expect.poll(() => work.locator("tbody tr").count()).toBe(2);
    } finally {
      prod.cursors(null);
    }
    await close();
  });

  it("declarative screens for the read role: the queries render, every write control is disabled", async () => {
    const { page, problems, close } = await open("#/p/chat/prod/components/org%3Aacme/pool", { token: "read-token-for-tests" });
    const t = page.getByRole("table", { name: "Work" });
    await expect.poll(() => t.locator("tbody tr").count()).toBe(2);
    expect(await page.getByRole("button", { name: "Cancel all" }).isDisabled()).toBe(true);
    expect(await t.getByRole("switch").first().isDisabled()).toBe(true);
    // Paging is a read; another shard starts on its first page (the cursor is the other shard's position).
    await page.getByRole("button", { name: "Next →" }).click();
    await expect.poll(() => prod.dashQueries.filter((q) => q.fn === "@pool/lib:listWork").at(-1)?.args).toMatchObject({ paginationOpts: { cursor: "2" } });
    await page.goto(`${origin}/#/p/chat/prod/components/org%3Abeta/pool`);
    await expect.poll(() => prod.dashQueries.filter((q) => q.fn === "@pool/lib:listWork").at(-1)).toMatchObject({ shard: "org:beta", args: { paginationOpts: { cursor: null } } });
    expect(prod.dashQueries.filter((q) => q.fn === "@pool/lib:listWork" && q.shard === "org:beta").map((q) => (q.args as { paginationOpts: { cursor: unknown } }).paginationOpts.cursor)).toEqual([null]);
    await page.getByText("page 1").waitFor();
    // The app has no screens of its own: the section says how to add them.
    await page.goto(`${origin}/#/p/chat/prod/app`);
    await page.getByText(/This app has no screens yet/).waitFor();
    expect(problems).toEqual([]);
    await close();
  });

  it("replication & outbox: each source's outbox and per-target lag, parked state; resync confirmed and audited; read role read-only", async () => {
    const { page, problems, close } = await open("#/p/chat/prod/replication");
    const auth = page.getByRole("table", { name: "Targets of auth" });
    const down = auth.locator("tr", { hasText: "org:down" });
    await down.getByText("parked").waitFor();
    // Lag: the target's acked seq against the source's, what waits and since when; the error as text.
    // A resync that failed and waits to retry says so (it keeps `snapshot = 1`), with its attempts.
    await auth.locator("tr", { hasText: "org:rebuild" }).getByText("resync retrying 3/10").waitFor();
    // One that does not answer uses up no attempt, and does not read as delivering.
    await auth.locator("tr", { hasText: "org:silent" }).getByText("no answer", { exact: true }).waitFor();
    await expect.poll(() => down.textContent()).toContain("120 / 152");
    expect(await down.textContent()).toContain("3 pending · oldest 25m");
    await down.getByText(`org:down is unreachable ${XSS}`).waitFor();
    expect(await page.locator("main img").count()).toBe(0);
    const outbox = await page.getByLabel("Outbox of auth").textContent();
    expect(outbox).toMatch(/Outbox depth3/);
    expect(outbox).toMatch(/Oldest pending25m/);
    expect(outbox).toMatch(/maxAttempts10/);
    expect(outbox).toMatch(/Parked targets1/);
    const beta = page.getByRole("table", { name: "Targets of global:main" }).locator("tr", { hasText: "org:beta" });
    await beta.getByText("retrying 2/10").waitFor();
    expect(await beta.textContent()).toContain("7 pending · oldest 1m");
    await shot(page, "replication");
    // Resync: confirmed, then sent to the project and audited.
    await down.getByRole("button", { name: "Resync org:down" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Resync", exact: true }).click();
    await page.getByText("Resync of org:down queued").waitFor();
    expect(prod.posts.at(-1)).toEqual({ path: "replicas/resync", body: { shard: "org:down", source: "auth" } });
    // While a resync is in flight its dialog stays, Esc included: the answer never lands in another target's dialog.
    await auth.locator("tr", { hasText: "org:acme" }).getByRole("button", { name: "Resync org:acme" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Resync", exact: true }).click();
    await expect.poll(() => prod.held.length).toBe(1);
    await page.keyboard.press("Escape");
    expect(await page.getByRole("dialog", { name: "Resync org:acme?" }).isVisible()).toBe(true);
    prod.release();
    await page.getByText("Resync of org:acme queued").waitFor();
    await expect.poll(() => page.getByRole("dialog").count()).toBe(0);
    await page.goto(`${origin}/#/p/chat/prod/audit`);
    await expect.poll(() => page.getByRole("table", { name: "Audit log" }).getByText("replica.resync").count()).toBe(2);
    expect(problems).toEqual([]);
    await close();
    // The read role sees the same screen, without the resync.
    const r = await open("#/p/chat/prod/replication", { token: "read-token-for-tests" });
    await r.page.getByRole("table", { name: "Targets of auth" }).getByText("org:down", { exact: true }).waitFor();
    expect(await r.page.getByRole("button", { name: /^Resync/ }).count()).toBe(0);
    expect(r.problems).toEqual([]);
    await r.close();
  });

  it("replication in the pull layout (#812): the shards that cannot apply, how many, since when and why; unknown is never shown as fine", async () => {
    const now = Date.now();
    const shard = (o: Record<string, unknown>) => ({ error: { code: "ValidationError", message: `refused ${XSS}` }, since: now - 3 * 3_600_000, at: now - 60_000, failures: 14, held: { tl: [1, "a"], seq: 70 }, wants: { tl: [2, "b"], seq: 77 }, nextAt: now + 3_600_000, ...o });
    const at = async (v: unknown) => {
      prod.failing(v);
      const { page, problems, close } = await open("#/p/chat/prod/replication");
      const panel = page.locator('section[aria-labelledby="source-global:main"]');
      await panel.getByText("The shards fetch their changes from R2").waitFor();
      return { page, panel, end: async () => (expect(problems).toEqual([]), close()) };
    };
    try {
      let s = await at({ count: 1000, more: true, shards: [shard({ shard: "org:bad" }), shard({ shard: "org:new", held: null, nextAt: null, since: now - 60_000 })] });
      await s.panel.getByText("1,000 or more shards cannot apply the replicated changes").waitFor();
      const table = s.page.getByRole("table", { name: "Shards that cannot apply" });
      const bad = await table.locator("tr", { hasText: "org:bad" }).textContent();
      expect(bad).toContain("70 / 77 of a new lineage");
      expect(bad).toContain(`ValidationError: refused ${XSS}`);
      expect(bad).toContain("3h");
      expect(await table.locator("tr", { hasText: "org:new" }).textContent()).toMatch(/no copy \/ 77.*at its next check/);
      expect(await s.page.locator("main img").count()).toBe(0);
      await s.panel.getByText("The 2 listed are not all of them.").waitFor();
      await shot(s.page, "replication-pull");
      await s.end();
      s = await at({ count: 0, more: false, shards: [] });
      await s.panel.getByText("No shard reports that it cannot apply its changes.").waitFor();
      expect(await s.panel.getByRole("alert").count()).toBe(0);
      await s.end();
      s = await at({ error: "replicated tables: R2 did not answer" });
      await s.panel.getByRole("alert").getByText("Unknown whether every shard can apply its changes").waitFor();
      expect(await s.panel.getByText("No shard reports").count()).toBe(0);
      await s.end();
    } finally {
      prod.failing(null);
    }
  });

  it("replication at N Auth shards (#217 c5b2): one panel per Auth shard with its tables, a silent shard reported, a resync sent to `auth`", async () => {
    prod.authShards(true);
    try {
      const { page, problems, close } = await open("#/p/chat/prod/replication");
      const t3 = page.getByRole("table", { name: "Targets of auth:3" });
      await t3.getByText("org:t3", { exact: true }).waitFor();
      // Each source's section is labelled by its heading (`aria-labelledby`).
      const panel = page.locator('section[aria-labelledby="source-auth:3"]');
      expect(await panel.textContent()).toContain("Auth shard 3 (organizations)");
      expect(await panel.textContent()).toContain("tables: auth:member");
      // A shard that did not answer is its own panel's error; the others still render.
      await page.locator('section[aria-labelledby="source-auth:1"]').getByText("Auth shard 1 did not answer in time").waitFor();
      await page.getByRole("table", { name: "Targets of auth" }).getByText("org:down", { exact: true }).waitFor();
      // The runtime knows `auth`, never `auth:3`: it routes the target to its home.
      await t3.getByRole("button", { name: "Resync org:t3" }).click();
      await page.getByRole("dialog").getByRole("button", { name: "Resync", exact: true }).click();
      await page.getByText("Resync of org:t3 queued").waitFor();
      expect(prod.posts.at(-1)).toEqual({ path: "replicas/resync", body: { shard: "org:t3", source: "auth" } });
      // `fx:3` is not an Auth shard: its own tables, no Auth label, its resync sent under its own name.
      const fx = page.locator('section[aria-labelledby="source-fx:3"]');
      expect(await fx.textContent()).toContain("tables: fx:rates");
      expect(await fx.textContent()).not.toContain("Auth shard");
      await page.getByRole("table", { name: "Targets of fx:3" }).getByRole("button", { name: "Resync org:fx" }).click();
      await page.getByRole("dialog").getByRole("button", { name: "Resync", exact: true }).click();
      await page.getByText("Resync of org:fx queued").waitFor();
      expect(prod.posts.at(-1)).toEqual({ path: "replicas/resync", body: { shard: "org:fx", source: "fx:3" } });
      expect(problems).toEqual([]);
      await close();
    } finally {
      prod.authShards(false);
    }
  });

  it("storage cleanup: R2 orphans scanned page by page with totals, selected ones deleted after the typed confirmation; stuck uploads queued for GC", async () => {
    const { page, problems, close } = await open("#/p/chat/prod/storage");
    const before = prod.posts.length;
    await page.getByRole("button", { name: "Scan bucket" }).click();
    const table = page.getByRole("table", { name: "Orphans" });
    await table.getByText(ORPHANS[0]!.key).waitFor();
    await expect.poll(() => page.getByLabel("Orphan totals").textContent()).toMatch(/Orphans found2.*Orphan size2\.5 KiB.*Objects scanned5/);
    await page.getByRole("button", { name: "Scan next page" }).click();
    await table.getByText(ORPHANS[2]!.key).waitFor();
    await expect.poll(() => page.getByLabel("Orphan totals").textContent()).toMatch(/Orphans found3.*Orphan size3\.5 KiB.*Objects scanned8.*whole bucket/);
    // Listing never deletes: each scan is a dry run, one bounded page of the bucket.
    const scans = prod.posts.slice(before).filter((x) => x.path === "files/orphans");
    expect(scans.map((x) => x.body)).toEqual([
      { limit: 500, graceMs: 86_400_000, delete: false },
      { cursor: "page2", limit: 500, graceMs: 86_400_000, delete: false },
    ]);
    // Two picked; one of them got a `_files` row since the listing: the project keeps it and says why.
    await page.getByLabel(`Select ${ORPHANS[0]!.key}`).check();
    await page.getByLabel(`Select ${REFERENCED_ORPHAN}`).check();
    await page.getByRole("button", { name: "Delete selected…" }).click();
    const dialog = page.getByRole("dialog");
    const confirm = dialog.getByRole("button", { name: "Delete objects" });
    expect(await confirm.isDisabled()).toBe(true);
    await dialog.getByLabel("Type orphans to confirm").fill("orphans");
    await confirm.click();
    await page.getByText("Deleted 1 object (2.0 KiB)").waitFor();
    await page.getByText("kept: a file row has it").waitFor();
    expect(prod.posts.at(-1)).toEqual({ path: "files/orphans/delete", body: { keys: [ORPHANS[0]!.key, REFERENCED_ORPHAN], graceMs: 86_400_000 } });
    await expect.poll(() => table.getByText(ORPHANS[0]!.key).count()).toBe(0);
    await table.getByText(REFERENCED_ORPHAN).waitFor();
    // Stuck uploads of the route's shard: a referenced one cannot be picked.
    const stuck = page.getByRole("table", { name: "Stuck files" });
    await stuck.getByText("_storage_abandoned").waitFor();
    expect(await page.getByLabel("Select _storage_used").isDisabled()).toBe(true);
    expect(await page.getByLabel("Stuck totals").textContent()).toMatch(/Stuck rows2.*1 referenced/);
    await page.getByLabel("Select _storage_abandoned").check();
    await page.getByRole("button", { name: "Queue 1 for GC…" }).click();
    await dialog.getByLabel("Type global:main to confirm").fill("global:main");
    await dialog.getByRole("button", { name: "Queue for GC" }).click();
    await page.getByText("Queued 1 for GC").waitFor();
    expect(prod.posts.at(-1)).toEqual({ path: "files/stuck/delete", body: { shard: "global:main", ids: ["_storage_abandoned"], graceMs: 86_400_000 } });
    await shot(page, "storage");
    await page.goto(`${origin}/#/p/chat/prod/audit`);
    const audit = page.getByRole("table", { name: "Audit log" });
    await audit.getByText("file.orphans_delete").waitFor();
    await audit.getByText("file.stuck_delete").waitFor();
    expect(problems).toEqual([]);
    await close();
  });

  it("storage cleanup: a scan with a silent shard confirms nothing; stuck uploads page by page, the selection per page, totals fresh after a GC", async () => {
    const { page, problems, close } = await open("#/p/chat/prod/storage/org:pages");
    await page.getByLabel("Grace period").selectOption({ label: "1 hour" });
    await page.getByRole("button", { name: "Scan bucket" }).click();
    await page.getByText("org:down could not answer (unreachable)").waitFor();
    await page.getByText("No orphans confirmed: some shards did not answer (above).").waitFor();
    expect(await page.getByText("No orphans in the bucket.").count()).toBe(0);
    const stuck = page.getByRole("table", { name: "Stuck files" });
    await stuck.getByText("_storage_p00").waitFor();
    await expect.poll(() => page.getByLabel("Stuck totals").textContent()).toMatch(/Stuck rows51/);
    // Picked on page one, then the page changes: the pick does not travel to a page where it is not shown.
    await page.getByLabel("Select _storage_p00").check();
    await page.getByRole("button", { name: "Next →" }).click();
    await stuck.getByText("_storage_p50").waitFor();
    await page.getByLabel("Select _storage_p50").check();
    await page.getByRole("button", { name: "Queue 1 for GC…" }).click();
    await page.getByRole("dialog").getByLabel("Type org:pages to confirm").fill("org:pages");
    await page.getByRole("dialog").getByRole("button", { name: "Queue for GC" }).click();
    await page.getByText("Queued 1 for GC").waitFor();
    expect(prod.posts.at(-1)).toEqual({ path: "files/stuck/delete", body: { shard: "org:pages", ids: ["_storage_p50"], graceMs: 3_600_000 } });
    // Back on page one with fresh totals (the later page has none and is empty now).
    await page.getByText("page 1", { exact: true }).waitFor();
    await expect.poll(() => page.getByLabel("Stuck totals").textContent()).toMatch(/Stuck rows50/);
    await stuck.getByText("_storage_p00").waitFor();
    expect(problems).toEqual([]);
    await close();
  });

  it("logs: text search, level, function and time range over the received window, and the NDJSON export of the matches", async () => {
    const { page, problems, close } = await open("#/p/chat/prod/logs");
    await page.getByText(/cannot be searched server-side/).waitFor();
    await page.getByRole("button", { name: "Start" }).click();
    const log = page.getByRole("log", { name: "Log events" });
    await log.getByText("rooms:list").waitFor();
    await log.getByText("messages:send", { exact: true }).waitFor();
    const count = page.getByRole("search", { name: "Search the received logs" }).locator("[aria-live]");
    await page.getByLabel("Search logs").fill("ROOMS");
    await expect.poll(() => count.textContent()).toBe("1 of 2 events");
    expect(await log.getByText("messages:send", { exact: true }).count()).toBe(0);
    await page.getByLabel("Search logs").fill("");
    await page.getByLabel("Level").selectOption("error");
    await expect.poll(() => count.textContent()).toBe("1 of 2 events");
    await log.getByText(`messages:send failed for ${XSS}`).waitFor();
    expect(await log.getByText("rooms:list").count()).toBe(0);
    await page.getByLabel("Level").selectOption("any");
    await page.getByLabel("Search by function").fill("rooms:");
    await expect.poll(() => count.textContent()).toBe("1 of 2 events");
    await page.getByLabel("Search by function").fill("");
    await page.getByLabel("Time range").selectOption("1m");
    await expect.poll(() => count.textContent()).toBe("2 of 2 events");
    // Export what the search matches: the errors, one JSON object per line, as text (no query-string secrets).
    await page.getByLabel("Level").selectOption("error");
    const [dl] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: "Export NDJSON" }).click()]);
    expect(dl.suggestedFilename()).toMatch(/^logs-chat-prod-.+\.ndjson$/);
    const text = readFileSync((await dl.path())!, "utf8");
    const lines = text.trimEnd().split("\n").map((l) => JSON.parse(l) as { outcome: string; head: string; lines: Array<{ message?: string }> });
    expect(lines).toHaveLength(1);
    expect(lines[0]!.lines.some((l) => l.message === `messages:send failed for ${XSS}`)).toBe(true);
    expect(text).not.toContain("SECRET");
    await shot(page, "logs-search");
    await page.getByRole("button", { name: "Stop" }).click();
    expect(problems).toEqual([]);
    await close();
  });

  it("function runner: history in this browser, re-run, copy as cURL (no real token) and as TypeScript", async () => {
    const { page, problems, close } = await open("#/p/chat/prod/functions/auth%3Awhoami");
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin });
    await page.getByText("No runs of this function from this browser yet.").waitFor();
    await page.getByLabel("Arguments JSON").fill(`{"q": "it's \\"quoted\\""}`);
    await page.getByRole("button", { name: "Run query" }).click();
    await page.locator(".result").waitFor();
    const hist = page.getByRole("table", { name: "Run history" });
    await hist.getByText(`{"q":"it's \\"quoted\\""}`).first().waitFor();
    const stored = (await page.evaluate(() => localStorage.getItem("ember-dashboard-runs"))) ?? "";
    expect(stored).toContain("auth:whoami");
    for (const secret of ["admin-token-for-tests", "proj-admin", "csrf"]) expect(stored).not.toContain(secret);
    // Other args in the form; re-running the entry sends the entry's.
    await page.getByLabel("Arguments JSON").fill(`{"other": 1}`);
    const before = prod.posts.length;
    await hist.getByRole("button", { name: /^Re-run/ }).first().click();
    await expect.poll(() => prod.posts.length).toBe(before + 1);
    expect(prod.posts.at(-1)).toEqual({ path: "run", body: { shard: "global:main", fn: "auth:whoami", args: { q: `it's "quoted"` } } });
    await expect.poll(() => hist.locator("tbody tr").count()).toBe(2);
    expect(JSON.parse(await page.getByLabel("Arguments JSON").inputValue())).toEqual({ q: `it's "quoted"` });
    // Copy as cURL: the environment's URL, the admin token as a placeholder.
    await page.getByRole("button", { name: "Copy as cURL" }).click();
    const curl = (await page.getByLabel("cURL snippet").textContent()) ?? "";
    expect(curl).toContain("'https://ember-chat-prod.acme.workers.dev/api/_ember/run'");
    expect(curl).toContain(`Bearer $EMBER_ADMIN_TOKEN`);
    for (const secret of ["admin-token-for-tests", "proj-admin", "read-token-for-tests"]) expect(curl).not.toContain(secret);
    expect(curl).toContain(`--data-raw '{"shard":"global:main","fn":"auth:whoami","args":{"q":"it'\\''s \\"quoted\\""}}'`);
    await page.getByRole("dialog").getByRole("button", { name: "Copy", exact: true }).click();
    await page.getByText("Copied cURL").first().waitFor();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(curl);
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "Copy as TypeScript" }).click();
    expect(await page.getByLabel("TypeScript snippet").textContent()).toContain(`await client.query(api.auth.whoami, {\n  q: "it's \\"quoted\\"",\n});`);
    await shot(page, "runner-history");
    expect(problems).toEqual([]);
    await close();
  });

  it("command palette: choosing the route already shown reloads its data and closes", async () => {
    const { page, problems, close } = await open("#/p/chat/prod/replication");
    await page.getByRole("table", { name: "Targets of auth" }).waitFor();
    const loads = () => prod.calls.filter((c) => c === "GET replicas").length;
    const before = loads();
    const dialog = page.getByRole("dialog", { name: "Command palette" });
    const box = dialog.getByRole("combobox", { name: "Go to" });
    await page.keyboard.press("Control+k");
    await box.waitFor();
    await box.pressSequentially("Replication");
    await dialog.getByRole("option", { name: /^Replication/ }).first().waitFor();
    await page.keyboard.press("Enter");
    await dialog.waitFor({ state: "hidden" });
    await expect.poll(loads).toBe(before + 1);
    expect(page.url()).toMatch(/#\/p\/chat\/prod\/replication$/);
    await page.getByRole("table", { name: "Targets of auth" }).waitFor();
    expect(problems).toEqual([]);
    await close();
  });

  it("read role sees no write controls; the Worker refuses its writes anyway", async () => {
    const { page, close } = await open("#/p/chat/prod/shards/org%3Abeta", { token: "read-token-for-tests" });
    await page.getByText("Re-runs since boot").waitFor();
    expect(await page.getByRole("button", { name: "Record bookmark" }).count()).toBe(0);
    expect(await page.getByRole("button", { name: "Restore…" }).count()).toBe(0);
    const status = await page.evaluate(async () => {
      const r = await fetch("/api/bookmark", { method: "POST", headers: { authorization: "Bearer read-token-for-tests", "content-type": "application/json" }, body: JSON.stringify({ project: "chat", env: "prod", shard: "org:beta" }) });
      return r.status;
    });
    expect(status).toBe(403);
    await close();
  });

  it("a shard that the catalog does not list is opened only on purpose, from the picker, a link or the runner (#1156)", async () => {
    const before = prod.calls.length;
    /** What the project was asked of `shard`, but for whether it exists. */
    const of = (shard: string) => prod.calls.slice(before).filter((c) => c.endsWith(`?${shard}`) && !c.startsWith("GET shards/exists"));
    const { page, problems, close } = await open("#/p/chat/prod/shards");
    await page.getByRole("table", { name: "Shards" }).waitFor();
    await page.keyboard.press("/");
    await page.keyboard.type("org:zztypo");
    await page.keyboard.press("Enter");
    const ask = page.getByRole("alert");
    await ask.getByText("The shard catalog does not list org:zztypo").waitFor();
    await shot(page, "shard-new");
    // Another section of the same shard asks too.
    await page.goto(`${origin}/#/p/chat/prod/data/org%3Azztypo`);
    await ask.getByText("The shard catalog does not list org:zztypo").waitFor();
    expect(of("org:zztypo")).toEqual([]);
    await ask.getByRole("button", { name: "Open it", exact: true }).click();
    await expect.poll(() => of("org:zztypo").length).toBeGreaterThan(0);
    // Asked once: it is open now, wherever it is looked at.
    await page.goto(`${origin}/#/p/chat/prod/shards/org%3Azztypo`);
    await page.getByRole("complementary", { name: "Shard org:zztypo" }).waitFor();

    // A kind that the app does not declare: the project refuses it, but for a page that was told to open it.
    await page.goto(`${origin}/#/p/chat/prod/data/nokind%3Aa`);
    await ask.getByText("The app does not declare its kind").waitFor();
    // A catalog that cannot say keeps nobody out.
    await page.goto(`${origin}/#/p/chat/prod/data/${encodeURIComponent("org:??")}`);
    await ask.getByText("org:?? may not exist").waitFor();
    expect([...of("nokind:a"), ...of("org:??")]).toEqual([]);
    await ask.getByRole("button", { name: "Open it anyway" }).click();
    await expect.poll(() => of("org:??").length).toBeGreaterThan(0);
    await page.goto(`${origin}/#/p/chat/prod/shards/nokind%3Aa`);
    await ask.getByRole("button", { name: "Open it anyway" }).click();
    // (Its status: an answer, not the refusal.)
    await page.locator(".stat-label", { hasText: "Size" }).waitFor();

    // The runner: a query on a shard that it would create asks, though a query asks nothing elsewhere.
    const posts = prod.posts.length;
    await page.goto(`${origin}/#/p/chat/prod/functions/auth%3Awhoami`);
    await page.getByLabel("Shard", { exact: true }).fill("org:zzrun");
    await page.getByRole("button", { name: "Run query" }).click();
    await page.getByRole("dialog").getByText("The shard catalog does not list org:zzrun").waitFor();
    expect(prod.posts.length).toBe(posts);
    await page.getByRole("dialog").getByRole("button", { name: "Run query" }).click();
    await page.locator(".result").waitFor();
    expect(prod.posts.at(-1)).toEqual({ path: "run", body: { shard: "org:zzrun", fn: "auth:whoami", args: {} } });
    await page.getByLabel("Shard", { exact: true }).fill("nokind:run");
    await page.getByRole("button", { name: "Run query" }).click();
    await page.getByRole("dialog").getByText("The app does not declare its kind").waitFor();
    await page.getByRole("dialog").getByRole("button", { name: "Run query" }).click();
    await expect.poll(() => prod.posts.at(-1)).toEqual({ path: "run", body: { shard: "nokind:run", fn: "auth:whoami", args: {} } });
    expect(problems).toEqual([]);
    await close();
  });

  it("an older runtime shows 'update the runtime' and the rest keeps working; dark theme", async () => {
    const { page, problems, close } = await open("#/p/chat/dev/shards/global%3Amain", { scheme: "dark" });
    await page.getByText("Update the runtime").first().waitFor();
    // Status (level 1) still renders.
    await page.locator(".stat-label", { hasText: "Size" }).waitFor();
    const bg = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
    expect(bg).toBe("rgb(17, 16, 15)");
    await shot(page, "outdated-dark");
    await page.keyboard.press("t"); // auto → light
    await expect.poll(() => page.evaluate(() => document.documentElement.dataset.theme)).toBe("light");
    expect(problems).toEqual([]);
    await close();
  });

  it("writes without the CSRF token, or from another origin, never reach the project", async () => {
    const before = prod.posts.length + dev.posts.length;
    const { page, close } = await open("#/p/chat/dev/health");
    // Same origin, signed in, but no X-Ember-Csrf: refused.
    const same = await page.evaluate(async () => {
      const r = await fetch("/api/bookmark", { method: "POST", headers: { authorization: "Bearer admin-token-for-tests", "content-type": "application/json" }, body: JSON.stringify({ project: "chat", env: "dev", shard: "org:beta" }) });
      return [r.status, ((await r.json()) as { error: { code: string } }).error.code];
    });
    expect(same).toEqual([403, "bad_csrf"]);
    await close();
    // Another origin (localhost vs 127.0.0.1): a JSON write needs a preflight, which the API never grants.
    const ctx = await browser.newContext();
    const evil = await ctx.newPage();
    await evil.goto(`${origin.replace("127.0.0.1", "localhost")}/`);
    const cross = await evil.evaluate(async (target) => {
      try {
        await fetch(`${target}/api/bookmark`, { method: "POST", headers: { authorization: "Bearer admin-token-for-tests", "content-type": "application/json" }, body: "{}" });
        return "sent";
      } catch {
        return "blocked";
      }
    }, origin);
    expect(cross).toBe("blocked");
    expect(prod.posts.length + dev.posts.length).toBe(before);
    await ctx.close();
  });
});
