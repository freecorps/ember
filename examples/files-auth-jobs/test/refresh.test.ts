// Worker-side refresh with revocation (#217 b5, docs/design/auth-refresh.md §5, §5.1) on workerd, with the real Auth
// DO in `ember.refresh` mode "worker" and `feedMaxAge` 2 s (test/worker.ts): A = 2 s, S = 1 s, B = A + S = 3 s.
// - A sign-out whose session-end hook calls `revokeSockets`: a JWT the Worker mints inside the window (from a snapshot
//   taken before the sign-out) is refused by the shard, and the first refresh after B answers 401.
// - A "member removed" revocation (`{ subject }`): the client asks for a `fresh` token (`x-ember-grant: none`, the
//   Auth DO mints it) and its socket and an HTTP mutation go on.
import { env } from "cloudflare:test";
import { selfFetch, testClient, watch } from "@freecorps/ember-example-testing";
import { describe, expect, it } from "vitest";
import { api } from "../ember/_generated/api";
import { createAuth } from "../web/src/auth";
import worker, { auth } from "./worker";

const BASE = "http://localhost:8787";
const B = 3_000;
const JWT = /^[\w-]+\.[\w-]+\.[\w-]+$/;
const GRANT = /^eg1\./;
/** A 401 of the DO path once the Worker's snapshot holds the sign-out, or once it is too old to decide on. */
const refused = (r: { status: number; jwt: string | null; minted: boolean; reason: string | null }) => {
  expect({ status: r.status, jwt: r.jwt, minted: r.minted }).toEqual({ status: 401, jwt: null, minted: false });
  expect(["invalidated", "feed-stale"]).toContain(r.reason);
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const claimsOf = (jwt: string) => JSON.parse(atob(jwt.split(".")[1]!.replaceAll("-", "+").replaceAll("_", "/"))) as { sid: string; sub: string; iat: number };

async function until<T>(f: () => Promise<T> | T, ok: (x: T) => boolean, ms = 15_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const x = await f();
    if (ok(x)) return x;
    if (Date.now() > end) throw new Error(`until: timed out (last: ${JSON.stringify(x)})`);
    await sleep(20);
  }
}

let n = 0;
const email = (name: string) => `${name}-${Date.now()}-${n++}@example.test`.toLowerCase();

/** `GET /api/auth/token` with a session token and, optionally, a grant: the status, the JWT, and the Worker's counters. */
async function token(session: string, grant?: string | null) {
  const before = auth.workerStats();
  const r = await selfFetch(`${BASE}/api/auth/token`, { headers: { origin: BASE, authorization: `Bearer ${session}`, ...(grant ? { "x-ember-grant": grant } : {}) } });
  const body = (await r.json().catch(() => null)) as { token?: string } | null;
  const after = auth.workerStats();
  const reason = (Object.keys(after.refreshFallbacks) as Array<keyof typeof after.refreshFallbacks>).find((k) => after.refreshFallbacks[k] > before.refreshFallbacks[k]) ?? null;
  return { status: r.status, jwt: body?.token ?? null, grant: r.headers.get("set-auth-grant"), minted: after.refreshes > before.refreshes, reason };
}

/** `POST /api/query` with a JWT: the HTTP status and body. */
async function query(shard: string, jwt: string) {
  const r = await selfFetch(`${BASE}/api/query`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${jwt}` }, body: JSON.stringify({ fn: "users:me", args: {}, shard }) });
  return { status: r.status, body: (await r.json()) as { ok: boolean; value?: unknown; error?: { code: string; revoked?: boolean } } };
}

describe("Worker refresh and revocation (#217 b5)", () => {
  it("sign-out + the session-end hook's revokeSockets: a JWT minted inside the window is refused by the shard; the first refresh after B is a 401", async () => {
    const up = await selfFetch(`${BASE}/api/auth/sign-up/email`, {
      method: "POST",
      headers: { origin: BASE, "content-type": "application/json" },
      body: JSON.stringify({ email: email("out"), password: "correct horse battery staple", name: "Out" }),
    });
    const session = up.headers.get("set-auth-token")!;
    const shard = `org:refresh-out-${Date.now()}-${n++}`;
    // No grant yet: the DO path issues one. Then the Worker mints, which leaves this isolate a fresh snapshot.
    const first = await token(session);
    expect(first).toEqual({ status: 200, jwt: expect.stringMatching(JWT), grant: expect.stringMatching(GRANT), minted: false, reason: "no-grant" });
    const grant = first.grant!;
    const worker1 = await token(session, grant);
    expect(worker1).toEqual({ status: 200, jwt: expect.stringMatching(JWT), grant: expect.stringMatching(GRANT), minted: true, reason: null });
    const { sid } = claimsOf(first.jwt!);
    // A token the Worker minted is accepted by the shard until the revocation below.
    expect((await query(shard, worker1.jwt!)).body.ok).toBe(true);

    const out = await selfFetch(`${BASE}/api/auth/sign-out`, { method: "POST", headers: { origin: BASE, authorization: `Bearer ${session}`, "content-type": "application/json" }, body: "{}" });
    expect(out.status).toBe(200);
    const signedOutAt = Date.now();
    // The app's session-end hook (Better Auth `databaseHooks.session.delete.after`), after the Auth DO's write.
    await worker.revokeSockets(env as never, shard, { claim: "sid", value: sid });
    // Every run: the shard refuses a Worker-minted token whose iat is before the revocation, the branch a token the
    // Worker mints inside the window takes (its iat is backdated to a snapshot from before the sign-out, so it is also
    // before the revocation). Its sid and iat say why.
    expect(claimsOf(worker1.jwt!).sid).toBe(sid);
    expect(claimsOf(worker1.jwt!).iat * 1000).toBeLessThan(signedOutAt);
    expect(await query(shard, worker1.jwt!)).toEqual({ status: 400, body: { ok: false, error: expect.objectContaining({ code: "unauthenticated", revoked: true }) } });

    // Inside the window the Worker may still decide on its snapshot from before the sign-out (younger than A): it
    // mints, backdated to that snapshot minus S, so every shard that recorded the revocation refuses the token. A
    // snapshot refreshed since holds the sign-out: the DO path, a 401. Which one depends on the snapshot's age, not on
    // anything this test measures, so both are asserted exactly.
    const inside = await token(session, grant);
    if (inside.minted) {
      expect(inside).toEqual({ status: 200, jwt: expect.stringMatching(JWT), grant: expect.stringMatching(GRANT), minted: true, reason: null });
      expect(claimsOf(inside.jwt!).sid).toBe(sid);
      expect(await query(shard, inside.jwt!)).toEqual({ status: 400, body: { ok: false, error: expect.objectContaining({ code: "unauthenticated", revoked: true }) } });
    } else refused(inside);

    // B after the sign-out every snapshot the Worker may use holds the session's row: the DO path, a 401.
    await sleep(Math.max(0, signedOutAt + B + 50 - Date.now()));
    refused(await token(session, grant));
  });

  it("a member-removed revocation ({ subject }): `fresh` re-auths the socket and an HTTP mutation", async () => {
    const memory = new Map<string, string>();
    const storage = { getItem: (k: string) => memory.get(k) ?? null, setItem: (k: string, v: string) => void memory.set(k, v), removeItem: (k: string) => void memory.delete(k) };
    // Two token sources over one session (as two tabs): one for the socket client, one for HTTP calls.
    const sockAuth = createAuth({ baseUrl: BASE, storage, fetch: selfFetch, origin: BASE });
    await sockAuth.signUp({ email: email("member"), password: "correct horse battery staple", name: "Member" });
    const httpAuth = createAuth({ baseUrl: BASE, storage, fetch: selfFetch, origin: BASE });
    let sockFresh = 0;
    const sock = testClient({ auth: (o) => (o?.fresh && sockFresh++, sockAuth.fetchToken(o)) });
    /** `POST /api/mutation` (an HTTP client's write, as `EmberClient.post` sends it). */
    const mutation = async (jwt: string, rate: number) => {
      const r = await selfFetch(`${BASE}/api/mutation`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${jwt}` },
        // A row of its own per call: each write is a fresh insert, never an update of the one before.
        body: JSON.stringify({ fn: "rates:setRate", args: { base: `M${n++}`, quote: "ZZZ", rate }, shard: "global:main" }),
      });
      return { status: r.status, body: (await r.json()) as { ok: boolean; error?: { code: string; revoked?: boolean } } };
    };
    try {
      const me = watch(sock, api.users.me, {});
      const user = (await until(() => me.last()?.value, (v) => !!v)) as { id: string };
      // The HTTP side's JWT, minted before the revocation (its first /token: the DO path, which issues a grant).
      const cached = (await httpAuth.fetchToken())!;
      expect(await mutation(cached, 1)).toMatchObject({ status: 200, body: { ok: true } });
      const clientFresh = auth.workerStats().refreshFallbacks["client-fresh"];

      // An app's "member removed" hook ends the user's access on global:main.
      await worker.revokeSockets(env as never, "global:main", { subject: user.id });

      // HTTP: the cached JWT is refused as revoked; a fresh token (`x-ember-grant: none`: the Auth DO mints it) goes
      // through, or, minted in the revocation's second, once more 2 s after that refusal (§5.1).
      expect(await mutation(cached, 2)).toMatchObject({ status: 400, body: { ok: false, error: { code: "unauthenticated", revoked: true } } });
      let r = await mutation((await httpAuth.fetchToken({ fresh: true }))!, 2);
      if (!r.body.ok) {
        expect(r.body.error).toMatchObject({ code: "unauthenticated", revoked: true });
        await sleep(2_000);
        r = await mutation((await httpAuth.fetchToken({ fresh: true }))!, 2);
      }
      expect(r).toMatchObject({ status: 200, body: { ok: true } });

      // The socket: told authExpired (revoked), re-authenticated with a fresh token; a new subscription runs on it.
      await until(() => sockFresh, (k) => k >= 1);
      const files = watch(sock, api.files.list, {});
      expect(await until(() => files.last()?.value, (v) => Array.isArray(v))).toEqual([]);
      expect(sock.connectionState().connected).toBe(true);
      // Every fresh token came from the Auth DO (`client-fresh`), never from a Worker snapshot.
      expect(auth.workerStats().refreshFallbacks["client-fresh"]).toBeGreaterThanOrEqual(clientFresh + 2);
      files.stop();
      me.stop();
    } finally {
      sock.close();
    }
  });
});
