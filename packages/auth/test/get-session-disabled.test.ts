/**
 * #217 Q12 with #358's rule (docs/design/get-session-worker.md G5, appendix "Q12 as built"), against a real Auth DO on
 * workerd: a plugin's `init` that adds "/get-session" to Better Auth's `disabledPaths` is invisible to the static probe
 * (it reads the config object), so the Worker still tries `/get-session`. The Auth DO reads Better Auth's resolved
 * options (#358's one lazy read, before any key, page, grant or status) and issues no grant body: the Worker serves no session answer, and the request gets Better Auth's own
 * 404. The control, the same object without the plugin, shows the grant would otherwise be served.
 *
 * Review A of #364 (B2, D-70): a grant issued with a body before the plugin, on the same object, is not served either:
 * the DO records the claims version without its `~b<bv>` suffix, under which no Worker uses a body. Turned back on
 * within reconfirmAfter, a new epoch in the suffix retires that body for good (W = 0). And m2: a `/get-session` that reaches
 * the DO with a grant older than its reconfirmAfter is a renewal, counted in the reconfirmation rate (D-b22).
 */
import { env, evictDurableObject, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AuthRpc } from "../src/worker.ts";
import { ORIGIN, rnd, worker } from "./helpers.ts";
import { feedDefaults, feedSwitch, feedWorkerOf, moveFeedClock } from "./worker.ts";

type Route = "feed" | "feed-worker" | "feed-worker-lazy";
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

/**
 * A feed object of `variant` with Q12 on: a signed-up user, its session token and a grant from a DO-path `/token`, all
 * through `route` (the full and the lazy Worker front the same object, `instance: name`, so either one's grant is the
 * object's own).
 */
async function world(variant: "base" | "gsDisabledByInit", route: Route = "feed-worker") {
  Object.assign(feedSwitch, { variant, getSession: true });
  const name = `gs-disabled-${variant}-${rnd()}`;
  const up = await call(name, route, "/sign-up/email", { body: { email: `g-${rnd()}@example.com`, password: "correct horse battery staple", name: "G" } });
  expect(up.status).toBe(200);
  await up.text();
  const session = up.headers.get("set-auth-token")!;
  const first = await call(name, route, "/token", { session });
  expect(first.status).toBe(200);
  await first.text();
  const grant = first.headers.get("set-auth-grant")!;
  expect(grant).toMatch(/^eg1\./);
  return { name, session, grant, w: feedWorkerOf(name) };
}

const stubOf = (name: string) => env.AUTH_FEED.get(env.AUTH_FEED.idFromName(name)) as unknown as DurableObjectStub & AuthRpc;
/** A new boot of the same object, with whatever `feedSwitch` says now. */
const reboot = async (name: string) => {
  const stub = stubOf(name);
  await evictDurableObject(stub);
  await runInDurableObject(stub, (_i, state) => state.storage.sql.exec("SELECT 1").toArray());
};
const cvOf = async (name: string) => (await stubOf(name).authStatus()).claimsVersion?.cv;
/**
 * Past A (2 s) on the feed's clock, the object's and its Workers' (frozen by `beforeEach`): the isolate's snapshot is
 * older than A, so its next request refreshes it, waiting until the DO answers, and sees the DO's new claims version.
 * The test moves the clock: no sleep, and no load can make the snapshot older or the refresh miss a wait (#330). It
 * throws when the clock is not frozen.
 */
const pastA = () => moveFeedClock(2_200);

describe("/get-session disabled by a plugin's init (#217 Q12, #358)", () => {
  beforeEach(() => void (feedSwitch.clock = Date.now()));
  afterEach(() => void Object.assign(feedSwitch, feedDefaults));

  it("control: without the plugin, the Worker serves /get-session from the grant", async () => {
    const { name, session, grant, w } = await world("base");
    expect(w.full.workerStats().getSessions).toBe(0);
    const r = await call(name, "feed-worker", "/get-session", { session, grant });
    expect(r.status).toBe(200);
    expect(((await r.json()) as { session?: unknown } | null)?.session).toBeTruthy();
    expect(w.full.workerStats().getSessions).toBe(1);
  });

  for (const route of ["feed-worker", "feed-worker-lazy"] as const) {
    it(`${route}: no grant body, so no session answer: Better Auth's own 404, after one DO call (no-body)`, async () => {
      const { name, session, grant, w } = await world("gsDisabledByInit", route);
      // What Better Auth answers for this request in the Auth DO, with no Worker path in front.
      const own = await call(name, "feed", "/get-session", { session });
      const ownBody = await own.text();
      expect(own.status).toBe(404);
      const before = w.full.workerStats();
      const r = await call(name, route, "/get-session", { session, grant });
      expect({ status: r.status, body: await r.text() }).toEqual({ status: 404, body: ownBody });
      expect(r.headers.get("set-auth-jwt")).toBeNull();
      const after = w.full.workerStats();
      expect(after.getSessions).toBe(before.getSessions);
      expect(after.getSessionFallbacks["no-body"]).toBe(before.getSessionFallbacks["no-body"] + 1);
      // `/token` is not disabled: the same grant still renews it in the Worker.
      const t = await call(name, route, "/token", { session, grant });
      expect(t.status).toBe(200);
      await t.text();
      expect(w.full.workerStats().refreshes).toBe(after.refreshes + 1);
    });
  }

  it("an older grant with a body, from before the plugin, on the same object: not served (B2); Q12 back on: a new epoch retires it (D-70)", async () => {
    const { name, session, grant, w } = await world("base");
    const cvOn = await cvOf(name);
    expect(cvOn).toMatch(/~b[\w-]{22}$/);
    // The plugin's deploy: Q12 off at the DO, the suffix dropped, no rollout (the grant stays valid for /token).
    feedSwitch.variant = "gsDisabledByInit";
    await reboot(name);
    expect(await cvOf(name)).toBe(cvOn!.replace(/~b[\w-]{22}$/, ""));
    // The next deploy with the plugin (Gitar on #364): the same boot decision, so the record does not change, and the
    // status says why, which `ember deploy` prints instead of "turned on".
    const offRecord = (await stubOf(name).authStatus()).claimsVersion;
    await reboot(name);
    const status = await stubOf(name).authStatus();
    expect(status.claimsVersion).toEqual(offRecord);
    expect(status.getSession).toEqual({ on: false, why: expect.stringMatching(/disabledPaths|output schema/) });
    pastA();
    const own = await call(name, "feed", "/get-session", { session });
    const ownBody = await own.text();
    expect(own.status).toBe(404);
    const before = w.full.workerStats();
    const r = await call(name, "feed-worker", "/get-session", { session, grant });
    expect({ status: r.status, body: await r.text() }).toEqual({ status: 404, body: ownBody });
    const after = w.full.workerStats();
    expect({ served: after.getSessions - before.getSessions, noBody: after.getSessionFallbacks["no-body"] - before.getSessionFallbacks["no-body"] }).toEqual({ served: 0, noBody: 1 });
    const t = await call(name, "feed-worker", "/token", { session, grant });
    expect(t.status).toBe(200);
    await t.text();
    expect(w.full.workerStats().refreshes).toBe(after.refreshes + 1);
    // The plugin removed within reconfirmAfter: Q12 on again, a new epoch, W = 0, so the old grant is not current.
    feedSwitch.variant = "base";
    await reboot(name);
    const reOn = await stubOf(name).authStatus();
    expect(reOn.claimsVersion).toMatchObject({ cv: `${cvOn}.1`, cvW: 0, cv2: cvOn });
    expect(reOn.getSession).toEqual({ on: true });
    pastA();
    const again = w.full.workerStats();
    const back = await call(name, "feed-worker", "/get-session", { session, grant });
    expect(back.status).toBe(200);
    const fresh = back.headers.get("set-auth-grant")!;
    await back.text();
    expect(w.full.workerStats().getSessionFallbacks["claims-version"]).toBe(again.getSessionFallbacks["claims-version"] + 1);
    // The DO's answer carried a grant on the new version: the Worker serves it.
    const next = await call(name, "feed-worker", "/get-session", { session, grant: fresh });
    expect(next.status).toBe(200);
    await next.text();
    expect(w.full.workerStats().getSessions).toBe(again.getSessions + 1);
  });

  it("m2: a /get-session renewal at the DO, its grant older than reconfirmAfter, counts in the reconfirmation rate (D-b22)", async () => {
    // The DO's reconfirmAfter is 1 s; the Worker's static one stays 24 h, so a claims-version bump with no rollout is
    // what sends the grant to the DO (as `prev`), past the DO's reconfirmAfter: a renewal by D-b22's rule.
    feedSwitch.reconfirmAfterMs = 1_000;
    const { name, session, grant, w } = await world("base");
    Object.assign(feedSwitch, { claimsVersion: 1, claimsRollout: 0 });
    await reboot(name);
    expect((await stubOf(name).authStatus()).reconfirmRate).toBe(0);
    pastA();
    const before = w.full.workerStats();
    const r = await call(name, "feed-worker", "/get-session", { session, grant });
    expect(r.status).toBe(200);
    await r.text();
    expect(w.full.workerStats().getSessionFallbacks["claims-version"]).toBe(before.getSessionFallbacks["claims-version"] + 1);
    expect((await stubOf(name).authStatus()).reconfirmRate).toBeGreaterThan(0);
  });
});
