// `ctx.authAdmin`'s sender (#235, docs/design/auth-commands.md §11) over a stand-in for the Auth DO: the ids of a job's
// writes on each of its runs, whichever way the job runs, and what the loop does with each answer. The real Auth DO is on
// the other side in packages/auth/test/plugins/auth-admin.test.ts.
import { env } from "cloudflare:test";
import { action, anyComponents, defineApp, defineSchema, internalAction, mutation, unsafeRef, v, type ActionCtx, type MutationCtx, type Scope } from "@freecorps/ember-server";
import { WorkflowManager, workflows, type WorkflowStep } from "@freecorps/ember-workflows";
import { afterEach, describe, expect, it } from "vitest";
import { ActionRunner, type ShardApi } from "../src/actions.ts";
import { invocationBudget } from "../src/directory-reader.ts";
import type { AuthCommandAnswer, AuthCommandSend } from "../src/auth-commands.ts";
import { setEmberConfig, type ActionJobMessage, type EmberConfig } from "../src/config.ts";
import { createEmberWorker } from "../src/worker.ts";
import { shardStub as runtimeShardStub } from "../src/stubs.ts";
import { api, shardStub, sleep } from "./helpers.ts";
import { config, probes } from "./worker.ts";

type Commands = NonNullable<NonNullable<EmberConfig["auth"]>["commands"]>;
type Sent = { target: number; source: string } & AuthCommandSend;
let sent: Sent[] = [];
let failures = 0;
const byId = (value: string) => [{ field: "id", value }];
const workflow = new WorkflowManager(anyComponents.workflows);

const admin = {
  /** Two writes of a kind, one of another, one keyed; then it fails, `failures` times in all. */
  write: action({
    args: { label: v.string(), reversed: v.optional(v.boolean()) },
    handler: async (ctx: ActionCtx, a: { label: string; reversed?: boolean }) => {
      const members = async () => {
        await ctx.authAdmin.member.create({ organizationId: a.label, userId: "u1", role: "member" });
        await ctx.authAdmin.member.create({ organizationId: a.label, userId: "u2", role: "member" }, { key: `${a.label}-keyed` });
        await ctx.authAdmin.member.create({ organizationId: a.label, userId: "u3", role: "member" });
      };
      if (!a.reversed) await members();
      await ctx.authAdmin.team.create({ organizationId: a.label, name: "Synthetic" });
      if (a.reversed) await members();
      if (failures > 0) {
        failures--;
        throw new Error("synthetic: dies after its writes");
      }
      return null;
    },
  }),
  /** The same through an action it calls, after a write of its own. */
  outer: internalAction({
    args: { label: v.string() },
    handler: async (ctx: ActionCtx, a: { label: string }) => {
      await ctx.authAdmin.member.create({ organizationId: a.label, userId: "u0", role: "member" });
      await ctx.runAction(unsafeRef<"action">("admin:write"), { label: a.label });
      return null;
    },
  }),
  flow: workflow.define({
    args: { label: v.string() },
    handler: async (step: WorkflowStep, { label }: { label: string }) => {
      await step.runAction("admin:write", { label: `${label}-1` }, { retry: { maxAttempts: 3, initialBackoffMs: 10 } });
      await step.runAction("admin:write", { label: `${label}-1` });
      return null;
    },
  }),
  start: mutation({ args: { label: v.string() }, handler: (ctx: MutationCtx, a: { label: string }) => workflow.start(ctx as never, "admin:flow", a) }),
  status: mutation({ args: { id: v.string() }, handler: (ctx: MutationCtx, a: { id: string }) => workflow.status(ctx as never, a.id as never) }),
};

const ok = async (batch: AuthCommandSend[]): Promise<AuthCommandAnswer[]> => batch.map((c) => ({ id: c.id, ok: true as const, result: { id: c.data.id } }));
function configOf(over: Partial<Commands> = {}): EmberConfig {
  const commands: Commands = {
    apply: async (_env, target, source, batch) => (sent.push(...batch.map((c) => ({ target, source, ...c }))), ok(batch)),
    read: async () => ({ ok: true, value: null }),
    ...over,
  };
  return { ...config, functions: { ...(config.functions as Record<string, unknown>), admin }, auth: { ...config.auth!, commands } };
}
const runnerOf = (cfg: EmberConfig, o: ConstructorParameters<typeof ActionRunner>[3] = {}) => new ActionRunner(cfg, env as never, (s) => runtimeShardStub(env as never, cfg.schema.manifest, s) as unknown as ShardApi, o);
const adminOf = (over: Partial<Commands> = {}, source = "org:a") => runnerOf(configOf(over)).ctx(source, null).authAdmin;
const ids = (s: Sent[]) => s.map((c) => [c.id, c.data.id]);
const thrown = (p: Promise<unknown>) => p.then((r) => ({ code: "answered", message: JSON.stringify(r) }), (e: { code: string; message: string }) => ({ code: e.code, message: e.message }));

afterEach(() => {
  setEmberConfig(config);
  sent = [];
  failures = 0;
});

describe("the ids of a job's writes", () => {
  const run = async (o: { job?: string; label?: string; reversed?: boolean; fn?: string; shard?: string }) => {
    sent = [];
    await runnerOf(configOf()).run(o.fn ?? "admin:write", { label: o.label ?? "x", ...(o.reversed ? { reversed: true } : {}) }, o.shard ?? "org:a", null, { internal: true, system: true, ...(o.job ? { job: o.job } : {}) });
    return sent;
  };

  it("each run of the job sends the same, in whatever order its kinds of write come; another job, shard or no job does not", async () => {
    const first = ids(await run({ job: "j1" }));
    expect(new Set(first.flat()).size).toBe(8);
    expect(ids(await run({ job: "j1" }))).toEqual(first);
    const [m1, keyed, m3, team] = first;
    expect(ids(await run({ job: "j1", reversed: true }))).toEqual([team, m1, keyed, m3]);
    for (const o of [{ job: "j2" }, {}, {}]) {
      const got = ids(await run(o));
      // Only the write under a key is the same one.
      expect(got[1]).toEqual(keyed);
      expect([got[0], got[2], got[3]].flat().filter((x) => first.flat().includes(x))).toEqual([]);
    }
    expect(ids(await run({ job: "j1", shard: "org:b" })).flat().filter((x) => first.flat().includes(x))).toEqual([]);
  });

  it("an action it calls goes on with the same run", async () => {
    const first = ids(await run({ job: "j1", fn: "admin:outer", label: "y" }));
    expect(new Set(first.flat()).size).toBe(10);
    expect(ids(await run({ job: "j1", fn: "admin:outer", label: "y" }))).toEqual(first);
  });

  /** What each delivery sent: the first fails after its writes, the second is the job's next run. */
  const twice = () => {
    expect(sent).toHaveLength(8);
    expect(ids(sent.slice(4))).toEqual(ids(sent.slice(0, 4)));
    expect(sent.every((c) => c.source === sent[0]!.source)).toBe(true);
  };
  const LEASE_BATCH = ["claimActionJobs", "settleActionJobs"];
  /** A shard of the runtime before the batch RPCs. */
  const before = () => ({
    ...env,
    SHARD: {
      idFromName: (n: string) => env.SHARD.idFromName(n),
      get: (id: DurableObjectId) => {
        const s = env.SHARD.get(id) as unknown as Record<string, unknown>;
        return new Proxy(s, {
          get(t, p) {
            if (LEASE_BATCH.includes(p as string)) return () => Promise.reject(new Error(`The RPC receiver does not implement the method "${String(p)}".`));
            return Reflect.get(t, p);
          },
        });
      },
    },
  });
  /** The consumer of a Worker with the functions above. */
  let worker: ReturnType<typeof createEmberWorker>;
  const start = () =>
    void (worker = createEmberWorker({
      schema: defineSchema({}),
      functions: { admin },
      app: defineApp().use(workflows),
      auth: configOf().auth!,
      scheduler: { maxAttempts: 3, backoffBaseMs: 20, backoffMaxMs: 100 },
      dispatchAction: async (_env, msg) => void probes.actions.push(msg),
    }));
  const deliver = (body: ActionJobMessage, e: unknown = env) => worker.queue({ queue: "ember-actions", messages: [{ id: body.jobId, body, attempts: 1, timestamp: new Date(), ack: () => {}, retry: () => {} }] } as never, e as never, {} as never);
  const next = async (shard: string) => {
    for (const end = Date.now() + 5_000; Date.now() < end; await sleep(10)) {
      const i = probes.actions.findIndex((m) => m.shard === shard);
      if (i >= 0) return probes.actions.splice(i, 1)[0]!;
    }
    throw new Error("no job dispatched");
  };

  it.each([["leased", env], ["leased, a shard without the batch RPCs", before()]])("through the Queue's consumer, %s", async (what, e) => {
    start();
    failures = 1;
    const shard = `org:admin-${what.length}`;
    await shardStub(shard).enqueueJob(shard, { fn: "admin:write", args: { label: "x" }, kind: "action" });
    await deliver(await next(shard), e);
    expect(sent).toHaveLength(4);
    await deliver(await next(shard), e);
    twice();
  });

  it("through the Queue's consumer, a message without a lease delivered twice", async () => {
    start();
    failures = 1;
    const job = { shard: "org:nolease", jobId: "job_nolease", fn: "admin:write", args: { label: "x" }, attempt: 1 } as ActionJobMessage;
    await deliver(job);
    await deliver(job);
    twice();
  });

  it("a workflow's step: every attempt is a new job, the ids are the step's; the next step's are its own", async () => {
    start();
    failures = 1;
    const shard = "org:flow";
    const id = (await api("mutation", { fn: "admin:start", args: { label: "x" }, shard })).body.value as string;
    const status = async () => (await api("mutation", { fn: "admin:status", args: { id }, shard })).body.value?.status;
    for (const end = Date.now() + 10_000; Date.now() < end && (await status()) !== "completed"; await sleep(10)) {
      const i = probes.actions.findIndex((m) => m.shard === shard);
      if (i >= 0) await deliver(probes.actions.splice(i, 1)[0]!);
    }
    expect([await status(), sent.length]).toEqual(["completed", 12]);
    const [first, again, second] = [ids(sent.slice(0, 4)), ids(sent.slice(4, 8)), ids(sent.slice(8))];
    expect(again).toEqual(first);
    // The same arguments in another step: only the keyed write is the same.
    expect(second[1]).toEqual(first[1]);
    expect([second[0], second[2], second[3]].flat().filter((x) => first.flat().includes(x))).toEqual([]);
  });
});

describe("one write", () => {
  const update = (a: ReturnType<typeof adminOf>, where = [{ field: "email", value: "a@example.test" }]) => a.user.update(where, { name: "x" });

  it("follows D's redirect with its binding, and a holder's notHeld back to D, with one id", async () => {
    const seen: Array<{ target: number } & Partial<AuthCommandSend>> = [];
    const answers = (c: AuthCommandSend): AuthCommandAnswer[] => {
      const n = seen.length;
      if (n === 1) return [{ id: c.id, redirect: { holder: 3, bid: "b1" } }];
      if (n === 2) return [{ id: c.id, notHeld: "b1" }];
      if (n === 3) return [{ id: c.id, redirect: { holder: 1, bid: "b2" } }];
      return [{ id: c.id, ok: true, result: { id: "u" } }];
    };
    const a = adminOf({ shards: 4, resolve: async () => 2, apply: async (_e, target, _s, batch) => (seen.push({ target, ...batch[0]! }), answers(batch[0]!)) });
    expect(await update(a)).toEqual({ id: "u" });
    expect(seen.map((s) => [s.target, s.bid, s.notHeld])).toEqual([[2, undefined, undefined], [3, "b1", undefined], [2, undefined, "b1"], [1, "b2", undefined]]);
    expect(new Set(seen.map((s) => s.id)).size).toBe(1);
    expect(seen.every((s) => s.key?.kind === "email" && s.key.key === "a@example.test")).toBe(true);
  });

  it("an answer that is not one to the command is Unavailable, and is not a result", async () => {
    for (const answer of [undefined, [], [{ id: "other", ok: true }], [{ id: 1 }]]) {
      expect(await thrown(update(adminOf({ apply: async () => answer as never }), byId("u"))), JSON.stringify(answer)).toMatchObject({ code: "Unavailable" });
    }
  });

  it("the Auth shard's refusal is thrown with its code; checks before the call name authAdmin and send nothing", async () => {
    const a = adminOf({ apply: async (_e, _t, _s, batch) => [{ id: batch[0]!.id, ok: false, error: { code: "NotFound", message: "no such row" } }] });
    expect(await thrown(update(a, byId("u")))).toEqual({ code: "NotFound", message: "no such row" });
    const e = await thrown(adminOf().user.update([], { name: "x" }));
    expect([e.code, sent.length]).toEqual(["ValidationError", 0]);
    expect(e.message).toContain("authAdmin");
    expect(e.message).not.toContain("authCommands");
  });

  it("each call it makes counts in the invocation's budget of RPCs", async () => {
    const budget = invocationBudget();
    const before = budget.spent;
    let n = 0;
    const cfg = configOf({ apply: async (_e, _t, _s, batch) => (n++ === 0 ? [{ id: batch[0]!.id, retry: "synthetic" }] : ok(batch)) });
    const a = runnerOf(cfg, { budget }).ctx("org:a", null).authAdmin;
    await a.member.findMany([]);
    await update(a, byId("u"));
    expect(budget.spent - before).toBe(3);
  });
});

describe("who has it", () => {
  it("an app with no Auth Durable Object of its own, or one of a package without reads: InvalidFunction", async () => {
    for (const cfg of [{ ...configOf(), auth: { ...config.auth! } }, (() => {
      const c = configOf();
      const { read: _read, ...commands } = c.auth!.commands!;
      return { ...c, auth: { ...c.auth!, commands } };
    })()]) {
      expect(await thrown(runnerOf(cfg as EmberConfig).ctx("org:a", null).authAdmin.member.findMany([]))).toMatchObject({ code: "InvalidFunction", message: expect.stringContaining("ctx.authAdmin") });
    }
  });

  it("not a component's actions; not a shard under a name that is not its own, whose authority it would take", async () => {
    const cfg = configOf();
    const component = runnerOf(cfg).ctx("global:main", null, { path: ["workflows"] } as unknown as Scope).authAdmin;
    for (const p of [component.member.findMany([]), component.member.delete(byId("m"))]) expect(await thrown(p)).toMatchObject({ code: "InvalidFunction", message: expect.stringContaining("component") });
    const misnamed = runnerOf(cfg, { local: "global:main", misnamed: true }).ctx("global:main", null).authAdmin;
    expect(await thrown(misnamed.member.findMany([]))).toMatchObject({ code: "Unavailable", message: expect.stringContaining("global:main") });
    expect(sent).toEqual([]);
  });
});
