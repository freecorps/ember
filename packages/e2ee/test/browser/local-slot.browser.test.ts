// The Web local slot in a real browser (headless Chromium through playwright-core; reuses an installed Playwright
// browser, skipped when there is none; EMBER_REQUIRE_BROWSER=1 makes a missing one fail): `webLocalSlot()` over the
// default `indexedDbStore()`, with the browser's own WebCrypto and IndexedDB (#203, PR 4):
//   - save → reload the page → load gives the same secrets back (the CryptoKey survives in IndexedDB);
//   - the raw record holds a non-extractable AES-GCM CryptoKey: `exportKey` refuses ("raw" and "jwk"), and the stored
//     ciphertext + iv carry none of the secrets' bytes;
//   - remove clears it.
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { dirname, extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { chromium, type Browser } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { decodeJson, encodeJson } from "@freecorps/ember-client";
import { generateHpkeKeyPair, generateSigningKeyPair, HPKE_CLASSIC, hex, randomBytes } from "../../src/crypto/index.ts";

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

describe.skipIf(!hasBrowser)("the Web local slot in Chromium (non-extractable CryptoKey in IndexedDB)", () => {
  let dir = "";
  let http: Server;
  let browser: Browser;
  let origin = "";

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "ember-e2ee-local-slot-"));
    await build({
      entryPoints: { page: join(here, "local-slot-page.ts") },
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

  it("save → reload → load; the stored key is non-extractable and the record holds no secret byte; remove clears it", async () => {
    const umk = randomBytes(32);
    const signing = generateSigningKeyPair("classic");
    const enc = generateHpkeKeyPair(HPKE_CLASSIC);
    const secrets = { userId: "ana", umk, device: { deviceId: "ana-laptop", name: "Laptop", signing: { suite: "classic", secretKey: signing.secretKey, publicKey: signing.publicKey }, enc: { kem: "x25519", secretKey: enc.secretKey, publicKey: enc.publicKey } } };
    const ctx = await browser.newContext();
    try {
      const page = await ctx.newPage();
      const ready = async () => {
        await page.goto(`${origin}/`);
        await page.waitForFunction("!!globalThis.t");
      };
      await ready();
      await page.evaluate((x) => (globalThis as unknown as { t: { save(s: string): Promise<void> } }).t.save(x), encodeJson(secrets));
      // A new page load: nothing in memory, only what IndexedDB kept.
      await page.reload();
      await page.waitForFunction("!!globalThis.t");
      const back = decodeJson(await page.evaluate(() => (globalThis as unknown as { t: { load(u: string): Promise<string> } }).t.load("ana"))) as { umk: Uint8Array; deviceId: string; signing: Uint8Array };
      expect(hex(back.umk)).toBe(hex(umk));
      expect(back.deviceId).toBe("ana-laptop");
      expect(hex(back.signing)).toBe(hex(signing.publicKey));
      expect(decodeJson(await page.evaluate(() => (globalThis as unknown as { t: { load(u: string): Promise<string> } }).t.load("bob")))).toBeNull();

      const rec = decodeJson(await page.evaluate(() => (globalThis as unknown as { t: { inspect(u: string): Promise<string> } }).t.inspect("ana"))) as {
        v: number;
        isCryptoKey: boolean;
        extractable: boolean;
        algorithm: string;
        usages: string[];
        exportRefused: boolean;
        jwkRefused: boolean;
        stored: string;
      };
      expect(rec).toMatchObject({ v: 1, isCryptoKey: true, extractable: false, algorithm: "AES-GCM", usages: ["decrypt", "encrypt"], exportRefused: true, jwkRefused: true });
      for (const secret of [umk, signing.secretKey, enc.secretKey]) {
        // No 8-byte window of any secret appears in the stored ciphertext or iv.
        const h = hex(secret);
        for (let i = 0; i + 16 <= h.length; i += 2) expect(rec.stored.includes(h.slice(i, i + 16))).toBe(false);
      }
      expect(rec.stored).not.toContain(hex(new TextEncoder().encode("ana-laptop")));

      await page.evaluate(() => (globalThis as unknown as { t: { remove(u: string): Promise<void> } }).t.remove("ana"));
      expect(decodeJson(await page.evaluate(() => (globalThis as unknown as { t: { inspect(u: string): Promise<string> } }).t.inspect("ana")))).toBeNull();
      expect(decodeJson(await page.evaluate(() => (globalThis as unknown as { t: { load(u: string): Promise<string> } }).t.load("ana")))).toBeNull();
    } finally {
      await ctx.close();
    }
  }, 60_000);
});
