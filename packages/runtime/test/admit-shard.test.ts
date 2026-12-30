/**
 * `defineApp({ admitShard })` (#1043): the app judges a shard's name before the Worker reaches it, so an invented one makes no object.
 * contracts.md "Admitting a shard". The real client's sockets: `packages/client/test/workerd/admit-shard.workerd.test.ts`.
 */
import { createExecutionContext, env, listDurableObjectIds, waitOnExecutionContext } from "cloudflare:test";
import { defineApp, type AdmitShard } from "@freecorps/ember-server";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { getEmberConfig, setEmberConfig, type EmberAuthHook } from "../src/config.ts";
import { createEmberWorker, type EmberWorker } from "../src/worker.ts";
import { input } from "./worker.ts";

const original = getEmberConfig();
afterAll(() => setEmberConfig(original));

const asked: Array<Record<string, unknown>> = [];
const told: string[] = [];
beforeEach(() => void (asked.length = told.length = 0));
const withApp = (admitShard?: AdmitShard, auth?: EmberAuthHook): EmberWorker => {
  const app = defineApp({ ...(admitShard ? { admitShard } : {}), onError: (r) => void told.push(`${r.fn} ${r.code}`) });
  const worker = createEmberWorker({ ...input, ...(auth ? { auth } : {}), app: Object.assign(Object.create(Object.getPrototypeOf(input.app!)), input.app, { ...(admitShard ? { admitShard } : {}), onError: app.onError }) });
  setEmberConfig(original);
  return worker;
};
/** An organization's shard is its members'. */
const members = withApp((identity, { kind, key, shard, via, env }) => {
  asked.push({ subject: identity?.subject ?? null, kind, key, shard, via, env: typeof env });
  return kind !== "org" || identity?.claims?.org === key;
});

const ns = (env as unknown as { SHARD: DurableObjectNamespace }).SHARD;
const exists = async (shard: string) => (await listDurableObjectIds(ns)).some((x) => x.equals(ns.idFromName(shard)));
async function call(worker: EmberWorker, path: string, init: RequestInit = {}) {
  const ctx = createExecutionContext();
  const res = await worker.fetch(new Request(`https://ember.test${path}`, init), env as never, ctx);
  const body = res.webSocket ? null : await res.text();
  await waitOnExecutionContext(ctx);
  return { status: res.status, body: body ? (JSON.parse(body) as { error?: { code: string; message: string } }) : null, res };
}
const post = (body: unknown, token?: string): RequestInit => ({ method: "POST", headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });
const list = { fn: "messages:list", args: { channel: "c" } };

/** Each way for a client to name a shard over HTTP. */
const WAYS: Array<[string, (shard: string, token?: string) => [string, RequestInit], via: string]> = [
  ["a query", (shard, t) => ["/api/query", post({ ...list, shard }, t)], "http"],
  ["a batch", (shard, t) => ["/api/query/batch", post({ shard, queries: [list] }, t)], "http"],
  ["a mutation", (shard, t) => ["/api/mutation", post({ fn: "messages:send", args: { channel: "c", body: "x" }, shard }, t)], "http"],
  ["an action", (shard, t) => ["/api/action", post({ fn: "typed:viaAction", args: { channel: "c" }, shard }, t)], "http"],
  ["a function's own route", (shard, t) => [`/api/query/messages:list?shard=${shard}`, post({ channel: "c" }, t)], "http"],
  ["a cached query", (shard, t) => [`/api/query/cached:list?args=%7B%22channel%22%3A%22c%22%7D&shard=${shard}`, t ? { headers: { authorization: `Bearer ${t}` } } : {}], "http"],
  ["an upload's bytes", (shard) => [`/api/storage/put?shard=${shard}&id=_storage_x&token=y`, { method: "PUT", body: "x" }], "upload"],
  ["an upload's confirmation", (shard) => ["/api/storage/confirm", post({ shard, storageId: "_storage_x", token: "y" })], "upload"],
];

describe("admitShard", () => {
  it.each(WAYS)("%s to an invented name: 403, and no object is made", async (_, request, via) => {
    const org = crypto.randomUUID();
    for (const token of [undefined, "org:eve:another", "sess:eve:1:1"]) {
      const r = await call(members, ...request(`org:${org}`, token));
      expect([r.status, r.body?.error?.code]).toEqual([403, "shard_refused"]);
    }
    expect(asked[0]).toEqual({ subject: null, kind: "org", key: org, shard: `org:${org}`, via, env: "object" });
    expect(await exists(`org:${org}`)).toBe(false);
  });

  it.each(WAYS.filter(([, , via]) => via === "http"))("%s of a member goes through", async (_, request) => {
    const org = crypto.randomUUID();
    const r = await call(members, ...request(`org:${org}`, `org:ana:${org}`));
    expect(r.body?.error?.code).not.toBe("shard_refused");
    expect(r.status).not.toBe(403);
    expect(asked.map((a) => a.subject)).toEqual(["ana"]);
  });

  it("only `true` admits; a promise is awaited; a throw is a 503, told to onError, and reaches no shard", async () => {
    const org = crypto.randomUUID();
    const ask = (worker: EmberWorker) => call(worker, "/api/query", post({ ...list, shard: `org:${org}` }));
    for (const no of [1, "yes", undefined, Promise.resolve("true")]) expect((await ask(withApp(() => no as never))).status).toBe(403);
    const down = await ask(withApp(async () => Promise.reject(new Error("the list could not be read"))));
    expect([down.status, down.body?.error?.code, down.res.headers.get("retry-after")]).toEqual([503, "unavailable", "1"]);
    expect(told).toEqual(["messages:list unavailable"]);
    expect(await exists(`org:${org}`)).toBe(false);
    expect((await ask(withApp(async () => true))).status).toBe(200);
  });

  it("a token that is not verified yet wakes nothing: no pre-warm while it is looked up", async () => {
    // A session's token is looked up over the network, and without `admitShard` the shard is woken meanwhile.
    const auth: EmberAuthHook = { verify: () => null, fetch: () => null };
    const made: boolean[] = [];
    for (const worker of [withApp(undefined, auth), withApp((i, r) => (asked.push({ i, ...r }), true), auth)]) {
      const org = crypto.randomUUID();
      const r = await call(worker, "/api/mutation", post({ fn: "messages:send", args: { channel: "c", body: "x" }, shard: `org:${org}` }, "session.".padEnd(40, "x")));
      expect(r.status).toBe(401);
      made.push(await exists(`org:${org}`));
    }
    expect(made).toEqual([true, false]);
    expect(asked).toEqual([]);
  });

  it("a refused socket opens to say why, and ends", async () => {
    const org = crypto.randomUUID();
    const { res } = await call(members, `/ws?shard=org:${org}`, { headers: { upgrade: "websocket" } });
    expect([res.status, res.headers.get("sec-websocket-protocol")]).toEqual([101, null]);
    const got = new Promise((ok) => res.webSocket!.addEventListener("message", (e) => ok(JSON.parse(e.data as string))));
    const end = new Promise((ok) => res.webSocket!.addEventListener("close", (e) => ok(e.code)));
    res.webSocket!.accept();
    expect(await got).toMatchObject({ t: "err", code: "shard_refused" });
    expect(await end).toBe(1008);
    expect(await exists(`org:${org}`)).toBe(false);
  });
});
