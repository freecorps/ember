// The crons of a synthetic multi-tenant app, one per case of docs/design/due-indexes.md §11.
import { cronJobs } from "convex/server";
import { internal } from "./_generated/api";
import { POLL_SECONDS } from "./constants";

const crons = cronJobs();

// Sweeps: an index range that ends at the clock.
crons.interval("expire sessions", { minutes: 5 }, internal.sessions.expire);
crons.interval("reclaim leases", { minutes: 1 }, internal.tasks.reclaim);
crons.interval("expire invites per org", { hours: 1 }, internal.invites.expire);
crons.daily("purge messages", { hourUTC: 3, minuteUTC: 30 }, internal.messages.purge);
crons.interval("send reminders", { seconds: POLL_SECONDS }, internal.reminders.send);
crons.interval("trash and drafts", { hours: 6 }, internal.cleanup.sweep, { ttl: 60_000 });
crons.interval("release holds", { minutes: 10 }, internal.jobs.holds.fanOut);
crons.interval("fail stuck tasks", { minutes: 1 }, internal.tasks.failStuck);
crons.interval("release uploads", { minutes: 2 }, internal.uploads.release);
crons.interval("expire links", { hours: 1 }, internal.uploads.expireLinks);
crons.daily("purge events", { hourUTC: 4, minuteUTC: 0 }, internal.retention.purgeEvents);
crons.interval("expire quotes", { minutes: 30 }, internal.quotes.expire);
crons.interval("purge exports", { hours: 1 }, internal.exports.purge);

// A scan that needs an index.
crons.interval("close polls", { minutes: 15 }, internal.polls.close);

// Per-tenant schedules.
crons.daily("daily digest", { hourUTC: 9, minuteUTC: 0 }, internal.digest.all);
crons.interval("sync-crm", { hours: 2 }, internal.crm.syncAll);
crons.weekly("weekly report", { dayOfWeek: "monday", hourUTC: 8, minuteUTC: 0 }, internal.digest.weekly);
crons.hourly("morning briefing", { minuteUTC: 0 }, internal.briefing.start);

// Global: kept on `System`.
crons.interval("usage rollup", { hours: 1 }, internal.usage.rollup);
crons.interval("ping", { minutes: 5 }, internal.usage.ping);
crons.interval("upcoming events", { minutes: 5 }, internal.negatives.upcoming);
crons.interval("expiring soon", { minutes: 5 }, internal.negatives.expiringSoon);
crons.interval("filter after index", { minutes: 5 }, internal.negatives.filterAfterIndex);
crons.interval("sweep with a global counter", { minutes: 5 }, internal.negatives.sweepAndCount);
crons.interval("overdue mail", { minutes: 5 }, internal.negatives.overdueMail);
crons.interval("pending jobs", { minutes: 1 }, internal.negatives.pendingJobs);
crons.interval("scan in code", { minutes: 5 }, internal.negatives.scanInCode);
crons.interval("built elsewhere", { minutes: 5 }, internal.negatives.builtElsewhere);
crons.interval("stored states", { minutes: 5 }, internal.negatives.storedStates);
crons.interval("purge events until", { hours: 1 }, internal.retention.purgeEvents, { cutoff: 1_700_000_000_000 });
crons.interval("expire some quotes", { minutes: 5 }, internal.negatives.someQuotes);
crons.interval("page of jobs", { minutes: 1 }, internal.negatives.pageOfJobs);
crons.interval("every job", { hours: 1 }, internal.negatives.everyJob);
crons.daily("tenant retention", { hourUTC: 2, minuteUTC: 0 }, internal.negatives.tenantRetention);
crons.interval("purge exports timed", { hours: 1 }, internal.exports.purgeTimed);
crons.interval("count letters", { hours: 1 }, internal.negatives.countLetters);

export default crons;
