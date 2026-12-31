/**
 * #217 c4b in workerd (docs/design/auth-sharding.md §7.2, §18 c4b row, D-77, D-84): Worker refresh on 4 real Auth
 * shards (`AUTH_SHARDS_REFRESH`, `ember.refresh` mode "worker"), every RPC counted with the shard it reached.
 *
 * - mode "worker" at N = 4 (c1-9 lifted), full and lazy: a session homed on each shard is refreshed in the Worker from
 *   its own shard's snapshot and keys, with no RPC to any other shard;
 * - every shard at N = 4 keeps (b)'s feed DDL and coverage version, byte for byte;
 * - the grant reset after a remote write (D-77): accept-invitation on the organization's shard O for a member homed on
 *   H answers H's `Kc(token)`, the Worker deletes H's colo grant (a warm and a cold isolate), read-your-writes holds,
 *   and the old grant is refused once the snapshot holds the row; `"1"` when H's grant key is unreadable;
 * - the token travels only with writes and only to its session's shard: a request on O that reads on H and writes on H
 *   and on X sends it with H's writes alone (review A m5);
 * - H's answer lost after its write commits: O answers `"1"`, and a warm isolate deletes H's colo grant (review A m2);
 * - an answer from before the caller's own write whose colo put lands after the reset's delete (b6-22): the real
 *   `EmberAuthClient`, its write answered by another isolate, and a client that sends no grant, by the same isolate; a
 *   sign-out and a revocation in that order;
 * - no oracle: H answers a reset only for a live session of its own whose rows the write produced; an unknown token,
 *   another session's write, an expired session, a read answer exactly as no token does.
 */
import { env, runInDurableObject } from "cloudflare:test";
import { createLocalJWKSet, jwtVerify } from "jose";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { importPlaceKey, place, shardOf, taggedRandom } from "../src/routing.ts";
import { isRemoteRead, type RemoteOp } from "../src/shards/router.ts";
import { uncountedAuthStub } from "../src/stub.ts";
import type { AuthRpc } from "../src/worker.ts";
import { Client, ORIGIN, rnd, worker } from "./helpers.ts";
import { SHARDS_REFRESH_LOSE, SHARDS_REFRESH_PLACE_KEY, SHARDS_REFRESH_SEED, SHARDS_REFRESH_REMOTES, SHARDS_REFRESH_RPCS, shardsRefreshAuth, shardsRefreshLazy } from "./worker.ts";

/** The app's client. (Its types are for a device, and do not go with those of Workers that this file has.) */
const { EmberAuthClient } = (await import("@freecorps/ember-react-native" as string)) as {
  EmberAuthClient: new (o: object) => { fetchToken(): Promise<string | null>; request(path: string, init?: { body: object }): Promise<unknown> };
};

const N = 4;
const PASSWORD = "password-123456";
const bindings = env as unknown as Record<string, unknown>;
const raw = (k: number) => uncountedAuthStub<AuthRpc & DurableObjectStub>(bindings, "AUTH_SHARDS_REFRESH", "auth", { shard: k });
const sql = <T = Record<string, unknown>>(k: number, q: string, ...p: unknown[]): Promise<T[]> =>
  runInDurableObject(raw(k), (_i, st) => st.storage.sql.exec(q, ...p).toArray() as T[]);
const dirOf = async (kind: string, key: string) => (await place(await importPlaceKey(SHARDS_REFRESH_PLACE_KEY), `${kind}:${key}`)) % N;
async function keyAt(kind: string, d: number, make: () => string): Promise<string> {
  for (;;) {
    const key = make();
    if ((await dirOf(kind, key)) === d) return key;
  }
}
const eventually = (check: () => Promise<void>) => vi.waitFor(check, { timeout: 5000, interval: 50 });
const calls = (method: string, k?: number) => SHARDS_REFRESH_RPCS.filter(([s, m]) => m === method && (k === undefined || s === k)).length;
const shardsReached = () => [...new Set(SHARDS_REFRESH_RPCS.map(([s]) => s))].sort();

/**
 * `caches.default` for the Worker's paths, which read it at their first request. While `late` is a list, a grant's put is
 * answered at once and waits there: `land()` makes it, as one that was on its way.
 */
const colo = caches.default;
let late: Array<() => Promise<void>> | null = null;
Object.defineProperty(globalThis, "caches", {
  configurable: true,
  value: {
    default: {
      match: (key: string) => colo.match(key),
      delete: (key: string) => colo.delete(key),
      async put(key: string, answer: Response) {
        if (!late || !key.includes("/grant/")) return await colo.put(key, answer);
        const [body, headers] = [await answer.text(), [...answer.headers] as Array<[string, string]>];
        late.push(() => colo.put(key, new Response(body, { headers })));
      },
    },
  },
});
async function land() {
  const puts = late!;
  late = null;
  expect(puts).toHaveLength(1);
  await puts[0]!();
}

/** A request straight to shard `k`'s DO (setup; as the router delivers it), with its answer and cookies. */
async function direct(k: number, path: string, o: { body?: unknown; bearer?: string; cookie?: string } = {}) {
  const headers = new Headers({ origin: ORIGIN });
  if (o.bearer) headers.set("authorization", `Bearer ${o.bearer}`);
  if (o.cookie) headers.set("cookie", o.cookie);
  if (o.body !== undefined) headers.set("content-type", "application/json");
  const res = await raw(k).handle(new Request(`${ORIGIN}/api/auth${path}`, { method: o.body === undefined ? "GET" : "POST", headers, body: o.body === undefined ? null : JSON.stringify(o.body) }), undefined, { shard: k });
  const text = await res.text();
  let json: any = null;
  try {
    json = JSON.parse(text);
  } catch {}
  expect(res.status, `${path}: ${text}`).toBeLessThan(400);
  return { json, headers: res.headers };
}

/** Through the Worker (`x-auth: shards-refresh`), with a bearer and an optional grant. */
async function viaWorker(path: string, o: { bearer: string; grant?: string; which?: string; body?: unknown }) {
  return new Client().req(`/api/auth${path}`, { headers: { "x-auth": o.which ?? "shards-refresh", authorization: `Bearer ${o.bearer}`, ...(o.grant ? { "x-ember-grant": o.grant } : {}) }, ...(o.body !== undefined ? { body: o.body } : {}) });
}

/** Through the Worker's per-shard paths to shard `k`, past the routing table (`/__test/shards-refresh-deliver`). */
async function deliver(k: number, path: string, o: { bearer?: string; cookie?: string; body?: unknown; isolate?: string; grant?: string; method?: "GET" }) {
  const res = await worker.fetch(`${ORIGIN}/__test/shards-refresh-deliver?shard=${k}${o.isolate ? `&isolate=${o.isolate}` : ""}`, {
    method: "POST",
    headers: {
      origin: ORIGIN,
      "content-type": "application/json",
      ...(o.bearer ? { authorization: `Bearer ${o.bearer}` } : {}),
      ...(o.cookie ? { cookie: o.cookie } : {}),
      "x-deliver-path": `/api/auth${path}`,
      ...(o.method ? { "x-deliver-method": o.method } : {}),
      ...(o.grant ? { "x-ember-grant": o.grant } : {}),
    },
    body: JSON.stringify(o.body ?? {}),
  });
  const stats = JSON.parse(res.headers.get("x-test-stats") ?? "{}") as { refreshes: number; refreshFallbacks: Record<string, number> };
  return { status: res.status, text: await res.text(), grant: res.headers.get("set-auth-grant"), reset: res.headers.get("x-ember-grant-reset"), cookies: res.headers.getSetCookie(), stats };
}

/** A user signed up through the Worker whose email's directory shard is `k`, which makes it its home. */
async function userOn(k: number, which = "shards-refresh") {
  const email = await keyAt("email", k, () => `${rnd()}@refresh-shards.test`);
  const res = await new Client().req("/api/auth/sign-up/email", { headers: { "x-auth": which }, body: { email, password: PASSWORD, name: "R" } });
  expect(res.status).toBe(200);
  expect(shardOf(res.json.user.id, N)).toBe(k);
  return { email, id: res.json.user.id as string, token: res.json.token as string };
}

beforeEach(() => {
  SHARDS_REFRESH_RPCS.length = 0;
  SHARDS_REFRESH_REMOTES.length = 0;
  SHARDS_REFRESH_LOSE.clear();
  delete SHARDS_REFRESH_SEED.of;
  late = null;
});

describe("mode \"worker\" at N = 4 (c1-9 lifted)", () => {
  it("a sign-in asks once for the session that its client had on another shard", async () => {
    const [former, u] = [await userOn(0), await userOn(1)];
    SHARDS_REFRESH_REMOTES.length = 0;
    const r = await viaWorker("/sign-in/email", { bearer: former.token, body: { email: u.email, password: PASSWORD } });
    expect([r.status, r.json.user?.id]).toEqual([200, u.id]);
    expect(SHARDS_REFRESH_REMOTES.map((m) => [m.to, m.op])).toEqual([[0, "findOne"], [0, "findOne"]]); // (the session and its user)
  });

  it("a session homed on each shard is refreshed in the Worker from its own shard only, full and lazy", async () => {
    for (const which of ["shards-refresh", "shards-refresh-lazy"]) {
      const stats = which === "shards-refresh" ? () => shardsRefreshAuth.workerStats() : () => shardsRefreshLazy.workerStats();
      for (let k = 0; k < N; k++) {
        const u = await userOn(k, which);
        SHARDS_REFRESH_RPCS.length = 0;
        // No grant yet: the DO path on the session's shard, which issues one.
        const first = await viaWorker("/token", { bearer: u.token, which });
        expect(first.status).toBe(200);
        const grant = first.headers.get("set-auth-grant")!;
        expect(grant).toMatch(/^eg1\./);
        expect(calls("handle")).toBe(1);
        expect(calls("handle", k)).toBe(1);
        // With it: the Worker mints from shard k's snapshot and keys; no DO answers it, no other shard is reached.
        SHARDS_REFRESH_RPCS.length = 0;
        const before = stats().refreshes;
        const second = await viaWorker("/token", { bearer: u.token, grant, which });
        expect(second.status).toBe(200);
        expect(stats().refreshes, `${which}, shard ${k}`).toBe(before + 1);
        expect(calls("handle")).toBe(0);
        expect(shardsReached().every((s) => s === k)).toBe(true);
        // The JWT verifies through the Worker's JWKS union, signed by shard k's key.
        const jwks = (await new Client().req("/api/auth/jwks", { headers: { "x-auth": which } })).json;
        const { payload } = await jwtVerify(second.json.token, createLocalJWKSet(jwks));
        expect(payload.sub).toBe(u.id);
      }
    }
  });

  it("every shard at N = 4 keeps (b)'s feed DDL and coverage version", async () => {
    const ddl = async (k: number) =>
      (await sql<{ name: string; sql: string }>(k, `SELECT "name", "sql" FROM "sqlite_master" WHERE "name" LIKE '_ember_auth_feed%' OR "name" LIKE '_ember_auth_invalidations%' OR "name" LIKE '_ember_auth_fold%' ORDER BY "name"`)).map((r) => `${r.name}\n${r.sql}`);
    const triggers = async (k: number) =>
      (await sql<{ name: string; sql: string }>(k, `SELECT "name", "sql" FROM "sqlite_master" WHERE "type" = 'trigger' AND substr("name", 1, 12) = '_ember_feed_' ORDER BY "name"`)).map((r) => `${r.name}\n${r.sql}`);
    const cov = async (k: number) => (await sql<{ value: string }>(k, `SELECT "value" FROM "_ember_auth_meta" WHERE "key" = 'feed_cov'`))[0]?.value;
    await userOn(0);
    for (let k = 0; k < N; k++) await raw(k).getJwks();
    const zero = { ddl: await ddl(0), triggers: await triggers(0) };
    expect(zero.triggers.some((t) => t.includes("NEW.seq / 4096 - 15") && t.includes("LIMIT 256"))).toBe(true);
    for (let k = 0; k < N; k++) {
      expect(await ddl(k)).toEqual(zero.ddl);
      expect(await triggers(k)).toEqual(zero.triggers);
      expect(await cov(k)).toBe("1");
    }
  });
});

describe("the grant reset after a remote write (D-77, D-84)", () => {
  const O = 0;
  const H = 1;

  /** An organization on O, with a team, and a member homed on H invited to it. */
  async function invited() {
    const owner = await userOn(O);
    const slug = await keyAt("slug", O, () => `refresh-org-${rnd()}`);
    const org = (await direct(O, "/organization/create", { bearer: owner.token, body: { name: "Org", slug } })).json as { id: string };
    expect(shardOf(org.id, N)).toBe(O);
    const team = (await direct(O, "/organization/create-team", { bearer: owner.token, body: { name: "Blue", organizationId: org.id } })).json as { id: string };
    const member = await userOn(H);
    const inv = (await direct(O, "/organization/invite-member", { bearer: owner.token, body: { email: member.email, role: "member", organizationId: org.id, teamId: team.id } })).json as { id: string };
    return { owner, org, team, member, inv };
  }

  /** A `/token` with no grant that the Worker answers from H's colo entry; when H's DO was asked instead, the failure says why. */
  async function servedFromColo(bearer: string) {
    const before = { ...shardsRefreshAuth.workerStats().refreshFallbacks } as Record<string, number>;
    SHARDS_REFRESH_RPCS.length = 0;
    expect((await viaWorker("/token", { bearer })).status).toBe(200);
    const why = Object.entries(shardsRefreshAuth.workerStats().refreshFallbacks).filter(([reason, n]) => n !== (before[reason] ?? 0));
    expect(calls("handle", H), `the Worker asked the DO: ${why.map(([reason]) => reason).join()}`).toBe(0);
  }

  for (const isolate of [undefined, "cold"]) {
    it(`accept-invitation on O for a member homed on H: H's colo grant deleted (${isolate ?? "warm"} isolate), read-your-writes, the old grant refused`, async () => {
      const { org, member, inv } = await invited();
      // The member's grant from H's DO path; a /token without it puts it in H's colo entries, the next is served from there.
      const g0 = (await viaWorker("/token", { bearer: member.token })).headers.get("set-auth-grant")!;
      expect(g0).toMatch(/^eg1\./);
      await servedFromColo(member.token);

      // The write on O: its session update runs on H (remote), which answers the reset; the Worker answers it.
      SHARDS_REFRESH_RPCS.length = 0;
      const accepted = await deliver(O, "/organization/accept-invitation", { bearer: member.token, body: { invitationId: inv.id }, ...(isolate ? { isolate: `${isolate}-${rnd()}` } : {}) });
      expect(accepted.status, accepted.text).toBe(200);
      expect(accepted.grant).toBe("");
      expect(accepted.reset).toBeNull();
      expect(calls("handle", O)).toBe(1);
      expect(calls("remote", H)).toBeGreaterThan(0);
      expect(await sql(H, `SELECT "activeOrganizationId" FROM "session" WHERE "token" = ?`, member.token)).toEqual([{ activeOrganizationId: org.id }]);

      // Read-your-writes: the colo grant is gone, so the next /token without a grant takes H's DO path, which sees it.
      SHARDS_REFRESH_RPCS.length = 0;
      const after = await viaWorker("/token", { bearer: member.token });
      expect(calls("handle", H)).toBe(1);
      const g1 = after.headers.get("set-auth-grant")!;
      expect(g1).toMatch(/^eg1\./);
      const session = await viaWorker("/get-session", { bearer: member.token });
      expect(session.json.session.activeOrganizationId).toBe(org.id);

      // An isolate whose snapshot holds the write's row refuses the old grant (to H's DO path); one whose snapshot
      // predates it may still mint from it within B (auth-refresh §5.1, I2), so a fresh isolate's, by counters.
      SHARDS_REFRESH_RPCS.length = 0;
      const fresh = `after-${rnd()}`;
      const stale = await deliver(H, "/token", { bearer: member.token, grant: g0, method: "GET", isolate: fresh });
      expect(stale.status).toBe(200);
      expect(stale.stats).toMatchObject({ refreshes: 0, refreshFallbacks: { invalidated: 1 } });
      expect(calls("handle", H)).toBe(1);
      expect(calls("signingKey", H)).toBe(1);
      expect(shardsReached()).toEqual([H]);
      // The new grant is served there from the same snapshot, with no DO call.
      SHARDS_REFRESH_RPCS.length = 0;
      const current = await deliver(H, "/token", { bearer: member.token, grant: g1, method: "GET", isolate: fresh });
      expect(current.status).toBe(200);
      expect(current.stats).toMatchObject({ refreshes: 1, refreshFallbacks: { invalidated: 1 } });
      expect(calls("handle")).toBe(0);
    });
  }

  it("the caller's token travels only with writes, only to its session's shard (review A m5)", async () => {
    const X = 2;
    const member = await userOn(H);
    const other = await userOn(X);
    SHARDS_REFRESH_REMOTES.length = 0;
    // On O, a session homed on H: its reads on H, then a write to another user's row on X and one to the session on H.
    const r = await deliver(O, "/test/touch", { bearer: member.token, body: { userId: other.id } });
    expect(r.status, r.text).toBe(200);
    const sent = SHARDS_REFRESH_REMOTES.slice();
    expect(sent.some((x) => x.to === H && isRemoteRead(x.op as RemoteOp["op"]))).toBe(true);
    expect(sent.some((x) => x.to === H && !isRemoteRead(x.op as RemoteOp["op"]))).toBe(true);
    expect(sent.some((x) => x.to === X && !isRemoteRead(x.op as RemoteOp["op"]))).toBe(true);
    for (const x of sent) expect(x.reset, `${x.op} to shard ${x.to}`).toBe(x.to === H && !isRemoteRead(x.op as RemoteOp["op"]) ? member.token : null);
    // H's write answered the reset, which reached the Worker's path (stripped for the client).
    expect(r.grant).toBe("");
    expect(r.reset).toBeNull();
    // The same endpoint on the session's own shard sends nothing remote with a token: its reset is H's own check.
    SHARDS_REFRESH_REMOTES.length = 0;
    expect((await deliver(H, "/test/touch", { bearer: member.token, body: { userId: other.id } })).status).toBe(200);
    expect(SHARDS_REFRESH_REMOTES.length).toBeGreaterThan(0);
    expect(SHARDS_REFRESH_REMOTES.every((x) => x.reset === null)).toBe(true);
  });

  it("H's answer lost after its write commits: O answers \"1\", and a warm isolate deletes H's colo grant (review A m2)", async () => {
    const { team, member, inv } = await invited();
    expect((await viaWorker("/token", { bearer: member.token })).headers.get("set-auth-grant")).toMatch(/^eg1\./);
    await servedFromColo(member.token);
    SHARDS_REFRESH_LOSE.add(H);
    const accepted = await deliver(O, "/organization/accept-invitation", { bearer: member.token, body: { invitationId: inv.id } });
    SHARDS_REFRESH_LOSE.clear();
    // The first session write (its active team) committed on H, its answer lost: O answers the partial commit (500),
    // its grant reset all the same.
    expect(accepted.status, accepted.text).toBe(500);
    expect(await sql(H, `SELECT "activeTeamId" FROM "session" WHERE "token" = ?`, member.token)).toEqual([{ activeTeamId: team.id }]);
    expect(accepted.grant).toBe("");
    expect(accepted.reset).toBeNull();
    // The colo grant is gone: the next /token takes H's DO path, which sees the write.
    SHARDS_REFRESH_RPCS.length = 0;
    const after = await viaWorker("/token", { bearer: member.token });
    expect(after.status).toBe(200);
    expect(calls("handle", H)).toBe(1);
  });

  describe("an answer from before the caller's own write is put after the reset (b6-22)", () => {
    const claims = (jwt: string | null) => JSON.parse(atob(jwt!.split(".")[1]!.replaceAll("-", "+").replaceAll("_", "/"))) as { name: string; org?: string };
    const isolateOf = (name: string) => `${name}-${rnd()}`;
    /** The Worker answers others: its snapshot of H is from now, so from before the write that follows. */
    async function busy(isolate?: string) {
      const other = await userOn(H);
      for (let i = 0; i < 2; i++) await deliver(H, "/token", { bearer: other.token, method: "GET", ...(isolate ? { isolate } : {}) });
    }
    const writes = {
      "/update-user": async () => {
        const member = await userOn(H);
        const name = `New ${rnd()}`;
        return { member, on: H, body: { name }, now: (c: { name: string; org?: string }) => expect(c.name).toBe(name) };
      },
      "/organization/accept-invitation": async () => {
        const { org, member, inv } = await invited();
        return { member, on: O, body: { invitationId: inv.id }, now: (c: { name: string; org?: string }) => expect(c.org).toBe(org.id) };
      },
    };
    for (const [path, prepare] of Object.entries(writes)) {
      it(`${path}, answered by another isolate: the client's next token has the new claims, for one DO call`, async () => {
        const { member, on, body, now } = await prepare();
        await busy();
        let answered!: () => void;
        const write = new Promise<void>((r) => (answered = r));
        const client = new EmberAuthClient({
          url: ORIGIN,
          tokenStore: { get: async () => member.token, set: async () => {}, clear: async () => {} },
          validateOnLoad: false,
          fetch: async (url: string, init: RequestInit) => {
            const headers = new Headers(init.headers);
            const to = new URL(url).pathname.slice("/api/auth".length);
            if (to !== "/token") {
              for (const [k, v] of [["x-deliver-path", `/api/auth${to}`], ["x-deliver-method", init.method!]] as const) headers.set(k, v);
              return await worker.fetch(`${ORIGIN}/__test/shards-refresh-deliver?shard=${on}&isolate=${isolateOf("writes")}`, { ...init, method: "POST", headers } as never);
            }
            headers.set("x-auth", "shards-refresh");
            const first = late;
            const answer = await worker.fetch(url, { ...init, headers } as never);
            if (first) await write; // on its way until the write has been answered
            return answer;
          },
        });
        late = [];
        const token = client.fetchToken();
        await eventually(async () => expect(late).toHaveLength(1));
        await client.request(path, { body });
        await land();
        SHARDS_REFRESH_RPCS.length = 0;
        answered();
        now(claims(await token));
        expect(calls("handle")).toBe(1);
        now(claims(await client.fetchToken())); // (the one it has)
        expect(calls("handle")).toBe(1);
      });

      it(`${path}, for a client that sends no grant: the isolate that answered it gives the new claims`, async () => {
        const { member, on, body, now } = await prepare();
        await busy();
        late = [];
        await viaWorker("/token", { bearer: member.token });
        expect((await deliver(on, path, { bearer: member.token, body })).status).toBe(200);
        await land();
        SHARDS_REFRESH_RPCS.length = 0;
        for (let i = 0; i < 3; i++) now(claims((await viaWorker("/token", { bearer: member.token })).json.token));
        expect(calls("handle")).toBe(1);
      });
    }

    it("/update-user, for a browser with Better Auth's own client: the token it asks for with `none` has the new claims, in another isolate too", async () => {
      const browser = new Client();
      const email = await keyAt("email", H, () => `${rnd()}@refresh-shards.test`);
      expect((await browser.req("/api/auth/sign-up/email", { headers: { "x-auth": "shards-refresh" }, body: { email, password: PASSWORD, name: "R" } })).status).toBe(200);
      // Its `session_data` has ended, and it has no grant cookie yet: what the Worker keeps decides.
      const cookie = [...browser.jar].filter(([k]) => k.endsWith("session_token")).map(([k, v]) => `${k}=${v}`).join("; ");
      const other = isolateOf("other");
      await busy();
      await busy(other);
      late = [];
      expect((await deliver(H, "/token", { cookie, method: "GET" })).status).toBe(200);
      const name = `New ${rnd()}`;
      expect((await deliver(H, "/update-user", { cookie, body: { name } })).status).toBe(200);
      await land();
      const r = await deliver(H, "/token", { cookie, method: "GET", isolate: other, grant: "none" });
      expect(claims(JSON.parse(r.text).token).name).toBe(name);
      // And the grant cookie is of that answer: the next one needs no `none`.
      const grant = r.cookies.find((c) => c.includes("session_grant="))!.split(";")[0]!;
      expect(claims(JSON.parse((await deliver(H, "/token", { cookie: `${cookie}; ${grant}`, method: "GET", isolate: other })).text).token).name).toBe(name);
    });

    it("`disableCookieCache`, for a client whose `none` failed: the Auth object answers, and its grant is for the next call", async () => {
      const browser = new Client();
      const email = await keyAt("email", H, () => `${rnd()}@refresh-shards.test`);
      expect((await browser.req("/api/auth/sign-up/email", { headers: { "x-auth": "shards-refresh" }, body: { email, password: PASSWORD, name: "Old" } })).status).toBe(200);
      const cookie = [...browser.jar].filter(([k]) => k.endsWith("session_token")).map(([k, v]) => `${k}=${v}`).join("; ");
      const other = isolateOf("other");
      await busy();
      await busy(other);
      late = [];
      expect((await deliver(H, "/token", { cookie, method: "GET" })).status).toBe(200);
      expect((await deliver(H, "/update-user", { cookie, body: { name: "New" } })).status).toBe(200);
      await land();
      const nameIn = (text: string) => claims(JSON.parse(text).token).name;
      const now = await deliver(H, "/token?disableCookieCache=true", { cookie, method: "GET", isolate: other });
      expect([nameIn(now.text), now.grant]).toEqual(["New", expect.stringMatching(/^eg1\./)]);
      expect(JSON.parse((await deliver(H, "/get-session?disableCookieCache=true", { cookie, method: "GET", isolate: other })).text).user.name).toBe("New");
      // The late one is still in the Worker's cache, which that did not touch: a call that brings no grant finds it.
      const grant = now.cookies.find((c) => c.includes("session_grant="))!.split(";")[0]!;
      expect(nameIn((await deliver(H, "/token", { cookie: `${cookie}; ${grant}`, method: "GET", isolate: other })).text)).toBe("New");
      expect(nameIn((await deliver(H, "/token", { cookie, method: "GET", isolate: other })).text)).toBe("Old");
      expect(JSON.parse((await deliver(H, "/get-session", { cookie, method: "GET", isolate: other })).text).user.name).toBe("Old");
    });

    for (const [name, end] of [
      ["a sign-out", (token: string) => deliver(H, "/sign-out", { bearer: token })],
      ["a revocation from another device", async (token: string) => {
        const [{ email }] = await sql<{ email: string }>(H, `SELECT u."email" AS "email" FROM "user" u JOIN "session" s ON s."userId" = u."id" WHERE s."token" = ?`, token) as [{ email: string }];
        const second = (await direct(H, "/sign-in/email", { body: { email, password: PASSWORD } })).json.token as string;
        return await deliver(H, "/revoke-other-sessions", { bearer: second });
      }],
    ] as const) {
      it(`${name}: a put that lands after it gives no session back`, async () => {
        const member = await userOn(H);
        const other = isolateOf("other");
        await busy();
        await busy(other);
        late = [];
        await viaWorker("/token", { bearer: member.token });
        const res = await end(member.token);
        expect(res.status, res.text).toBe(200);
        const ended = Date.now();
        await land();
        // The isolate that answered the sign-out is told by it; what an isolate mints from a snapshot from before the end
        // is dated before it, and stops within B = 3 s, as for a grant that a client holds.
        if (name === "a sign-out") expect((await viaWorker("/token", { bearer: member.token })).status).toBe(401);
        await new Promise((r) => setTimeout(r, Math.max(0, ended + 3_050 - Date.now())));
        for (const isolate of [undefined, other, isolateOf("new")]) {
          const r = await deliver(H, "/token", { bearer: member.token, method: "GET", ...(isolate ? { isolate } : {}) });
          expect(r.status, isolate).toBe(401);
        }
      });
    }
  });

  it("O's answer names H's Kc(token), the value H answers for an own write; \"1\" while H's grant key is unreadable", async () => {
    const { org, member, inv } = await invited();
    await direct(O, "/organization/accept-invitation", { bearer: member.token, body: { invitationId: inv.id } });
    const opts = { refresh: false };
    const setActive = (organizationId: string | null) =>
      raw(O).handle(
        new Request(`${ORIGIN}/api/auth/organization/set-active`, { method: "POST", headers: { origin: ORIGIN, "content-type": "application/json", authorization: `Bearer ${member.token}` }, body: JSON.stringify({ organizationId }) }),
        undefined,
        { ...opts, shard: O },
      );
    // H's own write (its session's name change on H) answers H's Kc(token).
    const own = await raw(H).handle(
      new Request(`${ORIGIN}/api/auth/update-user`, { method: "POST", headers: { origin: ORIGIN, "content-type": "application/json", authorization: `Bearer ${member.token}` }, body: JSON.stringify({ name: `R ${rnd()}` }) }),
      undefined,
      { ...opts, shard: H },
    );
    const kcH = own.headers.get("x-ember-grant-reset")!;
    expect(kcH).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const unset = await setActive(null);
    expect(unset.status).toBe(200);
    expect(unset.headers.get("x-ember-grant-reset")).toBe(kcH);
    // H's grant key unreadable (wrapped under no bound secret): the reset is "1", as at N = 1.
    const value = (await sql<{ value: string }>(H, `SELECT "value" FROM "_ember_auth_meta" WHERE "key" = 'grant_keys'`))[0]!.value;
    const parsed = JSON.parse(value) as { kid: string; key: string };
    await sql(H, `UPDATE "_ember_auth_meta" SET "value" = ? WHERE "key" = 'grant_keys'`, JSON.stringify({ ...parsed, key: "not-a-wrapped-key" }));
    try {
      const set = await setActive(org.id);
      expect(set.status).toBe(200);
      expect(set.headers.get("x-ember-grant-reset")).toBe("1");
    } finally {
      await sql(H, `UPDATE "_ember_auth_meta" SET "value" = ? WHERE "key" = 'grant_keys'`, value);
    }
    expect((await setActive(null)).headers.get("x-ember-grant-reset")).toBe(kcH);
  });

  it("no oracle: an unknown token, another session's write, an expired session and a read answer as no token does", async () => {
    const a = await userOn(H);
    const b = await userOn(H);
    const sidOf = async (token: string) => (await sql<{ id: string }>(H, `SELECT "id" FROM "session" WHERE "token" = ?`, token))[0]!.id;
    const [sa, sb] = [await sidOf(a.token), await sidOf(b.token)];
    let n = 0;
    const write = (sid: string, reset?: string): RemoteOp => ({
      op: "update",
      args: { model: "session", modelKey: "session", where: [{ field: "id", value: sid, operator: "eq", connector: "AND" }], update: { activeTeamId: `t-${++n}` } },
      ...(reset === undefined ? {} : { reset }),
    });
    const strip = (x: unknown) => JSON.parse(JSON.stringify(x, (k, v) => (k === "activeTeamId" || k === "updatedAt" ? undefined : v))) as unknown;
    const plain = await raw(H).remote(write(sa));
    expect(plain).toMatchObject({ ok: true });
    expect(plain).not.toHaveProperty("reset");
    // The caller's own session: a reset.
    const mine = await raw(H).remote(write(sa, a.token));
    expect(mine).toMatchObject({ ok: true, reset: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/) });
    // Answers exactly as without a token: a token of no session here (a forged one with H's tag), a write to another
    // session, a read.
    for (const [op, why] of [
      [write(sa, taggedRandom(H)), "unknown token"],
      [write(sa, taggedRandom(2)), "another shard's tag"],
      [write(sb, a.token), "another session's write"],
      [{ op: "findOne", args: { model: "session", modelKey: "session", where: [{ field: "id", value: sa, operator: "eq", connector: "AND" }] }, reset: a.token } as RemoteOp, "a read"],
    ] as const) {
      const answer = await raw(H).remote(op);
      expect(answer, why).not.toHaveProperty("reset");
      const { reset: _r, ...bare } = op;
      expect(strip(answer), why).toEqual(strip(await raw(H).remote(op.op === "findOne" ? bare : write(op.args.where![0]!.value as string))));
    }
    // An expired session's token: no reset either.
    await sql(H, `UPDATE "session" SET "expiresAt" = ? WHERE "id" = ?`, new Date(Date.now() - 60_000).toISOString(), sa);
    expect(await raw(H).remote(write(sa, a.token))).not.toHaveProperty("reset");
  });

  it("H's reads before the write fail: the write commits and answers \"1\", never an error (Mira 4862857179)", async () => {
    const a = await userOn(H);
    const sid = (await sql<{ id: string }>(H, `SELECT "id" FROM "session" WHERE "token" = ?`, a.token))[0]!.id;
    const op = (team: string): RemoteOp => ({
      op: "update",
      args: { model: "session", modelKey: "session", where: [{ field: "id", value: sid, operator: "eq", connector: "AND" }], update: { activeTeamId: team } },
      reset: a.token,
    });
    // The safe point read throws (the feed's epoch row gone: "the feed is not installed"), in the step that also reads
    // the token's session; the write itself needs neither.
    const [epoch] = await sql<{ value: string }>(H, `SELECT "value" FROM "_ember_auth_meta" WHERE "key" = 'feed_epoch'`);
    expect(epoch).toBeDefined();
    await sql(H, `DELETE FROM "_ember_auth_meta" WHERE "key" = 'feed_epoch'`);
    try {
      expect(await raw(H).remote(op("t-unreadable"))).toMatchObject({ ok: true, reset: "1" });
      expect(await sql(H, `SELECT "activeTeamId" FROM "session" WHERE "id" = ?`, sid)).toEqual([{ activeTeamId: "t-unreadable" }]);
    } finally {
      await sql(H, `INSERT INTO "_ember_auth_meta" ("key", "value") VALUES ('feed_epoch', ?)`, epoch!.value);
    }
    // Readable again: the caller's own value.
    expect(await raw(H).remote(op("t-readable"))).toMatchObject({ ok: true, reset: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/) });
  });
});

/**
 * #407 round 2 (re-check B m-1, nit-2): a recorded AUTH_BUSY through the real Auth DO's `handle` and `api`, not the Node
 * harness's copy. `/test/touch-busy` writes the session's own row (a refresh reset), then builds an AUTH_BUSY a library
 * swallows (`thrown: false`: the router's recording answers it) or throws (Better Auth's own 503 answers it).
 */
async function touchBusy(k: number, thrown: boolean) {
  const u = await userOn(k);
  const res = await raw(k).handle(
    new Request(`${ORIGIN}/api/auth/test/touch-busy`, { method: "POST", headers: { origin: ORIGIN, "content-type": "application/json", authorization: `Bearer ${u.token}` }, body: JSON.stringify({ thrown }) }),
    undefined,
    { refresh: false, shard: k },
  );
  const reset = res.headers.get("x-ember-grant-reset");
  const handle = [res.status, ((await res.json()) as { code?: string }).code, res.headers.get("retry-after"), reset === null ? null : /^[A-Za-z0-9_-]{43}$/.test(reset) ? "Kc" : reset];
  const api = await raw(k).api("touchBusy", { body: { thrown }, headers: [["authorization", `Bearer ${u.token}`]] });
  return { handle, api };
}

describe("#407: a recorded AUTH_BUSY through the Auth DO's handle and api", () => {
  const busy = { ok: false, error: { status: 503, code: "AUTH_BUSY", message: "test: a library's AUTH_BUSY after a committed write" } };
  it("swallowed after an own-row write: 503 AUTH_BUSY with the refresh reset (re-check B m-1); thrown: Better Auth's 503, its reset as before", async () => {
    expect(await touchBusy(2, false)).toEqual({ handle: [503, "AUTH_BUSY", "1", "Kc"], api: busy });
    expect(await touchBusy(2, true)).toEqual({ handle: [503, "AUTH_BUSY", "1", "Kc"], api: busy });
  });

  it("seeded bug (busy-no-reset): the swallowed AUTH_BUSY's 503 without its reset, caught", async () => {
    SHARDS_REFRESH_SEED.of = "busy-no-reset";
    expect((await touchBusy(2, false)).handle).toEqual([503, "AUTH_BUSY", "1", null]);
  });
});

it("a routing header that reaches a shard gets no further: Better Auth sees none (#436)", async () => {
  const headers = { origin: ORIGIN, "x-ember-auth-shard": "2", "x-ember-auth-route-key": "email:a%40b.test", "x-ember-auth-active-org": "1" };
  for (const opts of [undefined, { shard: 2 }]) {
    const res = await raw(2).handle(new Request(`${ORIGIN}/api/auth/test/headers`, { headers }), undefined, opts);
    expect([res.status, await res.json()]).toEqual([200, []]);
  }
});
