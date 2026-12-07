// `GET /api/_ember/auth/status` and `keys/rotate`'s `wrappedUnder` (#217 slice b1, docs/design/auth-refresh.md §4.3)
// against this app's real runtime and Auth DO on workerd: what `ember keys status` and `ember keys rotate
// --auth-secret` read. This app runs with the auth secret's generation 0 only, and Worker-side refresh off (no grant key).
import { SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";

const admin = (path: string, init: { method?: string; token?: string } = {}) =>
  SELF.fetch(`http://localhost:8787/api/_ember/${path}`, { method: init.method ?? "GET", headers: { authorization: `Bearer ${init.token ?? "admin-secret"}` } });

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
    // No grant key: Worker-side refresh is off, so nothing generated one.
    expect(await status.json()).toEqual({ ok: true, grantKey: "absent", wrappedUnder: 0 });
  });
});
