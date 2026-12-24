import { existsSync } from "node:fs";
import { chromium, type Page } from "playwright-core";

const executable = (() => {
  try {
    return chromium.executablePath();
  } catch {
    return "";
  }
})();
export const hasBrowser = !!executable && existsSync(executable);
if (!hasBrowser && process.env.EMBER_REQUIRE_BROWSER === "1") throw new Error("EMBER_REQUIRE_BROWSER is set but playwright-core finds no Chromium; run `npx playwright-core install chromium`");

/** What the page asked for, and what came over its sockets. */
export function watch(page: Page) {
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
