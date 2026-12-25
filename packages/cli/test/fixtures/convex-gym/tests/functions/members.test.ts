/// <reference types="vite/client" />
import { register as registerPool } from "@convex-dev/workpool/test";
import { convexTest, type TestConvex } from "convex-test";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { api, components, internal } from "../../convex/_generated/api";
import type { DataModel } from "../../convex/_generated/dataModel";
import authSchema from "../../convex/betterAuth/schema";
import schema from "../../convex/schema";

const modules = import.meta.glob("../../convex/**/*.ts");
const NOW = 1_800_000_000_000;

type Tables = keyof DataModel;
const rows = async (t: TestConvex<typeof schema>, table: Tables): Promise<number> => (await t.run(async (ctx) => await ctx.db.query(table).collect())).length;

/** A gym with two members. */
async function openGym() {
  const t = convexTest({ schema, modules });
  registerPool(t, "reminderPool");
  t.registerComponent("betterAuth", authSchema, import.meta.glob("../../convex/betterAuth/**/*.ts"));
  const { create } = components.betterAuth.adapter;
  const [gym, ana, bea] = await t.run(async (ctx) => {
    const organization = await ctx.runMutation(create, { input: { model: "organization", data: { name: "North", slug: "north", createdAt: NOW } } });
    const users = [];
    for (const name of ["Ana", "Bea"]) {
      const user = await ctx.runMutation(create, {
        input: { model: "user", data: { name, email: `${name.toLowerCase()}@gym.test`, emailVerified: true, createdAt: NOW, updatedAt: NOW } },
      });
      await ctx.runMutation(create, { input: { model: "member", data: { organizationId: organization._id, userId: user._id, role: "member", createdAt: NOW } } });
      users.push(user);
    }
    return [organization, ...users];
  });
  return { t, gym: gym!, ana: ana!, bea: bea! };
}

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
});
afterEach(() => {
  vi.useRealTimers();
});

test("the members of a gym, read and changed by the adapter of Better Auth's component", async () => {
  const { t, gym, ana, bea } = await openGym();
  const adapter = components.betterAuth.adapter;
  const members = async () => {
    const { page } = await t.query(adapter.findMany, {
      model: "member",
      where: [{ field: "organizationId", value: gym._id }],
      paginationOpts: { numItems: 10, cursor: null },
    });
    return page.map((m: { userId: string; role: string }) => [m.userId, m.role]);
  };
  expect(await members()).toEqual([
    [ana._id, "member"],
    [bea._id, "member"],
  ]);
  await t.mutation(adapter.updateOne, { input: { model: "member", where: [{ field: "userId", value: ana._id }], update: { role: "owner" } } });
  expect(await members()).toContainEqual([ana._id, "owner"]);
  await t.mutation(adapter.updateMany, {
    input: { model: "member", where: [{ field: "organizationId", value: gym._id }], update: { role: "admin" } },
    paginationOpts: { numItems: 10, cursor: null },
  });
  expect((await members()).map(([, role]) => role)).toEqual(["admin", "admin"]);
  await t.mutation(adapter.deleteOne, { input: { model: "member", where: [{ field: "userId", value: bea._id }] } });
  expect(await members()).toEqual([[ana._id, "admin"]]);
  await t.mutation(adapter.deleteMany, {
    input: { model: "member", where: [{ field: "organizationId", value: gym._id }] },
    paginationOpts: { numItems: 10, cursor: null },
  });
  expect(await members()).toEqual([]);
  const found = await t.query(adapter.findOne, { model: "user", where: [{ field: "email", value: "ana@gym.test" }] });
  expect(found).toMatchObject({ _id: ana._id, name: "Ana" });
});

test("a member who joins by a function of the app", async () => {
  const { t, gym } = await openGym();
  const carl = await t.mutation(components.betterAuth.adapter.create, {
    input: { model: "user", data: { name: "Carl", email: "carl@gym.test", emailVerified: true, createdAt: NOW, updatedAt: NOW } },
  });
  await t.mutation(internal.members.join, { organizationId: gym._id, userId: carl._id });
  await t.finishAllScheduledFunctions(vi.runAllTimers);
  const member = await t.query(components.betterAuth.adapter.findOne, { model: "member", where: [{ field: "userId", value: carl._id }] });
  expect(member).toMatchObject({ organizationId: gym._id, role: "member" });
  expect(await t.action(api.members.greet, { organizationId: gym._id })).toBe("Welcome to North");
  expect(await rows(t, "bookings")).toBe(0);
});
