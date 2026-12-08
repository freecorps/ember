// `ember deploy`'s claims version check (#217 b5, docs/design/auth-refresh.md §2.6, D-b22): the deployed Auth DO's
// status against the config being deployed, warnings only.
import { describe, expect, it } from "vitest";
import { claimsVersionWarnings } from "../src/deploy/claims.ts";

const URL_ = "https://app.example.workers.dev";
const record = (o: Record<string, unknown> = {}) => ({ cv: "1", cvAt: 0, cvW: 0, cv1: "0", cvAt1: 0, cvW1: 0, cv2: null, open: false, previousOpen: false, ...o });
/** A fake `fetch` answering the status endpoint with `body` (and recording what it was asked). */
const answering = (body: unknown, status = 200) => {
  const seen: Array<{ url: string; auth: string | null }> = [];
  const f = (async (input: RequestInfo | URL, init?: RequestInit) => {
    seen.push({ url: String(input), auth: new Headers(init?.headers).get("authorization") });
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return { f, seen };
};
const warn = (body: unknown, refresh: { claimsVersion: string; claimsRollout: number | "auto" }, status = 200) => {
  const { f, seen } = answering(body, status);
  return claimsVersionWarnings({ url: URL_, adminToken: "t0ken", refresh, fetch: f }).then((w) => ({ w, seen }));
};

describe("claimsVersionWarnings", () => {
  it("reads GET /api/_ember/auth/status with the admin token; the same version: nothing to say", async () => {
    const { w, seen } = await warn({ ok: true, grantKey: "ok", wrappedUnder: 0, claimsVersion: record(), sessions: 9_000, reconfirmRate: 1, beyondSupportedScale: false }, { claimsVersion: "1", claimsRollout: 1_000 });
    expect(w).toEqual([]);
    expect(seen).toEqual([{ url: `${URL_}/api/_ember/auth/status`, auth: "Bearer t0ken" }]);
  });

  it("a bump whose claimsRollout is shorter than the live sessions at 150/s; auto never is", async () => {
    const body = { ok: true, claimsVersion: record(), sessions: 15_000, reconfirmRate: 0, beyondSupportedScale: false };
    // 15,000 sessions at 150/s: 100 s.
    expect((await warn(body, { claimsVersion: "2", claimsRollout: 99_999 })).w).toEqual([expect.stringMatching(/claimsVersion 1 → 2 with claimsRollout 99999 ms: 15000 live sessions/)]);
    expect((await warn(body, { claimsVersion: "2", claimsRollout: 100_000 })).w).toEqual([]);
    expect((await warn(body, { claimsVersion: "2", claimsRollout: "auto" })).w).toEqual([]);
  });

  it("a bump while the rollout before it is open; D-b22's scale whatever the version", async () => {
    const open = { ok: true, claimsVersion: record({ previousOpen: true }), sessions: 10, reconfirmRate: 0, beyondSupportedScale: false };
    expect((await warn(open, { claimsVersion: "2", claimsRollout: "auto" })).w).toEqual([expect.stringMatching(/while the rollout before 1 is still open/)]);
    const busy = { ok: true, claimsVersion: record(), sessions: 10, reconfirmRate: 312.46, beyondSupportedScale: true };
    expect((await warn(busy, { claimsVersion: "1", claimsRollout: "auto" })).w).toEqual([expect.stringMatching(/reconfirmation renewals at 312\.5\/s, beyond the supported scale .* raise ember\.refresh\.reconfirmAfter/)]);
  });

  it("an older runtime or auth package (no record), a refused or failed call: no comparison, said once", async () => {
    expect((await warn({ ok: true, grantKey: "absent", wrappedUnder: 0 }, { claimsVersion: "3", claimsRollout: 0 })).w).toEqual([]);
    expect((await warn({ ok: false }, { claimsVersion: "3", claimsRollout: 0 }, 404)).w).toEqual(["warning: auth claimsVersion not checked (GET /api/_ember/auth/status answered HTTP 404)"]);
    const failing = (async () => {
      throw new Error("connection refused");
    }) as unknown as typeof fetch;
    expect(await claimsVersionWarnings({ url: URL_, adminToken: "t", refresh: { claimsVersion: "3", claimsRollout: 0 }, fetch: failing })).toEqual([
      "warning: auth claimsVersion not checked (GET /api/_ember/auth/status failed: connection refused)",
    ]);
  });
});
