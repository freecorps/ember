// `GET /api/_ember/auth/status` and `keys/rotate`'s `wrappedUnder` (#217 slice b1, docs/design/auth-refresh.md §4.3)
// against this app's real runtime and Auth DO on workerd: what `ember keys status` and `ember keys rotate
// --auth-secret` read. This app runs with the auth secret's generation 0 only, and Worker-side refresh on (#217 b5).
import { SELF } from "cloudflare:test";
import { authRefreshOptions } from "@freecorps/ember-auth";
import { describe, expect, it } from "vitest";
import { refreshConfig } from "./worker.ts";

/**
 * The claims version the Auth DO records: claimsVersion 0 with `/get-session`'s output version folded in (#217 Q12,
 * get-session-worker.md G11), the string `ember deploy` compares.
 */
const CV = authRefreshOptions(refreshConfig)!.claimsVersion;
if (!/^0~b[\w-]{22}$/.test(CV)) throw new Error(`unexpected claims version ${CV}`);

/** When this file started: the Auth DO it reaches boots after. */
const T0 = Date.now();
/** A time in ms between T0 and now (a DO's boot time is not known in advance). */
const since = { asymmetricMatch: (x: unknown) => Number.isInteger(x) && (x as number) >= T0 && (x as number) <= Date.now(), toString: () => "a time since this file started", toAsymmetricMatcher: () => "a time since this file started" };

const admin = (path: string, init: { method?: string; token?: string; body?: string } = {}) =>
  SELF.fetch(`http://localhost:8787/api/_ember/${path}`, {
    method: init.method ?? "GET",
    headers: { authorization: `Bearer ${init.token ?? "admin-secret"}`, ...(init.body === undefined ? {} : { "content-type": "application/json" }) },
    ...(init.body === undefined ? {} : { body: init.body }),
  });

describe("auth key status (admin)", () => {
  it("is listed in capabilities, needs the admin token, and reports the key material", async () => {
    const caps = (await (await admin("capabilities")).json()) as { features: string[] };
    expect(caps.features).toContain("auth/status");
    expect((await admin("auth/status", { token: "nope" })).status).toBe(401);
    expect((await admin("auth/status", { method: "POST" })).status).toBe(405);

    // A rotation mints the newest JWT key under generation 0 and confirms it.
    const rotated = await admin("keys/rotate", { method: "POST" });
    expect(rotated.status).toBe(200);
    const body = (await rotated.json()) as { ok: boolean; kids: string[]; wrappedUnder?: unknown };
    expect(body).toMatchObject({ ok: true, wrappedUnder: 0 });
    expect(body.kids.length).toBeGreaterThan(0);

    const status = await admin("auth/status");
    expect(status.status).toBe(200);
    // Worker-side refresh is on (`ember.refresh` mode "worker", test/worker.ts): a grant key, and what `ember deploy`
    // checks a claimsVersion bump against (#217 b5): the version record, the live sessions, the reconfirmation rate.
    expect(await status.json()).toEqual({
      ok: true,
      grantKey: "ok",
      wrappedUnder: 0,
      // claimsVersion 0 (with Q12's `~b<bv>`), never bumped: its record starts at the Auth DO's first boot, in this file.
      claimsVersion: { cv: CV, cvAt: since, cvW: 0, cv1: null, cvAt1: null, cvW1: null, cv2: null, open: false, previousOpen: false },
      // No sign-up in this file: no live session, no reconfirmation renewal.
      sessions: 0,
      reconfirmRate: 0,
      beyondSupportedScale: false,
      // #217 Q12: the Auth DO issues grant bodies (no plugin's init turns it off here).
      getSession: { on: true },
    });
  });

  it("keys/rotate with a rotation id: applied once, a retry answers the recorded rotation; keys are the Auth DO's set", async () => {
    type Rotated = { ok: boolean; kids: string[]; keys: Array<{ kid: string }>; wrappedUnder?: number; replayed?: boolean };
    const rotate = async (body?: string) => {
      const r = await admin("keys/rotate", { method: "POST", ...(body === undefined ? {} : { body }) });
      return { status: r.status, body: (await r.json()) as Rotated };
    };
    const rotationId = `test-${crypto.randomUUID()}`;
    const first = await rotate(JSON.stringify({ rotationId }));
    expect(first.status).toBe(200);
    expect(first.body.replayed).toBeUndefined();
    // The id is echoed: the handler that answered applied it.
    expect(first.body).toMatchObject({ rotationId });
    expect(first.body.keys.map((k) => k.kid)).toEqual(first.body.kids);
    const again = await rotate(JSON.stringify({ rotationId }));
    expect(again.body).toEqual({ ...first.body, replayed: true });
    // The dashboard's `{}` and an empty body rotate as before: one key each.
    const plain = await rotate("{}");
    expect(plain.body.kids).toHaveLength(first.body.kids.length + 1);
    expect((await rotate()).body.kids).toHaveLength(first.body.kids.length + 2);
    // A malformed id or body is refused before any rotation.
    // Not JSON, not an object, another key (a misspelled id) or an extra one: never a rotation that ignores it.
    const valid = `test-${crypto.randomUUID()}`;
    for (const bad of [
      JSON.stringify({ rotationId: "short" }),
      JSON.stringify({ rotationId: 42 }),
      JSON.stringify({ rotationId: "x".repeat(16) + "!" }),
      "{not json",
      "[]",
      "1",
      '"x"',
      "true",
      "null",
      JSON.stringify({ rotationID: valid }),
      JSON.stringify({ rotationId: valid, extra: 1 }),
    ]) {
      expect((await rotate(bad)).status, bad).toBe(400);
    }
    expect((await rotate(JSON.stringify({ rotationId: `other-${crypto.randomUUID()}` }))).body.kids).toHaveLength(first.body.kids.length + 3);
  });

  it("keys/rotate-once: the id required (400 without or malformed), applied once, echoed; listed as a feature", async () => {
    type Rotated = { ok: boolean; kids: string[]; keys: Array<{ kid: string }>; wrappedUnder?: number; replayed?: boolean; rotationId?: string; error?: { code: string } };
    const once = async (body?: string) => {
      const r = await admin("keys/rotate-once", { method: "POST", ...(body === undefined ? {} : { body }) });
      return { status: r.status, body: (await r.json()) as Rotated };
    };
    const caps = (await (await admin("capabilities")).json()) as { features: string[] };
    expect(caps.features).toContain("keys/rotate-once");
    expect((await admin("keys/rotate-once")).status).toBe(405);
    const before = (await (await admin("keys/rotate", { method: "POST" })).json()) as Rotated;
    for (const bad of [undefined, "{}", JSON.stringify({ rotationId: "short" }), JSON.stringify({ rotationId: 42 }), "[]", "{not json", JSON.stringify({ rotationID: `test-${crypto.randomUUID()}` })]) {
      expect((await once(bad)).status, String(bad)).toBe(400);
    }
    const rotationId = `once-${crypto.randomUUID()}`;
    const first = await once(JSON.stringify({ rotationId }));
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ ok: true, rotationId });
    expect(first.body.replayed).toBeUndefined();
    expect(first.body.kids).toHaveLength(before.kids.length + 1);
    const again = await once(JSON.stringify({ rotationId }));
    expect(again.body).toEqual({ ...first.body, replayed: true });
    // The 400s rotated nothing.
    expect(again.body.kids).toHaveLength(before.kids.length + 1);
  });
});
