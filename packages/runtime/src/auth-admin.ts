// `ctx.authAdmin` (#235, docs/design/auth-commands.md §11), the Worker's side: an action's reads and writes of Better
// Auth's tables, each an RPC from the action to the Auth shard its `where` or `data` names, with the action's shard as the
// source whose authority the Auth shard checks.
//
// - **A read** is one `readRows` call.
// - **A write** is one Auth command applied before it answers (`applyCommands`, as the alarm sends them, `auth-commands.ts`):
//   the same id is applied once. It follows D's `redirect` and a holder's `notHeld` as the alarm does, and sends a
//   command that answered `retry` (nothing was applied) again after 100 ms, doubling.
// - **The id**: `opts.key`'s; else, in a job's run, derived from the job, the write and how many of the same the run made
//   before it, so that the job's next run gets the first one's results; else random.
// - **2 s** in all, then `Unavailable`. Nothing is queued. A write whose answer was lost may have been applied.

import { authJobIds, authJobWrite, EmberError, prepareAuthCommand, prepareAuthRead, type AuthAdminHost, type AuthCommandOp, type UnavailableData } from "@freecorps/ember-server";
import type { EmberAuthHook, EmberEnv } from "./config.ts";
import { cmdCheckAnswer, type AuthCommandAnswer, type AuthCommandSend } from "./auth-commands.ts";

export const AUTH_ADMIN_DEADLINE_MS = 2_000;
export const AUTH_ADMIN_RETRY_MS = 100;

/** A job's run, shared by the actions it runs: the job, and how many writes of each kind (`authJobWrite`) it has made without a key. */
export interface AuthAdminRun {
  job: string;
  writes: Map<string, number>;
}

const unavailable = (why: string) => new EmberError("Unavailable", `authAdmin: ${why}`, { reason: "auth" } satisfies UnavailableData);
const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));
const sleep = (ms: number) => new Promise<void>((go) => setTimeout(go, ms));

/** `p`, or `late()` when it is not done at `until`. */
type Bounded = <T>(p: () => Promise<T>, until: number, late: () => Error) => Promise<T>;
const byTimer: Bounded = async (p, until, late) => {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const passed = new Promise<never>((_, no) => {
    timer = setTimeout(() => no(late()), Math.max(0, until - Date.now()));
  });
  try {
    return await Promise.race([p(), passed]);
  } finally {
    clearTimeout(timer);
  }
};

/** `prepareAuthCommand`'s complaints name the api of a mutation. */
function named<T>(fn: () => T): T {
  try {
    return fn();
  } catch (e) {
    throw e instanceof EmberError ? new EmberError(e.code, e.message.replaceAll("authCommands", "authAdmin"), e.data) : e;
  }
}

/**
 * `source`: the action's shard. `spend`: one RPC of the invocation's budget. `run`: the job's, when a job runs the action.
 * `bounded`: a test's measure of the deadline (`convexTest`, #242). It has one call at a time, so what answers `retry` would
 * answer it again: `Unavailable` at once.
 */
export function authAdminHost(o: { env: EmberEnv; hook: EmberAuthHook["commands"]; source: string; run?: AuthAdminRun | undefined; spend: () => void; bounded?: Bounded }): AuthAdminHost {
  const { env, source, run, spend } = o;
  /** `p`, or `Unavailable` at `until`: its answer is then dropped. A call that fails is `Unavailable` too. */
  const answered = async <T>(p: Promise<T>, until: number): Promise<T> => {
    try {
      return await (o.bounded ?? byTimer)(() => p, until, () => new Error(`the Auth shard did not answer within ${AUTH_ADMIN_DEADLINE_MS} ms`));
    } catch (e) {
      throw unavailable(messageOf(e));
    }
  };
  const read = o.hook?.read;
  if (!o.hook || !read) throw new EmberError("InvalidFunction", "ctx.authAdmin needs the app's own Auth Durable Object (ember/auth.config.ts), of an @freecorps/ember-auth that serves it");
  const hook = o.hook;
  const shards = hook.shards ?? 1;
  const dirOf = (kind: string, key: string, until: number) => (hook.resolve ? answered(hook.resolve(env, kind, key), until) : Promise.reject(unavailable("no directory of Auth shards")));

  return {
    async read(model, op, where, opts) {
      const until = Date.now() + AUTH_ADMIN_DEADLINE_MS;
      const { query, target } = prepareAuthRead(source, model, op, where, opts, shards);
      const shard = "shard" in target ? target.shard : await dirOf(target.kind, target.key, until);
      spend();
      const a = await answered(read.call(hook, env, shard, source, query), until);
      if ("retry" in a) throw unavailable(a.retry);
      if (!a.ok) throw new EmberError<string>(a.error.code, a.error.message);
      return a.value;
    },

    async write(model, op: AuthCommandOp, where, data, opts) {
      const until = Date.now() + AUTH_ADMIN_DEADLINE_MS;
      const given: unknown = opts ?? {};
      const extra = typeof given === "object" && given !== null ? Object.keys(given).find((k) => k !== "key") : undefined;
      if (extra !== undefined) throw new EmberError("ValidationError", `authAdmin: a write takes only { key }, not ${extra}: it answers its result itself`);
      const c = named(() =>
        prepareAuthCommand(source, model, op, where, data, opts, shards, run && ((w) => {
          const kind = authJobWrite(model, op, w);
          const n = run.writes.get(kind) ?? 0;
          run.writes.set(kind, n + 1);
          return authJobIds(source, run.job, kind, n);
        })),
      );
      const key = c.target === null && c.route.rule === "key" ? { kind: c.route.kind, key: c.route.key } : undefined;
      const directory = c.target ?? (await dirOf(key!.kind, key!.key, until));
      const command: AuthCommandSend = { id: c.id, model, op, where: c.where, data: c.data, createdAt: Date.now(), ...(key ? { key } : {}) };
      let target = directory;
      /** The binding D named, sent to its holder; or the one that holder no longer had, sent back to D. */
      let under: { bid?: string; notHeld?: string } = {};
      for (let wait = AUTH_ADMIN_RETRY_MS; ; ) {
        spend();
        const answers: unknown = await answered(hook.apply(env, target, source, [{ ...command, ...under }]), until);
        const wrong = cmdCheckAnswer([{ id: c.id, key: key?.key ?? null, bid: under.bid ?? null, target }], answers, shards);
        if (wrong) throw unavailable(wrong);
        const a = (answers as AuthCommandAnswer[])[0]!;
        if ("ok" in a) {
          if (a.ok) return a.result;
          throw new EmberError<string>(a.error.code, a.error.message);
        }
        if ("redirect" in a) {
          [target, under] = [a.redirect.holder, { bid: a.redirect.bid }];
          continue;
        }
        if ("notHeld" in a) [target, under] = [directory, { notHeld: a.notHeld }];
        if (o.bounded || Date.now() + wait >= until) throw unavailable("retry" in a ? a.retry : `the ${key!.kind} is changing hands`);
        await sleep(wait);
        wait *= 2;
      }
    },
  };
}
