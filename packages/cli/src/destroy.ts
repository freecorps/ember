// `ember destroy [--env name] --yes`: deletes one environment of the project from the Cloudflare account.
//
// Order: the Worker first (detached from its queues — Cloudflare refuses to delete a queue consumer — then deleted
// with its Durable Objects and their data, so nothing writes during the rest), then this
// env's external index resources (Vectorize indexes by owner description, AI Search instances by the
// `ember-<project>-<env>__` prefix, the indexing queue), the action queues (`-actions` and every partition
// `-act-<i>` / `-idx-<i>`, deploy/partitions.ts, found by name in the queue list; one another consumer reads, or whose
// delete fails, is kept with a warning and the rest goes on), then the files queue / notifications and bucket (the bucket
// only when it is empty: R2 refuses otherwise, and a user's files are not deleted here), and last the bucket with the copies
// of the `.replicated()` tables, emptied first when it surely holds nothing else (destroy-replicas.ts). Resources of other projects or
// environments are never matched (see deploy/ai.ts). Right after the Worker's deletion succeeded (or found it gone),
// the registry forgets the environment's shard catalog (#218 slice 4b3, catalog §7.3: its `shards` rows, sentinels
// included, `shard_buckets` and `dir_deployments` rows, and its directory, instance, `root_do_id` and `shard_ns_id`
// columns), so a recreated environment lists no dead shard and a failed destroy loses no catalog; the environment's
// row and its deploy history are kept. A destroy refuses while a directory operation holds the registry lock. Before
// any of that, the Ember Dashboard (when it exists and knows this Worker) drops its service binding and its admin token for it.
//
// Ownership comes first of all (`checkOwner`): Worker names are `ember-<project>-<env>`, so project "chat" env
// "preview-prod" and project "chat-preview" env "prod" share one. Nothing is touched unless the Worker's own marks
// (EMBER_PROJECT/EMBER_ENV, set by every deploy) and the account registry agree that it is this project's environment.

import { isDerivedPreview, resolveEnv, workerName, type Project } from "./config.ts";
import { CfClient, resolveToken } from "./deploy/cf.ts";
import { detachQueueConsumer, findQueue, indexingQueueName, pruneAiResources } from "./deploy/ai.ts";
import { clearAiState } from "./deploy/index.ts";
import { filesBucketName, filesQueueName } from "./deploy/files.ts";
import { replicasBucketName } from "./deploy/replicas.ts";
import { deleteReplicasBucket } from "./destroy-replicas.ts";
import { deleteComponentQueues, loadComponentQueueState, saveComponentQueueState } from "./deploy/queues.ts";
import { deleteEnvQueue, detachConsumer, envPartitionQueues } from "./deploy/partitions.ts";
import { unlinkDashboard } from "./dashboard-link.ts";
import { D1Registry, registryName } from "./registry.ts";
import { heldLock } from "./deploy-lease.ts";
import { forgetEnvironment } from "./directory-instance.ts";

export interface DestroyOptions {
  env?: string;
  /** Required: destroying deletes data. */
  yes?: boolean;
  fetch?: typeof fetch;
  /** Backoff between Cloudflare API retries (tests). */
  sleep?: (ms: number) => Promise<void>;
  token?: string;
  accountId?: string;
  /** Registry database name (default EMBER_REGISTRY_NAME or `ember-registry`), for the dashboard's bindings. */
  registryName?: string;
  /** Dashboard Worker name (default ember-dashboard). */
  dashboardName?: string;
  log?: (line: string) => void;
}

/**
 * `deleted`: what went; `warnings`: what did not and why (the CLI exits 1 when there is any); `kept`: the queues that
 * were left (another consumer, a failed delete), each also a warning.
 */
export async function destroy(project: Project, opts: DestroyOptions = {}): Promise<{ deleted: string[]; warnings: string[]; kept: string[] }> {
  const log = opts.log ?? ((l: string) => console.log(l));
  const env = resolveEnv(project, opts.env);
  const c = project.config;
  const worker = workerName(c.project, env.name);
  const replicas = replicasBucketName(c.project, env.name);
  if (!opts.yes) {
    throw new Error(`ember destroy deletes ${worker}, all its Durable Object data, its AI index resources (Vectorize, AI Search) and its queues. It empties and deletes the R2 bucket ${replicas}, for good, when that holds only the copies of the .replicated() tables. A bucket with files is kept. Re-run with --yes.`);
  }
  const accountId = opts.accountId ?? env.config.account ?? c.account ?? process.env.CLOUDFLARE_ACCOUNT_ID;
  if (!accountId) throw new Error(`No Cloudflare account: set "account" in ember.json or CLOUDFLARE_ACCOUNT_ID.`);
  const client = new CfClient({ accountId, token: opts.token ?? resolveToken(), ...(opts.fetch ? { fetch: opts.fetch } : {}), ...(opts.sleep ? { sleep: opts.sleep } : {}) });
  const deleted: string[] = [];
  const warnings: string[] = [];
  const kept: string[] = [];
  await checkOwner(client, project, env.name, worker, opts.registryName);
  // The registry (with its directory columns), or null when the account has none: nothing to forget then. One that
  // cannot be opened keeps its catalog: the next `ember deploy` creating the Worker resets it (strategy create, W4).
  let noRegistry = false;
  const registry = await D1Registry.open(client, registryName(opts.registryName), { create: false }).catch((e: Error) => {
    noRegistry = /^registry D1 database .* not found/.test(e.message);
    if (!/not found/.test(e.message)) warnings.push(`the account registry could not be opened (${e.message}): it keeps ${c.project}/${env.name}'s shard catalog until the next \`ember deploy\` resets it`);
    return null;
  });
  const exec = registry ? (sql: string, ...p: unknown[]) => registry.exec(sql, ...p) : null;
  if (exec) {
    const by = await heldLock(exec, c.project, env.name);
    if (by) throw new Error(`ember destroy refuses to delete ${worker}: ${by} Nothing was deleted.`);
  }

  // Best effort: the dashboard is optional and must not block a destroy (its next deploy drops the binding anyway).
  const unlinked = await unlinkDashboard(client, worker, {
    ...(opts.dashboardName ? { name: opts.dashboardName } : {}),
    registry: () => D1Registry.open(client, registryName(opts.registryName), { create: false }).catch(() => null),
    log,
  }).catch((e: Error) => {
    log(`  warning: the Ember Dashboard was not updated (${e.message}); \`ember dashboard deploy\` drops ${worker} later`);
    return false;
  });
  if (unlinked) deleted.push(`dashboard link ${worker}`);

  // Cloudflare refuses to delete a Worker that consumes a queue (measured): detach it from this env's queues first.
  const compQueues = loadComponentQueueState(project, env.name);
  for (const name of [indexingQueueName(c.project, env.name), filesQueueName(c.project, env.name), ...compQueues]) {
    await detachQueueConsumer(client, name, worker, log);
  }
  // `-actions` and every queue partition of this env (whatever `queues.partitions` says now: a shrink may have left some).
  const jobQueues = await envPartitionQueues(client, c.project, env.name);
  for (const q of jobQueues) if (await detachConsumer(client, q.queue_id, worker)) log(`  detached ${worker} from queue ${q.queue_name}`);
  const w = await client.request("DELETE", `/workers/scripts/${worker}?force=true`);
  if (w.success) deleted.push(`worker ${worker}`);
  else if (w.status !== 404 && !w.errors.some((e) => e.code === 10007)) throw new Error(`DELETE worker ${worker}: ${w.errors.map((e) => e.message).join("; ")}`);
  // Only now that the Worker is gone (catalog §7.3): a failure here is a warning, and re-running destroy completes it.
  if (exec) {
    try {
      const rows = await forgetEnvironment(exec, c.project, env.name);
      deleted.push(`registry catalog of ${c.project}/${env.name} (${rows} shard row${rows === 1 ? "" : "s"})`);
    } catch (e) {
      warnings.push(`the registry kept ${c.project}/${env.name}'s shard catalog (${(e as Error).message}): re-run \`ember destroy --env ${env.name} --yes\``);
    }
  }

  deleted.push(...(await pruneAiResources(client, c.project, env.name, worker, null, log)));
  for (const q of jobQueues) {
    const r = await deleteEnvQueue(client, q, worker);
    if (r.deleted) deleted.push(`queue ${q.queue_name}`);
    else {
      kept.push(q.queue_name);
      warnings.push(`queue ${q.queue_name} was kept (${r.reason})`);
    }
  }
  // Queues components owned (recorded by the deploys of this env).
  deleted.push(...(await deleteComponentQueues(client, worker, compQueues, log)));
  saveComponentQueueState(project, env.name, []);
  clearAiState(project, env.name);

  if (c.resources?.files) {
    const bucket = filesBucketName(c.project, env.name);
    const queueName = filesQueueName(c.project, env.name);
    const q = await findQueue(client, queueName);
    if (q) {
      await client.request("DELETE", `/event_notifications/r2/${bucket}/configuration/queues/${q}`);
      await client.call("DELETE", `/queues/${q}`);
      deleted.push(`queue ${queueName}`);
    }
    const b = await client.request("DELETE", `/r2/buckets/${bucket}`);
    if (b.success) deleted.push(`bucket ${bucket}`);
    else if (b.status !== 404) warnings.push(`bucket ${bucket} was kept (${b.errors.map((e) => e.message).join("; ") || b.status}): empty it, then delete it`);
  }
  // The replicated tables' bucket (#220 slice 3), when a deploy created it: copies of what was in `global:main`.
  const r = await deleteReplicasBucket({ client, project, env: env.name, worker, registry: exec ?? (noRegistry ? "none" : "unknown"), log });
  if (r.gone) deleted.push(`bucket ${replicas}`);
  if (r.warning) warnings.push(r.warning);
  for (const d of deleted) log(`  deleted ${d}`);
  for (const x of warnings) log(`  warning: ${x}`);
  return { deleted, warnings, kept };
}

/**
 * Refuses to destroy `worker` unless it is `project`'s environment `env`:
 * - the Worker, when it exists, carries EMBER_PROJECT/EMBER_ENV (every `ember deploy` sets both) naming them. A
 *   derived preview (`preview-<slug>`) without those marks is refused too (it was not deployed by `ember deploy
 *   --preview`); a declared environment without them (a Worker from before the marks) is allowed;
 * - the account registry, when there is one, does not record the Worker name or the project name for another project
 *   (another environment, or a fingerprint that is not ember.json's).
 * A Worker already deleted (a repeated destroy) passes when the registry does not name another owner: idempotent.
 */
export async function checkOwner(client: CfClient, project: Project, env: string, worker: string, registry?: string): Promise<void> {
  const c = project.config;
  const refuse = (why: string): never => {
    throw new Error(`ember destroy refuses to delete ${worker}: ${why}. Nothing was deleted.`);
  };
  const s = await client.request<{ bindings?: Array<{ type: string; name: string; text?: string }> }>("GET", `/workers/scripts/${worker}/settings`);
  const absent = !s.success && (s.status === 404 || s.errors.some((e) => e.code === 10007));
  if (!s.success && !absent) refuse(`its settings could not be read to check who owns it (GET settings → ${s.status} ${s.errors.map((e) => e.message).join("; ")})`);
  if (s.success) {
    if (!Array.isArray(s.result?.bindings)) refuse("its settings came without its bindings, so who owns it could not be checked (run the command again; if the Cloudflare dashboard shows that it really has none, `ember deploy` did not make it: delete it there, then run the command again for the rest)");
    const plain = new Map((s.result?.bindings ?? []).filter((b) => b.type === "plain_text").map((b) => [b.name, b.text]));
    const [p, e] = [plain.get("EMBER_PROJECT"), plain.get("EMBER_ENV")];
    if ((p !== undefined && p !== c.project) || (e !== undefined && e !== env)) {
      refuse(`it belongs to project ${JSON.stringify(p ?? "?")} environment ${JSON.stringify(e ?? "?")} (its EMBER_PROJECT/EMBER_ENV), not ${JSON.stringify(c.project)}/${JSON.stringify(env)}`);
    }
    if ((p === undefined || e === undefined) && isDerivedPreview(project, env)) {
      refuse(`it has no EMBER_PROJECT/EMBER_ENV naming ${JSON.stringify(c.project)}/${JSON.stringify(env)}, so it is not a preview \`ember deploy --preview\` created for this project`);
    }
  }
  const reg = await D1Registry.open(client, registryName(registry), { create: false, ddl: false }).catch(() => null);
  if (!reg) return;
  // A registry that cannot answer is not a "no": only a database without the tables yet is (nothing recorded).
  const rows = (sql: string, ...params: unknown[]) =>
    reg.exec(sql, ...params).catch((e: Error) => (/no such table/i.test(e.message) ? [] : refuse(`the account registry could not be read to check who owns it (${e.message})`)));
  const [byWorker] = await rows("SELECT project, env FROM environments WHERE worker = ?", worker);
  if (byWorker && (byWorker.project !== c.project || byWorker.env !== env)) {
    refuse(`the account registry records it for project ${JSON.stringify(byWorker.project)} environment ${JSON.stringify(byWorker.env)}`);
  }
  const [owner] = await rows("SELECT fingerprint, repo FROM projects WHERE name = ?", c.project);
  if (owner && owner.fingerprint !== c.fingerprint) {
    refuse(`project ${JSON.stringify(c.project)} is registered in this account by another repository${owner.repo ? ` (${String(owner.repo)})` : ""} (fingerprint)`);
  }
}
