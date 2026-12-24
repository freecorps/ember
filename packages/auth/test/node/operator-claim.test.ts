// `operatorClaimProblem` (docs/design/operator-routing.md §5): what codegen refuses of the claim that makes an operator.
import { describe, expect, it } from "vitest";
import { defineAuth, operatorClaimProblem, type EmberAuthConfig } from "../../src/index.ts";

const op = { claim: "platformRole", in: ["admin", "support"] };
const withField = (field: object, extra: object = {}) =>
  defineAuth({
    emailAndPassword: { enabled: true },
    user: { additionalFields: { platformRole: { type: "string", ...field } } },
    ember: { claims: ({ user }: { user: { platformRole?: string } }) => ({ platformRole: user.platformRole }), ...extra },
  } as never) as EmberAuthConfig;
const claims = (f: (s: { user: Record<string, unknown>; session: Record<string, unknown> }) => Record<string, unknown>) => defineAuth({ emailAndPassword: { enabled: true }, ember: { claims: f } } as never) as EmberAuthConfig;
const problem = async (c: EmberAuthConfig, o: { claim: string; in: (string | true)[] } = op) => {
  const p = await operatorClaimProblem(c, o);
  return p === null ? null : "error" in p ? `error: ${p.error}` : `warning: ${p.warning}`;
};

describe("the claim that makes an operator", () => {
  it("a field that only the server writes passes; one that a user writes is refused", async () => {
    expect(await problem(withField({ input: false }))).toBeNull();
    for (const field of [{}, { input: true }, { input: true, required: true }]) expect(await problem(withField(field))).toMatch(/^error: a user can give themselves the platformRole claim "admin".*input: false/);
  });

  it("the user's own name, email or image cannot decide it, by themselves or in part", async () => {
    expect(await problem(claims(({ user }) => ({ platformRole: user.name })))).toMatch(/a user can give themselves/);
    expect(await problem(claims(({ user }) => ({ platformRole: user.image === "support" ? "support" : null })))).toMatch(/a user can give themselves the platformRole claim "support"/);
    // What the server sets, and a role that is none of the operators', are fine.
    expect(await problem(claims(({ user }) => ({ platformRole: user.emailVerified ? "admin" : null })))).toBeNull();
    expect(await problem(claims(({ user }) => ({ platformRole: `team-${String(user.name)}` })))).toBeNull();
  });

  it("the short form is `true` and nothing like it", async () => {
    const isStaff = (v: unknown) => claims(() => ({ staff: v }));
    expect(await problem(isStaff(true), { claim: "staff", in: [true] })).toMatch(/to a user with nothing set/);
    for (const v of ["true", 1, false, undefined]) expect(await problem(isStaff(v), { claim: "staff", in: [true] })).toBeNull();
  });

  it("nothing issues it, or its tokens live longer than an hour", async () => {
    expect(await problem(defineAuth({ emailAndPassword: { enabled: true } }) as EmberAuthConfig)).toMatch(/no token has the platformRole claim/);
    for (const jwtTtl of ["61m", "1d", 1_900_000_000]) expect(await problem(withField({ input: false }, { jwtTtl }))).toMatch(/at most one hour/);
    expect(await problem(withField({ input: false }, { jwtTtl: "1h" }))).toBeNull();
  });

  it("an ember.claims that cannot be asked is a warning", async () => {
    expect(await problem(claims(() => { throw new Error("no database here"); }))).toMatch(/^warning: could not ask .*no database here/);
  });
});
