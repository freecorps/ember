// The E2EE client plugin and `e2eeMultiTab` in a real browser (headless Chromium through playwright-core; reuses an
// installed Playwright browser, skipped when there is none; EMBER_REQUIRE_BROWSER=1 makes a missing one fail). Two
// tabs of one origin (the browser's WebCrypto and BroadcastChannel), each with its own in-page fake server seeded
// with the same envelopes (sealed here, in Node):
//   - tab A unlocks with its keys; tab B, locked, gets them from A over the channel (sealed to its ephemeral key)
//     and decodes the same documents; nothing is written to localStorage, sessionStorage nor IndexedDB;
//   - a changed `ct` (same docId and iv) fails GCM in the browser, never a cache hit;
//   - a decryption in flight across lock() is dropped (E2eeLocked cancelled), and lock() in one tab locks the other
//     (keys zeroized, no plaintext shown); a sign-out in B locks A.
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { dirname, extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { chromium, type Browser, type Page } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { encodeJson } from "@freecorps/ember-client";
import { e2eeClient } from "../../src/client-plugin.ts";
import { pub } from "../chains.ts";
import { api, client, manifest, server, SHARD, world } from "../client-world.ts";

const here = dirname(fileURLToPath(import.meta.url));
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

describe.skipIf(!hasBrowser)("e2ee client plugin and multiTab in Chromium", () => {
  let dir = "";
  let http: Server;
  let browser: Browser;
  let origin = "";

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "ember-e2ee-browser-"));
    await build({
      entryPoints: { page: join(here, "page.ts") },
      bundle: true,
      format: "esm",
      platform: "browser",
      target: "es2022",
      outdir: dir,
      conditions: ["@freecorps/ember-source", "browser", "import"],
      logLevel: "error",
    });
    writeFileSync(join(dir, "index.html"), `<!doctype html><meta charset="utf-8"><script type="module" src="./page.js"></script>`);
    const types: Record<string, string> = { ".js": "text/javascript", ".html": "text/html" };
    http = createServer((rq, rs) => {
      const file = join(dir, new URL(rq.url ?? "/", "http://x").pathname.replace(/^\/$/, "/index.html"));
      if (!file.startsWith(dir) || !existsSync(file)) return void rs.writeHead(404).end();
      rs.writeHead(200, { "content-type": types[extname(file)] ?? "application/octet-stream" }).end(readFileSync(file));
    });
    await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));
    origin = `http://127.0.0.1:${(http.address() as { port: number }).port}`;
    browser = await chromium.launch({ headless: true });
  }, 60_000);

  afterAll(async () => {
    await browser?.close();
    http?.close();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  // `f` is one of the literal conditions below, evaluated in the page as an expression (no `new Function` here).
  const waitFor = (p: Page, f: string, timeout = 10_000) => p.waitForFunction(`((t) => ${f})(globalThis.t)`, undefined, { timeout });

  it("unlock shared in RAM, GCM on tampering, in-flight lock dropped, lock and sign-out in every tab", async () => {
    // Envelopes sealed in Node by a writer of the same org.
    const w = world();
    const s = server();
    const writer = e2eeClient({ manifest });
    w.fill(writer.keyring);
    writer.unlock({ userId: "ana", org: w.verify() });
    const c = client(s, [writer.plugin]);
    const ids: string[] = [];
    for (const subject of ["first", "second", "third"]) ids.push(await c.mutation(api.messages.send, { mailboxId: "mbx_1", folder: "inbox", subject, body: `b ${subject}` }));
    const rows = s.rows(SHARD, "messages");
    // One more the tabs never see on their servers: decrypted only in the in-flight check below.
    const extraId = await c.mutation(api.messages.send, { mailboxId: "mbx_1", folder: "inbox", subject: "never shown", body: "x" });
    const extra = s.rows(SHARD, "messages").find((r) => r._id === extraId)!;
    c.close();
    const start = encodeJson({ name: `e2ee-${Date.now()}`, manifest, links: w.org.chain, creator: pub(w.ana.master), rows });
    const secrets = encodeJson([...w.secrets]);

    const ctx = await browser.newContext();
    const tab = async () => {
      const page = await ctx.newPage();
      const errors: string[] = [];
      page.on("pageerror", (e) => errors.push(String(e)));
      page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
      await page.goto(`${origin}/`);
      await page.waitForFunction(() => !!(globalThis as { t?: unknown }).t, undefined, { timeout: 10_000 }).catch((e: unknown) => {
        throw new Error(`page did not start: ${errors.join(" | ") || String(e)}`);
      });
      await page.evaluate((x) => (globalThis as any).t.start(x), start);
      return { page, errors };
    };
    const a = await tab();
    await a.page.evaluate((x) => (globalThis as any).t.unlock(x), secrets);
    await waitFor(a.page, `t.last()?.status === "success"`);
    expect(await a.page.evaluate(() => (globalThis as any).t.last().subjects)).toEqual(["first", "second", "third"]);

    // Tab B: locked, asks A over the channel, decodes the same documents.
    const b = await tab();
    await waitFor(b.page, `!t.locked() && t.last()?.status === "success"`);
    expect(await b.page.evaluate(() => (globalThis as any).t.last().subjects)).toEqual(["first", "second", "third"]);
    // Keys only in RAM: nothing in Web Storage nor IndexedDB of the origin.
    expect(await b.page.evaluate(() => (globalThis as any).t.storage())).toEqual({ local: [], session: [], idb: [] });

    // Optimistic update in plaintext; the server stores an envelope only. A rowdiff patch and paginate() decode.
    expect(await b.page.evaluate(() => (globalThis as any).t.optimistic("typed in B"))).toEqual({ optimistic: true, shown: "typed in B", storedSubject: null, sealed: true });
    expect(await b.page.evaluate((id) => (globalThis as any).t.patchAndPaginate(id), ids[0])).toEqual(["first", "second", "third", "typed in B"]);

    // A changed ct (same docId, iv): GCM fails, no cache hit.
    await b.page.evaluate((id) => (globalThis as any).t.tamper(id), ids[1]);
    await waitFor(b.page, `t.last()?.status === "error"`);
    expect(await b.page.evaluate(() => (globalThis as any).t.last())).toMatchObject({ status: "error", code: "E2eeDecryptFailed", subjects: null });
    await b.page.evaluate(([id, env]) => (globalThis as any).t.restore(id, env), [ids[1], encodeJson(rows[1]!._e2ee)] as const);
    await waitFor(b.page, `t.last()?.status === "success"`);

    // A decryption in flight across a lock() in B: dropped, never plaintext. B is locked now: A locks too.
    const fresh = encodeJson([extra]);
    expect(await b.page.evaluate((x) => (globalThis as any).t.inflight(x), fresh)).toEqual({ code: "E2eeLocked", reason: "cancelled" });
    await waitFor(a.page, `t.locked() && t.keys() === 0 && t.last()?.status === "error"`);
    expect(await a.page.evaluate(() => (globalThis as any).t.last())).toMatchObject({ code: "E2eeLocked", subjects: null });
    expect(await b.page.evaluate(() => (globalThis as any).t.keys())).toBe(0);

    // A unlocks again; B (waiting) gets the keys back; then a sign-out in B locks A.
    await a.page.evaluate((x) => (globalThis as any).t.unlock(x), secrets);
    await waitFor(b.page, `!t.locked() && t.last()?.status === "success"`);
    await b.page.evaluate(() => (globalThis as any).t.signOut());
    await waitFor(a.page, `t.locked() && t.keys() === 0`);
    expect(await a.page.evaluate(() => (globalThis as any).t.storage())).toEqual({ local: [], session: [], idb: [] });
    expect([...a.errors, ...b.errors]).toEqual([]);
    console.log(`[browser] ${await b.page.evaluate(() => navigator.userAgent)}\n  e2ee: unlock shared between 2 tabs in RAM; tamper → E2eeDecryptFailed; lock and sign-out in both`);
    await ctx.close();
  }, 60_000);
});
