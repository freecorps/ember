// The System Durable Object evaluates these once a minute and runs each due one on its shard. A cron is for work on the
// clock that belongs to no row. What a row waits for (an expiry, a lease, a stuck upload) is a due index: see `uploads`
// in schema.ts.
import { cronJobs } from "@freecorps/ember-server";
import { internal } from "./_generated/api";

const crons = cronJobs({ shard: "global:main" });

crons.daily("count-uploads", { hour: 0, minute: 0 }, internal.files.countUploads);

export default crons;
