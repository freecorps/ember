// `ctx.authAdmin` (#235, docs/design/auth-commands.md §11): a read's checks, where each read goes, a job's ids and the
// types. The sender is in packages/runtime/test/auth-admin.test.ts, the real Auth DO in packages/auth/test/plugins.
import { describe, expect, expectTypeOf, test } from "vitest";
import { authAdminCtx, prepareAuthRead, type ActionCtx, type AuthAdminHost, type AuthAdminRow, type MutationCtx, type QueryCtx } from "../src/index.ts";
import { authJobIds, authJobWrite, AUTH_READ_LIMIT, AUTH_READ_LIMIT_MAX, type AuthReadOp } from "../src/auth-admin.ts";
import { taggedAuthId } from "../src/auth-commands.ts";

const by = (field: string, value: string) => [{ field, value }];
const at = (shard: number, n = 0) => taggedAuthId(shard, n.toString(16).padStart(32, "0"));
const thrown = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    return e as { code: string; message: string };
  }
  throw new Error("it did not throw");
};

describe("a read's checks", () => {
  const q = (op: AuthReadOp, where: unknown, opts?: unknown, model = "member") => prepareAuthRead("global:main", model, op, where, opts as never).query;

  test("findMany's defaults, and what it sends", () => {
    expect(q("findMany", [])).toEqual({ model: "member", op: "findMany", where: [], limit: AUTH_READ_LIMIT });
    expect(q("findMany", by("role", "admin"), { limit: AUTH_READ_LIMIT_MAX, offset: 5, sortBy: { field: "createdAt" }, select: ["id"] })).toEqual({
      model: "member", op: "findMany", where: by("role", "admin"), limit: 1000, offset: 5, sortBy: { field: "createdAt", direction: "asc" }, select: ["id"],
    });
    expect(q("findOne", by("id", "m"), { select: ["id", "role"] })).toEqual({ model: "member", op: "findOne", where: by("id", "m"), select: ["id", "role"] });
    expect(q("count", [])).toEqual({ model: "member", op: "count", where: [] });
  });

  test("a limit past the maximum is refused, never cut, with what to do", () => {
    const e = thrown(() => q("findMany", [], { limit: AUTH_READ_LIMIT_MAX + 1 }));
    expect(e.code).toBe("ValidationError");
    expect(e.message).toMatch(/1 to 1000: page with offset and sortBy/);
  });

  test("ValidationError: options of another read, bad values, a findOne of anything, a bad model or field name", () => {
    const refused: Array<[string, () => unknown, RegExp]> = [
      ["limit 0", () => q("findMany", [], { limit: 0 }), /limit/],
      ["limit 1.5", () => q("findMany", [], { limit: 1.5 }), /limit/],
      ["limit text", () => q("findMany", [], { limit: "5" }), /limit/],
      ["offset -1", () => q("findMany", [], { offset: -1 }), /offset/],
      ["sortBy text", () => q("findMany", [], { sortBy: "createdAt" }), /sortBy/],
      ["sortBy null", () => q("findMany", [], { sortBy: null }), /sortBy/],
      ["direction", () => q("findMany", [], { sortBy: { field: "a", direction: "up" } }), /sortBy/],
      ["sortBy field", () => q("findMany", [], { sortBy: { field: "a; drop" } }), /field name/],
      ["empty select", () => q("findOne", by("id", "m"), { select: [] }), /select/],
      ["select field", () => q("findOne", by("id", "m"), { select: ["a b"] }), /select\[0\]/],
      ["findOne limit", () => q("findOne", by("id", "m"), { limit: 1 }), /findOne does not take limit \(it takes select\)/],
      ["count select", () => q("count", [], { select: ["id"] }), /count does not take select \(it takes no options\)/],
      ["join", () => q("findMany", [], { join: { user: true } }), /does not take join/],
      ["options", () => q("findMany", [], []), /options/],
      ["findOne []", () => q("findOne", []), /where/],
      ["no where", () => q("findMany", undefined), /where/],
      ["model", () => q("findMany", [], {}, "a b"), /model name/],
      ["where past 64 KiB, in bytes", () => q("findMany", [{ field: "id", operator: "in", value: ["é".repeat(33_000)] }]), /at most 65536 bytes/],
    ];
    for (const [what, fn, message] of refused) {
      const e = thrown(fn);
      expect([what, e.code]).toEqual([what, "ValidationError"]);
      expect(e.message, what).toMatch(message);
    }
  });
});

describe("where a read goes", () => {
  const target = (model: string, where: unknown, source = "global:main", shards = 4) => prepareAuthRead(source, model, "findMany", where, undefined, shards).target;

  test("one Auth DO: shard 0, whatever it names", () => {
    expect(target("user", by("email", "a@example.test"), "global:main", 1)).toEqual({ shard: 0 });
  });

  test("its owner's shard, its id's, a membership's user's, or its key's directory shard", () => {
    expect(target("member", [...by("id", at(1)), ...by("organizationId", at(2))])).toEqual({ shard: 2 });
    expect(target("member", by("id", at(3)))).toEqual({ shard: 3 });
    expect(target("member", by("userId", at(1)))).toEqual({ shard: 1 });
    expect(target("session", by("userId", at(2)))).toEqual({ shard: 2 });
    expect(target("user", by("email", "A@Example.test"))).toEqual({ kind: "email", key: "a@example.test" });
    expect(target("organization", by("slug", "acme"))).toEqual({ kind: "slug", key: "acme" });
  });

  test("no name in it (an OR names none either): the source's own shard, which routes it or refuses it", () => {
    for (const where of [[], [{ field: "role", value: "x" }], [{ field: "id", value: at(1), connector: "OR" }, { field: "id", value: at(2), connector: "OR" }], [{ field: "id", operator: "in", value: [at(1)] }]]) {
      expect(target("member", where, `org:${at(3)}`), JSON.stringify(where)).toEqual({ shard: 3 });
    }
  });
});

test("a job's write: the model, the operation and the where, spelled one way; a create's has none", () => {
  const w = authJobWrite("member", "delete", by("id", "m1"));
  expect(authJobWrite("member", "delete", [{ value: "m1", field: "id", connector: "AND", operator: "eq" }])).toBe(w);
  const others = [
    authJobWrite("member", "delete", by("id", "m2")), authJobWrite("member", "delete", [{ field: "id", value: "m1", operator: "ne" }]), authJobWrite("member", "delete", [{ field: "id", value: "m1", connector: "OR" }]),
    authJobWrite("member", "delete", by("userId", "m1")), authJobWrite("member", "update", by("id", "m1")), authJobWrite("team", "delete", by("id", "m1")), authJobWrite("member", "create", []),
  ];
  expect(new Set([w, ...others]).size).toBe(8);
});

test("a job's ids: the same for the same write of the same job, another for anything else", () => {
  const base: Parameters<typeof authJobIds> = ["org:a", "job", "write", 0];
  expect(authJobIds(...base)).toEqual(authJobIds(...base));
  const all: Array<typeof base> = [base, ["org:b", "job", "write", 0], ["org:a", "job2", "write", 0], ["org:a", "job", "write2", 0], ["org:a", "job", "write", 1]];
  const ids = all.flatMap((a) => Object.values(authJobIds(...a)));
  expect(new Set(ids).size).toBe(all.length * 2);
  for (const id of ids) expect(id).toMatch(/^[0-9a-f]{32}$/);
});

test("ctx.authAdmin: its host is made on the first call, whose refusal rejects; not thenable", async () => {
  let made = 0;
  const admin = authAdminCtx(() => {
    made++;
    throw new Error("no host");
  });
  expect(await (async () => admin)()).toBe(admin);
  expect([admin.member === undefined, made]).toEqual([false, 0]);
  const p = admin.member.findMany([]);
  await expect(p).rejects.toThrow("no host");
  expect(made).toBe(1);
  const calls: unknown[] = [];
  const host: AuthAdminHost = { read: async (...a) => (calls.push(["read", ...a]), null), write: async (...a) => (calls.push(["write", ...a]), { count: 2 }) };
  const ok = authAdminCtx(() => host);
  await ok.account.findOne(by("id", "a"));
  expect(await ok.team.deleteMany(by("organizationId", "o"), { key: "k" })).toEqual({ count: 2 });
  expect(await ok.team.delete(by("id", "t"))).toBeUndefined();
  expect(calls).toEqual([
    ["read", "account", "findOne", by("id", "a"), undefined],
    ["write", "team", "deleteMany", by("organizationId", "o"), undefined, { key: "k" }],
    ["write", "team", "delete", by("id", "t"), undefined, undefined],
  ]);
});

test("types: actions only; credential models read only; no onComplete, join or updateMany", () => {
  expectTypeOf<ActionCtx>().toHaveProperty("authAdmin");
  expectTypeOf<QueryCtx>().not.toHaveProperty("authAdmin");
  expectTypeOf<MutationCtx>().not.toHaveProperty("authAdmin");
  type Admin = ActionCtx["authAdmin"];
  expectTypeOf<Admin["account"]>().not.toHaveProperty("create");
  expectTypeOf<Admin["verification"]>().not.toHaveProperty("delete");
  expectTypeOf<Admin["member"]>().not.toHaveProperty("updateMany");
  expectTypeOf<ReturnType<Admin["member"]["findOne"]>>().resolves.toEqualTypeOf<AuthAdminRow | null>();
  expectTypeOf<AuthAdminRow[string]>().toBeUnknown();
  const never = (a: Admin) => [
    // @ts-expect-error a write answers its result itself
    a.member.delete([], { onComplete: "x" }),
    // @ts-expect-error no join
    a.member.findMany([], { join: { user: true } }),
    // @ts-expect-error not a Better Auth model
    a.nope,
  ];
  expect(never).toBeTypeOf("function");
});
