// R8's capture of the deployment's uncaught exceptions (docs/spikes/remote/auth-shards-r8.md, "The harness"), added after
// the re-run's attempt 1, whose `se` step answered 12 × `500 error code: 1101` (an exception out of the app Worker's
// `fetch`) with nothing to say which exception: the harness only saw the status. Remotely: a Cloudflare tail session on
// the app's Worker and on the load generator's (the Agents' alarms), the same API `wrangler tail` uses, filtered on the
// server to the events that did not end `ok` (`exception`, `exceededCpu`, `exceededMemory`, `unknown`, `canceled`):
// `ok` events, which a 1,000 ops/s step would flood the stream with, never leave Cloudflare. Locally (the dry run):
// workerd's structured logs at level `error`/`warn`, folded the same way.
//
// What is kept (`fold`): counts only, per scrubbed message. A message is scrubbed of everything the evidence must not
// hold (the run's `redact`: secrets, JWTs, emails, client addresses, local paths), then of URLs' hosts and queries, long
// ids and tokens; a stack becomes its first frames' function names, without paths. Per key: the count, the first and
// last time, the minutes, the event kind (fetch, alarm, rpc, ...), its entrypoint (a Durable Object class) and, for a
// fetch, the response status and the request's path.
//
// No dependency: the WebSocket is the runtime's (Bun's, with `protocols` and `headers`), the API calls are the
// orchestrator's (`create`, `remove`), so this file is the same for the self-test, the dry run and a remote run.

/** The outcomes a tail session forwards (wrangler's `--status error` plus `canceled`): everything but `ok`. */
export const TAIL_OUTCOMES = ["exception", "exceededCpu", "exceededMemory", "unknown", "canceled"] as const;

export type TailKey = {
  count: number;
  first: string;
  last: string;
  script: string;
  kind: string;
  outcome: string;
  entrypoint?: string;
  status?: number;
  path?: string;
  frames?: string[];
  minutes: Record<string, number>;
};
export type TailAgg = {
  source: "cloudflare tail" | "miniflare structured logs" | "self-test";
  scripts: string[];
  filter: { outcome: readonly string[] } | null;
  startedAt: string | null;
  stoppedAt: string | null;
  /** Tail sessions opened (one per script, plus one per reconnect). */
  sessions: number;
  /** Events received, and the ones folded (an event may carry several exceptions and error logs). */
  events: number;
  /** Per `script|kind|outcome`: events. */
  outcomes: Record<string, number>;
  /** Per scrubbed message (see the header). */
  messages: Record<string, TailKey>;
  /** A session closed unexpectedly, a create or delete that failed: the capture's own problems (never the run's). */
  problems: Array<{ at: string; what: string }>;
  /** Events per step window (`windows`, filled at the end): which step an exception belongs to. */
  byWindow?: Record<string, number>;
};

export const newAgg = (source: TailAgg["source"], scripts: string[], filter: TailAgg["filter"]): TailAgg => ({ source, scripts, filter, startedAt: null, stoppedAt: null, sessions: 0, events: 0, outcomes: {}, messages: {}, problems: [] });

/** The message as the evidence may hold it: `redact` (the run's) first, then hosts, queries, long ids and tokens. */
export function scrubText(s: string, redact: (s: string) => string): string {
  return redact(String(s))
    .replace(/\b\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z?\s*/g, "")
    .replace(/\bhttps?:\/\/[^\s/"']+(\/[^\s?"']*)?(\?[^\s"']*)?/g, (_m, p: string | undefined) => `<url>${p ?? ""}`)
    .replace(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g, "<ip>")
    .replace(/\b[0-9a-f]{16,}\b/gi, "<id>")
    .replace(/\b[A-Za-z0-9_-]{24,}\b/g, "<tok>")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 300);
}

/** A stack's first frames: the function names only (no path, no line), at most 5. */
export function framesOf(stack: unknown): string[] {
  if (typeof stack !== "string") return [];
  const out: string[] = [];
  for (const line of stack.split("\n")) {
    const m = /^\s*at\s+(?:async\s+)?([^\s(]+)\s*\(/.exec(line) ?? /^\s*at\s+(?:async\s+)?([A-Za-z_$][\w$.<>]*)\s*$/.exec(line);
    if (m && !m[1]!.includes("/") && !m[1]!.includes("\\")) out.push(m[1]!);
    if (out.length === 5) break;
  }
  return out;
}

type TailEvent = {
  outcome?: string;
  scriptName?: string;
  entrypoint?: string;
  eventTimestamp?: number;
  exceptions?: Array<{ name?: string; message?: unknown; stack?: string; timestamp?: number }>;
  logs?: Array<{ level?: string; message?: unknown[]; timestamp?: number }>;
  event?: Record<string, any> | null;
};

/** The event's kind, as `wrangler tail` tells them apart. */
function kindOf(e: TailEvent["event"]): string {
  if (!e) return "unknown";
  if ("request" in e) return "fetch";
  if ("rpcMethod" in e) return "rpc";
  if ("cron" in e) return "scheduled";
  if ("scheduledTime" in e) return "alarm";
  if ("batchSize" in e || "queue" in e) return "queue";
  if ("mailFrom" in e) return "email";
  return "other";
}

const minute = (t: number) => new Date(t).toISOString().slice(0, 16);
/** Each key's event times (not in the evidence), for `byWindow`; capped, the rest placed by minute. */
const TIMES_MAX = 5_000;
const timesOf = new WeakMap<TailKey, number[]>();

/** Folds one tail event (Cloudflare's `trace-v1` JSON, or a local stand-in of the same shape) into `agg`. */
export function fold(agg: TailAgg, raw: unknown, redact: (s: string) => string, fallbackScript = "?"): void {
  const ev = (raw ?? {}) as TailEvent;
  agg.events++;
  const script = typeof ev.scriptName === "string" ? ev.scriptName : fallbackScript;
  const kind = kindOf(ev.event);
  const outcome = typeof ev.outcome === "string" ? ev.outcome : "unknown";
  const at = typeof ev.eventTimestamp === "number" ? ev.eventTimestamp : Date.now();
  agg.outcomes[`${script}|${kind}|${outcome}`] = (agg.outcomes[`${script}|${kind}|${outcome}`] ?? 0) + 1;
  const base: Omit<TailKey, "count" | "first" | "last" | "minutes"> = { script, kind, outcome };
  if (typeof ev.entrypoint === "string") base.entrypoint = scrubText(ev.entrypoint, redact);
  const status = ev.event?.response?.status;
  if (typeof status === "number") base.status = status;
  const url = ev.event?.request?.url;
  if (typeof url === "string") {
    try {
      base.path = scrubText(new URL(url).pathname, redact);
    } catch {
      base.path = "<bad url>";
    }
  }
  const add = (message: string, frames: string[], t: number) => {
    const key = `${script} ${kind}${base.entrypoint ? `(${base.entrypoint})` : ""} ${outcome}${base.status !== undefined ? ` ${base.status}` : ""}: ${message}`;
    const k = (agg.messages[key] ??= { ...base, ...(frames.length ? { frames } : {}), count: 0, first: new Date(t).toISOString(), last: new Date(t).toISOString(), minutes: {} });
    k.count++;
    k.last = new Date(Math.max(Date.parse(k.last), t)).toISOString();
    k.minutes[minute(t)] = (k.minutes[minute(t)] ?? 0) + 1;
    const ts = timesOf.get(k) ?? [];
    if (ts.length < TIMES_MAX) ts.push(t);
    timesOf.set(k, ts);
  };
  let folded = 0;
  for (const x of ev.exceptions ?? []) {
    const msg = typeof x.message === "string" ? x.message : JSON.stringify(x.message ?? null);
    add(`${scrubText(x.name ?? "Error", redact)}: ${scrubText(msg, redact)}`, framesOf(x.stack), typeof x.timestamp === "number" ? x.timestamp : at);
    folded++;
  }
  for (const l of ev.logs ?? []) {
    if (l.level !== "error" && l.level !== "warn") continue;
    add(`console.${l.level}: ${scrubText((l.message ?? []).map((m) => (typeof m === "string" ? m : JSON.stringify(m))).join(" "), redact)}`, [], typeof l.timestamp === "number" ? l.timestamp : at);
    folded++;
  }
  // An event that did not end `ok` and carried neither (a `canceled` request, an exceeded limit): counted under its outcome.
  if (!folded) add("(no exception)", [], at);
}

/**
 * Events per step window (a step's [start, end + 5 s]: its drain), by each event's time; past a key's first `TIMES_MAX`
 * events, by its minutes (a minute overlapping a window counts there).
 */
export function byWindow(agg: TailAgg, windows: Array<{ label: string; start: number; end: number }>): Record<string, number> {
  const out: Record<string, number> = {};
  const put = (label: string, c: number) => void (out[label] = (out[label] ?? 0) + c);
  for (const k of Object.values(agg.messages)) {
    const ts = timesOf.get(k) ?? [];
    for (const t of ts) put(windows.find((x) => t >= x.start && t <= x.end + 5_000)?.label ?? "outside any step", 1);
    let rest = k.count - ts.length;
    for (const [m, c] of Object.entries(k.minutes)) {
      if (rest <= 0) break;
      const t = Date.parse(`${m}:00Z`);
      const n = Math.min(rest, c);
      put(windows.find((x) => t + 60_000 > x.start && t <= x.end)?.label ?? "outside any step", n);
      rest -= n;
    }
  }
  return out;
}

/** The fold and the scrub on synthetic events (the dry run records it: the tail itself needs Cloudflare). */
export function selfTest(redact: (s: string) => string): { ok: boolean; checks: Record<string, boolean>; agg: TailAgg } {
  const agg = newAgg("self-test", ["ember-bench-auth-r8n8", "ember-bench-auth-r8n8-loadgen"], { outcome: TAIL_OUTCOMES });
  const t = Date.parse("2026-12-14T06:52:10Z");
  const ex = (message: string) => ({
    outcome: "exception",
    scriptName: "ember-bench-auth-r8n8",
    eventTimestamp: t,
    exceptions: [{ name: "Error", message, stack: `Error: ${message}\n    at Shard.mutation (/Users/someone/ember/packages/runtime/src/shard.ts:6650:5)\n    at async fetch (/Users/someone/ember/packages/runtime/src/worker.ts:902:15)`, timestamp: t }],
    logs: [{ level: "log", message: ["ignored"], timestamp: t }],
    event: { request: { url: "https://ember-bench-auth-r8n8.someone.workers.dev/api/mutation?x=1", method: "POST", headers: {} }, response: { status: 500 } },
  });
  fold(agg, ex("Durable Object reset because its code was updated."), redact);
  fold(agg, ex("Durable Object reset because its code was updated."), redact);
  fold(agg, ex("token eyJhbGciOiJFZERTQSJ9.eyJzdWIiOiJ1In0.c2lnbmF0dXJl of bench-abc-1@example.com from 198.18.0.7 in /Users/someone/x.ts, id 0123456789abcdef0123456789abcdef"), redact);
  fold(agg, { outcome: "canceled", scriptName: "ember-bench-auth-r8n8-loadgen", entrypoint: "Agent", eventTimestamp: t + 180_000, exceptions: [], logs: [{ level: "error", message: ["result write failed"], timestamp: t + 180_000 }], event: { scheduledTime: t + 180_000 } }, redact);
  const keys = Object.keys(agg.messages);
  const all = JSON.stringify(agg);
  const checks = {
    countsPerMessage: Object.values(agg.messages).some((k) => k.count === 2 && k.kind === "fetch" && k.status === 500 && k.path === "/api/mutation"),
    framesWithoutPaths: Object.values(agg.messages).every((k) => !(k.frames ?? []).some((f) => f.includes("/"))) && Object.values(agg.messages).some((k) => (k.frames ?? []).includes("Shard.mutation")),
    noJwt: !/eyJ[\w-]+\.[\w-]+\./.test(all),
    noEmail: !/[\w.+-]+@[\w-]+\.[\w.]+/.test(all),
    noAddress: !/\b198\.1[89]\.\d+\.\d+\b/.test(all),
    noPath: !all.includes("/Users/"),
    noHost: !all.includes("workers.dev") && !all.includes("someone"),
    noLongId: !all.includes("0123456789abcdef"),
    alarmLogFolded: keys.some((k) => k.startsWith("ember-bench-auth-r8n8-loadgen alarm(Agent) canceled: console.error: result write failed")),
    timestampsStripped: scrubText("2026-12-14T07:26:14.448Z WARN x", redact) === "WARN x",
    perWindow: JSON.stringify(byWindow(agg, [{ label: "s-se", start: t - 60_000, end: t + 60_000 }])) === JSON.stringify({ "s-se": 3, "outside any step": 1 }),
  };
  return { ok: Object.values(checks).every(Boolean), checks, agg };
}

/**
 * A tail session per script, kept open until `stop` (reopened after an unexpected close, the gap recorded). `create`
 * answers the session's id and WebSocket URL (`POST …/workers/scripts/<script>/tails` with `{ filters }`); `remove`
 * deletes it. Never throws: a failure is the capture's problem (`agg.problems`), not the run's.
 */
export class TailCapture {
  readonly agg: TailAgg;
  #open = new Map<string, { id: string; ws: WebSocket }>();
  #stopped = false;
  #timers = new Set<ReturnType<typeof setTimeout>>();
  constructor(
    readonly o: {
      scripts: string[];
      create: (script: string, filters: unknown[]) => Promise<{ id: string; url: string }>;
      remove: (script: string, id: string) => Promise<void>;
      redact: (s: string) => string;
      log: (line: string) => void;
    },
  ) {
    this.agg = newAgg("cloudflare tail", o.scripts, { outcome: TAIL_OUTCOMES });
  }
  #problem(what: string) {
    this.agg.problems.push({ at: new Date().toISOString(), what: scrubText(what, this.o.redact) });
    this.o.log(`tail: ${scrubText(what, this.o.redact)}`);
  }
  async start(): Promise<void> {
    this.agg.startedAt = new Date().toISOString();
    for (const s of this.o.scripts) await this.#openOne(s);
  }
  /** A reopen, tracked so `stop()` clears it: a pending timer would hold the orchestrator's exit after its teardown. */
  #later(script: string, ms: number): void {
    if (this.#stopped) return;
    const t = setTimeout(() => {
      this.#timers.delete(t);
      void this.#openOne(script);
    }, ms);
    this.#timers.add(t);
  }
  async #openOne(script: string): Promise<void> {
    if (this.#stopped) return;
    try {
      const { id, url } = await this.o.create(script, [{ outcome: TAIL_OUTCOMES }]);
      // `stop()` ran while this session was being created: delete it, never open it.
      if (this.#stopped) {
        await this.o.remove(script, id).catch((e: unknown) => this.#problem(`${script}: the tail session could not be deleted (${(e as Error).message})`));
        return;
      }
      // Bun's WebSocket takes `protocols` and `headers`; Cloudflare's tail answers only `trace-v1`.
      const ws = new WebSocket(url, { protocols: ["trace-v1"], headers: { "user-agent": "ember-bench-r8" } } as never);
      this.#open.set(script, { id, ws });
      this.agg.sessions++;
      ws.addEventListener("open", () => ws.send(JSON.stringify({ debug: false })));
      ws.addEventListener("message", (m: MessageEvent) => {
        try {
          const text = typeof m.data === "string" ? m.data : new TextDecoder().decode(m.data as ArrayBuffer);
          fold(this.agg, JSON.parse(text), this.o.redact, script);
        } catch (e) {
          this.#problem(`${script}: an event that does not parse (${(e as Error).message})`);
        }
      });
      ws.addEventListener("close", (c: CloseEvent) => {
        if (this.#stopped) return;
        this.#problem(`${script}: the tail session closed (${c.code}); reopening in 5 s, events in between are not seen`);
        this.#open.delete(script);
        void this.o.remove(script, id).catch(() => undefined);
        this.#later(script, 5_000);
      });
    } catch (e) {
      this.#problem(`${script}: the tail session could not be opened (${(e as Error).message}); retrying in 30 s`);
      this.#later(script, 30_000);
    }
  }
  /** Closes every session and deletes it; the windows place each event in its step. */
  async stop(windows: Array<{ label: string; start: number; end: number }> = []): Promise<TailAgg> {
    this.#stopped = true;
    for (const t of this.#timers) clearTimeout(t);
    this.#timers.clear();
    for (const [script, { id, ws }] of this.#open) {
      try {
        ws.close();
      } catch {}
      await this.o.remove(script, id).catch((e: unknown) => this.#problem(`${script}: the tail session could not be deleted (${(e as Error).message})`));
    }
    this.#open.clear();
    this.agg.stoppedAt = new Date().toISOString();
    this.agg.byWindow = byWindow(this.agg, windows);
    return this.agg;
  }
}
