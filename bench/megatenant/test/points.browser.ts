import { existsSync } from "node:fs";
import { createServer } from "node:http";
import { once } from "node:events";
import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { chromium } from "playwright-core";
import { expect, it, onTestFinished } from "vitest";
import { pointBundle } from "../points.ts";

declare const fixture: typeof import("./point-page.ts");

async function site() {
  const server = createServer((_, res) => res.writeHead(200, { "Content-Type": "text/html" }).end("<!doctype html>"));
  onTestFinished(() => { server.close(); });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("Missing loopback port");
  return `http://127.0.0.1:${addr.port}`;
}

const optional = process.env.EMBER_REQUIRE_BROWSER !== "1" && !existsSync(chromium.executablePath());
it.skipIf(optional)("enforces preflight and reads batch fallback and mutations across four SQLite owners", async () => {
  const script = await pointBundle("browser-worker");
  const bundle = await build({ absWorkingDir: import.meta.dirname, entryPoints: ["point-page.ts"],
    bundle: true, write: false, format: "iife", globalName: "fixture", platform: "browser",
    target: "es2022", conditions: ["@freecorps/ember-source", "browser"] });
  const browser = await chromium.launch();
  onTestFinished(() => browser.close());
  const allowed = await site(), barred = await site();
  const mf = new Miniflare(convertV4MiniflareOptions({ host: "127.0.0.1", logRequests: false,
    workers: [{ name: "points", modules: true, script, compatibilityDate: "2026-10-01", compatibilityFlags: ["nodejs_compat"],
      bindings: { PAGE: allowed },
      durableObjects: { POINTS: { className: "PointOwner", useSQLite: true, unsafePreventEviction: true } } }] }));
  onTestFinished(() => mf.dispose());
  const url = (await mf.ready).origin;
  const control = async (path: string) => {
    const reply = await mf.dispatchFetch(url + path);
    if (!reply.ok) throw new Error(await reply.text());
    return reply.json();
  };
  const ids = await control("/setup") as string[];
  expect(new Set(ids).size).toBe(4);
  const page = await browser.newPage();
  const visit = async (origin: string) => {
    await page.goto(origin);
    await page.addScriptTag({ content: bundle.outputFiles[0]!.text });
  };
  const input = { url, id: ids[0]! };
  // The SDK alone cannot distinguish this denial from losing a committed
  // response. Check what Chromium actually sent before switching origin.
  await visit(barred);
  expect(await page.evaluate(({ url, id }) => fixture.denied(url, id, "point-fixture"), input))
    .toEqual({ code: "network_error", outcome: "unknown" });
  expect(await control("/audit")).toMatchObject({
    traffic: [{ origin: barred, method: "OPTIONS", path: "/api/mutation", status: 204 }],
    loads: 0, metrics: { mutation: { ownerCalls: 0 } },
  });
  await visit(allowed);
  expect(await page.evaluate(({ url, id }) => fixture.denied(url, id, "invalid"), input))
    .toEqual({ code: "unauthenticated", outcome: "rejected" });
  expect(await control("/audit")).toMatchObject({ loads: 0, metrics: { mutation: { ownerCalls: 0 } } });

  const result = await page.evaluate(({ url, ids }) => fixture.points(url, ids), { url, ids });
  const rows = (n: number) => ids.map(id => ({ id, n, user: "user" }));
  expect(result.before).toMatchObject(rows(0));
  expect(result.writes).toEqual(ids.map(_id => ({ _id, n: 1 })));
  expect(result.after).toMatchObject(rows(1));
  const audit = await control("/audit") as { traffic: { origin: string; method: string; path: string; status: number }[] };
  expect(audit).toMatchObject({
    loads: 1,
    metrics: { query: { ownerCalls: 8, loads: 1 }, mutation: { ownerCalls: 4, hits: 4 } },
    owners: ids.map(() => ({ received: { gets: 2, patches: 1, replays: 0, refused: 0 }, values: [1] })),
  });
  const sent = audit.traffic.filter(t => t.method === "POST");
  expect(sent.every(t => t.origin === allowed)).toBe(true);
  expect(sent.map(t => t.path + " " + t.status)).toEqual([
    "/api/mutation 401", "/api/query/batch 404", ...ids.map(() => "/api/query 200"),
    ...ids.map(() => "/api/mutation 200"), ...ids.map(() => "/api/query 200"),
  ]);
});
