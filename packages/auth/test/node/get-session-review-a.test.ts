/**
 * Review A of #364 (the Opus pass at 43fad5f1): its probes, kept as regressions, each failing on that head.
 * - P1 (B1): Q12 turned off, a field hidden, Q12 on again within reconfirmAfter: a grant whose `b` predates the off is
 *   not served (D-70: a new epoch in the suffix, W = 0), so the hidden field never leaves the Worker.
 * - P2 (B2): a plugin's `init` that disables `/get-session`, over grants that already carry `b`: the Auth DO records
 *   the claims version without its `~b<bv>` suffix, under which no Worker serves a body; Better Auth answers 404.
 * - M1 (M3): a `/get-session` the Worker can never serve (an api-key header, a `customAPIKeyGetter`, no static issuer)
 *   is one plain DO call with no admission, also with the 4 slots full.
 */
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { migrate, type SqlLike } from "../../src/ddl.ts";
import { defineAuth } from "../../src/define.ts";
import { resolveAuthOptions } from "../../src/options.ts";
import { withoutBodyVersion } from "../../src/refresh/body.ts";
import { outputSchemaOf, resolvedGetSessionOffReason, visibleNamesOf, withBodyVersion } from "../../src/refresh/body-version.ts";
import { recordClaimsVersion, type FeedSettings } from "../../src/refresh/feed.ts";
import { openGrant } from "../../src/refresh/grant.ts";
import type { AuthRefreshStaticSettings } from "../../src/settings.ts";
import { BASE, world } from "./get-session-world.ts";
import { FakeAuth, gate, ISSUER, makePath, pathOptions, refresh, T0, TOKEN, tokenRequest, type Clock } from "./refresh-fake-do.ts";

const GS = `${ISSUER}${BASE}/get-session`;
const feedDb = (): SqlLike => {
  const db = new DatabaseSync(":memory:");
  return {
    exec: (q: string, ...p: unknown[]) => {
      const st = db.prepare(q);
      if (st.columns().length) {
        const rows = st.all(...(p as never[])) as Record<string, unknown>[];
        return { toArray: () => rows };
      }
      st.run(...(p as never[]));
      return { toArray: () => [] };
    },
  };
};
const opts = (returned: boolean) =>
  resolveAuthOptions(defineAuth({ emailAndPassword: { enabled: true }, user: { additionalFields: { plan: { type: "string", required: false, ...(returned ? {} : { returned: false }) } } } } as never), {
    project: "acme",
    secret: "s".repeat(40),
    baseURL: "https://app.example",
    local: true,
  });

describe("review A of #364", () => {
  it("P1 (B1): off → hide → on within reconfirmAfter: the old b is not served, the hidden field never answered", async () => {
    const sql = feedDb();
    const [vis, hid] = [opts(true), opts(false)];
    migrate(sql, vis);
    sql.exec(`CREATE TABLE "_ember_auth_meta" ("key" TEXT PRIMARY KEY, "value" TEXT NOT NULL)`);
    const s = (cv: string): FeedSettings => ({ claimsVersion: cv, claimsRollout: "auto", reconfirmAfterMs: 86_400_000, feedRetentionMs: 3_600_000, ignoreColumns: {} });
    const [vs, hs] = [outputSchemaOf(vis), outputSchemaOf(hid)];
    const cvOn = withBodyVersion("0", vs);
    recordClaimsVersion(sql, vis, s(cvOn), 1000, visibleNamesOf(vs)); // Q12 on, plan visible
    recordClaimsVersion(sql, vis, s("0"), 2000, null); // getSession: false
    const last = recordClaimsVersion(sql, hid, s(withBodyVersion("0", hs)), 3000, visibleNamesOf(hs)); // plan hidden, back on
    expect(last.record).toMatchObject({ cvW: 0, cv1: "0", cv2: cvOn });
    expect(last.warnings.join("\n")).toMatch(/no longer shows user\.plan/);

    // The grant the DO issued while Q12 was on, with plan in b.
    const w = await world({ cache: "off", config: { user: { additionalFields: { plan: { type: "string", required: false } } } } });
    w.fake.cv = { cv: cvOn, cvAt: 0, cvW: 0, cv1: null, cvAt1: null, cvW1: null, cv2: null };
    const sess = await w.session("p1@example.com", { extra: { plan: "enterprise-secret" } });
    const { r, cap } = await w.ba("/get-session", { authorization: `Bearer ${sess.bearer}` }, "?disableCookieCache=true");
    const { grant } = await w.grantFor("/get-session", r, cap!, sess.token);
    expect((await openGrant(grant, () => w.fake.subkeys.grant))!.payload.cv).toBe(cvOn);
    // The DO's record after the three deploys, at DO times after the grant; the isolate adopts it past A.
    const t = w.fake.now();
    w.fake.cv = { ...last.record, cvAt: t + 2000, cvAt1: t + 1000 };
    w.clock.t += 20_000;
    const res = await w.path.send(new Request(GS, { headers: { authorization: `Bearer ${sess.bearer}`, "x-ember-grant": grant } }), {}, undefined, undefined);
    expect({ served: w.path.stats.getSessions, refused: w.path.stats.getSessionFallbacks["claims-version"], handle: w.fake.calls.handle }).toEqual({ served: 0, refused: 1, handle: 1 });
    expect(await res.text()).not.toContain("enterprise-secret");
  });

  it("P2 (B2): a plugin's init disables /get-session; an older grant with b is not served, Better Auth answers 404", async () => {
    const initPlugin = { id: "disable-gs", init: () => ({ options: { disabledPaths: ["/get-session"] } }) };
    const w = await world({ cache: "off", config: { plugins: [initPlugin] } });
    expect(w.settings.getSession?.on).toBe(true); // the static probe cannot see init
    const sess = await w.session("p2@example.com");
    const own = await w.ba("/get-session", { authorization: `Bearer ${sess.bearer}` });
    expect(own.r.status).toBe(404);
    // The grant the previous DO version (no plugin, same Kr, same cv: the plugin has no schema) issued with a body.
    const tok = await w.ba("/token", { authorization: `Bearer ${sess.bearer}` });
    const { grant, bk } = await w.grantFor("/token", tok.r, tok.cap!, sess.token);
    expect(bk).not.toBeNull();
    // The DO's boot (worker.ts `boot`): Better Auth's resolved options turn Q12 off, so it records the claims version
    // without its suffix, as a toggle (W null): the old grants stay valid for /token, and carry a body no Worker uses.
    const why = resolvedGetSessionOffReason(w.ctx.options, w.options);
    expect(why).toMatch(/disabledPaths lists "\/get-session"/);
    const old = w.fake.cv.cv;
    w.fake.cv = { cv: withoutBodyVersion(old), cvAt: w.fake.now(), cvW: null, cv1: old, cvAt1: w.fake.cv.cvAt, cvW1: w.fake.cv.cvW, cv2: null };
    const res = await w.path.send(new Request(GS, { headers: { authorization: `Bearer ${sess.bearer}`, "x-ember-grant": grant } }), {}, undefined, undefined);
    // The Worker serves nothing: one paced DO call, which is Better Auth's own 404 on the real DO (get-session-disabled.test.ts).
    expect({ served: w.path.stats.getSessions, noBody: w.path.stats.getSessionFallbacks["no-body"], handle: w.fake.calls.handle }).toEqual({ served: 0, noBody: 1, handle: 1 });
    expect(await res.text()).not.toContain(sess.token);
  });

});

describe("M1 (M3): a /get-session the Worker can never serve takes no admission", () => {
  let clock: Clock;
  let fake: FakeAuth;
  beforeEach(async () => {
    clock = { t: T0 };
    fake = await new FakeAuth(clock).init();
  });
  // Date is faked and frozen: a hold and the class-1 window (both real time in production) run out only when the test
  // moves Date, never under the machine's load.
  beforeEach(() => void vi.useFakeTimers({ toFake: ["Date"], now: T0 }));
  afterEach(() => void vi.useRealTimers());

  const waitFor = async (cond: () => boolean) => {
    while (!cond()) await new Promise((r) => setTimeout(r, 2));
  };
  const cases = [
    ["an api-key header", { apiKeyHeaders: ["x-api-key"] }, { "x-api-key": "k" }, {}, "api-key"],
    ["a customAPIKeyGetter", { apiKeyCustomGetter: true }, {}, {}, "api-key"],
    ["no static issuer", {}, {}, { issuer: () => null }, "no-issuer"],
  ] as const;
  for (const [name, over, headers, pathOver, reason] of cases) {
    it(`${name}: ${reason}, refresh: false, one handle, no key, never held while the 4 slots are full`, async () => {
      const base = pathOptions(fake, clock).settings;
      const settings = { ...base, getSession: { on: true }, ...over } as AuthRefreshStaticSettings;
      const path = makePath(fake, clock, { settings, hold: { ms: 300, jitterMs: 0 }, ...pathOver });
      const release = gate<void>();
      fake.handleGate = release.p;
      const blockers = [0, 1, 2, 3].map(() => refresh(path, tokenRequest()));
      await waitFor(() => fake.calls.handle === 4);
      const keys = fake.calls.signingKey;
      const p = path.send(new Request(`${ISSUER}/api/auth/get-session`, { headers: { authorization: `Bearer ${TOKEN}`, ...headers } }), {}, undefined, undefined);
      // Held, it would stay held: its 300 ms hold never runs out on the frozen Date, and no slot frees before `release`.
      await waitFor(() => fake.calls.handle === 5 || path.stats.admissionHeld > 0);
      const reachedWhileFull = fake.calls.handle === 5 && path.admission().inFlight === 4;
      release.resolve();
      await Promise.all([p, ...blockers]);
      expect({
        held: path.stats.admissionHeld,
        reasons: Object.entries(path.stats.getSessionFallbacks).filter(([, n]) => n > 0),
        handle: fake.calls.handle,
        keys: fake.calls.signingKey - keys,
        opts: fake.handled.at(-1),
        reachedWhileFull,
      }).toEqual({ held: 0, reasons: [[reason, 1]], handle: 5, keys: 0, opts: { refresh: false }, reachedWhileFull: true });
    });
  }
});
