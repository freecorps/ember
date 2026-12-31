// A signed URL ends by itself (#1155): who is subscribed gets another in time, also over a hibernation, and nobody new is given one that is about
// to end. The tests move the clock, by days, and run the alarms that the shard set in the platform's place (`pass`).
import { createExecutionContext, env, evictDurableObject, runInDurableObject, SELF, waitOnExecutionContext } from "cloudflare:test";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defineApp, seededRandom, type UploadTicket } from "@freecorps/ember-server";
import { setEmberConfig } from "../src/config.ts";
import type { ServerMessage } from "../src/protocol.ts";
import { type Attachment, Shard } from "../src/shard.ts";
import { leastOf, SocketUrls, type UrlTimes } from "../src/signed-urls.ts";
import { alwaysByHand, runAlarm } from "./alarms.ts";
import { api, type Client, connect, hello, is, shardStub, SOON } from "./helpers.ts";
import worker, { config } from "./worker.ts";

const MIN = 60_000;
const HOUR = 60 * MIN;
/** The next full hour, where a window of the default URL begins: each test begins there, so what it counts does not hang on when it runs. */
const T0 = (Math.floor(Date.now() / HOUR) + 1) * HOUR;
const RULES = { refuse: undefined, allow: defineApp({ storage: { fileIds: "unique", deleteInUse: "allow" } }) };
const under = (rule: keyof typeof RULES) => setEmberConfig({ ...config, ...(RULES[rule] ? { app: RULES[rule] } : {}) } as never);
beforeEach(() => void vi.useFakeTimers({ toFake: ["Date"], now: T0 }));
afterEach(() => void vi.useRealTimers());
afterAll(() => setEmberConfig(config));

const inside = <T>(shard: string, f: (i: Shard, s: DurableObjectState) => T | Promise<T>) => runInDurableObject(shardStub(shard), f);
const call = async (kind: "mutation" | "query", shard: string, fn: string, args: unknown, token?: string) => {
  const { body } = await api(kind, { fn, args, shard }, token);
  expect(body, fn).toMatchObject({ ok: true });
  return body.value;
};
/** A commit that no query of a URL reads. */
const commit = (shard: string) => call("mutation", shard, "messages:send", { channel: "a", body: "x" });
let names = 0;
/** A shard of its own with one photo, whose alarms only the test runs. */
async function photo(title = "cat", shard = `org:signed-${++names}`): Promise<{ shard: string; id: string }> {
  alwaysByHand(shardStub(shard));
  const { storageId } = (await call("mutation", shard, "files:generate", { contentType: "text/plain", size: 5 })) as UploadTicket;
  const id = (await call("mutation", shard, "files:add", { title, file: storageId })) as string;
  expect(await shardStub(shard).fileReady(shard, storageId, { size: 5, etag: "e" })).toMatchObject({ ok: true });
  return { shard, id };
}
async function subscribe(c: Client, qid: number, fn: string, args: object): Promise<void> {
  c.send({ t: "sub", qid, fn, args: args as Record<string, unknown> });
  await c.waitFor((m) => (m.t === "snap" || m.t === "err") && m.qid === qid, SOON.timeout);
}
async function client(shard: string, o: { token?: string; features?: string[] } = {}): Promise<Client> {
  const c = await connect(shard, o);
  await hello(c, undefined, o.token, o.features);
  return c;
}
/** All that the shard sent before now has come. */
let pings = 0;
async function settled(c: Client): Promise<void> {
  const qid = `ping-${++pings}`;
  c.send({ t: "q", qid, fn: "messages:list", args: { channel: "none" } });
  await c.waitFor((m) => (m.t === "qres" || m.t === "err") && m.qid === qid, SOON.timeout);
}
/** The whole values that came for `qid`, in order. A diff is one of them, as it came. */
const values = (c: Client, qid = 1): unknown[] =>
  c.raw
    .map((text) => JSON.parse(text) as ServerMessage)
    .flatMap((m): Array<{ qid: unknown; value?: unknown }> => (m.t === "snap" ? [m] : m.t === "patch" ? (m.changes as never) : []))
    .filter((x) => x.qid === qid)
    .map((x) => ("value" in x ? x.value : x));
const urlsIn = (value: unknown): string[] => JSON.stringify(value ?? null).match(/\/api\/storage\/get\?[^"]*/g) ?? [];
const endOf = (url: string) => Number(new URLSearchParams(url.split("?")[1]).get("exp")) * 1000;
const good = (value: unknown) => urlsIn(value).every((u) => endOf(u) > Date.now());
const alarmOf = (shard: string) => inside(shard, (_i, s) => s.storage.getAlarm());
const attachments = (shard: string) => inside(shard, (_i, s) => s.getWebSockets().map((ws) => ws.deserializeAttachment() as Attachment));
const evict = (shard: string) =>
  evictDurableObject(shardStub(shard)).catch((e: unknown) => {
    if (!/not currently running/.test(String(e))) throw e;
  });
/** The clock goes on by `ms`. Each alarm that comes due on the way runs at its time, `before` first. How many. */
async function pass(shard: string, ms: number, before: () => Promise<unknown> | void = () => undefined): Promise<number> {
  const to = Date.now() + ms;
  for (let n = 0; ; n++) {
    const at = await alarmOf(shard);
    if (at === null || at > to) return vi.setSystemTime(to), n;
    vi.setSystemTime(Math.max(Date.now(), at));
    await before();
    await runAlarm(shardStub(shard));
    expect(n, "the alarm fires without end").toBeLessThan(300);
  }
}

describe.each(["refuse", "allow"] as const)("deleteInUse %s", (rule) => {
  beforeEach(() => under(rule));

  it.each(["is awake", "hibernates before each alarm"])("a live subscription that is open for a day, and the shard %s", async (state) => {
    const { shard, id } = await photo();
    const c = await client(shard);
    await subscribe(c, 1, "files:url", { id });
    await subscribe(c, 2, "files:nestedUrl", { id, who: "a" });
    await subscribe(c, 3, "files:meta", { id });
    const first = urlsIn(values(c))[0]!;
    await pass(shard, 24 * HOUR, async () => {
      await settled(c);
      expect([1, 2].map((q) => good(values(c, q).at(-1))), "what it holds as the next alarm comes").toEqual([true, true]);
      if (state !== "is awake") await evict(shard);
    });
    await settled(c);
    expect((await SELF.fetch(`http://ember${first}`)).status).toBe(403);
    for (const qid of [1, 2]) {
      const [now] = urlsIn(values(c, qid).at(-1));
      expect((await SELF.fetch(`http://ember${now}`)).status).not.toBe(403);
      // Its first value, and one an hour: what the fix costs.
      expect(values(c, qid)).toHaveLength(25);
    }
    expect(values(c, 3), "a value with no URL").toHaveLength(1);
    c.close();
  });

  it("a caller that comes when a live value is about to end, before the alarm ran, gets a good one", async () => {
    const { shard, id } = await photo();
    const c = await client(shard);
    await subscribe(c, 1, "files:url", { id });
    await subscribe(c, 2, "files:nestedUrl", { id, who: "a" });
    vi.setSystemTime(T0 + 59 * MIN);
    const held = values(c)[0];
    expect(await call("query", shard, "files:url", { id }), "a live value is shared").toBe(held);
    // (The alarm is late.)
    for (const at of [61 * MIN, 24 * HOUR]) {
      vi.setSystemTime(T0 + at);
      expect(good(await call("query", shard, "files:url", { id })), "HTTP").toBe(true);
      expect(good(await call("query", shard, "files:nestedUrl", { id, who: "b" })), "a nested query").toBe(true);
      const other = await client(shard);
      other.send({ t: "q", qid: 9, fn: "files:url", args: { id } });
      expect(good((await other.waitFor<Extract<ServerMessage, { t: "qres" }> & { value?: unknown }>(is("qres", (m) => m.qid === 9), SOON.timeout)).value), "a query over the socket").toBe(true);
      await subscribe(other, 2, "files:nestedUrl", { id, who: "c" });
      await subscribe(other, 1, "files:url", { id });
      expect([good(values(other, 2).at(-1)), good(values(other, 1).at(-1))], "a subscription, nested and not").toEqual([true, true]);
      // Who was there gets the same one with it.
      await settled(c);
      expect(values(c).at(-1)).toBe(values(other).at(-1));
      other.close();
    }
    c.close();
  });

  it("the edge keeps a cacheable query's answer no longer than its URL is good", async () => {
    const { shard, id } = await photo();
    const get = async (args: object) => {
      const ctx = createExecutionContext();
      const res = await worker.fetch(new Request(`http://ember.test/api/query/cached:url?${new URLSearchParams({ shard, args: JSON.stringify(args) })}`), env as never, ctx);
      const body = (await res.json()) as { value: unknown };
      await waitOnExecutionContext(ctx);
      expect(Object.keys(body).sort(), "what the shard says to the Worker alone").toEqual(["epoch", "ik", "ok", "value", "version"]);
      expect(good(body.value)).toBe(true);
      return [res.headers.get("x-ember-cache"), res.headers.get("cache-control")];
    };
    expect(await get({ id })).toEqual(["MISS", "public, max-age=3600"]);
    vi.setSystemTime(T0 + 59 * MIN);
    expect(await get({ id })).toEqual(["HIT", "public, max-age=3600"]);
    vi.setSystemTime(T0 + 61 * MIN);
    expect((await get({ id }))[0]).toBe("MISS");
    // Fresh for as long as it was, stale for what is left of the URL.
    const long = { id, expiresIn: 3 * 3600 };
    vi.setSystemTime(T0 + 3 * HOUR);
    expect(await get(long)).toEqual(["MISS", "public, max-age=7200, stale-while-revalidate=3600"]);
    vi.setSystemTime(T0 + 5 * HOUR + 30 * MIN);
    expect(await get(long)).toEqual(["STALE", "public, max-age=7200, stale-while-revalidate=3600"]);
    vi.setSystemTime(T0 + 9 * HOUR);
    expect((await get(long))[0]).toBe("MISS");
    // One that lives longer than the copy, or has no URL, is as before.
    expect(await get({ id, expiresIn: 7 * 86_400 })).toEqual(["MISS", "public, max-age=7200, stale-while-revalidate=86400"]);
  });

  it("a random walk: subscriptions, commits, hibernations and hours", async () => {
    for (let seed = 1; seed <= 6; seed++) {
      vi.setSystemTime(T0);
      const random = seededRandom(seed);
      const n = (below: number) => Math.floor(random() * below);
      const { shard, id } = await photo();
      const clients = [await client(shard), await client(shard)];
      const live = clients.map(() => new Map<number, string>());
      const log: string[] = [];
      let qid = 0;
      const look = async () => {
        await Promise.all(clients.map(settled));
        clients.forEach((c, i) => {
          for (const [q, fn] of live[i]!) expect(good(values(c, q).at(-1)), `seed ${seed}, client ${i}, ${fn} (${q}), at +${(Date.now() - T0) / MIN} min: ${log.join(" ")}`).toBe(true);
        });
      };
      for (let step = 0; step < 24; step++) {
        const [what, who] = [n(8), n(2)];
        log.push(`${what}:${who}`);
        if (what <= 1 && live[who]!.size < 4) {
          const [fn, args] = ([["files:url", { id }], ["files:nestedUrl", { id, who: String(n(2)) }], ["files:gallery", {}], ["files:url", { id, expiresIn: [1, 600, 5000][n(3)] }]] as const)[n(4)]!;
          await subscribe(clients[who]!, ++qid, fn, args);
          live[who]!.set(qid, fn);
        } else if (what === 2 && live[who]!.size > 1) {
          const [q] = [...live[who]!.keys()];
          live[who]!.delete(q!);
          clients[who]!.send({ t: "unsub", qid: q! });
        } else if (what === 3) await commit(shard);
        else if (what === 4) await photo(`dog ${step}`, shard);
        else if (what === 5) await evict(shard);
        else await pass(shard, (1 + n(100)) * MIN, async () => (await look(), n(2) && (await evict(shard))));
        await look();
      }
      for (const c of clients) c.close();
    }
  });
});

describe("a hibernation between", () => {
  beforeEach(() => under("refuse"));

  it("a write that wakes the shard tells nobody who holds a good URL, and what they hold is still replaced in time", async () => {
    const { shard, id } = await photo();
    const c = await client(shard);
    await subscribe(c, 1, "files:url", { id });
    // The shard wakes for a commit in each window, and has only its new run of the query.
    for (let m = 0; m < 12; m++) {
      await evict(shard);
      await commit(shard);
      await settled(c);
      expect([m, values(c).length]).toEqual([m, 1]);
      await pass(shard, 5 * MIN);
    }
    await pass(shard, MIN);
    await settled(c);
    expect([values(c).length, good(values(c).at(-1))]).toEqual([2, true]);
    c.close();
  });

  it.each([["the same window: a diff", 1, "diff"], ["a later window: the whole value, since a diff is not from what the client holds", 11, "value"]] as const)("a write of the list in %s", async (_what, minutes, how) => {
    const { shard } = await photo();
    const c = await client(shard, { features: ["rowdiff"] });
    await subscribe(c, 1, "files:gallery", {});
    await evict(shard);
    vi.setSystemTime(T0 + minutes * MIN);
    await photo("dog", shard);
    const m = await c.waitFor<Extract<ServerMessage, { t: "patch" }>>(is("patch"), SOON.timeout);
    expect(Object.keys((m.changes as object[])[0]!)).toContain(how);
    c.close();
  });

  it("the times are in the socket's attachment, and go with the last URL", async () => {
    const { shard, id } = await photo();
    const before = await alarmOf(shard);
    const [c, d] = [await client(shard), await client(shard)];
    await subscribe(d, 1, "files:meta", { id });
    await subscribe(c, 1, "files:url", { id, expiresIn: 60 });
    await subscribe(c, 2, "files:meta", { id });
    const due = T0 + 5.5 * MIN;
    expect((await attachments(shard)).map((a) => a.urls).filter(Boolean)).toEqual([[T0, due - 30_000, due]]);
    // Before anything else that the shard waits for.
    expect(await alarmOf(shard)).toBe(due);
    await evict(shard);
    c.send({ t: "unsub", qid: 1 });
    c.send({ t: "unsub", qid: 2 });
    await settled(c);
    expect((await attachments(shard)).filter((a) => a.urls)).toEqual([]);
    expect(await alarmOf(shard)).toBe(before);
    c.close();
    d.close();
  });

  it("a rollback to a runtime without this, and back", async () => {
    const { shard, id } = await photo();
    const [c, d] = [await client(shard), await client(shard)];
    await subscribe(c, 1, "files:url", { id });
    // The runtime before: it knows neither the times nor the part of the alarm, and writes the attachments that it finds again.
    const P = Shard.prototype as unknown as Record<string, unknown>;
    const real = Object.fromEntries(["saveUrls", "signAgain", "holds", "shares"].map((k) => [k, P[k]]));
    const due = SocketUrls.prototype.due;
    await evict(shard);
    Object.assign(P, { saveUrls: () => undefined, signAgain: () => undefined, holds: () => undefined, shares: (e: { error: unknown }) => !e.error });
    SocketUrls.prototype.due = () => null;
    try {
      // The alarm that was left finds nothing to do, and sets none for it.
      vi.setSystemTime(T0 + HOUR);
      await runAlarm(shardStub(shard));
      expect(await alarmOf(shard)).not.toBeLessThanOrEqual(Date.now());
      await subscribe(c, 2, "messages:list", { channel: "a" });
      await commit(shard);
      await settled(c);
      expect(values(c, 2)).toHaveLength(2);
      expect((await call("query", shard, "files:meta", { id }))).toBeNull();
      await pass(shard, HOUR);
      // One that came meanwhile: nothing says when what it holds ends.
      await subscribe(d, 1, "files:url", { id });
      vi.setSystemTime(Date.now() + 30 * MIN);
    } finally {
      Object.assign(P, real);
      SocketUrls.prototype.due = due;
    }
    await evict(shard);
    // Back: whatever wakes the shard sets the alarm, which is due.
    await commit(shard);
    await pass(shard, 1);
    for (const x of [c, d]) {
      await settled(x);
      expect([values(x).length, good(values(x).at(-1))]).toEqual([2, true]);
      x.close();
    }
  });
});

describe("what it costs", () => {
  beforeEach(() => under("refuse"));
  const stats = async (shard: string) => (await shardStub(shard).inspect()).stats;

  it("nothing for who has no signed URL: no alarm, nothing in the attachment, no field in the frames", async () => {
    const { shard, id } = await photo();
    const before = await alarmOf(shard);
    const c = await client(shard);
    await subscribe(c, 1, "files:meta", { id });
    await subscribe(c, 2, "messages:list", { channel: "a" });
    expect([await alarmOf(shard), (await attachments(shard)).map((a) => "urls" in a)]).toEqual([before, [false]]);
    const arms = (await stats(shard)).alarmArms;
    c.send({ t: "unsub", qid: 1 });
    await settled(c);
    c.close();
    await expect.poll(async () => (await attachments(shard)).length, SOON).toBe(0);
    expect((await stats(shard)).alarmArms).toBe(arms);
  });

  it.each([false, true])("a shard whose subscribers are gone is not woken (they went after a hibernation: %s)", async (evicted) => {
    const { shard, id } = await photo();
    const before = await alarmOf(shard);
    const c = await client(shard);
    await subscribe(c, 1, "files:url", { id, expiresIn: 60 });
    expect(await alarmOf(shard)).toBe(T0 + 5.5 * MIN);
    if (evicted) await evict(shard);
    c.close();
    await expect.poll(async () => (await attachments(shard)).length, SOON).toBe(0);
    await expect.poll(() => alarmOf(shard), SOON).toBe(before);
  });

  it("many subscriptions whose URLs end close together share a turn, also when they began in different windows", async () => {
    const { shard, id } = await photo();
    const c = await client(shard);
    for (let k = 0; k < 24; k++) {
      await subscribe(c, k, "files:url", { id, expiresIn: 3600 - k });
      vi.setSystemTime(Date.now() + 20_000);
    }
    let turns = 0;
    const due = () => inside(shard, (i) => (i as unknown as { urls: SocketUrls }).urls.due());
    await pass(shard, 24 * HOUR, async () => void ((await due())! <= Date.now() && turns++));
    await settled(c);
    // One an hour for all of them.
    expect(turns).toBeGreaterThanOrEqual(24);
    expect(turns).toBeLessThanOrEqual(26);
    for (let k = 0; k < 24; k++) expect(values(c, k).length, `${k}`).toBeLessThanOrEqual(27);
    c.close();
  });

  it("a nested result that is good for some minutes more is not kept for the subscription that is made again with others", async () => {
    const { shard, id } = await photo();
    const c = await client(shard);
    await subscribe(c, 1, "files:nestedUrl", { id, who: "a" });
    await subscribe(c, 2, "files:url", { id, expiresIn: 55 * 60 });
    await pass(shard, 56 * MIN);
    await settled(c);
    expect([1, 2].map((q) => values(c, q).length)).toEqual([2, 2]);
    c.close();
  });

  it.each([1, 60])("a URL of %d s is made again once in a window of 5 minutes, and one that ended long ago once", async (expiresIn) => {
    const { shard, id } = await photo();
    const c = await client(shard);
    await subscribe(c, 1, "files:url", { id, expiresIn });
    await pass(shard, 6 * HOUR);
    await settled(c);
    expect(values(c).length).toBeGreaterThanOrEqual(6 * 12);
    expect(values(c).length).toBeLessThanOrEqual(6 * 12 + 2);
    // The machine was off for a day.
    await evict(shard);
    const had = values(c).length;
    vi.setSystemTime(Date.now() + 24 * HOUR);
    await runAlarm(shardStub(shard));
    await settled(c);
    expect([values(c).length, good(values(c).at(-1))]).toEqual([had + 1, true]);
    expect(await alarmOf(shard)).toBeGreaterThan(Date.now());
    c.close();
  });

  it("a query that signs a URL and does not give it runs again and sends nothing; one that begins to fail runs no more", async () => {
    const { shard, id } = await photo();
    const c = await client(shard);
    await subscribe(c, 1, "files:signs", { id });
    await subscribe(c, 2, "files:myUrl", { id });
    const again = (await stats(shard)).signedAgain;
    await pass(shard, 6 * HOUR);
    await settled(c);
    expect([values(c, 1), values(c, 2).length, (await stats(shard)).signedAgain - again]).toEqual([[true], 7, 12]);
    await call("mutation", shard, "files:remove", { id });
    await c.waitFor(is("err", (m) => m.qid === 2), SOON.timeout);
    await pass(shard, 6 * HOUR);
    expect((await stats(shard)).signedAgain - again).toBe(12);
    expect((await attachments(shard)).filter((a) => a.urls)).toEqual([]);
    c.close();
  });

  it("an error is told once to who holds the URLs of before a hibernation, and these runs are counted apart", async () => {
    const { shard, id } = await photo();
    const c = await client(shard);
    await subscribe(c, 1, "files:myUrl", { id });
    await subscribe(c, 2, "files:gallery", {});
    await evict(shard);
    vi.setSystemTime(T0 + 20 * MIN);
    await commit(shard);
    await call("mutation", shard, "files:remove", { id });
    await pass(shard, 6 * HOUR);
    await settled(c);
    expect(c.raw.map((x) => JSON.parse(x)).filter((m) => m.t === "err" && m.qid === 1)).toHaveLength(1);
    await photo("dog", shard);
    const had = await stats(shard);
    await pass(shard, HOUR);
    const now = await stats(shard);
    expect([now.signedAgain - had.signedAgain, now.debouncedReruns - had.debouncedReruns, now.reruns - had.reruns]).toEqual([1, 0, 0]);
    c.close();
  });

  it("a socket whose identity ended is told so, and sets no alarm any more", async () => {
    const { shard, id } = await photo();
    const c = await client(shard, { token: `soon:amy:${30 * MIN}` });
    await subscribe(c, 1, "files:myUrl", { id });
    expect(good(values(c)[0])).toBe(true);
    await pass(shard, 2 * HOUR, () => evict(shard));
    await c.waitFor(is("authExpired"), SOON.timeout);
    expect((await attachments(shard)).filter((a) => a.urls)).toEqual([]);
    expect((await alarmOf(shard)) ?? Infinity).toBeGreaterThan(Date.now());
    // With a new one it gets every value again.
    c.send({ t: "auth", token: "good:amy" });
    await expect.poll(() => good(values(c).at(-1)) && values(c).length, SOON).toBe(2);
    c.close();
  });
});

describe("a socket whose identity the shard renews itself", () => {
  it("gets another URL also when nobody has asked for anything since its identity ended", async () => {
    const verify = async () => ({ subject: "amy", claims: {}, exp: Date.now() / 1000 + 300 });
    // (The upgrade is the Worker's, which has its own config.)
    const upgrade = vi.spyOn(config.auth!, "verify").mockImplementation(verify);
    setEmberConfig({ ...config, auth: { verify, renews: () => true } } as never);
    const { shard, id } = await photo();
    const c = await client(shard, { token: "session" });
    await subscribe(c, 1, "files:myUrl", { id });
    // The client sends nothing from here on: a frame of its own would renew it.
    for (let hour = 1; hour <= 6; hour++) {
      await pass(shard, HOUR + MIN, () => evict(shard));
      await expect.poll(() => good(values(c).at(-1)), SOON).toBe(true);
    }
    expect(values(c)).toHaveLength(7);
    upgrade.mockRestore();
    c.close();
  });
});

describe("access that ends by time, which no commit says", () => {
  beforeEach(() => under("refuse"));
  const ended = (m: ServerMessage) => m.t === "err" && /the trial has ended/.test(m.message);
  const refusals = (c: Client, qid = 1) => c.raw.map((x) => JSON.parse(x) as ServerMessage).filter((m) => ended(m) && (m as { qid?: unknown }).qid === qid).length;
  const working = (c: Client, qid = 1) => values(c, qid).flatMap(urlsIn).filter((u) => endOf(u) > Date.now());
  /** Amy's access ends after half an hour, Bob's does not. */
  const HALF = { amy: [T0 + 30 * MIN, T0 + 1e12] };
  const as = (shard: string, user: string, features?: string[]) => client(shard, { token: `good:${user}`, ...(features ? { features } : {}) });

  it.each([false, true])("who has none any more gets no other URL, and who has goes on (hibernates before each alarm: %s)", async (hibernates) => {
    const { shard, id } = await photo();
    const [amy, bob] = [await as(shard, "amy"), await as(shard, "bob")];
    for (const c of [amy, bob]) {
      await subscribe(c, 1, "files:trialUrl", { id, off: HALF });
      await subscribe(c, 2, "files:trialNested", { id, off: HALF });
    }
    await pass(shard, 24 * HOUR, () => (hibernates ? evict(shard) : undefined));
    await Promise.all([amy, bob].map(settled));
    for (const qid of [1, 2]) {
      expect([values(amy, qid).length, working(amy, qid), good(values(bob, qid).at(-1)), values(bob, qid).length, refusals(bob, qid)], `${qid}`).toEqual([1, [], true, 25, 0]);
    }
    expect([1, 2].map((q) => refusals(amy, q))).toEqual([1, 1]);
    // Only Bob's socket still waits for one.
    expect((await attachments(shard)).filter((a) => a.urls)).toHaveLength(1);
    amy.close();
    bob.close();
  });

  it.each([
    ["awake", () => undefined],
    ["that hibernates before each alarm", evict],
    // (The commit runs the check first, and it refuses: nobody is told by a wake.)
    ["that a commit wakes when the access has ended", async (shard: string) => (await evict(shard), await commit(shard))],
  ] as const)("the only subscriber of a shard %s: it is told once, and there is no alarm any more", async (_what, before) => {
    const { shard, id } = await photo();
    const amy = await as(shard, "amy");
    await subscribe(amy, 1, "files:trialUrl", { id, off: HALF });
    await pass(shard, 40 * MIN);
    await before(shard);
    await pass(shard, 6 * HOUR, () => before(shard));
    await settled(amy);
    expect([values(amy).length, refusals(amy), working(amy)]).toEqual([1, 1, []]);
    expect((await attachments(shard)).map((a) => "urls" in a)).toEqual([false]);
    amy.close();
  });

  it.each(["the next turn", "somebody who comes while the alarm is late"])("access that comes back: %s gives the whole value again", async (what) => {
    const { shard, id } = await photo();
    const off = { amy: [T0 + 30 * MIN, T0 + 90 * MIN] };
    const [amy, bob] = [await as(shard, "amy"), await as(shard, "bob")];
    for (const c of [amy, bob]) await subscribe(c, 1, "files:trialUrl", { id, off });
    await pass(shard, 80 * MIN);
    await settled(amy);
    expect([values(amy).length, refusals(amy)]).toEqual([1, 1]);
    if (what === "the next turn") await pass(shard, 60 * MIN);
    else {
      vi.setSystemTime(T0 + 3 * HOUR);
      const eve = await as(shard, "eve");
      await subscribe(eve, 1, "files:trialUrl", { id, off });
      eve.close();
    }
    await settled(amy);
    expect([values(amy).length, refusals(amy), good(values(amy).at(-1))]).toEqual([2, 1, true]);
    amy.close();
    bob.close();
  });

  // The alarm is late: whoever comes makes the value again, and those who are there would get it too.
  it.each([
    ["Bob, who is refused too", "bob", { ...HALF, bob: HALF.amy }],
    ["Bob, who is not", "bob", HALF],
    ["Amy, in another tab", "amy", HALF],
  ])("a late alarm, and who comes is %s", async (_who, user, off) => {
    const { shard, id } = await photo();
    const amy = await as(shard, "amy");
    await subscribe(amy, 1, "files:trialUrl", { id, off });
    vi.setSystemTime(T0 + 61 * MIN);
    const other = await as(shard, user);
    await subscribe(other, 1, "files:trialUrl", { id, off });
    await settled(amy);
    expect([values(amy).length, refusals(amy)]).toEqual([1, 1]);
    const admitted = !(user in off);
    expect([working(other).length, refusals(other)]).toEqual(admitted ? [1, 0] : [0, 1]);
    other.close();
    amy.close();
  });

  it("a value that others keep: Amy's open check is asked again before a one-shot, a prefetch or another tab gets a URL signed later", async () => {
    const { shard, id } = await photo();
    const off = HALF;
    const amy = await as(shard, "amy");
    await subscribe(amy, 1, "files:trialUrl", { id, off });
    // Her own socket is cut off from the turn that makes the value again, as if it had come from before this rule.
    vi.setSystemTime(T0 + 40 * MIN);
    await inside(shard, (i) => {
      const all = (i as unknown as { queries: Map<string, { fn: string; readSet: Array<{ signed?: { at: number; from: number } }> }> }).queries;
      for (const e of all.values()) if (e.fn === "files:trialUrl") for (const r of e.readSet) if (r.signed) r.signed = { ...r.signed, at: Date.now(), from: Date.now() };
    });
    for (const warm of [false, true]) {
      const { body } = await api("query", { fn: "files:trialUrl", args: { id, off }, shard, ...(warm ? { warm } : {}) }, "good:amy");
      expect(body).toMatchObject({ ok: false, error: { message: expect.stringMatching(/the trial has ended/) } });
    }
    expect(refusals(amy)).toBe(0);
    const tab = await as(shard, "amy");
    await subscribe(tab, 1, "files:trialUrl", { id, off });
    await settled(amy);
    expect([values(tab), refusals(tab), refusals(amy)]).toEqual([[], 1, 1]);
    for (const c of [amy, tab]) c.close();
  });

  it("a commit that makes the value again in a later window; in the same one it is as for any other data", async () => {
    const { shard, id } = await photo();
    const [amy, bob] = [await as(shard, "amy"), await as(shard, "bob")];
    const off = { amy: [T0 + 2 * MIN, T0 + 1e12] };
    for (const c of [amy, bob]) await subscribe(c, 1, "files:trialUrl", { id, off });
    const gates = async () => (await shardStub(shard).inspect()).stats.gateRuns;
    const had = await gates();
    vi.setSystemTime(T0 + 4 * MIN);
    await call("mutation", shard, "files:rename", { id, title: "cat b" });
    await settled(amy);
    // (The value is the same one.)
    expect([values(amy).length, refusals(amy), await gates()]).toEqual([1, 0, had]);
    vi.setSystemTime(T0 + 6 * MIN);
    await call("mutation", shard, "files:rename", { id, title: "own c" });
    await Promise.all([amy, bob].map(settled));
    expect([values(amy).length, refusals(amy), values(bob).length, refusals(bob), working(amy).length]).toEqual([1, 1, 2, 0, 1]);
    // Asked once in that window.
    const asked = await gates();
    await call("mutation", shard, "files:rename", { id, title: "own d" });
    expect(await gates()).toBe(asked);
    amy.close();
    bob.close();
  });

  it.each([
    ["for all", "cat"],
    ["for each caller, whose own run signs it", "own cat"],
  ])("a commit that gives the first URL to a value that had none, %s", async (_how, title) => {
    const { shard, id } = await photo("none");
    const [amy, bob] = [await as(shard, "amy"), await as(shard, "bob")];
    for (const c of [amy, bob]) await subscribe(c, 1, "files:trialUrl", { id, off: HALF });
    const gates = async () => (await shardStub(shard).inspect()).stats.gateRuns;
    const had = await gates();
    vi.setSystemTime(T0 + 40 * MIN);
    await call("mutation", shard, "files:rename", { id, title: "none yet" });
    expect(await gates(), "a value with no URL asks nobody").toBe(had);
    await call("mutation", shard, "files:rename", { id, title });
    await Promise.all([amy, bob].map(settled));
    expect([working(amy), refusals(amy), working(bob).length, refusals(bob), (await gates()) - had]).toEqual([[], 1, 1, 0, 2]);
    amy.close();
    bob.close();
  });

  it("a check that a fault of the runtime stops as a value splits: its subscription is closed, and leaves nothing behind", async () => {
    const { shard, id } = await photo("none");
    const [amy, bob] = [await as(shard, "amy"), await as(shard, "bob")];
    for (const c of [amy, bob]) await subscribe(c, 1, "files:trialUrl", { id, off: {} });
    vi.setSystemTime(T0 + 40 * MIN);
    const P = Shard.prototype as unknown as { rerunGate: (gate: { ctx: { identity: { subject: string } } }, ...rest: unknown[]) => void };
    const real = P.rerunGate;
    P.rerunGate = function (gate, ...rest) {
      if (gate.ctx.identity.subject === "amy") throw new Error("planted");
      return real.call(this, gate, ...rest);
    };
    try {
      await call("mutation", shard, "files:rename", { id, title: "own cat" });
    } finally {
      P.rerunGate = real;
    }
    await amy.waitFor(is("err", (m) => m.qid === 1), SOON.timeout);
    amy.send({ t: "unsub", qid: 1 });
    await Promise.all([amy, bob].map(settled));
    expect([working(amy), working(bob).length]).toEqual([[], 1]);
    expect(await inside(shard, (i) => [...(i as unknown as { queries: Map<string, { ctx: { identity: { subject: string } } }> }).queries.values()].map((e) => e.ctx.identity.subject))).toEqual(["bob"]);
    amy.close();
    bob.close();
  });

  it("who holds the URLs of before a hibernation, while the shard has others", async () => {
    const { shard, id } = await photo();
    const [amy, bob] = [await as(shard, "amy"), await as(shard, "bob")];
    for (const c of [amy, bob]) await subscribe(c, 1, "files:trialUrl", { id, off: HALF });
    await evict(shard);
    vi.setSystemTime(T0 + 20 * MIN);
    // It runs the queries, and asks who may see them: Amy still may.
    await commit(shard);
    await pass(shard, 45 * MIN);
    await Promise.all([amy, bob].map(settled));
    expect([values(amy).length, refusals(amy), values(bob).length, good(values(bob).at(-1))]).toEqual([1, 1, 2, true]);
    amy.close();
    bob.close();
  });

  it("a random walk: nobody gets a URL that could be signed only after its access had ended, and who has access holds a good one", async () => {
    for (let seed = 1; seed <= 6; seed++) {
      vi.setSystemTime(T0);
      const random = seededRandom(seed);
      const n = (below: number) => Math.floor(random() * below);
      const { shard, id } = await photo();
      const off = { amy: [T0 + (10 + n(200)) * MIN, T0 + 1e12], bob: [T0 + (10 + n(200)) * MIN, T0 + 1e12] } as Record<string, number[]>;
      const tabs = await Promise.all(["amy", "amy", "bob", "eve"].map(async (user) => ({ user, c: await as(shard, user, ["rowdiff", "vdiff"].slice(0, n(3))), live: new Map<number, string>() })));
      const log: string[] = [];
      let qid = 0;
      const look = async () => {
        await Promise.all(tabs.map((t) => settled(t.c)));
        for (const { user, c, live } of tabs) {
          const at = `seed ${seed}, ${user}, at +${(Date.now() - T0) / MIN} min: ${log.join(" ")}`;
          const end = off[user]?.[0] ?? Infinity;
          // (An hour, and its window of 5 minutes.)
          for (const u of c.raw.flatMap((x) => urlsIn(JSON.parse(x)))) expect(endOf(u) - 65 * MIN, at).toBeLessThanOrEqual(end);
          for (const [q, fn] of live) if (Date.now() < end) expect(good(values(c, q).at(-1)), `${fn} ${q}, ${at}`).toBe(true);
        }
      };
      for (let step = 0; step < 24; step++) {
        const [what, t] = [n(9), tabs[n(4)]!];
        log.push(`${what}:${tabs.indexOf(t)}`);
        if (what <= 2 && t.live.size < 3) {
          const fn = ["files:trialUrl", "files:trialUrl", "files:trialNested"][n(3)]!;
          await subscribe(t.c, ++qid, fn, { id, off });
          t.live.set(qid, fn);
        } else if (what === 3) await call("mutation", shard, "files:rename", { id, title: `${n(2) ? "own" : "all"} ${step}` });
        else if (what === 4) await evict(shard);
        else if (what === 5) await commit(shard);
        else if (what === 6) {
          // The alarm is late, and somebody comes first.
          vi.setSystemTime(Date.now() + n(120) * MIN);
          await subscribe(t.c, ++qid, "files:trialUrl", { id, off });
          t.live.set(qid, "files:trialUrl");
          await pass(shard, 1);
        } else await pass(shard, (1 + n(80)) * MIN, async () => void (n(2) && (await evict(shard))));
        await look();
      }
      for (const { c } of tabs) c.close();
    }
  });
});

describe("the times of sockets", () => {
  it("the first of them, as they come and go", () => {
    const random = seededRandom(5);
    const urls = new SocketUrls();
    const model = new Map<string, UrlTimes>();
    for (let step = 0; step < 2_000; step++) {
      const sid = String(Math.floor(random() * 12));
      const due = 1_000 * (1 + Math.floor(random() * 6));
      const t: UrlTimes | undefined = random() < 0.4 ? undefined : [due - 900, due - 300, due];
      urls.set(sid, t);
      if (t) model.set(sid, t);
      else model.delete(sid);
      const all = [...model.values()].reduce<UrlTimes | undefined>(leastOf, undefined);
      expect(urls.due()).toBe(all?.[2] ?? null);
      expect(urls.early(3_700).sort()).toEqual([...model].filter(([, x]) => x[1] <= 3_700).map(([s]) => s).sort());
    }
  });
});
