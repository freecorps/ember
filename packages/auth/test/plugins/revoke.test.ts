/**
 * "Sign out everywhere" (`POST /api/_ember/auth/revoke`) with the real Auth object, Worker and Shard: a session whose check
 * is on its way while it is revoked opens nothing, and a JWT stays refused for as long as it lives.
 */
import { createExecutionContext, env, runInDurableObject, SELF } from "cloudflare:test";
import { decodeServerMessage, encodeClientMessage, type ClientMessage, type ServerMessage } from "@freecorps/ember-runtime";
import { afterEach, expect, it, vi } from "vitest";
import { claimsOf, Client, jwtOf, ORIGIN, password, rnd, signedUp, sleep } from "./helpers.ts";
import worker, { appAuth, hourAuth, lookupGate } from "./worker.ts";

const own = { ...appAuth };
afterEach(() => {
  lookupGate.on = undefined;
  vi.useRealTimers();
  Object.assign(appAuth, own);
});

const ADMIN = "test-admin-token";
/** The admin's call, as the dashboard makes it. */
async function signOutEverywhere(userId: string, shard: string) {
  const request = new Request(`${ORIGIN}/api/_ember/auth/revoke`, { method: "POST", headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" }, body: JSON.stringify({ userId, shards: [shard] }) });
  const r = await worker.fetch(request, { ...env, EMBER_ADMIN_TOKEN: ADMIN } as never, createExecutionContext());
  return (await r.json()) as { ok: boolean; value: { revoked: number; sockets: number } };
}

/** A socket, by its upgrade or its `hello`: whom it runs as (null: nobody), or the status of a refused upgrade. */
async function runsAs(shard: string, token: string, way: "hello" | "upgrade"): Promise<string | null | number> {
  const r = await SELF.fetch(`${ORIGIN}/ws?shard=${shard}${way === "upgrade" ? `&token=${encodeURIComponent(token)}` : ""}`, { headers: { Upgrade: "websocket" } });
  const ws = r.webSocket;
  if (!ws) return r.status;
  ws.accept();
  const frames: ServerMessage[] = [];
  ws.addEventListener("message", (e) => void frames.push(decodeServerMessage(String(e.data))));
  const send = (m: ClientMessage) => ws.send(encodeClientMessage(m));
  send({ t: "hello", clientId: crypto.randomUUID(), protocol: 1, ...(way === "hello" ? { token } : {}) });
  send({ t: "q", qid: 1, fn: "app:whoami", args: {} });
  for (const end = Date.now() + 10_000; Date.now() < end; await sleep(5)) {
    const m = frames.find((f) => f.t === "qres");
    if (m?.t !== "qres") continue;
    ws.close(1000, "done");
    if (!m.ok) throw new Error(m.error.message);
    return (m.value as { subject: string } | null)?.subject ?? null;
  }
  throw new Error(`no answer; got ${JSON.stringify(frames)}`);
}

it("a session revoked while its token is checked opens no socket; one that signed in again does", async () => {
  for (const way of ["hello", "upgrade"] as const) {
    const shard = `org:r${rnd()}`;
    const { user, email, sessionToken } = await signedUp("revoked");
    expect(await runsAs(shard, sessionToken, way)).toBe(user.id);
    let cut: Awaited<ReturnType<typeof signOutEverywhere>> | undefined;
    lookupGate.on = async () => {
      lookupGate.on = undefined;
      cut = await signOutEverywhere(user.id, shard);
    };
    expect(await runsAs(shard, sessionToken, way)).toBe(way === "hello" ? null : 401);
    expect(cut).toMatchObject({ ok: true, value: { revoked: 1, sockets: 0 } });
    const again = await new Client().req("/api/auth/sign-in/email", { body: { email, password } });
    expect(await runsAs(shard, again.headers.get("set-auth-token")!, way)).toBe(user.id);
  }
});

/** The app has `hourAuth` until the end of the test. */
const useHourAuth = (tokenTtl = hourAuth.tokenTtl) => Object.assign(appAuth, { fetch: hourAuth.fetch, verify: hourAuth.verify, renews: hourAuth.renews, tokenTtl, admin: hourAuth.admin });
/** `app:whoami` over HTTP, as the bearer of `token`. */
async function whoami(shard: string, token: string) {
  const r = await SELF.fetch(`${ORIGIN}/api/query`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify({ fn: "app:whoami", args: {}, shard }) });
  return { status: r.status, who: ((await r.json()) as { value?: { subject: string } | null }).value?.subject ?? null };
}

it("a value of the cookie cache, shown as a token, ends with its session: over HTTP, on a socket, and long after the revocation is forgotten", async () => {
  // Its JWTs are of 5 minutes as far as the shard knows: the revocation is remembered for 10, and the value is good for an hour.
  useHourAuth(() => 300);
  const shard = `org:r${rnd()}`;
  const { c, user } = await signedUp("cached");
  const cached = c.jar.get("plug-hour.session_data")!;
  const everyWay = async (token: string) => [await whoami(shard, token), await runsAs(shard, token, "hello"), await runsAs(shard, token, "upgrade")];
  expect(await everyWay(cached)).toEqual([{ status: 200, who: user.id }, user.id, user.id]);
  expect(await signOutEverywhere(user.id, shard)).toMatchObject({ ok: true, value: { revoked: 1 } });
  expect(await everyWay(cached)).toEqual([{ status: 401, who: null }, null, 401]);
  vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 11 * 60_000 });
  expect(await everyWay(cached)).toEqual([{ status: 401, who: null }, null, 401]);
});

it("a JWT of an hour stays refused after `auth/revoke` until it ends", async () => {
  useHourAuth();
  const shard = `org:r${rnd()}`;
  const { c, user } = await signedUp("hour");
  const jwt = await jwtOf(c);
  const { iat, exp } = claimsOf(jwt) as { iat: number; exp: number };
  expect(exp - iat).toBe(3_600);
  expect(await runsAs(shard, jwt, "hello")).toBe(user.id);
  expect(await signOutEverywhere(user.id, shard)).toMatchObject({ ok: true, value: { revoked: 1 } });
  const kept = await runInDurableObject(env.SHARD.get(env.SHARD.idFromName(shard)), (_i, s: DurableObjectState) => s.storage.sql.exec("SELECT until - at AS ms FROM _ember_revoked").toArray());
  expect(kept).toEqual([{ ms: 61 * 60_000 }]);
  for (const minutes of [0, 11, 59]) {
    vi.useFakeTimers({ toFake: ["Date"], now: iat * 1000 + minutes * 60_000 + 5_000 });
    // The token itself is good all that time.
    expect(await hourAuth.verify(jwt)).toMatchObject({ subject: user.id });
    const r = await SELF.fetch(`${ORIGIN}/api/query`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${jwt}` }, body: JSON.stringify({ fn: "app:whoami", args: {}, shard }) });
    expect(await r.json()).toMatchObject({ ok: false, error: { code: "unauthenticated", revoked: true } });
    vi.useRealTimers();
  }
});
