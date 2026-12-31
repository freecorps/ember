// The cursor of a tab, or of an instance, that is gone while its member stays (#808): another tab of a `multiTab` group,
// or another instance of the client, keeps the member in the room, so no `leave` tells the others. Plain and encrypted,
// over the client's fake server and the fake tabs. On real time (WebCrypto is no timer), with long hub timeouts.
import { EmberClient, type ChannelOptions } from "@freecorps/ember-client";
import { FakeBrowser, FakeEmberServer } from "@freecorps/ember-client/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { encryptedChannels } from "../src/e2ee.ts";
import { Presence, type ChannelSource } from "../src/index.ts";

const open: Array<{ close(): void }> = [];
afterEach(() => {
  for (const x of open.splice(0)) x.close();
});
const until = (cond: () => unknown) =>
  vi.waitFor(
    () => {
      if (!cond()) throw new Error("condition not met");
    },
    { timeout: 5_000, interval: 2 },
  );

const at = { x: 1, y: 2 };
const never = () => new Promise<string>(() => {});

function setup(kind: "plain" | "encrypted", server = new FakeEmberServer({ ephemeral: true })) {
  const browser = new FakeBrowser();
  /** By user, the network of the client that was made last. */
  const nets = new Map<string, (e: "online" | "offline") => void>();
  /** The room's key, as every client has it. */
  const room = { epoch: 3 };
  const keyOf = (epoch: number) => ({ epoch, key: new Uint8Array(32).fill(epoch) });
  const client = (user: string, multiTab?: ConstructorParameters<typeof EmberClient>[0]["multiTab"]) => {
    const c = new EmberClient({ url: "https://ember.test", WebSocket: server.WebSocket, fetch: server.fetch, connectivity: { subscribe: (e) => (nets.set(user, e), () => {}) }, heartbeat: false, defaultShard: "room:1", backoff: { initialMs: 5, maxMs: 10 }, auth: () => `user:${user}`, ...(multiTab ? { multiTab } : {}) });
    open.push(c);
    return c;
  };
  /** Each with a source of its own, as components that do not know of each other have. */
  const presence = (c: EmberClient, user: string) => {
    const source: ChannelSource = kind === "plain" ? c : encryptedChannels(c, { user, epochGraceMs: 0, key: (_room, epoch) => keyOf(epoch ?? room.epoch) });
    const p = new Presence(source, "room:1", { cursorThrottleMs: 0 });
    open.push(p);
    return p;
  };
  const tab = async () => {
    const t = browser.tab();
    /** The frames this tab gave to its leader. */
    const frames: string[] = [];
    const BroadcastChannel = class extends t.BroadcastChannel {
      override postMessage(m: unknown): void {
        frames.push(String((m as { data?: unknown }).data));
        super.postMessage(m);
      }
    };
    const c = client("ana", { locks: t.locks, BroadcastChannel, lifecycle: false, openTimeoutMs: 20_000, clientIdTimeoutMs: 20_000 });
    await until(() => c.tabRole === "leader" || c.tabRole === "follower");
    const p = presence(c, "ana");
    await until(() => p.status() === "joined");
    return { t, c, p, frames, net: nets.get("ana")! };
  };
  return { server, room, client, presence, tab };
}

describe.each(["plain", "encrypted"] as const)("a cursor whose tab or instance is gone, its member still in (%s)", (kind) => {
  it.each<[string, (b: Awaited<ReturnType<ReturnType<typeof setup>["tab"]>>) => void]>([
    ["crashed", (b) => b.t.crash()],
    ["closed its client", (b) => b.c.close()],
    ["closed its presence", (b) => b.p.close()],
    ["signed out", (b) => b.c.setAuth(undefined)],
    ["signed out, then closed", (b) => (b.c.setAuth(undefined), b.p.close())],
    ["closed, then signed out", (b) => (b.p.close(), b.c.setAuth(undefined))],
    ["closed, then took a source that has not answered", (b) => (b.p.close(), b.c.setAuth(never))],
    ["took a source that has not answered, then closed", (b) => (b.c.setAuth(never), b.p.close())],
  ])("multiTab: a tab that %s", async (_how, go) => {
    const { client, presence, tab } = setup(kind);
    const [a, b] = [await tab(), await tab()];
    const z = presence(client("zoe"), "zoe");
    await until(() => z.members().length === 2);
    expect(a.p.self()).toBe(b.p.self());
    a.p.moveCursor(at);
    b.p.moveCursor(at);
    await until(() => z.cursors().length === 2 && a.p.cursors().length === 1);
    go(b);
    await until(() => a.p.cursors().length === 0);
    // (One that signed out is there as nobody, with a cursor of its own.)
    await until(() => !z.cursors().some((c) => c.key === b.p.key && c.user === "ana"));
    expect(z.cursors().filter((c) => c.user === "ana").map((c) => c.key)).toEqual([a.p.key]);
    expect(z.members().filter((m) => m.user === "ana").map((m) => m.id)).toEqual([a.p.self()]);
  });

  it.each(["ana", "eve", null])("an instance closed while a new source had not answered, another one still in (as %s)", async (next) => {
    const { client, presence } = setup(kind);
    const ca = client("ana");
    const [a1, a2] = [presence(ca, "ana"), presence(ca, "ana")];
    const z = presence(client("zoe"), "zoe");
    await until(() => z.members().length === 2);
    a1.moveCursor(at);
    a2.moveCursor(at);
    await until(() => z.cursors().length === 2);
    let answer!: (t: string | null) => void;
    ca.setAuth(() => new Promise<string | null>((r) => (answer = r)));
    a1.close();
    answer(next && `user:${next}`);
    await until(() => z.members().some((m) => !m.self && m.user === next) && !z.cursors().some((c) => c.key === a1.key));
    // What is sealed as ana does not open as another user's: none of hers is left as the new one's, or as hers.
    if (kind === "encrypted" && next !== "ana") await until(() => z.cursors().length === 0);
    else await until(() => z.cursors().length === 1 && z.cursors()[0]!.key === a2.key && z.cursors()[0]!.user === next);
  });

  it("one that left the surface while a new source had not answered goes; those of the others that rest come back by themselves", async () => {
    const { client, presence } = setup(kind);
    const ca = client("ana");
    const a = presence(ca, "ana");
    const z = presence(client("zoe"), "zoe");
    await until(() => z.members().length === 2 && a.members().length === 2);
    a.moveCursor(at);
    z.moveCursor(at);
    await until(() => z.cursors().length === 1 && a.cursors().length === 1);
    let answer!: (t: string) => void;
    ca.setAuth(() => new Promise<string>((r) => (answer = r)));
    a.moveCursor(null);
    answer("user:ana");
    await until(() => a.status() === "joined" && z.cursors().length === 0);
    await until(() => a.cursors().length === 1);
    expect(a.cursors()[0]).toMatchObject({ user: "zoe", key: z.key, at });
  });
});

it("encrypted: the last word a tab gave is sealed again once the room's epoch moves", async () => {
  const { client, presence, tab, room } = setup("encrypted");
  const [a, b] = [await tab(), await tab()];
  const z = presence(client("zoe"), "zoe");
  await until(() => z.members().length === 2);
  b.p.moveCursor(at);
  await until(() => z.cursors().length === 1 && a.p.cursors().length === 1);
  room.epoch = 4;
  // The tab learns of it by a message of the others; then it is gone, and the old epoch opens nowhere (no grace).
  z.moveCursor({ x: 5, y: 5 });
  await until(() => b.p.cursors()[0]?.at.x === 5);
  await until(() => b.frames.some((f) => f.includes('"last"') && f.includes('"4.')));
  // The leader has it once something the tab sent after it has come through.
  b.p.moveCursor({ x: 9, y: 9 });
  await until(() => z.cursors()[0]?.at.x === 9);
  b.t.crash();
  await until(() => z.cursors().length === 0 && a.p.cursors().every((c) => c.key !== b.p.key));
});

it("over a channel that takes no last word, `close` publishes that the cursor is gone", () => {
  const said: unknown[] = [];
  const source = {
    channel: (name: string, _o?: ChannelOptions) => ({ name, shard: "s", status: () => "joined", error: () => null, members: () => [], self: () => "m1", publish: (d: unknown) => (said.push(d), true), setState() {}, subscribe: () => () => {}, onChange: () => () => {}, leave: () => void said.push("left") }),
  } as unknown as ChannelSource;
  const p = new Presence(source, "room:1");
  p.moveCursor(at);
  p.close();
  expect(said).toEqual([{ k: "cursor", key: p.key, at }, { k: "cursor", key: p.key, at: null }, "left"]);
});

it("a channel that an app made around the client's: `close` goes through its `publish`, and nothing past it", async () => {
  type Raw = ReturnType<ChannelSource["channel"]>;
  const ways: Record<string, (raw: Raw, own: Pick<Raw, "publish">) => Raw> = {
    spread: (raw, own) => ({ ...raw, ...own }),
    assign: (raw, own) => Object.assign({}, raw, own),
    "Object.create": (raw, own) => Object.assign(Object.create(raw) as Raw, own),
    "patched in place": (raw, own) => Object.assign(raw, own),
    // (As Vue's `reactive`: one proxy per object, and the functions as they are.)
    "a proxy that wraps the objects it returns": (raw, own) => {
      const made = new Map<object, object>();
      const deep = <T extends object>(o: T): T => {
        if (!made.has(o)) made.set(o, new Proxy(o, { get: (t, k, r) => ((v: unknown) => (typeof v === "object" && v !== null ? deep(v) : v))(o === (raw as object) && k in own ? own[k as "publish"] : Reflect.get(t, k, r)) }));
        return made.get(o) as T;
      };
      return deep(raw);
    },
    "a proxy that wraps the functions too": (raw, own) =>
      new Proxy(raw, {
        get: (t, k) => {
          const v: unknown = k in own ? own[k as "publish"] : Reflect.get(t, k);
          return typeof v === "function" ? (...a: unknown[]) => (v as (...a: unknown[]) => unknown)(...a) : v;
        },
      }),
    proxy: (raw, own) => new Proxy(raw, { get: (t, k) => (k in own ? own[k as "publish"] : Reflect.get(t, k)) }),
    "a proxy that binds": (raw, own) =>
      new Proxy(raw, {
        get: (t, k) => {
          const v: unknown = k in own ? own[k as "publish"] : Reflect.get(t, k);
          return typeof v === "function" ? (v.bind(t) as unknown) : v;
        },
      }),
  };
  for (const [way, wrap] of Object.entries(ways)) {
    for (const order of ["alone", "under encryptedChannels", "around encryptedChannels"] as const) {
      const { server, client } = setup("plain");
      const c = client("ana");
      const sealed = (source: ChannelSource) => encryptedChannels(source, { user: "ana", key: () => ({ epoch: 3, key: new Uint8Array(32).fill(3) }) });
      const inner = order === "around encryptedChannels" ? sealed(c) : c;
      let through = 0;
      const wrapped = {
        channel: (name: string, o?: ChannelOptions) => {
          const raw = inner.channel(name, o);
          const { publish } = raw;
          return wrap(raw, { publish: (d) => (through++, publish({ wrapped: d })) });
        },
      } as ChannelSource;
      const p = new Presence(order === "under encryptedChannels" ? sealed(wrapped) : wrapped, "room:1");
      await until(() => p.status() === "joined");
      p.moveCursor(at);
      p.close();
      const sent = () => server.history.flatMap((ws) => ws.sent).filter((m) => typeof m === "object");
      await until(() => sent().some((m) => m.t === "leave"));
      const pubs = sent().flatMap((m) => (m.t === "pub" ? [Object.keys(m.data as object).join()] : []));
      const form = order === "around encryptedChannels" ? "c" : "wrapped";
      expect([way, order, through, pubs]).toEqual([way, order, 2, [form, form]]);
    }
  }
});

it("multiTab: a tab that comes back keeps its cursor, though the shard refused for the rate what the leader said for it", async () => {
  let refused = 0;
  const gone = (d: unknown) => (d as { k?: string; at?: unknown }).k === "cursor" && (d as { at: unknown }).at === null;
  const { client, presence, tab } = setup("plain", new FakeEmberServer({ batch: true, ephemeral: { payload: (d) => (gone(d) && refused++ === 0 ? "rate_limited" : undefined) } }));
  const [a, b] = [await tab(), await tab()];
  const z = presence(client("zoe"), "zoe");
  await until(() => z.members().length === 2);
  b.p.moveCursor(at);
  await until(() => z.cursors().length === 1);
  b.net("offline");
  await until(() => refused === 1);
  b.net("online");
  await until(() => b.p.status() === "joined");
  // What follows on the shared socket, after all that the leader says for the tab.
  for (const x of [1, 2]) {
    a.p.moveCursor({ x, y: 0 });
    await until(() => z.cursors().some((c) => c.key === a.p.key && c.at.x === x));
  }
  expect(z.cursors().map((c) => c.key).sort()).toEqual([a.p.key, b.p.key].sort());
  expect(refused).toBe(1);
});

it("back in as the same member, it says where its cursor is before it asks for the others': at the limit of the rate that one is refused", async () => {
  const { server, client, presence } = setup("plain");
  const ca = client("ana");
  const a = presence(ca, "ana");
  await until(() => a.status() === "joined");
  a.moveCursor(at);
  const pubs = () => server.history.flatMap((ws) => ws.sent).flatMap((m) => (typeof m === "object" && m.t === "pub" ? [(m.data as { key: string }).key] : []));
  await until(() => pubs().length === 1);
  let answer!: (t: string) => void;
  ca.setAuth(() => new Promise<string>((r) => (answer = r)));
  answer("user:ana");
  await until(() => pubs().length === 3);
  expect(pubs()).toEqual([a.key, a.key, "?"]);
});

it("who asks for the cursors within a short while gets one answer, unless the cursor moved after the last of them", async () => {
  vi.useFakeTimers();
  try {
    const said: unknown[] = [];
    let hear!: (m: unknown) => void;
    const source = {
      channel: (name: string) => ({ name, shard: "s", status: () => "joined", error: () => null, members: () => [], self: () => "m1", publish: (d: unknown) => (said.push(d), true), setState() {}, subscribe: (l: typeof hear) => ((hear = l), () => {}), onChange: () => () => {}, leave() {} }),
    } as unknown as ChannelSource;
    const p = new Presence(source, "room:1");
    open.push(p);
    const ask = async (from: string, after: number) => {
      await vi.advanceTimersByTimeAsync(after);
      hear({ from, user: null, data: { k: "typing", key: "?", on: false } });
    };
    await ask("m2", 0);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(said).toEqual([]); // no cursor, no answer
    p.moveCursor(at);
    said.length = 0;
    await ask("m2", 100);
    await ask("m3", 100);
    await ask("m4", 100);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(said).toEqual([{ k: "cursor", key: p.key, at }]);
    await ask("m2", 0);
    await vi.advanceTimersByTimeAsync(100);
    p.moveCursor({ x: 7, y: 7 });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(said).toHaveLength(2);
  } finally {
    vi.useRealTimers();
  }
});
