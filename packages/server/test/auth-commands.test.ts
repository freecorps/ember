// `ctx.authCommands` on the app shard (#235, docs/design/auth-commands.md §2, §4.1, §4.2, §6.3, slice 1): the row a
// call writes in the mutation's transaction, its routability, its ids and a pending duplicate key.
import { afterEach, describe, expect, test, vi } from "vitest";
import { authCommandResult, authCommandRoute, AUTH_COMMAND_DATA_MAX_BYTES, createEngine, defineSchema, defineTable, internalMutationGeneric, internalQueryGeneric, mutationGeneric, v, type MutationCtx } from "../src/index.ts";
import { authCommandIds, authIdBucket, randomCommandId, taggedAuthId } from "../src/auth-commands.ts";
import { overlayReader, runLocalMutation } from "../src/local-mutation.ts";
import { createNodeSqliteDriver } from "../src/testing.ts";

const schema = defineSchema({ tables: { notes: defineTable({ text: v.string() }) } });
const SHARD = "org:acme";

const fns = {
  rename: internalMutationGeneric({
    args: { orgId: v.string(), name: v.string(), key: v.optional(v.string()) },
    handler: (ctx: MutationCtx, a: { orgId: string; name: string; key?: string }) =>
      ctx.authCommands.organization.update([{ field: "id", value: a.orgId }], { name: a.name }, { onComplete: "c:renamed", ...(a.key ? { key: a.key } : {}) }),
  }),
  invite: internalMutationGeneric({
    args: { email: v.string(), key: v.optional(v.string()), fail: v.optional(v.boolean()) },
    handler: (ctx: MutationCtx, a: { email: string; key?: string; fail?: boolean }) => {
      const user = ctx.authCommands.user.create({ email: a.email, name: "Synthetic User" }, a.key ? { key: a.key } : undefined);
      const member = ctx.authCommands.member.create({ organizationId: "org_1", userId: user.rowId, role: "member" });
      ctx.db.insert("notes", { text: a.email });
      if (a.fail) throw new Error("rolled back");
      return { user, member };
    },
  }),
  nested: internalMutationGeneric({
    args: {},
    handler: (ctx: MutationCtx) => {
      ctx.authCommands.session.deleteMany([{ field: "userId", value: "u_kept" }]);
      try {
        (ctx.runMutation as (fn: string, args: unknown) => unknown)("c:invite", { email: "undone@example.test", fail: true });
      } catch {
        // its savepoint rolled back, its two commands with it
      }
      return null;
    },
  }),
  call: internalMutationGeneric({
    args: { model: v.string(), op: v.string(), where: v.optional(v.any()), data: v.optional(v.any()), opts: v.optional(v.any()) },
    handler: (ctx: MutationCtx, a: { model: string; op: string; where?: unknown; data?: unknown; opts?: unknown }) => {
      const m = (ctx.authCommands as unknown as Record<string, Record<string, (...x: unknown[]) => unknown>>)[a.model]!;
      return a.op === "create" ? m.create!(a.data, a.opts) : a.op === "update" ? m.update!(a.where, a.data, a.opts) : m[a.op]!(a.where, a.opts);
    },
  }),
  renamed: internalMutationGeneric({ args: authCommandResult, handler: () => null }),
  shardOf: internalMutationGeneric({ args: {}, handler: (ctx: MutationCtx) => ctx.shard ?? null }),
  publicDone: mutationGeneric({ args: authCommandResult, handler: () => null }),
  aQuery: internalQueryGeneric({ args: {}, handler: () => null }),
};

function engine(shardName: () => string | null = () => SHARD, authShards = 1) {
  const driver = createNodeSqliteDriver();
  const e = createEngine({ schema, driver, functions: { c: fns }, shardName, authShards });
  e.migrate();
  const rows = () => {
    try {
      return driver.exec(`SELECT * FROM "_ember_auth_commands" ORDER BY "seq"`).rows;
    } catch {
      return [];
    }
  };
  return { e, driver, rows };
}

afterEach(() => vi.restoreAllMocks());

describe("routability (§4.2)", () => {
  test("rule 1: a tagged id in where, or a create's placement field (a teamMember's teamId)", () => {
    expect(authCommandRoute("organization", "update", [{ field: "id", value: "o1" }], null)).toEqual({ rule: "tag", field: "id", owner: "o1" });
    expect(authCommandRoute("member", "delete", [{ field: "id", value: "m1" }, { field: "role", value: "owner", connector: "AND" }], null)).toEqual({ rule: "tag", field: "id", owner: "m1" });
    expect(authCommandRoute("member", "create", [], { organizationId: "o1", userId: "u1" })).toEqual({ rule: "tag", field: "organizationId", owner: "o1" });
    expect(authCommandRoute("subscription", "create", [], { referenceId: "o1" })).toEqual({ rule: "tag", field: "referenceId", owner: "o1" });
    expect(authCommandRoute("session", "create", [], { userId: "u1" })).toEqual({ rule: "tag", field: "userId", owner: "u1" });
    expect(authCommandRoute("teamMember", "create", [], { teamId: "t1", userId: "u1" })).toEqual({ rule: "tag", field: "teamId", owner: "t1" });
    expect(authCommandRoute("teamMember", "create", [], { userId: "u1" }).rule).toBe("none");
  });

  test("rule 2: a root create (user, organization)", () => {
    expect(authCommandRoute("user", "create", [], { email: "a@example.test" })).toEqual({ rule: "root" });
    expect(authCommandRoute("organization", "create", [], { slug: "acme" })).toEqual({ rule: "root" });
  });

  test("rule 3: a directory key in where (email, slug, Stripe ids)", () => {
    expect(authCommandRoute("user", "update", [{ field: "email", value: "Ana@Example.test" }], null)).toEqual({ rule: "key", kind: "email", key: "ana@example.test" });
    expect(authCommandRoute("user", "update", [{ field: "stripeCustomerId", value: "cus_1" }], null)).toEqual({ rule: "key", kind: "stripeCustomer", key: "cus_1" });
    expect(authCommandRoute("organization", "delete", [{ field: "slug", value: "acme" }], null)).toEqual({ rule: "key", kind: "slug", key: "acme" });
    expect(authCommandRoute("subscription", "update", [{ field: "stripeSubscriptionId", value: "sub_1" }], null)).toEqual({ rule: "key", kind: "stripeSubscription", key: "sub_1" });
    // A key of another model is not a directory key.
    expect(authCommandRoute("member", "update", [{ field: "email", value: "a@example.test" }], null).rule).toBe("none");
  });

  test("rule 4: anything else names no owner", () => {
    expect(authCommandRoute("member", "update", [{ field: "role", value: "x" }], null).rule).toBe("none");
    expect(authCommandRoute("member", "deleteMany", [{ field: "createdAt", value: 1, operator: "lt" }], null).rule).toBe("none");
    expect(authCommandRoute("user", "update", [{ field: "id", value: "u1" }, { field: "id", value: "u2", connector: "OR" }], null).rule).toBe("none");
    expect(authCommandRoute("user", "update", [{ field: "id", value: "u1", operator: "ne" }], null).rule).toBe("none");
    // deleteMany: by a placement field only (one owner), never by id alone.
    expect(authCommandRoute("session", "deleteMany", [{ field: "userId", value: "u1" }], null)).toEqual({ rule: "tag", field: "userId", owner: "u1" });
    // By the model's own placement field: a member's rows live with their organization, not with their user.
    expect(authCommandRoute("member", "deleteMany", [{ field: "userId", value: "u1" }, { field: "organizationId", value: "o1" }], null)).toEqual({ rule: "tag", field: "organizationId", owner: "o1" });
    expect(authCommandRoute("member", "deleteMany", [{ field: "userId", value: "u1" }], null).rule).toBe("none");
    expect(authCommandRoute("teamMember", "deleteMany", [{ field: "teamId", value: "t1" }], null)).toEqual({ rule: "tag", field: "teamId", owner: "t1" });
    // An owner alone names no single row for `updateOne` or `deleteOne`.
    expect(authCommandRoute("member", "update", [{ field: "organizationId", value: "o1" }, { field: "userId", value: "u1" }], null).rule).toBe("none");
    expect(authCommandRoute("member", "deleteMany", [{ field: "id", value: "m1" }], null).rule).toBe("none");
  });

  test("at N = 1 rule 4 is a dev-time warning, once per (model, op, fields), and the command is written", () => {
    const { e, rows } = engine();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    for (let i = 0; i < 3; i++) e.runMutation("c:call", { model: "member", op: "update", where: [{ field: "role", value: "admin" }], data: { role: "member" } });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]![0])).toMatch(/CommandNotRoutable: authCommands\.member\.update/);
    expect(rows()).toHaveLength(3);
  });
});

/** `ember.shards` > 1 (§4.2): the target and the tags, fixed at insert. */
describe("N > 1 Auth shards", () => {
  const N = 4;
  type Ids = { id: string; rowId: string };
  const call = (e: ReturnType<typeof engine>["e"], a: Record<string, unknown>) => e.runMutation("c:call", a).value as Ids;
  const hex = "0123456789abcdef0123456789abcdef";

  test("a create goes to its owner's shard under an id in its owner's bucket: a teamMember's team, never its user", () => {
    const { e, rows } = engine(undefined, N);
    const [org, team, user] = [taggedAuthId(5, hex), taggedAuthId(4094, hex), taggedAuthId(3, hex)];
    const cases = [
      ["member", { organizationId: org, userId: user }, 5],
      ["invitation", { organizationId: org, inviterId: user }, 5],
      ["team", { organizationId: org }, 5],
      ["organizationRole", { organizationId: org }, 5],
      ["teamMember", { teamId: team, userId: user }, 4094],
      ["subscription", { referenceId: user }, 3],
      ["subscription", { referenceId: org }, 5],
      // A legacy id lives on shard 0.
      ["member", { organizationId: "legacy-org", userId: user }, 0],
    ] as const;
    for (const [i, [model, data, bucket]] of cases.entries()) {
      const { rowId } = call(e, { model, op: "create", data });
      expect(rowId).toMatch(/^e[0-9a-z]{3}[0-9a-f]{29}$/);
      expect(authIdBucket(rowId), model).toBe(bucket);
      expect(rows()[i], model).toMatchObject({ target: bucket % N, key_kind: null, key: null });
      expect(JSON.parse(rows()[i]!.data as string).id).toBe(rowId);
    }
  });

  test("a root create: a random bucket, its target that bucket's shard; every shard gets some", () => {
    const { e, rows } = engine(undefined, N);
    const ids = Array.from({ length: 200 }, (_, i) => call(e, { model: i % 2 ? "user" : "organization", op: "create", data: { name: "x" } }).rowId);
    expect(rows().map((r) => r.target)).toEqual(ids.map((id) => authIdBucket(id) % N));
    expect(new Set(rows().map((r) => r.target))).toEqual(new Set([0, 1, 2, 3]));
    expect(new Set(ids.map((id) => id.slice(4))).size).toBe(200);
  });

  test("opts.key: a re-issue names the same row, its bucket included (§6.3)", () => {
    const { e, driver, rows } = engine(undefined, N);
    const user = { model: "user", op: "create", data: { name: "x" }, opts: { key: "signup:1" } };
    const member = { model: "member", op: "create", data: { organizationId: taggedAuthId(7, hex) }, opts: { key: "join:1" } };
    const first = [call(e, user), call(e, member)];
    const targets = rows().map((r) => r.target);
    driver.exec(`DELETE FROM "_ember_auth_commands"`);
    expect([call(e, user), call(e, member)]).toEqual(first);
    expect(rows().map((r) => r.target)).toEqual(targets);
    expect(authIdBucket(first[1]!.rowId)).toBe(7);
  });

  test("an id's tag routes update and delete, the placement field deleteMany", () => {
    const { e, rows } = engine(undefined, N);
    const id = taggedAuthId(6, hex);
    call(e, { model: "user", op: "update", where: [{ field: "id", value: id }], data: { name: "x" } });
    call(e, { model: "member", op: "delete", where: [{ field: "id", value: id }, { field: "organizationId", value: id }] });
    call(e, { model: "session", op: "deleteMany", where: [{ field: "userId", value: id }] });
    call(e, { model: "organization", op: "update", where: [{ field: "id", value: "legacy" }], data: { name: "x" } });
    expect(rows().map((r) => r.target)).toEqual([2, 2, 2, 0]);
  });

  test("a directory key has no target yet: the row keeps the key, as the directory names it", () => {
    const { e, rows } = engine(undefined, N);
    call(e, { model: "user", op: "update", where: [{ field: "email", value: "Ana@Example.test" }], data: { name: "x" } });
    call(e, { model: "organization", op: "delete", where: [{ field: "slug", value: "acme" }] });
    call(e, { model: "subscription", op: "update", where: [{ field: "stripeSubscriptionId", value: "sub_1" }], data: { status: "x" } });
    call(e, { model: "user", op: "update", where: [{ field: "stripeCustomerId", value: "cus_1" }], data: { name: "x" } });
    expect(rows().map((r) => [r.target, r.key_kind, r.key])).toEqual([
      [null, "email", "ana@example.test"],
      [null, "slug", "acme"],
      [null, "stripeSubscription", "sub_1"],
      [null, "stripeCustomer", "cus_1"],
    ]);
  });

  test("an update never gives a row an owner on another shard; an owner on the same one is an ordinary field", () => {
    const { e, rows } = engine(undefined, N);
    const at = (bucket: number) => taggedAuthId(bucket, hex);
    const move = (model: string, field: string, owner: unknown) => call(e, { model, op: "update", where: [{ field: "id", value: at(1) }], data: { [field]: owner } });
    const placed = [["subscription", "referenceId"], ["member", "organizationId"], ["team", "organizationId"], ["invitation", "organizationId"], ["organizationRole", "organizationId"], ["teamMember", "teamId"], ["session", "userId"]] as const;
    for (const [model, field] of placed) {
      expect(() => move(model, field, at(2)), model).toThrow(expect.objectContaining({ code: "CommandNotRoutable" }));
      // A legacy id is shard 0's.
      expect(() => move(model, field, "legacy"), model).toThrow(expect.objectContaining({ code: "CommandNotRoutable" }));
    }
    expect(rows()).toEqual([]);
    move("subscription", "referenceId", at(1 + N));
    move("subscription", "referenceId", null);
    // Not where a member lives.
    move("member", "userId", at(2));
    expect(rows().map((r) => r.target)).toEqual([1, 1, 1]);
    // One Auth DO holds every row.
    const one = engine();
    call(one.e, { model: "subscription", op: "update", where: [{ field: "id", value: at(1) }], data: { referenceId: at(2) } });
    expect(one.rows()).toHaveLength(1);
  });

  test("rule 4 throws CommandNotRoutable and nothing is written", () => {
    const { e, rows } = engine(undefined, N);
    const [a, b] = [taggedAuthId(1, hex), taggedAuthId(2, hex)];
    for (const c of [
      { model: "member", op: "update", where: [{ field: "role", value: "admin" }], data: { role: "member" } },
      { model: "member", op: "deleteMany", where: [{ field: "userId", value: a }] },
      { model: "member", op: "create", data: { userId: a } },
      { model: "teamMember", op: "create", data: { userId: a } },
      // Two owners in one where.
      { model: "member", op: "delete", where: [{ field: "id", value: a }, { field: "organizationId", value: b }] },
      { model: "session", op: "delete", where: [{ field: "id", value: a }, { field: "id", value: b, connector: "OR" }] },
      // Not a schema key: a renamed column, `_id`, an unknown name, whatever id they hold.
      ...["session_token", "_id", "nope"].flatMap((field) => [
        { model: "session", op: "delete", where: [{ field, value: a }] },
        { model: "session", op: "deleteMany", where: [{ field, value: a }] },
        { model: "user", op: "update", where: [{ field, value: a }], data: { name: "x" } },
      ]),
    ]) {
      expect(() => call(e, c), JSON.stringify(c)).toThrow(expect.objectContaining({ code: "CommandNotRoutable" }));
    }
    expect(rows()).toEqual([]);
  });
});

describe("ids (§4.1, §6.3)", () => {
  test("a random id is 128 bits as 32 hex digits; a create's rowId is drawn with it", () => {
    const ids = new Set(Array.from({ length: 2000 }, () => randomCommandId()));
    expect(ids.size).toBe(2000);
    for (const id of ids) expect(id).toMatch(/^[0-9a-f]{32}$/);
    const { id, rowId } = authCommandIds(SHARD, undefined);
    expect(id).not.toBe(rowId);
  });

  test("opts.key: id and rowId from sha256(source ‖ key), each its own, the same for every issue", () => {
    const a = authCommandIds(SHARD, "invite:42");
    expect(authCommandIds(SHARD, "invite:42")).toEqual(a);
    expect(a.id).toMatch(/^[0-9a-f]{32}$/);
    expect(a.rowId).toMatch(/^[0-9a-f]{32}$/);
    expect(a.id).not.toBe(a.rowId);
    // Bound to the source: another shard's key is another command.
    expect(authCommandIds("org:other", "invite:42").id).not.toBe(a.id);
    expect(authCommandIds(SHARD, "invite:43").id).not.toBe(a.id);
  });
});

describe("the row (§4.1)", () => {
  test("written in the mutation's transaction, with the issuance time, target 0 and onComplete's name", () => {
    const { e, rows } = engine();
    const r = e.runMutation("c:rename", { orgId: "org_1", name: "Acme" });
    expect(r.authCommands).toBe(1);
    const [row] = rows();
    expect(row).toMatchObject({ id: (r.value as { id: string }).id, target: 0, model: "organization", op: "update", on_complete: "c:renamed", attempts: 0, retry_since: null, bid: null, not_held: null, key_kind: null, key: null });
    expect(JSON.parse(row!.where as string)).toEqual([{ field: "id", value: "org_1" }]);
    expect(JSON.parse(row!.data as string)).toEqual({ name: "Acme" });
    expect(row!.created_at).toBe(row!.next_at);
    expect(typeof row!.created_at).toBe("number");
  });

  test("a create stores its rowId as the row's id; a later command of the mutation names it; a directory key is kept", () => {
    const { e, rows } = engine();
    const { user, member } = e.runMutation("c:invite", { email: "ana@example.test" }).value as { user: { id: string; rowId: string }; member: { id: string; rowId: string } };
    const [u, m] = rows();
    expect(JSON.parse(u!.data as string)).toEqual({ email: "ana@example.test", name: "Synthetic User", id: user.rowId });
    expect(JSON.parse(m!.data as string)).toMatchObject({ userId: user.rowId, id: member.rowId });
    expect([u!.id, m!.id]).toEqual([user.id, member.id]);
    e.runMutation("c:call", { model: "user", op: "update", where: [{ field: "email", value: "ana@example.test" }], data: { name: "Ana" } });
    expect(rows()[2]).toMatchObject({ key_kind: "email", key: "ana@example.test" });
  });

  test("a rolled-back mutation leaves no command; a savepoint that rolls back takes its own away", () => {
    const { e, rows } = engine();
    expect(() => e.runMutation("c:invite", { email: "x@example.test", fail: true })).toThrow("rolled back");
    expect(rows()).toEqual([]);
    const r = e.runMutation("c:nested", {});
    expect(r.authCommands).toBe(1);
    expect(rows().map((row) => row.model)).toEqual(["session"]);
  });

  test("a pending duplicate key is a no-op that returns the same { id, rowId } (§6.3)", () => {
    const { e, driver, rows } = engine();
    const first = e.runMutation("c:invite", { email: "dup@example.test", key: "invite:dup" }).value as { user: { id: string; rowId: string } };
    const again = e.runMutation("c:invite", { email: "dup@example.test", key: "invite:dup" }).value as { user: { id: string; rowId: string } };
    expect(again.user).toEqual(first.user);
    // One user command (the members, unkeyed, are two).
    expect(rows().filter((r) => r.model === "user")).toHaveLength(1);
    expect(rows().filter((r) => r.model === "member")).toHaveLength(2);
    // Once answered and deleted, the same key writes a new row with the same id (the Auth side answers it from `seen`).
    driver.exec(`DELETE FROM "_ember_auth_commands" WHERE "model" = 'user'`);
    const third = e.runMutation("c:invite", { email: "dup@example.test", key: "invite:dup" }).value as { user: { id: string } };
    expect(third.user.id).toBe(first.user.id);
    expect(rows().filter((r) => r.model === "user")).toHaveLength(1);
  });

  test("a pending key for other content is refused and its mutation rolls back; for the same with its dates drawn again it is not (§6.3)", () => {
    const { e, rows } = engine();
    const call = (a: Record<string, unknown>) => e.runMutation("c:call", { opts: { key: "k" }, ...a });
    const where = [{ field: "id", value: "u" }];
    const first = call({ model: "user", op: "update", where, data: { name: "Ana", banExpires: 1_800_000_000_000, seenAt: "2026-01-01T00:00:00.000Z" } }).value;
    expect(call({ model: "user", op: "update", where, data: { seenAt: "2026-01-02T00:00:00.000Z", banExpires: 1_800_000_000_001, name: "Ana" } }).value).toEqual(first);
    const data = { name: "Ana", banExpires: 1, seenAt: "2026-01-01T00:00:00.000Z" };
    for (const other of [{ data: { ...data, banExpires: 1_800_000_000_000, name: "Bia" } }, { data: { ...data, banExpires: null } }, { data }, { data: { name: "Ana" } }, { where: [{ field: "id", value: "v" }] }, { op: "delete", data: undefined }, { model: "organization" }]) {
      const e2 = (() => { try { call({ model: "user", op: "update", where, data: { ...data, banExpires: 1_800_000_000_000 }, ...other }); } catch (x) { return x as { code: string; message: string }; } })();
      expect([other, e2?.code]).toEqual([other, "CommandKeyReused"]);
      expect(e2!.message).toContain("its own key");
    }
    expect(rows()).toHaveLength(1);
    // A create draws the same id again.
    const made = call({ model: "team", op: "create", data: { organizationId: "o", name: "A" }, opts: { key: "t" } }).value;
    expect(call({ model: "team", op: "create", data: { name: "A", organizationId: "o" }, opts: { key: "t" } }).value).toEqual(made);
  });

  test("bid and not_held are TEXT: a 32-digit all-numeric bid reads back as written (§4.1)", () => {
    const { e, driver } = engine();
    e.runMutation("c:rename", { orgId: "org_1", name: "Acme" });
    const bid = "12345678901234567890123456789012";
    driver.exec(`UPDATE "_ember_auth_commands" SET "bid" = ?, "not_held" = ?`, bid, bid);
    const row = driver.exec(`SELECT "bid", "not_held", typeof("bid") AS t FROM "_ember_auth_commands"`).rows[0]!;
    expect(row).toEqual({ bid, not_held: bid, t: "text" });
  });

  test("checked at insert: options, onComplete, data and where", () => {
    const { e, rows } = engine();
    const call = (a: Record<string, unknown>) => () => e.runMutation("c:call", a);
    expect(call({ model: "organization", op: "update", where: [{ field: "id", value: "o" }], data: { name: "x" }, opts: { onComplete: "c:publicDone" } })).toThrow(/must be an internal mutation/);
    expect(call({ model: "organization", op: "update", where: [{ field: "id", value: "o" }], data: { name: "x" }, opts: { onComplete: "c:aQuery" } })).toThrow(/must be an internal mutation/);
    expect(call({ model: "organization", op: "update", where: [{ field: "id", value: "o" }], data: { name: "x" }, opts: { onComplete: "c:nope" } })).toThrow(/not a function of this app/);
    expect(call({ model: "organization", op: "update", where: [{ field: "id", value: "o" }], data: { name: "x" }, opts: { onComplete: "_ember:replicaApply" } })).toThrow(/is one of Ember's own functions/);
    expect(call({ model: "organization", op: "update", where: [{ field: "id", value: "o" }], data: { name: "x" }, opts: { key: "k".repeat(129) } })).toThrow(/opts.key/);
    expect(call({ model: "user", op: "create", data: { id: "mine", email: "a@example.test" } })).toThrow(/draws its row's id/);
    expect(call({ model: "user", op: "update", where: [], data: { name: "x" } })).toThrow(/needs a where/);
    expect(call({ model: "user", op: "update", where: [{ field: "id", value: "u" }], data: {} })).toThrow(/at least one field/);
    expect(call({ model: "user", op: "update", where: [{ field: "id", value: "u", operator: "like" }], data: { name: "x" } })).toThrow(/operator/);
    expect(call({ model: "bad model", op: "delete", where: [{ field: "id", value: "u" }] })).toThrow(/not a model name/);
    expect(call({ model: "user", op: "update", where: [{ field: "id", value: "u" }], data: { name: "x".repeat(AUTH_COMMAND_DATA_MAX_BYTES) } })).toThrow(/data is at most 65536 bytes/);
    // `where` too, both in UTF-8 bytes.
    for (const op of ["update", "delete", "deleteMany"]) {
      expect(call({ model: "user", op, where: [{ field: "id", operator: "in", value: ["é".repeat(AUTH_COMMAND_DATA_MAX_BYTES / 2)] }], data: { name: "x" } })).toThrow(/where is at most 65536 bytes/);
    }
    expect(rows()).toEqual([]);
  });

  test("the row's bytes count against the transaction as UTF-8", () => {
    const { e } = engine();
    const written = (name: string) => e.runMutation("c:rename", { orgId: "o1", name }).usage!.bytesWritten;
    expect(written("é".repeat(1000)) - written("e".repeat(1000))).toBe(1000);
  });

  test("opts.key is refused where the shard does not know its name: its hash is bound to it (§6.3)", () => {
    const { e, rows } = engine(() => null);
    expect(() => e.runMutation("c:rename", { orgId: "o1", name: "x", key: "k" })).toThrow(/needs the shard's name/);
    expect(rows()).toEqual([]);
    e.runMutation("c:rename", { orgId: "o1", name: "x" });
    expect(rows()).toHaveLength(1);
  });

  test("a mutation knows its shard (`ctx.shard`), and a local run has none", () => {
    const reader = overlayReader({ scan: () => [], get: () => null }, schema);
    const shardOf = mutationGeneric({ args: {}, handler: (ctx: MutationCtx) => ctx.shard ?? null });
    expect(engine().e.runMutation("c:shardOf", {}).value).toBe(SHARD);
    expect(engine(() => null).e.runMutation("c:shardOf", {}).value).toBeNull();
    expect(runLocalMutation(shardOf as never, {}, { schema, reader }).value).toBeNull();
  });

  test("a local run (offline, optimistic) records nothing and returns placeholder ids (§2)", () => {
    const reader = overlayReader({ scan: () => [], get: () => null }, schema);
    // The client runs public mutations only: the same handlers, public.
    const invite = mutationGeneric({ args: { email: v.string() }, handler: fns.invite.handler as never });
    const call = mutationGeneric({ args: { model: v.string(), op: v.string(), data: v.optional(v.any()) }, handler: fns.call.handler as never });
    const out = runLocalMutation(invite as never, { email: "local@example.test" }, { schema, reader });
    const { user, member } = out.value as { user: { id: string; rowId: string }; member: { id: string } };
    expect(user.id).toMatch(/^[0-9a-f]{32}$/);
    expect(user.rowId).toMatch(/^[0-9a-f]{32}$/);
    expect(member.id).toMatch(/^[0-9a-f]{32}$/);
    // Only the note: no command row, no job.
    expect(out.changes.map((c) => c.table)).toEqual(["notes"]);
    expect(out.jobs).toEqual([]);
    // Checked like the server's run.
    expect(() => runLocalMutation(call as never, { model: "user", op: "create", data: { id: "x" } }, { schema, reader })).toThrow(/draws its row's id/);
  });
});
