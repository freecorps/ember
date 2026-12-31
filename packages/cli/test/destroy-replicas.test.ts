// `ember destroy` and the bucket of the replicated tables (#375): it is emptied, then deleted, and only when all that it holds is theirs, for
// its name may be the files bucket of another environment. Against the fake account, whose R2 lists by pages and deletes no bucket that holds
// something. (That every key the runtime writes is known here: `isReplicaKey` in packages/runtime/test/replicated-fixtures.ts.)
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { projectFrom, validateConfig } from "../src/config.ts";
import { destroy } from "../src/destroy.ts";
import { fakeAccount } from "./fake-account.ts";
import { TMP } from "./helpers.ts";

const root = join(TMP, `destroy-replicas-${process.pid}`);
afterAll(() => rmSync(root, { recursive: true, force: true }));

const config = validateConfig({ project: "chat", compatibilityDate: "2026-10-01", resources: { files: true }, environments: { prod: {}, "prod-replicas": {} } });
mkdirSync(root, { recursive: true });
writeFileSync(join(root, "ember.json"), JSON.stringify(config));
const project = projectFrom(root, config);

const BUCKET = "ember-chat-prod-replicas";
const HEAD = "rep/v1/head.json";
const at = `${"a1".repeat(32)}/3-${"b2".repeat(16)}/${"c3".repeat(8)}`;
/** `n` objects as the publisher and the shards write them, the head among them. */
const objects = (n: number) => [
  HEAD,
  `rep/v1/failed/org/${"d4".repeat(32)}.json`,
  `rep/v1/snap/${at}/120-1/0.ndjson.gz`,
  ...Array.from({ length: n - 3 }, (_, i) => `rep/v1/delta/${at}/${i}-${i + 1}.ndjson.gz`),
];

function account(keys: string[] | null) {
  const cf = fakeAccount();
  const pauses: number[] = [];
  if (keys) {
    cf.r2.buckets.add(BUCKET);
    cf.r2.objects.set(BUCKET, new Set(keys));
  }
  const run = (env = "prod") => destroy(project, { env, yes: true, token: "t", accountId: "acc", fetch: cf.fetchImpl, sleep: async (ms) => void pauses.push(ms), log: () => {} });
  const about = (r: { warnings: string[] }) => r.warnings.filter((w) => w.includes(BUCKET));
  const bulk = () => cf.calls.filter((c) => c.method === "DELETE" && c.path === `/r2/buckets/${BUCKET}/objects`).map((c) => c.json as string[]);
  const lists = () => cf.calls.filter((c) => c.method === "GET" && c.path.startsWith(`/r2/buckets/${BUCKET}/objects`)).length;
  /** The Worker `ember-chat-prod-replicas`, which is the environment `prod-replicas`, with these bindings. */
  const other = (bindings: unknown[] | undefined) => {
    cf.workers.add(BUCKET);
    cf.settings.set(BUCKET, { bindings });
  };
  return { cf, run, about, bulk, lists, pauses, other, held: () => cf.r2.objects.get(BUCKET)! };
}

describe("ember destroy: the bucket of the replicated tables (#375)", () => {
  it("lists it page by page, deletes a thousand objects a call with a pause between them, the head first, then the bucket", async () => {
    const a = account(objects(2_500));
    const r = await a.run();
    expect(a.about(r)).toEqual([]);
    expect(r.deleted).toContain(`bucket ${BUCKET}`);
    expect(a.cf.r2.buckets.has(BUCKET)).toBe(false);
    expect(a.lists()).toBe(3);
    expect(a.bulk().map((k) => k.length)).toEqual([1000, 1000, 500]);
    expect(a.bulk()[0]![0]).toBe(HEAD);
    expect(new Set(a.bulk().flat())).toEqual(new Set(objects(2_500)));
    expect(a.pauses.filter((ms) => ms === 250)).toHaveLength(4);
  });

  it("deletes an empty one, and says nothing of one that is not there", async () => {
    const empty = account([]);
    expect((await empty.run()).deleted).toContain(`bucket ${BUCKET}`);
    expect(empty.bulk()).toEqual([]);
    const none = await account(null).run();
    expect([none.deleted, none.warnings].flat().filter((x) => x.includes(BUCKET))).toEqual([]);
  });

  it("keeps it whole when an object of its last page is not the replicated tables': found before the first delete", async () => {
    for (const stray of ["t/abc", "rep/v2/head.json", `rep/v1/snap/${at}/120-1/0.ndjson.gz.bak`, "rep/v1/notes.txt", `rep/v1/delta/${at}/1-2/0.ndjson.gz`, "zz"]) {
      const a = account([...objects(30), stray]);
      a.cf.r2.page = 7;
      const r = await a.run();
      expect(a.about(r), stray).toEqual([`bucket ${BUCKET} was kept (it holds ${JSON.stringify(stray)}, which is not an object of the replicated tables, so nothing in it was deleted): if nothing else uses it, empty it, then delete it`]);
      expect(a.bulk(), stray).toEqual([]);
      expect(a.held().size, stray).toBe(31);
    }
  });

  it("the environments prod and prod-replicas: the bucket of that name is the files of the second, and prod leaves it", async () => {
    // Its Worker is there and binds the bucket: kept, also while it is still empty.
    for (const keys of [[], ["f/b3Jn/1", "f/b3Jn/2"], objects(3)]) {
      const a = account(keys);
      a.other([{ type: "r2_bucket", name: "EMBER_FILES", bucket_name: BUCKET }]);
      const r = await a.run();
      expect(a.about(r)).toEqual([`bucket ${BUCKET} was kept (the Worker ${BUCKET}, which is another environment's, uses it): it goes with that environment`]);
      expect([a.bulk(), a.held().size, a.cf.r2.buckets.has(BUCKET)]).toEqual([[], keys.length, true]);
    }
    // Its Worker is gone, or answers without its bindings: what the bucket holds, or that nobody can tell, keeps it.
    const gone = account(["f/b3Jn/1"]);
    expect(gone.about(await gone.run())[0]).toContain('it holds "f/b3Jn/1"');
    const both = account([...objects(3), "f/b3Jn/1"]);
    expect(both.about(await both.run())[0]).toContain('it holds "f/b3Jn/1"');
    expect([gone.held().size, both.held().size]).toEqual([1, 4]);
    // One without files: the bucket is of prod's replicated tables.
    const plain = account(objects(3));
    plain.other([{ type: "plain_text", name: "EMBER_ENV", text: "prod-replicas" }]);
    expect((await plain.run()).deleted).toContain(`bucket ${BUCKET}`);
  });

  it("nothing is deleted when who uses it cannot be told", async () => {
    const a = account(objects(3));
    const real = a.cf.fetchImpl;
    for (const [answer, why] of [
      [() => Response.json({ success: false, errors: [{ code: 10000, message: "Authentication error" }] }, { status: 403 }), ": Authentication error"],
      [() => Response.json({ success: true, errors: [], result: {} }), ""],
    ] as const) {
      const fetchImpl = (async (u: string, init?: RequestInit) => (String(u).endsWith(`/workers/scripts/${BUCKET}/settings`) ? answer() : real(u, init))) as typeof fetch;
      const r = await destroy(project, { env: "prod", yes: true, token: "t", accountId: "acc", fetch: fetchImpl, sleep: async () => {}, log: () => {} });
      expect(a.about(r)).toEqual([`bucket ${BUCKET} was kept (whether the Worker ${BUCKET} uses it could not be read${why}, so nothing in it was deleted): run \`ember destroy --env prod --yes\` again`]);
    }
    expect([a.bulk(), a.held().size]).toEqual([[], 3]);
  });

  it("a 429 is waited for as it asks; a refusal midway leaves the rest to a second run", async () => {
    const a = account(objects(2_500));
    let calls = 0;
    a.cf.r2.refuse = (method) => {
      if (method !== "DELETE") return null;
      calls++;
      if (calls === 1) return new Response(JSON.stringify({ success: false, errors: [{ code: 971, message: "slow down" }] }), { status: 429, headers: { "retry-after": "7" } });
      return calls === 3 ? new Response(JSON.stringify({ success: false, errors: [{ code: 10003, message: "Access denied" }] }), { status: 403 }) : null;
    };
    const first = await a.run();
    expect(a.pauses).toContain(7_000);
    expect(a.about(first)).toEqual([`bucket ${BUCKET} was kept (1000 of its 2500 objects were deleted, then: Access denied): run \`ember destroy --env prod --yes\` again`]);
    expect(first.deleted).not.toContain(`bucket ${BUCKET}`);
    expect([a.held().size, a.held().has(HEAD)]).toEqual([1_500, false]);
    const second = await a.run();
    expect(a.about(second)).toEqual([]);
    expect(second.deleted).toContain(`bucket ${BUCKET}`);
    expect(a.held().size).toBe(0);
  });

  it("a call that was applied before its answer was lost: the objects are gone, and the bucket goes", async () => {
    const a = account(objects(10));
    let calls = 0;
    a.cf.r2.refuse = (method, keys) => {
      if (method !== "DELETE" || calls++) return null;
      for (const k of keys) a.held().delete(k);
      return new Response("bad gateway", { status: 502 });
    };
    const r = await a.run();
    expect([a.about(r), calls]).toEqual([[], 2]);
    expect(r.deleted).toContain(`bucket ${BUCKET}`);
  });

  it("an object that R2 does not delete keeps the bucket, with R2's reason", async () => {
    const a = account(objects(10));
    const locked = `rep/v1/snap/${at}/120-1/0.ndjson.gz`;
    a.cf.r2.refuse = (method, keys) => {
      if (method !== "DELETE") return null;
      for (const k of keys) if (k !== locked) a.held().delete(k);
      return new Response(JSON.stringify({ success: false, errors: [{ code: 10069, message: "locked" }], result: null }), { status: 200 });
    };
    expect(a.about(await a.run())).toEqual([`bucket ${BUCKET} was kept (The bucket you tried to delete (${BUCKET}) is not empty (account acc).; an object was not deleted: locked): run \`ember destroy --env prod --yes\` again`]);
    expect([...a.held()]).toEqual([locked]);
  });

  it("a list that cannot be read, or that does not end, is no empty list: nothing is deleted", async () => {
    const page = (info: object, result: unknown = [{ key: HEAD }]) => new Response(JSON.stringify({ success: true, errors: [], result, result_info: info }), { status: 200 });
    for (const [answer, why] of [
      [() => new Response(JSON.stringify({ success: false, errors: [{ code: 10003, message: "Access denied" }] }), { status: 403 }), "could not be listed: Access denied"],
      [() => page({}, null), "without the list it was asked for"],
      [() => page({ is_truncated: true }), "has no end that can be told"],
      [() => page({ is_truncated: true, cursor: "same" }), "has no end that can be told"],
      [() => page({ is_truncated: false }, [{ name: HEAD }]), "is not an object of the replicated tables"],
    ] as const) {
      const a = account(objects(5));
      a.cf.r2.refuse = (method) => (method === "GET" ? answer() : null);
      expect(a.about(await a.run())[0]).toContain(why);
      expect([a.bulk(), a.held().size]).toEqual([[], 5]);
    }
  });
});
