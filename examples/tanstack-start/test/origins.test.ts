// `defineApp({ origins })` (#729) in a browser: pages of two origins, neither of them Ember's, against the Worker that
// `ember deploy` uploads. One is in the list, the other is not.
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, type Browser, type Page } from "playwright-core";
import { build } from "vite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildWorker } from "../../../packages/cli/src/build.ts";
import { codegen } from "../../../packages/cli/src/codegen/index.ts";
import { loadProject } from "../../../packages/cli/src/config.ts";
import { startLocal } from "../../../packages/cli/src/local.ts";
import { sourceResolve } from "../../../vitest.shared.mjs";
import { freePort } from "./app.ts";
import { hasBrowser, watch } from "./chromium.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "origins");
const ADMIN = "admin-secret";
let ember: string;
let listed: string;
let unlisted: string;
const stops: (() => unknown)[] = [];

beforeAll(async () => {
  const state = mkdtempSync(join(tmpdir(), "ember-origins-"));
  stops.push(() => rmSync(state, { recursive: true, force: true }));
  const project = loadProject(ROOT);
  (project as { stateDir: string }).stateDir = state;
  const { loaded } = await codegen(project);
  const worker = await buildWorker(project, { outDir: join(state, "build"), loaded });
  const page = await build({ root: ROOT, configFile: false, logLevel: "error", ...sourceResolve, build: { write: false, lib: { entry: "page.ts", formats: ["iife"], name: "page" } } });
  const script = (page as { output: { code: string }[] }[])[0]!.output[0]!.code;
  const serve = async () => {
    const server: Server = createServer((rq, rs) => {
      const js = rq.url === "/page.js";
      rs.writeHead(200, { "content-type": js ? "text/javascript" : "text/html" }).end(js ? script : '<!doctype html><link rel="icon" href="data:,"><script src="/page.js"></script>');
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    stops.push(() => (server.close(), server.closeAllConnections()));
    return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  };
  [listed, unlisted] = [await serve(), await serve()];
  const port = await freePort();
  ember = `http://127.0.0.1:${port}`;
  const { mf } = await startLocal(project, worker, { port, persist: false, vars: { EMBER_ADMIN_TOKEN: ADMIN, WEB_URL: listed } });
  stops.push(() => mf.dispose());
});
afterAll(async () => {
  for (const stop of stops.reverse()) await stop();
});

const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(`${ember}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
const cookieOf = (r: Response) => r.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
let n = 0;
async function signedUp() {
  const account = { email: `v${++n}@origins.test`, password: "correct horse" };
  const answer = await post("/api/auth/sign-up/email", { ...account, name: "Ana" }, { origin: ember });
  expect(answer.status).toBe(200);
  const cookie = cookieOf(answer);
  const { token } = (await (await fetch(`${ember}/api/auth/token`, { headers: { cookie } })).json()) as { token: string };
  return { account, cookie, token };
}

describe("Better Auth, through the Worker", () => {
  it("takes a listed origin for the address to go to after a sign-in, and no other", async () => {
    const { account } = await signedUp();
    const to = async (callbackURL: string) => {
      const answer = await post("/api/auth/sign-in/email", { ...account, callbackURL }, { origin: ember });
      return [answer.status, ((await answer.json()) as { code?: string; url?: string }).code ?? "in"];
    };
    expect(await to(`${listed}/after`)).toEqual([200, "in"]);
    expect(await to(`${unlisted}/after`)).toEqual([403, "INVALID_CALLBACK_URL"]);
  });

  it("takes a call with the session's cookie from a listed origin, and from no other", async () => {
    const { cookie } = await signedUp();
    const from = async (origin: string) => {
      const answer = await post("/api/auth/update-user", { name: "Bia" }, { origin, cookie });
      return [answer.status, answer.headers.get("access-control-allow-origin")];
    };
    // (Its page still cannot read the answer.)
    expect(await from(listed)).toEqual([200, null]);
    expect(await from(unlisted)).toEqual([403, null]);
  });
});

describe.skipIf(!hasBrowser)("a page on another origin, in Chromium", () => {
  let browser: Browser;
  beforeAll(async () => void (browser = await chromium.launch()));
  afterAll(() => browser?.close());

  const open = async (origin: string) => {
    const page = await (await browser.newContext()).newPage();
    const seen = watch(page);
    await page.goto(origin);
    return { page, seen };
  };
  const run = <T>(page: Page, name: string, ...args: unknown[]) =>
    page.evaluate(([f, a]) => (globalThis as unknown as Record<string, (...x: unknown[]) => unknown>)[f as string]!(...(a as unknown[])), [name, args]) as Promise<T>;

  /** Each route, asked as a form could (no preflight) and as Ember's clients do. */
  const requests = (token: string): [string, RequestInit][] => {
    const auth = { authorization: `Bearer ${token}` };
    const json = { ...auth, "content-type": "application/json", "x-ember-shard": "global:main" };
    return [
      ["query", { fn: "notes:mine", args: {} }],
      ["query/batch", { queries: [{ fn: "notes:mine", args: {} }] }],
      ["mutation", { fn: "notes:add", args: { text: "x" } }],
      ["action", { fn: "notes:shout", args: { text: "x" } }],
      ["query/notes/mine", {}],
      ["mutation/notes/add", { text: "x" }],
      ["action/notes/shout", { text: "x" }],
    ].flatMap(([path, body]): [string, RequestInit][] => [
      [`${ember}/api/${path as string}`, { method: "POST", body: JSON.stringify(body) }],
      [`${ember}/api/${path as string}`, { method: "POST", headers: json, body: JSON.stringify(body) }],
      [`${ember}/api/${path as string}`, { headers: auth }],
    ]);
  };

  it("calls a query, a mutation and an action, and reads the code of an error", async () => {
    const { token } = await signedUp();
    const { page, seen } = await open(listed);
    expect(await run(page, "calls", ember, token)).toEqual({
      mutation: null,
      query: ["one"],
      action: "ONE",
      live: "TWO",
      subscribed: ["one"],
      error: { code: "TooLong", data: { max: 5 } },
    });
    // The line of the refused mutation's own status, and none of CORS.
    expect(seen.errors).toEqual([expect.stringContaining("the server responded with a status of 4")]);
    expect((await run<unknown[]>(page, "read", requests(token))).filter((r) => typeof r !== "number")).toEqual([]);
  });

  it("follows no redirect (#731): nobody else is asked, and the first value comes over the socket", async () => {
    const { token } = await signedUp();
    expect((await post("/api/mutation", { fn: "notes:add", args: { text: "one" } }, { authorization: `Bearer ${token}` })).status).toBe(200);
    // Both allow the page's origin, so that Chromium itself would follow.
    const cors = { "access-control-allow-origin": listed, "access-control-allow-headers": "authorization, content-type", "access-control-allow-methods": "POST" };
    const asked: Record<"front" | "other", string[]> = { front: [], other: [] };
    const serve = async (name: "front" | "other", status: number, headers: Record<string, string>) => {
      const server = createServer((rq, rs) => {
        asked[name].push(`${rq.method} ${rq.url}`);
        rs.writeHead(rq.method === "OPTIONS" ? 204 : status, rq.method === "OPTIONS" ? cors : { ...cors, ...headers }).end(rq.method === "OPTIONS" ? undefined : '{"ok":true,"value":"not Ember\'s"}');
      });
      server.on("upgrade", (rq, socket, head) => {
        const { hostname, port } = new URL(ember);
        const up = connect(Number(port), hostname, () => {
          const lines = rq.rawHeaders.flatMap((h, i) => (i % 2 ? [] : [`${h}: ${rq.rawHeaders[i + 1]}`]));
          up.write([`${rq.method} ${rq.url} HTTP/1.1`, ...lines, "", ""].join("\r\n"));
          up.write(head);
          socket.pipe(up).pipe(socket);
        });
        for (const [a, b] of [[socket, up], [up, socket]] as const) a.on("error", () => b.destroy()).on("close", () => b.destroy());
        stops.push(() => up.destroy());
      });
      await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
      stops.push(() => (server.close(), server.closeAllConnections()));
      return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    };
    const other = await serve("other", 200, {});
    const front = await serve("front", 307, { location: `${other}/?token=secret` });
    const { page } = await open(listed);
    expect(await run(page, "redirected", front, token)).toEqual({
      action: expect.objectContaining({ code: "bad_response", outcome: "unknown", message: "a redirect, not an answer of Ember's" }),
      subscribed: ["one"],
    });
    expect(asked.front).toEqual(["OPTIONS /api/action", "POST /api/action", "OPTIONS /api/query", "POST /api/query"]);
    expect(asked.other).toEqual([]);
  });

  it("can read none of them when it is not listed", async () => {
    const { token } = await signedUp();
    const { page } = await open(unlisted);
    const all = requests(token);
    expect(await run(page, "read", all)).toEqual(all.map(() => "refused"));
  });

  it("reads no admin endpoint and nothing of Better Auth, listed or not", async () => {
    const { token } = await signedUp();
    const headers = { authorization: `Bearer ${ADMIN}` };
    expect((await fetch(`${ember}/api/_ember/shards`, { headers })).status).toBe(200);
    const closed: [string, RequestInit][] = [
      [`${ember}/api/_ember/shards`, { headers }],
      [`${ember}/api/_ember/shards`, {}],
      [`${ember}/api/auth/get-session`, { credentials: "include" }],
      [`${ember}/api/auth/token`, { headers: { authorization: `Bearer ${token}` } }],
    ];
    for (const origin of [listed, unlisted]) {
      const { page } = await open(origin);
      expect(await run(page, "read", closed)).toEqual(closed.map(() => "refused"));
    }
  });
});
