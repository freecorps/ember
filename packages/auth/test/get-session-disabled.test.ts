/**
 * #217 Q12 with #358's rule (docs/design/get-session-worker.md G5, appendix "Q12 as built"), against a real Auth DO on
 * workerd: a plugin's `init` that adds "/get-session" to Better Auth's `disabledPaths` is invisible to the static probe
 * (it reads the config object), so the Worker still tries `/get-session`. The Auth DO reads Better Auth's resolved
 * options at boot and issues no grant body: the Worker serves no session answer, and the request gets Better Auth's own
 * 404. The control, the same object without the plugin, shows the grant would otherwise be served.
 */
import { afterEach, describe, expect, it } from "vitest";
import { ORIGIN, rnd, worker } from "./helpers.ts";
import { feedDefaults, feedSwitch, feedWorkerOf } from "./worker.ts";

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

/** A feed object of `variant` with Q12 on: a signed-up user, its session token and a grant from a DO-path `/token`. */
async function world(variant: "base" | "gsDisabledByInit") {
  Object.assign(feedSwitch, { variant, getSession: true });
  const name = `gs-disabled-${variant}-${rnd()}`;
  const up = await call(name, "feed-worker", "/sign-up/email", { body: { email: `g-${rnd()}@example.com`, password: "correct horse battery staple", name: "G" } });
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

describe("/get-session disabled by a plugin's init (#217 Q12, #358)", () => {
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
      const { name, session, grant, w } = await world("gsDisabledByInit");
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
});
