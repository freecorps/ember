// A client's device: what it stores outlives the app, and its network comes and goes. Each start of the app is an isolate of its own.
import { Isolate, type Program } from "./isolate.ts";
import type { Platform, Socket } from "./platform.ts";
import type { Random } from "./random.ts";
import type { World } from "./world.ts";

interface Stored {
  mid: string;
  args: { op: number };
}

export class Device {
  app: { isolate: Isolate; client: any; ref: (name: string) => unknown } | null = null;
  starts = 0;
  /** The device's own storage: what it holds when the app is killed is what the next start finds. */
  /** Once put succeeds, even removing the row cannot discharge the obligation to answer. */
  readonly stored = new Set<number>();
  private readonly pending = new Map<string, string>();
  private clientId: string | null = null;
  private sockets = new Set<Socket>();
  private online = true;
  private readonly random: Random;

  constructor(
    readonly world: World,
    readonly platform: Pick<Platform, "fetch">,
    readonly program: Program,
    readonly name: string,
    /** Of a request, or of its answer: how likely it is lost. */
    public loss: number,
    private readonly restored: (args: any, result: { ok: true; value: unknown } | { ok: false; error: unknown }) => void,
  ) {
    this.random = world.random(`device ${name}`);
  }

  pendingMids(): string[] {
    return [...this.pending.keys()];
  }

  start(): void {
    const { world, platform, name } = this;
    this.starts++;
    const isolate = new Isolate(world, `${name}.${this.starts}`, this.program, world.random(`${name}#${this.starts}`));
    /** A killed app does nothing more: what it awaits never comes. */
    const here = <T>(f: () => T): T | Promise<never> => (isolate.dead ? new Promise<never>(() => {}) : f());
    const device = this;
    class WebSocketSim {
      onopen: ((e: unknown) => void) | null = null;
      onmessage: ((e: { data: string }) => void) | null = null;
      onclose: ((e: { code: number }) => void) | null = null;
      onerror: ((e: unknown) => void) | null = null;
      readyState = 0;
      private socket: Socket | null = null;
      constructor(url: string) {
        device.request(new Request(url.replace(/^ws/, "http"), { headers: { Upgrade: "websocket" } })).then(
          (r) => {
            const s = (r as unknown as { webSocket?: Socket }).webSocket;
            // The app went away, or gave up, while it was connecting.
            if (isolate.dead || this.readyState === 3) return s?.cut();
            if (!s) return this.gone(1006);
            this.socket = s;
            device.sockets.add(s);
            this.readyState = 1;
            this.onopen?.({});
            s.attach({
              message: (data) => void (this.readyState === 1 && !isolate.dead && this.onmessage?.({ data })),
              closed: (code) => {
                device.sockets.delete(s);
                this.gone(code);
              },
            });
          },
          () => this.gone(1006),
        );
      }
      private gone(code: number): void {
        if (this.readyState === 3 || isolate.dead) return;
        this.readyState = 3;
        this.onclose?.({ code });
      }
      send(data: string): void {
        this.socket!.up(data);
      }
      close(): void {
        this.readyState = 3;
        if (this.socket) device.sockets.delete(this.socket);
        this.socket?.closeUp();
      }
    }
    const { EmberClient, unsafeRef } = isolate.exports;
    const client = new EmberClient({
      url: "http://sim",
      WebSocket: WebSocketSim,
      fetch: (url: string, init: RequestInit) => new Promise((resolve, reject) => void this.request(new Request(url, init)).then((r) => isolate.dead || resolve(r), (e: unknown) => isolate.dead || reject(e))),
      connectivity: null,
      storage: {
        getClientId: () => here(() => this.clientId),
        setClientId: (id: string) => here(() => void (this.clientId = id)),
        load: () => here(() => [...this.pending.values()].map((r) => JSON.parse(r) as Stored)),
        put: (r: Stored) => here(() => {
          this.pending.set(r.mid, JSON.stringify(r));
          this.stored.add(r.args.op);
        }),
        remove: (mid: string) => here(() => void this.pending.delete(mid)),
      },
      onRestoredMutationResult: (r: { args: unknown }, result: { ok: true; value: unknown }) => {
        world.count("mutation answered after a restart");
        this.restored(r.args, result);
      },
    });
    this.app = { isolate, client, ref: unsafeRef };
  }

  /** The app is killed, with no word to anyone. */
  kill(): void {
    if (!this.app) return;
    this.world.note(`${this.name} KILLED`);
    this.world.count(this.pending.size ? "app killed with mutations pending" : "app killed");
    this.app.isolate.dead = true;
    this.app = null;
    this.cut();
  }

  cut(): void {
    for (const s of this.sockets) s.cut();
    // (Each stays until its side finds out.)
  }

  network(on: boolean): void {
    this.world.note(`${this.name} ${on ? "online" : "OFFLINE"}`);
    this.online = on;
    if (!on) this.cut();
  }

  private request(request: Request): Promise<Response> {
    const failed = () => new Promise<never>((_, reject) => void this.world.after(this.random.int(3000), `${this.name} request failed`, () => reject(new TypeError("fetch failed"))));
    if (!this.online || this.random.chance(this.loss)) return failed();
    return this.platform.fetch(request).then((r) => {
      if (this.online && !this.random.chance(this.loss)) return r;
      this.world.count("answer lost");
      (r as unknown as { webSocket?: Socket }).webSocket?.cut();
      return failed();
    });
  }
}
