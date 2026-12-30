// `"workersDev": "admin"` (#1044, admin-host.ts): on the address that `EMBER_ADMIN_HOST` names, only the operators' API answers.
import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { httpActionGeneric, httpRouter } from "@freecorps/ember-server";
import { expect, it } from "vitest";
import { createEmberWorker, type EmberWorker } from "../src/worker.ts";
import plain, { input } from "./worker.ts";

const HOST = "ember-app-prod.acme.workers.dev";
/** Any other binding or secret asked for throws (but the switches of the metrics, which are read first). */
const nothing = new Proxy({}, {
  get(_, k) {
    if (k === "EMBER_ADMIN_HOST") return HOST;
    if (k === "EMBER_TRACE" || k === "EMBER_METRICS") return undefined;
    throw new Error(`asked for ${String(k)}`);
  },
});

async function call(url: string, init: RequestInit = {}, bindings: object = nothing, worker: EmberWorker = plain) {
  const ctx = createExecutionContext();
  const res = await worker.fetch(new Request(url, init), bindings as never, ctx);
  const body = await res.text();
  await waitOnExecutionContext(ctx);
  return { status: res.status, body };
}
const post = (body: unknown): RequestInit => ({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const LIST = post({ fn: "messages:list", args: { channel: "c" }, shard: "org:admin-host" });
const ROUTES: [string, RequestInit?][] = [
  ["/"],
  ["/health"],
  ["/ws?shard=org:admin-host", { headers: { upgrade: "websocket" } }],
  ["/api/query", LIST],
  ["/api/query", { method: "OPTIONS", headers: { origin: "https://app.example.com" } }],
  ["/api/query/batch", LIST],
  ["/api/query/messages:list?shard=org:admin-host"],
  ["/api/mutation", LIST],
  ["/api/action", LIST],
  ["/api/storage/confirm", LIST],
  ["/api/auth/jwks"],
  ["/api/auth/sign-in/email", LIST],
  ["/hooks/stripe", LIST],
  ["/api/_ember"],
  ["/api/_ember/rum", LIST],
  ["/api/_ember/../query", LIST],
  ["//api/_ember/status"],
];

it.each(ROUTES)("%s is a 404 there, before a token is read or an object woken", async (path, init) => {
  for (const host of [HOST, `${HOST.toUpperCase()}`, `${HOST}.`, `${HOST}:8443`]) expect(await call(`https://${host}${path}`, init), host).toMatchObject({ status: 404, body: expect.stringContaining("workersDev") });
});

it("the operators' API answers there, and still wants the admin token", async () => {
  const bindings = { ...env, EMBER_ADMIN_HOST: HOST };
  const status = `https://${HOST}/api/_ember/capabilities`;
  expect((await call(status, {}, bindings)).status).toBe(401);
  expect((await call(status, { headers: { authorization: "Bearer admin-secret" } }, bindings)).status).toBe(200);
});

it("every other host gets everything: a custom domain, a service binding's own URL, and a render server on the same workers.dev", async () => {
  const bindings = { ...env, EMBER_ADMIN_HOST: HOST };
  for (const host of ["api.example.com", "backend", "front.acme.workers.dev", `front-${HOST}`, `${HOST}.example.com`]) expect((await call(`https://${host}/api/query`, LIST, bindings)).status, host).toBe(200);
  // Without the setting the address is like any other.
  expect((await call(`https://${HOST}/api/query`, LIST, env)).status).toBe(200);
});

it("under a mount point the operators' API is the one below it", async () => {
  const worker = createEmberWorker({ ...input, basePath: "/ember" });
  const bindings = { ...env, EMBER_ADMIN_HOST: HOST };
  const admin = { headers: { authorization: "Bearer admin-secret" } };
  expect((await call(`https://${HOST}/ember/api/_ember/capabilities`, admin, bindings, worker)).status).toBe(200);
  expect((await call(`https://${HOST}/ember/api/query`, LIST, nothing, worker)).status).toBe(404);
  expect((await call(`https://${HOST}/api/_ember/capabilities`, admin, nothing, worker)).status).toBe(404);
});

it("a route for operators answers there, with its own method and path alone; no other route does", async () => {
  const says = (text: string) => httpActionGeneric(async (_ctx, request) => new Response(`${text}: ${request.headers.get("authorization")}`));
  const http = httpRouter()
    .route({ path: "/ops/maps", method: "POST", handler: says("maps"), adminHost: true })
    .route({ pathPrefix: "/ops/blobs/", method: "PUT", handler: says("blob"), adminHost: true })
    .route({ path: "/ops/blobs/private", method: "PUT", handler: says("private") })
    .route({ path: "/ops/off", method: "POST", handler: says("off"), adminHost: false })
    .route({ pathPrefix: "/", method: "PATCH", handler: says("any"), adminHost: true });
  const worker = createEmberWorker({ ...input, http });
  const bindings = { ...env, EMBER_ADMIN_HOST: HOST };
  const to = (method: string, path: string) => call(`https://${HOST}${path}`, { method, headers: { authorization: "Bearer narrow" } }, bindings, worker);
  // The runtime asks for no token: the handler gets the caller's.
  expect(await to("POST", "/ops/maps")).toEqual({ status: 200, body: "maps: Bearer narrow" });
  expect(await to("PUT", "/ops/blobs/abc")).toEqual({ status: 200, body: "blob: Bearer narrow" });
  expect((await to("PATCH", "/anything")).status).toBe(200);
  // Nobody asks whose session that token is: this one's lookup fails, which any other route answers with a 503.
  const down = (host: string, path: string) => call(`https://${host}${path}`, { method: "POST", headers: { authorization: "Bearer down:x" } }, bindings, worker);
  for (const host of [HOST, "api.example.com"]) expect((await down(host, "/ops/maps")).status, host).toBe(200);
  expect((await down("api.example.com", "/ops/off")).status).toBe(503);
  const refused = [["GET", "/ops/maps"], ["OPTIONS", "/ops/maps"], ["POST", "/ops/maps/"], ["PUT", "/ops/blobs/private"], ["POST", "/ops/off"], ["POST", "/hooks/stripe"]];
  // The Worker's own paths, which it would serve before the route of every path.
  for (const own of ["/api/query", "/api/query/batch", "/api/mutation", "/api/action", "/api/storage/confirm", "/api/auth/sign-in/email", "/api/_ember/rum", "/ws", "/health"]) refused.push(["PATCH", own]);
  for (const [method, path] of refused) expect(await call(`https://${HOST}${path}`, { method: method! }, nothing, worker), `${method} ${path}`).toMatchObject({ status: 404, body: expect.stringContaining("workersDev") });
  // Under a mount point, below it.
  const mounted = createEmberWorker({ ...input, http, basePath: "/ember" });
  expect((await call(`https://${HOST}/ember/ops/maps`, { method: "POST" }, bindings, mounted)).status).toBe(200);
  expect((await call(`https://${HOST}/ops/maps`, { method: "POST" }, nothing, mounted)).status).toBe(404);
});
