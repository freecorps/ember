/// <reference types="vite/client" />
import { register as registerLimits } from "@convex-dev/rate-limiter/test";
import { register as registerPool } from "@convex-dev/workpool/test";
import { convexTest, type TestConvexForDataModel, type TestConvexForDataModelAndIdentity } from "convex-test";
import type { DataModel } from "../../convex/_generated/dataModel";
import authSchema from "../../convex/betterAuth/schema";
import schema from "../../convex/schema";
import { addClass, addMember } from "./rows";

// (Its configs do not load in a test.)
const modules = import.meta.glob(["../../convex/**/*.ts", "!../../convex/auth.config.ts", "!../../convex/convex.config.ts"]);
const authModules = import.meta.glob("../../convex/betterAuth/**/*.ts");

export type GymTest = TestConvexForDataModelAndIdentity<DataModel>;
/** The same, calling as somebody. */
export type GymCaller = TestConvexForDataModel<DataModel>;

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
    as: (name: string): GymCaller => t.withIdentity({ subject: members.get(name)!, name }),
    close: async () => await t.finishInProgressScheduledFunctions(),
  };
}
