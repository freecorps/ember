// PR 6 done criterion, Chromium half (the Node half is test/node/search-mixed.test.ts): a MIXED table (50% of the
// documents in clear, 50% encrypted, part of them outside the local window) in a real browser (headless Chromium
// through playwright-core; skipped without a Playwright browser unless EMBER_REQUIRE_BROWSER=1):
// - the hybrid search (local FTS5 in a module Worker on sqlite-wasm `:memory:` + the server's) returns 100% of the
//   matches of both sides without duplicates, with the same snippet / highlight for an encrypted and a clear twin;
// - inspecting IndexedDB (the offline store) and OPFS shows ZERO occurrences of the encrypted documents' plaintext,
//   while the documents in clear the server stores in clear are there (the inspection is not vacuous);
// - the opt-in encrypted persistence writes only ciphertext to OPFS and restores the index after a reload;
// - lock() empties the Worker's index.
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { dirname, extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { chromium, type Browser, type Page } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { decodeJson, encodeJson } from "@freecorps/ember-client";
import { pub } from "../chains.ts";
import { manifest, setup } from "../search-world.ts";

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

const N = 60;
const WINDOW = 20;
const FILLER = "lorem ipsum dolor sit amet consectetur adipiscing elit sed do eiusmod tempor incididunt ut labore";
/** Sealed documents carry a secret marker (`segredo<i>z`), documents in clear an open one (`aberto<i>z`). */
const bodyOf = (i: number, sealed: boolean) => `${FILLER} ${i % 3 === 0 ? "fatura" : "recibo"} ${FILLER} ${sealed ? `segredo${i}z` : `aberto${i}z`}`;

type Hit = { id: string; sources: string[]; encrypted: boolean; title: string; snippet: unknown; highlight: unknown };

describe.skipIf(!hasBrowser)("hybrid search and zero plaintext at rest in Chromium", () => {
  let dir = "";
  let http: Server;
  let browser: Browser;
  let origin = "";

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "ember-e2ee-search-"));
    await build({
      entryPoints: { "search-page": join(here, "search-page.ts"), "search-worker": join(here, "search-worker.ts") },
      bundle: true,
      format: "esm",
      platform: "browser",
      target: "es2022",
      outdir: dir,
      conditions: ["@freecorps/ember-source", "browser", "import"],
      logLevel: "error",
    });
    // sqlite-wasm fetches its .wasm next to the module that loads it.
    copyFileSync(createRequire(import.meta.url).resolve("@sqlite.org/sqlite-wasm/sqlite3.wasm"), join(dir, "sqlite3.wasm"));
    writeFileSync(join(dir, "index.html"), `<!doctype html><meta charset="utf-8"><script type="module" src="./search-page.js"></script>`);
    const types: Record<string, string> = { ".js": "text/javascript", ".html": "text/html", ".wasm": "application/wasm" };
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
  }, 30_000);

  const waitFor = (p: Page, f: string, timeout = 15_000) => p.waitForFunction(`((t) => ${f})(globalThis.t)`, undefined, { timeout });

  it("finds every match of both sides once, keeps no plaintext on disk, persists the index encrypted", async () => {
    // The dataset, sealed in Node by a member of the org.
    const s = setup();
    const rows: Record<string, unknown>[] = [];
    const sealedIds = new Set<string>();
    const want = new Set<string>();
    for (let i = 1; i <= N; i++) {
      const sealed = i % 2 === 0;
      const r = await s.row(i, { title: sealed ? `titulo-secreto-${i}` : `titulo-${i}`, body: bodyOf(i, sealed) }, { sealed, folder: i % 4 < 2 ? "inbox" : "archive" });
      const { _creationTime: _ct, ...doc } = r;
      rows.push(doc);
      if (sealed) sealedIds.add(r._id);
      if (i % 3 === 0) want.add(r._id);
    }
    // Twins (in the window): the same text, one encrypted, one in clear.
    // The sealed twin's title is its own marker (the body must be the clear twin's, for the snippets to match), so the
    // disk inspection covers it too.
    for (const [i, sealed] of [[N + 1, true], [N + 2, false]] as const) {
      const r = await s.row(i, { title: sealed ? "twin-gemeo-secreto" : "twin", body: `${FILLER} fatura gemea ${FILLER}` }, { sealed, folder: "inbox" });
      const { _creationTime: _ct, ...doc } = r;
      rows.push(doc);
      if (sealed) sealedIds.add(r._id);
      want.add(r._id);
    }
    const windowIds = new Set(rows.slice(-WINDOW).map((r) => r._id as string));
    const start = encodeJson({ manifest, links: s.w.org.chain, creator: pub(s.w.ana.master), rows, window: WINDOW });
    const secrets = encodeJson([...s.w.secrets]);
    const plaintextOfSealed = [...[...Array(N + 1).keys()].filter((i) => i > 0 && i % 2 === 0).flatMap((i) => [`segredo${i}z`, `titulo-secreto-${i}`]), "twin-gemeo-secreto"];
    // A document in CLEAR (odd: `sealed = i % 2 === 0`), whose marker must be on disk: the inspection reads real data.
    const CLEAR = N - 1;
    expect(CLEAR % 2).toBe(1);

    const ctx = await browser.newContext();
    const open = async () => {
      const page = await ctx.newPage();
      const errors: string[] = [];
      page.on("pageerror", (e) => errors.push(String(e)));
      await page.goto(`${origin}/`);
      await page.waitForFunction(() => !!(globalThis as { t?: unknown }).t, undefined, { timeout: 15_000 }).catch((e: unknown) => {
        throw new Error(`page did not start: ${errors.join(" | ") || String(e)}`);
      });
      await page.evaluate((x) => (globalThis as any).t.start(x), start);
      await page.evaluate((x) => (globalThis as any).t.unlock(x), secrets);
      return { page, errors };
    };

    const { page, errors } = await open();
    await waitFor(page, `t.recent === ${WINDOW}`);
    expect(await page.evaluate(() => (globalThis as any).t.backfill())).toMatchObject({ state: "ready", partial: false });
    // Every encrypted document (backfill) + the documents in clear of the window (the offline tap, asynchronous).
    const indexed = sealedIds.size + [...windowIds].filter((id) => !sealedIds.has(id)).length;
    const end = Date.now() + 10_000;
    let stats = await page.evaluate(() => (globalThis as any).t.stats());
    while (stats.count !== indexed && Date.now() < end) {
      await new Promise((r) => setTimeout(r, 20));
      stats = await page.evaluate(() => (globalThis as any).t.stats());
    }
    expect(stats.count).toBe(indexed);

    const r = decodeJson(await page.evaluate(() => (globalThis as any).t.find("fatura"))) as { refused: number; hits: Hit[] };
    const ids = r.hits.map((h) => h.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(new Set(ids)).toEqual(want);
    expect(r.refused).toBe(0);
    for (const h of r.hits) {
      if (sealedIds.has(h.id)) expect(h.sources).toEqual(["local"]);
      else if (windowIds.has(h.id)) expect(h.sources).toEqual(["local", "server"]);
      else expect(h.sources).toEqual(["server"]);
      expect(h.encrypted).toBe(sealedIds.has(h.id));
    }
    expect(r.hits.some((h) => h.sources.length === 1 && h.sources[0] === "server")).toBe(true);
    const twins = r.hits.filter((h) => h.title?.startsWith("twin"));
    expect(twins).toHaveLength(2);
    expect(twins[0]!.snippet).toEqual(twins[1]!.snippet);
    expect(twins[0]!.highlight).toEqual(twins[1]!.highlight);
    // With a filter on a field in clear: both sides apply it.
    const archive = decodeJson(await page.evaluate(() => (globalThis as any).t.find("fatura", { folder: "archive" }))) as { hits: Hit[] };
    expect(archive.hits.length).toBeGreaterThan(0);
    expect(archive.hits.length).toBeLessThan(r.hits.length);

    // Zero plaintext of an encrypted document anywhere the origin stores data (IndexedDB: the offline store's values,
    // rows and queue). Documents in clear are there: the inspection reads real data.
    const disk = await page.evaluate((n) => (globalThis as any).t.disk(n), [...plaintextOfSealed, `aberto${CLEAR}z`]);
    expect(disk.idbBytes).toBeGreaterThan(10_000);
    for (const secret of plaintextOfSealed) expect(disk.hits[secret], secret).toBe(0);
    expect(disk.hits[`aberto${CLEAR}z`]).toBeGreaterThan(0);

    // The opt-in encrypted persistence: ciphertext pages on OPFS, still not one plaintext byte.
    const key = [...Array(32).keys()].map((i) => (i * 37 + 11) & 255);
    const persisted = await page.evaluate((k) => (globalThis as any).t.persist(k), key);
    expect(persisted.opened).toEqual({ restored: false });
    expect(persisted.saved.written).toBeGreaterThan(0);
    // OPFS holds no plaintext at all, of the encrypted documents nor of the clear ones (the index pages are sealed).
    const disk2 = await page.evaluate((n) => (globalThis as any).t.disk(n), [...plaintextOfSealed, "fatura", "gemea", "lorem", "aberto1z", "docs_"]);
    expect(disk2.opfsFiles).toBeGreaterThan(1);
    for (const secret of plaintextOfSealed) expect(disk2.hits[secret], secret).toBe(0);
    for (const word of ["fatura", "gemea", "lorem", "aberto1z", "docs_"]) expect(disk2.opfsHits[word], word).toBe(0);
    expect(errors).toEqual([]);
    await page.close();

    // Reload: the index comes back from OPFS (no backfill), decrypted in the Worker's RAM.
    const again = await open();
    const restored = await again.page.evaluate((k) => (globalThis as any).t.restore(k), key);
    expect(restored).toEqual({ restored: true });
    const local = (await again.page.evaluate(() => (globalThis as any).t.localOnly("fatura"))) as string[];
    expect(new Set(local)).toEqual(new Set([...want].filter((id) => sealedIds.has(id) || windowIds.has(id))));
    // lock(): the Worker's index is purged (and the persistence key dropped).
    await again.page.evaluate(() => (globalThis as any).t.lock());
    expect(await again.page.evaluate(() => (globalThis as any).t.stats())).toMatchObject({ count: 0, status: { state: "idle" } });
    expect(again.errors).toEqual([]);
    await ctx.close();
  });
});
