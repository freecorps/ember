// Load generator for the auth re-measurement (docs/spikes/remote/auth-r7.md, issue #217). Deployed as
// `ember-bench-auth-loadgen` next to the target project. Same pattern as loadgen.js: every agent is a Durable Object
// (its own isolate, CPU and connection budget) that drives the target Ember Worker over its public workers.dev URL, so
// no number is bounded by a laptop's link. Each agent runs ONE client loop: a Worker invocation holds at most 6 open
// connections, so concurrency c means c agents, not c loops in one agent.
//
// POST /run  (Authorization: Bearer <LOADGEN_TOKEN>)  { target, tasks: Task[], hint? } → { results, coordinator }
// Every task waits until `startAt` (ms since epoch, Cloudflare's clock) so the agents of a step start together.
//   health    { n }                                 n sequential GET /health (connection and subrequest probe)
//   signUp    { users: [{email,password,name,ip}] } POST /api/auth/sign-up/email, one user after the other
//   signIn    { users, keepTokens }                 POST /api/auth/sign-in/email; keepTokens: return the session tokens
//   ok        { n, ip }                             n sequential GET /api/auth/ok (Worker → Auth DO baseline)
//   mint      { sessions: [{token, ip}] }           GET /api/auth/token once per session → JWTs (not timed)
//   token     { sessions, ips, durationMs, maxRequests }     GET /api/auth/token in a loop (JWT refresh)
//   sensitive { creds: [{jwt, shard}], fn, durationMs, maxRequests }  POST /api/mutation of a `sensitive` mutation
//   grants    { sessions: [{token, ip}] }           GET /api/auth/token once per session → its grant (`set-auth-grant`)
//   refresh   { sessions: [{token, ip, grant}], ips, durationMs, maxRequests, watch? }
//             GET /api/auth/token in a loop sending `x-ember-grant` (the Worker refresh, #217 b8), keeping each
//             session's newest grant; for the sessions in `watch` (indexes), the time of the last 200 and the first 401
//   signOut   { sessions: [{token, ip}], at }       POST /api/auth/sign-out per session at `at`; the time of each answer
// `ip` goes in the `x-bench-ip` header, which the bench project's auth config names as Better Auth's client-IP header:
// each synthetic user (and each refresh, from a pool of addresses) is its own client for Better Auth's per-IP rate
// limit, as real clients are. Addresses are from 198.18.0.0/15 (RFC 2544, benchmarking).
// Latencies are wall-clock ms (Date.now() advances with I/O).

import { DurableObject } from "cloudflare:workers";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const SAMPLE_CAP = 20000;

function stats() {
  const lat = [];
  const errors = {};
  let ok = 0;
  let failed = 0;
  return {
    okAt(ms) {
      ok++;
      if (lat.length < SAMPLE_CAP) lat.push(ms);
    },
    fail(key) {
      failed++;
      errors[key] = (errors[key] ?? 0) + 1;
    },
    out() {
      return { ok, failed, errors, lat };
    },
  };
}

const errKey = async (r) => {
  const text = await r.text().catch(() => "");
  return `${r.status} ${text.slice(0, 160)}`;
};

async function untilStart(startAt) {
  if (typeof startAt === "number") await sleep(Math.max(0, startAt - Date.now()));
}

async function runHealth(target, task) {
  const s = stats();
  const t0 = Date.now();
  for (let i = 0; i < task.n; i++) {
    const t = Date.now();
    try {
      const r = await fetch(`${target}/health`);
      await r.arrayBuffer();
      if (r.ok) s.okAt(Date.now() - t);
      else s.fail(`${r.status}`);
    } catch (e) {
      s.fail(String(e).slice(0, 160));
    }
  }
  return { ...s.out(), wallMs: Date.now() - t0 };
}

async function runSign(target, task, path) {
  const s = stats();
  const tokens = [];
  const startedAt = Date.now();
  for (const u of task.users) {
    const t = Date.now();
    try {
      const body = path === "sign-up" ? { email: u.email, password: u.password, name: u.name } : { email: u.email, password: u.password };
      const r = await fetch(`${target}/api/auth/${path}/email`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: target, "x-bench-ip": u.ip },
        body: JSON.stringify(body),
      });
      if (r.status === 200) {
        await r.arrayBuffer();
        const token = r.headers.get("set-auth-token");
        if (task.keepTokens && !token) s.fail("200 without set-auth-token");
        else {
          s.okAt(Date.now() - t);
          if (task.keepTokens) tokens.push({ email: u.email, token });
        }
      } else s.fail(await errKey(r));
    } catch (e) {
      s.fail(String(e).slice(0, 160));
    }
  }
  return { ...s.out(), startedAt, endedAt: Date.now(), ...(task.keepTokens ? { tokens } : {}) };
}

async function runOk(target, task) {
  const s = stats();
  const startedAt = Date.now();
  for (let i = 0; i < task.n; i++) {
    const t = Date.now();
    try {
      const r = await fetch(`${target}/api/auth/ok`, { headers: { "x-bench-ip": task.ip } });
      if (r.status === 200) {
        await r.arrayBuffer();
        s.okAt(Date.now() - t);
      } else s.fail(await errKey(r));
    } catch (e) {
      s.fail(String(e).slice(0, 160));
    }
  }
  return { ...s.out(), startedAt, endedAt: Date.now() };
}

async function runMint(target, task) {
  const jwts = [];
  const errors = {};
  for (const x of task.sessions) {
    try {
      const r = await fetch(`${target}/api/auth/token`, { headers: { authorization: `Bearer ${x.token}`, "x-bench-ip": x.ip } });
      if (r.status === 200) jwts.push((await r.json()).token ?? null);
      else {
        jwts.push(null);
        const k = await errKey(r);
        errors[k] = (errors[k] ?? 0) + 1;
      }
    } catch (e) {
      jwts.push(null);
      errors[String(e).slice(0, 160)] = (errors[String(e).slice(0, 160)] ?? 0) + 1;
    }
  }
  return { jwts, errors };
}

async function runToken(target, task) {
  const s = stats();
  const startedAt = Date.now();
  const end = startedAt + task.durationMs;
  let i = task.offset ?? 0;
  let issued = 0;
  while (Date.now() < end && issued < task.maxRequests) {
    const x = task.sessions[i % task.sessions.length];
    const ip = task.ips[(i * 7919) % task.ips.length];
    i++;
    issued++;
    const t = Date.now();
    try {
      const r = await fetch(`${target}/api/auth/token`, { headers: { authorization: `Bearer ${x.token}`, "x-bench-ip": ip } });
      if (r.status === 200) {
        const b = await r.json();
        if (typeof b.token === "string" && b.token.split(".").length === 3) s.okAt(Date.now() - t);
        else s.fail("200 without a JWT");
      } else s.fail(await errKey(r));
    } catch (e) {
      s.fail(String(e).slice(0, 160));
    }
  }
  return { ...s.out(), issued, capped: issued >= task.maxRequests, startedAt, endedAt: Date.now() };
}

async function runSensitive(target, task) {
  const s = stats();
  const startedAt = Date.now();
  const end = startedAt + task.durationMs;
  let i = task.offset ?? 0;
  let issued = 0;
  while (Date.now() < end && issued < task.maxRequests) {
    const c = task.creds[i % task.creds.length];
    i++;
    issued++;
    const t = Date.now();
    try {
      const r = await fetch(`${target}/api/mutation`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${c.jwt}` },
        body: JSON.stringify({ fn: task.fn, args: {}, shard: c.shard }),
      });
      if (r.status === 200) {
        const b = await r.json();
        if (b.ok) s.okAt(Date.now() - t);
        else s.fail(`200 ${JSON.stringify(b.error).slice(0, 160)}`);
      } else s.fail(await errKey(r));
    } catch (e) {
      s.fail(String(e).slice(0, 160));
    }
  }
  return { ...s.out(), issued, capped: issued >= task.maxRequests, startedAt, endedAt: Date.now() };
}

async function runGrants(target, task) {
  const grants = [];
  const errors = {};
  for (const x of task.sessions) {
    try {
      const r = await fetch(`${target}/api/auth/token`, { headers: { authorization: `Bearer ${x.token}`, "x-bench-ip": x.ip } });
      await r.arrayBuffer();
      const g = r.status === 200 ? r.headers.get("set-auth-grant") : null;
      grants.push(g || null);
      if (!g) errors[`${r.status} ${g === null ? "no set-auth-grant" : "empty set-auth-grant"}`] = (errors[`${r.status} ${g === null ? "no set-auth-grant" : "empty set-auth-grant"}`] ?? 0) + 1;
    } catch (e) {
      grants.push(null);
      errors[String(e).slice(0, 160)] = (errors[String(e).slice(0, 160)] ?? 0) + 1;
    }
  }
  return { grants, errors };
}

// The Worker refresh: the token loop of runToken, with each session's grant sent and replaced by the answer's.
// A 401 is expected only for a watched (signed-out) session; any other is an error.
async function runRefresh(target, task) {
  const s = stats();
  const startedAt = Date.now();
  const end = startedAt + task.durationMs;
  const grants = task.sessions.map((x) => x.grant ?? null);
  const watch = new Map((task.watch ?? []).map((i) => [i, { lastOk: null, firstUnauthorized: null, okAfterUnauthorized: 0, unauthorized: 0 }]));
  let grantsDropped = 0;
  let i = task.offset ?? 0;
  let issued = 0;
  while (Date.now() < end && issued < task.maxRequests) {
    const k = i % task.sessions.length;
    const x = task.sessions[k];
    const ip = task.ips[(i * 7919) % task.ips.length];
    i++;
    issued++;
    const t = Date.now();
    try {
      const headers = { authorization: `Bearer ${x.token}`, "x-bench-ip": ip };
      if (grants[k]) headers["x-ember-grant"] = grants[k];
      const r = await fetch(`${target}/api/auth/token`, { headers });
      const done = Date.now();
      const w = watch.get(k);
      const g = r.headers.get("set-auth-grant");
      if (g) grants[k] = g;
      else if (g === "") {
        // An empty `set-auth-grant`: drop the grant (§5.1).
        grants[k] = null;
        grantsDropped++;
      }
      if (r.status === 200) {
        const b = await r.json();
        if (typeof b.token === "string" && b.token.split(".").length === 3) s.okAt(done - t);
        else s.fail("200 without a JWT");
        if (w) {
          w.lastOk = done;
          if (w.firstUnauthorized !== null) w.okAfterUnauthorized++;
        }
      } else if (r.status === 401 && w) {
        await r.arrayBuffer();
        w.unauthorized++;
        if (w.firstUnauthorized === null) w.firstUnauthorized = t;
      } else s.fail(await errKey(r));
    } catch (e) {
      s.fail(String(e).slice(0, 160));
    }
  }
  return { ...s.out(), issued, capped: issued >= task.maxRequests, startedAt, endedAt: Date.now(), grantsDropped, watch: Object.fromEntries(watch) };
}

async function runSignOut(target, task) {
  await untilStart(task.at);
  const out = [];
  for (const x of task.sessions) {
    const t = Date.now();
    try {
      const r = await fetch(`${target}/api/auth/sign-out`, { method: "POST", headers: { authorization: `Bearer ${x.token}`, "x-bench-ip": x.ip, origin: target, "content-type": "application/json" }, body: "{}" });
      await r.arrayBuffer();
      out.push({ status: r.status, sentAt: t, answeredAt: Date.now() });
    } catch (e) {
      out.push({ status: 0, error: String(e).slice(0, 160), sentAt: t, answeredAt: Date.now() });
    }
  }
  return { signOuts: out };
}

async function colo() {
  try {
    const t = await (await fetch("https://cloudflare.com/cdn-cgi/trace")).text();
    return /colo=(\w+)/.exec(t)?.[1] ?? null;
  } catch {
    return null;
  }
}

export class Agent extends DurableObject {
  async run(target, task) {
    const where = await colo();
    const runners = {
      health: runHealth,
      signUp: (t, x) => runSign(t, x, "sign-up"),
      signIn: (t, x) => runSign(t, x, "sign-in"),
      ok: runOk,
      mint: runMint,
      token: runToken,
      sensitive: runSensitive,
      grants: runGrants,
      refresh: runRefresh,
      signOut: runSignOut,
    };
    try {
      if (!runners[task.kind]) throw new Error(`unknown task kind ${JSON.stringify(task.kind)}`);
      await untilStart(task.startAt);
      return { kind: task.kind, ...(await runners[task.kind](target, task)), colo: where };
    } catch (e) {
      return { kind: task.kind, failed: String(e && e.stack ? e.stack : e), colo: where };
    }
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (!env.LOADGEN_TOKEN || request.headers.get("authorization") !== `Bearer ${env.LOADGEN_TOKEN}`) return new Response("no", { status: 401 });
    if (url.pathname !== "/run" || request.method !== "POST") return new Response("not found", { status: 404 });
    const { target, tasks, hint } = await request.json();
    const results = await Promise.all(
      tasks.map((task, i) => {
        const id = env.AGENT.idFromName(`${task.agent ?? i}`);
        const stub = hint ? env.AGENT.get(id, { locationHint: hint }) : env.AGENT.get(id);
        return stub.run(target, task).catch((e) => ({ kind: task.kind, failed: String(e) }));
      }),
    );
    return Response.json({ results, coordinator: request.cf?.colo ?? null });
  },
};
