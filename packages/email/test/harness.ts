// Shared test harness: the email component on the real engine (node:sqlite) with a fake transport and a job queue.
import {
  anyComponents,
  checkAccess,
  composeApp,
  createEngine,
  createFunctionHandle,
  defineApp,
  FileStore,
  proxySigner,
  defineSchema,
  defineTable,
  internalActionGeneric,
  internalMutationGeneric,
  internalQueryGeneric,
  mutationGeneric,
  queryGeneric,
  resolveReference,
  splitFunctionName,
  v,
  type Job,
  type ScheduledFunction,
} from "@freecorps/ember-server";
import { createNodeSqliteDriver } from "@freecorps/ember-server/testing";
import { afterEach } from "vitest";
import { Email, email, setEmailTransport, TransportError, type OutboundMessage } from "../src/index.ts";

export const mail = new Email(anyComponents.email);
export const schema = defineSchema({ tables: { users: defineTable({ email: v.string() }), seen: defineTable({ kind: v.string(), data: v.any() }) } });

// `sealed`: what the event carries for a zero-access message; a hook whose args do not declare it is refused for
// sealed mail ("Unexpected field"), and the component only logs that.
export const inboundArgs = { threadId: v.string(), messageId: v.string(), mailbox: v.string(), number: v.number(), newThread: v.boolean(), status: v.string(), from: v.any(), subject: v.string(), snippet: v.string(), autoSubmitted: v.boolean(), sealed: v.optional(v.boolean()) };
export const fns = {
  app: {
    signup: mutationGeneric({
      args: { email: v.string(), fail: v.optional(v.boolean()), key: v.optional(v.string()), sendAt: v.optional(v.number()) },
      handler: (ctx: any, a: any) => {
        ctx.db.insert("users", { email: a.email });
        const r = mail.send(ctx, {
          from: "Acme <hello@acme.test>",
          to: a.email,
          subject: "Welcome",
          html: "<p>Hi</p>",
          ...(a.key ? { idempotencyKey: a.key } : {}),
          ...(a.sendAt ? { sendAt: a.sendAt } : {}),
          headers: { "X-Campaign": "welcome" },
        });
        if (a.fail) throw new Error("rollback");
        return r;
      },
    }),
    users: queryGeneric({ args: {}, handler: (ctx: any) => ctx.db.query("users").collect().length }),
    upload: mutationGeneric({ args: { contentType: v.string(), size: v.number() }, handler: (ctx: any, a: any) => ctx.storage.generateUploadUrl(a) }),
    seen: queryGeneric({ args: { kind: v.string() }, handler: (ctx: any, a: any) => ctx.db.query("seen").collect().filter((r: any) => r.kind === a.kind).map((r: any) => r.data) }),
    onInbound: internalMutationGeneric({ args: { event: v.optional(v.any()) }, handler: () => null }),
  },
  // The component calls these through function handles (config.hooks), in the same transaction.
  hooks: {
    inbound: internalMutationGeneric({
      args: inboundArgs,
      handler: (ctx: any, a: any) => ctx.db.insert("seen", { kind: "inbound", data: a }),
    }),
    boom: internalMutationGeneric({
      args: inboundArgs,
      handler: (ctx: any) => {
        ctx.db.insert("seen", { kind: "boom", data: 1 });
        probe.boom++;
        throw new Error("app bug");
      },
    }),
    // config.zeroAccess.key (e2ee.test.ts): the mailbox's scope public key, or null.
    zeroKey: queryGeneric({ args: { mailbox: v.string() }, handler: (_ctx: any, a: any) => (probe.zeroKey ? probe.zeroKey(a.mailbox) : null) }),
    // hooks.onScreen: what `probe.screen` answers (a test sets it), and what it was given in `probe.screened`.
    screen: internalActionGeneric({
      args: { message: v.any() },
      handler: async (_ctx: any, a: any) => {
        probe.screened.push(a.message);
        return probe.screen(a.message);
      },
    }),
    // hooks.onRoute: what `probe.route` answers, and what it was given in `probe.routed`.
    route: internalQueryGeneric({
      args: { to: v.string(), mailbox: v.string() },
      handler: (_ctx: any, a: any) => {
        probe.routed.push(a);
        return probe.route(a);
      },
    }),
    event: internalMutationGeneric({
      args: { emailId: v.string(), project: v.string(), type: v.string(), status: v.string(), recipient: v.union(v.string(), v.null()), tags: v.any() },
      handler: (ctx: any, a: any) => ctx.db.insert("seen", { kind: "event", data: a }),
    }),
  },
};

export function harness(config: Record<string, unknown> = {}) {
  let now = 1_800_000_000_000;
  const app = defineApp().use(email, {
    config: {
      rateLimit: { rate: 3, period: 60_000 },
      hooks: { onInbound: createFunctionHandle("hooks:inbound"), onEvent: createFunctionHandle("hooks:event") },
      ...config,
    } as any,
  });
  const composed = composeApp({ schema, functions: fns, app });
  const driver = createNodeSqliteDriver();
  const storage = { shard: () => "global:main", signer: proxySigner({ secret: "s3cr3t", baseUrl: "https://mail.test" }) };
  // `ctx.scheduler.get`/`list` see the jobs still queued here as pending (run or cancelled ones are unknown).
  const pendingJob = (j: Job): ScheduledFunction => ({ id: j.id, _creationTime: now, name: j.fn, args: j.args, scheduledTime: j.runAt, state: { kind: "pending" }, attempts: 0 });
  const scheduledFunctions = {
    get: (id: string) => {
      const j = jobs.find((x) => x.id === id);
      return j ? pendingJob(j) : null;
    },
    list: (o: { state?: ScheduledFunction["state"]["kind"]; limit: number }) => (o.state && o.state !== "pending" ? [] : jobs.slice(0, o.limit).map(pendingJob)),
  };
  const engine = createEngine({ schema: composed.schema, functions: composed.functions, driver, now: () => now, storage, scheduledFunctions });
  const files = FileStore.ofDriver(driver, { shard: () => "global:main" });
  /** A file stored in this shard (uploaded and confirmed). */
  const storeFile = (contentType: string, size: number) => {
    const t = engine.runMutation("app:upload", { contentType, size }).value as { storageId: string };
    files.markReady(t.storageId, { size, etag: "e" }, now);
    return t.storageId;
  };
  engine.migrate();
  const all = new Map(Object.entries(composed.functions));
  let jobs: Job[] = [];
  /** What the calls used (engine usage), the calls by name and the jobs scheduled by function. */
  const counters = { rowsRead: 0, rowsWritten: 0, calls: {} as Record<string, number>, scheduled: {} as Record<string, number> };
  const mutate = (name: string, args: unknown) => {
    counters.calls[name] = (counters.calls[name] ?? 0) + 1;
    const r = engine.runMutation(name, args);
    counters.rowsRead += r.usage?.rowsRead ?? 0;
    counters.rowsWritten += r.usage?.rowsWritten ?? 0;
    for (const j of r.scheduled) counters.scheduled[j.fn] = (counters.scheduled[j.fn] ?? 0) + 1;
    jobs.push(...r.scheduled);
    if (r.cancelled?.length) jobs = jobs.filter((j) => !r.cancelled.includes(j.id));
    return r.value as any;
  };
  const query = (name: string, args: unknown = {}, asGiven?: true) => {
    counters.calls[name] = (counters.calls[name] ?? 0) + 1;
    const r = engine.runQuery(name, args, undefined, asGiven ? { asGiven } : undefined);
    counters.rowsRead += r.usage?.rowsRead ?? 0;
    return r.value as any;
  };
  const ctxFor = (name: string): any => {
    const path = splitFunctionName(name).path;
    const res = (ref: unknown) => {
      const r = resolveReference(path, ref as any);
      checkAccess(all as any, r);
      return r.name;
    };
    return {
      runQuery: async (ref: unknown, a?: unknown, o?: { asGiven?: true }) => query(res(ref), a ?? {}, path.length ? o?.asGiven : undefined),
      runMutation: async (ref: unknown, a?: unknown) => mutate(res(ref), a ?? {}),
      runAction: async (ref: unknown, a?: unknown) => runAction(res(ref), a ?? {}),
      scheduler: { runAfter: async (ms: number, ref: unknown, a?: unknown) => jobs.push({ id: `j${jobs.length}`, fn: res(ref), args: a ?? {}, runAt: now + ms, kind: "action" }) },
      storage: { get: async () => null, store: async () => "x" },
      env: {},
      now,
      ...(path.length ? { component: { name: path.join("/"), config: composed.configs.get(path.join("/")) } } : {}),
    };
  };
  const runAction = async (name: string, args: unknown) => (all.get(name) as any).handler(ctxFor(name), args);
  /** Runs an action with parts of its ctx replaced (e.g. `storage`, `env`). */
  const runActionWith = async (name: string, args: unknown, over: Record<string, unknown>) => (all.get(name) as any).handler({ ...ctxFor(name), ...over }, args);
  const tick = async () => {
    for (;;) {
      const due = jobs.filter((j) => j.runAt <= now).sort((a, b) => a.runAt - b.runAt)[0];
      if (!due) return;
      jobs = jobs.filter((j) => j !== due);
      if (due.kind === "mutation") mutate(due.fn, due.args);
      else await runAction(due.fn, due.args);
    }
  };
  const get = (id: string) => query("@email/lib:get", { id });
  const resetCounters = () => Object.assign(counters, { rowsRead: 0, rowsWritten: 0, calls: {}, scheduled: {} });
  return { engine, driver, counters, resetCounters, mutate, query, tick, get, jobs: () => jobs, advance: (ms: number) => (now += ms), now: () => now, runAction, runActionWith, storeFile, ctxFor };
}

/** A transport that records messages; `script` decides each call's outcome. */
export function fakeTransport(script: (m: OutboundMessage, n: number) => string | Error = () => "") {
  const sent: OutboundMessage[] = [];
  setEmailTransport(() => ({
    async send(m) {
      const r = script(m, sent.length);
      sent.push(m);
      if (r instanceof Error) throw r;
      return { messageId: r || `mid-${sent.length}` };
    },
  }));
  return sent;
}
afterEach(() => setEmailTransport(null));
export const probe: { boom: number; screen: (m: any) => unknown; screened: any[]; route: (a: { to: string; mailbox: string }) => unknown; routed: any[]; zeroKey?: (mailbox: string) => unknown } = { boom: 0, screen: () => null, screened: [], route: () => null, routed: [] };

export const event = (type: string, messageId: string, extra: Record<string, unknown> = {}, eventId = `${type}-${messageId}`) => ({
  eventId,
  type,
  messageId,
  recipient: "ana@user.test",
  sender: "hello@acme.test",
  terminal: type !== "deferred",
  at: 1,
  raw: {},
  ...extra,
});

export const inbound = (o: Partial<Record<string, any>> = {}) => ({
  mailbox: "support",
  envelopeFrom: "ana@user.test",
  messageId: `m-${Math.random()}@user.test`,
  references: [],
  from: { email: "ana@user.test", name: "Ana" },
  to: [{ email: "support@acme.test" }],
  cc: [],
  subject: "Order 42 is late",
  text: "Where is my order?",
  truncated: false,
  attachments: [],
  droppedAttachments: 0,
  auth: { spf: "pass", dkim: "pass", dmarc: "pass" },
  autoSubmitted: false,
  ...o,
});

export function inboxHarness(config: Record<string, unknown> = {}) {
  const h = harness(config);
  const sent = fakeTransport();
  h.mutate("@email/lib:upsertMailbox", {
    name: "support",
    address: "Support@Acme.test",
    displayName: "Acme Support",
    autoReply: { subject: "Re: {{subject}} [#{{number}}]", text: "Hi {{name}}, we got your message (#{{number}})." },
  });
  h.mutate("@email/lib:upsertMailbox", { name: "privacy", address: "privacy@acme.test" });
  return { ...h, sent, ingest: (o: Partial<Record<string, any>> = {}) => h.mutate("@email/lib:ingest", { message: inbound(o) }) };
}
