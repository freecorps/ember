// Files resources for `ember deploy` (PLAN §7, §21). All idempotent; re-running a deploy converges, and a redeploy
// whose bucket already has these CORS and lifecycle rules reads them and writes nothing:
//   R2 bucket `ember-<project>-<env>`  + CORS (browser PUT/GET, ETag exposed for multipart)
//                                       + lifecycle (t/ temp uploads expire after 7 days, stale multipart aborted)
//   Queue `ember-<project>-<env>-files` + this Worker as its consumer
//   R2 event notification: object-create under f/ and t/ → that queue (confirms uploads without the client)
//   S3 credentials for presigned URLs (secrets EMBER_R2_ACCESS_KEY_ID / EMBER_R2_SECRET_ACCESS_KEY):
//     1. EMBER_R2_ACCESS_KEY_ID + EMBER_R2_SECRET_ACCESS_KEY in the deploying shell → uploaded as secrets;
//     2. already on the Worker → kept (keep_bindings);
//     3. else an account API token scoped to the bucket is created (needs a Cloudflare token allowed to create API
//        tokens; the wrangler OAuth token is not) → access key id = token id, secret = sha256(token value);
//     4. else proxy mode: uploads/downloads go through the Worker (works everywhere, costs Worker CPU/bandwidth).

import { createHash } from "node:crypto";
import { CloudflareApiError, type CfClient } from "./cf.ts";

export const filesBucketName = (project: string, env: string) => `ember-${project}-${env}`;
export const filesQueueName = (project: string, env: string) => `ember-${project}-${env}-files`;

export const EVENT_ACTIONS = ["PutObject", "CopyObject", "CompleteMultipartUpload"] as const;
export const EVENT_PREFIXES = ["f/", "t/"] as const;

export const CORS_RULES = {
  rules: [
    {
      allowed: { origins: ["*"], methods: ["GET", "PUT", "HEAD"], headers: ["*"] },
      exposeHeaders: ["ETag", "Content-Length", "Content-Range"],
      maxAgeSeconds: 86400,
    },
  ],
};

export const LIFECYCLE_RULES = {
  rules: [
    { id: "ember-expire-temp-uploads", enabled: true, conditions: { prefix: "t/" }, deleteObjectsTransition: { condition: { type: "Age", maxAge: 7 * 86400 } } },
    { id: "ember-abort-multipart", enabled: true, conditions: { prefix: "" }, abortMultipartUploadsTransition: { condition: { type: "Age", maxAge: 7 * 86400 } } },
  ],
};

export interface FilesState {
  bucket: string;
  queue: string;
  queueId: string;
  created: { bucket: boolean; queue: boolean };
}

const NO_SUCH_BUCKET = 10006;
/** How long the rules of a bucket this deploy has just made wait for Cloudflare to know the bucket: 31 s. */
const NEW_BUCKET_WAITS_MS = [1_000, 2_000, 4_000, 8_000, 16_000];

/** "Already exists" answers of the R2/Queues create endpoints (a concurrent or earlier create). */
export const isConflict = (e: unknown) => e instanceof CloudflareApiError && (e.status === 409 || e.has(10004) || e.has(11009) || /already exists/i.test(e.message));

/**
 * Whether `have` already says everything `want` says: same keys of `want` (extra keys in `have`, such as defaults the
 * API adds, are ignored), arrays of the same length compared in order (lifecycle rules by `id`, since the API may list
 * them in another order). A rule the deploy does not manage (an extra one) makes it differ: the PUT replaces the set.
 */
export function sameRules(want: unknown, have: unknown): boolean {
  if (Array.isArray(want)) {
    if (!Array.isArray(have) || have.length !== want.length) return false;
    const byId = want.every((w) => typeof (w as { id?: unknown })?.id === "string");
    return want.every((w, i) => sameRules(w, byId ? have.find((h) => (h as { id?: unknown })?.id === (w as { id: string }).id) : have[i]));
  }
  if (want && typeof want === "object") {
    if (!have || typeof have !== "object") return false;
    return Object.entries(want).every(([k, v]) => sameRules(v, (have as Record<string, unknown>)[k]));
  }
  return want === have;
}

/** An action of a lifecycle rule (`deleteObjectsTransition`, `abortMultipartUploadsTransition`, `storageClassTransitions`). */
const LIFECYCLE_ACTION = /Transitions?$/;
const isEmptyAction = (v: unknown) => v === undefined || v === null || (Array.isArray(v) && v.length === 0);

/**
 * `sameRules` for lifecycle rules, plus: no rule of `have` carries an action its rule in `want` lacks (a
 * `deleteObjectsTransition` added to `ember-abort-multipart`, prefix "", would delete every object). Empty actions
 * the API lists by default (`storageClassTransitions: []`) are ignored.
 */
export function sameLifecycle(want: ReadonlyArray<{ id: string } & Record<string, unknown>>, have: unknown): boolean {
  if (!sameRules(want, have) || !Array.isArray(have)) return false;
  return want.every((w) => {
    const h = have.find((x) => (x as { id?: unknown })?.id === w.id) as Record<string, unknown>;
    return Object.entries(h).every(([k, v]) => !LIFECYCLE_ACTION.test(k) || isEmptyAction(v) || k in w);
  });
}

/** Bucket + CORS + lifecycle + queue (before the Worker upload, which binds them). */
export async function ensureFilesResources(client: CfClient, project: string, env: string, log: (l: string) => void): Promise<FilesState> {
  const bucket = filesBucketName(project, env);
  const queue = filesQueueName(project, env);
  const created = { bucket: false, queue: false };

  // Independent reads at once: the bucket, its CORS and lifecycle rules (unreadable or absent → written), the queue.
  const [head, cors, lifecycle, found] = await Promise.all([
    client.request("GET", `/r2/buckets/${bucket}`),
    client.request<{ rules?: unknown[] }>("GET", `/r2/buckets/${bucket}/cors`).catch(() => null),
    client.request<{ rules?: unknown[] }>("GET", `/r2/buckets/${bucket}/lifecycle`).catch(() => null),
    findQueue(client, queue),
  ]);
  if (!head.success) {
    try {
      await client.call("POST", "/r2/buckets", { name: bucket });
      created.bucket = true;
    } catch (e) {
      if (!isConflict(e)) throw e;
    }
  }
  const fresh = created.bucket || !head.success;
  const corsSame = !fresh && !!cors?.success && sameRules(CORS_RULES.rules, cors.result?.rules);
  const lifecycleSame = !fresh && !!lifecycle?.success && sameLifecycle(LIFECYCLE_RULES.rules, lifecycle.result?.rules);
  // A bucket of this name deleted moments ago is what Cloudflare still answers for, after it took the new one (#1062).
  const set = async (what: string, rules: unknown) => {
    for (const wait of fresh ? NEW_BUCKET_WAITS_MS : []) {
      try {
        return await client.call("PUT", `/r2/buckets/${bucket}/${what}`, rules);
      } catch (e) {
        if (!(e instanceof CloudflareApiError && e.has(NO_SUCH_BUCKET))) throw e;
        await client.sleep(wait);
      }
    }
    return client.call("PUT", `/r2/buckets/${bucket}/${what}`, rules);
  };
  await Promise.all([corsSame ? null : set("cors", CORS_RULES), lifecycleSame ? null : set("lifecycle", LIFECYCLE_RULES)]);

  let queueId = found;
  if (!queueId) {
    try {
      queueId = (await client.call<{ queue_id: string }>("POST", "/queues", { queue_name: queue })).queue_id;
      created.queue = true;
    } catch (e) {
      if (!isConflict(e)) throw e;
      queueId = await findQueue(client, queue);
    }
  }
  if (!queueId) throw new Error(`queue ${queue}: could not be created or found`);
  const rules = corsSame && lifecycleSame ? "CORS and lifecycle unchanged" : `${[corsSame ? "" : "CORS", lifecycleSame ? "" : "lifecycle"].filter(Boolean).join(" and ")} set`;
  log(`  files: bucket ${bucket}${created.bucket ? " (created)" : ""} (${rules}), queue ${queue}${created.queue ? " (created)" : ""}`);
  return { bucket, queue, queueId, created };
}

async function findQueue(client: CfClient, name: string): Promise<string | null> {
  const list = await client.call<Array<{ queue_id: string; queue_name: string }>>("GET", `/queues?name=${encodeURIComponent(name)}&per_page=100`);
  return (list ?? []).find((q) => q.queue_name === name)?.queue_id ?? null;
}

interface NotificationRule {
  ruleId?: string;
  prefix?: string;
  suffix?: string;
  actions?: string[];
}

/** Whether the rule tells of every upload under its prefix, and of nothing else. */
const isUploadRule = (r: NotificationRule) => !r.suffix && [...(r.actions ?? [])].sort().join() === [...EVENT_ACTIONS].sort().join();

/** After the Worker exists: consumer + event notification rules. */
export async function wireFilesQueue(client: CfClient, worker: string, state: FilesState, log: (l: string) => void): Promise<{ consumer: boolean; notification: boolean }> {
  const consumers = await client.call<Array<{ script?: string; script_name?: string; service?: string }>>("GET", `/queues/${state.queueId}/consumers`);
  let consumer = false;
  if (!(consumers ?? []).some((c) => (c.script ?? c.script_name ?? c.service) === worker)) {
    await client.call("POST", `/queues/${state.queueId}/consumers`, {
      type: "worker",
      script_name: worker,
      settings: { batch_size: 10, max_retries: 5, max_wait_time_ms: 1000 },
    });
    consumer = true;
  }

  const cfg = await client.request<{ queues?: Array<{ queueId: string; rules?: NotificationRule[] }> }>("GET", `/event_notifications/r2/${state.bucket}/configuration`);
  // The notification API reports queue ids as UUIDs with dashes; the Queues API without (seen in production).
  const sameId = (a: string, b: string) => a.replace(/-/g, "").toLowerCase() === b.replace(/-/g, "").toLowerCase();
  const mine = cfg.success ? (cfg.result?.queues ?? []).find((q) => sameId(q.queueId, state.queueId)) : undefined;
  const rules = mine?.rules ?? [];
  const missing = EVENT_PREFIXES.filter((prefix) => !rules.some((r) => r.prefix === prefix && isUploadRule(r)));
  const notification = missing.length > 0;
  if (notification) {
    const path = `/event_notifications/r2/${state.bucket}/configuration/queues/${state.queueId}`;
    // R2 adds the rules of a PUT to those it has and refuses one that overlaps them (#280): one of the same prefix that
    // is not ours as it should be (other actions, a suffix) goes first, by its id. (A DELETE without ids takes all.)
    const ruleIds = rules.filter((r) => missing.some((p) => p === r.prefix)).flatMap((r) => r.ruleId ?? []);
    if (ruleIds.length) await client.call("DELETE", path, { ruleIds });
    await client.call("PUT", path, { rules: missing.map((prefix) => ({ prefix, actions: [...EVENT_ACTIONS], description: "ember: confirm uploads" })) });
  }
  log(`  files: consumer ${consumer ? "added" : "ok"}, event notifications ${notification ? "configured" : "ok"}`);
  return { consumer, notification };
}

/**
 * S3 credentials from an account API token scoped to the bucket (Cloudflare: access key id = token id, secret
 * access key = SHA-256 of the token value). Null when the deploying token may not create tokens.
 */
export async function createR2Credentials(client: CfClient, bucket: string, worker: string): Promise<{ accessKeyId: string; secretAccessKey: string } | null> {
  try {
    const groups = await client.call<Array<{ id: string; name: string }>>("GET", "/tokens/permission_groups");
    const write = (groups ?? []).find((g) => g.name === "Workers R2 Storage Bucket Item Write");
    if (!write) return null;
    const token = await client.call<{ id: string; value: string }>("POST", "/tokens", {
      name: `${worker} files (ember)`,
      policies: [
        {
          effect: "allow",
          permission_groups: [{ id: write.id }],
          resources: { [`com.cloudflare.edge.r2.bucket.${client.accountId}_default_${bucket}`]: "*" },
        },
      ],
    });
    if (!token?.id || !token.value) return null;
    return { accessKeyId: token.id, secretAccessKey: createHash("sha256").update(token.value).digest("hex") };
  } catch (e) {
    if (e instanceof CloudflareApiError) return null;
    throw e;
  }
}

/** Tears down a files environment (bucket must be emptied first by the caller). Used by spikes / `ember destroy`. */
export async function deleteFilesResources(client: CfClient, state: { bucket: string; queueId: string | null }): Promise<void> {
  if (state.queueId) {
    await client.request("DELETE", `/event_notifications/r2/${state.bucket}/configuration/queues/${state.queueId}`);
    await client.request("DELETE", `/queues/${state.queueId}`);
  }
  await client.request("DELETE", `/r2/buckets/${state.bucket}`);
}
