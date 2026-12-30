/**
 * `defineApp({ admitShard })` (#1043): the app judges a shard's name before the Worker reaches it, so an invented one makes no object.
 * contracts.md "Admitting a shard". The real client's sockets: `packages/client/test/workerd/admit-shard.workerd.test.ts`.
 */
import { createExecutionContext, env, listDurableObjectIds, waitOnExecutionContext } from "cloudflare:test";
import { defineApp, type AdmitShard } from "@freecorps/ember-server";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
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
async function call(worker: EmberWorker, path: string, init: RequestInit = {}, vars: object = env) {
  const ctx = createExecutionContext();
  const res = await worker.fetch(new Request(`https://ember.test${path}`, init), vars as never, ctx);
  const body = res.webSocket ? null : await res.text();
  await waitOnExecutionContext(ctx);
  return { status: res.status, body: body ? (JSON.parse(body) as { error?: { code: string; message: string } }) : null, res };
}
const post = (body: unknown, token?: string): RequestInit => ({ method: "POST", headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });
const list = { fn: "messages:list", args: { channel: "c" } };

/** Each way for a client to name a shard over HTTP. */
const WAYS: Array<[string, (shard: string, token?: string) => [string, RequestInit]]> = [
  ["a query", (shard, t) => ["/api/query", post({ ...list, shard }, t)]],
  ["a batch", (shard, t) => ["/api/query/batch", post({ shard, queries: [list] }, t)]],
  ["a mutation", (shard, t) => ["/api/mutation", post({ fn: "messages:send", args: { channel: "c", body: "x" }, shard }, t)]],
  ["an action", (shard, t) => ["/api/action", post({ fn: "typed:viaAction", args: { channel: "c" }, shard }, t)]],
  ["a function's own route", (shard, t) => [`/api/query/messages:list?shard=${shard}`, post({ channel: "c" }, t)]],
  ["a cached query", (shard, t) => [`/api/query/cached:list?args=%7B%22channel%22%3A%22c%22%7D&shard=${shard}`, t ? { headers: { authorization: `Bearer ${t}` } } : {}]],
];

describe("admitShard", () => {
  it.each(WAYS)("%s to an invented name: 403, and no object is made", async (_, request) => {
    const org = crypto.randomUUID();
    for (const token of [undefined, "org:eve:another", "sess:eve:1:1"]) {
      const r = await call(members, ...request(`org:${org}`, token));
      expect([r.status, r.body?.error?.code]).toEqual([403, "shard_refused"]);
    }
    expect(asked[0]).toEqual({ subject: null, kind: "org", key: org, shard: `org:${org}`, via: "http", env: "object" });
    expect(await exists(`org:${org}`)).toBe(false);
  });

  it.each(WAYS)("%s of a member goes through", async (_, request) => {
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

  it("an upload goes with a ticket that the shard signed, and with no other", async () => {
    const org = crypto.randomUUID();
    const never = withApp((identity) => identity?.subject === "ana");
    const { value: ticket } = (await call(never, "/api/mutation", post({ fn: "files:generate", args: { size: 1 }, shard: `org:${org}` }, "good:ana"))).body as unknown as { value: { storageId: string; shard: string; token: string } };
    const put = (t: { shard: string; storageId: string; token: string }): [string, RequestInit] => [`/api/storage/put?shard=${t.shard}&id=${t.storageId}&token=${t.token}`, { method: "PUT", body: "x" }];
    const confirm = (t: { shard: string; storageId: string; token: string }): [string, RequestInit] => ["/api/storage/confirm", post(t)];
    for (const [i, way] of [put, confirm].entries()) {
      const invented = crypto.randomUUID();
      for (const t of [{ ...ticket, shard: `org:${invented}` }, { ...ticket, token: ticket.token.split(".")[0]! }, { shard: `org:${invented}`, storageId: "_storage_x", token: "y" }]) {
        const r = await call(never, ...way(t));
        expect([r.status, r.body?.error?.code]).toEqual([403, "shard_refused"]);
      }
      expect([i, (await call(never, ...way(ticket))).status, await exists(`org:${invented}`)]).toEqual([i, 200, false]);
    }
  });

  it("a stale copy asks before its refresh, and goes when the shard is admitted no more", async () => {
    let open = true;
    const worker = withApp(() => open);
    const get = async () => (await call(worker, `/api/query/cached:swr?args=%7B%22channel%22%3A%22c%22%7D&shard=${shard}`)).res;
    const shard = `org:${crypto.randomUUID()}`;
    const t0 = Date.now();
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(t0);
      expect((await get()).headers.get("x-ember-cache")).toBe("MISS");
      open = false;
      vi.setSystemTime(t0 + 1500);
      expect((await get()).headers.get("x-ember-cache")).toBe("STALE");
      expect((await get()).status).toBe(403);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a refresh whose question fails is told to onError, and leaves the copy", async () => {
    let bug = false;
    const worker = withApp(() => { if (bug) throw new Error("a bug"); return true; });
    const shard = `org:${crypto.randomUUID()}`;
    const get = async () => (await call(worker, `/api/query/cached:swr?args=%7B%22channel%22%3A%22c%22%7D&shard=${shard}`)).res.headers.get("x-ember-cache");
    const t0 = Date.now();
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(t0);
      expect(await get()).toBe("MISS");
      bug = true;
      vi.setSystemTime(t0 + 1500);
      expect([await get(), told]).toEqual(["STALE", ["cached:swr unavailable"]]);
      expect(await get()).toBe("STALE");
    } finally {
      vi.useRealTimers();
    }
  });

  it("a socket whose question fails: a 503, told to onError", async () => {
    const { status } = await call(withApp(() => { throw new Error("a bug"); }), `/ws?shard=org:${crypto.randomUUID()}`, { headers: { upgrade: "websocket" } });
    expect([status, told]).toEqual([503, ["GET /ws unavailable"]]);
  });

  it("the offered token is for the question alone: the shard is not given it, and `hello` says who the socket is", async () => {
    const org = crypto.randomUUID();
    const offers: Array<string | null> = [];
    const SHARD = {
      idFromName: (name: string) => ns.idFromName(name),
      get: (id: DurableObjectId) => {
        const real = ns.get(id);
        return { fetch: (r: Request) => (offers.push(r.headers.get("sec-websocket-protocol")), real.fetch(r)) };
      },
    };
    const auth: EmberAuthHook = { verify: (t) => (t === "a.jwt.of-ana" ? { subject: "ana" } : null), fetch: () => null };
    const { res } = await call(withApp((identity) => identity?.subject === "ana", auth), `/ws?shard=org:${org}`, { headers: { upgrade: "websocket", "sec-websocket-protocol": "ember, ember.token.a.jwt.of-ana" } }, { ...env, SHARD });
    expect([res.status, res.headers.get("sec-websocket-protocol"), offers]).toEqual([101, "ember", [null]]);
    const ws = res.webSocket!;
    const got = new Promise<unknown>((ok) => ws.addEventListener("message", (e) => {
      const m = JSON.parse(e.data as string) as { t: string; value?: unknown };
      if (m.t === "snap") ok(m.value);
    }));
    ws.accept();
    ws.send(JSON.stringify({ t: "hello", clientId: crypto.randomUUID(), protocol: 1, features: [] }));
    ws.send(JSON.stringify({ t: "sub", qid: "q", fn: "auth:whoami", args: {} }));
    expect(await got).toBeNull();
    ws.close();
  });
});
