/**
 * N in-process Auth shards on `node:sqlite` for the directory's tests (#217 c2, docs/design/auth-sharding.md §18 c2):
 * each shard is a real `betterAuth` over Ember's DO SQLite adapter with c1's placement and c2's directory, and the
 * shards talk through a transport that can lose, duplicate, delay or crash any RPC.
 *
 * - **D-b7, the input gate.** One gate per shard serializes its transactions (Better Auth's and the directory's) and
 *   the RPCs it serves, as the DO does: a `reserve` or `query` never interleaves with an open transaction.
 * - **A crash** drops the shard's memory (its requests in flight, their scopes) and keeps its SQLite: every call into
 *   it throws until `restart`, which builds a new Better Auth and directory over the same database.
 * - **The clock** is real time plus `clock.skew` (per shard), so the directory's deadlines run on real timers while a
 *   test moves past the 30 s and 10 min marks at once; or, per shard, a fixed instant (`clock.at`) a test moves itself,
 *   for a boundary no runner pause may cross (review A m2 on #392).
 * - **U1 and U2** (§5.3) are read from every shard's tables by `invariants()`; `step` hooks run them after every RPC
 *   the transport delivers and every request that ends.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { passkey } from "@better-auth/passkey";
import { sso } from "@better-auth/sso";
import { stripe } from "@better-auth/stripe";
import { betterAuth } from "better-auth";
import { isAPIError } from "better-auth/api";
import { admin, anonymous, organization, phoneNumber, siwe, username } from "better-auth/plugins";
import Stripe from "stripe";
import { getHostname } from "tldts";
import { doSqliteAdapter, type SqlExecutor, type SqlValue } from "../../src/adapter.ts";
import { organizationGuardDDL } from "../../src/one-member.ts";
import { migrate, tableSpecs, userJournalDDL, type SqlLike } from "../../src/ddl.ts";
import { defineAuth, type EmberAuthConfig } from "../../src/define.ts";
import { ownDeleteUser, resolveAuthOptions } from "../../src/options.ts";
import { apiKeyShardOf, failureStatus, importPlaceKey, isAuthShardCount, place } from "../../src/routing.ts";
import { DIRECTORY_TABLES_DDL, directoryTriggersDDL, keyOf, keySpecsOf, ownerOf, type KeySpec } from "../../src/shards/directory.ts";
import type { AuthDeadline, RouteTrace } from "../../src/shards/flag.ts";
import { createPlacement } from "../../src/shards/placement.ts";
import { busyAnswer } from "../../src/shards/rate-limit.ts";
import { createRefs, refsDDL, type Refs, type RefsRpc } from "../../src/shards/refs.ts";
import { createMirror, mirrorDDL, type Mirror } from "../../src/shards/mirror.ts";
import { QUEUE_DDL, QUEUE_TABLE } from "../../src/shards/queues.ts";
import { SSO_INDEX, SSO_SET } from "../../src/shards/sso-domains.ts";
import { bodyKeys, createDirectory, type Directory, type DirectoryRpc } from "../../src/shards/reservations.ts";
import { createRouter, homeUsersOnly, type RemoteAnswer, type RemoteOp, type Router, type RouterHost } from "../../src/shards/router.ts";
import { deferSends } from "../../src/shards/sends.ts";
import { captureDatabaseHooks } from "../../src/plugin-hooks.ts";
import { writeFirstOf } from "../../src/shards/write-first.ts";

export const KEY = "0f".repeat(32);
const SECRET = "directory-secret-directory-secret-directory-0123456789";
export const ORIGIN = "https://app.example";

/** A per-shard async mutex: the DO's input gate as far as these tests need it (D-b7). */
export class Gate {
  #tail: Promise<unknown> = Promise.resolve();
  run<R>(fn: () => R | Promise<R>): Promise<R> {
    const next = this.#tail.then(fn);
    this.#tail = next.catch(() => undefined);
    return next;
  }
}

export class Crashed extends Error {
  constructor(shard: number) {
    super(`auth shard ${shard} crashed`);
  }
}

export function sqlite(isDown: () => boolean, self: number, gate: Gate, mutate: (q: string) => string = (q) => q) {
  const db = new DatabaseSync(":memory:");
  const bind = (v: unknown): SQLInputValue => (v instanceof ArrayBuffer ? new Uint8Array(v) : typeof v === "boolean" ? (v ? 1 : 0) : v instanceof Date ? v.getTime() : v === undefined ? null : (v as SQLInputValue));
  const run = (q: string, params: unknown[]) => {
    if (isDown()) throw new Crashed(self);
    const st = db.prepare(mutate(q));
    if (st.columns().length) return { rows: st.all(...params.map(bind)) as Record<string, unknown>[], changes: 0 };
    const r = st.run(...params.map(bind));
    return { rows: [], changes: Number(r.changes) };
  };
  const sql: SqlLike = {
    exec(q, ...params) {
      const { rows } = run(q, params);
      return { toArray: () => rows };
    },
  };
  /** Reads for the invariants: they see the database even while the shard is down. */
  const peek = (q: string, ...params: unknown[]) => db.prepare(q).all(...params.map(bind)) as Record<string, unknown>[];
  // Nesting is per async context: another request's transaction waits for the gate, it never nests in this one.
  const open = new AsyncLocalStorage<true>();
  let names = 0;
  const savepoint = async <R>(fn: () => Promise<R>): Promise<R> => {
    if (isDown()) throw new Crashed(self);
    const name = `sp${++names}`;
    db.exec(`SAVEPOINT ${name}`);
    try {
      const r = await open.run(true, fn);
      if (isDown()) throw new Crashed(self);
      db.exec(`RELEASE ${name}`);
      return r;
    } catch (e) {
      db.exec(`ROLLBACK TO ${name}`);
      db.exec(`RELEASE ${name}`);
      throw e;
    }
  };
  const executor: SqlExecutor = {
    exec: (q: string, params: SqlValue[]) => {
      const { rows, changes } = run(q, params);
      return { rows, rowsWritten: changes, changes };
    },
    reportsChanges: true,
    // Better Auth's transaction holds the shard's gate (an outer one only: a nested call is a savepoint inside it).
    transaction: (fn) => (open.getStore() ? savepoint(() => fn(executor)) : gate.run(() => savepoint(() => fn(executor)))),
  };
  /** The directory's transactions: synchronous SQL under the gate. */
  const tx = <R>(fn: () => R): Promise<R> =>
    gate.run(() => {
      if (isDown()) throw new Crashed(self);
      db.exec("BEGIN");
      try {
        const r = fn();
        db.exec("COMMIT");
        return r;
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    });
  return { db, sql, peek, executor, tx };
}

export type Op = "reserve" | "queryKey" | "deliver" | "remote" | "refAdd" | "repState";
/** What the transport does with one call: drop it, lose its answer after it ran, run it twice, or hold it. */
export type Fault = "loss" | "lose-answer" | "duplicate" | { delay: number };
export interface Call {
  from: number;
  to: number;
  op: Op;
  arg: Record<string, unknown>;
}

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

const noop = async () => {};
export const pluginsConfig = (extra: Partial<EmberAuthConfig> = {}): EmberAuthConfig =>
  defineAuth({
    emailAndPassword: { enabled: true },
    rateLimit: { enabled: false },
    plugins: [
      organization({ async sendInvitationEmail() {} }),
      admin(),
      anonymous(),
      username(),
      phoneNumber({ sendOTP: noop }),
      siwe({ domain: "example.com", getNonce: async () => "nonce", verifyMessage: async () => true }),
      passkey(),
      sso(),
      stripe({ stripeClient: new Stripe("sk_test_ember_fake"), stripeWebhookSecret: "whsec_fake", createCustomerOnSignUp: false, subscription: { enabled: true, plans: [] } }),
    ],
    ...extra,
  }) as EmberAuthConfig;

/** The endpoints the tests call, typed loosely (the inferred type of this config omits the plugins'). */
export type Endpoint = ((input?: unknown) => Promise<any>) & { path?: string };

export interface Shard {
  self: number;
  auth: ReturnType<typeof betterAuth>;
  api: Record<string, Endpoint>;
  dir: Directory;
  store: ReturnType<typeof sqlite>;
  /** The alarm the directory asked for, or null. */
  alarmAt: number | null;
  /** The adapter's router (#217 c3a), with `o.router`. */
  router: Router | null;
  /** The organization tier's references (§6.2–§6.3, #217 c5a1). */
  refs: Refs;
  /** The membership mirror (§6.4, #217 c5b1). */
  mirror: Mirror;
  /** How many scope ends asked for the mirror's flush targets (#217 c5b1: only a request's own scope does). */
  flushes: number;
}

/** Options of the adapter's router in a cluster (#217 c3a). */
export interface RouterOptions {
  /** A seeded bug: replaces the classifier. */
  classify?: RouterHost["classify"];
  /** A seeded bug: replaces the committing shard's reservation of a remote write's keys. */
  reserve?: (dir: Directory) => RouterHost["reserve"];
  /** Ember's profile-sync hook, per shard (hook locality, §4.2). */
  onUserChange?: (shard: number, event: "create" | "update" | "delete", user: Record<string, unknown>) => void;
  /** A seeded bug: every shard runs the hook for every user it writes, home or not (no `homeUsersOnly`). */
  hooksEverywhere?: boolean;
  /**
   * Observes each registration of §6.2's `refAdd` (#217 c5a1) as shard `shard` starts it, before it is sent: a throw
   * fails it (a home that does not answer), and nothing is registered.
   */
  refAdd?: (shard: number, userId: string) => Promise<void>;
  /** D-77: false as when the app has an `account.create.before` hook. */
  writeFirst?: boolean;
  /** A seeded bug of the re-run (#217 c3b, `RouterHost.seeded`). */
  seeded?: RouterHost["seeded"];
  /** Seeded (#217 c5b1's arming): a transaction outside any request runs in no reservation scope (no `scoped`). */
  unscopedTx?: boolean;
  /** Seeded: the app's send callbacks are not deferred to the committing run (no `deferSends`). */
  eagerSends?: boolean;
  /**
   * Every transaction re-runs once (#217 c3b, §18 "a re-run of every audited transaction"): its first run records a
   * need that changes nothing (the router's `probe`), so it rolls back after running whole and runs again.
   */
  forceRerun?: boolean;
  /** Records every transaction and its runs (`Cluster.transactions`), forcing nothing. */
  countRuns?: boolean;
  /** #217 c5b3: every operation each shard's router routed, and where (`RouterHost.onRoute`). */
  trace?: (shard: number, t: RouteTrace) => void;
}

/** A transaction a shard's adapter opened (with `forceRerun` or `countRuns`), and how many runs it took. */
export interface TxRecord {
  shard: number;
  runs: number;
}

export interface Cluster {
  n: number;
  shards: Shard[];
  keys: KeySpec[];
  /** Per shard: real time plus `skew`, or exactly `at[i]` when set (a frozen clock the test moves). */
  clock: { skew: number[]; at: Array<number | undefined> };
  /** Decides each call's fault (none: delivered as is). */
  fault: (c: Call) => Fault | undefined;
  /** Holds a call before its delivery until the promise it returns settles (an interleaving, no timing). */
  hold: (c: Call) => Promise<void> | undefined;
  /** A test's deadline for the shards' bounded waits (a flush, D-96's lock): a promise; none, their 2 s. */
  deadline?: (of: AuthDeadline) => Promise<unknown> | undefined;
  /** Holds a call's answer after it ran at its target, before its sender gets it, until the promise settles (#217 c5a2; a remote op too, #411). */
  after: (c: Call) => Promise<void> | undefined;
  /** Every call the transport saw, with its outcome. */
  log: Array<Call & { outcome: "ok" | "lost" | "answer-lost" | "down" | "error" }>;
  /**
   * §4.2's assertion, seen by the transport (#217 c3b): every call sent while a transaction of its sender was open in the
   * sender's context. Empty in every test: a call there is refused by the sender before it is sent.
   */
  inTx: Call[];
  /** Every transaction the shards' adapters opened, with `router.forceRerun` or `router.countRuns`. */
  transactions: TxRecord[];
  down: Set<number>;
  /** The directory shard of a key. */
  dirOf(kind: string, key: string): Promise<number>;
  /**
   * Calls endpoint `name` on shard `i` as `Auth.api` does: its body's keys reserved first (§4.2, c2-1). With the router,
   * a failure it recorded (`AuthNotRoutable`, `AuthPartialCommit`, `AuthRemoteUnavailable`) is thrown, as the DO answers
   * it with a 500 whatever Better Auth made of it.
   */
  call(i: number, name: string, input: unknown): Promise<any>;
  /** A request to shard `i`'s Better Auth handler, as `Auth.handle` serves it (the router's failure: a 500 `{ code }`). */
  handle(i: number, request: Request): Promise<Response>;
  /** Runs `fn` on shard `i` in a reservation scope for `wanted` (the import's path). */
  inRequest<R>(i: number, wanted: Array<{ kind: string; key: string; owner?: string }>, fn: (s: Shard) => Promise<R>): Promise<R>;
  /** Runs every shard's alarm that is due (or all of them), as many rounds as asked. */
  alarms(o?: { rounds?: number; all?: boolean }): Promise<void>;
  crash(i: number): void;
  restart(i: number): Promise<void>;
  /** U1 and U2 over every shard's tables (§5.3); throws with the first violation. */
  invariants(): void;
  /** D's entry for a key, read at its directory shard. */
  entry(kind: string, key: string): Promise<Record<string, unknown> | undefined>;
  now(i: number): number;
}

export async function cluster(
  n: number,
  o: {
    config?: EmberAuthConfig;
    checkEveryStep?: boolean;
    /** A seeded bug: rewrites each commit-trigger statement (the directory's and the references', #217 c5a1). */
    mutateTrigger?: (stmt: string) => string;
    /** A seeded bug: rewrites each statement the shards run. */
    mutateSql?: (q: string) => string;
    /** The adapter's router (#217 c3a). */
    router?: RouterOptions;
    /**
     * False: no foreign key at all (as before #217 c5a1, when the org tier's references to `user` had to go by hand).
     * By default the N > 1 DDL (§6.2), without exactly those references.
     */
    withReferences?: boolean;
    /** Leaves the organization hooks' registration out (a seeded bug: the router's check before each create remains). */
    noRefHooks?: boolean;
    /** A seeded bug (#217 c5a2): a user delete leaves its meta tombstone unstamped (no `afterDelete`). */
    noStamp?: boolean;
    /**
     * #217 c5a2 (Mira r4898984246): the adapter asks for the stamp while the shard's refs do not exist, as `worker.ts`
     * would before its constructor built them. `"throw"` is the worker's wiring (`#ref()`); `"skip"`, the seeded `?.`.
     */
    refsMissing?: "throw" | "skip";
    /** No membership mirror (#217 c5b1): its tables, triggers and reads left out, as before it. */
    noMirror?: boolean;
    /**
     * A true N = 1 (#217 c5b3, D-97 m-2): one shard wired as the Auth DO with no layout (`worker.ts`): no placement,
     * directory, references, mirror or router, and `migrate()` without `shards`. Only `n = 1`, with no `router`.
     */
    plain?: boolean;
    /** A seeded bug (#217 c5b1): a request's membership changes are not sent before it answers (the alarm sends them). */
    noFlush?: boolean;
    /** Shard `i`'s own config in place of `config` (#407 m-1: a shard without sso). */
    configOf?: (i: number) => EmberAuthConfig | undefined;
    /** A seeded bug (#217 c5b1, m-B2): a membership write served for another shard does not flush the pair to it. */
    noServedFlush?: boolean;
    /** A seeded bug of #404's flush (`reservations.ts` `flushSeeded`). */
    flushSeeded?: "flush-skip-deleted" | "flush-served-k";
    /** The reserve's retry waits (`DirectoryHost.sleep`); none, real `setTimeout` sleeps. */
    sleep?: (ms: number) => Promise<void>;
    /**
     * D-94 (#217 c5b2): the replica spec's user columns and fingerprint, as `worker.ts` derives them; read at every
     * build, so a test changes them before a `restart` (which then re-runs the refs' DDL and records the version).
     */
    rep?: { columns: readonly string[] | null; version: string };
  } = {},
): Promise<Cluster> {
  // As production: with another number, a shard's buckets are not all in [0, 4096) (#473).
  if (!isAuthShardCount(n)) throw new Error(`directory-harness: the number of shards is a power of two from 1 to 64 (got ${n})`);
  if (o.plain && (n !== 1 || o.router)) throw new Error("directory-harness: plain is one shard with no router");
  const cfg = o.config ?? pluginsConfig();
  const placeKey = importPlaceKey(KEY);
  const k = await placeKey;
  const c: Cluster = {
    n,
    shards: [],
    keys: [],
    clock: { skew: Array.from({ length: n }, () => 0), at: Array.from({ length: n }, () => undefined) },
    fault: () => undefined,
    hold: () => undefined,
    after: () => undefined,
    log: [],
    inTx: [],
    transactions: [],
    down: new Set(),
    dirOf: async (kind, key) => (await place(k, `${kind}:${key}`)) % n,
    call: async (i, name, input) => {
      const s = live(i);
      const fn = s.api[name];
      if (!fn) throw new Error(`no endpoint ${name}`);
      const body = (input as { body?: unknown } | undefined)?.body;
      try {
        const headers = new Headers((input as { headers?: HeadersInit } | undefined)?.headers);
        const out = await routed(
          s,
          () => s.dir.inRequest(typeof fn.path === "string" ? bodyKeys(fn.path, body) : [], () => fn(input), true),
          (f) => {
            throw f;
          },
          apiKeyShardOf({ headers, body, n, apiKeyHeader: "x-api-key" }),
          `api ${name}`,
        );
        live(i);
        return out;
      } finally {
        step();
      }
    },
    handle: async (i, request) => {
      const s = live(i);
      const path = new URL(request.url).pathname.replace(/^\/api\/auth/, "");
      const body = request.method === "POST" ? await request.clone().json().catch(() => null) : null;
      try {
        const res = await routed(
          s,
          () => s.dir.inRequest(bodyKeys(path, body), () => s.auth.handler(request), true),
          (f, r) => (isAPIError(f) ? (r?.status === 503 ? r : busyAnswer(f)) : Response.json({ code: f.name, message: f.message }, { status: failureStatus(f) })),
          apiKeyShardOf({ headers: request.headers, n, apiKeyHeader: "x-api-key" }),
          `${request.method} ${new URL(request.url).pathname}`,
        );
        live(i);
        return res;
      } finally {
        step();
      }
    },
    inRequest: async (i, wanted, fn) => {
      const s = live(i);
      try {
        const out = await s.dir.inRequest(wanted, () => fn(s));
        live(i);
        return out;
      } finally {
        step();
      }
    },
    alarms: async (a = {}) => {
      for (let round = 0; round < (a.rounds ?? 1); round++) {
        await Promise.all(
          c.shards.map(async (s) => {
            if (c.down.has(s.self) || (!a.all && (s.alarmAt === null || s.alarmAt > c.now(s.self)))) return;
            s.alarmAt = null;
            await s.dir.alarm();
          }),
        );
        step();
      }
    },
    crash: (i) => void c.down.add(i),
    restart: async (i) => {
      c.down.delete(i);
      c.shards[i] = await build(i, c.shards[i]!.store);
    },
    invariants: () => invariants(c),
    entry: async (kind, key) => c.shards[await c.dirOf(kind, key)]!.store.peek(`SELECT * FROM "_ember_auth_dir" WHERE "kind" = ? AND "key" = ?`, kind, key)[0],
    now: (i) => c.clock.at[i] ?? Date.now() + c.clock.skew[i]!,
  };
  const step = () => {
    if (o.checkEveryStep !== false && !o.plain) c.invariants();
  };
  /** The DO's `#routed`: a failure the router recorded answers `answer(failure)`, whatever Better Auth made of it. */
  const routed = async <R>(s: Shard, fn: () => Promise<R>, answer: (f: Error, answered?: R) => R, apiKeyShard: number | undefined, flow: string): Promise<R> => {
    if (!s.router) return fn();
    // The flow as `worker.ts` names it (`POST /api/auth/...`, `api <endpoint>`): the router decides on some (§6.4).
    const out = await s.router.inRequest(fn, { apiKeyShard, flow });
    if (out.failure) return answer(out.failure, "value" in out ? out.value : undefined);
    if ("error" in out) throw out.error;
    return out.value;
  };
  const live = (i: number) => {
    if (c.down.has(i)) throw new Crashed(i);
    return c.shards[i]!;
  };

  /** The transport: shard `from`'s stub for `to`, through the fault plan, with structured-clone arguments. */
  const stub = (from: number, to: number): DirectoryRpc & RefsRpc => {
    const via = <A extends object, R>(op: Op, arg: A, handle: (s: Shard, a: A) => Promise<R>): Promise<R> => {
      const call = { from, to, op, arg: structuredClone(arg) as Record<string, unknown> };
      if (c.shards[from]?.router?.inTransaction()) c.inTx.push(call);
      const f = c.fault(call);
      const deliver = async () => {
        if (c.down.has(to) || c.down.has(from)) throw new Crashed(c.down.has(to) ? to : from);
        const r = await handle(c.shards[to]!, structuredClone(arg));
        step();
        return structuredClone(r);
      };
      const record = (outcome: Cluster["log"][number]["outcome"]) => void c.log.push({ ...call, outcome });
      return (async () => {
        try {
          if (f === "loss") throw new Error("lost in the network");
          if (typeof f === "object") await sleep(f.delay);
          await c.hold(call);
          const r = await deliver();
          await c.after(call);
          if (f === "duplicate") await deliver().catch(() => undefined);
          if (f === "lose-answer") throw new Error("the answer was lost");
          record("ok");
          return r;
        } catch (e) {
          record(f === "loss" ? "lost" : f === "lose-answer" ? "answer-lost" : e instanceof Crashed ? "down" : "error");
          throw e;
        }
      })();
    };
    return {
      reserve: (m) => via("reserve", m, (s, a) => s.dir.reserve(a)),
      queryKey: (m) => via("queryKey", m, (s, a) => s.dir.queryKey(a)),
      deliver: (m) => via("deliver", m, (s, a) => s.dir.deliver(a)),
      refAdd: (m) => via("refAdd", m, (s, a) => s.refs.refAdd(a)),
      repState: () => via("repState", {}, async (s) => s.refs.repState()),
    };
  };
  /** `Auth.remote` through the same transport and fault plan (#217 c3a). */
  const viaRemote = (from: number, to: number, m: RemoteOp): Promise<RemoteAnswer> => {
    const call = { from, to, op: "remote" as const, arg: structuredClone(m) as unknown as Record<string, unknown> };
    if (c.shards[from]?.router?.inTransaction()) c.inTx.push(call);
    const f = c.fault(call);
    const record = (outcome: Cluster["log"][number]["outcome"]) => void c.log.push({ ...call, outcome });
    const deliver = async () => {
      if (c.down.has(to) || c.down.has(from)) throw new Crashed(c.down.has(to) ? to : from);
      const target = c.shards[to]!;
      if (!target.router) throw new Error(`shard ${to} has no router`);
      await target.auth.$context;
      const r = await target.router.serve(structuredClone(m));
      step();
      return structuredClone(r);
    };
    return (async () => {
      try {
        if (f === "loss") throw new Error("lost in the network");
        if (typeof f === "object") await sleep(f.delay);
        await c.hold(call);
        const r = await deliver();
        await c.after(call);
        if (f === "duplicate") await deliver().catch(() => undefined);
        if (f === "lose-answer") throw new Error("the answer was lost");
        record("ok");
        return r;
      } catch (e) {
        record(f === "loss" ? "lost" : f === "lose-answer" ? "answer-lost" : e instanceof Crashed ? "down" : "error");
        throw e;
      }
    })();
  };

  let probes = 0;
  /** The router the adapter runs its transactions through, each one re-run once (`forceRerun`). */
  const forcing = (self: number, router: Router, force: boolean): Pick<Router, "wrap" | "transaction" | "joining" | "needsJoin"> => ({
    wrap: router.wrap,
    joining: router.joining,
    needsJoin: router.needsJoin,
    transaction: (go) => {
      const rec: TxRecord = { shard: self, runs: 0 };
      c.transactions.push(rec);
      const probe = `probe-${++probes}`;
      return router.transaction(async (check) => {
        // The first run records a need and runs whole; the wrapper rolls it back and runs it again.
        if (rec.runs++ === 0 && force) router.probe(probe);
        return go(check);
      });
    },
  });

  async function build(self: number, prior?: ReturnType<typeof sqlite>): Promise<Shard> {
    const gate = new Gate();
    const store = prior ?? sqlite(() => c.down.has(self), self, gate, o.mutateSql);
    let dir: Directory | undefined;
    let auth: ReturnType<typeof betterAuth> | undefined;
    const ro = o.router;
    // The re-run's pinned ids (#217 c3b), through the router created below.
    let pin: Router["pin"] | undefined;
    let registerOf: Router["refAdd"] | undefined;
    let deleteOf: Router["deleteUser"] | undefined;
    let refs: Refs | undefined;
    let mirror: Mirror | undefined;
    let writeFirst: () => boolean = () => false;
    const placement = createPlacement({
      n,
      self,
      placeKey: () => placeKey,
      pin: (model, v, draw) => (pin ? pin(model, v, draw) : draw()),
      // §6.2 (#217 c5a1): the organization hooks' registration, through the router (as the Auth DO does).
      ...(o.noRefHooks ? {} : { refAdd: (userId: string) => (registerOf ? registerOf(userId) : refs!.register(userId)) }),
      // #412: Better Auth's `deleteUser` routed by the user's home (as the Auth DO does).
      deleteUser: (userId, own) => (deleteOf ? deleteOf(userId, own) : own(userId).then(() => undefined)),
    });
    const router = ro
      ? createRouter({
          n,
          self,
          placeKey: () => placeKey,
          sql: store.sql,
          keys: () => dir!.keys,
          remote: (to, m) => viaRemote(self, to, m),
          reserve: ro.reserve ? (w, fn) => ro.reserve!(dir!)(w, fn) : (w, fn, to) => dir!.withKeys(w, fn, o.noServedFlush ? undefined : to),
          deadline: (of) => c.deadline?.(of),
          ...(ro.trace ? { onRoute: (t: RouteTrace) => ro.trace!(self, t) } : {}),
          reserved: (kind, key) => dir!.reserved(kind, key),
          sso: () => dir!.sso,
          ...(ro.unscopedTx ? {} : { scoped: <R>(fn: () => Promise<R>) => dir!.scoped(fn) }),
          ...(ro.classify ? { classify: ro.classify } : {}),
          refAdd: async (userId: string) => {
            await ro.refAdd?.(self, userId);
            await refs!.register(userId);
          },
          // As the Auth DO: Better Auth's own delete, unwrapped (seeded `delete-user-loop`: the wrapped one).
          deleteUser: async (userId: string) => {
            const a = (await auth!.$context).internalAdapter;
            return ro.seeded === "delete-user-loop" ? a.deleteUser(userId) : ownDeleteUser(a)!(userId);
          },
          refs: { registered: (u) => refs!.registered(u), registerHere: (u) => refs!.registerHere(u), copied: (ids) => refs!.copied(ids), referencing: (u) => refs!.referencing(u) },
          ...(o.noMirror ? {} : { mirror: { rows: (kind: "m" | "t", u: string) => mirror!.rows(kind, u), shown: (v: unknown) => mirror!.shown(v) } }),
          // D-77: off when asked, else from the hooks, the plugins' included, as the Auth DO decides (`worker.ts`).
          writeFirst: ro.writeFirst === false ? false : () => writeFirst(),
          ...(ro.seeded ? { seeded: ro.seeded } : {}),
          ...(ro.onUserChange
            ? {
                profileSync: {
                  read: async (id: string) => (await (await auth!.$context).internalAdapter.findUserById(id)) as Record<string, unknown> | null,
                  written: (event: "create" | "update" | "delete", user: Record<string, unknown>) => ro.onUserChange!(self, event, user),
                },
              }
            : {}),
        })
      : null;
    if (router) pin = (model, v, draw) => router.pin(model, v, draw);
    if (router) registerOf = (userId) => router.refAdd(userId);
    if (router) deleteOf = (userId, own) => router.deleteUser(userId, own);
    const sync = ro?.onUserChange;
    const options = resolveAuthOptions(o.configOf?.(self) ?? cfg, {
      project: "acme",
      secret: SECRET,
      baseURL: ORIGIN,
      database: doSqliteAdapter(store.executor, {
        ...(o.plain ? {} : { placement }),
        ...(o.plain ? {} : { directory: { keyColumns: (t) => dir!.keyColumns(t), prepareWrite: (t, row, prev, o) => dir!.prepareWrite(t, row, prev, o) } }),
        ...(o.plain ? {} : { ownWrites: <R>(fn: () => R, stmt?: string): R => (dir ? dir.own(fn, stmt) : fn()) }),
        ...(router ? { router: ro?.forceRerun || ro?.countRuns ? forcing(self, router, !!ro.forceRerun) : router } : {}),
        // As `worker.ts`: the refs are asked for, never optional (a missing one fails the delete closed).
        ...(o.noStamp || o.plain
          ? {}
          : {
              afterDelete: (t: string) => {
                const r = o.refsMissing ? undefined : refs;
                if (r) return r.afterDelete(t);
                if (o.refsMissing === "skip") return null;
                throw new Error("auth: the organization tier's references exist only on Auth shards (#217 c5a1)");
              },
            }),
      }),
      ...(o.plain ? {} : { shards: placement }),
      ...(sync ? { onUserChange: ro?.hooksEverywhere ? (event, user) => sync(self, event, user) : homeUsersOnly(n, self, (event, user) => sync(self, event, user)) } : {}),
    });
    const specs = tableSpecs(options);
    const shard = { self, store, alarmAt: null, router, flushes: 0 } as Shard;
    dir = createDirectory({
      ...(o.router?.seeded === "sso-no-seq" || o.router?.seeded === "sso-clock" ? { ssoSeeded: o.router.seeded } : {}),
      n,
      self,
      placeKey: () => placeKey,
      sql: store.sql,
      tx: store.tx,
      now: () => c.now(self),
      stub: (to) => stub(self, to),
      specs,
      arm: async (at) => {
        if (shard.alarmAt === null || at < shard.alarmAt) shard.alarmAt = at;
      },
      ...(router ? { need: (kind: string, key: string, owner: string) => router.needReservation(kind, key, owner), inTransaction: () => router.inTransaction() } : {}),
      apply: (msg) => refs!.apply(msg) || mirror!.apply(msg),
      prune: (now) => refs!.prune(now),
      pruneDue: (now) => refs!.pruneDue(now),
      nextPrune: () => refs!.nextPrune(),
      ...(o.noFlush ? {} : { flushTargets: (own: ReadonlyArray<readonly [number, number]>) => (shard.flushes++, mirror!.flushTargets(own)) }),
      flushDeadline: () => c.deadline?.("flush"),
      ...(o.flushSeeded ? { flushSeeded: o.flushSeeded } : {}),
      ...(o.sleep ? { sleep: o.sleep } : {}),
    });
    // `plain`: no directory around a request (the Auth DO with no layout has none), its queue's tables unmade.
    if (o.plain) dir = Object.assign(dir, { inRequest: <R>(_wanted: unknown, fn: () => Promise<R>) => fn() });
    refs = createRefs({ n, self, sql: store.sql, tx: store.tx, now: () => c.now(self), stub: (to) => stub(self, to), specs, rep: o.rep?.columns ?? null, deadline: (of) => c.deadline?.(of) });
    mirror = createMirror({ sql: store.sql, options });
    if (!prior) {
      migrate(store.sql, options, o.plain ? {} : o.withReferences === false ? { withReferences: false } : { shards: true });
      store.sql.exec(`CREATE TABLE IF NOT EXISTS "_ember_auth_meta" ("key" TEXT PRIMARY KEY, "value" TEXT NOT NULL)`);
      if (!o.plain) for (const stmt of [...DIRECTORY_TABLES_DDL, ...QUEUE_DDL, ...[...directoryTriggersDDL(specs, self), ...refsDDL(specs, self, o.rep?.columns ?? null), ...(o.noMirror ? [] : mirrorDDL(options, self)), ...(dir!.sso?.ddl() ?? [])].map(o.mutateTrigger ?? ((x) => x))]) store.sql.exec(stmt);
      for (const stmt of organizationGuardDDL(options)) store.sql.exec(stmt);
      // With a profile-sync hook: the user journal's triggers, as the Auth DO's boot installs them.
      if (sync) for (const stmt of userJournalDDL(options)) store.sql.exec(stmt);
    }
    if (o.rep) {
      // As the Auth DO's boot: the refs' triggers for the current columns, then the version (D-94's backfill). The DO
      // also arms its alarm at every boot; here the alarm is armed only at what is due (`nextPrune`, which holds the
      // backfill's cursor), so a test running due alarms sees a backfill that a change failed to arm.
      if (prior) await store.tx(() => { for (const stmt of refsDDL(specs, self, o.rep!.columns)) store.sql.exec(stmt); });
      await store.tx(() => refs!.repVersion(o.rep!.version));
      const due = refs.nextPrune();
      if (due !== null) shard.alarmAt = Math.min(shard.alarmAt ?? due, due);
    }
    if (!c.keys.length) c.keys = keySpecsOf(specs);
    // RC17: the send callbacks wrapped before `betterAuth()` reads the options, as the Auth DO does (`worker.ts`).
    if (router && !ro?.eagerSends) deferSends(options);
    const hooks = captureDatabaseHooks(options);
    if (router) writeFirst = writeFirstOf(hooks);
    auth = hooks.start(() => betterAuth(options));
    return Object.assign(shard, { auth, api: auth.api as unknown as Record<string, Endpoint>, dir, refs: refs!, mirror: mirror! });
  }

  for (let i = 0; i < n; i++) c.shards.push(await build(i));
  return c;
}

/**
 * §5.3's invariants over the whole cluster, read straight from each shard's SQLite:
 * - every row that holds a directory key has its binding (the commit triggers' promise);
 * - **U1**: at most one home holds K;
 * - **U2**: a home that holds K with binding b is named by D's entry as `(home, req) = (h, b)`, pending or active, and
 *   an active entry's `owner` is the holder's row id.
 */
export function invariants(c: Cluster): void {
  const holders = new Map<string, Array<{ home: number; owner: string; bid: string }>>();
  for (const s of c.shards) {
    for (const spec of c.keys) {
      // A shard whose config lacks the plugin has none of its tables (`configOf`).
      if (!s.store.peek(`SELECT 1 FROM sqlite_master WHERE "type" = 'table' AND "name" = ?`, spec.table).length) continue;
      for (const row of s.store.peek(`SELECT * FROM "${spec.table}"`)) {
        const key = keyOf(spec, row);
        if (key === null) continue;
        const owner = ownerOf(spec, row);
        const b = s.store.peek(`SELECT "owner", "bid" FROM "_ember_auth_bindings" WHERE "kind" = ? AND "key" = ?`, spec.kind, key)[0];
        if (!b || b.owner !== owner) throw new Error(`shard ${s.self}: ${spec.kind} ${JSON.stringify(key)} of row ${String(row.id)} has no binding of its own`);
        const k = `${spec.kind}\u0000${key}`;
        // A shared key (#406: a wallet's chains) is one holder per owner and shard, whatever its rows.
        const hs = holders.get(k) ?? [];
        if (!hs.some((x) => x.home === s.self && x.owner === owner)) holders.set(k, [...hs, { home: s.self, owner: String(owner), bid: String(b.bid) }]);
      }
    }
  }
  for (const [k, hs] of holders) {
    const [kind, key] = k.split("\u0000") as [string, string];
    if (hs.length > 1) throw new Error(`U1: ${kind} ${JSON.stringify(key)} is held by ${hs.length} rows (${hs.map((h) => `shard ${h.home}`).join(", ")})`);
    const h = hs[0]!;
    const d = c.shards.find((s) => s.store.peek(`SELECT 1 FROM "_ember_auth_dir" WHERE "kind" = ? AND "key" = ?`, kind, key).length);
    const e = d?.store.peek(`SELECT * FROM "_ember_auth_dir" WHERE "kind" = ? AND "key" = ?`, kind, key)[0];
    if (!e || e.home !== h.home || e.req !== h.bid) throw new Error(`U2: shard ${h.home} holds ${kind} ${JSON.stringify(key)} with binding ${h.bid}, the entry names ${e ? `shard ${String(e.home)}, ${String(e.req)}` : "nothing"}`);
    if (e.state === 2 && e.owner !== h.owner) throw new Error(`U2: the active entry of ${kind} ${JSON.stringify(key)} names owner ${String(e.owner)}, the holder's row is ${h.owner}`);
  }
  ssoInvariant(c);
}

/**
 * #217 c5b4 (D-99): the SSO domain index. On a provider's home, its rows are what its live `domain` derives (sso's own
 * parser, tldts' `getHostname`, run here apart from the index's); on every other shard, its rows with the messages
 * queued to it and not applied yet (past its watermark for the home), applied in order, are exactly the home's.
 */
export function ssoInvariant(c: Cluster): void {
  type State = Map<string, string>;
  const fmt = (raw: unknown, walk: unknown, at: unknown, seq: unknown, keys: unknown[]) => JSON.stringify([String(raw), Number(walk), Number(at), Number(seq), keys.map(String).sort()]);
  const rowsOf = (s: Shard, home: number): State => {
    const by = new Map<string, Record<string, unknown>[]>();
    for (const r of s.store.peek(`SELECT * FROM "${SSO_INDEX}" WHERE "home" = ?`, home)) by.set(String(r.pid), [...(by.get(String(r.pid)) ?? []), r]);
    const out: State = new Map();
    for (const [pid, rs] of by) {
      const r = rs[0]!;
      if (rs.some((x) => x.raw !== r.raw || x.walk !== r.walk || x.at !== r.at || x.seq !== r.seq)) throw new Error(`SSO index: shard ${s.self}'s rows of provider ${pid} disagree`);
      out.set(pid, fmt(r.raw, r.walk, r.at, r.seq, rs.map((x) => x.key)));
    }
    return out;
  };
  const parse = (raw: string) => {
    const es = raw.split(",").map((e) => e.trim()).filter(Boolean);
    const ds = es.map((e) => getHostname(e)?.toLowerCase() || null);
    return es.length && ds.every(Boolean) ? { keys: [...new Set(ds as string[])], walk: 1 } : { keys: [raw.trim().toLowerCase()], walk: 0 };
  };
  for (const h of c.shards) {
    const sso = h.dir.sso;
    if (!sso) continue;
    const own = rowsOf(h, h.self);
    const live = h.store.peek(`SELECT "id", "${sso.domain}" AS "d" FROM "${sso.table}"`);
    for (const p of live) {
      const got = own.get(String(p.id));
      const { keys, walk } = parse(String(p.d));
      const at = got && (JSON.parse(got) as unknown[]);
      if (!got || got !== fmt(p.d, walk, at![2], at![3], keys)) throw new Error(`SSO index: provider ${String(p.id)} on shard ${h.self} (domain ${JSON.stringify(p.d)}) is indexed there as ${got ?? "nothing"}`);
    }
    if (own.size !== live.length) throw new Error(`SSO index: shard ${h.self} indexes ${own.size} providers of its own, it holds ${live.length}`);
    // `at` never goes back on a home (#407 m-3): by `seq`, its providers' instants do not decrease.
    const ats = [...own.values()].map((v) => JSON.parse(v) as number[]).sort((a, b) => a[3]! - b[3]!).map((v) => v[2]!);
    if (ats.some((a, i) => i > 0 && a < ats[i - 1]!)) throw new Error(`SSO index: shard ${h.self}'s instants go back by seq: ${JSON.stringify(ats)}`);
    for (const t of c.shards) {
      if (t === h) continue;
      const state = rowsOf(t, h.self);
      const mark = Number(t.store.peek(`SELECT "seq" FROM "${QUEUE_TABLE}_in" WHERE "source" = ?`, h.self)[0]?.seq ?? 0);
      for (const q of h.store.peek(`SELECT "msg" FROM "${QUEUE_TABLE}" WHERE "target" = ? AND "seq" > ? ORDER BY "seq"`, t.self, mark)) {
        const m = JSON.parse(String(q.msg)) as { t: string; p: string; r: string; w: number; a: number; s: number; k: string[] };
        if (m.t !== SSO_SET) continue;
        if (m.k.length) state.set(m.p, fmt(m.r, m.w, m.a, m.s, m.k));
        else state.delete(m.p);
      }
      const a = JSON.stringify([...state].sort()), b = JSON.stringify([...own].sort());
      if (a !== b) throw new Error(`SSO index: shard ${t.self}'s copy of shard ${h.self}'s providers, with its queue applied, is ${a}, the home's is ${b}`);
    }
  }
}

/** A shard whose directory is not `d` (and, given `not`, none of those either). */
export const homeOtherThan = (n: number, d: number, not: number[] = []) => [...Array(n).keys()].find((i) => i !== d && !not.includes(i))!;
