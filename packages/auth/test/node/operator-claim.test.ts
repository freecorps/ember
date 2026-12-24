// `operatorClaimProblem` (docs/design/operator-routing.md §5): what codegen refuses of the claim that makes an operator.
import { admin, anonymous, organization, phoneNumber, twoFactor } from "better-auth/plugins";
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
  return p === null ? null : "error" in p ? `error: ${p.error}` : `warning: ${p.warnings.join(" | ")}`;
};

describe("the claim that makes an operator", () => {
  it("a field that only the server writes passes; one that a user writes is refused", async () => {
    expect(await problem(withField({ input: false }))).toBeNull();
    for (const field of [{}, { input: true }, { input: true, required: true }]) expect(await problem(withField(field))).toMatch(/^error: a user can give themselves the platformRole claim "admin".*input: false/);
  });

  it("the user's own name, email or image cannot decide it, by themselves or in part", async () => {
    expect(await problem(claims(({ user }) => ({ platformRole: user.name })))).toMatch(/a user can give themselves/);
    expect(await problem(claims(({ user }) => ({ platformRole: user.image === "support" ? "support" : null })))).toMatch(/a user can give themselves the platformRole claim "support"/);
    // A role that is none of the operators' is fine.
    expect(await problem(claims(({ user }) => ({ platformRole: `team-${String(user.name)}` })))).toBeNull();
  });

  describe("what a user brings about by themselves", () => {
    type Who = { user: Record<string, any>; session: Record<string, any> };
    const all = [organization(), admin(), anonymous(), twoFactor(), phoneNumber({ sendOTP: () => {} })];
    const config = (f: (s: Who) => unknown, field: object = {}, extra: object = {}, plugins: unknown[] = all) =>
      defineAuth({ emailAndPassword: { enabled: true }, plugins, user: { additionalFields: { platformRole: { type: "string", required: false, ...field } } }, ember: { claims: (s: Who) => ({ platformRole: f(s) ?? null }), ...extra } } as never) as EmberAuthConfig;
    const hiding: Array<[string, (s: Who) => unknown]> = [
      ["emailVerified", ({ user }) => user.emailVerified],
      ["an active organization", ({ session }) => session.activeOrganizationId],
      ["an active team", ({ session }) => session.activeTeamId],
      ["twoFactorEnabled", ({ user }) => user.twoFactorEnabled],
      ["isAnonymous", ({ user }) => user.isAnonymous],
      ["phoneNumberVerified", ({ user }) => user.phoneNumberVerified && user.phoneNumber],
      ["the role that everybody gets", ({ user }) => user.role === "user"],
      ["several at once, and one that is not", ({ user, session }) => user.emailVerified && session.activeOrganizationId && !user.isAnonymous && !user.twoFactorEnabled],
    ];
    it.each(hiding)("%s hides no field that a user writes", async (_, seen) => {
      const role = (s: Who) => (seen(s) ? s.user.platformRole : null);
      expect(await problem(config(role))).toMatch(/^error: a user can give themselves the platformRole claim "admin".*user\.platformRole/);
      expect(await problem(config(role, { input: false }))).toBeNull();
      // Nor one that the refresh feed leaves out.
      expect(await problem(config(role, { input: false }, { refresh: { mode: "worker" } }))).toBeNull();
      expect(await problem(config(role, { input: false }, { refresh: { mode: "worker", ignoreColumns: { user: ["platformRole"] } } }))).toMatch(/^error: .*ignoreColumns/);
    });
    it.each(hiding.filter(([name]) => !name.includes("role")))("%s alone makes no operator", async (_, seen) => {
      expect(await problem(config((s) => (seen(s) ? "admin" : null)))).toMatch(/^error: ember\.claims gives the platformRole claim "admin", which makes an operator, to a user who only .*: anybody can/);
    });
    it("the default of a field counts as its value", async () => {
      const tier = (defaultValue: unknown) =>
        problem(defineAuth({ emailAndPassword: { enabled: true }, user: { additionalFields: { tier: { type: "string", input: false, defaultValue }, plan: { type: "string", required: false } } }, ember: { claims: ({ user }: Who) => ({ platformRole: user.tier === "free" ? user.plan : null }) } } as never) as EmberAuthConfig);
      expect(await tier("free")).toMatch(/^error: a user can give themselves .*user\.plan/);
      expect(await tier(() => "free")).toMatch(/^error: a user can give themselves .*user\.plan/);
      expect(await tier("none")).toBeNull();
    });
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

  it("one field that hides another, and one with references, are seen: each is asked about alone", async () => {
    const fields = (extra: object) => ({ user: { additionalFields: { tier: { type: "string", required: false, input: false }, team: { type: "string", required: false, ...extra }, plan: { type: "string", required: false } } } });
    const config = (extra: object, f: (u: Record<string, unknown>) => unknown) => defineAuth({ emailAndPassword: { enabled: true }, ...fields(extra), ember: { claims: ({ user }: { user: Record<string, unknown> }) => ({ platformRole: f(user) }) } } as never) as EmberAuthConfig;
    expect(await problem(config({}, (u) => (u.plan ? null : u.team)))).toMatch(/^error: a user can give themselves .*user\.team/);
    expect(await problem(config({ references: { model: "user", field: "id" } }, (u) => u.team))).toMatch(/^error: a user can give themselves .*user\.team/);
    // It takes two of them.
    expect(await problem(config({}, (u) => (u.plan === u.team ? u.team : null)))).toMatch(/^error: a user can give themselves .*takes it from fields that the user writes/);
    expect(await problem(config({ input: false }, (u) => u.team))).toBeNull();
  });

  it("`role` with organizations and no role of the user is the organization's", async () => {
    const config = (plugins: unknown[], extra: object = {}) => defineAuth({ emailAndPassword: { enabled: true }, plugins, ...extra, ember: { claims: ({ user }: { user: { role?: string } }) => ({ role: user.role }) } } as never) as EmberAuthConfig;
    const role = { claim: "role", in: ["admin"] };
    expect(await problem(config([organization()]), role)).toMatch(/^error: the role claim can be what somebody is in their organization/);
    expect(await problem(config([organization(), admin()]), role)).toBeNull();
    expect(await problem(config([]), role)).toBeNull();
    const isAdmin = (plugins: unknown[]) => problem(defineAuth({ emailAndPassword: { enabled: true }, plugins, ember: { claims: ({ user }: { user: { role?: string } }) => ({ isAdmin: user.role === "admin" }) } } as never) as EmberAuthConfig, { claim: "isAdmin", in: [true] });
    expect(await isAdmin([organization()])).toMatch(/^error: the isAdmin claim can be .*no isAdmin or role field/);
    expect(await isAdmin([organization(), admin()])).toBeNull();
    expect(await problem(config([organization()], { user: { additionalFields: { role: { type: "string", input: false } } } }), role)).toBeNull();
  });

  describe("ember.refresh in mode \"worker\"", () => {
    const refresh = (o: object = {}) => ({ refresh: { mode: "worker", ...o } });
    it("refuses a claim from a column that the feed leaves out, by its field or its column's name", async () => {
      expect(await problem(withField({ input: false }, refresh()))).toBeNull();
      expect(await problem(withField({ input: false }, refresh({ ignoreColumns: { user: ["platformRole"] } })))).toMatch(/^error: ember\.claims takes the platformRole claim from user\.platformRole, which ember\.refresh\.ignoreColumns leaves out: .*24 h/);
      expect(await problem(withField({ input: false, fieldName: "platform_role" }, refresh({ ignoreColumns: { user: ["platform_role"] } })))).toMatch(/^error: .*ignoreColumns/);
      expect(await problem(withField({ input: false }, refresh({ ignoreColumns: { user: ["image"] } })))).toBeNull();
      // Every token comes from the Auth object there, which asks `ember.claims` each time.
      expect(await problem(withField({ input: false }, { refresh: { mode: "do", ignoreColumns: { user: ["platformRole"] } } }))).toBeNull();
    });
    it("warns about a role that no column was seen to hold: a list in the code", async () => {
      const list = (extra: object) => defineAuth({ emailAndPassword: { enabled: true }, ember: { claims: ({ user }: { user: { id: string } }) => ({ platformRole: ["u1"].includes(user.id) ? "admin" : null }), ...extra } } as never) as EmberAuthConfig;
      expect(await problem(list({}))).toBeNull();
      expect(await problem(list(refresh({ reconfirmAfter: "12h" })))).toMatch(/^warning: with ember\.refresh in mode "worker".*within 11 s.*reconfirmAfter \(12 h\).*claimsVersion/);
    });
  });
});
