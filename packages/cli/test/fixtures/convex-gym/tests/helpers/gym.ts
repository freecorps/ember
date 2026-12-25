/// <reference types="vite/client" />
import { register as registerLimits } from "@convex-dev/rate-limiter/test";
import { register as registerPool } from "@convex-dev/workpool/test";
import { convexTest, type TestConvex } from "convex-test";
import authSchema from "../../convex/betterAuth/schema";
import schema from "../../convex/schema";
import { addClass, addMember } from "./rows";

const modules = import.meta.glob("../../convex/**/*.ts");
const authModules = import.meta.glob("../../convex/betterAuth/**/*.ts");

export type GymTest = TestConvex<typeof schema>;

/** The tests' own face of `t`: a gym with its rows, and calls as one of its members. */
export async function openGym(options: { seats?: number; members?: string[] } = {}) {
  const t: GymTest = convexTest(schema, modules);
  registerPool(t, "reminderPool");
  registerLimits(t);
  t.registerComponent("betterAuth", authSchema, authModules);
  const classId = await addClass(t, "Yoga", options.seats ?? 2);
  const members = new Map<string, string>();
  for (const name of options.members ?? []) members.set(name, await addMember(t, name));
  return {
    t,
    classId,
    as: (name: string) => t.withIdentity({ subject: members.get(name)!, name }),
    close: async () => await t.finishInProgressScheduledFunctions(),
  };
}
