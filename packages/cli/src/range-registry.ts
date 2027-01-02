// #225. The caller owns inventory, continuous writer exclusion and authenticated
// replies. No CLI command initializes these records or calls this adapter yet.
import { advanceCatalogIssue, canEnableCatalog, catalogIssueTarget, isDirBuckets, validCatalogScope,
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

type Installation = Omit<RangeRollout, "deployment"> & {
  deployment: Omit<RangeRollout["deployment"], "kind" | "bucket">;
};

function identified(at: Installation) {
  return [at.project, at.env, at.version, at.holder, at.worker, at.instance, at.namespace, at.root]
    .every(x => typeof x === "string" && x.length > 0);
}

export function rangeEnvironment({ project, env, instance, namespace, root }: Installation) {
  return JSON.stringify([project, env, instanceHash(instance), namespace, root]);
}

// Use the same predicate for the decision, the committed read and the receipt.
// The registry can contain a loss row before its counter moves (#218).
const authority = `environment = ? AND version = ? AND
  EXISTS (SELECT 1 FROM environments e
    WHERE e.project = range_issue.project AND e.env = range_issue.env AND e.dir_op = ?
      AND e.worker = ? AND e.instance_id = ? AND e.shard_ns_id = ? AND e.root_do_id = ?
      AND e.version_id = range_issue.version AND e.schema_version = ?
      AND e.dir_layout = 'buckets' AND e.dir_buckets = ? AND e.dir_incarnation = ?
      AND e.dir_gen = 0 AND e.dir_gen_map IS NULL AND e.dir_migrate IS NULL
      AND e.dir_loss_since = 0 AND e.dir_loss_acked = 0
      AND NOT EXISTS (SELECT 1 FROM dir_losses l WHERE l.project = e.project AND l.env = e.env
        AND l.incarnation = e.dir_incarnation))`;

const eligible = "project = ? AND env = ? AND kind = ? AND bucket = ? AND " + authority;

// Keep the SQL independently testable with two contenders that read the same bytes.
export const rangeRead = "SELECT record FROM range_issue WHERE " + eligible;
export const rangeUpdate = "UPDATE range_issue SET record = ? WHERE record = ? AND " + eligible + " RETURNING 1 AS won";

function authorityArgs(at: Installation) {
  const { version, holder, worker, instance, namespace, root, deployment } = at;
  const { schema, n, incarnation } = deployment;
  return [rangeEnvironment(at), version, holder, worker, instance, namespace, root, schema, n, incarnation];
}

export function rangeArgs(at: RangeRollout) {
  return [at.project, at.env, at.deployment.kind, at.deployment.bucket, ...authorityArgs(at)];
}

// Both enrollment and inspection compare the exact bytes of the original issuer.
function records(at: Installation, environment: string, kind: string, bucket: number, storage: string) {
  const { layout, n, incarnation, schema } = at.deployment;
  const deployment = { environment, layout, n, incarnation, bucket, kind, schema };
  const target = { ...deployment, storage };
  const open: CatalogIssue = { deployment, phase: "open", target: null };
  const pinned: CatalogIssue = { deployment, phase: "pinned", target };
  const confirmed: CatalogIssue = { deployment, phase: "confirmed", target };
  return { open, pinned, confirmed, target };
}

export type RangeInspection = Installation & {
  kinds: readonly string[];
  storage: readonly string[]; // Independent storage UUID by bucket, shared by all kinds.
  writersExcluded: boolean;
};

const receiptPage = `SELECT bucket, record FROM range_issue
  WHERE project = ? AND env = ? AND kind = ? AND bucket >= ? AND bucket < ? AND ${authority}
  ORDER BY bucket`;

/** Inspect a stationary deployment under continuous external writer exclusion.
 * Receipts alone cannot establish the current health of a bucket. */
export async function inspectRangeEnrollment<T>(exec: RegistryExec, input: RangeInspection,
  inspect: (pins: readonly CatalogScope[], root: string) => Promise<T>): Promise<T> {
  const { project, env, root, kinds, storage, deployment: { n } } = input;
  if (input.writersExcluded !== true || !identified(input) || !kinds.length ||
      new Set(kinds).size !== kinds.length || !isDirBuckets(n) || storage.length !== n)
    throw new Error("Incomplete range enrollment evidence");
  const environment = rangeEnvironment(input);
  const args = authorityArgs(input);
  const pins: CatalogScope[] = [];
  const receipts: string[] = [];
  for (const kind of kinds) {
    for (let bucket = 0; bucket < n; bucket++) {
      const { target, confirmed } = records(input, environment, kind, bucket, storage[bucket]!);
      if (!validCatalogScope(target)) throw new Error("Invalid range enrollment scope");
      pins.push(Object.freeze(target));
      receipts.push(JSON.stringify(confirmed));
    }
  }
  Object.freeze(pins);

  async function verify() {
    // Include stale and incompatible rows in the count. Filtering them by
    // authority would hide an omitted kind or an older deployment.
    const count = await exec("SELECT count(*) AS total FROM range_issue WHERE project = ? AND env = ?", project, env);
    if (count.length !== 1 || count[0]?.total !== pins.length) throw new Error("Unexpected range enrollment size");
    for (let i = 0; i < pins.length;) {
      const { kind, bucket } = pins[i]!;
      const end = Math.min(n, bucket + 128);
      const rows = await exec(receiptPage, project, env, kind, bucket, end, ...args);
      if (rows.length !== end - bucket) throw new Error("Missing range enrollment or lost authority");
      for (const row of rows) {
        if (row.bucket !== pins[i]!.bucket || row.record !== receipts[i]) throw new Error("Wrong range enrollment receipt");
        i++;
      }
    }
  }

  await verify();
  const result = await inspect(pins, root);
  await verify();
  return result;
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
      !identified(at)) return null;
  const { kind, bucket } = at.deployment;
  const { open, pinned, confirmed, target } = records(at, rangeEnvironment(at), kind, bucket, inventory.storage);
  const message = reply === undefined ? undefined : { kind: reply.kind, scope: { ...reply.scope } };
  const args = rangeArgs(at);

  if (!canEnableCatalog(target, inventory, target)) return null;
  const proof = { inventory: target, writersExcluded };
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
