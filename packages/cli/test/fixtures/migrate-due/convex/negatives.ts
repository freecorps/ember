// What must not be taken for a due index.
import { internal } from "./_generated/api";
import { internalMutation } from "./_generated/server";
import { expireQuotes } from "./quotes";

const HOUR = 3_600_000;

// A `gt` bound: a window ahead.
export const upcoming = internalMutation({
  args: {},
  handler: async (ctx) => {
    const events = await ctx.db
      .query("events")
      .withIndex("by_start", (q) => q.gt("startsAt", Date.now()).lt("startsAt", Date.now() + HOUR))
      .collect();
    for (const event of events) await ctx.db.patch(event._id, { notified: true });
  },
});

// Only an upper bound, but ahead of now: the rows are not due yet.
export const expiringSoon = internalMutation({
  args: {},
  handler: async (ctx) => {
    const sessions = await ctx.db.query("sessions").withIndex("by_expiresAt", (q) => q.lt("expiresAt", Date.now() + HOUR)).collect();
    for (const session of sessions) await ctx.db.patch(session._id, { expiresAt: Date.now() + 2 * HOUR });
  },
});

// The time is compared in a filter, on a field that is not the one after the equalities of the index.
export const filterAfterIndex = internalMutation({
  args: {},
  handler: async (ctx) => {
    const jobs = await ctx.db
      .query("jobs")
      .withIndex("by_status", (q) => q.eq("status", "waiting"))
      .filter((q) => q.lt(q.field("runAt"), Date.now()))
      .collect();
    for (const job of jobs) await ctx.db.patch(job._id, { status: "ready" });
  },
});

// A sweep that also writes a row for the whole app.
export const sweepAndCount = internalMutation({
  args: {},
  handler: async (ctx) => {
    const rows = await ctx.db.query("sessions").withIndex("by_expiresAt", (q) => q.lt("expiresAt", Date.now())).collect();
    const counter = await ctx.db.query("counters").first();
    for (const row of rows) await ctx.db.delete(row._id);
    if (counter) await ctx.db.patch(counter._id, { value: counter.value + rows.length });
  },
});

// Reads the due rows and leaves them as they are.
export const overdueMail = internalMutation({
  args: {},
  handler: async (ctx) => {
    const rows = await ctx.db.query("reminders").withIndex("by_sent_due", (q) => q.eq("sent", false).lt("dueAt", Date.now())).collect();
    console.log(`${rows.length} overdue`);
  },
});

// A queue, not a schedule per tenant: the rows are the ones an index selects.
export const pendingJobs = internalMutation({
  args: {},
  handler: async (ctx) => {
    const jobs = await ctx.db.query("jobs").withIndex("by_status", (q) => q.eq("status", "pending")).collect();
    for (const job of jobs) await ctx.scheduler.runAfter(0, internal.negatives.runJob, { id: job._id });
  },
});
export const runJob = internalMutation(async (ctx, { id }: { id: string }) => {
  console.log(id);
});

// The time is compared in code, after a scan.
export const scanInCode = internalMutation({
  args: {},
  handler: async (ctx) => {
    for (const poll of await ctx.db.query("polls").collect()) if (poll.closesAt < Date.now()) await ctx.db.patch(poll._id, { open: false });
  },
});

// Not a function builder the codemod knows.
const wrap = (fn: unknown) => fn;
export const builtElsewhere = wrap(async () => {});

// The list of states is data, not a constant.
export const storedStates = internalMutation({
  args: {},
  handler: async (ctx) => {
    const states = (await ctx.db.query("counters").collect()).map((counter) => counter.name);
    for (const state of states) {
      const uploads = await ctx.db.query("uploads").withIndex("by_state_lease", (q) => q.eq("state", state).lt("leaseUntil", Date.now())).collect();
      for (const upload of uploads) await ctx.db.delete(upload._id);
    }
  },
});

// Which branch of the helper runs is not known.
export const someQuotes = internalMutation({
  args: {},
  handler: async (ctx) => {
    const user = await ctx.db.query("users").first();
    await expireQuotes(ctx, { orgId: user?.orgId, limit: 100 });
  },
});

// One page of a queue, with the tenant of each job at hand.
export const pageOfJobs = internalMutation({
  args: {},
  handler: async (ctx) => {
    const { page } = await ctx.db.query("jobs").paginate({ cursor: null, numItems: 20 });
    for (const job of page) await ctx.scheduler.runAfter(0, internal.negatives.runJob, { id: job._id });
  },
});

// Every page of it: still nothing says a job is a tenant.
export const everyJob = internalMutation({
  args: {},
  handler: async (ctx, { cursor }: { cursor?: string }) => {
    const jobs = await ctx.db.query("jobs").paginate({ cursor: cursor ?? null, numItems: 20 });
    for (const job of jobs.page) await ctx.scheduler.runAfter(0, internal.negatives.runJob, { id: job._id });
    if (!jobs.isDone) await ctx.scheduler.runAfter(0, internal.negatives.everyJob, { cursor: jobs.continueCursor });
  },
});

// How long the rows are kept is each tenant's own setting.
export const tenantRetention = internalMutation({
  args: {},
  handler: async (ctx) => {
    for (const settings of await ctx.db.query("companySettings").collect()) {
      await ctx.runMutation(internal.negatives.purgeInvoices, { companyId: settings.companyId, before: Date.now() - settings.retentionDays * 24 * HOUR });
    }
  },
});
export const purgeInvoices = internalMutation(async (ctx, { companyId, before }: { companyId: string; before: number }) => {
  const invoices = await ctx.db.query("invoices").withIndex("by_company_at", (q) => q.eq("companyId", companyId).lt("at", before)).collect();
  for (const invoice of invoices) await ctx.db.delete(invoice._id);
});

// `.first()` does not say that there is one mailbox per address, and another function reads several.
export const countLetters = internalMutation({
  args: {},
  handler: async (ctx) => {
    for (const mailbox of await ctx.db.query("mailboxes").collect()) await ctx.runMutation(internal.negatives.countOf, { address: mailbox.address });
  },
});
export const countOf = internalMutation(async (ctx, { address }: { address: string }) => {
  const mailbox = await ctx.db.query("mailboxes").withIndex("by_address", (q) => q.eq("address", address)).first();
  const letters = await ctx.db.query("letters").withIndex("by_address", (q) => q.eq("address", address)).collect();
  console.log(mailbox?._id, letters.length);
});
export const mailboxesOf = internalMutation(async (ctx, { address }: { address: string }) => {
  return await ctx.db.query("mailboxes").withIndex("by_address", (q) => q.eq("address", address)).take(5);
});
