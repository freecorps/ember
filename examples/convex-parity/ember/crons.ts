// A cron registered on a condition read when this module is evaluated. It is evaluated twice: by `ember deploy`'s
// codegen in Node (with the shell's environment: that run decides the Worker's Cron Trigger schedule), and in the
// Worker at isolate start (with the Worker's vars: that run decides which crons fire). Keep the condition true in both
// places, or make the cron unconditional and test the var in its handler (docs/migrate-from-convex.md).
import { cronJobs } from "@freecorps/ember-server";
import { internal } from "./_generated/api";
import { env } from "./_generated/server";

const crons = cronJobs({ shard: "global:main" });

if (env.ENABLE_DIGEST === "1") crons.daily("digest", { hour: 7 }, internal.settings.digest);

export default crons;
