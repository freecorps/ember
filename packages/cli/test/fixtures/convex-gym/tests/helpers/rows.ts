import type { TestConvex } from "convex-test";
import { components } from "../../convex/_generated/api";
import type { Id } from "../../convex/_generated/dataModel";
import type schema from "../../convex/schema";

type T = TestConvex<typeof schema>;
const NOW = 1_800_000_000_000;

export const addClass = (t: T, name: string, seats: number): Promise<Id<"classes">> => t.run(async (ctx) => await ctx.db.insert("classes", { gym: "north", name, seats }));

export async function addMember(t: T, name: string): Promise<string> {
  const user = await t.mutation(components.betterAuth.adapter.create, {
    input: { model: "user", data: { name, email: `${name.toLowerCase()}@gym.test`, emailVerified: true, createdAt: NOW, updatedAt: NOW } },
  });
  return user._id;
}
