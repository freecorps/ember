/**
 * #651, through the real runtime and Auth object: a function decides the same by a claim of `ember.claims` whichever
 * credential the caller sent, plain or `sensitive`, over HTTP or on a socket.
 */
import { env, runInDurableObject, SELF } from "cloudflare:test";
import { decodeServerMessage, encodeClientMessage, type ClientMessage, type ServerMessage } from "@freecorps/ember-runtime";
import { afterEach, expect, it } from "vitest";
import { ember } from "./auth.config.ts";
import { claimsOf, Client, jwtOf, ORIGIN, signedUp, sleep } from "./helpers.ts";

type Answer = { value?: any; code?: string; message?: string };
type Kind = "query" | "mutation" | "action";
const KINDS = ["query", "mutation", "action"] as const;
afterEach(() => void ((ember.claimsFail = undefined), ember.tiers.clear()));

async function http(kind: Kind, fn: string, shard: string, token: string): Promise<Answer & { status: number }> {
  const res = await SELF.fetch(`${ORIGIN}/api/${kind}`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify({ fn: `claims:${fn}`, args: {}, shard }) });
  const { value, error } = (await res.json()) as { value?: unknown; error?: { code: string; message: string } };
  return { status: res.status, ...(error ? { code: error.code, message: error.message } : { value }) };
}

async function open(shard: string, token: string) {
  const res = await SELF.fetch(`${ORIGIN}/ws?shard=${shard}`, { headers: { Upgrade: "websocket" } });
  const ws = res.webSocket!;
  ws.accept();
  const frames: ServerMessage[] = [];
  ws.addEventListener("message", (e) => {
    const text = String(e.data);
    if (text !== "pong") for (const m of text.startsWith("[") ? (JSON.parse(text) as unknown[]).map((x) => JSON.stringify(x)) : [text]) frames.push(decodeServerMessage(m));
  });
  const send = (m: ClientMessage) => ws.send(encodeClientMessage(m));
  const take = async (is: (m: ServerMessage) => boolean): Promise<any> => {
    for (const end = Date.now() + 5000; Date.now() < end; await sleep(5)) {
      const i = frames.findIndex(is);
      if (i >= 0) return frames.splice(i, 1)[0]!;
    }
    throw new Error(`no such frame; got ${JSON.stringify(frames)}`);
  };
  send({ t: "hello", clientId: crypto.randomUUID(), protocol: 1, token });
  await take((m) => m.t === "ready");
  let id = 0;
  const run = async (kind: "query" | "mutation", fn: string): Promise<Answer> => {
    const n = ++id;
    if (kind === "query") {
      send({ t: "sub", qid: n, fn: `claims:${fn}`, args: {} });
      const m = await take((f) => (f.t === "snap" || f.t === "err") && f.qid === n);
      return m.t === "snap" ? { value: m.value } : { code: m.code, message: m.message };
    }
    send({ t: "mut", mid: n, fn: `claims:${fn}`, args: {} });
    const m = await take((f) => f.t === "mres" && f.mid === n);
    return m.ok ? { value: m.value } : { code: m.error.code, message: m.error.message };
  };
  return { run, send, take, close: () => ws.close(1000, "done") };
}

/** One user's credentials: the JWT, the session token, the cookie cache as a token, an API key and the JWT minted from it. */
async function credentials(tier: string) {
  const { c, user, sessionToken } = await signedUp("claims");
  ember.tiers.set(user.id, tier);
  const { key, id } = (await c.req("/api/auth/api-key/create", { body: { name: "ci" } })).json as { key: string; id: string };
  // Without its plugin's own limit: 10 uses a day by default, and each look at the key is one.
  await runInDurableObject(env.AUTH.get(env.AUTH.idFromName("auth")), (_o, s: DurableObjectState) => void s.storage.sql.exec(`UPDATE "apikey" SET "rateLimitEnabled" = 0 WHERE id = ?`, id));
  const jwt = await jwtOf(c);
  const cache = [...c.jar].find(([k]) => k.endsWith(".session_data"))![1];
  return { user, jwt, sessionToken, all: { JWT: jwt, "session token": sessionToken, "cookie cache": cache, "API key": key, "API key's JWT": await jwtOf(new Client(), { "x-api-key": key }) } };
}
const own = (jwt: string) => {
  const { iss: _i, aud: _a, sub: _s, exp: _e, iat: _t, ...claims } = claimsOf(jwt);
  return claims;
};

it("a claim lets in, keeps out and routes the same, whichever credential came", async () => {
  const gold = await credentials("gold");
  const banned = await credentials("banned");
  for (const name of Object.keys(gold.all) as (keyof typeof gold.all)[]) {
    const [good, bad] = [gold.all[name], banned.all[name]];
    const claims = own(name.startsWith("API key") ? gold.all["API key's JWT"] : gold.jwt);
    expect(claims.tier).toBe("gold");
    const [here, elsewhere, theirs] = [await open("org:gold", good), await open("org:silver", good), await open("org:gold", bad)];
    for (const kind of KINDS) {
      for (const sensitive of kind === "query" ? [""] : ["", "Sensitive"]) {
        const answers = async (fn: string, shard: string, token: string, s: typeof here) => ({
          http: await http(kind, fn, shard, token).then(({ status: _s, ...a }) => a),
          // Actions run over HTTP only.
          ...(kind === "action" ? {} : { socket: await s.run(kind, fn) }),
        });
        const both = (a: unknown) => ({ http: a, ...(kind === "action" ? {} : { socket: a }) });
        const what = (fn: string) => `${name}: ${kind}${fn}${sensitive}`;
        expect(await answers(`${kind}Allow${sensitive}`, "org:gold", good, here), what("Allow")).toEqual(both({ value: claims }));
        expect(await answers(`${kind}Deny${sensitive}`, "org:gold", good, here), what("Deny")).toEqual(both({ value: claims }));
        expect(await answers(`${kind}Route${sensitive}`, "org:gold", good, here), what("Route")).toEqual(both({ value: claims }));
        expect(await answers(`${kind}Route${sensitive}`, "org:silver", good, elsewhere), what("Route elsewhere")).toEqual(both(expect.objectContaining({ code: "WrongShard" })));
        expect(await answers(`${kind}Allow${sensitive}`, "org:gold", bad, theirs), what("Allow, banned")).toEqual(both(expect.objectContaining({ message: "gold only" })));
        // With no claim at all this one let them through.
        expect(await answers(`${kind}Deny${sensitive}`, "org:gold", bad, theirs), what("Deny, banned")).toEqual(both(expect.objectContaining({ message: "banned" })));
      }
    }
    for (const s of [here, elsewhere, theirs]) s.close();
  }
});

it("a sensitive mutation goes by the claims of now, on a socket as over HTTP; the socket keeps its own", async () => {
  const u = await credentials("gold");
  for (const token of [u.jwt, u.sessionToken]) {
    ember.tiers.set(u.user.id, "gold");
    const s = await open("org:gold", token);
    expect((await s.run("mutation", "mutationAllowSensitive")).value.tier).toBe("gold");
    ember.tiers.set(u.user.id, "banned");
    expect(await s.run("mutation", "mutationAllowSensitive")).toMatchObject({ message: "gold only" });
    expect(await s.run("mutation", "mutationDenySensitive")).toMatchObject({ message: "banned" });
    expect(await s.run("mutation", "mutationRouteSensitive")).toMatchObject({ code: "WrongShard" });
    expect(await http("mutation", "mutationDenySensitive", "org:gold", token)).toMatchObject({ message: "banned" });
    expect(await http("action", "actionDenySensitive", "org:gold", token)).toMatchObject({ message: "banned" });
    // Not sensitive: what the socket was opened with, until its next token or renewal.
    expect((await s.run("mutation", "mutationAllow")).value.tier).toBe("gold");
    s.close();
  }
  expect((await http("query", "queryDeny", "org:gold", u.jwt)).value.tier).toBe("gold");
  expect(await http("query", "queryDeny", "org:gold", u.sessionToken)).toMatchObject({ message: "banned" });
});

/** Time passes for the sockets of `shard`: into the last part of what their identities hold (`due`), or past it. */
const pass = (shard: string, to: "due" | "end") =>
  runInDurableObject(env.SHARD.get(env.SHARD.idFromName(shard)), (i, st) => {
    for (const ws of st.getWebSockets()) {
      const att = ws.deserializeAttachment() as { renew?: number; identity: object };
      if (att.renew !== undefined) (i as unknown as { saveAttachment(ws: WebSocket, att: object): boolean }).saveAttachment(ws, { ...att, renew: 1, identity: { ...att.identity, exp: to === "end" ? 1 : Date.now() / 1000 + 60 } });
    }
  });

it.each(["due", "end"] as const)("a claim that changed reaches a socket on a session token or an API key when its identity is %s, with no new token", async (to) => {
  const u = await credentials("gold");
  for (const token of [u.sessionToken, u.all["API key"]]) {
    ember.tiers.set(u.user.id, "gold");
    const shard = `org:gold-${crypto.randomUUID()}`;
    const s = await open(shard, token);
    expect((await s.run("query", "queryAllow")).value.tier).toBe("gold");
    ember.tiers.set(u.user.id, "silver");
    expect((await s.run("mutation", "mutationDeny")).value.tier).toBe("gold");
    await pass(shard, to);
    // Behind the traffic while the identity holds; with the frame waiting once it does not.
    const first = await s.run("mutation", "mutationDeny");
    if (to === "end") expect(first.value.tier).toBe("silver");
    for (const end = Date.now() + 5000; (await s.run("mutation", "mutationDeny")).value.tier !== "silver"; await sleep(5)) if (Date.now() > end) throw new Error("not renewed");
    expect(await s.run("mutation", "mutationAllow")).toMatchObject({ message: "gold only" });
    // The subscription ran again under the new claims.
    expect(await s.take((f) => f.t === "err" && f.qid === 1)).toMatchObject({ message: "gold only" });
    s.close();
  }
});

it("a session that ended is told to its socket at the renewal, and a JWT is never asked about", async () => {
  const u = await credentials("gold");
  const shard = `org:gold-${crypto.randomUUID()}`;
  const [s, j] = [await open(shard, u.sessionToken), await open(shard, u.jwt)];
  await runInDurableObject(env.SHARD.get(env.SHARD.idFromName(shard)), (_i, st) => expect(st.getWebSockets().map((ws) => (ws.deserializeAttachment() as { renew?: number }).renew !== undefined).sort()).toEqual([false, true]));
  await runInDurableObject(env.AUTH.get(env.AUTH.idFromName("auth")), (_o, st: DurableObjectState) => void st.storage.sql.exec(`DELETE FROM "session" WHERE "userId" = ?`, u.user.id));
  expect((await s.run("mutation", "mutationAllow")).value.tier).toBe("gold");
  await pass(shard, "end");
  expect(await s.run("mutation", "mutationAllow")).toMatchObject({ code: "auth_expired" });
  await s.take((f) => f.t === "authExpired");
  expect((await j.run("mutation", "mutationAllow")).value.tier).toBe("gold");
  s.close();
  j.close();
});

it("a socket on an API key, period after period, is no use of the key: its limits are those of its requests", async () => {
  const auth = <T>(f: (sql: SqlStorage) => T) => runInDurableObject(env.AUTH.get(env.AUTH.idFromName("auth")), (_o, s: DurableObjectState) => f(s.storage.sql));
  for (const remaining of [null, 3]) {
    const { c, user } = await signedUp("claims");
    ember.tiers.set(user.id, "gold");
    const { key, id } = (await c.req("/api/auth/api-key/create", { body: { name: "ci" } })).json as { key: string; id: string };
    // The plugin's own limit is 10 uses a day; with `remaining` it deletes a key that is used up.
    if (remaining) await auth((sql) => void sql.exec(`UPDATE "apikey" SET "rateLimitEnabled" = 0, "remaining" = ? WHERE id = ?`, remaining, id));
    const shard = `org:gold-${crypto.randomUUID()}`;
    const s = await open(shard, key);
    const uses = () => auth((sql) => sql.exec(`SELECT "requestCount", "remaining", "lastRequest" FROM "apikey" WHERE id = ?`, id).toArray()[0]);
    const before = await uses();
    expect(before).toBeDefined();
    const period = async () => {
      await runInDurableObject(env.SHARD.get(env.SHARD.idFromName(shard)), (i) => (i as unknown as { tokenChecks: { forget(f: () => boolean): void } }).tokenChecks.forget(() => true));
      await pass(shard, "end");
      return s.run("mutation", "mutationDeny");
    };
    for (let i = 0; i < 15; i++) expect((await period()).value?.tier).toBe("gold");
    expect(await uses()).toEqual(before);
    // What ends the key ends the socket's access.
    await auth((sql) => void sql.exec(`UPDATE "apikey" SET "enabled" = 0 WHERE id = ?`, id));
    expect(await period()).toMatchObject({ code: "auth_expired" });
    s.close();
  }
});

it("a renewal extends the session when its client sent something, and not for the commits of others", async () => {
  const { user, sessionToken } = await signedUp("claims");
  const shard = `org:gold-${crypto.randomUUID()}`;
  const s = await open(shard, sessionToken);
  await s.run("query", "queryDeny");
  const auth = <T>(f: (sql: SqlStorage) => T) => runInDurableObject(env.AUTH.get(env.AUTH.idFromName("auth")), (_o, st: DurableObjectState) => f(st.storage.sql));
  const shardOf = <T>(f: (i: any) => T) => runInDurableObject(env.SHARD.get(env.SHARD.idFromName(shard)), (i) => f(i));
  // Of seven days: Better Auth extends a session that is a day old.
  const ends = new Date(Date.now() + 5 * 86_400_000).toISOString();
  await auth((sql) => void sql.exec(`UPDATE "session" SET "expiresAt" = ? WHERE "userId" = ?`, ends, user.id));
  const end = () => auth((sql) => Date.parse(String(sql.exec(`SELECT "expiresAt" FROM "session" WHERE "userId" = ?`, user.id).toArray()[0]!.expiresAt)));
  const renewed = async (by: () => Promise<unknown>) => {
    await shardOf((i) => i.tokenChecks.forget(() => true));
    await pass(shard, "end");
    await by();
    const over = await shardOf((i) => [...i.renewing.values()].map((w: { done: Promise<void> }) => w.done));
    await shardOf(() => Promise.all(over)).catch(() => {});
  };
  // What the client sent before this counts for the first one.
  await renewed(() => s.run("mutation", "mutationDeny"));
  await auth((sql) => void sql.exec(`UPDATE "session" SET "expiresAt" = ? WHERE "userId" = ?`, ends, user.id));
  await renewed(() => shardOf((i) => void i.expiredSocket([...i.sockets.keys()][0])));
  expect(await end()).toBe(Date.parse(ends));
  await renewed(() => s.run("mutation", "mutationDeny"));
  expect(await end()).toBeGreaterThan(Date.parse(ends) + 86_400_000);
  s.close();
});

it("ember.claims failing: 503 auth_unavailable, and nothing runs without the claims", async () => {
  const u = await credentials("banned");
  const s = await open("org:gold", u.jwt);
  ember.claimsFail = "injected: the claims cannot be read";
  for (const kind of KINDS) expect(await http(kind, `${kind}Deny`, "org:gold", u.sessionToken), kind).toMatchObject({ status: 503, code: "auth_unavailable" });
  for (const kind of ["mutation", "action"] as const) expect(await http(kind, `${kind}DenySensitive`, "org:gold", u.jwt), kind).toMatchObject({ status: 503, code: "auth_unavailable" });
  expect(await s.run("mutation", "mutationDenySensitive")).toMatchObject({ code: "auth_unavailable" });
  // The JWT has its claims: nothing to ask.
  expect(await http("query", "queryDeny", "org:gold", u.jwt)).toMatchObject({ message: "banned" });
  ember.claimsFail = undefined;
  expect(await s.run("mutation", "mutationDenySensitive")).toMatchObject({ message: "banned" });
  s.close();
});
