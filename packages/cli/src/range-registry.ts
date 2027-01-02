// #225. The caller owns inventory, continuous writer exclusion and authenticated
// replies. No CLI command initializes these records or calls this adapter yet.
import { advanceCatalogIssue, canEnableCatalog, catalogIssueTarget, validCatalogScope,
  resumeCatalogIssue, type CatalogDecision, type CatalogReply, type CatalogTransport,
  type CatalogIssue, type CatalogProof, type CatalogScope } from "@freecorps/ember-server";
import { instanceHash } from "./directory-instance.ts";
import type { RegistryExec } from "./directory-registry.ts";

export interface RangeRollout {
  project: string;
  env: string;
  worker: string;
  instance: string;
  namespace: string;
  root: string;
  version: string;
  holder: string;
  deployment: Omit<CatalogScope, "environment" | "storage">;
}

export function rangeEnvironment({ project, env, instance, namespace, root }: RangeRollout) {
  return JSON.stringify([project, env, instanceHash(instance), namespace, root]);
}

// Use the same predicate for the decision, the committed read and the receipt.
// The registry can contain a loss row before its counter moves (#218).
const eligible = `project = ? AND env = ? AND kind = ? AND bucket = ? AND environment = ? AND version = ? AND
  EXISTS (SELECT 1 FROM environments e
    WHERE e.project = range_issue.project AND e.env = range_issue.env AND e.dir_op = ?
      AND e.worker = ? AND e.instance_id = ? AND e.shard_ns_id = ? AND e.root_do_id = ?
      AND e.version_id = range_issue.version AND e.schema_version = ?
      AND e.dir_layout = 'buckets' AND e.dir_buckets = ? AND e.dir_incarnation = ?
      AND e.dir_gen = 0 AND e.dir_gen_map IS NULL AND e.dir_migrate IS NULL
      AND e.dir_loss_since = 0 AND e.dir_loss_acked = 0
      AND NOT EXISTS (SELECT 1 FROM dir_losses l WHERE l.project = e.project AND l.env = e.env
        AND l.incarnation = e.dir_incarnation))`;

// Keep the SQL independently testable with two contenders that read the same bytes.
export const rangeRead = "SELECT record FROM range_issue WHERE " + eligible;
export const rangeUpdate = "UPDATE range_issue SET record = ? WHERE record = ? AND " + eligible + " RETURNING 1 AS won";

export function rangeArgs(at: RangeRollout) {
  const { project, env, version, holder, worker, instance, namespace, root, deployment } = at;
  const { kind, bucket, schema, n, incarnation } = deployment;
  return [project, env, kind, bucket, rangeEnvironment(at), version, holder, worker, instance, namespace, root, schema, n, incarnation];
}

/** Keep the same rollout and independent evidence across every registry read.
 * Callers must maintain writer exclusion throughout delivery. */
export function resumeRangeEnrollment(exec: RegistryExec, at: RangeRollout, evidence: CatalogProof, io: CatalogTransport) {
  const rollout = { ...at, deployment: { ...at.deployment } };
  const proof = { inventory: evidence.inventory && { ...evidence.inventory }, writersExcluded: evidence.writersExcluded };
  return resumeCatalogIssue(reply => rangeDecision(exec, rollout, proof, reply), io);
}

/** Resume or apply one reply. A refusal or uncertainty never produces a send.
 * Transport errors escape. Retry with the original proof and deployment.
 * Read committed state again even when the UPDATE reported success. */
export async function rangeDecision(exec: RegistryExec, at: RangeRollout, evidence: CatalogProof,
  reply?: CatalogReply): Promise<CatalogDecision | null> {
  const { inventory, writersExcluded } = evidence;
  if (!inventory || writersExcluded !== true || !validCatalogScope(inventory) ||
      ![at.project, at.env, at.version, at.holder, at.worker, at.instance, at.namespace, at.root]
        .every(x => typeof x === "string" && x.length > 0)) return null;
  const { layout, n, incarnation, bucket, kind, schema } = at.deployment;
  const deployment = { environment: rangeEnvironment(at), layout, n, incarnation, bucket, kind, schema };
  const message = reply === undefined ? undefined : { kind: reply.kind, scope: { ...reply.scope } };
  const args = rangeArgs(at);

  // Only three canonical records can match this independently verified scope.
  // Bind the target to the rollout in a fixed field order, never to parsed JSON.
  const open: CatalogIssue = { deployment, phase: "open", target: null };
  const target = { ...deployment, storage: inventory.storage };
  if (!canEnableCatalog(target, inventory, target)) return null;
  const proof = { inventory: target, writersExcluded };
  const pinned: CatalogIssue = { deployment, phase: "pinned", target };
  const confirmed: CatalogIssue = { deployment, phase: "confirmed", target };
  const read = async () => {
    const rows = await exec(rangeRead, ...args);
    if (rows.length !== 1) return null;
    return [open, pinned, confirmed].find(s => JSON.stringify(s) === rows[0]?.record) ?? null;
  };

  let slot = await read();
  if (!slot) return null;
  if (message) {
    const next = advanceCatalogIssue(slot, proof, message);
    if (!next) return null;
    if (next !== slot) {
      await exec(rangeUpdate, JSON.stringify(next), JSON.stringify(slot), ...args);
      slot = await read();
      if (!slot || advanceCatalogIssue(slot, proof, message) !== slot) return null;
    }
  }
  if (slot.phase === "open" || slot.phase === "confirmed") return { phase: slot.phase };
  const send = catalogIssueTarget(slot, proof);
  return send ? { phase: "pinned", target: send } : null;
}
