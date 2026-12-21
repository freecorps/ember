/**
 * #235's tenant check (`tenant.ts`, model T; docs/design/auth-commands.md §7): every interleaving of five commands
 * (from `org:X` and from `global:main`) with a removal of U from X and the membership mirror catching up, I-tenant at
 * every apply. The Auth shard checks each command against its stored row and O's own member rows, never against the
 * command's claims or a copy.
 *
 * The seeded bugs, each caught by I-tenant: an org row authorized by the shard it lives on (two orgs share O); the new
 * `organizationId` not checked (a reparent into Y); a user row authorized from the membership mirror (it lags a
 * removal); an org row checked against the command's own `where`.
 */
import { describe, expect, it } from "vitest";
import { explore } from "./checker.ts";
import { tenantModel } from "./tenant.ts";

describe("#235 model T: what the Auth shard checks, and against what", () => {
  it("every interleaving with a concurrent removal: I-tenant holds; X's own rows applied, Y's and the reparent refused", () => {
    const r = explore(tenantModel());
    expect(r.failing).toBeNull();
    expect(r.states).toBe(208);
    expect(r.counts).toEqual({ "applied": 140, "refused": 25 });
  });
  const cases: Array<[string, Parameters<typeof tenantModel>[0], string]> = [
    ["an org row authorized by its shard, not its org", { shardNotOrg: true }, "I-tenant: X updates mY: org:X wrote a member row of Y (now Y)"],
    ["the new organizationId not checked", { noReparentCheck: true }, "I-tenant: X moves mX to Y: org:X wrote a member row of X (now Y)"],
    ["an org row checked against the command's own where", { claimedOrg: true }, "I-tenant: X updates mY: org:X wrote a member row of Y (now Y)"],
    ["a user row authorized from the membership mirror", { mirrorAuthorizes: true }, "I-tenant: X updates U: org:X wrote U's row without U in X on O at the check (read true from a stale copy)"],
  ];
  for (const [name, seed, want] of cases) {
    it(`seeded: ${name}`, () => {
      expect(explore(tenantModel(seed)).failing?.violations[0]).toBe(want);
    });
  }
  it("seeded: the mirror lags the removal (the shortest path)", () => {
    expect(explore(tenantModel({ mirrorAuthorizes: true })).failing!.path).toEqual(["remove U from X", "check X updates U"]);
  });
});
