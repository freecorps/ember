// A file changes with no write of the document that names it: its upload is confirmed or refused, or the collector takes it (#887). Whoever
// is subscribed to a query that read it is told, a new query gets the new answer, and a client that comes back is not told that its own still holds.
import { evictDurableObject, runInDurableObject, SELF } from "cloudflare:test";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defineApp, EmberError, seededRandom, type UploadTicket } from "@freecorps/ember-server";
import { setEmberConfig } from "../src/config.ts";
import { FileChanges } from "../src/file-changes.ts";
import type { ServerMessage } from "../src/protocol.ts";
import { Shard } from "../src/shard.ts";
import { alarmOver, alwaysByHand, runAlarm } from "./alarms.ts";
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
/** One that the app lets go if no document ever names it. */
const abandoned = async (shard: string) => {
  const sha256 = [...crypto.getRandomValues(new Uint8Array(32))].map((b) => b.toString(16).padStart(2, "0")).join("");
  const r = await shardStub(shard).fileRegister(shard, { sha256, size: 5, contentType: "text/plain", etag: "e", collect: "abandoned" });
  return (r as unknown as { value: string }).value;
};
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

type Answer = { ok: boolean; value?: unknown; unchanged?: boolean; version: number; epoch: string; ik: string };
/** The object, for what one turn of it does: calls that commit one after the other, with no task between them. */
type Inner = {
  shardName?: string;
  drain(): void;
  logReplicatedWrite(changes: readonly unknown[], ...a: unknown[]): boolean;
  mutation(shard: string, fn: string, args: unknown, identity: null): Promise<{ ok: boolean }>;
  query(shard: string, fn: string, args: unknown, identity: null, internal?: boolean, o?: { resume?: Held }): Promise<Answer>;
  fileReady: Shard["fileReady"];
  fileFail: Shard["fileFail"];
  fileDelete: Shard["fileDelete"];
  fileChanges: FileChanges;
};
const evicted = (shard: string) =>
  evictDurableObject(shardStub(shard)).catch((e: unknown) => {
    if (!/not currently running/.test(String(e))) throw e;
  });
/** What a client has had, after each frame: it may go after any of them. All its values are as of the newest version it was sent. */
function holdings(c: Client): Array<{ qid: number; version: number; value: unknown }> {
  const now = new Map<number, unknown>();
  const seen = new Map<string, { qid: number; version: number; value: unknown }>();
  // (`raw`: what `waitFor` gave is no longer in `frames`.)
  for (const m of c.raw.map((text) => JSON.parse(text) as ServerMessage)) {
    if (m.t === "snap") now.set(m.qid as number, (m as Snap).value);
    else if (m.t !== "patch") continue;
    else
      for (const x of m.changes as Array<{ qid: number; value?: unknown }>) {
        expect(x, "whole values, for a client without the features of the diffs").toHaveProperty("value");
        now.set(x.qid, x.value);
      }
    for (const [qid, value] of now) if (qid !== MESSAGES) seen.set(JSON.stringify([qid, m.version, value]), { qid, version: m.version, value });
  }
  return [...seen.values()];
}
/** The subscription to the messages, of which each `messages:send` sends a patch: so the client has the version of each such commit. */
const MESSAGES = 99;
async function watching(shard: string): Promise<Client> {
  const c = await connect(shard);
  await hello(c);
  c.send({ t: "sub", qid: MESSAGES, fn: "messages:list", args: { channel: "a" } });
  await c.waitFor(is("snap", (m) => m.qid === MESSAGES), SOON.timeout);
  return c;
}
async function subscribe(c: Client, qid: number, id: string): Promise<void> {
  c.send({ t: "sub", qid, fn: "files:meta", args: { id } });
  await c.waitFor(is("snap", (m) => m.qid === qid), SOON.timeout);
}
/** A commit of more than so many rows is refused, as the cap of the replicated tables refuses one (`isCapError`): the group is split. */
const capped = (i: Inner, rows: number, refused: () => void = () => undefined) =>
  void (i.logReplicatedWrite = (changes) => {
    if (changes.length <= rows) return false;
    refused();
    throw new EmberError("LimitExceeded", "test: the cap");
  });
const turnOf = <T>(shard: string, f: (i: Inner, s: DurableObjectState) => T | Promise<T>) => inside(shard, (i, s) => f(i as unknown as Inner, s));

describe("the version moves on before a file's patch", () => {
  const sends = (i: Inner, shard: string, n: number) => Array.from({ length: n }, () => i.mutation(shard, "messages:send", { channel: "a", body: "x" }, null));
  /** Whoever goes after some frame with an answer of before is not told that it still holds. */
  async function everyoneHears(shard: string, id: string, c: Client): Promise<void> {
    const { value, epoch, ik } = (await call("query", shard, "files:meta", { id })) as Answer;
    await expect.poll(() => holdings(c).at(-1)?.value, SOON).toEqual(value);
    const old = holdings(c).filter((h) => JSON.stringify(h.value) !== JSON.stringify(value));
    expect(old.length).toBeGreaterThan(0);
    await allGone(shard, c);
    for (const { version } of old) {
      const again = await backWith(shard, "files:meta", { id }, { version, epoch, ik });
      expect([version, again.unchanged, again.value]).toEqual([version, undefined, value]);
    }
  }
  /** Nobody is left, and it is a new instance: a live query knows by itself when its value changed (`unbumpedAt`), and hides a mark that is too low. */
  const allGone = async (shard: string, c: Client) => {
    c.close();
    await evicted(shard);
    await expect.poll(() => inside(shard, (_i, s) => s.getWebSockets().length), SOON).toBe(0);
    await evicted(shard);
  };
  const watched = async (shard: string) => {
    under("allow");
    const id = await upload(shard);
    await ready(shard, id);
    const c = await watching(shard);
    await subscribe(c, 1, id);
    return { id, c };
  };

  it.each([["first", 0], ["in the middle", 1], ["last", 3]] as const)("a group that is split, with the delete %s", async (_where, at) => {
    const shard = `org:changed-split-${at}`;
    const { id, c } = await watched(shard);
    let refused = 0;
    await turnOf(shard, (i) => {
      capped(i, 2, () => refused++);
      const calls = [...sends(i, shard, at), i.mutation(shard, "files:deleteFile", { id }, null), ...sends(i, shard, 3 - at)];
      i.drain();
      return Promise.all(calls);
    });
    expect(refused).toBe(1);
    await everyoneHears(shard, id, c);
  });

  it.each(["an upload that is refused", "a delete by an action", "a delete of an abandoned file"])("%s, and commits in the same turn", async (what) => {
    under("allow");
    const shard = `org:changed-turn-${what.length}`;
    // (The collector would take the file at once, and raise the mark.)
    alwaysByHand(shardStub(shard));
    const id = await (what === "a delete of an abandoned file" ? abandoned : upload)(shard);
    if (what === "a delete by an action") await ready(shard, id);
    const c = await watching(shard);
    await subscribe(c, 1, id);
    await turnOf(shard, (i) => {
      const calls: Promise<unknown>[] = sends(i, shard, 1);
      calls.push(what === "an upload that is refused" ? i.fileFail(shard, id) : i.fileDelete(shard, id, what === "a delete by an action" ? undefined : { only: "abandoned" }));
      i.drain();
      calls.push(...sends(i, shard, 1));
      i.drain();
      return Promise.all(calls);
    });
    await everyoneHears(shard, id, c);
  });

  it.each(["refuse", "allow"] as const)("deleteInUse %s: a random walk, with groups that are split, several commits in a turn, jobs, the collector and hibernations", async (rule) => {
    under(rule);
    const seen = { split: 0, old: 0, held: 0 };
    for (let seed = 1; seed <= 12; seed++) {
      const random = seededRandom(seed);
      const n = (below: number) => Math.floor(random() * below);
      const shard = `org:changed-walk-${rule}-${seed}`;
      // (Else the collector may take a file between the answers of now and the look at what the client holds.)
      alwaysByHand(shardStub(shard));
      const c = await watching(shard);
      const ids: string[] = [];
      const log: string[] = [];
      const add = async () => {
        ids.push(await (n(2) ? upload : abandoned)(shard));
        if (n(2)) await mutate(shard, "files:add", { title: "cat", file: ids.at(-1)! });
        await subscribe(c, ids.length, ids.at(-1)!);
        log.push("add");
      };
      await add();
      await add();
      const one = () => ids[n(ids.length)]!;
      for (let step = 0; step < 14; step++) {
        const what = n(10);
        if ((what === 0 || what === 3) && ids.length < 8) await add();
        else if (what === 1) await evicted(shard);
        else if (what === 2) {
          await turnOf(shard, async (_i, s) => {
            s.storage.sql.exec("UPDATE _files SET zero_since = 1 WHERE refcount = 0");
            await s.storage.setAlarm(Date.now());
          });
          await runAlarm(shardStub(shard));
        } else {
          let jobs = false;
          await turnOf(shard, (i) => {
            const cap = n(3);
            capped(i, cap || Infinity, () => seen.split++);
            const calls: Promise<unknown>[] = [];
            const send = (fn: string, args: unknown) => (log.push(`${fn}(${ids.indexOf((args as { id?: string }).id ?? "") + 1})`), calls.push(i.mutation(shard, fn, args, null)));
            for (let k = 1 + n(3); k > 0; k--) {
              const id = one();
              const op = n(5);
              if (op === 0) calls.push(i.fileReady(shard, id, { size: 5, etag: "e" }));
              else if (op === 1) calls.push(i.fileFail(shard, id));
              else if (op === 2) calls.push(i.fileDelete(shard, id, n(2) ? { only: "abandoned" } : undefined));
              else
                for (let m = 1 + n(4); m > 0; m--) {
                  const which = n(6);
                  if (which === 0) send("files:deleteFile", { id: one() });
                  else if (which === 1) send("files:deleteAndFail", { id: one() });
                  else if (which === 2) (jobs = true), send("files:deleteLater", { ids: [one(), one()] });
                  else send("messages:send", { channel: "a", body: "x" });
                }
              log.push(op < 3 ? `${["ready", "fail", "delete"][op]}(${ids.indexOf(id) + 1})` : `drain/${cap}`);
              i.drain();
            }
            return Promise.all(calls);
          });
          if (jobs) await runAlarm(shardStub(shard));
        }
        if (what === 1 || what === 2) log.push(["evict", "collect"][what - 1]!);
        // Who stayed knows the answers of now, and the mark is not below a version at which somebody had an older one. (By the mark itself: with
        // somebody subscribed, the live query knows that its value changed, and with a later change the mark is higher.)
        const story = `seed ${seed}: ${log.join(" ")}`;
        const [now, mark] = await turnOf(shard, async (i) => [await Promise.all(ids.map((id) => i.query(shard, "files:meta", { id }, null))), i.fileChanges.last()] as const);
        const last = () => ids.map((_, k) => holdings(c).filter((h) => h.qid === k + 1).at(-1)!.value);
        await expect.poll(last, { ...SOON, message: story }).toEqual(now.map((a) => a.value));
        const old = holdings(c).filter((h) => JSON.stringify(h.value) !== JSON.stringify(now[h.qid - 1]!.value));
        expect(old.filter((h) => h.version > mark), `${story}: the mark is ${mark}`).toEqual([]);
        seen.old += old.length;
      }
      // And so it is for who comes back to a new instance. (What a client holds after these commits, it may keep.)
      for (let k = 0; k < 2; k++) await commit(shard);
      await expect.poll(() => holdings(c).filter((h) => h.version === holdings(c).at(-1)!.version).length, SOON).toBeGreaterThanOrEqual(ids.length);
      const held = holdings(c);
      await allGone(shard, c);
      for (const [k, id] of ids.entries()) {
        const now = await turnOf(shard, (i) => i.query(shard, "files:meta", { id }, null));
        for (const { version, value } of held.filter((h) => h.qid === k + 1)) {
          const { unchanged } = await turnOf(shard, (i) => i.query(shard, "files:meta", { id }, null, false, { resume: { ...now, version } }));
          if (unchanged) seen.held++;
          expect(unchanged && JSON.stringify(value) !== JSON.stringify(now.value), `seed ${seed}: ${log.join(" ")}: file ${k + 1} at ${version}`).toBeFalsy();
        }
      }
    }
    // It went where it had to: answers that are old, some that still hold, and groups that were split.
    for (const [what, times] of Object.entries(seen)) expect(times, what).toBeGreaterThan(10);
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

  it("a Worker without EMBER_VERSION: a rollback, and the same Worker again", async () => {
    under("allow");
    const shard = "org:changed-unbound";
    const P = Shard.prototype as unknown as { bootCurrent(...a: unknown[]): Promise<void>; env: Record<string, unknown> };
    const real = P.bootCurrent;
    P.bootCurrent = function (this: typeof P, ...a) {
      this.env = { ...this.env, EMBER_VERSION: undefined };
      return real.apply(this, a);
    };
    try {
      const id = await upload(shard);
      await ready(shard, id);
      await commit(shard);
      const held = await leaveWith(shard, "files:meta", { id });
      expect(await backWith(shard, "files:meta", { id }, held)).toMatchObject({ unchanged: true });
      // A file that 0.13.5 deleted: it leaves the mark as it was.
      await inside(shard, async (_i, s) => {
        expect(s.storage.sql.exec("SELECT v FROM _ember_rt_meta WHERE k = 'deploy_version'").toArray()).toEqual([]);
        s.storage.sql.exec("DELETE FROM _files WHERE id = ?", id);
        await s.storage.sync();
      });
      await evictDurableObject(shardStub(shard));
      const again = await backWith(shard, "files:meta", { id }, held);
      expect([again.unchanged, again.value]).toEqual([undefined, null]);
      // From the next commit on it confirms, until the shard starts again.
      await commit(shard);
      const fresh = await leaveWith(shard, "files:meta", { id });
      expect(await backWith(shard, "files:meta", { id }, fresh)).toMatchObject({ unchanged: true });
      await evictDurableObject(shardStub(shard));
      expect((await backWith(shard, "files:meta", { id }, fresh)).unchanged).toBeUndefined();
    } finally {
      P.bootCurrent = real;
    }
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
    // Without a version of the deploy (a Worker that has no EMBER_VERSION): never trusted, whatever is stored, and no row for a start.
    meta.clear();
    wrote();
    expect([start(null, null, 4).last(), wrote()]).toEqual([4, 1]);
    const d = start(null, null, 6);
    expect([d.last(), wrote()]).toEqual([6, 0]);
    d.changed(7);
    expect([d.last(), start(null, null, 9).last(), wrote()]).toEqual([7, 9, 1]);
    // Nor by a deploy after it that has one, also where the one before it had one too.
    expect(start(null, "d", 10).last()).toBe(10);
    start("d", "d", 10).changed(11);
    expect([start(null, null, 12).last(), start("d", "d", 13).last()]).toEqual([12, 13]);
  });
});
