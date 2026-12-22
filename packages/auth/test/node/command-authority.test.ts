/**
 * The classes of an Auth command's source (#235, docs/design/auth-commands.md §7.1), from its name and `ember.commands`,
 * and what is refused with no organization plugin installed. The checks against rows: test/plugins/commands-tenant.test.ts.
 */
import { getAuthTables } from "better-auth/db";
import { describe, expect, it } from "vitest";
import { refusal } from "../../src/command-authority.ts";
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
    for (const key of ["5", "0", "-3", "9007199254740991"]) expect([commandAuthority(ember, `org:${key}`, true), commandAuthority(ember, `user:${key}`, true)]).toEqual([org(key), { as: "user", user: key }]);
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
