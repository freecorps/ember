// The app in a real browser against a real runtime: headless Chromium (playwright-core; reuses an installed Playwright
// browser, skipped when there is none; EMBER_REQUIRE_BROWSER=1 makes a missing one fail, as in CI) and the app's
// Worker on Miniflare/workerd (the bundle `ember deploy` uploads). The page runs the app's client modules with the
// browser's WebCrypto, a Worker with sqlite-wasm for the local search index, and Better Auth through the same origin.
//   - sign up, set up encryption (scrypt, vault, sigchain), create the org (sigchain, epoch, policy, keybox);
//   - an encrypted document written and read in clear, while the server's own answer holds only `_e2ee`;
//   - notes in clear, then the policy encrypts notes, then a sealed one: the hybrid search finds all three (the server
//     two, the local index all), the sealed one only locally;
//   - lock(): nothing readable; a reload (nothing kept) unlocks with the passphrase from the vault;
//   - nothing of any plaintext persisted: Web Storage read whole, no IndexedDB database and no OPFS file (and every
//     record and file that would exist is read and searched).
import { copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { chromium, type Browser, type Page } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { front, startRuntime, type Runtime } from "./runtime.ts";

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

type T = Record<string, (...a: never[]) => unknown>;

describe.skipIf(!hasBrowser)("the encrypted org in Chromium, against the real runtime", () => {
  let runtime: Runtime;
  let site: { origin: string; close(): void };
  let browser: Browser;
  let dir = "";

  beforeAll(async () => {
    runtime = await startRuntime();
    dir = mkdtempSync(join(tmpdir(), "ember-e2ee-page-"));
    await build({
      entryPoints: { page: join(here, "page.ts"), "search-worker": join(here, "search-worker.ts") },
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
    const types: Record<string, string> = { ".js": "text/javascript", ".wasm": "application/wasm" };
    const files = new Map<string, [string, Uint8Array]>([["/index.html", ["text/html", new TextEncoder().encode(`<!doctype html><meta charset="utf-8"><script type="module" src="./page.js"></script>`)]]]);
    for (const f of readdirSync(dir)) files.set(`/${f}`, [types[extname(f)] ?? "application/octet-stream", readFileSync(join(dir, f))]);
    site = await front(runtime, files);
    browser = await chromium.launch({ headless: true });
  }, 180_000);

  afterAll(async () => {
    await browser?.close();
    site?.close();
    await runtime?.stop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }, 60_000);

  const open = async (ctx: Awaited<ReturnType<Browser["newContext"]>>) => {
    const page = await ctx.newPage();
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(String(e)));
    await page.goto(`${site.origin}/`);
    await page.waitForFunction(() => !!(globalThis as { t?: unknown }).t, undefined, { timeout: 15_000 }).catch((e: unknown) => {
      throw new Error(`page did not start: ${errors.join(" | ") || String(e)}`);
    });
    return { page, errors };
  };
  const t = <K extends string>(page: Page, name: K, ...args: unknown[]) => page.evaluate(([n, a]) => ((globalThis as unknown as { t: T }).t[n as string] as (...x: unknown[]) => unknown)(...(a as unknown[])), [name, args] as const);

  it("unlock, encrypted write and read, hybrid search over mixed notes, lock and unlock again", async () => {
    const ctx = await browser.newContext();
    const { page, errors } = await open(ctx);
    const email = `ana-${Date.now()}@example.test`;
    const passphrase = "a long passphrase only ana knows";
    await t(page, "signUp", email);
    expect(await t(page, "onboard", passphrase)).toBe(24); // the Recovery Key's 24 words, shown once
    const orgId = (await t(page, "createOrg")) as string;

    const title = `board-minutes-${Math.random().toString(36).slice(2, 8)}`;
    await t(page, "addDoc", title, "the acquisition target is Globex");
    expect(await t(page, "docs")).toEqual([{ title, body: "the acquisition target is Globex", encrypted: true }]);
    const raw = (await t(page, "rawDocs")) as string;
    expect(raw).toContain("_e2ee");
    expect(raw).not.toContain(title);
    expect(raw).not.toContain("Globex");

    // Mixed notes: two in clear (the policy encrypts docs only), then the admin encrypts notes and adds a third.
    const word = `kiwi${Math.random().toString(36).slice(2, 7)}`;
    await t(page, "addNote", `${word} first, in clear`);
    await t(page, "addNote", `${word} second, in clear`);
    await t(page, "encryptNotes");
    await t(page, "addNote", `${word} third, sealed`);
    expect(((await t(page, "notes")) as { encrypted: boolean }[]).map((n) => n.encrypted).sort()).toEqual([false, false, true]);
    const found = (await t(page, "search", word)) as { indexed: number; hits: { text: string; encrypted: boolean; sources: string[] }[]; serverError: unknown };
    expect(found.serverError).toBeNull();
    expect(found.indexed).toBe(3);
    const byText = Object.fromEntries(found.hits.map((h) => [h.text, h]));
    expect(Object.keys(byText).sort()).toEqual([`${word} first, in clear`, `${word} second, in clear`, `${word} third, sealed`].sort());
    expect(byText[`${word} third, sealed`]).toMatchObject({ encrypted: true, sources: ["local"] });
    expect(byText[`${word} first, in clear`]).toMatchObject({ encrypted: false, sources: ["local", "server"] });

    // lock(): keys and decrypted cache gone, nothing readable.
    expect(await t(page, "lock")).toBe("no org open");
    expect(await t(page, "docs")).toBe("E2eeLocked");
    // Nothing of any plaintext persisted by the origin: Web Storage holds the session token (not key material), and
    // there is no IndexedDB database and no OPFS file at all (the local index lives in the Worker's memory). Every
    // record and file that exists is read and searched anyway.
    const stored = (await t(page, "persisted")) as { text: string; idb: string[]; opfs: string[] };
    expect(stored.text).toContain("ember.session=");
    expect(stored.idb).toEqual([]);
    expect(stored.opfs).toEqual([]);
    for (const s of [title, "Globex", word, passphrase]) expect(stored.text).not.toContain(s);

    // A reload: nothing in memory. The passphrase opens the vault (checked against the chain), the org opens again.
    await page.reload();
    await page.waitForFunction(() => !!(globalThis as { t?: unknown }).t);
    await t(page, "signIn", email);
    expect(await t(page, "unlock", "not the passphrase")).toBe("E2eeDecryptFailed");
    expect(await t(page, "unlock", passphrase)).toBe("ok");
    expect(await t(page, "openOrg", orgId)).toBe("ok");
    expect(await t(page, "docs")).toEqual([{ title, body: "the acquisition target is Globex", encrypted: true }]);
    expect(errors).toEqual([]);
    await ctx.close();
  }, 180_000);
});
