// An isolate: one evaluation of a built file (build.ts), with a clock, timers and randomness of its own. The code under test finds
// them under their usual names, because the file runs as a function that has those names as parameters. Nothing is replaced in
// the process: the simulator itself, Vitest and Node go on as they are.
import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { createRequire } from "node:module";
import type { Random } from "./random.ts";
import type { Scheduled, World } from "./world.ts";

const nodeRequire = createRequire(import.meta.url);

/** A built file, compiled once for the process. */
export interface Program {
  run: (...values: unknown[]) => void;
}
const NAMES = ["module", "exports", "require", "globalThis", "self", "Date", "Math", "performance", "setTimeout", "clearTimeout", "setInterval", "clearInterval", "crypto", "console", "Response", "WebSocketPair", "WebSocketRequestResponsePair", "WebSocket", "fetch"] as const;
export const programOf = (code: string): Program => ({ run: new Function(...NAMES, code) as Program["run"] });

const later = <T>(f: () => T): Promise<Awaited<T>> => Promise.resolve().then(f) as Promise<Awaited<T>>;
const bytes = (x: ArrayBuffer | ArrayBufferView): Uint8Array => (ArrayBuffer.isView(x) ? new Uint8Array(x.buffer, x.byteOffset, x.byteLength) : new Uint8Array(x));
const own = (b: Uint8Array): ArrayBuffer => b.slice().buffer as ArrayBuffer;
const hashName = (a: unknown) => String(typeof a === "string" ? a : (a as { name: string }).name).toLowerCase().replace("-", "");

/** WebCrypto answers from a thread, at a time of its own. What the code under test needs of it answers here in a microtask; the rest is refused by name. */
const subtle = new Proxy(
  {
    digest: (alg: unknown, data: ArrayBuffer | ArrayBufferView) => later(() => own(createHash(hashName(alg)).update(bytes(data)).digest())),
    importKey: (format: string, data: ArrayBuffer | ArrayBufferView, alg: { name: string; hash: unknown }) =>
      later(() => {
        if (format !== "raw" || alg.name !== "HMAC") throw new Error(`simulator: crypto.subtle.importKey(${format}, ${alg.name}) is not simulated`);
        return { secret: bytes(data).slice(), hash: hashName(alg.hash) };
      }),
    sign: (_alg: unknown, key: { secret: Uint8Array; hash: string }, data: ArrayBuffer | ArrayBufferView) => later(() => own(createHmac(key.hash, key.secret).update(bytes(data)).digest())),
    verify: (_alg: unknown, key: { secret: Uint8Array; hash: string }, mac: ArrayBuffer | ArrayBufferView, data: ArrayBuffer | ArrayBufferView) =>
      later(() => {
        const is = createHmac(key.hash, key.secret).update(bytes(data)).digest();
        return is.byteLength === bytes(mac).byteLength && timingSafeEqual(is, bytes(mac));
      }),
  } as Record<string, unknown>,
  {
    get(of, name) {
      if (name in of || typeof name === "symbol") return of[name as string];
      throw new Error(`simulator: crypto.subtle.${name} is not simulated`);
    },
  },
);

/** `Response` with what Workers add to it: status 101 with a `webSocket`. */
class SimResponse extends Response {
  constructor(body?: BodyInit | null, init?: ResponseInit & { webSocket?: unknown }) {
    if (!init?.webSocket) {
      super(body, init);
      return;
    }
    const { webSocket, status, ...rest } = init;
    super(null, rest);
    Object.defineProperties(this, { status: { value: status }, webSocket: { value: webSocket } });
  }
}

export interface IsolateOptions {
  /** ms that this machine's clock is ahead of the world's. */
  skew?: number;
  /** What `require` of a platform module gives. */
  modules?: Record<string, unknown>;
  globals?: Record<string, unknown>;
}

export class Isolate {
  readonly exports: Record<string, any>;
  /** A dead isolate's timers never fire, and what it still asks of the platform does nothing. */
  dead = false;
  /** Timers that are waiting: an object with one is not evicted. */
  timers = 0;

  constructor(
    readonly world: World,
    readonly name: string,
    program: Program,
    random: Random,
    o: IsolateOptions = {},
  ) {
    const skew = o.skew ?? 0;
    const now = () => world.now + skew;
    const RealDate = Date;
    class SimDate extends RealDate {
      constructor(...a: unknown[]) {
        if (a.length === 0) super(now());
        else super(...(a as [number]));
      }
      static override now = now;
    }
    const waiting = new Map<number, Scheduled>();
    let ids = 0;
    const timer = (f: (...a: unknown[]) => void, ms: number, args: unknown[], again: boolean, id = ++ids): number => {
      this.timers++;
      waiting.set(
        id,
        world.after(Math.max(again ? 1 : 0, ms), `${name} timer`, () => {
          this.timers--;
          waiting.delete(id);
          if (this.dead) return;
          if (again) timer(f, ms, args, true, id);
          f(...args);
        }),
      );
      return id;
    };
    const clear = (id: unknown): void => {
      const t = waiting.get(id as number);
      if (!t) return;
      t.cancelled = true;
      waiting.delete(id as number);
      this.timers--;
    };
    const uuid = () => {
      const h = Array.from({ length: 32 }, () => random.int(16).toString(16));
      h[12] = "4";
      h[16] = (8 + random.int(4)).toString(16);
      return `${h.slice(0, 8).join("")}-${h.slice(8, 12).join("")}-${h.slice(12, 16).join("")}-${h.slice(16, 20).join("")}-${h.slice(20).join("")}`;
    };
    const say = (level: string) => (...a: unknown[]) => {
      if (world.trace) world.log.push(`        ${name} console.${level}: ${a.map((x) => (x instanceof Error ? (x.stack ?? x.message) : typeof x === "string" ? x : JSON.stringify(x))).join(" ")}`);
    };
    const values: Record<string, unknown> = {
      Date: SimDate,
      Math: Object.create(Math, { random: { value: () => random.next() } }),
      performance: { now: () => world.now, timeOrigin: 0, mark: () => {}, measure: () => {} },
      setTimeout: (f: () => void, ms = 0, ...a: unknown[]) => timer(f, Number(ms) || 0, a, false),
      clearTimeout: clear,
      setInterval: (f: () => void, ms = 0, ...a: unknown[]) => timer(f, Number(ms) || 0, a, true),
      clearInterval: clear,
      crypto: {
        subtle,
        randomUUID: uuid,
        getRandomValues: (a: ArrayBufferView) => {
          const b = bytes(a);
          for (let i = 0; i < b.length; i++) b[i] = random.int(256);
          return a;
        },
      },
      console: { log: say("log"), info: say("info"), warn: say("warn"), error: say("error"), debug: say("debug") },
      Response: SimResponse,
      WebSocketPair: undefined,
      WebSocketRequestResponsePair: class {
        constructor(
          readonly request: string,
          readonly response: string,
        ) {}
      },
      WebSocket: undefined,
      fetch: () => Promise.reject(new Error("simulator: no network but the simulated one")),
      ...o.globals,
    };
    const global = Object.create(globalThis) as Record<string, unknown>;
    for (const [k, value] of Object.entries(values)) Object.defineProperty(global, k, { value, writable: true, configurable: true });
    // Browser events, storage and locks: Node has some of them, and they are the process's.
    for (const k of ["addEventListener", "removeEventListener", "localStorage", "BroadcastChannel", "navigator", "document"]) Object.defineProperty(global, k, { value: undefined });
    values.globalThis = values.self = global;
    const module = { exports: {} as Record<string, unknown> };
    values.module = module;
    values.exports = module.exports;
    values.require = (id: string) => {
      const m = o.modules?.[id];
      if (m) return m;
      if (id === "node:async_hooks") return nodeRequire(id);
      throw new Error(`simulator: the module ${id} is not simulated`);
    };
    program.run(...NAMES.map((n) => values[n]));
    this.exports = module.exports;
  }
}
