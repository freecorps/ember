/**
 * `defineApp({ admitShard })` and `tokenInUpgrade` (#1043) against the real runtime: who may reach a shard is judged by the token that comes
 * with the upgrade, and a shard that nobody may reach is never made.
 */
import { env, listDurableObjectIds } from "cloudflare:test";
import { expect, it } from "vitest";
import { EmberClient, unsafeRef, type EmberClientOptions } from "../../src/index.ts";
import { FakeBrowser } from "../../src/testing.ts";
import { upgradeProtocols } from "../../src/upgrade.ts";
import { upgradeOffer } from "../../../runtime/src/upgrade.ts";
import { SelfWebSocket } from "./socket.ts";

const ns = (env as unknown as { SHARD: DurableObjectNamespace }).SHARD;
const exists = async (shard: string) => {
  const id = ns.idFromName(shard);
  return (await listDurableObjectIds(ns)).some((x) => x.equals(id));
};
const whose = unsafeRef<"query">("whose:page");
const open: EmberClient[] = [];
function client(shard: string, token: string | null, o: Partial<EmberClientOptions> = {}) {
  const errors: string[] = [];
  const c = new EmberClient({
    url: "http://ember", WebSocket: SelfWebSocket, connectivity: null, httpFirst: false, defaultShard: shard, tokenInUpgrade: true, backoff: { initialMs: 5, maxMs: 20 },
    onError: (e) => void errors.push(e.code),
    ...(token ? { auth: async () => token } : {}),
    ...o,
  });
  open.push(c);
  const w = c.watchQuery(whose, { closed: [] });
  w.subscribe(() => undefined);
  return { c, errors, now: () => w.getSnapshot() };
}
const shares = (browser: FakeBrowser) => {
  const { locks, BroadcastChannel } = browser.tab();
  return { locks, BroadcastChannel, lifecycle: false, clientIdTimeoutMs: 60_000, openTimeoutMs: 60_000 };
};
const until = (f: () => unknown) => expect.poll(f, { timeout: 4_000, interval: 5 });

it("the token goes with the upgrade: its user reaches the room, and nobody else makes it", async () => {
  const shard = `room:of-${crypto.randomUUID()}`;
  const user = shard.slice("room:of-".length);
  const none = client(shard, null);
  const other = client(shard, "good:eve");
  // A client that gives its token once it is connected is anonymous when its socket opens.
  const late = client(shard, `good:${user}`, { tokenInUpgrade: false });
  for (const x of [none, other, late]) {
    await until(() => x.now().status).toBe("error");
    expect(x.now().error).toMatchObject({ code: "shard_refused" });
    expect(x.errors).toContain("shard_refused");
  }
  expect(late.now().error?.message).toMatch(/tokenInUpgrade: true/);
  expect(await exists(shard)).toBe(false);

  const own = client(shard, `good:${user}`);
  await until(() => own.now().value).toBe(`${user}'s page`);
  expect(own.errors).toEqual([]);
  expect(await exists(shard)).toBe(true);
  // The token is in no URL.
  expect(SelfWebSocket.log.map((s) => s.url).filter((u) => u.includes(user) && !u.endsWith(encodeURIComponent(shard)))).toEqual([]);
  for (const c of open.splice(0)) c.close();
});

it("a refused client gets in once its user signs in", async () => {
  const user = crypto.randomUUID();
  const x = client(`room:of-${user}`, null);
  await until(() => x.now().status).toBe("error");
  x.c.setAuth(async () => `good:${user}`);
  await until(() => x.now().value).toBe(`${user}'s page`);
  x.c.close();
});

it("tabs that share a socket: the leader opens it with their token", async () => {
  const user = crypto.randomUUID();
  const browser = new FakeBrowser();
  const tab = () => client(`room:of-${user}`, `good:${user}`, { multiTab: shares(browser) });
  const [a, b] = [tab(), tab()];
  for (const t of [a, b]) await until(() => t.now().value).toBe(`${user}'s page`);
  expect(SelfWebSocket.log.filter((s) => s.url.includes(user))).toHaveLength(1);
  for (const t of [a, b]) t.c.close();
});

it("the offer that a client makes is the one that the Worker reads", () => {
  const read = (protocols: string[] | null) => upgradeOffer(new Headers(protocols ? { "sec-websocket-protocol": protocols.join(", ") } : {}));
  for (const token of ["a.b-c_d.e", "session.x+/y==%3D", "~~~"]) {
    const offer = upgradeProtocols(token);
    // What RFC 6455 lets a subprotocol be made of.
    for (const p of offer) expect(p).toMatch(/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/);
    expect(read(offer)).toEqual({ token });
  }
  expect([null, "não", "a\nb"].map((t) => read(upgradeProtocols(t)))).toEqual([{ token: null }, { token: null }, { token: null }]);
  expect([read(["graphql-ws"]), read(null), read(["ember", "ember.token.%"])]).toEqual([null, null, { token: null }]);
});
