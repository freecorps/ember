import { env, evictDurableObject, runDurableObjectAlarm, runInDurableObject, SELF } from "cloudflare:test";
import { expect, vi } from "vitest";
import { decodeServerMessage, encodeClientMessage, type ClientMessage, type ServerMessage } from "../src/protocol.ts";

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** For `vi.waitFor` and `expect.poll` of something that only has to happen. Their own 1 s passes when the computer stands still. */
export const SOON = { timeout: 10_000 };
/** Until `ok` says yes, for as long as `SOON`: the test looks itself at what came of it. */
export async function soon(ok: () => boolean | Promise<boolean>): Promise<void> {
  for (const end = performance.now() + SOON.timeout; !(await ok()) && performance.now() < end; ) await sleep(5);
}

/**
 * The timers of 100 ms and more, by their ms, that the runtime asks for while `f` lasts (the tests and Vitest look every few ms).
 * For a test that waits as long as `SOON` for what the runtime does at once: that the runtime added no wait of its own is what the
 * test can say on a computer that stands still.
 */
export async function timersIn(f: () => Promise<unknown>): Promise<number[]> {
  const asked: number[] = [];
  const timer = globalThis.setTimeout;
  const spy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, ms = 0, ...args: []) => (ms >= 100 && asked.push(ms), timer(fn, ms, ...args))) as typeof setTimeout);
  try {
    await f();
  } finally {
    spy.mockRestore();
  }
  return asked;
}

/**
 * Runs an object's alarm until `done` holds, at most `max` times. An alarm that is running by itself just then counts as none
 * (`runDurableObjectAlarm` answers false at once): that one is waited for, as long as `SOON`. The caller asserts what it waited for.
 */
export async function alarmUntil(stub: DurableObjectStub, done: () => Promise<boolean>, max = 50): Promise<void> {
  for (let ran = 0, idle = 0; ran < max && idle < SOON.timeout / 20 && !(await done()); )
    if (await runDurableObjectAlarm(stub)) ran++;
    else {
      idle++;
      await sleep(20);
    }
}

/**
 * Time in turns of a 50 ms timer, for a test that has to tell a short wait from a long one: a computer that stands still for a second or
 * two is one turn, where by the clock it looks like the long wait. A slow one takes fewer turns than the time says, never more.
 */
export function turns(): { n: number; stop(): void } {
  const t = { n: 0, stop: () => clearInterval(timer) };
  const timer = setInterval(() => void t.n++, 50);
  return t;
}

/**
 * The hang guard of a loop that polls for a short-lived token's expiry (`soon:<subject>:<ms>`, test/worker.ts; #330).
 * The loop exits on the first refusal it observes; the guard is never a pass condition. Called at each iteration, it
 * fails naming `what` was not observed once the token's lifetime plus 10 s have passed since the guard was made (when
 * the token was sent): far above the expiry, and below the suite's 20 s test timeout, so a token that is never
 * enforced fails with this message rather than a generic timeout.
 */
export function expiryGuard(token: string, what: string): () => void {
  const ms = Number(token.split(":")[2]);
  if (!token.startsWith("soon:") || !Number.isFinite(ms)) throw new Error(`expiryGuard: not a soon:<subject>:<ms> token: ${token}`);
  const limit = ms + 10_000;
  const deadline = Date.now() + limit;
  return () => {
    if (Date.now() > deadline) throw new Error(`${what} was not observed within ${limit} ms of sending ${token} (it expires ${ms} ms after it is verified)`);
  };
}

/** Evicts an object. The platform does it by itself to one that nothing called for some seconds, and there is then none to evict. */
export async function evicted(stub: DurableObjectStub): Promise<void> {
  await evictDurableObject(stub).catch((e: unknown) => {
    if (!/not currently running/.test(String(e))) throw e;
  });
}

/** `refuseShard` for a fake of the admin API's dependencies: what the Worker answers to a name that is not `valid` (src/admin-shard.ts). */
export const refuseUnless = (valid: (shard: string) => boolean) => async (shard: string, given: unknown = shard) =>
  valid(shard) ? null : Response.json({ ok: false, error: { code: "bad_shard", message: `invalid shard ${JSON.stringify(given)}` } }, { status: 400 });

export function shardStub(name: string) {
  return env.SHARD.get(env.SHARD.idFromName(name));
}

/**
 * Waits until the shard's place in the catalog is stored: it registers in the background of its first call, and tells the
 * registry's D1 (`catalog_at`, once told). Both end in a write to its own meta, which a test must not find between two looks at
 * what a shard stores or has written.
 */
export async function catalogued(name: string): Promise<void> {
  const keys = () => runInDurableObject(shardStub(name), (_i, { storage: { sql } }) => sql.exec<{ k: string }>("SELECT k FROM _ember_rt_meta WHERE k IN ('catalog_registered', 'catalog_at', 'catalog_due') ORDER BY k").toArray().map((r) => r.k));
  await vi.waitFor(async () => expect(await keys()).toEqual(["catalog_at", "catalog_registered"]), SOON);
}

export interface Client {
  ws: WebSocket;
  frames: ServerMessage[];
  raw: string[];
  /** Sizes of the array frames received (feature "batch"). */
  batches: number[];
  /** Every frame as it came over the wire: its size, and whether it was a compressed binary one (feature "zframe"). */
  wire: Array<{ binary: boolean; bytes: number; chars: number }>;
  send(m: ClientMessage | string): void;
  /** Resolves with the first frame (seen from `from` onward) matching pred. */
  waitFor<T extends ServerMessage = ServerMessage>(pred: (m: ServerMessage) => boolean, timeoutMs?: number): Promise<T>;
  close(): void;
}

/** `at`: a stub, for an object that the Worker does not reach by the shard's name. `worker`: another Worker than the suite's own. */
export async function connect(
  shard: string,
  opts: { token?: string; headers?: Record<string, string>; at?: { fetch: typeof SELF.fetch }; worker?: (request: Request) => Promise<Response> } = {},
): Promise<Client> {
  const qs = new URLSearchParams({ shard });
  if (opts.token) qs.set("token", opts.token);
  const request = new Request(`http://ember/ws?${qs}`, { headers: { ...opts.headers, ...(opts.at && { "x-ember-shard": shard }), Upgrade: "websocket" } });
  const res = await (opts.worker?.(request) ?? (opts.at ?? SELF).fetch(request));
  if (!res.webSocket) throw new Error(`upgrade failed: ${res.status} ${await res.text()}`);
  const ws = res.webSocket;
  ws.accept();
  const frames: ServerMessage[] = [];
  const raw: string[] = [];
  const batches: number[] = [];
  const wire: Client["wire"] = [];
  const waiters: Array<{ pred: (m: ServerMessage) => boolean; resolve: (m: ServerMessage) => void; seen: number }> = [];
  // Feature "zframe": a binary frame is decompressed before it is handled; frames behind it wait (in order).
  let behind: Promise<void> | null = null;
  ws.addEventListener("message", (e) => {
    if (typeof e.data === "string" && !behind) return onText(e.data, false, e.data.length);
    const data = e.data;
    const text: Promise<{ text: string; bytes: number; binary: boolean }> =
      typeof data === "string"
        ? Promise.resolve({ text: data, bytes: data.length, binary: false })
        : (async () => {
            const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : new Uint8Array(await (data as Blob).arrayBuffer());
            const ds = new DecompressionStream("deflate-raw");
            const w = ds.writable.getWriter();
            void w.write(bytes);
            void w.close();
            return { text: await new Response(ds.readable).text(), bytes: bytes.byteLength, binary: true };
          })();
    const next: Promise<void> = (behind ?? Promise.resolve()).then(async () => {
      const t = await text;
      onText(t.text, t.binary, t.bytes);
    });
    behind = next;
    void next.finally(() => {
      if (behind === next) behind = null;
    });
  });
  function onText(text: string, binary: boolean, bytes: number): void {
    wire.push({ binary, bytes, chars: text.length });
    raw.push(text);
    if (text === "pong") return;
    // Feature "batch": an array frame carries several messages, in order.
    const list = text.startsWith("[") ? (JSON.parse(text) as unknown[]).map((x) => decodeServerMessage(JSON.stringify(x))) : [decodeServerMessage(text)];
    if (list.length > 1) batches.push(list.length);
    for (const m of list) {
      frames.push(m);
      for (const w of [...waiters]) {
        if (w.pred(m)) {
          waiters.splice(waiters.indexOf(w), 1);
          w.resolve(m);
        }
      }
    }
  }
  return {
    ws,
    frames,
    raw,
    batches,
    wire,
    send: (m) => ws.send(typeof m === "string" ? m : encodeClientMessage(m)),
    waitFor<T extends ServerMessage>(pred: (m: ServerMessage) => boolean, timeoutMs = 3000): Promise<T> {
      const hit = frames.find(pred);
      if (hit) {
        frames.splice(frames.indexOf(hit), 1);
        return Promise.resolve(hit as T);
      }
      return new Promise<T>((resolve, reject) => {
        const t = setTimeout(() => reject(new Error(`timeout waiting for frame; got ${JSON.stringify(frames)}`)), timeoutMs);
        waiters.push({
          pred,
          seen: frames.length,
          resolve: (m) => {
            clearTimeout(t);
            frames.splice(frames.indexOf(m), 1);
            resolve(m as T);
          },
        });
      });
    },
    close: () => ws.close(1000, "done"),
  };
}

export async function hello(c: Client, clientId = crypto.randomUUID(), token?: string, features?: string[]) {
  const msg: ClientMessage = { t: "hello", clientId, protocol: 1, ...(token ? { token } : {}), ...(features ? { features } : {}) };
  c.send(msg);
  return c.waitFor<Extract<ServerMessage, { t: "ready" }>>((m) => m.t === "ready");
}

export const is =
  <K extends ServerMessage["t"]>(t: K, extra: (m: Extract<ServerMessage, { t: K }>) => boolean = () => true) =>
  (m: ServerMessage) =>
    m.t === t && extra(m as Extract<ServerMessage, { t: K }>);

export async function api(path: "query" | "mutation" | "action", body: unknown, token?: string) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await SELF.fetch(`http://ember/api/${path}`, { method: "POST", headers, body: JSON.stringify(body) });
  return { status: res.status, body: (await res.json()) as any };
}
