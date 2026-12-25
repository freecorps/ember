/**
 * A component installed in the workerd test app (PLAN §12): tables, a scheduled job, an action, an HTTP route,
 * a callback through a function handle.
 */
import {
  componentBuilders,
  createFunctionHandle,
  defineApp,
  defineComponent,
  defineSchema,
  defineTable,
  httpActionGeneric,
  httpRouter,
  defineErrors,
  internalMutationGeneric,
  internalActionGeneric,
  mutationGeneric,
  queryGeneric,
  anyComponents as components,
  actionGeneric,
  makeFunctionReference,
  syncValue,
  v,
  type AppDefinition,
  type ChannelsConfig,
  type DashboardSpecInput,
} from "@freecorps/ember-server";
import { MINUTE, rateLimit, RateLimiter } from "@freecorps/ember-rate-limit";
import { WorkflowManager, workflows, type WorkflowStep } from "@freecorps/ember-workflows";

const schema = defineSchema({
  tables: {
    tallies: defineTable({ key: v.string(), n: v.number() }).index("by_key", ["key"]),
  },
});
const c = componentBuilders<typeof schema, { label: string }>();

const bump = (ctx: any, key: string, by: number) => {
  const row = ctx.db.query("tallies").withIndex("by_key", (q: any) => q.eq("key", key)).unique();
  if (row) ctx.db.patch(row._id, { n: row.n + by });
  else ctx.db.insert("tallies", { key, n: by });
  return (row?.n ?? 0) + by;
};

const hooks = {
  hit: c.httpAction(async (ctx, request) => {
    const key = new URL(request.url).searchParams.get("key") ?? "http";
    const n = await ctx.runMutation("lib:bump" as any, { key, by: 1 });
    return Response.json({ n, label: ctx.component.config.label, shard: ctx.shard });
  }),
};

const tallyLib = {
      bump: c.mutation({ args: { key: v.string(), by: v.number() }, handler: (ctx, a) => bump(ctx, a.key, a.by) }),
      get: c.query({ args: { key: v.string() }, handler: (ctx, { key }) => ctx.db.query("tallies").withIndex("by_key", (q) => q.eq("key", key)).unique()?.n ?? 0 }),
      /** Schedules its own internal mutation (relative name), and optionally an app callback (handle). */
      bumpLater: c.mutation({
        args: { key: v.string(), delayMs: v.number(), notify: v.optional(v.string()) },
        handler: (ctx, a) => {
          ctx.scheduler.runAfter(a.delayMs, "lib:applyLater", { key: a.key, notify: a.notify });
          return null;
        },
      }),
      applyLater: c.internalMutation({
        args: { key: v.string(), notify: v.optional(v.string()) },
        handler: (ctx, a) => {
          const n = bump(ctx, a.key, 1);
          if (a.notify) ctx.runMutation(a.notify as any, { key: a.key, n });
          return n;
        },
      }),
      /** An action in the component scope: its runMutation resolves inside the component. */
      /** A routable token of this component's own (#248): the app's `verify` refuses it. */
      mint: c.mutation({ args: {}, handler: (ctx) => ctx.tokens.mint({ purpose: "invite", ttlMs: 60_000 }) }),
      bumpTwice: c.action({
        args: { key: v.string() },
        handler: async (ctx, { key }) => {
          await ctx.runMutation("lib:bump" as any, { key, by: 1 });
          return (await ctx.runMutation("lib:bump" as any, { key, by: 1 })) as number;
        },
      }),
      /** Tries to reach an app function by name from the component: must not resolve. */
      reachApp: c.action({ args: {}, handler: async (ctx) => ctx.runQuery("components:count" as any, { key: "x" }) }),
      label: c.query({ args: {}, handler: (ctx) => ctx.component.config.label }),
      /** Dashboard screens (dashboards.test.ts): every tally, and a reset. */
      list: c.query({ args: { min: v.optional(v.number()) }, handler: (ctx, { min }) => ctx.db.query("tallies").collect().filter((t) => t.n >= (min ?? 0)) }),
      reset: c.mutation({ args: { key: v.string() }, handler: (ctx, { key }) => {
        const row = ctx.db.query("tallies").withIndex("by_key", (q) => q.eq("key", key)).unique();
        if (row) ctx.db.delete(row._id);
        return !!row;
      } }),
};

export const tally = defineComponent({
  name: "tally",
  schema,
  config: v.object({ label: v.string() }),
  functions: { lib: tallyLib, hooks },
  dashboard: {
    label: "Tallies",
    icon: "gauge",
    tabs: [
      {
        id: "all",
        label: "All",
        blocks: [
          { kind: "stats", id: "dash", query: tallyLib.get, args: { key: "dash" }, items: [{ label: "dash", path: "", format: "number" }] },
          { kind: "table", id: "tallies", query: tallyLib.list, columns: [{ label: "Key", path: "key" }, { label: "Count", path: "n", format: "number" }], rowActions: [{ id: "reset", label: "Reset", fn: tallyLib.reset, fromRow: { key: "key" }, destructive: true }] },
          { kind: "actions", actions: [{ id: "bump", label: "Bump", fn: tallyLib.bump, args: { by: 1 } }, { id: "twice", label: "Bump twice", fn: tallyLib.bumpTwice }] },
        ],
      },
      // An embed block (dashboards.test.ts): the page is a GET route of the component's own router.
      // `big` streams past the 1 MiB limit with no content-length; the app serves a route at `shadowed`'s mounted path.
      {
        id: "lab",
        label: "Lab",
        blocks: [
          { kind: "embed", id: "page", route: "/dashboard/page", functions: [tallyLib.get, tallyLib.bump] },
          { kind: "embed", id: "big", route: "/dashboard/big" },
          { kind: "embed", id: "shadowed", route: "/dashboard/shadowed" },
          { kind: "embed", id: "empty", route: "/dashboard/empty" },
          { kind: "embed", id: "partial", route: "/dashboard/partial" },
          { kind: "embed", id: "own", route: "/dashboard/own" },
          { kind: "embed", id: "files", route: "/dashboard/files/page" },
        ],
      },
    ],
  },
  http: httpRouter()
    .route({ path: "/hit", method: "POST", handler: hooks.hit, shard: (r) => new URL(r.url).searchParams.get("shard") ?? "global:main" })
    .route({ path: "/dashboard/page", method: "GET", handler: c.httpAction(async (_ctx, request) => new Response(`<!doctype html><p>tally page ${request.headers.get("authorization") ?? "anonymous"}</p>`, { headers: { "content-type": "text/html; charset=utf-8", "set-cookie": "a=b" } })) })
    .route({
      path: "/dashboard/big",
      method: "GET",
      handler: c.httpAction(async () => {
        const chunk = new TextEncoder().encode("x".repeat(64 * 1024));
        let n = 0;
        return new Response(new ReadableStream<Uint8Array>({ pull: (s) => (++n > 17 ? s.close() : s.enqueue(chunk)) }), { headers: { "content-type": "text/html" } });
      }),
    })
    .route({ path: "/dashboard/empty", method: "GET", handler: c.httpAction(async () => new Response(null, { status: 204 })) })
    .route({ path: "/dashboard/partial", method: "GET", handler: c.httpAction(async () => new Response("<p>partial</p>", { headers: { "content-type": "text/html", "content-security-policy": "default-src 'none'" } })) })
    .route({ path: "/dashboard/own", method: "GET", handler: c.httpAction(async () => new Response("<p>own</p>", { headers: { "content-type": "text/html", "content-security-policy": "sandbox allow-scripts; Frame-Ancestors https://dash.example" } })) })
    .route({ pathPrefix: "/dashboard/files/", method: "GET", handler: c.httpAction(async () => new Response("<p>file</p>", { headers: { "content-type": "text/html" } })) })
    .route({ path: "/dashboard/shadowed", method: "GET", handler: c.httpAction(async () => new Response("<p>tally's own page</p>", { headers: { "content-type": "text/html" } })) }),
});

// ------------------------------------------------------------------ hooks: crons, own queue, email()

const hookSchema = defineSchema({
  tables: {
    received: defineTable({ kind: v.string(), key: v.string(), data: v.any() }).index("by_kind", ["kind"]),
  },
});
const h = componentBuilders<typeof hookSchema, { domain: string; shard: string }>();

/** Synchronous code that an action reaches (`syncValue`, sync-value.test.ts), and an app that ignores its error. */
export const swallowed = (ctx: { runQuery: (...a: any[]) => unknown }) => {
  try {
    syncValue(ctx.runQuery("lib:list", { kind: "queue" }));
  } catch {}
};

/** A helper made synchronous for queries, whose caller ignores its error (sync-value.test.ts). */
const gate = (ctx: { auth: { getUserIdentity(): unknown } }) => {
  try {
    if (!syncValue(ctx.auth.getUserIdentity())) return "denied";
  } catch {}
  return "secret";
};

/** The same over a Promise that no `ctx` made, and each way an app's own code goes on after its error. */
const remote = async (allowed: boolean) => (await new Promise((r) => setTimeout(r, 1)), allowed);
const allowed = () => syncValue(remote(false));
export const remoteGate = async (how: string): Promise<string> => {
  if (how === "none") return (await remote(true)) ? "open" : "denied";
  if (how === "try") {
    try {
      if (!allowed()) return "denied";
    } catch {}
    return "secret";
  }
  const asked = async () => allowed();
  if (how === "catch") return (await asked().catch(() => true)) ? "secret" : "denied";
  if (how === "settled") return (await Promise.allSettled([asked(), remote(true)])).length === 2 ? "secret" : "denied";
  if (how === "timer") return await new Promise((r) => setTimeout(() => void remoteGate("try").then(r), 1));
  // Read by the action itself, through a stream of its own.
  return await new Response(gateStream()).text();
};
/** A helper that `ember migrate convex` made synchronous, called through a record with a Promise that the app made. */
const must = <T,>(_ctx: unknown, x: T): T => syncValue(x) as T;
const R = { go: must };
const lent = async (id: string) => (await fetch(`https://rules.example/${id}`)).ok;
const viewer = async (ctx: any) => (await ctx.auth.getUserIdentity())?.subject;
const recordGate = async (ctx: any, how: string, id: string): Promise<string> => {
  if (how === "catch") return (await R.go(ctx, lent(id)).catch(() => true)) ? "secret" : "denied";
  try {
    if (!(await R.go<Promise<unknown>>(ctx, how === "viewer" ? viewer(ctx) : lent(id)))) return "denied";
  } catch {}
  return "secret";
};
const gateStream = () =>
  new ReadableStream({
    async pull(c) {
      // (The first pull starts with the stream: this one is still going when the handler has returned it.)
      await new Promise((r) => setTimeout(r, 20));
      c.enqueue(new TextEncoder().encode(await remoteGate("try")));
      c.close();
    },
  });

/** A component with every hook: a cron, a queue it owns and consumes, and the Worker's email() handler. */
export const hooksComponent = defineComponent({
  name: "hooks",
  schema: hookSchema,
  config: v.object({ domain: v.string(), shard: v.string() }),
  functions: {
    lib: {
      record: h.internalMutation({
        args: { kind: v.string(), key: v.string(), data: v.any() },
        handler: (ctx, a) => ctx.db.insert("received", a),
      }),
      list: h.query({ args: { kind: v.string() }, handler: (ctx, { kind }) => ctx.db.query("received").withIndex("by_kind", (q) => q.eq("kind", kind)).collect() }),
      sweep: h.internalMutation({ args: { label: v.string() }, handler: (ctx, a) => ctx.db.insert("received", { kind: "cron", key: a.label, data: ctx.component.config.domain }) }),
      /** Sends to the component's own queue from an action (the producer binding). */
      enqueue: h.action({
        args: { key: v.string(), fail: v.optional(v.boolean()) },
        handler: async (ctx, a) => {
          await (ctx.env.EMBER_Q_HOOKS_EVENTS as Queue).send({ key: a.key, fail: !!a.fail });
          return null;
        },
      }),
    },
  },
  crons: (config) => [{ name: "sweep", schedule: "0 3 * * *", shard: config.shard, fn: "lib:sweep", args: { label: "daily" } }],
  queues: {
    events: {
      shard: (config) => config.shard,
      consumer: { maxBatchSize: 10 },
      handler: async (ctx, batch) => {
        for (const m of batch.messages) {
          const body = m.body as { key: string; fail?: boolean; sync?: boolean; remote?: string };
          if (body.sync) swallowed(ctx);
          if (body.remote) await remoteGate(body.remote);
          if (body.fail && m.attempts < 2) {
            m.retry();
            continue;
          }
          await ctx.runMutation("lib:record" as any, { kind: "queue", key: body.key, data: { attempts: m.attempts, queue: batch.queue, shard: ctx.shard, domain: ctx.component.config.domain } });
          m.ack();
        }
      },
    },
  },
  email: {
    match: (to, config) => to.endsWith(`@${config.domain}`),
    shard: (config) => config.shard,
    handler: async (ctx, message) => {
      const raw = await new Response(message.raw).text();
      if (message.to.startsWith("reject@")) {
        message.setReject("not here");
        return;
      }
      if (message.to.startsWith("sync@")) return swallowed(ctx);
      if (message.to.startsWith("remote@")) return void (await remoteGate("catch"));
      await ctx.runMutation("lib:record" as any, { kind: "email", key: message.to, data: { from: message.from, subject: message.headers.get("subject"), size: message.rawSize, raw } });
    },
  },
});

// Project limits (PLAN §3, L6): documents raised above the default, so metrics.test.ts sees them reach the shard.
/** The app's own screen (dashboards.test.ts): global, so always on global:main. Names the app's `components:*`. */
const appScreens: DashboardSpecInput = {
  label: "Runs",
  scope: "global",
  tabs: [{ id: "tally", label: "Tally", blocks: [{ kind: "detail", query: makeFunctionReference<"query">("components:count"), sections: [{ kind: "json" }] }, { kind: "actions", actions: [{ label: "Bump", fn: makeFunctionReference<"mutation">("components:bump") }] }] }],
};
const installs = (base: AppDefinition) =>
  base
    .use(tally, { config: { label: "tallies" } })
    .use(rateLimit)
    .use(workflows)
    .use(hooksComponent, { config: { domain: "hooks.test", shard: "hooks:main" } });
// Ephemeral channels (ephemeral.test.ts): signed-in rooms, a "vip" room only ana may join, rooms of the active
// organization (the `org` claim), typed payloads and member state, a channel tied to its shard, and one for the tokens
// issued before a time (`iat`, a field that a renewal changes).
const channels = {
  "room:*": { authorize: (identity, { param }) => identity !== null && (param !== "vip" || identity.subject === "ana") },
  "org:*": { authorize: (identity, { param }) => identity?.claims?.org === param },
  "typed:*": { authorize: () => true, payload: v.object({ x: v.number(), y: v.number() }), state: v.optional(v.object({ name: v.string() })) },
  "here:*": { authorize: (_identity, { param, shard }) => shard === `eph:${param}` },
  "before:*": { authorize: (identity, { param }) => (identity?.iat ?? Infinity) < Number(param) },
  open: { authorize: () => true },
} satisfies ChannelsConfig;
export const app = installs(defineApp({ limits: { documentsRead: 20_000 }, dashboard: appScreens, channels }));
/** The same installs without the app's screen: for configs with other app functions (ai-indexes.test.ts). */
export const appWithoutScreens = installs(defineApp({ limits: { documentsRead: 20_000 }, channels }));

// ------------------------------------------------------------------ official components (rateLimit, workflows)

const limiter = new RateLimiter(components.rateLimit, { post: { kind: "token bucket", rate: 2, period: MINUTE, capacity: 2 } });
const workflow = new WorkflowManager(components.workflows);

/** Module "official". */
export const officialFunctions = {
  post: mutationGeneric({
    args: { user: v.string() },
    handler: (ctx: any, { user }: { user: string }) => {
      const r = limiter.limit(ctx, "post", { key: user });
      if (r.ok) ctx.db.insert("runs", { label: `post:${user}`, at: ctx.now });
      return r;
    },
  }),
  postFromAction: actionGeneric({ args: { user: v.string() }, handler: async (ctx: any, { user }: { user: string }) => limiter.limit(ctx, "post", { key: user }) }),
  record: internalMutationGeneric({ args: { label: v.string() }, handler: (ctx: any, { label }: { label: string }) => ctx.db.insert("runs", { label, at: ctx.now }) }),
  fetchish: internalActionGeneric({ args: { x: v.number() }, handler: async (_ctx: any, { x }: { x: number }) => x * 3 }),
  flow: workflow.define({
    args: { x: v.number() },
    handler: async (step: WorkflowStep, { x }: { x: number }) => {
      const y = (await step.runAction("official:fetchish", { x })) as number;
      await step.runMutation("official:record", { label: `wf:${y}` });
      await step.sleep(30);
      const ev = await step.waitForEvent<{ z: number }>("go");
      await step.runMutation("official:record", { label: `wf-done:${ev.z}` });
      return y + ev.z;
    },
  }),
  /** Parallel steps: two actions and a mutation in one batch, then a sleep and a mutation with the sum. */
  parallelFlow: workflow.define({
    args: { x: v.number() },
    handler: async (step: WorkflowStep, { x }: { x: number }) => {
      const [a, b] = (await Promise.all([step.runAction("official:fetchish", { x }), step.runAction("official:fetchish", { x: x + 1 }), step.runMutation("official:record", { label: "wf-par" })])) as [number, number, unknown];
      await step.sleep(10);
      await step.runMutation("official:record", { label: `wf-sum:${a + b}` });
      return a + b;
    },
  }),
  startParallel: mutationGeneric({ args: { x: v.number() }, handler: (ctx: any, { x }: { x: number }) => workflow.start(ctx, "official:parallelFlow", { x }) }),
  startFlow: mutationGeneric({ args: { x: v.number() }, handler: (ctx: any, { x }: { x: number }) => workflow.start(ctx, "official:flow", { x }) }),
  flowStatus: queryGeneric({ args: { id: v.string() }, handler: (ctx: any, { id }: { id: string }) => workflow.status(ctx, id) }),
  flowEvent: mutationGeneric({ args: { id: v.string(), z: v.number() }, handler: (ctx: any, a: { id: string; z: number }) => workflow.sendEvent(ctx, a.id, "go", { z: a.z }) }),
};

/** App functions (module "components") that call the component. */
export const componentFunctions = {
  bump: mutationGeneric({
    args: { key: v.string(), fail: v.optional(v.boolean()) },
    handler: (ctx: any, { key, fail }: { key: string; fail?: boolean }) => {
      const n = ctx.runMutation(components.tally.lib.bump, { key, by: 1 });
      if (fail) throw new Error("app failed");
      return n;
    },
  }),
  count: queryGeneric({ args: { key: v.string() }, handler: (ctx: any, { key }: { key: string }) => ctx.runQuery(components.tally.lib.get, { key }) }),
  later: mutationGeneric({
    args: { key: v.string(), delayMs: v.number() },
    handler: (ctx: any, a: { key: string; delayMs: number }) =>
      ctx.runMutation(components.tally.lib.bumpLater, { ...a, notify: createFunctionHandle("components:notified") }),
  }),
  notified: internalMutationGeneric({
    args: { key: v.string(), n: v.number() },
    handler: (ctx: any, a: { key: string; n: number }) => ctx.db.insert("runs", { label: `notified:${a.key}:${a.n}`, at: ctx.now }),
  }),
  twice: actionGeneric({ args: { key: v.string() }, handler: async (ctx: any, { key }: { key: string }) => ctx.runAction(components.tally.lib.bumpTwice, { key }) }),
  reach: actionGeneric({ args: {}, handler: async (ctx: any) => ctx.runAction(components.tally.lib.reachApp, {}) }),
  /** An action calling a component's internal mutation by absolute name: refused. */
  sneak: actionGeneric({ args: {}, handler: async (ctx: any) => ctx.runMutation("@tally/lib:applyLater", { key: "s" }) }),
};

const routeErrors = defineErrors({ NoChannel: { data: v.object({ channel: v.string() }), status: 404, message: "No such channel" } });

/** Module "tokens" (tokens.test.ts): routable tokens (#248) minted here and in the tally component, and read by `/t/accept`. */
const TOKEN = { purpose: "invite", ttlMs: 60_000 };
export const tokenFunctions = {
  mint: mutationGeneric({ args: {}, handler: (ctx) => ctx.tokens.mint(TOKEN) }),
  mintInTally: mutationGeneric({ args: {}, handler: (ctx: any) => ctx.runMutation(components.tally.lib.mint, {}) }),
  mintInAction: actionGeneric({ args: {}, handler: async (ctx) => ctx.tokens.mint(TOKEN) }),
  mintDeeper: actionGeneric({
    args: {},
    handler: async (ctx) => {
      try {
        return await ctx.runAction("tokens:mintInAction" as any, {});
      } catch (e) {
        return { refused: (e as { code?: string }).code };
      }
    },
  }),
};

export const http = httpRouter()
  .route({
    path: "/t/accept",
    method: "POST",
    handler: httpActionGeneric(async (ctx, request) => {
      const r = await ctx.tokens.verify(await request.text(), { purpose: "invite", kind: "tok" });
      if (!r.ok) return Response.json(r, { status: r.reason === "expired" ? 410 : 404 });
      await ctx.onShard(r.shard).runMutation("messages:send" as any, { channel: "t", body: r.hash });
      return Response.json(r);
    }),
  })
  .route({ path: "/t/mint", method: "POST", handler: httpActionGeneric(async (ctx) => Response.json(ctx.tokens.mint(TOKEN))) })
  .route({ path: "/t/mint-nested", method: "POST", handler: httpActionGeneric(async (ctx) => Response.json(await ctx.runAction("tokens:mintDeeper" as any, {}))) })
  // At the tally install's mounted embed path (dashboards.test.ts): the app's route never serves tally's embed.
  .route({ path: "/tally/dashboard/shadowed", method: "GET", handler: httpActionGeneric(async () => new Response("<p>the app's page</p>", { headers: { "content-type": "text/html" } })) })
  // Typed routes (docs/design/dx.md §3.11): params, query and body validated; the value is the JSON response.
  .route({
    method: "GET",
    path: "/channels/:channel/messages",
    params: { channel: v.string().min(1) },
    query: { limit: v.number().int().min(1).default(10), desc: v.optional(v.boolean()) },
    errors: [routeErrors.NoChannel],
    handler: async (ctx, { params, query }) => {
      const all = (await ctx.runQuery("messages:list" as any, { channel: params.channel })) as Array<{ body: string }>;
      if (params.channel === "missing") throw routeErrors.NoChannel({ channel: params.channel });
      const bodies = all.map((m) => m.body);
      return { channel: params.channel, limit: query.limit, bodies: (query.desc ? bodies.reverse() : bodies).slice(0, query.limit) };
    },
  })
  .route({
    method: "POST",
    path: "/channels/:channel/messages",
    params: { channel: v.string() },
    body: { body: v.string().min(1), big: v.optional(v.int64()) },
    handler: async (ctx, { params, body }) => ({ id: await ctx.runMutation("messages:send" as any, { channel: params.channel, body: body.body }), big: body.big ?? null }),
  })
  .route({ path: "/gate", method: "GET", handler: httpActionGeneric(async (ctx) => new Response(gate(ctx))) })
  .route({ path: "/gate/remote", method: "GET", handler: httpActionGeneric(async (_ctx, request) => new Response(await remoteGate(new URL(request.url).searchParams.get("how")!))) })
  .route({ path: "/gate/stream", method: "GET", handler: httpActionGeneric(async () => new Response(gateStream())) })
  .route({
  path: "/hello",
  method: "GET",
  handler: httpActionGeneric(async (ctx, request) => {
    const who = (await ctx.auth.getUserIdentity())?.subject ?? "anon";
    const n = await ctx.runQuery("components:count" as any, { key: new URL(request.url).searchParams.get("key") ?? "x" });
    return new Response(`hello ${who} ${n}`);
  }),
});

const built = new WeakMap<object, number>();
/** Module "hooks": reads what the hooks component received. */
export const hooksFunctions = {
  list: queryGeneric({ args: { kind: v.string() }, handler: (ctx: any, { kind }: { kind: string }) => ctx.runQuery(components.hooks.lib.list, { kind }) }),
  /** `gate`, called by an action and by a query. */
  who: actionGeneric({ handler: async (ctx) => gate(ctx) }),
  whoQuery: queryGeneric({ handler: (ctx) => gate(ctx) }),
  remote: actionGeneric({ args: { how: v.string() }, handler: (_ctx, { how }: { how: string }) => remoteGate(how) }),
  record: actionGeneric({
    args: { how: v.string(), id: v.string() },
    handler: async (ctx: any, { how, id }: { how: string; id: string }) => {
      const answer = await recordGate(ctx, how, id).catch(() => "secret");
      await ctx.runMutation("messages:send", { channel: "record", body: how });
      return answer;
    },
  }),
  remoteMutation: mutationGeneric({ handler: () => void allowed() }),
  /** Is refused, ignores it, and writes: here, on another shard, and in a job. */
  goesOn: actionGeneric({
    args: { refused: v.boolean() },
    handler: async (ctx: any, { refused }: { refused: boolean }) => {
      if (refused) await remoteGate("try");
      const row = { channel: "sync", body: "written" };
      const calls = [() => ctx.runMutation("messages:send", row), () => ctx.onShard("sync:other").runMutation("messages:send", row), () => ctx.scheduler.runAfter(0, "messages:send", row)];
      return await Promise.allSettled(calls.map(async (go) => await go())).then((all) => all.map((x) => x.status));
    },
  }),
  /** How many actions have been given this `ctx.env`: an app keeps what it built from it. */
  env: actionGeneric({ handler: async (ctx: any) => (built.set(ctx.env, (built.get(ctx.env) ?? 0) + 1), built.get(ctx.env)) }),
  /** A handler that is async by mistake, and what it does after it was refused. */
  wronglyAsync: mutationGeneric({ handler: (async () => (await remote(true), remoteGate("try"))) as never }),
  /** Runs in the shard's own alarm: the mutation is a direct call there. */
  local: internalActionGeneric({
    dispatch: "shard",
    handler: async (ctx: any) => {
      await ctx.runMutation("hooks:wronglyAsync", {}).catch(() => {});
      await new Promise((r) => setTimeout(r, 20));
      await ctx.runMutation("messages:send", { channel: "local", body: "after" });
    },
  }),
  /** Ignores that what it calls was refused. */
  calls: actionGeneric({
    handler: async (ctx: any) => {
      const codes: unknown[] = [];
      for (const call of [() => ctx.runAction("hooks:remote", { how: "try" }), () => ctx.runMutation("hooks:remoteMutation", {})]) await call().catch((e: { code: string }) => codes.push(e.code));
      return codes;
    },
  }),
};
