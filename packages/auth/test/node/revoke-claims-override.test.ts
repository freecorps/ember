// Review A's A-M1 on PR #386 (#218 slice 7a′2), its probe kept as a test: a base claim `ember.claims` overrides (an
// `org` slug, a readable shard name) is derived as the token carries it, since `revokeClaims` runs the same
// `ember.claims` over the session rows `definePayload` mints from. On 9f783636 the derived values were the base ones
// only (`org_1`), and the kind was reported derived.
import { describe, expect, it } from "vitest";
import { revokeClaims, type AdminAdapter } from "../../src/admin.ts";
import type { AuthSession } from "../../src/define.ts";
import { resolveAuthOptions } from "../../src/options.ts";

const rows: Record<string, Array<Record<string, unknown>>> = {
  user: [{ id: "u1", email: "ana@x.test", name: "Ana", emailVerified: true }],
  member: [{ id: "m1", userId: "u1", organizationId: "org_1" }],
  session: [{ id: "s1", userId: "u1", activeOrganizationId: "org_1" }],
};
const adapter = {
  findMany: async (o: { model: string; where?: Array<{ field: string; value: unknown }> }) => (rows[o.model] ?? []).filter((r) => (o.where ?? []).every((w) => r[w.field] === w.value)),
  count: async () => 0,
  deleteMany: async () => 0,
} as unknown as AdminAdapter;

describe("A-M1: ember.claims overriding a base claim", () => {
  it("the org a token carries is among the values revoke derives `org` shards from", async () => {
    const claims = (s: AuthSession) => ({ org: s.session.activeOrganizationId === "org_1" ? "acme" : "other" });
    const o = resolveAuthOptions({ ember: { claims } } as never, { project: "acme" });
    const jwt = (o.plugins ?? []).find((p) => p.id === "jwt") as unknown as { options: { jwt: { definePayload: (s: unknown) => Promise<Record<string, unknown>> } } };
    const payload = await jwt.options.jwt.definePayload({ session: rows.session![0], user: rows.user![0] });
    expect(payload.org).toBe("acme"); // what `fromAuth("org")` routes the user's sockets to: org:acme
    const known = await revokeClaims(adapter, "u1", { orgs: true, appClaims: claims });
    expect(known?.claims.org).toContain(payload.org);
    expect(known?.partial).toEqual([]);
  });
});
