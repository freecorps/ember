// #372 item 3 (docs/design/auth-sharding.md "c2 as built" c2-15): what `getAlarm()` answers around an alarm handler
// on deployed Cloudflare, for an alarm Cloudflare fires. workerd's answers, measured in #372 (the Auth tests,
// packages/auth/test/alarm-invariant.test.ts, and a one-off probe): null as a handler starts, null to any read while
// it runs (until something sets another alarm), the alarm a run set kept after it returns, and a run that throws
// retried about 2 s later unless an alarm was set while it ran. One throwaway Worker with one SQLite Durable Object
// class; every case runs on a fresh object.
//
//   wrangler.jsonc: { "name": "ember-spike-alarm-probe", "main": "alarm-probe.js", "compatibility_date": "2026-10-01",
//     "durable_objects": { "bindings": [{ "name": "PROBE", "class_name": "AlarmProbe" }] },
//     "migrations": [{ "tag": "v1", "new_sqlite_classes": ["AlarmProbe"] }] }
//   GET https://ember-spike-alarm-probe.<subdomain>.workers.dev/probe   → JSON, one entry per case (about 20 s)
//
// The cases, in `cases[]` by `mode` (every alarm value is a ms offset from the read's own `Date.now()`, or null):
// - `plain`: the handler Cloudflare fires is held until the Worker's request releases it. `started.start`: what
//   `getAlarm()` answers as it starts (and `started.info`, its `AlarmInvocationInfo`); `peek.midRun`: what a request
//   reads while it is held; `after.runs[0].end`: what the handler itself reads at its end; `after.alarm`: what is left
//   once it returned having set nothing (workerd: null, null; the last two not measured).
// - `setDuringRun`: the same, and the request sets the alarm 60 s ahead while the handler is held (`peek.afterSet`);
//   `after.alarm`: what is left once the handler returned (workerd: not measured alone).
// - `setDuringRunThenThrow`: the same, but the handler throws. `after.runs`: whether Cloudflare retries the failed
//   run within 15 s (a second entry, `info.isRetry`), or the 60 s alarm another request set replaces the retry. The
//   Auth shard's `#armAt` reads null inside a run and sets its own time, so this says what is left if that run fails
//   (workerd: no retry, the 60 s alarm stays; with nothing set, a retry about 2 s later, `info.isRetry` true).
// - `rearmSameTime`: the handler sets the alarm to `Date.now()` as it started (its scheduled time, or just after);
//   `runs[0].afterSet` and `alarm`/`runs.length`: kept and run again, or deleted with the spent alarm (workerd: not
//   measured).
import { DurableObject } from "cloudflare:workers";

const rel = (t) => (t === null ? null : t - Date.now());

export class AlarmProbe extends DurableObject {
  #release = null;
  #mode = "";
  #runs = [];

  async arm(mode) {
    this.#mode = mode;
    this.#runs = [];
    await this.ctx.storage.setAlarm(Date.now());
    return true;
  }

  async alarm(info) {
    // `info` is an `AlarmInvocationInfo`, which RPC cannot serialize (DataCloneError): its fields are copied.
    const run = { start: rel(await this.ctx.storage.getAlarm()), info: info ? { isRetry: info.isRetry, retryCount: info.retryCount } : null, startedAt: Date.now() };
    this.#runs.push(run);
    if (this.#runs.length > 1) return; // a retry: recorded, nothing else
    if (this.#mode === "rearmSameTime") {
      await this.ctx.storage.setAlarm(run.startedAt);
      run.afterSet = rel(await this.ctx.storage.getAlarm());
      return;
    }
    // Held until the Worker's request releases it (or 10 s).
    await Promise.race([new Promise((r) => (this.#release = r)), new Promise((r) => setTimeout(r, 10_000))]);
    run.end = rel(await this.ctx.storage.getAlarm());
    if (this.#mode === "setDuringRunThenThrow") throw new Error("alarm-probe: the run fails");
  }

  /** While the handler is held: what a request reads, and (if asked) a set 60 s ahead. */
  async peek(set) {
    const midRun = rel(await this.ctx.storage.getAlarm());
    if (set) await this.ctx.storage.setAlarm(Date.now() + 60_000);
    return { held: this.#release !== null, midRun, afterSet: rel(await this.ctx.storage.getAlarm()) };
  }

  async release() {
    this.#release?.();
    this.#release = null;
  }

  async state() {
    return { runs: this.#runs, alarm: rel(await this.ctx.storage.getAlarm()) };
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function until(stub, ok, ms) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) {
    const s = await stub.state();
    if (ok(s)) return s;
  }
  return stub.state();
}

async function probe(env, mode) {
  const stub = env.PROBE.get(env.PROBE.idFromName(`${mode}-${crypto.randomUUID()}`));
  await stub.arm(mode);
  const started = await until(stub, (s) => s.runs.length > 0, 10_000);
  if (mode === "rearmSameTime") return { mode, ...(await until(stub, () => false, 3_000)) };
  const peek = await stub.peek(mode !== "plain");
  await stub.release();
  const after = await until(stub, (s) => s.runs.length > 1, mode === "setDuringRunThenThrow" ? 15_000 : 1_000);
  return { mode, started: started.runs[0] ?? null, peek, after };
}

export default {
  async fetch(request, env) {
    if (new URL(request.url).pathname !== "/probe") return new Response("GET /probe", { status: 404 });
    const out = [];
    for (const mode of ["plain", "setDuringRun", "setDuringRunThenThrow", "rearmSameTime"]) out.push(await probe(env, mode));
    return Response.json({ at: new Date().toISOString(), colo: request.cf?.colo ?? null, cases: out });
  },
};
