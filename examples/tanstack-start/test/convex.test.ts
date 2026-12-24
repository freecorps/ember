// The public TanStack Start example of `@convex-dev/better-auth` (./convex, its README says what is of it), moved with
// `ember migrate convex-client` and no edit by hand but the one that the codemod asks for, against Ember's real Worker.
import { cpSync, existsSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, type Browser } from "playwright-core";
import ts from "typescript";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type ClientResult, migrateClient } from "../../../packages/cli/src/migrate-client/index.ts";
import { startApp, type App } from "./app.ts";
import { hasBrowser, watch } from "./chromium.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
let root: string;
let app: App;
let first: ClientResult;
let again: ClientResult;

beforeAll(async () => {
  // (Outside the repository, whose .gitignore would hide it from the codemod.)
  root = realpathSync(mkdtempSync(join(tmpdir(), "ember-start-convex-")));
  cpSync(join(HERE, "convex"), root, { recursive: true });
  symlinkSync(join(HERE, "../node_modules"), join(root, "node_modules"));
  writeFileSync(join(root, "src/routeTree.gen.ts"), "");
  app = await startApp({
    root,
    project: root,
    env: (ember) => ({ VITE_CONVEX_URL: ember, VITE_CONVEX_SITE_URL: ember }),
    prepare() {
      first = migrateClient({ cwd: root, force: true });
      cpSync(join(HERE, "../src/start.ts"), join(root, "src/start.ts"));
      again = migrateClient({ cwd: root, dryRun: true });
    },
  });
});
afterAll(() => app?.stop());

describe("the codemod", () => {
  it("moves every import, and has one thing to do by hand", () => {
    expect(first.files.map((f) => [f.file, f.imports])).toEqual([
      ["src/components/TodoList.tsx", 4],
      ["src/lib/auth-client.tsx", 1],
      ["src/lib/auth-server.ts", 1],
      ["src/router.tsx", 1],
      ["src/routes/__root.tsx", 2],
      ["src/routes/_authed/index.tsx", 2],
    ]);
    const findings = (r: ClientResult) => r.findings.map((f) => `${f.severity} ${f.code} ${f.file}:${f.line}`);
    const addresses = ["review env src/lib/auth-server.ts:10", "review env src/lib/auth-server.ts:11", "review env src/router.tsx:14"];
    expect(findings(first)).toEqual(["manual start src/lib/auth-server.ts:1", ...addresses]);
    expect([again.files, findings(again)]).toEqual([[], addresses]);
  });

  it("type-checks", () => {
    const config = ts.parseJsonConfigFileContent(ts.readConfigFile(join(root, "tsconfig.json"), (f) => readFileSync(f, "utf8")).config, ts.sys, root);
    const program = ts.createProgram(config.fileNames, { ...config.options, types: ["vite/client", "node"], allowImportingTsExtensions: true, customConditions: ["@freecorps/ember-source"] });
    const errors = program
      .getSourceFiles()
      .filter((f) => f.fileName.startsWith(root) && !f.fileName.includes("node_modules"))
      .flatMap((f) => [...program.getSyntacticDiagnostics(f), ...program.getSemanticDiagnostics(f)])
      .map((d) => `${d.file!.fileName}: ${ts.flattenDiagnosticMessageText(d.messageText, "\n")}`);
    expect(errors).toEqual([]);
  });
});

// Skipped without a Playwright browser, unless EMBER_REQUIRE_BROWSER=1 (CI).
describe.skipIf(!hasBrowser)("the app in Chromium", () => {
  let browser: Browser;
  beforeAll(async () => void (browser = await chromium.launch({ headless: true })));
  afterAll(() => browser?.close());

  it("signs up, renders on the server as its visitor, stays live with optimistic updates, and signs out", async () => {
    const page = await (await browser.newContext()).newPage();
    page.setDefaultTimeout(10_000);
    const seen = watch(page);
    const todos = () => page.locator("li").evaluateAll((all) => all.map((li) => [li.querySelector("span")!.textContent, ...[...li.querySelectorAll("button")].map((b) => (b.disabled ? "off" : b.textContent))]));
    const add = async (text: string) => {
      await page.fill("[name=text]", text);
      await page.getByRole("button", { name: "Add" }).click();
    };

    await page.goto(app.web);
    expect(new URL(page.url()).pathname).toBe("/sign-in");
    await page.waitForLoadState("networkidle");
    await page.fill("[name=email]", "ana@start.test");
    await page.fill("[name=password]", "correct horse");
    await page.getByRole("button", { name: "Create an account" }).click();
    await page.getByText("No todos yet").waitFor();
    expect(await page.locator("h1").textContent()).toBe("Ana");
    await add("first");
    await expect.poll(todos).toEqual([["first", "To do", "Remove"]]);

    // The page again, from the server: nothing is downloaded a second time, and no token is asked for.
    seen.http.length = seen.frames.length = 0;
    const answer = await page.reload();
    expect(await answer!.text()).toContain("first");
    expect(answer!.headers()["cache-control"]).toBe("private, no-store");
    await expect.poll(() => seen.frames.filter((f) => f.includes('"unchanged":true')).length, { timeout: 10_000 }).toBe(2);
    await page.waitForLoadState("networkidle");
    expect(seen.http).toEqual(["GET /", "GET /api/auth/get-session"]);
    expect(seen.frames.filter((f) => f.includes("first"))).toEqual([]);

    // Optimistic: each change is on the screen while the server's answers are held back.
    let held: (() => void)[] | undefined;
    let answers = 0;
    await page.routeWebSocket(app.ember.replace("http", "ws") + "/**", (ws) => {
      const server = ws.connectToServer();
      server.onMessage((m) => {
        answers += String(m).split('"t":"mres"').length - 1;
        if (held) held.push(() => ws.send(m));
        else ws.send(m);
      });
    });
    const release = () => {
      const all = held!;
      held = undefined;
      for (const send of all) send();
    };
    await page.reload();
    await page.waitForLoadState("networkidle");
    held = [];
    await add("second");
    await expect.poll(todos).toEqual([["second", "off", "off"], ["first", "To do", "Remove"]]);
    release();
    await expect.poll(todos).toEqual([["second", "To do", "Remove"], ["first", "To do", "Remove"]]);
    held = [];
    answers = 0;
    await page.locator("li", { hasText: "first" }).getByRole("button", { name: "To do" }).click();
    await page.locator("li", { hasText: "second" }).getByRole("button", { name: "Remove" }).click();
    await expect.poll(todos).toEqual([["first", "Done", "Remove"]]);
    // (Both done on the server, before the page is asked for again.)
    await expect.poll(() => answers).toBe(2);
    release();
    await page.reload();
    expect(await todos()).toEqual([["first", "Done", "Remove"]]);

    await page.waitForLoadState("networkidle");
    await page.getByRole("button", { name: "Sign out" }).click();
    await page.waitForURL("**/sign-in");
    expect(await page.content()).not.toContain("first");
    expect(seen.errors).toEqual([]);
  });
});
