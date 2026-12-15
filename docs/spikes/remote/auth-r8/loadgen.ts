// R8's open-loop load generator (docs/spikes/remote/auth-shards-r8.md), extended from B1's `workers/authgen-b1.js`.
// Bundled by scripts/auth-r8.ts (esbuild, with `derive.ts`) and deployed as `ember-bench-auth-r8n<N>-loadgen` next
// to the target, or run on Miniflare in the dry run. Every agent is a Durable Object (`locationHint` from the
// request) that drives the target over its public URL. As B1's:
//   - fixed rate, not fixed concurrency: request k is sent at startAt + k * 1000 / rate whatever the earlier ones are
//     doing, up to MAX_INFLIGHT in flight (a Worker invocation holds at most 6 connections); a tick that finds them all
//     busy is `skipped` (the target is not keeping up), a tick the agent itself sends over LAG_MS late is `lagged` (the
//     agent's own delay), requests still in flight DRAIN_MS after the end are aborted and counted `late`;
//   - `start` stores the task and arms an alarm; the alarm runs the loop and stores the result, which `/collect` reads;
//   - per-minute buckets of completed operations (Cloudflare's per-minute counters divide by exact counts).
// New in R8:
//   - every completion is counted per Auth shard too (`okByShard`): the shard the request's user, session or email
//     names (derive.ts), so each shard's counters divide by its own operations;
//   - agents are partitioned by home shard (D-107, after run 1): a timed task names its `shard`, and its agent draws
//     only that shard's users (sessions, emails, credentials), so its in-flight cap is that shard's alone and a
//     saturated shard skips only its own ticks. Every tick is counted under its shard (`byShard`: offered, ok,
//     failed, skipped, late, latency histogram). `coupled: true` instead is run 1's shard-agnostic agent (one cap
//     for every shard), kept only for the local decoupling test's contrast;
//   - the Worker paths of `ember.refresh.mode: "worker"` (Q12, D-74): `prime` takes one DO-path grant per session of
//     the agent's slice and keeps them in the agent's storage; `getSessionW` and `refreshW` then send each session's
//     newest grant (`x-ember-grant`), which the Worker answers without the Auth DO;
//   - `timing`: the c4a-11 pairs (D-83), wrong-password sign-ins one at a time, the classes interleaved in a seeded
//     order, each from its own address, timed by this agent's clock (workerd's: it advances on I/O);
//   - `relay`: one request from the agent's location (the first contact of a fresh deployment, so Durable Objects
//     created by it are placed where the load comes from).
// New after the re-run's attempt 1 (auth-shards-r8-results.md, "Re-run, attempt 1"): its rW step aborted on 1,116
// lagged ticks of one agent, which were no lag at all: the agent's object was reset ≈ 150 s into the step and
// Cloudflare retried its alarm, which replayed the step from its start (every past tick "late") and lost the first
// invocation's counts with the object. Now:
//   - a retried alarm never replays a step: the alarm marks its attempt (`attempt:<step>`) before the load, and a
//     second attempt (or `isRetry`) reports `restarted` as a failed agent (the abort names it) and sends nothing;
//   - a loop behind its schedule still yields once per tick (`sleep(0)`), so completions land and the in-flight cap
//     is the target's, not the catch-up's (a burst that never yields skips every tick past the first 6);
//   - each result carries its timing (`timing`: when the alarm fired against when it was armed for, when the first
//     tick left against `startAt`, the first and last lagged tick), its errors per minute (`errorsByMinute`) and, for
//     `sensitive`, its failures per app shard (`failedByTarget`), so a lagging agent or a failing shard is named;
//   - the colo lookup runs beside the step, bounded (3 s), never before its first tick.
// New after D-110's N = 8 run (auth-shards-r8-results.md, "D-110's N = 8 run, attempt 1"): its timing agent ran its
// 3,000 sequential samples in one alarm invocation, and Cloudflare reset the object 899 s into it, the 15-minute limit
// on an alarm's wall time. Now `timing` runs in chunks: each alarm invocation stops starting samples after `chunkMs`
// (5 minutes remotely), stores its progress (`timing:<step>`: the next index, the samples, the statuses) and re-arms
// the alarm at once; the next invocation goes on from that index in the same seeded order. Each chunk marks its own
// attempt (`attempt:<step>:c<chunk>`), so a reset inside a chunk is still reported as `restarted`, never replayed.
// New for D-113 (auth-shards-r8.md "c4a-11: the timing pairs"): a timing class may name its users (`ids`, the
// orchestrator's per-shard balanced lists; without them, users 0 … count − 1 as before), and the result attributes every
// sample: per class, arrays parallel to `samples` with the user index (`ids`) and the sample's position in the seeded
// order (`pos`), and per class each user's directory and home shard as this agent derives them (`placements`), which the
// orchestrator checks against its own.
//
// POST /start   { target, hint, tasks: [{ agent, step, kind, ... }] }   → { results: [{ armed } | inline answer] }
// POST /collect { step, agents: [name] }                                 → { results: [result | null] }
// (Authorization: Bearer <LOADGEN_TOKEN> on both.)
//
// Task kinds (timed ones: { rate (/s), durationMs, startAt, seed, shard | coupled }; `seed` required, a positive
// integer; `shard` required at N > 1 unless `coupled`):
//   getSession  { key, users, run, n, placeKey? }    GET /api/auth/get-session, `x-ember-grant: none`: the DO path
//   refresh     { key, users, run, n, placeKey? }    GET /api/auth/token without a grant: the DO-path refresh
//   getSessionW { key, run, n, placeKey?, ids }      GET /api/auth/get-session with the session's newest grant
//   refreshW    { key, run, n, placeKey?, ids }      GET /api/auth/token with the session's newest grant
//   signIn      { run, users, password, ipBase, n, placeKey? }  POST /api/auth/sign-in/email of a random seeded user
//   signUp      { run, password, prefix, ipBase, n, placeKey? }  POST /api/auth/sign-up/email of a new user
//   lookup      { key, users, run, n, placeKey?, admin }  `Auth.lookupSession` of a random seeded session id
//   sensitive   { creds: [{ jwt, appShard, home }], fn }  POST /api/mutation of a `sensitive: true` mutation
//   timing      { run, n, placeKey?, classes: [{ cls, count, ids? }], perClass, ipBase }  (untimed loop; see above)
// Inline kinds (answered by /start): prime { key, run, n, placeKey?, ids } → { primed, errors }; mint { key, run,
// n, placeKey?, ids } → { jwts, errors }; relay { path, method?, headers?, body? } → { status, body }.
import { DurableObject } from "cloudflare:workers";
import { dirOf, emailOf, homeOf, ipOf, layoutOf, valueFor, valueOf, type Layout, type Placement, type UserClass } from "./derive.ts";

const MAX_INFLIGHT = 6;
const LAG_MS = 50;
const DRAIN_MS = 2000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Task = Record<string, any> & { kind: string; agent: string; step: string };
type Env = { AGENT: DurableObjectNamespace; LOADGEN_TOKEN?: string };

// Latency histogram: 1 ms buckets to 1 s, 10 ms to 10 s, one overflow. Mergeable across agents.
const bucketOf = (ms: number) => (ms < 1000 ? Math.floor(ms) : ms < 10000 ? 1000 + Math.floor((ms - 1000) / 10) : 1900);

/** One Auth shard's share of an agent's ticks (D-107): what it was offered, served, failed, skipped, left late. */
type ShardCounts = { offered: number; ok: number; failed: number; skipped: number; late: number; hist: Record<number, number> };
const minuteOf = (t: number) => new Date(t).toISOString().slice(0, 16);

function recorder() {
  const hist: Record<number, number> = {};
  const okByMinute: Record<string, number> = {};
  const okByShard: Record<number, number> = {};
  const byShard: Record<number, ShardCounts> = {};
  const errors: Record<string, number> = {};
  /** Failures per minute (any kind), and per target where the op has a second one (`sensitive`: the app shard). */
  const errorsByMinute: Record<string, number> = {};
  const failedByTarget: Record<string, number> = {};
  const n = { ok: 0, failed: 0, unattributed: 0, skipped: 0, lagged: 0, late: 0, maxLagMs: 0, firstLagAt: 0, lastLagAt: 0, grants: 0, renewals: 0 };
  const sh = (k: number) => (byShard[k] ??= { offered: 0, ok: 0, failed: 0, skipped: 0, late: 0, hist: {} });
  return {
    /** A tick, counted under the shard it targets (resolved before the in-flight check: a skip names its shard). */
    offer: (shard: number) => void sh(shard).offered++,
    ok(ms: number, t: number, shard: number) {
      n.ok++;
      const b = bucketOf(ms);
      hist[b] = (hist[b] ?? 0) + 1;
      const m = new Date(t).toISOString().slice(0, 16);
      okByMinute[m] = (okByMinute[m] ?? 0) + 1;
      okByShard[shard] = (okByShard[shard] ?? 0) + 1;
      const s = sh(shard);
      s.ok++;
      s.hist[b] = (s.hist[b] ?? 0) + 1;
    },
    /** A failed op; `shard` null when the tick never resolved a shard (a coupled agent's draw that threw). */
    fail(k: string, shard: number | null, target?: string) {
      n.failed++;
      errors[k] = (errors[k] ?? 0) + 1;
      const m = minuteOf(Date.now());
      errorsByMinute[m] = (errorsByMinute[m] ?? 0) + 1;
      if (target !== undefined) failedByTarget[target] = (failedByTarget[target] ?? 0) + 1;
      if (shard === null) n.unattributed++;
      else sh(shard).failed++;
    },
    skip(shard: number) {
      n.skipped++;
      sh(shard).skipped++;
    },
    /** A tick due at `due`, sent `ms` late by this agent. */
    lag(ms: number, due: number) {
      if (ms > n.maxLagMs) n.maxLagMs = ms;
      if (ms > LAG_MS) {
        n.lagged++;
        n.firstLagAt ||= due;
        n.lastLagAt = due;
      }
    },
    late(shard: number, count = 1) {
      n.late += count;
      sh(shard).late += count;
    },
    grant: () => void n.grants++,
    renewal: () => void n.renewals++,
    out: () => ({ ...n, errors, errorsByMinute, failedByTarget, hist, okByMinute, okByShard, byShard }),
  };
}
type Rec = ReturnType<typeof recorder>;

const errKey = async (r: Response) => `${r.status} ${(await r.text().catch(() => "")).slice(0, 120)}`;

/** A seeded xorshift, so agents do not all pick the same users. */
function rng(seed: number) {
  let x = seed >>> 0 || 1;
  return () => {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    return (x >>> 0) / 4294967296;
  };
}

/** Draws before a partitioned agent gives up on its shard (a shard with no user of the step is the orchestrator's bug). */
const MAX_DRAWS = 10_000;
/** Seeded users' placements, per isolate and layout: an agent redraws until its shard's user, so each is derived once. */
const placements = new Map<string, Map<number, Placement>>();

/**
 * One tick of an op: its target shard (`home`), resolved before the request, and the request itself (`go`), which
 * records into `rec` under that shard.
 */
type Prepared = { home: number; go: (rec: Rec) => Promise<void> };
type Op = { next: () => Promise<Prepared>; ipUsed: () => number };

/**
 * The task's op. `want`: the agent's shard (D-107: agents are partitioned by home shard, so every tick of an agent
 * targets its shard), or undefined for a shard-agnostic agent (`coupled`, the decoupling test's contrast only).
 * `signal` aborts a request at the drain deadline; `atEnd`: what the op leaves for the end of its step (the
 * Worker-path grants, written once, not per request).
 */
async function makeOp(target: string, task: Task, layout: Layout, want: number | undefined, seed: number, signal: AbortSignal, storage: DurableObjectStorage, atEnd: Array<() => Promise<void>>): Promise<Op> {
  const rand = rng(seed);
  let k = 0;
  let ipK = 0;
  const ipUsed = () => ipK;
  const user = () => Math.floor(rand() * task.users);
  const memoKey = `${task.run}:${layout.n}:${task.placeKey ?? ""}`;
  const memo = placements.get(memoKey) ?? new Map<number, Placement>();
  placements.set(memoKey, memo);
  const placementOf = async (i: number): Promise<Placement> => {
    let p = memo.get(i);
    if (!p) memo.set(i, (p = await homeOf(layout, task.run, i)));
    return p;
  };
  /** A seeded user, uniform over the agent's shard's users (rejection: the same users' distribution as a uniform draw). */
  const draw = async (): Promise<{ i: number; at: Placement }> => {
    for (let d = 0; d < MAX_DRAWS; d++) {
      const i = user();
      const at = await placementOf(i);
      if (want === undefined || at.home === want) return { i, at };
    }
    throw new Error(`no seeded user on shard ${want} in ${MAX_DRAWS} draws`);
  };
  switch (task.kind) {
    case "getSession":
    case "refresh": {
      const path = task.kind === "refresh" ? "token" : "get-session";
      return {
        ipUsed,
        async next() {
          const { i, at } = await draw();
          return {
            home: at.home,
            async go(rec) {
              const token = await valueFor(task.key, at, i, "t");
              const headers: Record<string, string> = { authorization: `Bearer ${token}` };
              // The client's `fresh`: Q12's DO path (a renewal). `/token` without a grant is the DO-path refresh.
              if (task.kind === "getSession") headers["x-ember-grant"] = "none";
              const t = performance.now();
              const t0 = Date.now();
              const r = await fetch(`${target}/api/auth/${path}`, { headers, signal });
              if (r.status !== 200) return rec.fail(await errKey(r), at.home);
              const b = (await r.json().catch(() => null)) as any;
              const good = task.kind === "refresh" ? typeof b?.token === "string" && b.token.split(".").length === 3 : typeof b?.session?.id === "string";
              if (!good) return rec.fail(`200 without ${task.kind === "refresh" ? "a JWT" : "a session"}`, at.home);
              if (r.headers.get("set-auth-grant")) rec.grant();
              rec.ok(performance.now() - t, t0, at.home);
            },
          };
        },
      };
    }
    case "getSessionW":
    case "refreshW": {
      // The agent's sessions (`ids`, all on its shard: the orchestrator split them by home), in turn; each session's
      // newest grant (from `prime`, then from every answer).
      const path = task.kind === "refreshW" ? "token" : "get-session";
      const ids = task.ids as number[];
      const grants = ((await storage.get<Record<number, string>>("grants")) ?? {}) as Record<number, string>;
      let next = Math.floor(rand() * ids.length);
      // The grants renewed during the step are written back once, at its end (in the drain, before the result): the
      // next Worker-path step of this agent starts from the newest ones, never from `prime`'s, even after an eviction.
      atEnd.push(() => storage.put("grants", grants));
      return {
        ipUsed,
        async next() {
          const i = ids[next++ % ids.length]!;
          const at = await placementOf(i);
          return {
            home: at.home,
            async go(rec) {
              const token = await valueFor(task.key, at, i, "t");
              const headers: Record<string, string> = { authorization: `Bearer ${token}` };
              const g = grants[i];
              if (g) headers["x-ember-grant"] = g;
              else rec.renewal();
              const t = performance.now();
              const t0 = Date.now();
              const r = await fetch(`${target}/api/auth/${path}`, { headers, signal });
              if (r.status !== 200) return rec.fail(await errKey(r), at.home);
              const b = (await r.json().catch(() => null)) as any;
              const good = task.kind === "refreshW" ? typeof b?.token === "string" && b.token.split(".").length === 3 : typeof b?.session?.id === "string";
              if (!good) return rec.fail(`200 without ${task.kind === "refreshW" ? "a JWT" : "a session"}`, at.home);
              const ng = r.headers.get("set-auth-grant");
              if (ng) {
                grants[i] = ng;
                rec.grant();
              } else if (ng === "") delete grants[i];
              rec.ok(performance.now() - t, t0, at.home);
            },
          };
        },
      };
    }
    case "lookup":
      return {
        ipUsed,
        async next() {
          const { i, at } = await draw();
          return {
            home: at.home,
            async go(rec) {
              const sid = await valueFor(task.key, at, i, "s");
              const t = performance.now();
              const t0 = Date.now();
              // No `origin` header, on purpose: the shim answers `/_bench/*` before Better Auth's handler (its own
              // `x-bench-token` check only), so no origin/CSRF check applies to this GET. The dry run's lk was all ok.
              const r = await fetch(`${target}/api/auth/_bench/lookup`, { headers: { "x-bench-token": task.admin, "x-bench-sid": sid }, signal });
              if (r.status !== 200) return rec.fail(await errKey(r), at.home);
              const b = (await r.json().catch(() => null)) as any;
              if (!b?.found) return rec.fail("session not found", at.home);
              rec.ok(performance.now() - t, t0, at.home);
            },
          };
        },
      };
    case "signIn":
      // Charged to the user's home (its email's directory shard: `here` users are homed there), where the session is
      // written; the pad's lookup and the limiter's `consume` on other shards are the op's secondary calls.
      return {
        ipUsed,
        async next() {
          const { i, at } = await draw();
          return {
            home: at.home,
            async go(rec) {
              const email = emailOf(task.run, i);
              const ip = ipOf(task.ipBase, ipK++);
              const t = performance.now();
              const t0 = Date.now();
              const r = await fetch(`${target}/api/auth/sign-in/email`, {
                method: "POST",
                headers: { "content-type": "application/json", origin: target, "x-bench-ip": ip },
                body: JSON.stringify({ email, password: task.password }),
                signal,
              });
              if (r.status !== 200) return rec.fail(await errKey(r), at.home);
              await r.arrayBuffer();
              if (!r.headers.get("set-auth-token")) return rec.fail("200 without set-auth-token", at.home);
              rec.ok(performance.now() - t, t0, at.home);
            },
          };
        },
      };
    case "signUp":
      // A new user's shard is known before the request: its email's directory shard D (`dirOf`), where the user, its
      // directory entry and its session are created (D-c3). The slot is charged to D; the limiter's `consume` on the
      // address's shard is a secondary call, as for sign-in. A partitioned agent draws candidate emails (its own
      // `prefix`, a counter) until one's D is its shard: D is uniform under the keyed hash, so each shard gets 1/N of
      // the rate, as the shard-agnostic agents gave it. Emails are unique: `task.prefix` is unique per agent, step and
      // orchestrator process (the orchestrator appends its nonce and the agent's index), and `k` counts this agent's
      // candidates, sent or rejected, so no (prefix, k) repeats. They differ from the seeded users' `bench-<run>-<i>`
      // on purpose: a sign-up creates a new user. Its shard is `dirOf` of the very email it sends, the hash the server
      // places it by. Addresses take their own counter, one per request sent.
      return {
        ipUsed,
        async next() {
          for (let d = 0; d < MAX_DRAWS; d++) {
            const c = k++;
            const email = `bench-${task.run}-${task.prefix}-${c}@example.com`;
            const home = await dirOf(layout, email);
            if (want !== undefined && home !== want) continue;
            return {
              home,
              async go(rec) {
                const ip = ipOf(task.ipBase, ipK++);
                const t = performance.now();
                const t0 = Date.now();
                const r = await fetch(`${target}/api/auth/sign-up/email`, {
                  method: "POST",
                  headers: { "content-type": "application/json", origin: target, "x-bench-ip": ip },
                  body: JSON.stringify({ email, password: task.password, name: `bench ${task.prefix} ${c}` }),
                  signal,
                });
                if (r.status !== 200) return rec.fail(await errKey(r), home);
                await r.arrayBuffer();
                if (!r.headers.get("set-auth-token")) return rec.fail("200 without set-auth-token", home);
                rec.ok(performance.now() - t, t0, home);
              },
            };
          }
          throw new Error(`no sign-up email on shard ${want} in ${MAX_DRAWS} draws`);
        },
      };
    case "sensitive":
      // `creds`: the orchestrator's, split by the session's home shard (the Auth shard the check's `lookupSession` asks).
      return {
        ipUsed,
        async next() {
          const c = task.creds[Math.floor(rand() * task.creds.length)];
          return {
            home: c.home,
            async go(rec) {
              const t = performance.now();
              const t0 = Date.now();
              const r = await fetch(`${target}/api/mutation`, {
                method: "POST",
                headers: { "content-type": "application/json", authorization: `Bearer ${c.jwt}` },
                body: JSON.stringify({ fn: task.fn, args: {}, shard: c.appShard }),
                signal,
              });
              if (r.status !== 200) return rec.fail(await errKey(r), c.home, c.appShard);
              const b = (await r.json().catch(() => null)) as any;
              if (!b?.ok) return rec.fail(`200 ${JSON.stringify(b?.error ?? null).slice(0, 120)}`, c.home, c.appShard);
              rec.ok(performance.now() - t, t0, c.home);
            },
          };
        },
      };
    default:
      throw new Error(`unknown task kind ${JSON.stringify(task.kind)}`);
  }
}

/** The agent's shard: `shard` (a partitioned agent, D-107), or undefined for a `coupled` one (shard-agnostic). */
function wantOf(task: Task, layout: Layout): number | undefined {
  if (task.coupled === true) return undefined;
  if (layout.n === 1) return 0;
  if (!(Number.isInteger(task.shard) && task.shard >= 0 && task.shard < layout.n)) throw new Error(`task ${task.agent}/${task.step}: a shard in [0, ${layout.n}) is required (or coupled: true)`);
  return task.shard;
}

/**
 * The open loop. A partitioned agent (D-107) targets one shard: its in-flight cap is that shard's, so a saturated shard
 * skips only its own agents' ticks. A `coupled` agent (the shard-agnostic agent of run 1, kept for the decoupling
 * test's contrast) resolves each tick's target before its cap check, so its skips are still counted per shard; its
 * cap is shared by every shard it draws from.
 */
async function runFixedRate(target: string, task: Task, layout: Layout, storage: DurableObjectStorage, alarmAt: number) {
  const rec = recorder();
  const interval = 1000 / task.rate;
  const start = task.startAt;
  const end = start + task.durationMs;
  const drain = new AbortController();
  const atEnd: Array<() => Promise<void>> = [];
  const want = wantOf(task, layout);
  const op = await makeOp(target, task, layout, want, task.seed, drain.signal, storage, atEnd);
  let inflight = 0;
  let k = 0;
  const pending = new Map<Promise<void>, number>();
  await sleep(Math.max(0, start - Date.now()));
  let loopAt = 0;
  for (;;) {
    const due = start + k * interval;
    if (due >= end) break;
    const now = Date.now();
    if (due > now) await sleep(due - now);
    // Behind its schedule: still one yield per tick, so the requests in flight complete as they would have and the
    // in-flight cap below measures the target (without it a catch-up burst skips every tick past the first 6).
    else await sleep(0);
    loopAt ||= Date.now();
    rec.lag(Date.now() - due, due);
    k++;
    // A coupled agent draws the tick's target first (so a skip names its shard); a partitioned agent's is its own.
    let prep: Prepared | null = null;
    if (want === undefined) {
      try {
        prep = await op.next();
      } catch (e) {
        // No shard to charge: counted in `failed` and `unattributed`, and in the agent's total `offered` (k, already
        // incremented), never in a shard's `byShard` counts. So Σ byShard.offered + unattributed = offered.
        rec.fail(String(e).slice(0, 120), null);
        continue;
      }
    }
    const home = prep ? prep.home : want!;
    rec.offer(home);
    if (inflight >= MAX_INFLIGHT) {
      rec.skip(home);
      continue;
    }
    inflight++;
    const p: Promise<void> = (prep ? prep.go(rec) : op.next().then((x) => x.go(rec)))
      .catch((e) => (drain.signal.aborted ? rec.late(home) : rec.fail(String(e).slice(0, 120), home)))
      .finally(() => {
        inflight--;
        pending.delete(p);
      });
    pending.set(p, home);
  }
  const timer = setTimeout(() => drain.abort(), Math.max(0, end + DRAIN_MS - Date.now()));
  // Bounded: the abort reaches the fetches only, so an op stuck elsewhere (its HMAC derivation, a body read) cannot
  // hold the alarm past the drain deadline and a second; what is still pending then counts as late.
  const bound = new Promise<"timeout">((ok) => setTimeout(() => ok("timeout"), Math.max(0, end + DRAIN_MS + 1_000 - Date.now())));
  const settled = await Promise.race([Promise.allSettled([...pending.keys()]).then(() => "settled" as const), bound]);
  clearTimeout(timer);
  if (settled === "timeout") {
    for (const shard of pending.values()) rec.late(shard);
    pending.clear();
  }
  const r = rec.out();
  // When this agent ran against when it should have (D-107's re-run, attempt 1): the abort names a lagging agent.
  const timing = { alarmFor: task.alarmFor ?? null, alarmAt, alarmLateMs: typeof task.alarmFor === "number" ? alarmAt - task.alarmFor : null, loopAt: loopAt || null, loopLateMs: loopAt ? loopAt - start : null, firstLagAt: r.firstLagAt || null, lastLagAt: r.lastLagAt || null };
  const out = { ...r, timing, offered: k, seed: task.seed, startedAt: start, endedAt: Date.now(), ...(want !== undefined ? { shard: want } : { coupled: true }), ...(task.ipBase !== undefined ? { ipBase: task.ipBase, ipUsed: op.ipUsed() } : {}) };
  for (const f of atEnd) await f();
  return out;
}

/**
 * The c4a-11 pairs: `perClass` wrong-password sign-ins per class, one at a time, in a seeded interleaved order, each
 * from its own address. Every sample is the request's wall time on this agent's clock, in ms.
 */
type TimingProgress = { next: number; k: number; chunk: number; samples: Record<string, number[]>; statuses: Record<string, number>; chunkEnds: number[]; ids?: Record<string, number[]>; pos?: Record<string, number[]> };
/** A timing chunk's default wall budget: far from the 15-minute alarm limit, with one sample's worst case to spare. */
const TIMING_CHUNK_MS = 300_000;

/**
 * One chunk of the pairs: from `p.next` in the seeded order until the order ends or `chunkMs` of wall time has passed
 * since the alarm fired (a sample in flight finishes). Returns the result when the order is done, else null (the
 * caller stores `p` and re-arms).
 */
async function runTiming(target: string, task: Task, layout: Layout, p: TimingProgress, alarmAt: number) {
  const chunkMs = typeof task.chunkMs === "number" && task.chunkMs > 0 ? task.chunkMs : TIMING_CHUNK_MS;
  const rand = rng(task.seed);
  const order: Array<{ cls: UserClass; i: number }> = [];
  // A class's users: its `ids` (D-113's balanced lists), else users 0 … count − 1; cycled, so each is sampled as often.
  const classes = task.classes as Array<{ cls: UserClass; count: number; ids?: number[] }>;
  for (const c of classes) for (let j = 0; j < task.perClass; j++) order.push({ cls: c.cls, i: Array.isArray(c.ids) && c.ids.length ? c.ids[j % c.ids.length]! : j % c.count });
  for (let j = order.length - 1; j > 0; j--) {
    const x = Math.floor(rand() * (j + 1));
    [order[j], order[x]] = [order[x]!, order[j]!];
  }
  const { samples, statuses } = p;
  const ids = (p.ids ??= {});
  const pos = (p.pos ??= {});
  const wrong = `wrong-${task.seed}-password`;
  while (p.next < order.length) {
    if (Date.now() - alarmAt >= chunkMs) {
      p.chunkEnds.push(p.next);
      p.chunk++;
      return null;
    }
    const { cls, i } = order[p.next]!;
    const t = performance.now();
    const r = await fetch(`${target}/api/auth/sign-in/email`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: target, "x-bench-ip": ipOf(task.ipBase, p.k++) },
      body: JSON.stringify({ email: emailOf(task.run, i, cls), password: wrong }),
    });
    await r.arrayBuffer();
    const ms = performance.now() - t;
    statuses[`${cls} ${r.status}`] = (statuses[`${cls} ${r.status}`] ?? 0) + 1;
    (samples[cls] ??= []).push(+ms.toFixed(3));
    (ids[cls] ??= []).push(i);
    (pos[cls] ??= []).push(p.next);
    p.next++;
  }
  // Each user's shards as this agent derives them (dir; home: null for an `unknown` email, which has none).
  const placements: Record<string, Record<number, { dir: number; home: number | null }>> = {};
  for (const c of classes)
    for (const i of new Set(ids[c.cls] ?? [])) {
      const at = await homeOf(layout, task.run, i, c.cls);
      (placements[c.cls] ??= {})[i] = { dir: at.dir, home: c.cls === "unknown" ? null : at.home };
    }
  return { samples, statuses, ids, pos, placements, seed: task.seed, chunks: p.chunk + 1, chunkEnds: p.chunkEnds };
}

async function runPrime(target: string, task: Task, layout: Layout, storage: DurableObjectStorage) {
  const grants: Record<number, string> = {};
  const errors: Record<string, number> = {};
  for (const i of task.ids as number[]) {
    const { value: token } = await valueOf(task.key, layout, task.run, i, "t");
    const r = await fetch(`${target}/api/auth/get-session`, { headers: { authorization: `Bearer ${token}`, "x-ember-grant": "none" } }).catch((e) => e as Error);
    if (r instanceof Error) {
      errors[String(r).slice(0, 120)] = (errors[String(r).slice(0, 120)] ?? 0) + 1;
      continue;
    }
    const g = r.status === 200 ? r.headers.get("set-auth-grant") : null;
    await r.arrayBuffer();
    if (g) grants[i] = g;
    else errors[`${r.status} ${g === null ? "no set-auth-grant" : "empty"}`] = (errors[`${r.status} ${g === null ? "no set-auth-grant" : "empty"}`] ?? 0) + 1;
  }
  await storage.put("grants", grants);
  return { kind: "prime", primed: Object.keys(grants).length, errors };
}

async function runMint(target: string, task: Task, layout: Layout) {
  const jwts: Array<string | null> = [];
  const errors: Record<string, number> = {};
  for (const i of task.ids as number[]) {
    try {
      const { value: token } = await valueOf(task.key, layout, task.run, i, "t");
      const r = await fetch(`${target}/api/auth/token`, { headers: { authorization: `Bearer ${token}` } });
      if (r.status === 200) jwts.push(((await r.json()) as any).token ?? null);
      else {
        jwts.push(null);
        const e = await errKey(r);
        errors[e] = (errors[e] ?? 0) + 1;
      }
    } catch (e) {
      jwts.push(null);
      errors[String(e).slice(0, 120)] = (errors[String(e).slice(0, 120)] ?? 0) + 1;
    }
  }
  return { kind: "mint", jwts, errors };
}

/**
 * The agent's colo (Cloudflare's trace); none in the dry run (`local`: no Internet request from Miniflare). Bounded: a
 * slow trace answers null, never holds a step (the alarm starts it beside the step's loop).
 */
async function colo(task: Task): Promise<string | null> {
  if (task.local) return null;
  try {
    return /colo=(\w+)/.exec(await (await fetch("https://cloudflare.com/cdn-cgi/trace", { signal: AbortSignal.timeout(3_000) })).text())?.[1] ?? null;
  } catch {
    return null;
  }
}

export class Agent extends DurableObject<Env> {
  /** Stores the task and arms the alarm; `prime`, `mint` and `relay` run inline. */
  async start(target: string, task: Task) {
    if (task.kind === "relay") {
      const r = await fetch(`${target}${task.path}`, { method: task.method ?? "GET", headers: task.headers ?? {}, ...(task.body ? { body: JSON.stringify(task.body) } : {}) });
      return { kind: "relay", status: r.status, body: (await r.text()).slice(0, 2000), colo: await colo(task) };
    }
    const layout = await layoutOf(task.n ?? 1, task.placeKey);
    if (task.kind === "prime") return { ...(await runPrime(target, task, layout, this.ctx.storage)), colo: await colo(task) };
    if (task.kind === "mint") return { ...(await runMint(target, task, layout)), colo: await colo(task) };
    if (!Number.isInteger(task.seed) || task.seed <= 0) throw new Error(`task ${task.agent}/${task.step}: a positive integer seed is required`);
    // A malformed task fails its arm, not every request of its step.
    if ((task.kind === "getSessionW" || task.kind === "refreshW") && !(Array.isArray(task.ids) && task.ids.length)) throw new Error(`task ${task.agent}/${task.step}: ${task.kind} needs ids`);
    if (task.kind !== "timing") wantOf(task, layout);
    if (task.kind === "timing" && !(Array.isArray(task.classes) && task.classes.length && task.classes.every((c: any) => (Array.isArray(c?.ids) ? c.ids.length > 0 && c.ids.every((i: unknown) => Number.isInteger(i) && (i as number) >= 0) : Number.isInteger(c?.count) && c.count > 0))))
      throw new Error(`task ${task.agent}/${task.step}: timing needs classes, each with ids or a positive count`);
    if (task.kind === "sensitive" && !(Array.isArray(task.creds) && task.creds.length && task.creds.every((c: any) => typeof c?.jwt === "string" && typeof c?.appShard === "string"))) throw new Error(`task ${task.agent}/${task.step}: sensitive needs creds ({ jwt, appShard, home })`);
    const alarmFor = Math.max(Date.now() + 50, (task.startAt ?? Date.now()) - 3000);
    await this.ctx.storage.put("task", { target, task: { ...task, alarmFor } });
    const stale = [...(await this.ctx.storage.list({ prefix: `attempt:${task.step}:c` })).keys()];
    await this.ctx.storage.delete([`result:${task.step}`, `attempt:${task.step}`, `timing:${task.step}`, ...stale]);
    await this.ctx.storage.setAlarm(alarmFor);
    return { armed: true };
  }
  override async alarm(info?: { retryCount?: number; isRetry?: boolean }) {
    const alarmAt = Date.now();
    const job = await this.ctx.storage.get<{ target: string; task: Task }>("task");
    if (!job) return;
    const { target, task } = job;
    // A timing task's progress across its chunks (none before its first chunk); its chunk names the attempt's key.
    const progress = task.kind === "timing" ? ((await this.ctx.storage.get<TimingProgress>(`timing:${task.step}`)) ?? { next: 0, k: 0, chunk: 0, samples: {}, statuses: {}, chunkEnds: [] }) : null;
    const attemptKey = progress && progress.chunk > 0 ? `attempt:${task.step}:c${progress.chunk}` : `attempt:${task.step}`;
    let rearmed = false;
    // Disarmed whatever happens below (one `finally` for every path, the restart's included): a retried alarm must never
    // run the step's load again. Only a reset of the object skips the `finally`, and that is the restart case below.
    try {
      // The attempt, marked before any load: an alarm that runs again for the same task (its first invocation was cut
      // short: the object reset, Cloudflare retried the alarm) must not replay the step. Its first invocation's counts
      // went with the object, so the agent reports the restart as its failure, which the orchestrator's abort names.
      const attempt = ((await this.ctx.storage.get<number>(attemptKey)) ?? 0) + 1;
      await this.ctx.storage.put(attemptKey, attempt);
      let result: Record<string, unknown> | null;
      if (attempt > 1 || info?.isRetry === true) {
        const into = typeof task.startAt === "number" ? alarmAt - task.startAt : null;
        const restarted = { attempt, retryCount: info?.retryCount ?? null, at: new Date(alarmAt).toISOString(), intoStepMs: into };
        result = { kind: task.kind, restarted, ...(progress ? { chunk: progress.chunk, samplesDone: progress.next } : {}), failedAgent: `restarted: its alarm ran again (attempt ${attempt}${info?.retryCount !== undefined ? `, retry ${info.retryCount}` : ""}) ${into === null ? "" : `${(into / 1000).toFixed(1)} s into the step `}after its object was reset; the first invocation's counts were lost with it`, shard: task.shard ?? null };
        result.colo = await colo(task).catch(() => null);
      } else {
        try {
          const layout = await layoutOf(task.n ?? 1, task.placeKey);
          // Beside the step, never before its first tick (bounded anyway).
          const where = colo(task);
          if (progress) {
            const done = await runTiming(target, task, layout, progress, alarmAt);
            result = done ? { kind: "timing", ...done, colo: await where } : null;
            if (!done) {
              // The next chunk: its progress stored, this chunk's attempt marker dropped (the next chunk marks its own),
              // then the alarm re-armed at once (one implicit transaction). The colo lookup is the last chunk's.
              await this.ctx.storage.put(`timing:${task.step}`, progress);
              await this.ctx.storage.delete(attemptKey);
              await this.ctx.storage.setAlarm(Date.now());
              rearmed = true;
              await where.catch(() => null);
            }
          } else result = { kind: task.kind, ...(await runFixedRate(target, task, layout, this.ctx.storage, alarmAt)), colo: await where };
        } catch (e) {
          result = { kind: task.kind, failedAgent: String(e && (e as Error).stack ? (e as Error).stack : e).slice(0, 400) };
        }
      }
      // A chunk that re-armed has no result yet.
      if (result === null) return;
      // A failed write leaves a marker (a small one, which a full write's failure does not imply), so `/collect`
      // answers "lost", not null.
      try {
        await this.ctx.storage.put(`result:${task.step}`, result);
      } catch (e) {
        await this.ctx.storage.put(`result:${task.step}`, { kind: task.kind, failedAgent: `result write failed: ${String(e).slice(0, 200)}` }).catch(() => {});
      }
    } finally {
      if (!rearmed) await this.ctx.storage.delete("task");
    }
  }
  async result(step: string) {
    return (await this.ctx.storage.get(`result:${step}`)) ?? null;
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (!env.LOADGEN_TOKEN || request.headers.get("authorization") !== `Bearer ${env.LOADGEN_TOKEN}`) return new Response("no", { status: 401 });
    if (request.method !== "POST") return new Response("not found", { status: 404 });
    const body = (await request.json()) as any;
    const stubOf = (name: string) => env.AGENT.get(env.AGENT.idFromName(name), body.hint ? { locationHint: body.hint } : undefined) as unknown as Agent;
    if (url.pathname === "/start") {
      // Each task alone, the stub made inside its own promise: a bad hint or task fails that agent, not the batch.
      const results = await Promise.all((body.tasks as Task[]).map((t) => Promise.resolve().then(() => stubOf(t.agent).start(body.target, t)).catch((e: unknown) => ({ failedAgent: String(e) }))));
      return Response.json({ results, coordinator: (request as any).cf?.colo ?? null });
    }
    if (url.pathname === "/collect") {
      const results = await Promise.all((body.agents as string[]).map((a) => Promise.resolve().then(() => stubOf(a).result(body.step)).catch((e: unknown) => ({ failedAgent: String(e) }))));
      return Response.json({ results });
    }
    return new Response("not found", { status: 404 });
  },
};
