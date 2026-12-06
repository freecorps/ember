// Issue #219 (slice 219a): `ember deploy` creates the actions queue (closing the "must exist" gap) and the partition
// queues `-act-<i>` / `-idx-<i>` with their consumers from ember.json `queues.partitions`, idempotently (a second
// deploy makes 0 Cloudflare writes to queues); a shrink keeps removed partitions consumed and deletes each one only
// once no version the active deployment serves binds it, the deployment that stopped binding it went live an hour
// before (Cloudflare's clock) and the Queues API reports it empty; the account's queue limit is checked before
// creating; `ember destroy` deletes every partition. Against the fake Cloudflare account (with versions and
// deployments as the API keeps them), counting requests. "Review round 1" (PR #272, C1–C14) and "Review round 2"
// (H1–H8) tests are marked with their decision.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { previewEnvName, projectFrom, queuePartitions, RESOURCE_SUFFIX_MAX, validateConfig, workerName, type EmberConfigFile, type Project } from "../src/config.ts";
import {
  ACTIONS_CONSUMER,
  PARTITION_DELETE_GRACE_MS,
  PartitionOwnershipError,
  scanPartitionQueues,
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
import { queueBindings } from "../src/deploy/queues.ts";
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
/** DO namespaces listed like the API: a redeploy is a version upload, as on a real account; versions and deployments kept. */
const fake = () => fakeAccount({ namespaces: true, versions: true });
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
const HOUR = 60 * 60_000;
/** Past the delete gate: the active deployment is an hour (and a minute) old. */
const later = (cf: Fake) => cf.ageDeployments(W, HOUR + 60_000);
/** A deployment gate (unit tests of prune): the live deployment is this deploy's, and every partition unbound for `age`. */
const gateAt = (age: number | undefined) => async () => ({ live: true as const, unboundFor: async () => age });
const failing = (status: number, message: string) => new Response(JSON.stringify({ success: false, errors: [{ code: 10000, message }], result: null }), { status });
const answer = (result: unknown) => new Response(JSON.stringify({ success: true, errors: [], result }), { status: 200 });
const drainingVar = (cf: Fake) => lastUpload(cf).find((b) => b.name === "EMBER_QUEUE_DRAINING")?.text;
const opts = (log: (l: string) => void = () => {}) => ({ worker: W, liveQueues: async () => null, log });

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
    // C12: the index is one the CLI creates, 1..31 (QUEUE_PARTITIONS_MAX is 32): a hand-made -act-40 is not ours.
    expect(parsePartitionQueue("chat", "prod", "ember-chat-prod-act-31")?.index).toBe(31);
    for (const other of ["ember-chat-prod-actions", "ember-chat-prod-indexing", "ember-chat-prod2-act-1", "ember-chat-prod-act-act-1", "ember-chat-prod-act-0", "ember-chat-prod-act-01", "ember-chat-prod-act-1-files", "ember-chat-prod-act-x", "ember-chat-prod-act-32", "ember-chat-prod-act-40", "ember-chat-prod-idx-99"]) {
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
    for (const name of ["EMBER_ACTIONS_1", "EMBER_INDEXING_12", "EMBER_QUEUE_PARTITIONS", "EMBER_QUEUE_DRAINING"]) {
      expect(() => componentBindings({ x: { bindings: [{ type: "ratelimit", name, limit: 1, period: 60 }] } }, "chat", "prod")).toThrow(/reserved/);
    }
  });

  it("C8: EMBER_ACTIONS_<i> / EMBER_INDEXING_<i> / EMBER_QUEUE_DRAINING are refused in ember.json vars (before any Cloudflare call) and as component queue bindings", async () => {
    for (const name of ["EMBER_ACTIONS_1", "EMBER_INDEXING_3", "EMBER_QUEUE_DRAINING"]) {
      const cf = fake();
      await expect(run(cf, repo({ environments: { prod: { vars: { [name]: "x" } } } }))).rejects.toThrow(new RegExp(`ember.json vars: ${name} is a name ember deploy reserves for the queue partitions`));
      expect(cf.calls).toEqual([]);
    }
    for (const binding of ["EMBER_ACTIONS_2", "EMBER_INDEXING_31", "EMBER_QUEUE_PARTITIONS"]) {
      expect(() => queueBindings([{ queue: "ember-chat-prod-jobs", binding, component: "jobs" }]), binding).toThrow(new RegExp(`Component jobs: the binding name ${binding} is reserved`));
    }
    expect(queueBindings([{ queue: "ember-chat-prod-jobs", binding: "EMBER_ACTIONS_X", component: "jobs" }])).toHaveLength(1);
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
    // C13: explicit `max_concurrency: null`, the API's documented opt-in to the platform's maximum (not pinned to 250).
    expect(ACTIONS_CONSUMER).toEqual({ batch_size: 10, max_retries: 3, max_wait_time_ms: 1000, max_concurrency: null });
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

  it("C10: attaching to an existing consumer-less queue logs the retained backlog it now delivers (one metrics read)", async () => {
    const cf = fake();
    cf.queues.set("ember-chat-prod-actions", { id: "q-hand", consumers: [], backlog: 7 });
    const r = await run(cf, repo({ resources: { actions: true } }));
    expect(r.lines.join("\n")).toContain(`queues: ember-chat-prod-actions existed without a consumer; ${W} now consumes it and receives the 7 messages it retained`);
    expect(queueCalls(cf).filter((c) => c.path.endsWith("/metrics")).map((c) => c.path)).toEqual(["/queues/q-hand/metrics"]);
    // A queue this deploy just created is empty: no metrics read.
    const fresh = fake();
    await run(fresh, repo({ resources: { actions: true } }));
    expect(queueCalls(fresh).some((c) => c.path.endsWith("/metrics"))).toBe(false);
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
    expect(shrink.queues?.kept[0]!.reason).toMatch(/a live version still sends to it/);
    expect(cf.queues.get("ember-chat-prod-act-3")!.consumers).toHaveLength(1);
    // The removed partitions still there are named in the version's EMBER_QUEUE_DRAINING.
    expect(drainingVar(cf)).toBe("act-2,act-3");

    // A later deploy (an hour after the shrink): act-2 is empty (deleted, consumer detached first), act-3 still has
    // messages (kept, reported).
    cf.queues.get("ember-chat-prod-act-3")!.backlog = 5;
    later(cf);
    from = cf.calls.length;
    const laterRun = await run(cf, repo(actions(2)));
    expect(laterRun.queues?.deleted).toEqual(["ember-chat-prod-act-2"]);
    expect(laterRun.queues?.kept).toEqual([{ queue: "ember-chat-prod-act-3", reason: "not empty (5 messages): still draining" }]);
    expect(laterRun.lines.join("\n")).toContain("queue ember-chat-prod-act-3 kept: not empty (5 messages)");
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

    expect(drainingVar(cf)).toBeUndefined();

    // Drained: shrinking to 1 removes act-1..3 and EMBER_QUEUE_PARTITIONS; the next deploy (an hour later) deletes them.
    cf.queues.get("ember-chat-prod-act-3")!.backlog = 0;
    await run(cf, repo({ resources: { actions: true } }));
    expect(queueBindingsOf(cf)).toEqual(["EMBER_ACTIONS=ember-chat-prod-actions"]);
    expect(lastUpload(cf).some((b) => b.name === "EMBER_QUEUE_PARTITIONS")).toBe(false);
    later(cf);
    const done = await run(cf, repo({ resources: { actions: true } }));
    expect(done.queues?.deleted).toEqual(["ember-chat-prod-act-1", "ember-chat-prod-act-2", "ember-chat-prod-act-3"]);
    expect(names(cf)).toEqual(["ember-chat-prod-actions", "ember-chat-prod2-act-3", "ember-chatx-prod-act-2"]);
    // Converged: nothing left to do, and no EMBER_QUEUE_DRAINING any more.
    from = cf.calls.length;
    await run(cf, repo({ resources: { actions: true } }));
    expect(queueWrites(cf, from)).toEqual([]);
    expect(drainingVar(cf)).toBeUndefined();
  });

  it("C1: a removed partition the version still serving traffic binds is kept, even when the latest upload does not bind it (failed deployment)", async () => {
    const cf = fake();
    await run(cf, repo(actions(4)));
    const v1 = cf.deployments.get(W)!.versions[0]!.version_id;
    // Shrink to 2: the version (v2) uploads, its deployment fails: v1 still serves 100% and sends to act-2 / act-3.
    cf.failDeployments = 1;
    await expect(run(cf, repo(actions(2)))).rejects.toThrow(/deployment failed/);
    expect(cf.deployments.get(W)!.versions).toEqual([{ version_id: v1, percentage: 100 }]);
    // The Worker's settings (the latest upload) no longer bind them; the live version does.
    expect(lastUpload(cf).some((b) => b.queue_name === "ember-chat-prod-act-2")).toBe(false);
    later(cf);
    const rerun = await run(cf, repo(actions(2)));
    expect(rerun.queues?.deleted).toEqual([]);
    expect(rerun.queues?.kept).toEqual([
      { queue: "ember-chat-prod-act-2", reason: "a live version still sends to it; a later deploy deletes it once unbound and empty" },
      { queue: "ember-chat-prod-act-3", reason: "a live version still sends to it; a later deploy deletes it once unbound and empty" },
    ]);
    expect(names(cf)).toContain("ember-chat-prod-act-3");
    // The bindings were read from the live version, not from the settings.
    expect(cf.calls.some((c) => c.method === "GET" && c.path === `/workers/scripts/${W}/versions/${v1}`)).toBe(true);
    // Once the shrink is live (and an hour old), they go.
    later(cf);
    expect((await run(cf, repo(actions(2)))).queues?.deleted).toEqual(["ember-chat-prod-act-2", "ember-chat-prod-act-3"]);
  });

  it("C1: an unreadable live version keeps every removed partition", async () => {
    const cf = fake();
    await run(cf, repo(actions(3)));
    await run(cf, repo(actions(2)));
    later(cf);
    const live = cf.deployments.get(W)!.versions[0]!.version_id;
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) =>
      String(input).endsWith(`/versions/${live}`) ? new Response(JSON.stringify({ success: false, errors: [{ code: 10000, message: "Authentication error" }], result: null }), { status: 403 }) : cf.fetchImpl(input, init)) as typeof fetch;
    const r = await run(cf, repo(actions(2)), { fetch: fetchImpl });
    expect(r.queues?.kept.map((k) => k.queue)).toEqual(["ember-chat-prod-act-2"]);
    expect(r.queues?.kept[0]!.reason).toMatch(/a live version still sends to it/);
  });

  it("C1/M1: a non-gradual deploy that replaces a split deployment deletes nothing (the split is the reason)", async () => {
    const cf = fake();
    await run(cf, repo(actions(3)));
    await run(cf, repo(actions(2)), { gradual: 50 });
    expect(cf.deployments.get(W)!.versions).toHaveLength(2);
    later(cf);
    const r = await run(cf, repo(actions(2)));
    expect(r.queues?.kept).toEqual([{ queue: "ember-chat-prod-act-2", reason: "gradual deployment: an older version may still send to it" }]);
    expect(cf.queues.has("ember-chat-prod-act-2")).toBe(true);
    // That deploy went out at 100%: an hour later, act-2 is unbound by every live version and goes.
    later(cf);
    expect((await run(cf, repo(actions(2)))).queues?.deleted).toEqual(["ember-chat-prod-act-2"]);
  });

  it("C2: a removed partition is deleted only once the live deployment is an hour old (Durable Objects may run older code)", async () => {
    const cf = fake();
    await run(cf, repo(actions(3)));
    await run(cf, repo(actions(2)));
    // Back to back: unbound and empty, but too soon after the shrink.
    const soon = await run(cf, repo(actions(2)));
    expect(soon.queues?.deleted).toEqual([]);
    expect(soon.queues?.kept).toEqual([{ queue: "ember-chat-prod-act-2", reason: "too soon after the shrink (the deployment that stopped binding it went live 0 min before this deploy's, by Cloudflare's clock; it is deleted once that is 60 min)" }]);
    expect(cf.queues.has("ember-chat-prod-act-2")).toBe(true);
    expect(PARTITION_DELETE_GRACE_MS).toBe(HOUR);
    // 59 minutes later: still kept.
    cf.ageDeployments(W, 59 * 60_000);
    expect((await run(cf, repo(actions(2)))).queues?.kept[0]!.reason).toMatch(/too soon after the shrink/);
    cf.ageDeployments(W, HOUR);
    expect((await run(cf, repo(actions(2)))).queues?.deleted).toEqual(["ember-chat-prod-act-2"]);
  });

  it("C2: an unknown deployment age keeps the partition", async () => {
    const cf = fake();
    await run(cf, repo(actions(2)));
    const state = await ensurePartitionQueues(cf.client, "chat", "prod", { partitions: 1, actions: true, indexing: false }, opts());
    expect(state.removed.map((q) => q.name)).toEqual(["ember-chat-prod-act-1"]);
    const r = await prunePartitionQueues(cf.client, W, state, { gradual: false, gate: gateAt(undefined) }, () => {});
    expect(r).toEqual({ deleted: [], kept: [{ queue: "ember-chat-prod-act-1", reason: "the age of the deployment that stopped binding it is unknown (no created_on); it is deleted once that deployment went live 60 min before a deploy" }] });
  });

  it("C4: an environment that stops managing queues still drains and deletes its partitions (live bindings, then EMBER_QUEUE_DRAINING)", async () => {
    const cf = fake();
    await run(cf, repo(actions(4)));
    // P 4 → 1 and resources.actions off: nothing in ember.json asks for queues any more.
    const off = await run(cf, repo());
    expect(off.queues?.deleted).toEqual([]);
    expect(off.queues?.kept.map((k) => k.queue)).toEqual(["ember-chat-prod-act-1", "ember-chat-prod-act-2", "ember-chat-prod-act-3"]);
    expect(off.lines.join("\n")).toContain("binds queue partitions (or removed ones still drain)");
    expect(drainingVar(cf)).toBe("act-1,act-2,act-3");
    expect(queueBindingsOf(cf)).toEqual([]);
    // The live version binds no partition now, only EMBER_QUEUE_DRAINING: an hour later the next deploy deletes them.
    later(cf);
    const next = await run(cf, repo());
    expect(next.queues?.deleted).toEqual(["ember-chat-prod-act-1", "ember-chat-prod-act-2", "ember-chat-prod-act-3"]);
    expect(names(cf)).toEqual(["ember-chat-prod-actions"]);
    expect(drainingVar(cf)).toBe("act-1,act-2,act-3");
    // Converged: the live version has no marker left after one more deploy, then no queue call at all.
    await run(cf, repo());
    expect(drainingVar(cf)).toBeUndefined();
    const from = cf.calls.length;
    const quiet = await run(cf, repo());
    expect(queueCalls(cf, from)).toEqual([]);
    expect(quiet.queues).toBeUndefined();
  });

  it("C5: a consumer create that loses to a concurrent deploy of the same Worker is adopted, not fatal", async () => {
    const cf = fake();
    cf.queueState.race.add("ember-chat-prod-act-1");
    const r = await run(cf, repo(actions(2)));
    expect(r.queues?.consumers).toEqual(["ember-chat-prod-actions"]);
    expect(r.lines.join("\n")).toContain(`queues: ${W} already consumes ember-chat-prod-act-1 (attached concurrently)`);
    expect(cf.queues.get("ember-chat-prod-act-1")!.consumers.map((c) => c.script)).toEqual([W]);
    // Another script winning the race is still an error.
    const other = fake();
    other.queueState.race.add("ember-chat-prod-act-1");
    const orig = other.fetchImpl;
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      if (init?.method === "POST" && /\/queues\/[^/]+\/consumers$/.test(String(input)) && init.body && JSON.parse(String(init.body)).script_name === W && String(input).includes(other.queues.get("ember-chat-prod-act-1")?.id ?? "-")) {
        other.queueState.race.delete("ember-chat-prod-act-1");
        other.queues.get("ember-chat-prod-act-1")!.consumers.push({ consumer_id: "c-x", script: "someone-else" });
      }
      return orig(input, init);
    }) as typeof fetch;
    await expect(run(other, repo(actions(2)), { fetch: fetchImpl })).rejects.toThrow(/queue already has a consumer/);
  });

  it("C7: a desired -act-<i> / -idx-<i> another consumer reads refuses the deploy, before any queue is created or the Worker uploaded", async () => {
    for (const consumer of [{ consumer_id: "c-x", script: "someone-else" }, { consumer_id: "c-p", type: "http_pull" }]) {
      const cf = fake();
      cf.queues.set("ember-chat-prod-act-2", { id: "q-taken", consumers: [consumer], backlog: 0 });
      const err = await run(cf, repo(actions(3))).catch((e: unknown) => e);
      expect(cf.calls.some((c) => c.metadata)).toBe(false);
      expect(err).toBeInstanceOf(PartitionOwnershipError);
      expect((err as Error).message).toMatch(new RegExp(`queue ember-chat-prod-act-2 is consumed by ${consumer.script ?? "an http_pull consumer"}, not ${W}\\. ember deploy owns the partition queue names`));
      expect((err as Error).message).toContain("No queue was created and the Worker was not uploaded.");
      expect(queueWrites(cf)).toEqual([]);
      expect(cf.calls.some((c) => c.metadata)).toBe(false);
    }
  });

  it("C11/M4: prune keeps a removed partition another consumer reads (a script, or an http_pull consumer), and deletes no consumer of it", async () => {
    for (const foreign of [{ consumer_id: "c-x", script: "someone-else" }, { consumer_id: "c-p", type: "http_pull" }]) {
      const cf = fake();
      await run(cf, repo(actions(3)));
      await run(cf, repo(actions(2)));
      // The Worker was detached by hand and another consumer took over.
      cf.queues.get("ember-chat-prod-act-2")!.consumers = [foreign];
      later(cf);
      const from = cf.calls.length;
      const r = await run(cf, repo(actions(2)));
      expect(r.queues?.kept).toEqual([{ queue: "ember-chat-prod-act-2", reason: `consumed by ${foreign.script ?? "an http_pull consumer"}, not ${W}` }]);
      expect(queueWrites(cf, from)).toEqual([]);
      expect(cf.queues.get("ember-chat-prod-act-2")!.consumers).toEqual([foreign]);
    }
  });

  it("a gradual deploy deletes no removed partition (an older version may still send to it)", async () => {
    const cf = fake();
    await run(cf, repo(actions(3)));
    await run(cf, repo(actions(2)));
    later(cf);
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
    expect((err as Error).message).toContain("No queue was created and the Worker was not uploaded.");
    // Exactly at the limit is fine.
    cf.queueState.extra = QUEUES_PER_ACCOUNT - 4;
    await run(cf, repo(actions(4)));
    expect(cf.queues.size).toBe(4);
  });

  it("C3: a usage at or above 10,000 means the limit was raised: a warning, and Cloudflare's create decides (P = 1 never says \"lower partitions\")", async () => {
    for (const p of [repo({ resources: { actions: true } }), repo(actions(3))]) {
      const cf = fake();
      cf.queueState.extra = QUEUES_PER_ACCOUNT;
      const r = await run(cf, p);
      expect(r.lines.join("\n")).toContain(`warning: the account lists ${QUEUES_PER_ACCOUNT} queues, at or above Cloudflare's default limit of ${QUEUES_PER_ACCOUNT}: its limit was evidently raised`);
      expect(r.lines.join("\n")).not.toMatch(/Lower "queues.partitions"/);
      expect(r.queues?.created.length).toBeGreaterThan(0);
    }
  });

  it("C3/M2: the queue list is paged at 500 (the documented maximum) and follows total_pages: a partition past the first page is found", async () => {
    const cf = fake();
    await run(cf, repo(actions(3)));
    await run(cf, repo(actions(2)));
    // 600 other queues, listed before this env's (the fake lists in insertion order): act-2 sits on page 2.
    const act2 = cf.queues.get("ember-chat-prod-act-2")!;
    cf.queues.delete("ember-chat-prod-act-2");
    for (let i = 0; i < 600; i++) cf.queues.set(`other-${i}`, { id: `q-o${i}`, consumers: [], backlog: 0 });
    cf.queues.set("ember-chat-prod-act-2", act2);
    later(cf);
    const from = cf.calls.length;
    const r = await run(cf, repo(actions(2)));
    expect(r.queues?.deleted).toEqual(["ember-chat-prod-act-2"]);
    expect(cf.calls.slice(from).filter((c) => c.method === "GET" && c.path.startsWith("/queues?")).map((c) => c.path)).toEqual(["/queues?page=1&per_page=500", "/queues?page=2&per_page=500"]);
  });

  it("C3: a create conflict (made concurrently) looks the queue up by name before listing everything again", async () => {
    const cf = fake();
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      if (init?.method === "POST" && new URL(String(input)).pathname.endsWith("/queues") && JSON.parse(String(init.body)).queue_name === "ember-chat-prod-act-1") {
        cf.queues.set("ember-chat-prod-act-1", { id: "q-concurrent", consumers: [], backlog: 0 });
      }
      return cf.fetchImpl(input, init);
    }) as typeof fetch;
    const r = await run(cf, repo(actions(2)), { fetch: fetchImpl });
    expect(r.queues?.created).toEqual(["ember-chat-prod-actions"]);
    const conflict = cf.calls.findIndex((c) => c.method === "POST" && c.json?.queue_name === "ember-chat-prod-act-1");
    const after = cf.calls.slice(conflict + 1).filter((c) => c.method === "GET" && c.path.startsWith("/queues?"));
    expect(after.map((c) => c.path)).toEqual(["/queues?name=ember-chat-prod-act-1&per_page=100"]);
    expect(cf.queues.get("ember-chat-prod-act-1")!.consumers.map((c) => c.script)).toEqual([W]);
  });

  it("indexing partitions: -idx-<i> with the indexing queue's consumer settings (the -indexing queue stays deploy/ai.ts's)", async () => {
    const cf = fake();
    const spec = { partitions: 3, actions: false, indexing: true };
    expect(desiredPartitionQueues("chat", "prod", spec).map((q) => q.name)).toEqual(["ember-chat-prod-idx-1", "ember-chat-prod-idx-2"]);
    const state = await ensurePartitionQueues(cf.client, "chat", "prod", spec, opts());
    expect(await wirePartitionQueues(cf.client, W, state, () => {})).toEqual(["ember-chat-prod-idx-1", "ember-chat-prod-idx-2"]);
    expect(INDEXING_CONSUMER).toEqual({ batch_size: 10, max_retries: 10, max_wait_time_ms: 500, max_concurrency: null });
    for (const q of cf.queues.values()) expect(q.consumers[0]!.settings).toEqual(INDEXING_CONSUMER);
    // The external indexes leave the schema: the partitions are removed, and deleted once unbound and empty.
    const gone = await ensurePartitionQueues(cf.client, "chat", "prod", { partitions: 3, actions: false, indexing: false }, { ...opts(), liveQueues: async () => new Set() });
    expect(gone.removed.map((q) => q.name)).toEqual(["ember-chat-prod-idx-1", "ember-chat-prod-idx-2"]);
    expect((await prunePartitionQueues(cf.client, W, gone, { gradual: false, gate: gateAt(PARTITION_DELETE_GRACE_MS) }, () => {})).deleted).toEqual(["ember-chat-prod-idx-1", "ember-chat-prod-idx-2"]);
    expect(cf.queues.size).toBe(0);
  });

  it("an unreadable backlog keeps the partition", async () => {
    const cf = fake();
    const state = await ensurePartitionQueues(cf.client, "chat", "prod", { partitions: 2, actions: true, indexing: false }, opts());
    const removed = { ...state, desired: [], removed: state.desired.filter((q) => q.index > 0), stillBound: new Set<string>() };
    const failingMetrics = { ...cf.client, request: async (m: string, p: string, b?: unknown) => (p.endsWith("/metrics") ? { status: 403, success: false, result: null, errors: [{ code: 10000, message: "no" }] } : cf.client.request(m, p, b)), call: cf.client.call.bind(cf.client) } as typeof cf.client;
    const r = await prunePartitionQueues(failingMetrics, W, removed, { gradual: false, gate: gateAt(PARTITION_DELETE_GRACE_MS) }, () => {});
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

describe("review round 2 (H1–H8)", () => {
  /** A deploy whose fetch answers `path` (matched on the URL) with `respond`, everything else from the fake. */
  const intercept = (cf: Fake, match: (url: string, method: string) => boolean, respond: () => Response | Promise<Response>) =>
    (async (input: string | URL | Request, init?: RequestInit) => (match(String(input), init?.method ?? "GET") ? respond() : cf.fetchImpl(input, init))) as typeof fetch;
  const liveVersion = (cf: Fake) => cf.deployments.get(W)!.versions[0]!.version_id;
  /** Shrunk 3 → 2 and an hour later: act-2 is unbound, empty and old enough; only the case under test keeps it. */
  const shrunk = async () => {
    const cf = fake();
    await run(cf, repo(actions(3)));
    await run(cf, repo(actions(2)));
    later(cf);
    return cf;
  };

  it("H1: a failed live-version read in an environment that manages no queues still runs the step: every removed partition is kept and EMBER_QUEUE_DRAINING stays", async () => {
    const cf = fake();
    await run(cf, repo(actions(4)));
    await run(cf, repo());
    expect(drainingVar(cf)).toBe("act-1,act-2,act-3");
    later(cf);
    const live = liveVersion(cf);
    const r = await run(cf, repo(), { fetch: intercept(cf, (u, m) => m === "GET" && u.endsWith(`/versions/${live}`), () => failing(403, "Authentication error")) });
    expect(r.lines.join("\n")).toContain(`warning: the live version of ${W} could not be read`);
    expect(r.queues?.deleted).toEqual([]);
    expect(r.queues?.kept.map((k) => k.queue)).toEqual(["ember-chat-prod-act-1", "ember-chat-prod-act-2", "ember-chat-prod-act-3"]);
    expect(r.queues?.kept[0]!.reason).toMatch(/a live version still sends to it/);
    // The marker went up again with the new version, so the next deploy (the read working) still finds and deletes them.
    expect(drainingVar(cf)).toBe("act-1,act-2,act-3");
    later(cf);
    expect((await run(cf, repo())).queues?.deleted).toEqual(["ember-chat-prod-act-1", "ember-chat-prod-act-2", "ember-chat-prod-act-3"]);
  });

  it("H3: the hour is measured on Cloudflare's clock (created_on), never the host's", async () => {
    // Cloudflare's clock 2 h behind the host's: right after the shrink is still right after it.
    const behind = fake();
    behind.clock.now = () => Date.now() - 2 * HOUR;
    await run(behind, repo(actions(3)));
    await run(behind, repo(actions(2)));
    const soon = await run(behind, repo(actions(2)));
    expect(soon.queues?.deleted).toEqual([]);
    expect(soon.queues?.kept[0]!.reason).toMatch(/^too soon after the shrink \(the deployment that stopped binding it went live 0 min before this deploy's, by Cloudflare's clock/);
    // 2 h ahead: an hour later (on Cloudflare's clock) is an hour later.
    const ahead = fake();
    ahead.clock.now = () => Date.now() + 2 * HOUR;
    await run(ahead, repo(actions(3)));
    await run(ahead, repo(actions(2)));
    later(ahead);
    expect((await run(ahead, repo(actions(2)))).queues?.deleted).toEqual(["ember-chat-prod-act-2"]);
  });

  it("H3: the age is the deployment that stopped binding the partition's, not the latest one's: deploys less than an hour apart still delete it", async () => {
    const cf = fake();
    await run(cf, repo(actions(3)));
    await run(cf, repo(actions(2)));
    cf.ageDeployments(W, 40 * 60_000);
    expect((await run(cf, repo(actions(2)))).queues?.kept[0]!.reason).toMatch(/went live 40 min before this deploy's/);
    cf.ageDeployments(W, 40 * 60_000);
    // The shrink went live 80 min ago, the deploy before this one 40 min ago.
    expect((await run(cf, repo(actions(2)))).queues?.deleted).toEqual(["ember-chat-prod-act-2"]);
  });

  it("H3: a deployment that binds the partition ends the walk (a rollback past the shrink starts the hour again)", async () => {
    const cf = fake();
    await run(cf, repo(actions(3)));
    const before = liveVersion(cf);
    await run(cf, repo(actions(2)));
    cf.ageDeployments(W, 2 * HOUR);
    // Rolled back (dashboard) to the version from before the shrink, which binds act-2.
    cf.deployNow(W, [{ version_id: before, percentage: 100 }]);
    expect((await run(cf, repo(actions(2)))).queues?.kept[0]!.reason).toMatch(/a live version still sends to it/);
    // The deploy above stopped binding it again just now: the shrink two hours ago no longer counts.
    const r = await run(cf, repo(actions(2)));
    expect(r.queues?.deleted).toEqual([]);
    expect(r.queues?.kept[0]!.reason).toMatch(/went live 0 min before this deploy's/);
  });

  it("H3: a missing created_on on a deployment the age needs keeps the partition", async () => {
    const cf = await shrunk();
    const strip = intercept(
      cf,
      (u, m) => m === "GET" && u.endsWith(`/workers/scripts/${W}/deployments`),
      async () => {
        const body = (await (await cf.fetchImpl(`https://api.cloudflare.com/client/v4/accounts/acc/workers/scripts/${W}/deployments`)).json()) as { result: { deployments: Array<{ created_on?: string }> } };
        // Only the head (this deploy's) keeps its timestamp.
        body.result.deployments.slice(1).forEach((d) => delete d.created_on);
        return answer(body.result);
      },
    );
    const r = await run(cf, repo(actions(2)), { fetch: strip });
    expect(r.queues?.deleted).toEqual([]);
    expect(r.queues?.kept[0]!.reason).toMatch(/^the age of the deployment that stopped binding it is unknown/);
  });

  it("H4: a deploy that another one replaced while it ran (the live deployment is no longer its version at 100%) deletes nothing", async () => {
    const cf = await shrunk();
    // A concurrent deploy goes live right after this deploy's deployment (its version binds only act-1).
    const other = cf.addVersion(W, [{ type: "queue", name: "EMBER_ACTIONS_1", queue_name: "ember-chat-prod-act-1" }]);
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const res = await cf.fetchImpl(input, init);
      if (init?.method === "POST" && String(input).endsWith(`/workers/scripts/${W}/deployments`)) cf.deployNow(W, [{ version_id: other, percentage: 100 }]);
      return res;
    }) as typeof fetch;
    const from = cf.calls.length;
    const r = await run(cf, repo(actions(2)), { fetch: fetchImpl });
    expect(r.queues?.deleted).toEqual([]);
    expect(r.queues?.kept).toEqual([{ queue: "ember-chat-prod-act-2", reason: "the live deployment changed during this deploy (it is not this deploy's version at 100%)" }]);
    expect(queueWrites(cf, from)).toEqual([]);
  });

  it("H5: a split deployment whose second (older) version alone binds EMBER_QUEUE_DRAINING makes an environment without queues run the step", async () => {
    const cf = fake();
    await run(cf, repo(actions(3)));
    const newer = cf.addVersion(W, []);
    const older = cf.addVersion(W, [{ type: "plain_text", name: "EMBER_QUEUE_DRAINING", text: "act-1,act-2" }]);
    cf.deployNow(W, [{ version_id: newer, percentage: 50 }, { version_id: older, percentage: 50 }]);
    const r = await run(cf, repo());
    expect(r.queues?.kept).toEqual([
      { queue: "ember-chat-prod-act-1", reason: "gradual deployment: an older version may still send to it" },
      { queue: "ember-chat-prod-act-2", reason: "gradual deployment: an older version may still send to it" },
    ]);
    expect(drainingVar(cf)).toBe("act-1,act-2");
  });

  it("H5: a version answer without resources.bindings (`resources: {}`) keeps the partition", async () => {
    const cf = await shrunk();
    const live = liveVersion(cf);
    const r = await run(cf, repo(actions(2)), { fetch: intercept(cf, (u, m) => m === "GET" && u.endsWith(`/versions/${live}`), () => answer({ id: live, resources: {} })) });
    expect(r.queues?.deleted).toEqual([]);
    expect(r.queues?.kept[0]!.reason).toMatch(/a live version still sends to it/);
  });

  it("H5: metrics without backlog_count, or with an oldest message, keep the partition", async () => {
    for (const [metrics, reason] of [
      [{}, "its backlog could not be read (no backlog_count in the metrics)"],
      [{ backlog_count: 0, backlog_bytes: 0, oldest_message_timestamp_ms: 123 }, "the metrics still report an oldest message (oldest_message_timestamp_ms 123): still draining"],
    ] as const) {
      const cf = await shrunk();
      const id = cf.queues.get("ember-chat-prod-act-2")!.id;
      const r = await run(cf, repo(actions(2)), { fetch: intercept(cf, (u) => u.endsWith(`/queues/${id}/metrics`), () => answer(metrics)) });
      expect(r.queues?.deleted, JSON.stringify(metrics)).toEqual([]);
      expect(r.queues?.kept).toEqual([{ queue: "ember-chat-prod-act-2", reason }]);
      expect(cf.queues.has("ember-chat-prod-act-2")).toBe(true);
    }
  });

  it("H6: a queue delete that throws (network, after the client's retries) is kept and the destroy finishes its other cleanup", async () => {
    const cf = fake();
    await run(cf, repo(actions(3)));
    cf.queues.set("ember-chat-prod-files", { id: "q-files", consumers: [], backlog: 0 });
    const id = cf.queues.get("ember-chat-prod-act-2")!.id;
    const fetchImpl = intercept(cf, (u, m) => m === "DELETE" && new URL(u).pathname.endsWith(`/queues/${id}`), () => Promise.reject(new TypeError("network down")));
    const r = await destroy(repo({ ...actions(3), resources: { actions: true, files: true } }), { env: "prod", yes: true, token: "t", accountId: "acc", fetch: fetchImpl, sleep: async () => {}, log: () => {} });
    expect(r.kept).toEqual(["ember-chat-prod-act-2"]);
    expect(r.warnings).toEqual([`queue ember-chat-prod-act-2 was kept (DELETE /queues/${id}: network down)`]);
    expect(r.deleted).toEqual(expect.arrayContaining([`worker ${W}`, "queue ember-chat-prod-actions", "queue ember-chat-prod-act-1", "queue ember-chat-prod-files"]));
  });

  it("H8: a dry run that plans no queue step says a real deploy may still manage removed partitions", async () => {
    const none = await run(fake(), repo(), { dryRun: true, token: undefined as never });
    expect(none.lines).toContain("  - a real deploy may also manage removed partitions a live version binds");
    const some = await run(fake(), repo(actions(2)), { dryRun: true, token: undefined as never });
    expect(some.lines.join("\n")).not.toContain("a real deploy may also manage removed partitions");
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
    expect(r.kept).toEqual([]);
    expect(r.warnings).toEqual([]);
  });

  it("C6: a partition another script consumes is skipped, a failed delete is kept; both warn (exit 1) and the rest of the cleanup goes on", async () => {
    const cf = fake();
    await run(cf, repo(actions(4)));
    // The files queue (destroy deletes it after the job queues; its bucket is already gone).
    cf.queues.set("ember-chat-prod-files", { id: "q-files", consumers: [], backlog: 0 });
    // act-2: another script took it over; act-3: its delete fails.
    cf.queues.get("ember-chat-prod-act-2")!.consumers = [{ consumer_id: "c-x", script: "someone-else" }];
    cf.queueState.failDelete.add("ember-chat-prod-act-3");
    const lines: string[] = [];
    const r = await destroy(repo({ ...actions(4), resources: { actions: true, files: true } }), { env: "prod", yes: true, token: "t", accountId: "acc", fetch: cf.fetchImpl, log: (l) => lines.push(l) });
    expect(r.kept).toEqual(["ember-chat-prod-act-2", "ember-chat-prod-act-3"]);
    expect(r.warnings).toEqual([`queue ember-chat-prod-act-2 was kept (consumed by someone-else, not ${W})`, "queue ember-chat-prod-act-3 was kept (internal error)"]);
    expect(r.deleted).not.toContain("queue ember-chat-prod-act-2");
    expect(r.deleted).not.toContain("queue ember-chat-prod-act-3");
    // The rest went: the Worker, -actions, act-1, and the files queue after them.
    expect(r.deleted).toEqual(expect.arrayContaining([`worker ${W}`, "queue ember-chat-prod-actions", "queue ember-chat-prod-act-1", "queue ember-chat-prod-files"]));
    expect(names(cf)).toEqual(["ember-chat-prod-act-2", "ember-chat-prod-act-3"]);
    expect(cf.queues.get("ember-chat-prod-act-2")!.consumers).toEqual([{ consumer_id: "c-x", script: "someone-else" }]);
    expect(lines.join("\n")).toContain("warning: queue ember-chat-prod-act-2 was kept");
  });
});
