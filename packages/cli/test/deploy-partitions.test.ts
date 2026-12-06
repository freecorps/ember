// Issue #219 (slice 219a): `ember deploy` creates the actions queue (closing the "must exist" gap) and the partition
// queues `-act-<i>` / `-idx-<i>` with their consumers from ember.json `queues.partitions`, idempotently (a second
// deploy makes 0 Cloudflare writes to queues); a shrink keeps removed partitions consumed and deletes each one only
// once no live version binds it and the Queues API reports it empty; the account's queue limit is checked before
// creating; `ember destroy` deletes every partition. Against the fake Cloudflare account, counting requests.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { previewEnvName, projectFrom, queuePartitions, RESOURCE_SUFFIX_MAX, validateConfig, workerName, type EmberConfigFile, type Project } from "../src/config.ts";
import {
  ACTIONS_CONSUMER,
  buildMetadata,
  componentBindings,
  deploy,
  desiredPartitionQueues,
  ensurePartitionQueues,
  INDEXING_CONSUMER,
  parsePartitionQueue,
  partitionBinding,
  partitionQueueName,
  prunePartitionQueues,
  QueueLimitError,
  QUEUES_PER_ACCOUNT,
  wirePartitionQueues,
  type AiResources,
  type DeployOptions,
} from "../src/deploy/index.ts";
import { destroy } from "../src/destroy.ts";
import { fakeAccount } from "./fake-account.ts";
import { TMP } from "./helpers.ts";

const root = join(TMP, `deploy-partitions-${process.pid}`);
afterAll(() => rmSync(root, { recursive: true, force: true }));

let n = 0;
function repo(extra: Partial<EmberConfigFile> = {}): Project {
  const dir = join(root, `p${n++}`);
  mkdirSync(dir, { recursive: true });
  const config = validateConfig({ project: "chat", compatibilityDate: "2026-10-01", environments: { prod: {}, preview: {} }, ...extra });
  writeFileSync(join(dir, "ember.json"), JSON.stringify(config, null, 2));
  return projectFrom(dir, config);
}

const CODE = "export default { fetch() { return new Response('ok') } }";
const prebuilt: NonNullable<DeployOptions["prebuilt"]> = {
  build: { code: CODE, entry: "entry.mjs", outFile: "index.js", bytes: CODE.length, sha256: "f".repeat(64), auth: null },
  hasCrons: false,
  schemaVersion: "a".repeat(64),
};

type Fake = ReturnType<typeof fakeAccount>;
/** DO namespaces listed like the API: a redeploy is a version upload, as on a real account. */
const fake = () => fakeAccount({ namespaces: true });
const run = (cf: Fake, project: Project, extra: Partial<DeployOptions> = {}) => {
  const lines: string[] = [];
  return deploy(project, { env: "prod", token: "t", accountId: "acc", fetch: cf.fetchImpl, prebuilt, registry: false, log: (l) => lines.push(l), ...extra }).then((r) => ({ ...r, lines }));
};

const W = "ember-chat-prod";
/** Cloudflare writes to queues and their consumers since `from`. */
const queueWrites = (cf: Fake, from = 0) => cf.calls.slice(from).filter((c) => c.method !== "GET" && c.path.startsWith("/queues"));
const queueCalls = (cf: Fake, from = 0) => cf.calls.slice(from).filter((c) => c.path.startsWith("/queues"));
/** The bindings of the last upload (Script PUT or version). */
const lastUpload = (cf: Fake) => cf.calls.findLast((c) => c.metadata)!.metadata.bindings as Array<{ type: string; name: string; queue_name?: string; text?: string }>;
const queueBindingsOf = (cf: Fake) => lastUpload(cf).filter((b) => b.type === "queue").map((b) => `${b.name}=${b.queue_name}`);
const names = (cf: Fake) => [...cf.queues.keys()].sort();
const actions = (p: number) => ({ resources: { actions: true }, queues: { partitions: p } });

describe("ember.json queues.partitions", () => {
  it("validates it at the top level and per environment; the environment wins; previews inherit environments.preview", () => {
    const base = { project: "x", compatibilityDate: "2026-10-01", environments: { prod: {} } };
    expect(validateConfig({ ...base, queues: { partitions: 32 } }).queues).toEqual({ partitions: 32 });
    for (const queues of [{ partitions: 0 }, { partitions: 33 }, { partitions: 1.5 }, { partitions: "4" }, { count: 4 }, [], 4]) {
      expect(() => validateConfig({ ...base, queues }), JSON.stringify(queues)).toThrow(/"queues/);
    }
    expect(() => validateConfig({ ...base, environments: { prod: { queues: { partitions: 64 } } } })).toThrow(/environments\.prod\.queues\.partitions must be an integer from 1 to 32/);
    const p = repo({ queues: { partitions: 4 }, environments: { prod: { queues: { partitions: 2 } }, staging: {}, preview: { queues: { partitions: 8 } } } });
    expect([queuePartitions(p, "prod"), queuePartitions(p, "staging"), queuePartitions(p, "preview-feat-x")]).toEqual([2, 4, 8]);
    expect(queuePartitions(repo(), "prod")).toBe(1);
  });

  it("names and bindings: partition 0 is today's, i ≥ 1 short suffixes that keep RESOURCE_SUFFIX_MAX (and preview names) as they were", () => {
    expect(RESOURCE_SUFFIX_MAX).toBe("-indexing".length);
    expect([partitionQueueName("chat", "prod", "actions", 0), partitionQueueName("chat", "prod", "actions", 3), partitionQueueName("chat", "prod", "indexing", 31)]).toEqual([
      "ember-chat-prod-actions",
      "ember-chat-prod-act-3",
      "ember-chat-prod-idx-31",
    ]);
    expect([partitionBinding("actions", 0), partitionBinding("actions", 1), partitionBinding("indexing", 31)]).toEqual(["EMBER_ACTIONS", "EMBER_ACTIONS_1", "EMBER_INDEXING_31"]);
    for (const kind of ["actions", "indexing"] as const) expect(partitionQueueName("p", "e", kind, 31).length - "ember-p-e".length).toBeLessThanOrEqual(RESOURCE_SUFFIX_MAX);
    // The longest preview name still fits 63 characters with the longest partition suffix.
    const env = previewEnvName("chat", "feature/" + "x".repeat(80));
    expect(partitionQueueName("chat", env, "indexing", 31).length).toBeLessThanOrEqual(63);
  });

  it("parsePartitionQueue matches only this environment's partitions (never another env, project or component queue)", () => {
    expect(parsePartitionQueue("chat", "prod", "ember-chat-prod-act-3")).toEqual({ name: "ember-chat-prod-act-3", kind: "actions", index: 3 });
    expect(parsePartitionQueue("chat", "prod", "ember-chat-prod-idx-12")?.kind).toBe("indexing");
    for (const other of ["ember-chat-prod-actions", "ember-chat-prod-indexing", "ember-chat-prod2-act-1", "ember-chat-prod-act-act-1", "ember-chat-prod-act-0", "ember-chat-prod-act-01", "ember-chat-prod-act-1-files", "ember-chat-prod-act-x"]) {
      expect(parsePartitionQueue("chat", "prod", other), other).toBeNull();
    }
  });

  it("metadata: P = 1 binds exactly today's EMBER_ACTIONS and no var; P > 1 adds EMBER_ACTIONS_<i>, EMBER_INDEXING_<i> and EMBER_QUEUE_PARTITIONS", () => {
    const ai: AiResources = { vectorize: [], aiSearch: [], ai: false, queue: "ember-chat-prod-indexing" };
    const base = { project: "chat", env: "prod", compatibilityDate: "2026-10-01", provisionedClasses: [], resources: { actions: true }, aiIndexes: ai };
    const one = buildMetadata(base).metadata.bindings;
    expect(one.filter((b) => b.type === "queue")).toEqual([
      { type: "queue", name: "EMBER_ACTIONS", queue_name: "ember-chat-prod-actions" },
      { type: "queue", name: "EMBER_INDEXING", queue_name: "ember-chat-prod-indexing" },
    ]);
    expect(buildMetadata({ ...base, queuePartitions: 1 }).metadata).toEqual(buildMetadata(base).metadata);
    const three = buildMetadata({ ...base, queuePartitions: 3 }).metadata.bindings;
    expect(three.filter((b) => b.type === "queue").map((b) => `${b.name}=${(b as { queue_name: string }).queue_name}`)).toEqual([
      "EMBER_ACTIONS=ember-chat-prod-actions",
      "EMBER_INDEXING=ember-chat-prod-indexing",
      "EMBER_ACTIONS_1=ember-chat-prod-act-1",
      "EMBER_ACTIONS_2=ember-chat-prod-act-2",
      "EMBER_INDEXING_1=ember-chat-prod-idx-1",
      "EMBER_INDEXING_2=ember-chat-prod-idx-2",
    ]);
    expect(three).toContainEqual({ type: "plain_text", name: "EMBER_QUEUE_PARTITIONS", text: "3" });
    // No indexing queue (no external index): no indexing partitions.
    expect(buildMetadata({ ...base, aiIndexes: undefined as never, queuePartitions: 2 }).metadata.bindings.filter((b) => b.name.startsWith("EMBER_INDEXING"))).toEqual([]);
  });

  it("EMBER_QUEUE_PARTITIONS and the partition bindings are the deploy's: refused in ember.json vars and as component bindings", async () => {
    const p = repo({ environments: { prod: { vars: { EMBER_QUEUE_PARTITIONS: "4" } } } });
    await expect(run(fake(), p)).rejects.toThrow(/EMBER_QUEUE_PARTITIONS is set by ember deploy from "queues.partitions"/);
    for (const name of ["EMBER_ACTIONS_1", "EMBER_INDEXING_12", "EMBER_QUEUE_PARTITIONS"]) {
      expect(() => componentBindings({ x: { bindings: [{ type: "ratelimit", name, limit: 1, period: 60 }] } }, "chat", "prod")).toThrow(/reserved/);
    }
  });
});

describe("deploy: the actions queue at P = 1 (today's names, the one always-on change)", () => {
  it("without resources.actions (and no external index) the deploy makes no queue call at all, as before", async () => {
    const cf = fake();
    const r = await run(cf, repo());
    expect(queueCalls(cf)).toEqual([]);
    expect(r.queues).toBeUndefined();
    expect(r.plan.steps.some((s) => s.kind.startsWith("queue-partitions"))).toBe(false);
  });

  it("creates -actions before the upload and attaches the Worker as its consumer after it; a second deploy writes nothing", async () => {
    const cf = fake();
    const r = await run(cf, repo({ resources: { actions: true } }));
    const create = cf.calls.findIndex((c) => c.method === "POST" && c.path === "/queues");
    const upload = cf.calls.findIndex((c) => c.metadata);
    const consumer = cf.calls.findIndex((c) => c.method === "POST" && /^\/queues\/[^/]+\/consumers$/.test(c.path));
    expect(create).toBeGreaterThanOrEqual(0);
    expect(create).toBeLessThan(upload);
    expect(consumer).toBeGreaterThan(upload);
    expect(cf.calls[create]!.json).toEqual({ queue_name: "ember-chat-prod-actions" });
    expect(names(cf)).toEqual(["ember-chat-prod-actions"]);
    expect(cf.queues.get("ember-chat-prod-actions")!.consumers).toEqual([{ consumer_id: "c-ember-chat-prod-actions", script: W, settings: ACTIONS_CONSUMER }]);
    expect(ACTIONS_CONSUMER.max_concurrency).toBe(250);
    // Exactly today's bindings: EMBER_ACTIONS, no partition binding, no EMBER_QUEUE_PARTITIONS.
    expect(queueBindingsOf(cf)).toEqual(["EMBER_ACTIONS=ember-chat-prod-actions"]);
    expect(lastUpload(cf).some((b) => b.name === "EMBER_QUEUE_PARTITIONS")).toBe(false);
    expect(r.queues).toEqual({ partitions: 1, created: ["ember-chat-prod-actions"], consumers: ["ember-chat-prod-actions"], deleted: [], kept: [] });

    const from = cf.calls.length;
    const again = await run(cf, repo({ resources: { actions: true } }));
    expect(queueWrites(cf, from)).toEqual([]);
    expect(again.queues).toEqual({ partitions: 1, created: [], consumers: [], deleted: [], kept: [] });
  });

  it("adopts an -actions queue made by hand, and the consumer it already has (settings untouched)", async () => {
    const cf = fake();
    cf.queues.set("ember-chat-prod-actions", { id: "q-hand", consumers: [{ consumer_id: "c-hand", script: W, settings: { batch_size: 7 } }], backlog: 3 });
    await run(cf, repo({ resources: { actions: true } }));
    expect(queueWrites(cf)).toEqual([]);
    expect(cf.queues.get("ember-chat-prod-actions")).toEqual({ id: "q-hand", consumers: [{ consumer_id: "c-hand", script: W, settings: { batch_size: 7 } }], backlog: 3 });
    expect(queueBindingsOf(cf)).toEqual(["EMBER_ACTIONS=ember-chat-prod-actions"]);
  });

  it("an -actions queue made by hand without a consumer gets only the consumer", async () => {
    const cf = fake();
    cf.queues.set("ember-chat-prod-actions", { id: "q-hand", consumers: [], backlog: 0 });
    await run(cf, repo({ resources: { actions: true } }));
    expect(queueWrites(cf).map((c) => `${c.method} ${c.path}`)).toEqual(["POST /queues/q-hand/consumers"]);
  });

  it("an -actions queue another Worker consumes is left alone, with a warning", async () => {
    const cf = fake();
    cf.queues.set("ember-chat-prod-actions", { id: "q-hand", consumers: [{ consumer_id: "c-x", script: "someone-else" }], backlog: 0 });
    const r = await run(cf, repo({ resources: { actions: true } }));
    expect(queueWrites(cf)).toEqual([]);
    expect(r.lines.join("\n")).toContain("queue ember-chat-prod-actions is consumed by someone-else");
  });
});

describe("deploy: P > 1", () => {
  it("creates -actions and -act-<i> with consumers, binds EMBER_ACTIONS_<i> and EMBER_QUEUE_PARTITIONS; a second deploy makes 0 queue writes", async () => {
    const cf = fake();
    const p = repo(actions(4));
    const r = await run(cf, p);
    expect(names(cf)).toEqual(["ember-chat-prod-act-1", "ember-chat-prod-act-2", "ember-chat-prod-act-3", "ember-chat-prod-actions"]);
    for (const q of cf.queues.values()) expect(q.consumers).toEqual([expect.objectContaining({ script: W, settings: ACTIONS_CONSUMER })]);
    expect(queueBindingsOf(cf)).toEqual(["EMBER_ACTIONS=ember-chat-prod-actions", "EMBER_ACTIONS_1=ember-chat-prod-act-1", "EMBER_ACTIONS_2=ember-chat-prod-act-2", "EMBER_ACTIONS_3=ember-chat-prod-act-3"]);
    expect(lastUpload(cf)).toContainEqual({ type: "plain_text", name: "EMBER_QUEUE_PARTITIONS", text: "4" });
    expect(r.queues?.created).toHaveLength(4);

    const from = cf.calls.length;
    await run(cf, p);
    expect(queueWrites(cf, from)).toEqual([]);
  });

  it("shrink 4 → 2: removed partitions keep queue and consumer and lose their bindings; a later deploy deletes only the empty ones; growing back reuses queues", async () => {
    const cf = fake();
    // Another environment's partition and an unrelated queue: never touched.
    cf.queues.set("ember-chat-prod2-act-3", { id: "q-other-env", consumers: [{ consumer_id: "c-o", script: "ember-chat-prod2" }], backlog: 0 });
    cf.queues.set("ember-chatx-prod-act-2", { id: "q-other-project", consumers: [], backlog: 0 });
    await run(cf, repo(actions(4)));

    // The deploy that shrinks: bindings go, queues and consumers stay (the previous version still sends to them).
    let from = cf.calls.length;
    const shrink = await run(cf, repo(actions(2)));
    expect(queueBindingsOf(cf)).toEqual(["EMBER_ACTIONS=ember-chat-prod-actions", "EMBER_ACTIONS_1=ember-chat-prod-act-1"]);
    expect(lastUpload(cf)).toContainEqual({ type: "plain_text", name: "EMBER_QUEUE_PARTITIONS", text: "2" });
    expect(queueWrites(cf, from)).toEqual([]);
    expect(shrink.queues?.deleted).toEqual([]);
    expect(shrink.queues?.kept.map((k) => k.queue)).toEqual(["ember-chat-prod-act-2", "ember-chat-prod-act-3"]);
    expect(shrink.queues?.kept[0]!.reason).toMatch(/previous version still sent to it/);
    expect(cf.queues.get("ember-chat-prod-act-3")!.consumers).toHaveLength(1);

    // A later deploy: act-2 is empty (deleted, consumer detached first), act-3 still has messages (kept, reported).
    cf.queues.get("ember-chat-prod-act-3")!.backlog = 5;
    from = cf.calls.length;
    const later = await run(cf, repo(actions(2)));
    expect(later.queues?.deleted).toEqual(["ember-chat-prod-act-2"]);
    expect(later.queues?.kept).toEqual([{ queue: "ember-chat-prod-act-3", reason: "not empty (5 messages): still draining" }]);
    expect(later.lines.join("\n")).toContain("queue ember-chat-prod-act-3 kept: not empty (5 messages)");
    expect(queueWrites(cf, from).map((c) => c.method)).toEqual(["DELETE", "DELETE"]);
    expect(queueWrites(cf, from)[0]!.path).toMatch(/^\/queues\/[^/]+\/consumers\/c-ember-chat-prod-act-2$/);
    expect(names(cf)).toEqual(["ember-chat-prod-act-1", "ember-chat-prod-act-3", "ember-chat-prod-actions", "ember-chat-prod2-act-3", "ember-chatx-prod-act-2"]);
    expect(cf.queues.get("ember-chat-prod2-act-3")!.consumers).toHaveLength(1);

    // Grow back 2 → 4: act-1 and act-3 are reused (act-3 keeps its consumer), only act-2 is created.
    from = cf.calls.length;
    const grow = await run(cf, repo(actions(4)));
    expect(grow.queues?.created).toEqual(["ember-chat-prod-act-2"]);
    expect(grow.queues?.consumers).toEqual(["ember-chat-prod-act-2"]);
    expect(queueWrites(cf, from).map((c) => `${c.method} ${c.path.replace(/q-\d+/, "q")}`)).toEqual(["POST /queues", "POST /queues/q/consumers"]);
    expect(queueBindingsOf(cf)).toHaveLength(4);

    // Drained: shrinking to 1 removes act-1..3 and EMBER_QUEUE_PARTITIONS; the next deploy deletes them.
    cf.queues.get("ember-chat-prod-act-3")!.backlog = 0;
    await run(cf, repo({ resources: { actions: true } }));
    expect(queueBindingsOf(cf)).toEqual(["EMBER_ACTIONS=ember-chat-prod-actions"]);
    expect(lastUpload(cf).some((b) => b.name === "EMBER_QUEUE_PARTITIONS")).toBe(false);
    const done = await run(cf, repo({ resources: { actions: true } }));
    expect(done.queues?.deleted).toEqual(["ember-chat-prod-act-1", "ember-chat-prod-act-2", "ember-chat-prod-act-3"]);
    expect(names(cf)).toEqual(["ember-chat-prod-actions", "ember-chat-prod2-act-3", "ember-chatx-prod-act-2"]);
    // Converged: nothing left to do.
    from = cf.calls.length;
    await run(cf, repo({ resources: { actions: true } }));
    expect(queueWrites(cf, from)).toEqual([]);
  });

  it("a gradual deploy deletes no removed partition (an older version may still send to it)", async () => {
    const cf = fake();
    await run(cf, repo(actions(3)));
    await run(cf, repo(actions(2)));
    const r = await run(cf, repo(actions(2)), { gradual: 50 });
    expect(r.queues?.deleted).toEqual([]);
    expect(r.queues?.kept).toEqual([{ queue: "ember-chat-prod-act-2", reason: "gradual deployment: an older version may still send to it" }]);
    expect(cf.queues.has("ember-chat-prod-act-2")).toBe(true);
  });

  it("refuses above the account's queue limit, before creating anything or uploading", async () => {
    const cf = fake();
    cf.queueState.extra = QUEUES_PER_ACCOUNT - 3; // the account's other queues: 3 left, P = 4 needs 4
    const err = await run(cf, repo(actions(4))).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(QueueLimitError);
    expect((err as Error).message).toMatch(/needs 4 new queues .* the account already has 9997 of 10000 queues/);
    expect(queueWrites(cf)).toEqual([]);
    expect(cf.calls.some((c) => c.metadata)).toBe(false);
    // Exactly at the limit is fine.
    cf.queueState.extra = QUEUES_PER_ACCOUNT - 4;
    await run(cf, repo(actions(4)));
    expect(cf.queues.size).toBe(4);
  });

  it("indexing partitions: -idx-<i> with the indexing queue's consumer settings (the -indexing queue stays deploy/ai.ts's)", async () => {
    const cf = fake();
    const spec = { partitions: 3, actions: false, indexing: true };
    expect(desiredPartitionQueues("chat", "prod", spec).map((q) => q.name)).toEqual(["ember-chat-prod-idx-1", "ember-chat-prod-idx-2"]);
    const state = await ensurePartitionQueues(cf.client, "chat", "prod", spec, async () => null, () => {});
    expect(await wirePartitionQueues(cf.client, W, state, () => {})).toEqual(["ember-chat-prod-idx-1", "ember-chat-prod-idx-2"]);
    expect(INDEXING_CONSUMER).toEqual({ batch_size: 10, max_retries: 10, max_wait_time_ms: 500, max_concurrency: 250 });
    for (const q of cf.queues.values()) expect(q.consumers[0]!.settings).toEqual(INDEXING_CONSUMER);
    // The external indexes leave the schema: the partitions are removed, and deleted once unbound and empty.
    const gone = await ensurePartitionQueues(cf.client, "chat", "prod", { partitions: 3, actions: false, indexing: false }, async () => new Set(), () => {});
    expect(gone.removed.map((q) => q.name)).toEqual(["ember-chat-prod-idx-1", "ember-chat-prod-idx-2"]);
    expect((await prunePartitionQueues(cf.client, W, gone, false, () => {})).deleted).toEqual(["ember-chat-prod-idx-1", "ember-chat-prod-idx-2"]);
    expect(cf.queues.size).toBe(0);
  });

  it("an unreadable backlog keeps the partition", async () => {
    const cf = fake();
    const state = await ensurePartitionQueues(cf.client, "chat", "prod", { partitions: 2, actions: true, indexing: false }, async () => null, () => {});
    const removed = { ...state, desired: [], removed: state.desired.filter((q) => q.index > 0), stillBound: new Set<string>() };
    const failing = { ...cf.client, request: async (m: string, p: string, b?: unknown) => (p.endsWith("/metrics") ? { status: 403, success: false, result: null, errors: [{ code: 10000, message: "no" }] } : cf.client.request(m, p, b)), call: cf.client.call.bind(cf.client) } as typeof cf.client;
    const r = await prunePartitionQueues(failing, W, removed, false, () => {});
    expect(r).toEqual({ deleted: [], kept: [{ queue: "ember-chat-prod-act-1", reason: "its backlog could not be read (403)" }] });
  });

  it("a dry run lists the queue steps and makes no call", async () => {
    const cf = fake();
    const r = await run(cf, repo(actions(3)), { dryRun: true, token: undefined as never });
    expect(r.plan.steps.find((s) => s.kind === "queue-partitions")).toEqual({ kind: "queue-partitions", partitions: 3, queues: ["ember-chat-prod-actions", "ember-chat-prod-act-1", "ember-chat-prod-act-2"] });
    expect(r.lines.join("\n")).toContain("ensure job queues (partitions 3): ember-chat-prod-actions, ember-chat-prod-act-1, ember-chat-prod-act-2");
    expect(queueCalls(cf)).toEqual([]);
  });
});

describe("ember destroy", () => {
  it("detaches the Worker from and deletes -actions and every partition of the environment, nothing of another", async () => {
    const cf = fake();
    cf.queues.set("ember-chat-prod2-act-1", { id: "q-other-env", consumers: [{ consumer_id: "c-o", script: "ember-chat-prod2" }], backlog: 0 });
    await run(cf, repo(actions(4)));
    // A partition a shrink left behind (still consumed, not in the config any more).
    await run(cf, repo(actions(3)));
    const r = await destroy(repo(actions(3)), { env: "prod", yes: true, token: "t", accountId: "acc", fetch: cf.fetchImpl, log: () => {} });
    expect(r.deleted).toEqual(expect.arrayContaining([`worker ${workerName("chat", "prod")}`, "queue ember-chat-prod-actions", "queue ember-chat-prod-act-1", "queue ember-chat-prod-act-2", "queue ember-chat-prod-act-3"]));
    expect(names(cf)).toEqual(["ember-chat-prod2-act-1"]);
    expect(cf.queues.get("ember-chat-prod2-act-1")!.consumers).toHaveLength(1);
  });
});
