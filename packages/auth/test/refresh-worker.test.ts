/**
 * #217 slice b5, the Worker refresh path against a real Auth DO on workerd (docs/design/auth-refresh.md §2.3, §6.2):
 * `emberAuthLazy` and `emberAuth` are one path (the same answers, one set of counters, Better Auth never loaded by the
 * lazy one), and a `worker`-mode Worker in front of a DO booted with the mode off mints nothing B after that boot
 * (D-b8). `feedMaxAge` 2 s: A = 2 s, S = 1 s, B = 3 s.
 */
import { createExecutionContext, env, evictDurableObject, runInDurableObject, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ORIGIN, rnd, worker } from "./helpers.ts";
import { feedDefaults, feedSwitch, feedWorkerOf, moveFeedClock } from "./worker.ts";

const B = 3_000;
const JWT = /^[\w-]+\.[\w-]+\.[\w-]+$/;
const GRANT = /^eg1\./;

type Route = "feed-worker" | "feed-worker-lazy";
const call = (name: string, route: Route, path: string, o: { session?: string; grant?: string; body?: unknown } = {}) =>
  worker.fetch(`${ORIGIN}/api/auth${path}`, {
    method: o.body === undefined ? "GET" : "POST",
    headers: {
      origin: ORIGIN,
      "x-auth": route,
      "x-feed-name": name,
      ...(o.body === undefined ? {} : { "content-type": "application/json" }),
      ...(o.session ? { authorization: `Bearer ${o.session}` } : {}),
      ...(o.grant ? { "x-ember-grant": o.grant } : {}),
    },
    ...(o.body === undefined ? {} : { body: JSON.stringify(o.body) }),
  });

/** A feed object with a signed-up user: its name, the session token, and a grant from the DO path. */
async function world() {
  const name = `worker-${rnd()}`;
  const up = await call(name, "feed-worker", "/sign-up/email", { body: { email: `w-${rnd()}@example.com`, password: "correct horse battery staple", name: "W" } });
  expect(up.status).toBe(200);
  await up.text();
  const session = up.headers.get("set-auth-token")!;
  const first = await call(name, "feed-worker", "/token", { session });
  expect(first.status).toBe(200);
  await first.text();
  const grant = first.headers.get("set-auth-grant")!;
  expect(grant).toMatch(/^eg1\./);
  return { name, session, grant, w: feedWorkerOf(name) };
}

/** `/token` with a grant through `route`: status, JWT, next grant, whether the Worker minted it and its fallback reason. */
async function refresh(name: string, route: Route, session: string, grant: string) {
  const { full } = feedWorkerOf(name);
  const before = full.workerStats();
  const r = await call(name, route, "/token", { session, grant });
  const body = (await r.json().catch(() => null)) as { token?: string } | null;
  const after = full.workerStats();
  const reason = (Object.keys(after.refreshFallbacks) as Array<keyof typeof after.refreshFallbacks>).find((k) => after.refreshFallbacks[k] > before.refreshFallbacks[k]) ?? null;
  return { status: r.status, jwt: body?.token ?? null, grant: r.headers.get("set-auth-grant"), minted: after.refreshes > before.refreshes, reason };
}

describe("Worker refresh against a real Auth DO (#217 b5)", () => {
  // The feed's clock, the object's and its Workers', frozen: a snapshot ages only when a test moves it (#330).
  beforeEach(() => void (feedSwitch.clock = Date.now()));
  afterEach(() => void Object.assign(feedSwitch, feedDefaults));

  it("emberAuthLazy ≡ emberAuth: one path, the same answers and counters; the lazy Worker never loads Better Auth", async () => {
    const { name, session, grant, w } = await world();
    const subjects = new Set<string>();
    for (const route of ["feed-worker", "feed-worker-lazy", "feed-worker-lazy", "feed-worker"] as const) {
      const r = await refresh(name, route, session, grant);
      expect(r, route).toEqual({ status: 200, jwt: expect.stringMatching(JWT), grant: expect.stringMatching(GRANT), minted: true, reason: null });
      subjects.add((await w.full.verify(r.jwt!))!.subject);
    }
    expect(subjects.size).toBe(1);
    // The lazy form reports the refresh counters (it hashes nothing itself): the same object's.
    const { workerHashes: _h, workerVerifies: _v, ...refreshStats } = w.full.workerStats();
    expect(w.lazy.workerStats()).toEqual(refreshStats);
    expect(w.full.workerStats().refreshes).toBe(4);
    // A tampered grant: the same fallback (and the DO's answer) whichever Worker form takes it.
    const bad = `${grant.slice(0, -2)}${grant.endsWith("A") ? "B" : "A"}A`;
    for (const route of ["feed-worker", "feed-worker-lazy"] as const) {
      // The DO path renews (a new grant: the tampered one's `prev` is refused, the session is fine).
      expect(await refresh(name, route, session, bad), route).toEqual({ status: 200, jwt: expect.stringMatching(JWT), grant: expect.stringMatching(GRANT), minted: false, reason: "bad-grant" });
    }
    expect(w.lazy.loaded()).toBe(false);
  });

  it("a JWT the Worker minted tells the same claims as the Auth DO's (`ember.prewarm`, #243), and a marked renewal none", async () => {
    const { session, grant, w } = await world();
    const ask = async (a: typeof w.full | typeof w.lazy, query: string, sent: string) => {
      const before = w.full.workerStats().refreshes;
      const told: unknown[][] = [];
      const ctx = createExecutionContext();
      const r = (await a.fetch(new Request(`${ORIGIN}/api/auth/token${query}`, { headers: { origin: ORIGIN, authorization: `Bearer ${session}`, "x-ember-grant": sent } }), undefined, ctx, (...x) => void told.push(x)))!;
      expect(((await r.json()) as { token: string }).token).toMatch(JWT);
      await waitOnExecutionContext(ctx);
      return { told, minted: w.full.workerStats().refreshes > before };
    };
    // `none`: the Auth DO mints.
    const byDo = await ask(w.full, "", "none");
    expect(byDo).toEqual({ minted: false, told: [[expect.objectContaining({ sid: expect.any(String) }), { org: "org" }]] });
    for (const a of [w.full, w.lazy]) {
      expect(await ask(a, "", grant)).toEqual({ minted: true, told: byDo.told });
      expect(await ask(a, "?renewal=1", grant)).toEqual({ minted: true, told: [] });
    }
  });

  it("mode off under a worker-mode Worker (D-b8): no Worker mint B after the boot that turned it off; the DO path serves", async () => {
    const { name, session, grant, w } = await world();
    expect(await refresh(name, "feed-worker", session, grant)).toEqual({ status: 200, jwt: expect.stringMatching(JWT), grant: expect.stringMatching(GRANT), minted: true, reason: null });
    // A deploy that turns the mode off (or a rollback): the object boots with it off.
    feedSwitch.on = false;
    const stub = env.AUTH_FEED.get(env.AUTH_FEED.idFromName(name));
    await evictDurableObject(stub);
    await runInDurableObject(stub, () => undefined);
    // Inside B after that boot, D-b8 allows exactly two answers: a Worker mint on a snapshot from before the boot, or
    // the DO path once the Worker learnt the mode is off (no grant). Which one depends on the snapshot's age.
    const early = await refresh(name, "feed-worker", session, grant);
    if (early.minted) expect(early).toEqual({ status: 200, jwt: expect.stringMatching(JWT), grant: expect.stringMatching(GRANT), minted: true, reason: null });
    else expect(early).toEqual({ status: 200, jwt: expect.stringMatching(JWT), grant: null, minted: false, reason: "do-disabled" });
    expect(await w.full.verify(early.jwt!)).toMatchObject({ subject: expect.any(String) });
    // B after that boot on the feed's clock (within B the Worker may still mint on a snapshot from before it: D-b8
    // bounds it, no more).
    moveFeedClock(B + 50);
    const minted = w.full.workerStats().refreshes;
    for (let i = 0; i < 3; i++) {
      const r = await refresh(name, "feed-worker", session, grant);
      // The DO path mints, with the mode off: no grant. The Worker learnt the mode is off (RefreshDisabled).
      expect(r, `refresh ${i}`).toEqual({ status: 200, jwt: expect.stringMatching(JWT), grant: null, minted: false, reason: "do-disabled" });
      expect(await w.full.verify(r.jwt!)).toMatchObject({ subject: expect.any(String) });
    }
    expect(w.full.workerStats().refreshes).toBe(minted);
  });
});
