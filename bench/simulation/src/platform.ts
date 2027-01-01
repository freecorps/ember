// Cloudflare, as far as the runtime can tell: Durable Objects with SQLite, alarms, hibernating WebSockets and RPC, Workers in front
// of them, and a network that is slow and breaks. docs/design/simulation.md says what is modelled, and what is not.
import { Isolate, type Program } from "./isolate.ts";
import type { Random } from "./random.ts";
import { Disk } from "./storage.ts";
import type { Scheduled, World } from "./world.ts";

/** How bad a run's platform is. Rates are per opportunity, times in ms. */
export interface Weather {
  /** The most that one hop takes: a frame, a call, an answer. */
  hopMs: number;
  /** The most until writes are durable. */
  flushMs: number;
  /** The most that an alarm is late. */
  alarmLateMs: number;
  /** A flush fails: the object is reset, and what it wrote since the last one is gone. */
  flushFails: number;
  /** Each object's clock is up to this far from the others'. */
  skewMs: number;
  /** The most that an object takes to start: what comes meanwhile waits, and is let in at once. */
  startMs: number;
}

export interface PlatformOptions {
  world: World;
  program: Program;
  weather: Weather;
  /** Registers the app in an isolate of the runtime, and gives its Worker. */
  boot(exports: Record<string, any>): { fetch(request: Request, env: unknown, ctx: unknown): Promise<Response> };
}

type Rpc = (...args: unknown[]) => unknown;

/** A socket, both ends of it. A frame is on its way for a while, in order, and what is on its way when it breaks is lost from some point on. */
export class Socket {
  attachment: unknown = null;
  tags: string[] = [];
  object: DurableObjectSim | null = null;
  open = true;
  private lastUp = 0;
  private lastDown = 0;
  private cutUp = Infinity;
  private cutDown = Infinity;
  /** What was on its way up when it broke still comes, this much later: something between the two kept it. */
  private late = 0;
  private client: { message(data: string): void; closed(code: number): void } | null = null;
  /** What arrived before the client had the answer to its upgrade. */
  private early: Array<() => void> = [];

  constructor(
    readonly platform: Platform,
    readonly name: string,
  ) {}

  attach(client: NonNullable<Socket["client"]>): void {
    this.client = client;
    for (const f of this.early.splice(0)) f();
  }

  private tell(f: () => void): void {
    if (this.client) f();
    else this.early.push(f);
  }

  private hop(last: number): number {
    return Math.max(last, this.platform.world.now + this.platform.hop());
  }

  private count(way: string, data: string): void {
    const { world } = this.platform;
    world.observe(data);
    if (world.trace) world.log.push(`        ${this.name} ${way} ${data}`);
    for (const [, t] of data.matchAll(/"t":"(\w+)"/g)) world.count(`${way} ${t}`);
  }

  up(data: string): void {
    // (Broken, and the client does not know yet: what it sends is lost, or late.)
    if (!this.open && !this.late) return;
    this.count("up", data);
    const { world } = this.platform;
    const at = (this.lastUp = this.hop(this.lastUp));
    // The platform answers it, and wakes nobody (`setWebSocketAutoResponse`).
    if (data === "ping") return void world.after(at - world.now, `${this.name} ping`, () => this.down("pong"));
    const arrive = () => {
      this.object?.socketMessage(this, data);
      // A retry of the same request before the batch drains. This is an application resend, not a duplicate TCP frame.
      if (this.platform.resend && data.includes('"t":"mut"')) {
        const frames = JSON.parse(data);
        const retries = (Array.isArray(frames) ? frames : [frames]).filter((f) => f.t === "mut");
        if (retries.length) {
          world.count("immediate resend");
          this.object?.socketMessage(this, JSON.stringify(retries));
        }
      }
    };
    world.after(at - world.now, `${this.name} up`, () => {
      if (world.now <= this.cutUp) arrive();
      else if (this.late) world.after(this.late, `${this.name} up, late`, () => {
        if (!this.object?.sockets.has(this)) return;
        world.count("frame after its client left");
        arrive();
      });
    });
  }

  down(data: string): void {
    this.count("down", data);
    const { world } = this.platform;
    const at = (this.lastDown = this.hop(this.lastDown));
    world.after(at - world.now, `${this.name} down`, () => {
      if (world.now <= this.cutDown) this.tell(() => this.client!.message(data));
    });
  }

  /** The object closed it: what it sent before arrives first. */
  closeDown(code: number): void {
    if (!this.open) return;
    this.open = false;
    this.object?.sockets.delete(this);
    const { world } = this.platform;
    world.after(this.hop(this.lastDown) - world.now, `${this.name} closed by the object`, () => this.tell(() => this.client!.closed(code)));
  }

  /** The client closed it. */
  closeUp(): void {
    if (!this.open) return;
    this.open = false;
    const { world } = this.platform;
    this.cutDown = world.now;
    this.goneUp(this.hop(this.lastUp));
  }

  /** The network broke. Each side finds out at a time of its own, and until then goes on as if nothing had happened. */
  cut(): void {
    if (!this.open) return;
    this.open = false;
    this.platform.world.count("cut");
    const { world, random } = this.platform;
    const reach = this.platform.weather.hopMs;
    this.cutUp = world.now + random.int(reach + 1);
    this.cutDown = world.now + random.int(reach + 1);
    if (random.chance(0.3)) this.late = 1 + random.int(8 * reach + 100);
    this.goneUp(Math.max(this.lastUp, this.cutUp) + this.late + 1 + random.int(5000));
    world.after(Math.max(this.lastDown, this.cutDown) + 1 + random.int(5000) - world.now, `${this.name} cut, says the client`, () => this.tell(() => this.client!.closed(1006)));
  }

  private goneUp(at: number): void {
    const { world } = this.platform;
    world.after(at - world.now, `${this.name} gone, says the platform`, () => {
      const o = this.object;
      if (o?.sockets.delete(this)) o.socketClosed(this);
    });
  }
}

/** The end that the runtime holds: made anew for each instance of the object. */
class ServerEnd {
  readyState = 1;
  constructor(
    readonly socket: Socket,
    private readonly instance: () => Instance | null,
  ) {}
  send(data: string | ArrayBuffer): void {
    if (typeof data !== "string") throw new Error("simulator: compressed frames are not simulated");
    if (this.readyState !== 1) throw new Error("Can't call WebSocket send() after close().");
    this.instance()?.out(() => this.socket.down(data));
  }
  close(code = 1000): void {
    if (this.readyState !== 1) return;
    this.readyState = 3;
    this.instance()?.out(() => this.socket.closeDown(code));
  }
  serializeAttachment(x: unknown): void {
    this.socket.attachment = structuredClone(x);
  }
  deserializeAttachment(): unknown {
    return structuredClone(this.socket.attachment);
  }
}

/** One life of an object, from its constructor until it is evicted, reset or crashes. */
class Instance {
  readonly isolate: Isolate;
  readonly shard: Record<string, Rpc>;
  private gate: Promise<unknown>;
  /** What it sent after writes that are not durable. */
  private held: Array<() => void> = [];
  private syncs: Array<() => void> = [];
  private readonly ends = new Map<Socket, ServerEnd>();
  /** Calls and events that have not ended. */
  busy = 0;

  constructor(readonly object: DurableObjectSim) {
    const { platform } = object;
    const { world } = platform;
    this.isolate = new Isolate(world, object.name, platform.program, world.random(`${object.name}#${object.lives}`), {
      skew: object.skew,
      modules: {
        "cloudflare:workers": {
          DurableObject: class {
            constructor(
              readonly ctx: unknown,
              readonly env: unknown,
            ) {}
          },
          env: platform.vars,
        },
      },
      globals: { WebSocketPair: platform.pair() },
    });
    const start = platform.random.int(platform.weather.startMs + 1);
    this.gate = start ? new Promise((done) => void world.after(start, `${object.name} started`, () => done(null))) : Promise.resolve();
    platform.boot(this.isolate.exports);
    this.shard = new (this.isolate.exports.Shard as new (ctx: unknown, env: unknown) => Record<string, Rpc>)(this.context(), platform.envFor(this));
  }

  get alive(): boolean {
    return !this.isolate.dead;
  }

  /** Runs `f` once the constructor's `blockConcurrencyWhile` is over. */
  async enter<T>(f: () => T): Promise<Awaited<T>> {
    this.busy++;
    try {
      await this.gate;
      return await f();
    } finally {
      this.busy--;
    }
  }

  /** The output gate: `send` waits until what is written now is durable. */
  out(send: () => void): void {
    if (!this.alive) return;
    if (this.object.disk.dirty && !this.object.platform.noOutputGate) this.held.push(send);
    else send();
  }

  flushed(): void {
    const { held, syncs } = this;
    this.held = [];
    this.syncs = [];
    for (const f of held) f();
    for (const f of syncs) f();
  }

  end(socket: Socket): ServerEnd {
    let e = this.ends.get(socket);
    if (!e) this.ends.set(socket, (e = new ServerEnd(socket, () => (this.alive ? this : null))));
    return e;
  }

  get idle(): boolean {
    return this.busy === 0 && this.isolate.timers === 0 && !this.object.disk.dirty && this.held.length === 0;
  }

  private context(): unknown {
    const { object } = this;
    const { disk } = object;
    const never = new Promise<never>(() => {});
    /** A dead instance's code may still be running, to the end of its turn: what it asks of the platform does nothing. */
    const alive = () => {
      if (!this.alive) throw new Error("simulator: this instance of the object is over");
    };
    return {
      id: object.id,
      waitUntil: (p: Promise<unknown>) => void this.enter(() => p).catch((e: unknown) => this.isolate.world.note(`${object.name} waitUntil failed: ${(e as Error)?.message}`)),
      blockConcurrencyWhile: (f: () => Promise<unknown>) => {
        const run = Promise.resolve().then(f);
        this.gate = Promise.all([this.gate, run]);
        // The platform resets the object.
        run.catch((e: unknown) => this.alive && object.crash(`its constructor failed: ${(e as Error)?.stack}`));
        return run;
      },
      abort: (why?: string) => {
        object.crash(`abort: ${why ?? ""}`);
        throw new Error(why ?? "aborted");
      },
      acceptWebSocket: (ws: ServerEnd, tags: string[] = []) => {
        ws.socket.tags = tags;
        ws.socket.object = object;
        object.sockets.add(ws.socket);
        this.ends.set(ws.socket, ws);
      },
      getWebSockets: (tag?: string) => [...object.sockets].filter((s) => tag === undefined || s.tags.includes(tag)).map((s) => this.end(s)),
      getTags: (ws: ServerEnd) => ws.socket.tags,
      setWebSocketAutoResponse: () => {},
      getWebSocketAutoResponseTimestamp: () => null,
      storage: {
        sql: {
          exec: (sql: string, ...params: unknown[]) => (alive(), disk.exec(sql, ...params)),
          get databaseSize() {
            return disk.size;
          },
        },
        transactionSync: <T>(f: () => T) => (alive(), disk.transactionSync(f)),
        // Until what is written now is durable. Other events may come meanwhile.
        sync: () => (!this.alive ? never : disk.dirty ? new Promise<void>((done) => void this.syncs.push(done)) : Promise.resolve()),
        getAlarm: async () => (!this.alive ? never : object.alarm === null ? null : object.alarm + object.skew),
        setAlarm: async (at: number | Date) => (this.alive ? object.setAlarm(Number(at) - object.skew) : never),
        deleteAlarm: async () => (this.alive ? object.setAlarm(null) : never),
        getCurrentBookmark: async () => {
          throw new Error("simulator: no point-in-time recovery yet");
        },
        ...Object.fromEntries(
          ["get", "put", "delete", "list", "deleteAll", "onNextSessionRestoreBookmark"].map((k) => [
            k,
            () => {
              throw new Error(`simulator: storage.${k} is not simulated`);
            },
          ]),
        ),
      },
    };
  }
}

export class DurableObjectSim {
  readonly disk = new Disk();
  readonly sockets = new Set<Socket>();
  readonly id: { toString(): string; name: string; equals(o: unknown): boolean };
  readonly skew: number;
  instance: Instance | null = null;
  lives = 0;
  /** As the instance sees it, in the world's time; `durable` is what a crash leaves. */
  alarm: number | null = null;
  private durable: number | null = null;
  private armed: Scheduled | null = null;
  /** The alarm that fired and whose turn is not durable yet: the platform runs it again after a crash. */
  private firing: { retry: number } | null = null;
  private fired = false;
  /** Who waits for an answer. */
  private readonly callers = new Set<(e: Error) => void>();

  constructor(
    readonly platform: Platform,
    readonly name: string,
  ) {
    const { world, weather } = platform;
    this.id = { toString: () => `id:${name}`, name, equals: (o) => String(o) === `id:${name}` };
    this.skew = Math.round((world.random(`skew ${name}`).next() * 2 - 1) * weather.skewMs);
    this.disk.onDirty = () =>
      world.after(platform.random.int(weather.flushMs + 1), `${name} flush`, () => {
        if (!this.disk.dirty) return; // (a crash came first)
        if (platform.random.chance(weather.flushFails)) return this.crash("its writes failed");
        this.flush();
      });
  }

  private flush(): void {
    try {
      this.disk.flush();
    } catch (e) {
      return this.crash(`its commit was refused: ${(e as Error).message}`);
    }
    this.durable = this.alarm;
    if (this.fired) {
      this.firing = null;
      this.fired = false;
    }
    this.arm();
    this.instance?.flushed();
  }

  private up(): Instance {
    if (!this.instance) {
      this.lives++;
      this.instance = new Instance(this);
    }
    return this.instance;
  }

  /** Memory is lost, and what is not durable. */
  crash(why: string): void {
    const { world, random } = this.platform;
    world.note(`${this.name} CRASH ${why}`);
    world.count(this.disk.dirty ? "crash that lost writes" : "crash");
    if (this.instance) this.instance.isolate.dead = true;
    this.instance = null;
    this.disk.lose();
    this.alarm = this.durable;
    if (this.firing && this.durable === null && this.firing.retry < 6) {
      // The first crash queued this retry on the platform. Other starts and crashes during
      // backoff must neither start another copy nor move its deadline.
      if (!this.armed) {
        const retry = this.firing.retry + 1;
        this.armed = world.after(2000 * 2 ** (retry - 1) + random.int(1000), `${this.name} alarm again`, () => this.fire(retry));
      }
    } else {
      this.firing = null;
      this.arm();
    }
    this.fired = false;
    // A cut or client-closed socket already has open=false but may still have frames in flight.
    // Unlike eviction, a crash detaches those sockets too, before a new instance can see them.
    for (const s of this.sockets) {
      s.closeDown(1006);
      s.object = null;
    }
    this.sockets.clear();
    for (const reject of this.callers) reject(Object.assign(new Error("Durable Object reset"), random.chance(0.5) ? { retryable: true } : {}));
    this.callers.clear();
  }

  /** Memory is lost, and nothing else: the platform does it to an object that has nothing to do. */
  evict(): boolean {
    if (!this.instance?.idle) return false;
    this.platform.world.note(`${this.name} EVICTED`);
    this.platform.world.count("eviction");
    this.instance.isolate.dead = true;
    this.instance = null;
    return true;
  }

  setAlarm(at: number | null): void {
    if (at === this.alarm) return;
    this.alarm = at;
    this.disk.touched();
  }

  private arm(): void {
    if (this.firing) return;
    if (this.armed) this.armed.cancelled = true;
    this.armed = null;
    if (this.durable === null) return;
    const { world, random, weather } = this.platform;
    this.armed = world.after(this.durable - world.now + random.int(weather.alarmLateMs + 1), `${this.name} alarm`, () => this.fire(0));
  }

  private fire(retry: number): void {
    this.armed = null;
    this.firing = { retry };
    this.fired = false;
    this.alarm = this.durable = null;
    this.platform.world.count(retry ? "alarm again" : "alarm");
    const it = this.up();
    it.enter(() => it.shard.alarm!({ retryCount: retry, isRetry: retry > 0 })).then(
      () => {
        if (!it.alive) return;
        this.fired = true;
        // Its end is a write of the platform's own.
        this.disk.touched();
      },
      (e: unknown) => it.alive && this.crash(`its alarm threw: ${(e as Error)?.stack}`),
    );
  }

  socketMessage(s: Socket, data: string): void {
    if (!this.sockets.has(s)) return;
    const it = this.up();
    it.enter(() => it.shard.webSocketMessage!(it.end(s), data)).catch((e: unknown) => it.alive && this.platform.world.broken.push(`webSocketMessage: ${(e as Error)?.stack}`));
  }

  socketClosed(s: Socket): void {
    const it = this.up();
    it.enter(() => it.shard.webSocketClose!(it.end(s), 1006, "", false)).catch((e: unknown) => it.alive && this.platform.world.broken.push(`webSocketClose: ${(e as Error)?.stack}`));
  }

  /** A call that arrived. `answer` and `refuse` are the way back, which has a hop of its own. */
  call(method: string, args: unknown[], answer: (v: unknown) => void, refuse: (e: Error) => void): void {
    this.callers.add(refuse);
    const it = this.up();
    it.enter(() => {
      if (typeof it.shard[method] !== "function") throw new TypeError(`The RPC receiver does not implement the method "${method}".`);
      return it.shard[method]!(...args);
    }).then(
      (v) => it.out(() => this.callers.delete(refuse) && answer(v)),
      (e: unknown) => it.out(() => this.callers.delete(refuse) && refuse(e as Error)),
    );
  }
}

export class Platform {
  readonly world: World;
  readonly weather: Weather;
  readonly program: Program;
  readonly boot: PlatformOptions["boot"];
  readonly random: Random;
  readonly objects = new Map<string, DurableObjectSim>();
  readonly sockets: Socket[] = [];
  /** The Worker's variables, and nothing that is bound to it. */
  readonly vars: Record<string, unknown> = {};
  /** Planted: what an object sends leaves before what it wrote is durable. */
  noOutputGate = false;
  readonly resend: boolean;
  private worker: { isolate: Isolate; fetch: (request: Request) => Promise<Response> } | null = null;
  private workers = 0;

  constructor(o: PlatformOptions) {
    this.world = o.world;
    this.weather = o.weather;
    this.program = o.program;
    this.boot = o.boot;
    this.random = o.world.random("platform");
    this.resend = o.world.random("resend").chance(0.1);
  }

  hop(): number {
    return this.random.int(this.weather.hopMs + 1);
  }

  object(name: string): DurableObjectSim {
    let o = this.objects.get(name);
    if (!o) this.objects.set(name, (o = new DurableObjectSim(this, name)));
    return o;
  }

  /** `WebSocketPair` of one isolate. */
  pair(): unknown {
    const platform = this;
    return class {
      constructor() {
        const s = new Socket(platform, `ws${platform.sockets.length}`);
        platform.sockets.push(s);
        return { 0: s, 1: new ServerEnd(s, () => s.object?.instance ?? null) } as unknown as object;
      }
    };
  }

  /** The bindings, as `caller` has them: what it sends waits for its own output gate, and an answer to a dead one is lost. */
  envFor(caller: { alive: boolean; out(send: () => void): void }): Record<string, unknown> {
    const { world } = this;
    const get = (id: { name: string }) =>
      new Proxy({} as Record<string, Rpc>, {
        get: (_t, method) => {
          if (typeof method !== "string" || method === "then") return undefined;
          return (...given: unknown[]) => {
            const args = method === "fetch" ? given : structuredClone(given);
            return new Promise((resolve, reject) => {
              const back = (f: () => void) => world.after(this.hop(), `${id.name}.${method} answered`, () => caller.alive && f());
              caller.out(() =>
                world.after(this.hop(), `${id.name}.${method}`, () =>
                  this.object(id.name).call(
                    method,
                    args,
                    (v) => back(() => resolve(v instanceof Response ? v : structuredClone(v))),
                    (e) => back(() => reject(e)),
                  ),
                ),
              );
            });
          };
        },
      });
    return { ...this.vars, SHARD: { idFromName: (name: string) => this.object(name).id, get } };
  }

  /** The Worker, from outside: a request takes a hop to it. A new one starts now and then, with nothing in its memory. */
  fetch(request: Request): Promise<Response> {
    if (!this.worker || this.random.chance(0.05)) {
      const isolate = new Isolate(this.world, `worker${this.workers++}`, this.program, this.world.random(`worker ${this.workers}`), {
        modules: { "cloudflare:workers": { DurableObject: class {}, env: this.vars } },
        globals: { WebSocketPair: this.pair() },
      });
      const app = this.boot(isolate.exports);
      const env = this.envFor({ alive: true, out: (send) => send() });
      this.worker = { isolate, fetch: (r) => app.fetch(r, env, { waitUntil: (p: Promise<unknown>) => void p.catch(() => {}), passThroughOnException: () => {} }) };
    }
    const { worker } = this;
    return new Promise((resolve, reject) =>
      this.world.after(this.hop(), `request ${new URL(request.url).pathname}`, () => {
        worker.fetch(request).then(
          (r) => this.world.after(this.hop(), `response ${r.status}`, () => resolve(r)),
          (e: unknown) => {
            this.world.broken.push(`the Worker threw: ${(e as Error)?.stack}`);
            reject(e);
          },
        );
      }),
    );
  }

  close(): void {
    for (const o of this.objects.values()) o.disk.close();
  }
}
