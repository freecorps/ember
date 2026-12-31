// A file changes with no write of the document that names it: its upload is confirmed or refused, or the collector takes it (#887). Whoever
// is subscribed to a query that read it is told, a new query gets the new answer, and a client that comes back is not told that its own still holds.
import { evictDurableObject, runInDurableObject, SELF } from "cloudflare:test";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defineApp, type UploadTicket } from "@freecorps/ember-server";
import { setEmberConfig } from "../src/config.ts";
import { FileChanges } from "../src/file-changes.ts";
import type { ServerMessage } from "../src/protocol.ts";
import { Shard } from "../src/shard.ts";
import { alarmOver, runAlarm } from "./alarms.ts";
import { api, type Client, connect, hello, is, shardStub, SOON } from "./helpers.ts";
import { config } from "./worker.ts";

type Snap = Extract<ServerMessage, { t: "snap" }> & { value?: unknown; unchanged?: boolean };
type Held = { version: number; epoch: string; ik: string };
const RULES = { refuse: undefined, allow: defineApp({ storage: { fileIds: "unique", deleteInUse: "allow" } }) };
/** (No file goes by itself while a test runs: `collect` ends its wait.) */
const under = (rule: keyof typeof RULES) => setEmberConfig({ ...config, files: { ...config.files, gcGraceMs: 3_600_000 }, ...(RULES[rule] ? { app: RULES[rule] } : {}) } as never);
afterAll(() => setEmberConfig(config));
afterEach(() => void vi.useRealTimers());

const call = async (kind: "mutation" | "query", shard: string, fn: string, args: unknown, more: object = {}) => {
  const { body } = await api(kind, { fn, args, shard, ...more });
  expect(body, fn).toMatchObject({ ok: true });
  return body;
};
const mutate = async (shard: string, fn: string, args: unknown) => (await call("mutation", shard, fn, args)).value;
const query = async (shard: string, fn: string, args: unknown) => (await call("query", shard, fn, args)).value;
/** A commit that no query of these tests reads. */
const commit = (shard: string) => mutate(shard, "messages:send", { channel: "a", body: "x" });
const inside = <T>(shard: string, f: (i: Shard, s: DurableObjectState) => T | Promise<T>) => runInDurableObject(shardStub(shard), f);
const upload = async (shard: string) => ((await mutate(shard, "files:generate", { contentType: "text/plain", size: 5 })) as UploadTicket).storageId;
const ready = async (shard: string, id: string) => expect(await shardStub(shard).fileReady(shard, id, { size: 5, etag: "e" })).toMatchObject({ ok: true });
/** The wait of the file is over, and the alarm runs. */
async function collect(shard: string, id: string): Promise<void> {
  await inside(shard, async (_i, s) => {
    s.storage.sql.exec("UPDATE _files SET zero_since = 1 WHERE id = ?", id);
    await s.storage.setAlarm(Date.now());
  });
  await runAlarm(shardStub(shard));
  await expect.poll(async () => (await shardStub(shard).inspect()).files.total, SOON).toBe(0);
}
async function subscribed(shard: string, fn: string, args: object): Promise<Client> {
  const c = await connect(shard);
  await hello(c);
  c.send({ t: "sub", qid: 1, fn, args: args as Record<string, unknown> });
  await c.waitFor(is("snap", (m) => m.qid === 1), SOON.timeout);
  return c;
}
/** What comes for the subscription next, in full or as a diff. */
const told = (c: Client) => c.waitFor((m) => m.t === "patch" && JSON.stringify(m).includes('"qid":1'), SOON.timeout);
/** A client gets the value, goes, and comes back with it. */
const leaveWith = async (shard: string, fn: string, args: unknown): Promise<Held> => {
  const { version, epoch, ik } = await call("query", shard, fn, args);
  return { version, epoch, ik };
};
async function backWith(shard: string, fn: string, args: object, resume: Held): Promise<Snap> {
  const c = await connect(shard);
  await hello(c, undefined, undefined, ["ident"]);
  c.send({ t: "sub", qid: 1, fn, args: args as Record<string, unknown>, resume });
  const snap = await c.waitFor<Snap>(is("snap", (m) => m.qid === 1), SOON.timeout);
  c.close();
  // Over HTTP it is the same answer.
  const http = await call("query", shard, fn, args, { resume });
  expect(http.unchanged === true, "over HTTP").toBe(snap.unchanged === true);
  return snap;
}

type Case = { fn: string; prepare: (shard: string) => Promise<{ id: string; args: object }>; change: (shard: string, id: string) => Promise<unknown>; before: unknown; after: unknown };
const pendingNamed = (args: (id: string, doc: string) => object) => async (shard: string) => {
  const id = await upload(shard);
  return { id, args: args(id, (await mutate(shard, "files:add", { title: "cat", file: id })) as string) };
};
const URL = expect.stringMatching(/^\/api\/storage\/get\?/);
const CASES: Record<string, Case> = {
  "an upload that is confirmed, its URL": { fn: "files:url", prepare: pendingNamed((_id, doc) => ({ id: doc })), change: ready, before: null, after: URL },
  "an upload that is confirmed, its metadata": { fn: "files:meta", prepare: pendingNamed((id) => ({ id })), change: ready, before: { state: "pending" }, after: { state: "ready" } },
  "an upload that is refused": { fn: "files:meta", prepare: pendingNamed((id) => ({ id })), change: (shard, id) => shardStub(shard).fileFail(shard, id), before: { state: "pending" }, after: null },
  "a file that the collector takes": {
    fn: "files:meta",
    prepare: async (shard) => {
      const id = await upload(shard);
      await ready(shard, id);
      // (What the confirmation changed is then before the version that the client holds.)
      await commit(shard);
      return { id, args: { id } };
    },
    change: collect,
    before: { state: "ready" },
    after: null,
  },
};
const same = (value: unknown, as: unknown) => (as !== null && typeof as === "object" && !("asymmetricMatch" in as) ? expect(value).toMatchObject(as) : expect(value).toEqual(as));

describe.each(["refuse", "allow"] as const)("deleteInUse %s", (rule) => {
  beforeEach(() => under(rule));
  Object.entries(CASES).forEach(([name, { fn, prepare, change, before, after }], n) => {
    const shardOf = (what: string) => `org:changed-${rule}-${n}-${what}`;

    it(`${name}: nobody is subscribed`, async () => {
      const shard = shardOf("unwatched");
      const { id, args } = await prepare(shard);
      same(await query(shard, fn, args), before);
      await change(shard, id);
      same(await query(shard, fn, args), after);
    });

    it.each(["is awake", "was evicted"])(`${name}: somebody is subscribed, and the shard %s`, async (state) => {
      const shard = shardOf(state.slice(-5).trim());
      const { id, args } = await prepare(shard);
      const c = await subscribed(shard, fn, args);
      if (state === "was evicted") await evictDurableObject(shardStub(shard));
      await change(shard, id);
      const patch = JSON.stringify(await told(c));
      expect(patch).toContain(after === null ? "null" : after === URL ? "/api/storage/get?" : '"ready"');
      same(await query(shard, fn, args), after);
      c.close();
    });

    it(`${name}: a client that was away comes back`, async () => {
      const shard = shardOf("resume");
      const { id, args } = await prepare(shard);
      const held = await leaveWith(shard, fn, args);
      expect(await backWith(shard, fn, args, held), "nothing happened yet").toMatchObject({ unchanged: true });
      await change(shard, id);
      const again = await backWith(shard, fn, args, held);
      expect(again.unchanged).toBeUndefined();
      same(again.value, after);
      // At the same version there are answers from before and from after; from the next one on, only from after.
      await commit(shard);
      const fresh = await leaveWith(shard, fn, args);
      await commit(shard);
      await evictDurableObject(shardStub(shard));
      // (One with a URL in it is sent whole, however new it is.)
      expect((await backWith(shard, fn, args, fresh)).unchanged).toBe(after === URL ? undefined : true);
      expect((await backWith(shard, fn, args, held)).unchanged, "the older value, in a new instance").toBeUndefined();
    });
  });

  it("a query that read files leaves its run for the subscription that follows it, also right after one changed", async () => {
    const shard = `org:changed-${rule}-prefetch`;
    const id = await upload(shard);
    await mutate(shard, "files:add", { title: "cat", file: id });
    await ready(shard, id);
    const hits = async () => (await shardStub(shard).inspect()).stats.prefetchHits;
    const first = await call("query", shard, "files:meta", { id }, { warm: true });
    expect(first.value).toMatchObject({ state: "ready" });
    const c = await subscribed(shard, "files:meta", { id });
    expect(await hits()).toBe(1);
    c.close();
    // Also with a URL in it, whichever the rule: it was signed a moment ago.
    const doc = await mutate(shard, "files:add", { title: "dog", file: id });
    const { value } = await call("query", shard, "files:url", { id: doc }, { warm: true });
    const d = await connect(shard);
    await hello(d);
    d.send({ t: "sub", qid: 1, fn: "files:url", args: { id: doc } });
    expect((await d.waitFor<Snap>(is("snap", (m) => m.qid === 1), SOON.timeout)).value).toBe(value);
    expect(await hits()).toBe(2);
    d.close();
  });

  it("a URL that may end before the subscription comes is signed again for it", async () => {
    const shard = `org:changed-${rule}-brief`;
    const id = await upload(shard);
    const doc = await mutate(shard, "files:add", { title: "cat", file: id });
    await ready(shard, id);
    await commit(shard);
    const args = { id: doc, expiresIn: 1 };
    // A URL is good for what is left of its window too, so it is signed at the end of one.
    const end = Math.ceil(Date.now() / 300_000) * 300_000;
    vi.useFakeTimers({ toFake: ["Date"], now: end - 100 });
    const { value: old } = await call("query", shard, "files:url", args, { warm: true });
    vi.setSystemTime(end + 2_900);
    expect((await SELF.fetch(`http://ember${old}`)).status).toBe(403);
    // It holds a good one, and comes back: what it gets instead is good as well.
    const again = await backWith(shard, "files:url", args, await leaveWith(shard, "files:url", args));
    expect(again.value).toMatch(/^\/api\/storage\/get\?/);
    expect((await SELF.fetch(`http://ember${again.value}`)).status).not.toBe(403);
  });

  it("a client that was away for longer than a URL lives", async () => {
    const shard = `org:changed-${rule}-ended`;
    const id = await upload(shard);
    const doc = await mutate(shard, "files:add", { title: "cat", file: id });
    await ready(shard, id);
    // (What the confirmation changed is then before the version that the client holds.)
    await commit(shard);
    const url = { id: doc };
    const nested = (who: string) => ({ id: doc, who });
    const { value: old, ...held } = await call("query", shard, "files:url", url).then(({ value, version, epoch, ik }) => ({ value, version, epoch, ik }));
    const [meta, through] = [await leaveWith(shard, "files:meta", { id }), await leaveWith(shard, "files:nestedUrl", nested("a"))];
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 24 * 3_600_000 });
    expect((await SELF.fetch(`http://ember${old}`)).status).toBe(403);
    // What has no URL in it is as good as it was.
    expect(await backWith(shard, "files:meta", { id }, meta)).toMatchObject({ unchanged: true });
    const again = await backWith(shard, "files:url", url, held);
    expect(again.unchanged).toBeUndefined();
    expect((await SELF.fetch(`http://ember${again.value}`)).status).not.toBe(403);
    // Through a nested query too, also one whose result was there already.
    await query(shard, "files:nestedUrl", nested("b"));
    expect((await backWith(shard, "files:nestedUrl", nested("a"), through)).unchanged).toBeUndefined();
  });
});

describe("who runs again, and what it costs", () => {
  beforeEach(() => under("refuse"));

  it("a confirmation runs the queries that read that file, once each; one that is repeated runs none and writes nothing to the shard's meta", async () => {
    const shard = "org:changed-cost";
    const [id, other] = [await upload(shard), await upload(shard)];
    const c = await subscribed(shard, "files:meta", { id });
    c.send({ t: "sub", qid: 2, fn: "files:meta", args: { id: other } });
    await c.waitFor(is("snap", (m) => m.qid === 2), SOON.timeout);
    const runs = async () => (await shardStub(shard).inspect()).stats.debouncedReruns;
    const before = await runs();
    await ready(shard, id);
    await told(c);
    expect(await runs()).toBe(before + 1);
    const meta = () => inside(shard, (_i, s) => s.storage.sql.exec("SELECT v FROM _ember_rt_meta WHERE k = 'files_changed'").toArray());
    const mark = await meta();
    await commit(shard);
    await ready(shard, id);
    expect([await runs(), await meta()]).toEqual([before + 1, mark]);
    // Those of the file that did change next are told, and nobody of this one.
    await ready(shard, other);
    expect(JSON.stringify(await c.waitFor(is("patch"), SOON.timeout))).toMatch(/"qid":2/);
    expect([await runs(), await meta()]).not.toEqual([before + 1, mark]);
    c.close();
  });

  it("subscriptions that wait since a hibernation run before a change that they may see, and not for one that nobody can", async () => {
    const shard = "org:changed-asleep";
    const id = await upload(shard);
    await ready(shard, id);
    const c = await subscribed(shard, "files:meta", { id });
    await evictDurableObject(shardStub(shard));
    await ready(shard, id);
    await shardStub(shard).fileFail(shard, id);
    expect((await shardStub(shard).inspect()).stats.warmed).toBe(0);
    await collect(shard, id);
    expect(JSON.stringify(await told(c))).toContain("null");
    expect((await shardStub(shard).inspect()).stats.warmed).toBe(1);
    c.close();
  });

  it("a query that kills the shard in the collector's turn: the sockets go with the shard, so the next turn has nobody to run it for, and ends", async () => {
    const shard = "org:changed-kills";
    const id = await upload(shard);
    await ready(shard, id);
    const c = await subscribed(shard, "files:meta", { id });
    const gone = new Promise((r) => c.ws.addEventListener("close", r));
    await evictDurableObject(shardStub(shard));
    type Inner = { shardName?: string; ctx: DurableObjectState; dormant: Map<string, unknown>; run(fn: string, ...a: unknown[]): unknown; filesGc(): Promise<number> };
    const P = Shard.prototype as unknown as Inner;
    const real = { run: P.run, filesGc: P.filesGc };
    /** Who waited as each turn of the collector began, and what it took: a turn that was killed says nothing of that. */
    const turns: Array<{ waited: number; took?: number }> = [];
    let kills = 0;
    P.run = function (this: Inner, fn, ...a) {
      if (this.shardName === shard && fn === "files:meta" && turns.length) this.ctx.abort(`test: the query kills the shard (${++kills})`);
      return real.run.call(this, fn, ...a);
    };
    P.filesGc = async function (this: Inner) {
      if (this.shardName !== shard) return real.filesGc.call(this);
      const turn: (typeof turns)[number] = { waited: this.dormant.size };
      turns.push(turn);
      return (turn.took = await real.filesGc.call(this));
    };
    try {
      await inside(shard, async (_i, s) => {
        s.storage.sql.exec("UPDATE _files SET zero_since = 1 WHERE id = ?", id);
        await s.storage.setAlarm(Date.now());
      });
      await gone;
      await expect.poll(() => turns.some((t) => t.took !== undefined), { timeout: 20_000 }).toBe(true);
      await inside(shard, alarmOver);
      expect([turns, kills]).toEqual([[{ waited: 1 }, { waited: 0, took: 1 }], 1]);
    } finally {
      Object.assign(P, real);
    }
  });

  it("the app's endpoint: a page that shows an upload which its client confirms", async () => {
    const shard = "org:changed-http";
    const t = (await mutate(shard, "files:generate", { contentType: "text/plain", size: 5 })) as UploadTicket;
    const doc = await mutate(shard, "files:add", { title: "cat", file: t.storageId });
    expect((await SELF.fetch(`http://ember${t.url}`, { method: "PUT", headers: t.headers ?? {}, body: "bytes" })).status).toBe(200);
    const c = await subscribed(shard, "files:url", { id: doc });
    const confirmed = await SELF.fetch("http://ember/api/storage/confirm", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ shard, storageId: t.storageId, token: t.token }) });
    expect(confirmed.status).toBe(200);
    expect(JSON.stringify(await told(c))).toContain("/api/storage/get?");
    expect(await query(shard, "files:url", { id: doc })).toEqual(URL);
    c.close();
  });
});

describe("resume, and what no instance of this version saw", () => {
  it("a mutation that writes and deletes: who has its commit may not have heard of the file", async () => {
    under("allow");
    const shard = "org:changed-both";
    const id = await upload(shard);
    await ready(shard, id);
    const doc = await mutate(shard, "files:add", { title: "cat", file: id });
    const held = await leaveWith(shard, "files:meta", { id });
    await mutate(shard, "files:removeBoth", { id: doc });
    const again = await backWith(shard, "files:meta", { id }, { ...held, version: held.version + 1 });
    expect([again.version, again.unchanged, again.value]).toEqual([held.version + 1, undefined, null]);
  });

  // What a release without the mark leaves: the file is another, and nothing says since when.
  it.each(["an upgrade", "a rollback, and the same version again"])("%s: a file that an older release changed", async (what) => {
    under("refuse");
    const shard = `org:changed-older-${what.length}`;
    const id = await upload(shard);
    await mutate(shard, "files:add", { title: "cat", file: id });
    const held = await leaveWith(shard, "files:meta", { id });
    await inside(shard, async (_i, s) => {
      if (what === "an upgrade") s.storage.sql.exec("DELETE FROM _ember_rt_meta WHERE k = 'files_changed'");
      s.storage.sql.exec("UPDATE _files SET state = 'ready' WHERE id = ?", id);
      s.storage.sql.exec("UPDATE _ember_rt_meta SET v = 'older' WHERE k = 'deploy_version'");
      await s.storage.sync();
    });
    await evictDurableObject(shardStub(shard));
    const again = await backWith(shard, "files:meta", { id }, held);
    expect(again.unchanged).toBeUndefined();
    expect(again.value).toMatchObject({ state: "ready" });
    // Once: what is written from here on is known.
    await commit(shard);
    const fresh = await leaveWith(shard, "files:meta", { id });
    await evictDurableObject(shardStub(shard));
    expect(await backWith(shard, "files:meta", { id }, fresh)).toMatchObject({ unchanged: true });
  });

  it("FileChanges: what a deploy keeps, and what it does not", () => {
    const meta = new Map<string, string>();
    let rule = "refuse";
    const writes: string[] = [];
    const start = (from: string | null, to: string | null, version: number) => {
      const c = new FileChanges({ getMeta: (k) => meta.get(k) ?? null, setMeta: (k, v) => void (meta.set(k, v), writes.push(v)), rule: () => rule });
      c.start(from, to, version);
      return c;
    };
    const wrote = () => writes.splice(0).length;
    const a = start(null, "a", 0);
    expect([a.last(), wrote()]).toEqual([0, 1]);
    a.changed(3);
    a.changed(3);
    expect([a.last(), wrote()]).toEqual([3, 1]);
    // The same deploy, and one after it that knows the mark.
    expect([start("a", "a", 7).last(), wrote()]).toEqual([3, 0]);
    expect([start("a", "b", 7).last(), wrote()]).toEqual([3, 1]);
    // An older release ran in between, before the same deploy comes back.
    expect([start("older", "b", 9).last(), wrote()]).toEqual([9, 1]);
    // Another rule: a file that waits for its turn answers otherwise.
    rule = "allow";
    expect([start("b", "c", 12).last(), wrote()]).toEqual([12, 1]);
    // A transaction that is undone: the write is gone, and what was read of it too.
    const c = start("c", "c", 12);
    const saved = new Map(meta);
    c.changed(15);
    for (const [k, v] of saved) meta.set(k, v);
    expect(c.last()).toBe(12);
    // Without a version of the deploy (a runtime that is not told one).
    meta.clear();
    expect([start(null, null, 4).last(), start(null, null, 6).last()]).toEqual([4, 4]);
  });
});
