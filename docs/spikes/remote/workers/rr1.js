// R-r1 bench Worker (#220; docs/spikes/remote/replicated-rr1.md, driven by scripts/replicated-rr1.ts).
//
// The head read exactly as docs/design/replicated-snapshots.md D-r8 states it, and nothing of slice 2:
//   - a Cache API entry whose `Expires` is the R2 read time + headTtl (default 3 s);
//   - an isolate memo that expires with the entry (its age comes from the entry's read time);
//   - single-flight per key and isolate.
// Every Durable Object (`Target`) reports, with each read, which layer served it, its isolate (a random id drawn on
// the isolate's first request), the colo it runs in, and the isolate's R2 GET counter. The Worker entry drives the
// reads itself (`POST /drive`) so a burst leaves from one colo within a millisecond, not across the internet.
//
// Bindings: TARGET (Durable Object, SQLite-backed; it never writes storage), BUCKET (R2), BENCH_TOKEN (secret),
// RR1_LOCAL ("1" on Miniflare: the colo lookup is skipped).

import { DurableObject } from "cloudflare:workers";

const DEFAULT_TTL_MS = 3_000;

// ------------------------------------------------------------------ isolate state (module scope = one per isolate)

let isolateId = null;
let isolateStartedAt = 0;
const counters = { r2Gets: 0, cacheMatches: 0, cacheHits: 0, cachePuts: 0, cacheErrors: 0, memoHits: 0, inflightJoins: 0 };
/** key → { body, readAt, expires } */
const memo = new Map();
/** key → Promise<result> (single-flight) */
const inflight = new Map();
let coloPromise = null;

function isolate() {
  // Random values cannot be drawn in global scope: lazily, on the isolate's first request.
  if (!isolateId) {
    isolateId = crypto.randomUUID().slice(0, 8);
    isolateStartedAt = Date.now();
  }
  return isolateId;
}

/** The colo this code runs in (a Durable Object has no `request.cf`): one trace request per isolate. */
function colo(env) {
  if (env.RR1_LOCAL === "1") return Promise.resolve("local");
  // A failed lookup clears the cached promise, so one transient error does not stick to the isolate.
  coloPromise ??= fetch("https://cloudflare.com/cdn-cgi/trace")
    .then((r) => r.text())
    .then((t) => /^colo=(\w+)$/m.exec(t)?.[1] ?? "unknown")
    .catch(() => {
      coloPromise = null;
      return "error";
    });
  return coloPromise;
}

const cacheUrl = (host, key) => `https://${host}/__rr1/head/${encodeURIComponent(key)}`;
/** Slice 2's key (#362): a fixed host the app does not own, scoped per app by `global:main`'s id. */
const FIXED_HOST = "ember-replicas.invalid";
const fixedHeadUrl = (scope) => `https://${FIXED_HOST}/${scope}/head`;
/** The cache key of a head read: slice 2's fixed `.invalid` key with `o.fixedScope`, else the request's host. */
const headCacheUrl = (o, key) => (o.fixedScope ? fixedHeadUrl(o.fixedScope) : cacheUrl(o.cacheHost, key));

/**
 * D-r8's head read. `o.cache === false` skips the Cache API (the memo-only fallback). The result says which layer
 * served it: "memo", "inflight" (joined another read of this isolate), "cache" or "r2".
 */
async function readHead(env, key, o) {
  const ttlMs = o.ttlMs ?? DEFAULT_TTL_MS;
  const now = Date.now();
  const m = memo.get(key);
  if (m && now < m.expires) {
    counters.memoHits++;
    return { source: "memo", readAt: m.readAt, bytes: m.body.length };
  }
  const running = inflight.get(key);
  if (running) {
    counters.inflightJoins++;
    const r = await running;
    return { ...r, source: "inflight", joined: r.source };
  }
  const p = (async () => {
    const req = new Request(headCacheUrl(o, key));
    const errors = [];
    if (o.cache !== false) {
      try {
        counters.cacheMatches++;
        const hit = await caches.default.match(req);
        const readAt = hit ? Number(hit.headers.get("x-rr1-read-at")) || Date.parse(hit.headers.get("date") ?? "") : 0;
        // expiresRound "up": the entry may outlive headTtl by < 1 s, so its exact read time decides (M5).
        if (hit && o.expiresRound === "up" && Date.now() >= readAt + ttlMs) {
          counters.cacheStaleRejected = (counters.cacheStaleRejected ?? 0) + 1;
          errors.push("stale entry rejected");
        } else if (hit && o.fixedScope && hit.headers.get("x-rr1-key") !== key) {
          // One fixed key serves every round: an entry left by an earlier round's head is never served for this one.
          counters.cacheForeignRejected = (counters.cacheForeignRejected ?? 0) + 1;
          errors.push("entry of another key rejected");
        } else if (hit) {
          counters.cacheHits++;
          const body = await hit.text();
          // The memo expires with the entry: its age is the entry's, not this match's.
          memo.set(key, { body, readAt, expires: readAt + ttlMs });
          return { source: "cache", readAt, bytes: body.length, stale: Date.now() >= readAt + ttlMs };
        }
      } catch (e) {
        counters.cacheErrors++;
        errors.push(`match: ${e?.message ?? e}`);
      }
    }
    const readAt = Date.now(); // the R2 read's time: the GET starts now, so the age bound is conservative
    counters.r2Gets++;
    const obj = await env.BUCKET.get(key);
    if (!obj) throw new Error(`head missing: ${key}`);
    const body = await obj.text();
    const expires = readAt + ttlMs;
    memo.set(key, { body, readAt, expires });
    // An HTTP date has whole seconds: written as is, `toUTCString()` truncates, so the entry lives (headTtl - 1 s,
    // headTtl]. "up" rounds to the next second; the reader then rejects an entry by its exact read time.
    const expiresHeader = o.expiresRound === "up" ? Math.ceil(expires / 1000) * 1000 : expires;
    if (o.cache !== false) {
      try {
        await caches.default.put(
          req,
          new Response(body, {
            headers: {
              "content-type": "application/json",
              date: new Date(readAt).toUTCString(),
              expires: new Date(expiresHeader).toUTCString(),
              "x-rr1-read-at": String(readAt),
              "x-rr1-key": key,
            },
          }),
        );
        counters.cachePuts++;
      } catch (e) {
        counters.cacheErrors++;
        errors.push(`put: ${e?.message ?? e}`);
      }
    }
    return { source: "r2", readAt, bytes: body.length, ...(errors.length ? { cacheErrors: errors } : {}) };
  })();
  inflight.set(key, p);
  try {
    return await p;
  } finally {
    if (inflight.get(key) === p) inflight.delete(key);
  }
}

/** One cache probe step, from wherever it runs (a Durable Object or the Worker entry). */
async function cacheProbe(o) {
  // `o.url`: an explicit cache key (slice 2's fixed `.invalid` host); otherwise the request's host.
  const req = new Request(o.url ?? cacheUrl(o.cacheHost, `probe/${o.key}`));
  const out = { step: o.step };
  if (o.step === "put") {
    try {
      const now = Date.now();
      await caches.default.put(
        req,
        new Response(o.value, { headers: { date: new Date(now).toUTCString(), expires: new Date(now + 120_000).toUTCString(), "x-rr1-read-at": String(now) } }),
      );
      out.putOk = true;
    } catch (e) {
      out.putOk = false;
      out.putError = String(e?.message ?? e);
    }
  }
  try {
    const hit = await caches.default.match(req);
    out.hit = !!hit;
    out.value = hit ? await hit.text() : null;
    out.valueMatches = hit ? out.value === o.value : false;
  } catch (e) {
    out.hit = false;
    out.matchError = String(e?.message ?? e);
  }
  return out;
}

// ------------------------------------------------------------------ the target

export class Target extends DurableObject {
  async read(o) {
    const startedAt = Date.now();
    const iso = isolate();
    const r = await readHead(this.env, o.key, o);
    const endedAt = Date.now();
    return {
      ...r,
      target: o.target,
      isolate: iso,
      colo: await colo(this.env),
      startedAt,
      endedAt,
      ageMs: endedAt - r.readAt,
      isolateR2Gets: counters.r2Gets,
    };
  }

  async ping(o) {
    const iso = isolate();
    return { target: o.target, isolate: iso, colo: await colo(this.env), isolateAgeMs: Date.now() - isolateStartedAt, counters: { ...counters } };
  }

  async probe(o) {
    const iso = isolate();
    return { target: o.target, isolate: iso, colo: await colo(this.env), ...(await cacheProbe(o)) };
  }
}

// ------------------------------------------------------------------ the Worker entry (the driver)

const json = (v, status = 200) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json" } });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const stub = (env, name) => env.TARGET.get(env.TARGET.idFromName(name));

/** Pings and probes retry a transient Durable Object error (attempt 7: "internal error" on a new namespace); reads
 * never do, so each counted read is exactly one call. */
async function retried(fn) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (e) {
      const transient = e?.retryable === true || /internal error|overloaded|reset because its code was updated/i.test(String(e?.message ?? e));
      if (!transient || attempt >= 2) throw e;
      await sleep(200 * (attempt + 1));
    }
  }
}

async function inChunks(items, size, fn) {
  const out = [];
  for (let i = 0; i < items.length; i += size) out.push(...(await Promise.all(items.slice(i, i + size).map(fn))));
  return out;
}

/**
 * Runs one plan from this Worker invocation:
 *   ping:  { kind, targets }                                   → each target's isolate and colo
 *   read:  { kind, mode: "burst" | "staggered", targets, key, cache, ttlMs, spacingMs, expiresRound?, fixedScope? }
 *          burst: every read starts in the same tick; staggered: the first read completes (the fill), then the
 *          others start `spacingMs` apart.
 *   probe: { kind, steps: [{ target | "entry", step, key, value, url? }] } run in order
 */
async function drive(env, plan, host, entryColo) {
  const t0 = Date.now();
  if (plan.kind === "ping") {
    const results = await inChunks(plan.targets, 50, (t) => retried(() => stub(env, t).ping({ target: t })));
    return { kind: "ping", results, ms: Date.now() - t0 };
  }
  if (plan.kind === "read") {
    const o = (t) => ({ target: t, key: plan.key, cache: plan.cache !== false, ttlMs: plan.ttlMs ?? DEFAULT_TTL_MS, cacheHost: host, expiresRound: plan.expiresRound ?? "truncate", fixedScope: plan.fixedScope });
    const launch = (t, at) =>
      stub(env, t)
        .read(o(t))
        .then((r) => ({ ...r, launchedAt: at }))
        .catch((e) => ({ target: t, launchedAt: at, error: String(e?.message ?? e) }));
    let results;
    if (plan.mode === "burst") {
      const at = Date.now();
      results = await Promise.all(plan.targets.map((t) => launch(t, at)));
    } else {
      const first = await launch(plan.targets[0], Date.now());
      const base = Date.now();
      const rest = plan.targets.slice(1).map(async (t, i) => {
        const due = base + (i + 1) * (plan.spacingMs ?? 20);
        const wait = due - Date.now();
        if (wait > 0) await sleep(wait);
        return launch(t, Date.now());
      });
      results = [first, ...(await Promise.all(rest))];
    }
    return { kind: "read", mode: plan.mode, key: plan.key, cache: plan.cache !== false, results, ms: Date.now() - t0 };
  }
  if (plan.kind === "probe") {
    const results = [];
    for (const s of plan.steps) {
      if (s.target === "entry") results.push({ target: "entry", isolate: isolate(), colo: entryColo, ...(await cacheProbe({ ...s, cacheHost: host })) });
      else results.push(await retried(() => stub(env, s.target).probe({ ...s, cacheHost: host })));
    }
    return { kind: "probe", results, ms: Date.now() - t0 };
  }
  throw new Error(`unknown plan ${plan.kind}`);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/health") return json({ ok: true, colo: request.cf?.colo ?? "local" });
    if (request.headers.get("authorization") !== `Bearer ${env.BENCH_TOKEN}`) return json({ error: "forbidden" }, 403);
    // The cache key's host: the hostname this request came in on (the custom domain or workers.dev).
    const host = url.host;
    const colo = request.cf?.colo ?? "local";
    try {
      if (url.pathname === "/seed" && request.method === "POST") {
        const { key, body } = await request.json();
        if (!/^rr1\//.test(key)) return json({ error: "keys live under rr1/" }, 400);
        await env.BUCKET.put(key, body, { httpMetadata: { contentType: "application/json" } });
        return json({ ok: true, key, bytes: body.length });
      }
      if (url.pathname === "/drive" && request.method === "POST") {
        const plan = await request.json();
        return json({ entryColo: colo, host, ...(await drive(env, plan, host, colo)) });
      }
      if (url.pathname === "/wipe" && request.method === "POST") {
        let deleted = 0;
        for (let cursor; ; ) {
          const page = await env.BUCKET.list({ prefix: "rr1/", cursor, limit: 1000 });
          const keys = page.objects.map((o) => o.key);
          if (keys.length) await env.BUCKET.delete(keys);
          deleted += keys.length;
          if (!page.truncated) break;
          cursor = page.cursor;
        }
        return json({ ok: true, deleted });
      }
      return json({ error: "not found" }, 404);
    } catch (e) {
      return json({ error: String(e?.stack ?? e) }, 500);
    }
  },
};
