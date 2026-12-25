/// <reference types="vite/client" />
import agent from "@convex-dev/agent/test";
import migrations from "@convex-dev/migrations/test";
import { register as registerLimits } from "@convex-dev/rate-limiter/test";
import workpool from "@convex-dev/workpool/test";
import { convexTest } from "convex-test";
import authSchema from "./betterAuth/schema";
import schema from "./schema";

export const modules = import.meta.glob("./**/*.*s");
const authModules = import.meta.glob("./betterAuth/**/*.ts");

export function openGym() {
  const t = convexTest(schema, modules);
  workpool.register(t, "reminderPool");
  registerLimits(t);
  migrations.register(t);
  agent.register(t);
  t.registerComponent("betterAuth", authSchema, authModules);
  return t;
}
