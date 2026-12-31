// `ember destroy` and the bucket with the copies of the `.replicated()` tables (#375, src/destroy-replicas.ts): emptied and
// deleted when it holds nothing else and is nobody else's, and not one object deleted at any doubt. The files bucket of an environment
// `<env>-replicas` has the same name. Against the fake Cloudflare account.
import { replicaDeltaKey, replicaFailedKey, REPLICA_HEAD_KEY, replicaSnapKey, sha256Hex } from "@freecorps/ember-server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { projectFrom, validateConfig, type Project } from "../src/config.ts";
import { destroy } from "../src/destroy.ts";
import { D1Registry } from "../src/registry.ts";
import { fakeAccount } from "./fake-account.ts";
import { TMP } from "./helpers.ts";

const BUCKET = "ember-chat-prod-replicas";
const OTHER = BUCKET; // (the Worker, and the files bucket, of the environment `prod-replicas`)
const LIST = `GET /r2/buckets/${BUCKET}/objects`;
const EMPTY = `DELETE /r2/buckets/${BUCKET}/objects`;

const at = { g: "a".repeat(64), tl: [1, "b".repeat(32)] as const, boot: "c".repeat(16) };
/** `n` objects as the runtime writes them: the head, a failing shard, a snapshot and deltas. */
const copies = (n: number) => [REPLICA_HEAD_KEY, replicaFailedKey("org:a", sha256Hex("org:a")), replicaSnapKey({ ...at, seq: 1, n: 1, chunk: 0 }), ...Array.from({ length: n - 3 }, (_, i) => replicaDeltaKey({ ...at, from: i + 1, to: i + 2 }))];
const project = (envs: string[] = ["prod"], files = false): Project =>
  projectFrom(TMP, validateConfig({ project: "chat", compatibilityDate: "2026-10-01", environments: Object.fromEntries(envs.map((e) => [e, {}])), ...(files ? { resources: { files: true } } : {}) }));

// Only `Date`: a wait of the client's takes no time, and the clock is past it all the same.
beforeEach(() => void vi.useFakeTimers({ toFake: ["Date"] }));
afterEach(() => void vi.useRealTimers());

type Answer = Response | undefined | void;
function world(keys: string[] | null) {
  const cf = fakeAccount();
  /** The Worker of an environment, as a deploy leaves it. */
  const deployed = (env: string) => {
    cf.workers.add(`ember-chat-${env}`);
    cf.settings.set(`ember-chat-${env}`, { bindings: [{ type: "plain_text", name: "EMBER_PROJECT", text: "chat" }, { type: "plain_text", name: "EMBER_ENV", text: env }] });
  };
  deployed("prod");
  if (keys) {
    cf.r2.buckets.add(BUCKET);
    cf.r2.objects.set(BUCKET, new Set(keys));
  }
  const w = {
    cf,
    deployed,
    left: () => cf.r2.objects.get(BUCKET)?.size ?? 0,
    /** Before a request is answered: an answer in place of the account's, or none. `n`: which of this method and path it is. */
    on: null as ((what: string, n: number) => Answer) | null,
    /** In a wait of the client (the clock is past it). */
    waited: null as ((ms: number) => void) | null,
    sent: [] as string[],
    slept: [] as number[],
    log: [] as string[],
    async destroy(env = "prod", p = project()) {
      w.sent = [];
      const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
        const what = `${init?.method ?? "GET"} ${new URL(String(input)).pathname.replace("/client/v4/accounts/acc", "")}`;
        w.sent.push(what);
        return w.on?.(what, w.sent.filter((x) => x === what).length) ?? cf.fetchImpl(input, init);
      }) as typeof fetch;
      return destroy(p, { env, yes: true, token: "t", accountId: "acc", registryName: "ember-registry", fetch: fetchImpl, sleep: async (ms) => (w.slept.push(ms), vi.setSystemTime(Date.now() + ms), w.waited?.(ms)), log: (l) => w.log.push(l) });
    },
  };
  return w;
}
const refusal = (status: number, message: string, headers: Record<string, string> = {}) => new Response(JSON.stringify({ success: false, errors: [{ code: 10000, message }], result: null }), { status, headers });
const answer = (result: unknown, result_info?: unknown) => new Response(JSON.stringify({ success: true, errors: [], result, result_info }), { status: 200 });

/** Kept whole, with one warning that says `why`. */
async function kept(w: ReturnType<typeof world>, why: RegExp, o: { env?: string; project?: Project } = {}) {
  const before = w.left();
  const r = await w.destroy(o.env, o.project);
  expect(r.warnings).toEqual([expect.stringMatching(why)]);
  expect(r.warnings[0]).toMatch(/^bucket ember-chat-prod-replicas was kept \(.*; nothing in it was deleted\): .*(empty it, then delete it|empty and delete it yourself, .*)$/);
  expect(w.sent.filter((x) => x.startsWith(`DELETE /r2/buckets/${BUCKET}`))).toEqual([]);
  expect([w.cf.r2.buckets.has(BUCKET), w.left()]).toEqual([true, before]);
  return r;
}

describe("a bucket with copies alone", () => {
  it("is emptied and deleted, over more than one page, once the Worker is gone; the deletes name only keys that were listed", async () => {
    const w = world(copies(2_345));
    const r = await w.destroy();
    expect(r).toMatchObject({ warnings: [], deleted: expect.arrayContaining(["worker ember-chat-prod", `bucket ${BUCKET}`]) });
    expect([w.cf.r2.buckets.has(BUCKET), w.left()]).toEqual([false, 0]);
    const bodies = w.cf.calls.filter((c) => c.method === "DELETE" && c.path.endsWith("/objects")).map((c) => c.json as string[]);
    expect(bodies.map((b) => b.length)).toEqual([1000, 1000, 345]);
    expect(bodies.flat().sort()).toEqual(copies(2_345).sort());
    expect(bodies[0]![0]).toBe(REPLICA_HEAD_KEY); // no head is left that names deleted objects
    expect(w.sent.filter((x) => x === LIST)).toHaveLength(3);
    expect(w.sent.lastIndexOf(LIST)).toBeLessThan(w.sent.indexOf(EMPTY)); // every page before the first delete
    expect(w.sent.indexOf("DELETE /workers/scripts/ember-chat-prod")).toBeLessThan(w.sent.indexOf(LIST));
    expect(w.slept).toEqual([2000, 2000, 2000, 2000]);
    expect(w.log.join("\n")).toContain(`emptying bucket ${BUCKET}: 2345 objects, all copies of .replicated() tables`);
  });

  it("no bucket, and an empty one", async () => {
    const none = world(null);
    expect(await none.destroy()).toMatchObject({ warnings: [], deleted: ["worker ember-chat-prod"] });
    const empty = world([]);
    expect(await empty.destroy()).toMatchObject({ warnings: [], deleted: ["worker ember-chat-prod", `bucket ${BUCKET}`] });
    expect(empty.sent).not.toContain(EMPTY);
  });

  it("a 429 is tried again after the time it names; a refusal midway keeps the bucket, and the next run goes on", async () => {
    const w = world(copies(2_500));
    w.on = (what, n) => (what !== EMPTY ? undefined : n === 1 ? refusal(429, "slow down", { "retry-after": "7" }) : n >= 3 ? refusal(403, "no longer allowed") : undefined);
    const r = await w.destroy();
    expect(w.slept).toContain(7000);
    expect(r.warnings).toEqual([`bucket ${BUCKET} was kept (R2 refused to delete objects: no longer allowed; 1000 objects known to be deleted): run \`ember destroy --env prod --yes\` again to go on, or empty it, then delete it`]);
    expect(r.deleted).not.toContain(`bucket ${BUCKET}`);
    expect([w.cf.r2.buckets.has(BUCKET), w.left()]).toEqual([true, 1500]);
    w.on = null;
    expect(await w.destroy()).toMatchObject({ warnings: [], deleted: [`bucket ${BUCKET}`] });
  });

  it("a delete whose answer was lost: sent again, its keys are gone, and the bucket goes", async () => {
    const w = world(copies(10));
    w.on = (what, n) => {
      if (what !== EMPTY || n > 1) return;
      w.cf.r2.objects.get(BUCKET)!.clear();
      return refusal(502, "bad gateway");
    };
    expect(await w.destroy()).toMatchObject({ warnings: [], deleted: expect.arrayContaining([`bucket ${BUCKET}`]) });
  });

  it("an object that comes after the list was read is not deleted, and keeps the bucket", async () => {
    const w = world(copies(10));
    w.on = (what) => void (what === EMPTY && w.cf.r2.objects.get(BUCKET)!.add("f/b3Jn/late"));
    const r = await w.destroy();
    expect(r.warnings).toEqual([expect.stringMatching(/was kept \(The bucket you tried to delete is not empty\.; 10 objects known to be deleted\): run `ember destroy --env prod --yes` again/)]);
    expect([...w.cf.r2.objects.get(BUCKET)!]).toEqual(["f/b3Jn/late"]);
    w.on = null;
    await kept(w, /1 of the first 1 object in it is not what the \.replicated\(\) tables write/);
  });

  it("what --yes is asked for names the bucket and says that it is emptied", async () => {
    await expect(destroy(project(), { env: "prod" })).rejects.toThrow(`It empties and deletes the R2 bucket ${BUCKET}, for good, when that holds only the copies of the .replicated() tables.`);
  });
});

describe("a bucket with anything else is kept whole", () => {
  // (The second is under the runtime's own prefix, where a user's file may be as well.)
  it.each(["zz/private-name.pdf", "rep/v1/private-name.txt"])("one foreign key among 2,101 (%s): told by its count, not by its name", async (foreign) => {
    const w = world([...copies(2_100), foreign]);
    const r = await kept(w, /1 of the first 2101 objects in it is not what the \.replicated\(\) tables write, and may be somebody's files/);
    expect(w.sent.filter((x) => x === LIST)).toHaveLength(3);
    expect(JSON.stringify([r, w.log])).not.toContain("private-name");
  });

  const [head, second] = copies(5) as [string, string];
  it.each<[string, (n: number) => Answer, RegExp]>([
    ["a page that is refused", (n) => (n === 2 ? refusal(403, "not allowed") : undefined), /page 2 of the list of its objects could not be read: not allowed/],
    ["an answer without a list", (n) => (n === 2 ? answer(null) : undefined), /page 2 .* the answer has no list/],
    ["an object without a key", (n) => (n === 1 ? answer([{ key: head }, {}], { is_truncated: false }) : undefined), /page 1 .* an object without a key/],
    ["a page that comes twice", () => answer([{ key: head }], { is_truncated: true, cursor: "c" }), /page 2 .* a key of a page before it/],
    ["a cursor that leads nowhere", () => answer([], { is_truncated: true, cursor: "c" }), /page 2 .* does not lead to the next one/],
    ["more is said to come, and no way to it", () => answer([], { is_truncated: true }), /page 1 .* does not lead to the next one/],
    ["no word on whether more comes, and a foreign key does", (n) => (n === 1 ? answer([{ key: head }]) : answer([{ key: "f/x" }])), /1 of the first 2 objects/],
  ])("%s", async (_, list, why) => {
    const w = world(copies(1_500));
    w.on = (what, n) => (what === LIST ? list(n) : undefined);
    await kept(w, why);
  });

  it("(a list that says nothing of its end ends with an empty page)", async () => {
    const w = world([head, second]);
    w.on = (what, n) => (what === LIST ? answer(n === 1 ? [{ key: head }, { key: second }] : []) : undefined);
    expect((await w.destroy()).warnings).toEqual([]);
    expect(w.sent.filter((x) => x === LIST)).toHaveLength(2);
  });
});

describe("a bucket that may be another environment's is kept whole, whatever is in it", () => {
  const both = project(["prod", "prod-replicas"], true);

  it("`prod`, then `prod-replicas`: neither deletes an object of the bucket that they share", async () => {
    const w = world([...copies(5), "f/b3Jn/photo"]);
    w.deployed("prod-replicas");
    await kept(w, /ember\.json has an environment "prod-replicas"/, { project: both });
    // To the second it is the files bucket, which is never emptied, and which R2 does not delete while it holds something.
    const r = await w.destroy("prod-replicas", both);
    expect(r.warnings).toEqual([`bucket ${BUCKET} was kept (The bucket you tried to delete is not empty.): empty it, then delete it`]);
    expect(w.left()).toBe(6);
  });

  it("`prod-replicas`, then `prod`", async () => {
    const w = world([...copies(5), "f/b3Jn/photo"]);
    w.deployed("prod-replicas");
    await w.destroy("prod-replicas", both);
    expect([w.cf.workers.has(OTHER), w.left()]).toEqual([false, 6]);
    await kept(w, /ember\.json has an environment "prod-replicas"/, { project: both });
    // Nothing names the other one any more: its file still does.
    await kept(w, /1 of the first 6 objects/);
  });

  it("known only by its Worker, its files queue, or the registry; also with no object that tells", async () => {
    const byWorker = world([]);
    byWorker.deployed("prod-replicas");
    await kept(byWorker, /a Worker ember-chat-prod-replicas exists/);
    const byQueue = world(copies(5));
    byQueue.cf.queues.set(`${OTHER}-files`, { id: "q1", consumers: [], backlog: 0 });
    await kept(byQueue, /the queue ember-chat-prod-replicas-files exists/);
    // The environment `replicas` of the project `chat-prod`, whose Worker is gone.
    const byRegistry = world(copies(5));
    await (await D1Registry.open(byRegistry.cf.client, "ember-registry")).claim({ project: "chat-prod", env: "replicas", worker: OTHER, fingerprint: "f" });
    // (That record has no end: what ends the warning is said.)
    await kept(byRegistry, /the account registry records the environment "replicas" of project "chat-prod", .* another run changes nothing\. .* delete it yourself, in the Cloudflare dashboard, and this warning is over$/);
  });

  it.each<[string, string, RegExp]>([
    ["the other Worker's settings", `GET /workers/scripts/${OTHER}/settings`, /whether a Worker ember-chat-prod-replicas exists could not be read: not allowed/],
    ["the queues", "GET /queues", /GET \/queues\?name=ember-chat-prod-replicas-files/],
    ["the bucket", `GET /r2/buckets/${BUCKET}`, /it could not be read: not allowed/],
  ])("no answer about %s is no answer", async (_, path, why) => {
    const w = world(copies(5));
    // (`destroy` asks for its own queues before the Worker goes: those are answered.)
    w.on = (what) => (what === path && !w.cf.workers.has("ember-chat-prod") && w.sent.includes(`GET /r2/buckets/${BUCKET}`) ? refusal(403, "not allowed") : undefined);
    await kept(w, why);
  });

  it("a registry that cannot be opened", async () => {
    const w = world(copies(5));
    let opens = 0;
    // The first is `checkOwner`'s.
    w.on = (what) => (what === "GET /d1/database" && ++opens > 1 ? refusal(403, "not allowed") : undefined);
    const r = await w.destroy();
    expect(r.warnings).toEqual([expect.stringMatching(/^the account registry could not be opened/), expect.stringMatching(/was kept \(the account registry could not be opened, .*; nothing in it was deleted\)/)]);
    expect(w.left()).toBe(5);
  });

  /** What may be deployed meanwhile, and what the warning says then: that a live environment be destroyed is never advised. */
  const live = [
    ["prod", `the Worker ember-chat-prod is there again; N known to be deleted): the environment was deployed again and uses it, so leave it as it is`],
    ["prod-replicas", `a Worker ${OTHER} exists, and the files bucket of its environment has the same name; N known to be deleted): look at what it holds; if nobody needs that, empty it, then delete it`],
  ] as const;

  it.each(live)("%s is deployed while the bucket is emptied: no delete after that, not even of the bucket with nothing left in it", async (env, said) => {
    for (const [n, left] of [[2_500, 1_500], [10, 0]] as const) {
      const w = world(copies(n));
      w.on = (what) => void (what === EMPTY && w.deployed(env));
      const r = await w.destroy();
      expect(r.warnings).toEqual([`bucket ${BUCKET} was kept (${said.replace("N", `${n - left} objects`)}`]);
      expect([w.cf.r2.buckets.has(BUCKET), w.left()]).toEqual([true, left]);
      expect(w.sent).not.toContain(`DELETE /r2/buckets/${BUCKET}`);
    }
  });

  // R2 names the time to wait, and the owner was asked before it.
  const LONG = 120;
  it("a wait before every answer about the owner: kept, and told", async () => {
    const w = world(copies(10));
    w.on = (what) => {
      if (what === "GET /queues" && w.sent.includes(LIST) && w.sent.at(-2) !== what) return refusal(429, "slow down", { "retry-after": String(LONG) });
    };
    const r = await w.destroy();
    expect(r.warnings).toEqual([expect.stringMatching(/the questions about whose it is took too long, twice; nothing in it was deleted\): look whether the environment was deployed again\. .* run `ember destroy --env prod --yes` again to go on$/)]);
    expect(w.left()).toBe(10);
  });

  it("the connection is lost as the environment is deployed again: whether it is there is not known, and the warning says to look first", async () => {
    const w = world(copies(10));
    w.on = (what) => {
      if (what === EMPTY) w.deployed("prod");
      if (w.sent.includes(EMPTY)) throw new TypeError("fetch failed");
    };
    const r = await w.destroy();
    expect(r.warnings[0]).toMatch(/was kept \(.*; 0 objects known to be deleted\): look whether the environment was deployed again\. If it was, leave the bucket as it is; if not, run `ember destroy --env prod --yes` again to go on$/);
    expect(w.left()).toBe(10);
  });

  describe.each(live)("%s is deployed in a long wait", (env, said) => {
    it.each<[string, string, number]>([
      ["the first delete of objects", EMPTY, 10],
      ["the delete of the bucket", `DELETE /r2/buckets/${BUCKET}`, 0],
      ["the last question about the owner", "GET /queues", 10],
    ])("that %s is told: nothing is deleted after it", async (_, path, left) => {
      const w = world(copies(10));
      let told = false;
      w.on = (what) => {
        // (`destroy` asks for its own queues before the Worker goes.)
        if (told || what !== path || w.cf.workers.has("ember-chat-prod") || !w.sent.includes(LIST)) return;
        told = true;
        return refusal(429, "slow down", { "retry-after": String(LONG) });
      };
      w.waited = (ms) => void (ms >= LONG * 1000 && w.deployed(env));
      const r = await w.destroy();
      expect(told).toBe(true);
      expect(r.deleted).not.toContain(`bucket ${BUCKET}`);
      expect([w.cf.r2.buckets.has(BUCKET), w.left()]).toEqual([true, left]);
      expect(r.warnings).toHaveLength(1);
      // A question waits, and all are asked again. A delete does not: the run is over, and the environment still gone.
      if (path === "GET /queues") expect(r.warnings).toEqual([`bucket ${BUCKET} was kept (${said.replace("N known to be deleted", "nothing in it was deleted")}`]);
      else expect(r.warnings[0]).toMatch(/slow down; (0|10) objects known to be deleted\): run `ember destroy --env prod --yes` again to go on/);
    });

    it("and a delete is refused after it was deployed: the warning says that, not to destroy again", async () => {
      const w = world(copies(10));
      w.on = (what) => (what === EMPTY ? (w.deployed(env), refusal(403, "no longer allowed")) : undefined);
      expect((await w.destroy()).warnings).toEqual([`bucket ${BUCKET} was kept (${said.replace("N", "0 objects")}`]);
      expect(w.left()).toBe(10);
    });
  });
});
