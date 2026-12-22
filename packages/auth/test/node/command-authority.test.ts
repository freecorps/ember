/**
 * The classes of an Auth command's source (#235, docs/design/auth-commands.md §7.1), from its name and `ember.commands`,
 * and what is refused with no organization plugin installed. The checks against rows: test/plugins/commands-tenant.test.ts.
 */
import { getAuthTables } from "better-auth/db";
import { apiKey } from "@better-auth/api-key";
import { oauthProvider } from "@better-auth/oauth-provider";
import { passkey } from "@better-auth/passkey";
import { scim } from "@better-auth/scim";
import { sso } from "@better-auth/sso";
import { stripe } from "@better-auth/stripe";
import { deviceAuthorization, jwt, organization, twoFactor } from "better-auth/plugins";
import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { refusal } from "../../src/command-authority.ts";
import { hiddenFieldsOf } from "../../src/hidden.ts";
import { commandAuthority } from "../../src/command-classes.ts";

const org = (id: string, memberUsers = false) => ({ as: "org", org: id, memberUsers });

describe("commandAuthority", () => {
  it("with no config: global:main is a system source, org:<id> its organization's, anything else none", () => {
    for (const ember of [undefined, {}, { commands: {} }, { replicate: { organization: true } }]) {
      expect(commandAuthority(ember, "global:main")).toEqual({ as: "system" });
      expect(commandAuthority(ember, "org:X")).toEqual(org("X"));
      for (const source of ["user:U", "global:main ", " global:main", "global:other", "global:", "global", "GLOBAL:main", "org", "org:", ":X", ":", "", "Org:X", "orgs:X", "or", "X"]) expect([source, commandAuthority(ember, source)]).toEqual([source, { as: "none" }]);
    }
  });

  it("the key is all that follows the first colon, as it is in the shard's name", () => {
    expect(commandAuthority({}, "org:X:Y")).toEqual(org("X:Y"));
    expect(commandAuthority({}, "org: X")).toEqual(org(" X"));
  });

  it("ember.commands: the system kinds, the users' kind, and orgMemberUsers", () => {
    const ember = { commands: { system: ["billing"], userShard: "person", orgMemberUsers: true } };
    expect(commandAuthority(ember, "billing:any")).toEqual({ as: "system" });
    expect(commandAuthority(ember, "person:U")).toEqual({ as: "user", user: "U" });
    expect(commandAuthority(ember, "org:X")).toEqual(org("X", true));
    for (const source of ["billing", "billing:", "person:", "user:U"]) expect(commandAuthority(ember, source)).toEqual({ as: "none" });
  });

  it("integer ids: a key that is not the canonical text of a safe integer is no tenant's", () => {
    const ember = { commands: { userShard: "user", system: ["billing"] } };
    for (const key of ["5", "0", "-3", "9007199254740991"]) expect([commandAuthority(ember, `org:${key}`, true), commandAuthority(ember, `user:${key}`, true)]).toEqual([{ ...org(key), numericIds: true }, { as: "user", user: key }]);
    for (const key of ["05", "5.0", " 5", "5 ", "0x5", "5e0", "+5", "-0", "5.5", "9007199254740993", "1e21", "NaN", "Infinity", "acme"]) for (const kind of ["org", "user"]) expect([key, commandAuthority(ember, `${kind}:${key}`, true)]).toEqual([key, { as: "none" }]);
    expect(commandAuthority(ember, "billing:05", true)).toEqual({ as: "system" });
    // Text ids are compared as they are.
    expect(commandAuthority(ember, "org:05")).toEqual(org("05"));
  });

  it("the organizations' kind is replicate.organization.shard: then org:<id> is no organization's shard", () => {
    const ember = { replicate: { organization: { shard: "tenant" } } };
    expect(commandAuthority(ember, "tenant:X")).toEqual(org("X"));
    expect(commandAuthority(ember, "org:X")).toEqual({ as: "none" });
  });
});

it("without the organization plugin an organization's shard is refused: its rows' columns do not exist, and a retry would wait for ever", () => {
  const tables = getAuthTables({});
  for (const [model, op] of [["session", "deleteMany"], ["session", "delete"], ["user", "update"], ["member", "delete"]] as const) {
    const a = { as: "org", org: "X", memberUsers: true } as const;
    expect(refusal(a, "org:X", { model, op, where: [{ field: "id", value: "x" }], data: {} }, tables, new Set())).toMatchObject({ code: "CommandRefused", message: expect.stringContaining("the organization plugin is not installed") });
  }
});

describe("ctx.authAdmin's reads (§11)", () => {
  const tables = getAuthTables({ plugins: [organization({ teams: { enabled: true } }), twoFactor()] });
  const ORG = { as: "org", org: "X", memberUsers: false } as const;
  const read = (a: Parameters<typeof refusal>[0], model: string, names: string[] = [], field = "id", hidden = hiddenFieldsOf(model, tables[model]?.fields ?? {})) =>
    (["findOne", "findMany", "count"] as const).map((op) => refusal(a, "the:source", { model, op, where: [{ field, value: "x" }], data: {}, names }, tables, hidden)?.code ?? null);
  const all = (x: string | null) => [x, x, x];

  it("the models each class reads", () => {
    const models = Object.keys(tables);
    const reads = (a: Parameters<typeof refusal>[0]) => models.filter((m) => read(a, m).every((c) => c === null)).sort();
    expect(reads({ as: "system" })).toEqual([...models].sort());
    expect(reads(ORG)).toEqual(["invitation", "member", "organization", "team", "teamMember"]);
    expect(reads({ ...ORG, memberUsers: true })).toEqual(["invitation", "member", "organization", "team", "teamMember", "user"]);
    expect(reads({ as: "user", user: "U" })).toEqual(["user"]);
    expect(reads({ as: "none" })).toEqual([]);
    expect(models).toContain("session");
  });

  it("a refusal says where to run the action", () => {
    for (const a of [ORG, { as: "user", user: "U" }, { as: "none" }] as const) {
      for (const model of ["session", "account", "verification", "twoFactor", "nope"]) {
        expect(refusal(a, "the:source", { model, op: "findMany", where: [], data: {} }, tables, new Set())).toMatchObject({ code: "CommandRefused", message: expect.stringMatching(/run the action on global:main, or on a shard of a kind listed in ember\.commands\.system/) });
      }
    }
  });

  it("every hidden field of every model is refused in where, and in select and sortBy, from a system source too", () => {
    let n = 0;
    for (const [model, t] of Object.entries(tables)) {
      const hidden = hiddenFieldsOf(model, t.fields);
      for (const f of hidden) {
        expect([model, f, read({ as: "system" }, model, [], f)]).toEqual([model, f, all("CommandRefused")]);
        expect([model, f, read({ as: "system" }, model, [f])]).toEqual([model, f, all("CommandRefused")]);
        n++;
      }
      for (const f of Object.keys(t.fields)) if (!hidden.has(f)) expect([model, f, read({ as: "system" }, model, [f], f)]).toEqual([model, f, all(null)]);
    }
    expect(n).toBeGreaterThan(10);
  });

  it("a system source's write: every hidden field is refused in where, and nothing else is", () => {
    for (const [model, t] of Object.entries(tables)) {
      const hidden = hiddenFieldsOf(model, t.fields);
      for (const f of ["id", ...Object.keys(t.fields)]) for (const op of ["update", "delete", "deleteMany"]) {
        const r = refusal({ as: "system" }, "global:main", { model, op, where: [{ field: "id", value: "x" }, { field: f, operator: "gte", value: "x" }], data: { [f]: "x" } }, tables, hidden);
        expect([model, f, op, r?.code ?? null]).toEqual([model, f, op, hidden.has(f) ? "CommandRefused" : null]);
      }
    }
  });

  it("the secret fields of Better Auth and its first-party plugins are the ones contracts.md lists, no more and no less", async () => {
    const all = getAuthTables({
      plugins: [
        organization({ teams: { enabled: true }, dynamicAccessControl: { enabled: true } }), twoFactor(), jwt(), deviceAuthorization(), sso(), passkey(), apiKey(), oauthProvider({ loginPage: "/", consentPage: "/" }),
        stripe({ stripeClient: {} as never, stripeWebhookSecret: "synthetic", subscription: { enabled: true, plans: [] } }),
        scim({ connections: [], managedConnections: { credentialHashSecret: "synthetic-secret-of-32-characters-or-more" } } as never) as never,
      ],
    });
    const hidden = Object.entries(all).map(([m, t]) => [m, [...hiddenFieldsOf(m, t.fields)].sort()] as const).filter(([, f]) => f.length);
    const doc = await readFile(new URL("../../../../docs/design/contracts.md", import.meta.url).pathname, "utf8");
    const table = doc.slice(doc.indexOf("| Model | Secret fields |")).split("\n\n")[0]!.split("\n").slice(2);
    const listed = table.map((row) => [...row.matchAll(/`(\w+)`/g)].map((m) => m[1]!)).map(([model, ...fields]) => [model, fields]);
    const byModel = (a: readonly (readonly unknown[])[]) => [...a].sort((x, y) => (String(x[0]) < String(y[0]) ? -1 : 1));
    expect(byModel(listed)).toEqual(byModel(hidden));
  });
});
