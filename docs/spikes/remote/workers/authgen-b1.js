// Open-loop load generator for B1 (docs/spikes/remote/auth-b1.md, issue #217). Deployed as
// `ember-bench-auth-b1-loadgen` next to the target. Same idea as authgen.js (every agent is a Durable Object in `enam`
// that drives the target over its public workers.dev URL), with three differences:
//   - fixed rate, not fixed concurrency: an agent sends request k at start + k / rate, whatever the earlier ones are
//     doing, up to MAX_INFLIGHT in flight (a Worker invocation holds at most 6 connections); a tick that finds them all
//     busy is counted as `skipped`: this agent's requests to the target are taking longer than MAX_INFLIGHT / rate
//     (500 ms at 12/s), so the target, or the path to it, is not keeping up. A tick the agent itself sends late (its own
//     loop behind schedule by more than LAG_MS) is counted as `lagged`, the agent-side cause, so the two can be told
//     apart; requests still in flight DRAIN_MS after the step's end are aborted and counted as `late`, not served;
//   - long steps: `start` stores the task and arms an alarm at `startAt`; the alarm runs the loop and stores the result,
//     which `/collect` reads, so no HTTP request is held open for a 10-minute step;
//   - per-minute buckets of completed operations, so Cloudflare's per-minute DO counters divide by exact counts.
//
// POST /start   { target, hint, tasks: [{ agent, step, kind, ...}] }   → { armed }
// POST /collect { step, agents: [name] }                                 → { results: [result | null] }
// (Authorization: Bearer <LOADGEN_TOKEN> on both.)
//
// Task kinds (every one: { rate (/s), durationMs, startAt, seed }; `rate` may be fractional: request k is due at
// startAt + k * 1000 / rate, so the offered count is rate * duration whatever the rate; `seed` is required):
//   getSession { key, users }          GET /api/auth/get-session, Bearer the seeded session token of a random user < users
//   refresh    { key, users }          GET /api/auth/token (the DO-path refresh), same tokens; OK = 200 with a 3-part JWT
//   signIn     { run, users, password, ipBase }   POST /api/auth/sign-in/email of a random seeded user
//   signUp     { run, password, prefix, ipBase }  POST /api/auth/sign-up/email of a new user `bench-<run>-<prefix>-<k>`
//   sensitive  { creds: [{ jwt, shard }], fn }    POST /api/mutation of a `sensitive: true` mutation
//   lookup     { key, users, admin }   GET /api/auth/_bench/lookup: `Auth.lookupSession` of a random seeded session id
//   ok         { limited, ipBase }     GET /api/auth/ok; `limited`: with `x-bench-limit: 1`, which the bench config's
//                                      rate-limit rule turns into a limited request (one limiter `consume`)
//   mint       { key, ids: [i] }       GET /api/auth/token once per user (not timed) → { jwts }
// Client addresses come from 198.18.0.0/15 (RFC 2544): `ipBase` + a counter, one per request for sign-in and sign-up
// (Better Auth's per-IP limit is 3 per 10 s there), from a pool for `ok`. Users are drawn uniformly at random, from
// the task's own `seed` (the orchestrator draws a fresh one per task and records it).
// Seeded credentials are derived, never sent: token(i) = alnum32(HMAC-SHA256(key, "t:" + i)), as the bench app's seed
// route derives them (docs/spikes/remote/auth-b1/shim.ts) and scripts/auth-b1.ts does; alnum32 takes bytes below 248
// only (rejection sampling, so every character is uniform over 62), from HMAC(key, label), then HMAC(key, label#1), ….

import { DurableObject } from "cloudflare:workers";

const MAX_INFLIGHT = 6;
/** A send this far behind its due time is the agent's own lag, not the target's. */
const LAG_MS = 50;
/** Requests still in flight this long after the step's end are aborted (`late`): the next minute is not this step's. */
const DRAIN_MS = 2000;
const ALPHA = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
const enc = new TextEncoder();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function derive(key, label) {
  let s = "";
  for (let c = 0; s.length < 32; c++) {
    const b = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(c ? `${label}#${c}` : label)));
    for (const x of b) {
      if (x >= 248) continue; // 248 = 4 × 62: the bytes above would favour the first 8 characters
      s += ALPHA[x % 62];
      if (s.length === 32) break;
    }
  }
  return s;
}
const hmac = (secret) => crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);

// Latency histogram: 1 ms buckets to 1 s, 10 ms to 10 s, one overflow. Mergeable across agents.
const bucketOf = (ms) => (ms < 1000 ? Math.floor(ms) : ms < 10000 ? 1000 + Math.floor((ms - 1000) / 10) : 1900);

function recorder() {
  const hist = {};
  const okByMinute = {};
  const errors = {};
  let ok = 0;
  let failed = 0;
  let skipped = 0;
  let lagged = 0;
  let late = 0;
  let maxLagMs = 0;
  let grants = 0;
  return {
    ok(ms, t) {
      ok++;
      const b = bucketOf(ms);
      hist[b] = (hist[b] ?? 0) + 1;
      const m = new Date(t).toISOString().slice(0, 16);
      okByMinute[m] = (okByMinute[m] ?? 0) + 1;
    },
    fail(k) {
      failed++;
      errors[k] = (errors[k] ?? 0) + 1;
    },
    skip() {
      skipped++;
    },
    lag(ms) {
      if (ms > maxLagMs) maxLagMs = ms;
      if (ms > LAG_MS) lagged++;
    },
    late() {
      late++;
    },
    grant() {
      grants++;
    },
    out() {
      return { ok, failed, skipped, lagged, late, maxLagMs, grants, errors, hist, okByMinute };
    },
  };
}

const errKey = async (r) => `${r.status} ${(await r.text().catch(() => "")).slice(0, 120)}`;

/** Draws from a seeded xorshift so agents do not all pick the same users. */
function rng(seed) {
  let x = seed >>> 0 || 1;
  return () => {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    return (x >>> 0) / 4294967296;
  };
}
const ipOf = (base, n) => {
  const v = base + (n % 131072);
  return `198.${18 + ((v >> 16) & 1)}.${(v >> 8) & 255}.${v & 255}`;
};

/** One request of the task; resolves to undefined, records into `rec`. `signal` aborts it at the drain deadline. */
async function makeOp(target, task, seed, signal) {
  const rand = rng(seed);
  const key = task.key ? await hmac(task.key) : null;
  let n = 0;
  const user = () => Math.floor(rand() * task.users);
  switch (task.kind) {
    case "getSession":
    case "refresh": {
      const path = task.kind === "refresh" ? "token" : "get-session";
      return async (rec) => {
        const token = await derive(key, `t:${user()}`);
        const t = Date.now();
        const r = await fetch(`${target}/api/auth/${path}`, { headers: { authorization: `Bearer ${token}` }, signal });
        if (r.status !== 200) return rec.fail(await errKey(r));
        const b = await r.json().catch(() => null);
        const good = task.kind === "refresh" ? typeof b?.token === "string" && b.token.split(".").length === 3 : typeof b?.session?.id === "string";
        if (!good) return rec.fail(`200 without ${task.kind === "refresh" ? "a JWT" : "a session"}`);
        if (r.headers.get("x-bench-grant") === "1") rec.grant();
        rec.ok(Date.now() - t, t);
      };
    }
    case "lookup":
      // The Auth DO's own part of a `sensitive` check (`Auth.lookupSession` by session id), for a random seeded session.
      return async (rec) => {
        const sid = await derive(key, `s:${user()}`);
        const t = Date.now();
        const r = await fetch(`${target}/api/auth/_bench/lookup`, { headers: { "x-bench-token": task.admin, "x-bench-sid": sid }, signal });
        if (r.status !== 200) return rec.fail(await errKey(r));
        const b = await r.json().catch(() => null);
        if (!b?.found) return rec.fail("session not found");
        rec.ok(Date.now() - t, t);
      };
    case "signIn":
      return async (rec) => {
        const i = user();
        const t = Date.now();
        const r = await fetch(`${target}/api/auth/sign-in/email`, {
          method: "POST",
          headers: { "content-type": "application/json", origin: target, "x-bench-ip": ipOf(task.ipBase, n++) },
          body: JSON.stringify({ email: `bench-${task.run}-${i}@example.com`, password: task.password }),
          signal,
        });
        if (r.status !== 200) return rec.fail(await errKey(r));
        await r.arrayBuffer();
        if (!r.headers.get("set-auth-token")) return rec.fail("200 without set-auth-token");
        rec.ok(Date.now() - t, t);
      };
    case "signUp":
      // `task.prefix` is unique per agent, step and orchestrator process (scripts/auth-b1.ts), so `k` restarting at 0
      // in a re-run never repeats an email.
      return async (rec) => {
        const k = n++;
        const t = Date.now();
        const r = await fetch(`${target}/api/auth/sign-up/email`, {
          method: "POST",
          headers: { "content-type": "application/json", origin: target, "x-bench-ip": ipOf(task.ipBase, k) },
          body: JSON.stringify({ email: `bench-${task.run}-${task.prefix}-${k}@example.com`, password: task.password, name: `bench ${task.prefix} ${k}` }),
          signal,
        });
        if (r.status !== 200) return rec.fail(await errKey(r));
        await r.arrayBuffer();
        if (!r.headers.get("set-auth-token")) return rec.fail("200 without set-auth-token");
        rec.ok(Date.now() - t, t);
      };
    case "sensitive":
      return async (rec) => {
        const c = task.creds[Math.floor(rand() * task.creds.length)];
        const t = Date.now();
        const r = await fetch(`${target}/api/mutation`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${c.jwt}` },
          body: JSON.stringify({ fn: task.fn, args: {}, shard: c.shard }),
          signal,
        });
        if (r.status !== 200) return rec.fail(await errKey(r));
        const b = await r.json().catch(() => null);
        if (!b?.ok) return rec.fail(`200 ${JSON.stringify(b?.error ?? null).slice(0, 120)}`);
        rec.ok(Date.now() - t, t);
      };
    case "ok":
      return async (rec) => {
        const t = Date.now();
        const headers = { "x-bench-ip": ipOf(task.ipBase, n++ % 1000) };
        if (task.limited) headers["x-bench-limit"] = "1";
        const r = await fetch(`${target}/api/auth/ok`, { headers, signal });
        if (r.status !== 200) return rec.fail(await errKey(r));
        await r.arrayBuffer();
        rec.ok(Date.now() - t, t);
      };
    default:
      throw new Error(`unknown task kind ${JSON.stringify(task.kind)}`);
  }
}

async function runFixedRate(target, task, seed) {
  const rec = recorder();
  const interval = 1000 / task.rate;
  const start = task.startAt;
  const end = start + task.durationMs;
  const drain = new AbortController();
  const op = await makeOp(target, task, seed, drain.signal);
  let inflight = 0;
  let k = 0;
  const pending = new Set();
  await sleep(Math.max(0, start - Date.now()));
  for (;;) {
    const due = start + k * interval;
    if (due >= end) break;
    const now = Date.now();
    if (due > now) await sleep(due - now);
    rec.lag(Date.now() - due);
    k++;
    if (inflight >= MAX_INFLIGHT) {
      rec.skip();
      continue;
    }
    inflight++;
    const p = op(rec)
      .catch((e) => (drain.signal.aborted ? rec.late() : rec.fail(String(e).slice(0, 120))))
      .finally(() => {
        inflight--;
        pending.delete(p);
      });
    pending.add(p);
  }
  // Wait for the stragglers until DRAIN_MS after the end, then abort them: a completion in the next minute would be
  // counted against this step's operations and the next step's DO time.
  const timer = setTimeout(() => drain.abort(), Math.max(0, end + DRAIN_MS - Date.now()));
  await Promise.allSettled([...pending]);
  clearTimeout(timer);
  return { ...rec.out(), offered: k, seed, startedAt: start, endedAt: Date.now() };
}

async function runMint(target, task) {
  const key = await hmac(task.key);
  const jwts = [];
  const errors = {};
  for (const i of task.ids) {
    try {
      const token = await derive(key, `t:${i}`);
      const r = await fetch(`${target}/api/auth/token`, { headers: { authorization: `Bearer ${token}` } });
      if (r.status === 200) jwts.push((await r.json()).token ?? null);
      else {
        jwts.push(null);
        const k = await errKey(r);
        errors[k] = (errors[k] ?? 0) + 1;
      }
    } catch (e) {
      jwts.push(null);
      errors[String(e).slice(0, 120)] = (errors[String(e).slice(0, 120)] ?? 0) + 1;
    }
  }
  return { jwts, errors };
}

async function colo() {
  try {
    return /colo=(\w+)/.exec(await (await fetch("https://cloudflare.com/cdn-cgi/trace")).text())?.[1] ?? null;
  } catch {
    return null;
  }
}

export class Agent extends DurableObject {
  /** Stores the task and arms the alarm; `mint` runs inline (short, untimed). */
  async start(target, task) {
    // `mint` runs inline: `/start` returns its JWTs, so the orchestrator reads them from its answer.
    if (task.kind === "mint") return { kind: "mint", ...(await runMint(target, task)), colo: await colo() };
    // Without its own seed every agent would draw the same users in the same order.
    if (!Number.isInteger(task.seed) || task.seed <= 0) throw new Error(`task ${task.agent}/${task.step}: a positive integer seed is required`);
    await this.ctx.storage.put("task", { target, task });
    await this.ctx.storage.delete(`result:${task.step}`);
    await this.ctx.storage.setAlarm(Math.max(Date.now() + 50, task.startAt - 3000));
    return { armed: true };
  }
  async alarm() {
    const job = await this.ctx.storage.get("task");
    if (!job) return;
    const { target, task } = job;
    let result;
    try {
      const where = await colo();
      result = { kind: task.kind, ...(await runFixedRate(target, task, task.seed)), colo: where };
    } catch (e) {
      result = { kind: task.kind, failedAgent: String(e && e.stack ? e.stack : e).slice(0, 400) };
    }
    // The task is disarmed whatever happens to the write: a retried alarm must never run the step's load again. A
    // lost result shows as a missing one, which the orchestrator refuses.
    try {
      await this.ctx.storage.put(`result:${task.step}`, result);
    } finally {
      await this.ctx.storage.delete("task");
    }
  }
  async result(step) {
    return (await this.ctx.storage.get(`result:${step}`)) ?? null;
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (!env.LOADGEN_TOKEN || request.headers.get("authorization") !== `Bearer ${env.LOADGEN_TOKEN}`) return new Response("no", { status: 401 });
    if (request.method !== "POST") return new Response("not found", { status: 404 });
    const body = await request.json();
    const stubOf = (name) => env.AGENT.get(env.AGENT.idFromName(name), body.hint ? { locationHint: body.hint } : undefined);
    if (url.pathname === "/start") {
      const results = await Promise.all(body.tasks.map((t) => stubOf(t.agent).start(body.target, t).catch((e) => ({ failedAgent: String(e) }))));
      return Response.json({ results, coordinator: request.cf?.colo ?? null });
    }
    if (url.pathname === "/collect") {
      const results = await Promise.all(body.agents.map((a) => stubOf(a).result(body.step).catch((e) => ({ failedAgent: String(e) }))));
      return Response.json({ results });
    }
    return new Response("not found", { status: 404 });
  },
};
