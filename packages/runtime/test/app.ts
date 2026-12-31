/**
 * A small real Ember app (schema + functions) for the workerd tests, run by the real `@freecorps/ember-server` engine.
 * `schemaV2` / `functionsV2` are the "next deploy": an optional field and a new (staged) index.
 */
import {
  action,
  AppError,
  MAX_ANSWER_BYTES,
  fromAuth,
  defineErrors,
  internalAction,
  type ActionCtx,
  defineSchema,
  defineTable,
  defineTriggers,
  defineTxnState,
  internalMutation,
  internalQuery,
  mergeStreams,
  mutation,
  paginationOptsValidator,
  query,
  v,
  type MutationCtx,
  type QueryCtx,
  type SchemaDefinition,
} from "@freecorps/ember-server";

/** Application errors (docs/design/dx.md §3.2): they reach clients with `kind: "app"` and their payload. */
export const appErrors = defineErrors({
  Quota: { data: v.object({ limit: v.number(), used: v.int64() }), message: "Over quota" },
  NotSignedIn: {},
});

/** Same isolate as the tests: lets tests observe side effects outside SQL. */
export const probes = {
  flaky: new Map<string, number>(),
  /** Runs of `actions:count` / `actions:countLeased` by label (queue partitions: each job runs exactly once). */
  ran: new Map<string, number>(),
  /** What `actions:once` does by label while it runs, before anything else. */
  during: new Map<string, () => void>(),
  /** `users:sync` fails while > 0 (decremented per call): exercises outbox retries. */
  syncFailures: 0,
  syncCalls: 0,
  /** What `users:sync` does with the user it is given, before anything else. */
  syncChanges: undefined as ((user: Record<string, unknown>) => void) | undefined,
};

const messageFields = {
  channel: v.string(),
  body: v.string(),
  author: v.optional(v.string()),
  n: v.optional(v.int64()),
  blob: v.optional(v.bytes()),
};

const tables = {
  messages: defineTable(messageFields)
    .index("by_channel", ["channel"])
    .searchIndex("search_body", { searchField: "body", filterFields: ["channel"] }),
  runs: defineTable({ label: v.string(), at: v.number() }),
  /** Its documents never enter the change log. */
  secrets: defineTable({ channel: v.string(), body: v.string() }).index("by_channel", ["channel"]).unlogged(),
  /** Files (PLAN §7): refcounted `v.file()` fields. */
  photos: defineTable({ title: v.string(), file: v.file(), thumbs: v.optional(v.array(v.file())) }),
  /** Rows-written bench (rows-written.test.ts): three secondary indexes. */
  wide: defineTable({ a: v.string(), b: v.number(), c: v.string() }).index("by_a", ["a"]).index("by_b", ["b"]).index("by_c", ["c"]),
  /** Rows-written bench: an optional field under a plain index, and under a sparse one (PR 3a). */
  optPlain: defineTable({ a: v.string(), k: v.optional(v.string()) }).index("by_k", ["k"]),
  optSparse: defineTable({ a: v.string(), k: v.optional(v.string()) }).index("by_k", ["k"], { sparse: true }),
  /** Shared query results (shared-cache.test.ts): documents of a room, some private to their owner, and members. */
  notes: defineTable({ room: v.string(), body: v.string(), private: v.optional(v.boolean()), owner: v.optional(v.string()) }).index("by_room", ["room"]),
  members: defineTable({ room: v.string(), user: v.string() }).index("by_room_user", ["room", "user"]),
  /** Triggers (triggers.test.ts): every write of `tallied` is counted in `tally` by `appTriggers`. */
  tallied: defineTable({ key: v.string(), fail: v.optional(v.boolean()) }),
  tally: defineTable({ key: v.string(), ops: v.array(v.string()) }).index("by_key", ["key"]),
};

export const schemaV1: SchemaDefinition<any, any> = defineSchema({ tables });

/** A deploy the planner must refuse once `messages` has rows: a new required field. */
export const schemaRefused: SchemaDefinition<any, any> = defineSchema({
  tables: { ...tables, messages: defineTable({ ...messageFields, mandatory: v.string() }).index("by_channel", ["channel"]) },
});

export const schemaV2: SchemaDefinition<any, any> = defineSchema({
  tables: {
    ...tables,
    messages: defineTable({ ...messageFields, priority: v.optional(v.number()) })
      .index("by_channel", ["channel"])
      .index("by_priority", ["priority"])
      .searchIndex("search_body", { searchField: "body", filterFields: ["channel"] }),
  },
});

type Q = QueryCtx;
type M = MutationCtx;

const messages = {
  /** Members that are `undefined`, in the answer and deeper. */
  holes: query({
    args: { channel: v.string() },
    handler: (ctx: Q, { channel }: { channel: string }) => {
      const n = ctx.db.query("messages").withIndex("by_channel", (q: any) => q.eq("channel", channel)).collect().length;
      return { n, gone: undefined, deep: [{ n, gone: undefined }] };
    },
  }),
  optional: query({
    args: { channel: v.string() },
    handler: (ctx: Q, { channel }: { channel: string }) =>
      ctx.db.query("messages").withIndex("by_channel", (q: any) => q.eq("channel", channel)).collect().length ? undefined : 0,
  }),
  nested: query({
    args: { channel: v.string() },
    handler: (ctx: Q, { channel }: { channel: string }) => ({
      nested: { rows: ctx.db.query("messages").withIndex("by_channel", (q: any) => q.eq("channel", channel)).collect() },
    }),
  }),
  list: query({
    args: { channel: v.string() },
    handler: (ctx: Q, { channel }: { channel: string }) =>
      ctx.db.query("messages").withIndex("by_channel", (q: any) => q.eq("channel", channel)).collect(),
  }),
  /** Newest first, by pages (`usePaginatedQuery` / `watchPaginatedQuery`). */
  paged: query({
    args: { channel: v.string(), paginationOpts: paginationOptsValidator },
    handler: (ctx: Q, { channel, paginationOpts }: { channel: string; paginationOpts: any }) =>
      ctx.db.query("messages").withIndex("by_channel", (q: any) => q.eq("channel", channel)).order("desc").paginate(paginationOpts),
  }),
  /** The messages of several channels as one list, newest first, by pages (`mergeStreams`). */
  feed: query({
    args: { channels: v.array(v.string()), paginationOpts: paginationOptsValidator },
    handler: (ctx: Q, { channels, paginationOpts }: { channels: string[]; paginationOpts: any }) =>
      mergeStreams(channels.map((c) => ctx.db.query("messages").withIndex("by_channel", (q: any) => q.eq("channel", c)).order("desc")), []).paginate(paginationOpts),
  }),
  search: query({
    args: { q: v.string(), channel: v.optional(v.string()) },
    handler: (ctx: Q, args: { q: string; channel?: string }) =>
      (ctx.db.query("messages") as any)
        .withSearchIndex("search_body", (s: any) => {
          const b = s.search("body", args.q);
          return args.channel === undefined ? b : b.eq("channel", args.channel);
        })
        .collect()
        .map((m: { body: string }) => m.body),
  }),
  send: mutation({
    args: messageFields,
    handler: (ctx: M, args: { channel: string; body: string; n?: bigint; blob?: Uint8Array }) => {
      if (args.body === "fail") throw new Error("body may not be 'fail'");
      const author = ctx.auth.getUserIdentity()?.subject;
      const id = ctx.db.insert("messages", { ...args, ...(author ? { author } : {}) });
      if (args.body.startsWith("echo ")) {
        ctx.scheduler.runAfter(0, "messages:echo", { channel: args.channel, body: args.body.slice(5) });
      }
      return id;
    },
  }),
  /** Throws until the channel has a message (exercises errored subscriptions). */
  latest: query({
    args: { channel: v.string() },
    handler: (ctx: Q, { channel }: { channel: string }) => {
      const m = ctx.db.query("messages").withIndex("by_channel", (q: any) => q.eq("channel", channel)).order("desc").first();
      if (!m) throw new Error(`channel ${channel} is empty`);
      return m.body;
    },
  }),
  /** Only the scheduler may call this. */
  echo: internalMutation({
    args: { channel: v.string(), body: v.string() },
    handler: (ctx: M, args: { channel: string; body: string }) => ctx.db.insert("messages", { ...args, author: "echo-bot" }),
  }),
  secret: internalQuery({ handler: () => "classified" }),
  /** Bulk insert (rowdiff tests). */
  seed: mutation({
    args: { channel: v.string(), n: v.number() },
    handler: (ctx: M, { channel, n }: { channel: string; n: number }) => {
      for (let i = 0; i < n; i++) ctx.db.insert("messages", { channel, body: `message number ${i} with some text` });
      return n;
    },
  }),
  edit: mutation({
    args: { id: v.id("messages"), body: v.string() },
    handler: (ctx: M, { id, body }: { id: any; body: string }) => ctx.db.patch(id, { body }),
  }),
  remove: mutation({
    args: { id: v.id("messages") },
    handler: (ctx: M, { id }: { id: any }) => ctx.db.delete(id),
  }),
  /** Read-only SQL (table-level reactivity) on DO SQLite. */
  perChannel: query({
    args: { min: v.number() },
    handler: (ctx: Q, { min }: { min: number }) =>
      (ctx.db as any).sql(v.object({ channel: v.string(), n: v.number() }))`
        SELECT channel, count(*) AS n FROM messages GROUP BY channel HAVING count(*) >= ${min} ORDER BY channel`,
  }),
};

const secrets = {
  list: query({ args: { channel: v.string() }, handler: (ctx: Q, a: { channel: string }) => ctx.db.query("secrets").withIndex("by_channel", (q) => q.eq("channel", a.channel)).collect() }),
  put: mutation({ args: { channel: v.string(), body: v.string() }, handler: (ctx: M, a: { channel: string; body: string }) => ctx.db.insert("secrets", a) }),
  clear: mutation({ args: { channel: v.string() }, handler: (ctx: M, a: { channel: string }) => void ctx.db.query("secrets").withIndex("by_channel", (q) => q.eq("channel", a.channel)).collect().forEach((d) => ctx.db.delete(d._id)) }),
};

const runs = {
  list: query({ handler: (ctx: Q) => ctx.db.query("runs").collect() }),
  add: mutation({ args: { label: v.string() }, handler: (ctx: M, { label }: { label: string }) => ctx.db.insert("runs", { label, at: ctx.now }) }),
};

const jobs = {
  record: internalMutation({
    args: { label: v.string() },
    handler: (ctx: M, { label }: { label: string }) => ctx.db.insert("runs", { label, at: ctx.now }),
  }),
  /** `jobs:record` whose finished scheduled runs keep no `_jobs` row (`retainMs: 0`). */
  recordEphemeral: internalMutation({
    args: { label: v.string() },
    retainMs: 0,
    handler: (ctx: M, { label }: { label: string }) => ctx.db.insert("runs", { label, at: ctx.now }),
  }),
  /** Records what the scheduler says of jobs job_gk0/job_gk1 and how many are pending (a batched job's view). */
  seeJobs: internalMutation({
    args: {},
    handler: (ctx: M) => {
      const st = (id: string) => (ctx.scheduler.get(id) as { state?: { kind: string } } | null)?.state?.kind ?? "none";
      const pending = (ctx.scheduler.list({ state: "pending" }) as unknown[]).length;
      return ctx.db.insert("runs", { label: `seen:job_gk0=${st("job_gk0")},job_gk1=${st("job_gk1")},pending=${pending}`, at: ctx.now });
    },
  }),
  schedule: mutation({
    args: { items: v.array(v.object({ fn: v.optional(v.string()), delayMs: v.number(), label: v.optional(v.string()), args: v.optional(v.any()) })) },
    handler: (ctx: M, { items }: { items: Array<{ fn?: string; delayMs: number; args?: unknown; label?: string }> }) => {
      for (const it of items) ctx.scheduler.runAfter(it.delayMs, (it.fn ?? "jobs:record") as any, (it.args ?? { label: it.label }) as any);
      return items.length;
    },
  }),
  /** Schedules `jobs:record` at an absolute time (may be in the past). */
  scheduleAt: mutation({
    args: { at: v.number(), label: v.string() },
    handler: (ctx: M, { at, label }: { at: number; label: string }) => ctx.scheduler.runAt(at, "jobs:record" as any, { label } as any),
  }),
  /** Schedules one job a minute out and returns its id. */
  later: mutation({
    args: { label: v.string() },
    handler: (ctx: M, { label }: { label: string }) => ctx.scheduler.runAfter(60_000, "jobs:record" as any, { label } as any),
  }),
  cancel: mutation({
    args: { id: v.string() },
    handler: (ctx: M, { id }: { id: string }) => ctx.scheduler.cancel(id),
  }),
  /** `ctx.scheduler.get` in a query (reactive) and `list` (PLAN §22 L7). */
  status: query({ args: { id: v.string() }, handler: (ctx: Q, { id }: { id: string }) => ctx.scheduler.get(id) }),
  listJobs: query({ args: { state: v.optional(v.string()) }, handler: (ctx: Q, a: { state?: string }) => ctx.scheduler.list(a.state ? { state: a.state as "pending" } : {}) }),
  /** Schedules, then reads its own job and cancels another in the same mutation. */
  scheduleAndRead: mutation({
    handler: (ctx: M) => {
      const id = ctx.scheduler.runAfter(60_000, "jobs:record" as any, { label: "own" } as any);
      return { id, own: ctx.scheduler.get(id) };
    },
  }),
  cancelAndRead: mutation({
    args: { id: v.string() },
    handler: (ctx: M, { id }: { id: string }) => {
      ctx.scheduler.cancel(id);
      return ctx.scheduler.get(id)?.state.kind ?? null;
    },
  }),
  flaky: internalMutation({
    args: { label: v.string(), failTimes: v.number() },
    handler: (ctx: M, { label, failTimes }: { label: string; failTimes: number }) => {
      const n = (probes.flaky.get(label) ?? 0) + 1;
      probes.flaky.set(label, n);
      if (n <= failTimes) throw new Error(`flaky attempt ${n}`);
      return ctx.db.insert("runs", { label, at: ctx.now });
    },
  }),
};

const auth = {
  whoami: query({ handler: (ctx: Q) => ctx.auth.getUserIdentity()?.subject ?? null }),
  /** Revocation-exact: the runtime re-checks the session (verify with { sensitive: true }). */
  transfer: mutation({ sensitive: true, args: { amount: v.number() }, handler: (ctx: M, { amount }: { amount: number }) => ({ who: ctx.auth.getUserIdentity()?.subject ?? null, amount }) }),
  wipe: action({ sensitive: true, handler: async (ctx: ActionCtx) => (await ctx.auth.getUserIdentity())?.subject ?? null }),
};

/** Profile sync target of the auth outbox (`internal.users.sync`). */
const users = {
  sync: internalMutation({
    args: { event: v.string(), user: v.unsafeAny(), key: v.string() },
    handler: (ctx: M, { event, user }: { event: string; user: { id: string } }) => {
      probes.syncCalls++;
      const label = `${event}:${user.id}`;
      probes.syncChanges?.(user);
      if (probes.syncFailures > 0) {
        probes.syncFailures--;
        throw new Error("sync down");
      }
      return ctx.db.insert("runs", { label, at: ctx.now });
    },
  }),
};

class Point {
  constructor(readonly x = 1) {}
}
const cycle = () => {
  const o: Record<string, unknown> = {};
  o.self = o;
  return o;
};
/** What `misc:answers` answers with, per `kind`. */
const answers: Record<string, (ctx: M) => unknown> = {
  plain: () => ({ a: [1, "two", null], n: 5n, b: new Uint8Array([1, 2]) }),
  instance: () => ({ at: new Point(), points: [new Point(2)] }),
  getter: () => ({ get rows(): never { throw new Error("no rows"); } }),
  // Good for the two reads of the encoding (its check, then the text): a later one, the RPC's, would throw.
  twice: () => {
    let reads = 0;
    return { get rows() { if (++reads > 2) throw new Error("read again"); return 7; } };
  },
  // Its read needs the mutation's ctx, which has ended when the answer is read.
  late: (ctx) => ({ get rows() { return ctx.db.query("messages").withIndex("by_channel", (q: any) => q.eq("channel", "x")).collect(); } }),
  function: () => ({ f: () => 1 }),
  symbol: () => Symbol("s"),
  /** A new number at each read. */
  counting: () => {
    let reads = 0;
    return { get n() { return ++reads; } };
  },
  huge: () => "x".repeat(MAX_ANSWER_BYTES),
  large: () => "x".repeat(MAX_ANSWER_BYTES - 2),
  // 3 bytes each: over the limit in bytes, well under it in characters.
  hugeWide: () => "€".repeat(MAX_ANSWER_BYTES / 3),
  cycle,
  hugeError: () => {
    throw new AppError("Refused", "m".repeat(9_000_000), { s: "x".repeat(9_000_000) });
  },
  nullError: () => {
    throw Object.create(null);
  },
  getterError: () => {
    throw Object.defineProperty(new Error("x"), "message", { get() { throw new Error("no message"); } });
  },
  errorData: () => {
    throw new AppError("Refused", "refused", { reason: 1, get rows(): never { throw new Error("no rows"); } });
  },
  errorInstance: () => {
    throw new AppError("Refused", "refused", { at: new Point() });
  },
};

const misc = {
  // Deliberately async: the engine must reject it and roll back.
  async: mutation((async (ctx: M) => {
    ctx.db.insert("messages", { channel: "async", body: "x" });
  }) as any),
  ping: internalMutation({ args: { n: v.optional(v.number()), fail: v.optional(v.boolean()) }, handler: () => null }),
  /** Stores a row, then answers (or fails) with something of `kind` that may not travel (#520). */
  answers: mutation({
    args: { channel: v.string(), kind: v.string() },
    handler: (ctx: M, { channel, kind }: { channel: string; kind: string }) => {
      ctx.db.insert("messages", { channel, body: kind });
      return answers[kind]!(ctx);
    },
  }),
  /** Writes nothing (rows-written bench: a barrier on the socket). */
  noop: mutation({ handler: () => null }),
  /** Writes nothing and answers with its argument (large effect-free outcomes). */
  echo: mutation({ args: { s: v.string() }, handler: (_ctx, { s }) => s }),
  /** `ctx.meta.getTransactionMetrics()` after a write, two reads and a scheduled job (transaction-metrics.test.ts). */
  metered: mutation({
    args: { channel: v.string(), body: v.string() },
    handler: (ctx: M, { channel, body }: { channel: string; body: string }) => {
      const id = ctx.db.insert("messages", { channel, body });
      ctx.db.get(id);
      const rows = ctx.db.query("messages").withIndex("by_channel", (q: any) => q.eq("channel", channel)).collect().length;
      ctx.scheduler.runAfter(60_000, "jobs:record" as any, { label: body } as any);
      return { rows, metrics: ctx.meta.getTransactionMetrics() };
    },
  }),
  /** Over 70% of a byte limit (`ember dev` warns, transaction-metrics.test.ts). */
  bigWrite: mutation({
    limits: { bytesWritten: 1000 },
    args: { channel: v.string() },
    handler: (ctx: M, { channel }: { channel: string }) => ctx.db.insert("messages", { channel, body: "w".repeat(800) }),
  }),
  bigRead: query({
    limits: { bytesRead: 1000 },
    args: { channel: v.string() },
    handler: (ctx: Q, { channel }: { channel: string }) => ctx.db.query("messages").withIndex("by_channel", (q: any) => q.eq("channel", channel)).collect().length,
  }),
  /** Writes a row and answers with its argument (a commit with large outcomes of its own). */
  echoWrite: mutation({
    args: { s: v.string() },
    handler: (ctx: M, { s }: { s: string }) => {
      ctx.db.insert("messages", { channel: "echo-write", body: "x" });
      return s;
    },
  }),
};

const typed = {
  /** Throws an application error after writing: nothing is committed. */
  quota: mutation({
    args: { channel: v.string() },
    errors: [appErrors.Quota],
    handler: (ctx, { channel }) => {
      ctx.db.insert("messages", { channel, body: "over" });
      return ctx.fail.Quota({ limit: 3, used: 4n });
    },
  }),
  count: query({ args: { channel: v.string() }, handler: (ctx: Q, { channel }: { channel: string }) => ctx.db.query("messages").withIndex("by_channel", (q: any) => q.eq("channel", channel)).collect().length }),
  /** ctx.auth.require() with nobody signed in: a system error. */
  me: query({ handler: (ctx: Q) => ctx.auth.require().subject }),
  /** An action rethrowing the mutation's application error. */
  viaAction: action({ args: { channel: v.string() }, handler: async (ctx: ActionCtx, { channel }: { channel: string }) => ctx.runMutation("typed:quota" as any, { channel } as any) }),
  /** An action throwing its own application error. */
  guarded: action({ handler: async () => { throw appErrors.NotSignedIn(); } }),
  /** ctx.fail in an action (declared errors). */
  failing: action({ errors: [appErrors.Quota], handler: async (ctx) => ctx.fail.Quota({ limit: 1, used: 2n }) }),
};

const actions = {
  ping: action({ args: { n: v.optional(v.number()), fail: v.optional(v.boolean()) }, handler: async () => null }),
  /** Exercises the whole ActionCtx. */
  combo: action({
    args: { channel: v.string(), other: v.optional(v.string()) },
    handler: async (ctx: ActionCtx, { channel, other }: { channel: string; other?: string }) => {
      const id = await ctx.runMutation("messages:send" as any, { channel, body: "from action" } as any);
      const list = (await ctx.runQuery("messages:list" as any, { channel } as any)) as unknown[];
      const secret = await ctx.runQuery("messages:secret" as any);
      const job = await ctx.scheduler.runAfter(60_000, "jobs:record" as any, { label: "later" } as any);
      const cancelled = await ctx.scheduler.cancel(job);
      const cancelledAgain = await ctx.scheduler.cancel(job);
      const who = (await ctx.auth.getUserIdentity())?.subject ?? null;
      const elsewhere = other ? ((await ctx.onShard(other).runQuery("messages:list" as any, { channel } as any)) as unknown[]).length : null;
      const nested = await ctx.runAction("actions:double" as any, { x: 21 } as any);
      return { id, n: list.length, secret, job, cancelled, cancelledAgain, who, elsewhere, nested, shard: ctx.shard };
    },
  }),
  /** `ctx.scheduler.get/list` from an action (one RPC each). */
  jobStatus: action({
    args: { id: v.string() },
    handler: async (ctx: ActionCtx, { id }: { id: string }) => ({ one: await ctx.scheduler.get(id), all: (await ctx.scheduler.list()).length }),
  }),
  double: internalAction({ args: { x: v.number() }, handler: async (_ctx: ActionCtx, { x }: { x: number }) => x * 2 }),
  /** Calls a function that does not exist: the error code propagates. */
  broken: action({ handler: async (ctx: ActionCtx) => ctx.runQuery("nope:nope" as any) }),
  /** Run as a scheduled action job. */
  record: internalAction({
    args: { label: v.string() },
    handler: async (ctx: ActionCtx, { label }: { label: string }) => ctx.runMutation("jobs:record" as any, { label } as any),
  }),
  /** An action job whose args hold an int64: records `label:n`. */
  recordBig: internalAction({
    args: { label: v.string(), n: v.int64() },
    handler: async (ctx: ActionCtx, { label, n }: { label: string; n: bigint }) => ctx.runMutation("jobs:record" as any, { label: `${label}:${n}` } as any),
  }),
  /** `actions:record` whose finished scheduled runs keep no `_jobs` row (`retainMs: 0`). */
  recordEphemeral: internalAction({
    args: { label: v.string() },
    retainMs: 0,
    handler: async (ctx: ActionCtx, { label }: { label: string }) => ctx.runMutation("jobs:record" as any, { label } as any),
  }),
  /** A scheduled action job leased for 1 s when handed to the queue. */
  leased: internalAction({
    args: { label: v.string() },
    leaseMs: 1000,
    handler: async (ctx: ActionCtx, { label }: { label: string }) => ctx.runMutation("jobs:record" as any, { label } as any),
  }),
  /** At most once, as in Convex: counts its runs in `probes.ran`, and throws after its effect when `fails`. */
  once: internalAction({
    args: { label: v.string(), fails: v.optional(v.boolean()) },
    atMostOnce: true,
    handler: async (_ctx: ActionCtx, { label, fails }: { label: string; fails?: boolean }) => {
      probes.ran.set(label, (probes.ran.get(label) ?? 0) + 1);
      probes.during.get(label)?.();
      if (fails) throw new Error("failed after its effect");
    },
  }),
  /** Counts its runs in `probes.ran` (no write: thousands of jobs stay cheap). */
  count: internalAction({
    args: { label: v.string() },
    handler: async (_ctx: ActionCtx, { label }: { label: string }) => void probes.ran.set(label, (probes.ran.get(label) ?? 0) + 1),
  }),
  /** `actions:count` leased for 1 s when handed to the queue. */
  countLeased: internalAction({
    args: { label: v.string() },
    leaseMs: 1000,
    handler: async (_ctx: ActionCtx, { label }: { label: string }) => void probes.ran.set(label, (probes.ran.get(label) ?? 0) + 1),
  }),
  /** `actions:record` after 2 s (default lease): a slow job of a batch. */
  slowRecord: internalAction({
    args: { label: v.string() },
    handler: async (ctx: ActionCtx, { label }: { label: string }) => {
      await new Promise((r) => setTimeout(r, 4500));
      return ctx.runMutation("jobs:record" as any, { label } as any);
    },
  }),
  /** Always runs in the shard's alarm, never through the queue. */
  local: internalAction({
    args: { label: v.string() },
    dispatch: "shard",
    handler: async (ctx: ActionCtx, { label }: { label: string }) => ctx.runMutation("jobs:record" as any, { label } as any),
  }),
  /** Fails `failTimes` times per label, then records it. */
  flaky: internalAction({
    args: { label: v.string(), failTimes: v.number() },
    handler: async (ctx: ActionCtx, { label, failTimes }: { label: string; failTimes: number }) => {
      const n = (probes.flaky.get(label) ?? 0) + 1;
      probes.flaky.set(label, n);
      if (n <= failTimes) throw new Error(`flaky action attempt ${n}`);
      return ctx.runMutation("jobs:record" as any, { label } as any);
    },
  }),
};

const files = {
  generate: mutation({
    args: { contentType: v.optional(v.string()), size: v.optional(v.number()), sha256: v.optional(v.string()), multipart: v.optional(v.boolean()) },
    handler: (ctx: M, args: any) => ctx.storage.generateUploadUrl(args),
  }),
  add: mutation({ args: { title: v.string(), file: v.file() }, handler: (ctx: M, a: any) => ctx.db.insert("photos", a) }),
  remove: mutation({ args: { id: v.id("photos") }, handler: (ctx: M, { id }: any) => ctx.db.delete(id) }),
  /** The permission check is the app's: here only titles not starting with "secret" get a URL. */
  url: query({
    args: { id: v.id("photos"), expiresIn: v.optional(v.number()) },
    handler: (ctx: Q, { id, expiresIn }: any) => {
      const p = ctx.db.get(id) as any;
      if (!p || p.title.startsWith("secret")) return null;
      return ctx.storage.getUrl(p.file, { expiresIn });
    },
  }),
  meta: query({ args: { id: v.string() }, handler: (ctx: Q, { id }: any) => ctx.storage.getMetadata(id) }),
  deleteFile: mutation({ args: { id: v.string() }, handler: (ctx: M, { id }: any) => ctx.storage.delete(id) }),
  deleteAndFail: mutation({
    args: { id: v.string() },
    handler: (ctx: M, { id }: any) => {
      ctx.storage.delete(id);
      throw new Error("not after all");
    },
  }),
  /** Each in a job of its own, due together, with one that writes a message behind each. */
  deleteLater: mutation({
    args: { ids: v.array(v.string()) },
    handler: (ctx: M, { ids }: any) => {
      for (const id of ids) {
        ctx.scheduler.runAfter(0, "files:deleteFile" as any, { id } as any);
        ctx.scheduler.runAfter(0, "messages:send" as any, { channel: "a", body: "later" } as any);
      }
    },
  }),
  /** The document goes with the file that it names. */
  removeBoth: mutation({ args: { id: v.id("photos") }, handler: (ctx: M, { id }: any) => (ctx.storage.delete((ctx.db.get(id) as any).file), ctx.db.delete(id)) }),
  /** `files:meta`, through a nested query, whose result others may share. */
  nestedMeta: query({ args: { id: v.string(), who: v.string() }, handler: (ctx: Q, { id }: any) => ctx.runQuery("files:meta" as any, { id } as any) }),
  nestedUrl: query({ args: { id: v.id("photos"), who: v.string() }, handler: (ctx: Q, { id }: any) => ctx.runQuery("files:url" as any, { id } as any) }),
  /** Each photo with its URL. */
  gallery: query({
    args: { expiresIn: v.optional(v.number()) },
    handler: (ctx: Q, { expiresIn }: any) => ctx.db.query("photos").collect().map((p: any) => ({ _id: p._id, _creationTime: p._creationTime, title: p.title, url: ctx.storage.getUrl(p.file, { expiresIn }) })),
  }),
  /** Whether there is a URL: it signs one, and gives none. */
  signs: query({ args: { id: v.id("photos") }, handler: (ctx: Q, { id }: any) => ctx.storage.getUrl((ctx.db.get(id) as any).file) !== null }),
  /** For who is signed in: a result of its own. */
  myUrl: query({ args: { id: v.id("photos") }, handler: (ctx: Q, { id }: any) => [ctx.auth.getUserIdentity()?.subject ?? null, ctx.storage.getUrl((ctx.db.get(id) as any).file)] }),
  rename: mutation({ args: { id: v.id("photos"), title: v.string() }, handler: (ctx: M, { id, title }: any) => ctx.db.patch(id, { title }) }),
  /** Access by time: who is named in `off` has none from the first time to the second. */
  trialUrl: query({
    args: { id: v.id("photos"), off: v.record(v.array(v.number())) },
    authorize: (ctx: any, { off }: any) => {
      const [from, to] = off[ctx.auth.require().subject] ?? [Infinity, Infinity];
      if (ctx.now >= from && ctx.now < to) throw new Error("the trial has ended");
    },
    handler: (ctx: any, { id }: any) => {
      const p = ctx.db.get(id);
      if (p.title.startsWith("none")) return null;
      // (A title that begins with "own" makes it a result of each caller's own.)
      return [p.title.startsWith("own") ? ctx.auth.getUserIdentity().subject : null, ctx.storage.getUrl(p.file)];
    },
  }),
  trialNested: query({ args: { id: v.id("photos"), off: v.record(v.array(v.number())) }, handler: (ctx: Q, args: any) => ctx.runQuery("files:trialUrl" as any, args) }),
  storedOf: mutation({ args: { sha: v.string() }, handler: (ctx: M, { sha }: any) => ctx.storage.stored(sha) }),
  store: action({ args: { text: v.string(), contentType: v.string() }, handler: async (ctx: ActionCtx, { text, contentType }: { text: string; contentType: string }) => ctx.storage.store(text, { contentType }) }),
  parts: action({
    args: { id: v.string(), reads: v.array(v.array(v.number())) },
    handler: async (ctx: ActionCtx, { id, reads }: { id: string; reads: number[][] }) => {
      const f = await ctx.storage.open(id);
      if (!f) return null;
      const { read, ...about } = f;
      const got: string[] = [];
      for (const [offset, length] of reads) got.push(await read(offset!, length!).then((b) => new TextDecoder().decode(b), (e: { code?: string }) => e.code ?? String(e)));
      return { about, got };
    },
  }),
  storeAndThumb: action({
    args: { text: v.string() },
    handler: async (ctx: ActionCtx, { text }: { text: string }) => {
      const id = await ctx.storage.store(text, { contentType: "image/png" });
      const again = await ctx.storage.store(new TextEncoder().encode(text), { contentType: "image/png" });
      const back = await ctx.storage.get(id);
      const body = back ? new TextDecoder().decode(await back.arrayBuffer()) : null;
      const blob = await (await ctx.storage.get(id))!.blob();
      const read = [await (await ctx.storage.get(id))!.text(), blob instanceof Blob, blob.type, blob.size, await blob.slice(3).text()];
      const typeless = (await (await ctx.storage.get(await ctx.storage.store("no type")))!.blob()).type;
      const thumb = await ctx.images.thumbnail(id, { width: 64 });
      const thumbMeta = await ctx.storage.getMetadata(thumb);
      const info = await ctx.images.info(id);
      const url = await ctx.storage.getUrl(id);
      return { id, again, body, read, typeless, thumb, thumbMeta, info, url };
    },
  }),
};

/** Rows-written bench (rows-written.test.ts). */
const wide = {
  add: mutation({ args: { a: v.string(), b: v.number(), c: v.string() }, handler: (ctx: M, a: any) => ctx.db.insert("wide", a) }),
  list: query({ args: { a: v.string() }, handler: (ctx: Q, { a }: { a: string }) => ctx.db.query("wide").withIndex("by_a", (q: any) => q.eq("a", a)).collect() }),
  /** Into `optSparse` or `optPlain`, with or without `k`. */
  addOpt: mutation({
    args: { sparse: v.boolean(), a: v.string(), k: v.optional(v.string()) },
    handler: (ctx: M, { sparse, ...doc }: { sparse: boolean; a: string; k?: string }) => ctx.db.insert(sparse ? "optSparse" : "optPlain", doc),
  }),
  /** Sets (or removes) `k` of a document of either table. */
  setOpt: mutation({ args: { id: v.string(), k: v.optional(v.string()) }, handler: (ctx: M, { id, k }: { id: any; k?: string }) => ctx.db.patch(id, { k }) }),
  /** Read-modify-write of one indexed field (`b`): the other two index entries stay as they are. */
  bump: mutation({
    args: { a: v.string() },
    handler: (ctx: M, { a }: { a: string }) => {
      const doc = ctx.db.query("wide").withIndex("by_a", (q: any) => q.eq("a", a)).unique() as any;
      ctx.db.patch(doc._id, { b: doc.b + 1 });
    },
  }),
};

/** Shared query results across identities (shared-cache.test.ts). */
const sharedErrors = defineErrors({ NotMember: { data: v.object({ room: v.string() }) } });
type Note = { _id: string; room: string; body: string; private?: boolean; owner?: string };
const notesOf = (ctx: Q, room: string): Note[] => ctx.db.query("notes").withIndex("by_room", (q: any) => q.eq("room", room)).collect() as Note[];
const memberCheck = (ctx: Q & { fail: any }, room: string) => {
  const me = ctx.auth.require().subject;
  if (!ctx.db.query("members").withIndex("by_room_user", (q: any) => q.eq("room", room).eq("user", me)).first()) ctx.fail.NotMember({ room });
};
const shared = {
  /** Never reads the identity: one result for everyone. */
  list: query({ args: { room: v.string() }, handler: (ctx: Q, { room }: { room: string }) => notesOf(ctx, room) }),
  /** Reads the identity only when the room has a private note (a data-dependent branch): each one's own notes. */
  branch: query({
    args: { room: v.string() },
    handler: (ctx: Q, { room }: { room: string }) => {
      const notes = notesOf(ctx, room);
      if (!notes.some((n) => n.private)) return notes;
      const me = ctx.auth.getUserIdentity()?.subject ?? null;
      return notes.filter((n) => !n.private || n.owner === me);
    },
  }),
  /** Members only (`authorize`), the notes shared by every member. */
  gated: query({
    args: { room: v.string() },
    errors: [sharedErrors.NotMember],
    authorize: (ctx: any, { room }: { room: string }) => memberCheck(ctx, room),
    handler: (ctx: any, { room }: { room: string }) => notesOf(ctx, room),
  }),
  /**
   * Members only, over the data-dependent handler (what a middleware reading `ctx.auth` gives an authorized query): a
   * private note splits it while a gate may reopen.
   */
  gatedBranch: query({
    args: { room: v.string() },
    errors: [sharedErrors.NotMember],
    authorize: (ctx: any, { room }: { room: string }) => memberCheck(ctx, room),
    handler: (ctx: any, { room }: { room: string }) => {
      const notes = notesOf(ctx, room);
      if (!notes.some((n) => n.private)) return notes;
      const me = (ctx.auth.getUserIdentity()?.subject as string | undefined) ?? null;
      return notes.filter((n) => !n.private || n.owner === me);
    },
  }),
  /** The same check inside the handler: correct, one result per identity. */
  inline: query({
    args: { room: v.string() },
    errors: [sharedErrors.NotMember],
    handler: (ctx: any, { room }: { room: string }) => {
      memberCheck(ctx, room);
      return notesOf(ctx, room);
    },
  }),
  /** Fails for room "bad" without reading the identity (one error for everyone). */
  failing: query({
    args: { room: v.string() },
    handler: (ctx: Q, { room }: { room: string }) => {
      const notes = notesOf(ctx, room);
      if (notes.some((n) => n.body === "boom")) throw new Error("boom note");
      return notes.length;
    },
  }),
  /** Per user, over the shared list (`ctx.runQuery`): one run of the list per commit for every user. */
  feed: query({
    args: { room: v.string() },
    handler: (ctx: Q, { room }: { room: string }) => {
      const me = ctx.auth.getUserIdentity()?.subject ?? null;
      const notes = (ctx as any).runQuery("shared:list", { room }) as Note[];
      return notes.map((n) => ({ ...n, mine: n.owner === me }));
    },
  }),
  /** The same, changing the nested result in place: another user's copy must never see it. */
  feedMutating: query({
    args: { room: v.string() },
    handler: (ctx: Q, { room }: { room: string }) => {
      const me = ctx.auth.getUserIdentity()?.subject ?? "anon";
      const notes = (ctx as any).runQuery("shared:list", { room }) as Array<Note & { seenBy?: string }>;
      for (const n of notes) n.seenBy = me;
      notes.reverse();
      return notes;
    },
  }),
  /** Over a gated query: its `authorize` runs per caller (non-members fail), its handler is shared. */
  feedGated: query({
    args: { room: v.string() },
    handler: (ctx: Q, { room }: { room: string }) => {
      const me = ctx.auth.getUserIdentity()?.subject ?? null;
      return ((ctx as any).runQuery("shared:gated", { room }) as Note[]).map((n) => ({ ...n, mine: n.owner === me }));
    },
  }),
  /** Over the data-dependent one: when it reads the identity, nothing is reused. */
  feedBranch: query({
    args: { room: v.string() },
    handler: (ctx: Q, { room }: { room: string }) => {
      ctx.auth.getUserIdentity();
      return (ctx as any).runQuery("shared:branch", { room }) as Note[];
    },
  }),
  put: mutation({
    args: { room: v.string(), body: v.string(), private: v.optional(v.boolean()), owner: v.optional(v.string()) },
    handler: (ctx: M, a: any) => ctx.db.insert("notes", a),
  }),
  setPrivate: mutation({ args: { id: v.string(), private: v.boolean() }, handler: (ctx: M, a: any) => ctx.db.patch(a.id, { private: a.private }) }),
  remove: mutation({ args: { id: v.string() }, handler: (ctx: M, a: any) => ctx.db.delete(a.id) }),
  join: mutation({ args: { room: v.string(), user: v.string() }, handler: (ctx: M, a: any) => ctx.db.insert("members", a) }),
  /** One commit that admits `user` and adds a private note of `owner`. */
  joinWithPrivate: mutation({
    args: { room: v.string(), user: v.string(), owner: v.string() },
    handler: (ctx: M, a: any) => {
      ctx.db.insert("members", { room: a.room, user: a.user });
      ctx.db.insert("notes", { room: a.room, body: "secret", private: true, owner: a.owner });
    },
  }),
  leave: mutation({
    args: { room: v.string(), user: v.string() },
    handler: (ctx: M, a: any) => {
      const m = ctx.db.query("members").withIndex("by_room_user", (q: any) => q.eq("room", a.room).eq("user", a.user)).first();
      if (m) ctx.db.delete(m._id);
    },
  }),
};

const tallies = {
  add: mutation({ args: { key: v.string(), fail: v.optional(v.boolean()) }, handler: (ctx: M, a: { key: string; fail?: boolean }) => ctx.db.insert("tallied", a) }),
  addLater: mutation({ args: { key: v.string() }, handler: (ctx: M, { key }: { key: string }) => ctx.scheduler.runAfter(0, "tallies:add" as any, { key } as any) }),
  addAll: mutation({ args: { keys: v.array(v.string()) }, handler: (ctx: M, { keys }: { keys: string[] }) => { for (const key of keys) ctx.db.insert("tallied", { key }); } }),
  addFromAction: action({ args: { key: v.string() }, handler: async (ctx: ActionCtx, { key }: { key: string }) => ctx.runMutation("tallies:add" as any, { key } as any) }),
  get: query({ args: { key: v.string() }, handler: (ctx: Q, { key }: { key: string }) => ctx.db.query("tally").withIndex("by_key", (q: any) => q.eq("key", key)).unique()?.ops ?? [] }),
};

/**
 * Keys that start with "txn:" also join a state of their transaction (`defineTxnState`), whose flush writes them once, as
 * the ops of `txn-log`: several of one mutation are one row write. "txn:bad" makes the flush throw.
 */
const talliedKeys = defineTxnState("talliedKeys", {
  create: () => [] as string[],
  flush: (ctx, keys) => {
    const row = ctx.db.query("tally").withIndex("by_key", (q: any) => q.eq("key", "txn-log")).unique();
    if (row) ctx.db.patch(row._id, { ops: [...row.ops, keys.join()] });
    else ctx.db.insert("tally", { key: "txn-log", ops: [keys.join()] });
    if (keys.includes("txn:bad")) throw new Error("flush refused");
  },
});

/** `ember/triggers.ts` of the test app: `tally.ops` lists every write of `tallied` rows with that key. */
export const appTriggers = defineTriggers({
  tallied: (ctx, change) => {
    const doc = (change.newDoc ?? change.oldDoc) as { key: string; fail?: boolean };
    if (change.newDoc && doc.fail) throw new Error("trigger refused");
    if (doc.key.startsWith("txn:")) ctx.txn.get(talliedKeys).push(doc.key);
    const row = ctx.db.query("tally").withIndex("by_key", (q: any) => q.eq("key", doc.key)).unique();
    if (row) ctx.db.patch(row._id, { ops: [...row.ops, change.operation] });
    else ctx.db.insert("tally", { key: doc.key, ops: [change.operation] });
  },
});


/** `shard: { org: fromAuth("org") }` (shard-claim.test.ts): the org comes from the caller's `org` claim. */
const byOrg = { org: fromAuth("org") } as const;
const tenantNotes = (ctx: Q) => notesOf(ctx, "tenant").map((n) => n.body);
const tenant = {
  /** Never reads the identity: shared by every caller whose claim is this shard's. */
  list: query({ shard: byOrg, handler: (ctx: Q) => tenantNotes(ctx) }),
  add: mutation({
    shard: byOrg,
    args: { body: v.string(), later: v.optional(v.boolean()) },
    handler: (ctx: any, { body, later }: { body: string; later?: boolean }) => {
      ctx.db.insert("notes", { room: "tenant", body });
      // Jobs run as the system, on this shard: no identity, no claim to check.
      if (later) {
        ctx.scheduler.runAfter(0, "tenant:addLater", { body: `${body} (job)` });
        ctx.scheduler.runAfter(0, "tenant:actLater", { body: `${body} (action job)` });
      }
      return ctx.runQuery("tenant:list" as any, {}).length;
    },
  }),
  addLater: internalMutation({ shard: byOrg, args: { body: v.string() }, handler: (ctx: any, { body }: { body: string }) => void ctx.db.insert("notes", { room: "tenant", body }) }),
  actLater: internalAction({
    shard: byOrg,
    dispatch: "shard",
    args: { body: v.string() },
    handler: async (ctx: ActionCtx, { body }: { body: string }) => {
      await ctx.runMutation("tenant:addLater" as any, { body });
    },
  }),
  /** Where it ran, and what its own `ctx.runQuery` (same shard, same caller) read there. */
  where: action({
    shard: byOrg,
    handler: async (ctx: ActionCtx): Promise<{ shard: string; notes: number }> => ({ shard: ctx.shard, notes: ((await ctx.runQuery("tenant:list" as any)) as string[]).length }),
  }),
};

/** Queries declared with `cache` (anonymous `GET /api/query/<fn>` is edge-cached). */
const byChannel = (ctx: Q, channel: string) => ctx.db.query("messages").withIndex("by_channel", (q: any) => q.eq("channel", channel)).collect().map((m: { body: string }) => m.body);
const cached = {
  list: query({ args: { channel: v.string() }, cache: { maxAge: 60 }, handler: (ctx: Q, { channel }: { channel: string }) => byChannel(ctx, channel) }),
  /** Fresh for 1 s, then served stale for 60 s while it is refreshed. */
  swr: query({ args: { channel: v.string() }, cache: { maxAge: 1, swr: 60 }, handler: (ctx: Q, { channel }: { channel: string }) => byChannel(ctx, channel) }),
  /** For longer than its URL lives. */
  url: query({ args: { id: v.id("photos"), expiresIn: v.optional(v.number()) }, cache: { maxAge: 7200, swr: 86_400 }, handler: (ctx: Q, { id, expiresIn }: any) => ctx.storage.getUrl((ctx.db.get(id) as any).file, { expiresIn }) }),
  /** Per signed-in user: anonymous and signed-in answers differ. */
  who: query({ cache: { maxAge: 60 }, handler: (ctx: Q) => ctx.auth.getUserIdentity()?.subject ?? "anonymous" }),
  /** Fails for anonymous callers: an error is never stored. */
  members: query({ cache: { maxAge: 60 }, handler: (ctx: Q) => ctx.auth.require().subject }),
  /** Routed by its argument (`room:<room>`). */
  room: query({ args: { room: v.string() }, shard: { room: "room" }, cache: { maxAge: 60 }, handler: (ctx: Q, { room }: { room: string }) => byChannel(ctx, room) }),
  /** The keys of a record argument, `__proto__` included (a key of the args the cache key must keep). */
  keys: query({ args: { data: v.record(v.string()) }, cache: { maxAge: 60 }, handler: (_ctx: Q, { data }: { data: Record<string, string> }) => Object.keys(data) }),
};

/**
 * One `fromAuth` kind per claim (revoke-derived.test.ts, catalog §7.2 W22): `inbox` from the user row's `email`,
 * `persona` from its `name`, `plan` from a custom claim (only a token carries it) and `sess` from `sid` (per session).
 */
const claimed = {
  inbox: query({ shard: { inbox: fromAuth("email") }, handler: () => "inbox" }),
  persona: query({ shard: { persona: fromAuth("name") }, handler: () => "persona" }),
  plan: query({ shard: { plan: fromAuth("plan") }, handler: () => "plan" }),
  sess: query({ shard: { sess: fromAuth("sid") }, handler: () => "sess" }),
};

export const functionsV1 = { messages, runs, secrets, jobs, auth, misc, actions, users, files, wide, typed, shared, tallies, tenant, cached, claimed };

export const functionsV2 = {
  ...functionsV1,
  messages: {
    ...messages,
    byPriority: query({
      args: { min: v.number() },
      handler: (ctx: Q, { min }: { min: number }) =>
        ctx.db
          .query("messages")
          .withIndex("by_priority", (q: any) => q.gte("priority", min))
          .collect()
          .map((m: { body: string }) => m.body),
    }),
    setPriority: mutation({
      args: { id: v.id("messages"), priority: v.number() },
      handler: (ctx: M, { id, priority }: { id: string; priority: number }) => ctx.db.patch(id as any, { priority } as any),
    }),
  },
};
