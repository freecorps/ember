// Directory, catalog and owner rules for first creation (#225). The plan name fixes generation, version,
// owner and epoch at 1 and the interval at [0, 65536). Never use this to restore.
import { bucketOf, isDirBuckets, isDirIncarnation, sameDirLayout, wellFormed, type DirLayoutRecord } from "./directory.ts";

export type CreationKey = Readonly<{ plan: "single-v1"; shard: string; schema: string; id: string }>;
export type CreationJournal = CreationKey & Readonly<
  { phase: "claim" | "stage"; copy: null } | { phase: "activate" | "published"; copy: string }
>;
export type CreationAck = CreationKey & Readonly<{ ok: true } & (
  { kind: "claimed" } | { kind: "staged" | "activated"; copy: string }
)>;

const uuid = (x: unknown): x is string => typeof x === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(x);

/** The runtime verifies the physical name and authorizes the logical tenant separately. */
export function creationJournal(value: CreationJournal): CreationJournal {
  const { plan, shard, schema, id, phase, copy } = value;
  if (plan !== "single-v1" || typeof shard !== "string" || !shard || !uuid(id) ||
      typeof schema !== "string" || !/^[a-f0-9]{64}$/.test(schema)) throw new Error("Invalid range creation identity");
  if ((phase === "claim" || phase === "stage") && copy === null) return { plan, shard, schema, id, phase, copy };
  if ((phase === "activate" || phase === "published") && uuid(copy)) return { plan, shard, schema, id, phase, copy };
  throw new Error("Invalid range creation phase");
}

/** Return null on a conflict or an impossible order. Exact retries, including late
 * acknowledgements, return the original object so they cannot open a write turn. */
export function advanceCreation(j: CreationJournal, ack: CreationAck): CreationJournal | null {
  if (ack.ok !== true || ack.plan !== j.plan || ack.shard !== j.shard || ack.schema !== j.schema || ack.id !== j.id) return null;
  if (ack.kind === "claimed") return j.phase === "claim" ? { ...j, phase: "stage", copy: null } : j;
  if (j.phase === "claim" || !uuid(ack.copy)) return null;
  if (ack.kind === "staged" && j.phase === "stage") return { ...j, phase: "activate", copy: ack.copy };
  if (j.copy !== ack.copy) return null;
  if (ack.kind === "staged") return j;
  if (ack.kind !== "activated") return null;
  return j.phase === "activate" ? { ...j, phase: "published" } : j;
}

/** Fixed for an enrollment. The receiver obtains its own identity locally and
 * reads the permit in the registration turn, never from an incoming RPC. */
export type CatalogScope = Readonly<DirLayoutRecord & {
  environment: string; bucket: number; storage: string; kind: string; schema: string;
}>;
export type LegacyProbe = CreationKey & Readonly<{ scope: CatalogScope; pristine: true }>;
export type CatalogRecord = CreationKey | "ordinary" | null;
export type ClaimEvidence = Readonly<{
  local: CatalogScope;
  permit: CatalogScope | null;
  probe: LegacyProbe | null;
  registration: CatalogRecord;
  reservation: CatalogRecord;
}>;

function sameScope(local: CatalogScope, other: CatalogScope | null) {
  return !!other && sameDirLayout(local, other) && local.environment === other.environment &&
    local.storage === other.storage && local.bucket === other.bucket &&
    local.kind === other.kind && local.schema === other.schema;
}

export function validCatalogScope(s: CatalogScope): boolean {
  return s.layout === "buckets" && isDirBuckets(s.n) && isDirIncarnation(s.incarnation) &&
    Number.isInteger(s.bucket) && s.bucket >= 0 && s.bucket < s.n &&
    typeof s.environment === "string" && !!s.environment && uuid(s.storage) &&
    typeof s.kind === "string" && !!s.kind && !s.kind.includes(":") && s.kind !== "global" && s.kind !== "auth" &&
    typeof s.schema === "string" && /^[a-f0-9]{64}$/.test(s.schema);
}

/** A trusted issuer pins a prepared scope outside the bucket. Neither an
 * unprepared bucket nor a different lifetime can consume that message. */
export function canEnableCatalog(local: CatalogScope, prepared: CatalogScope | null, target: CatalogScope): boolean {
  return validCatalogScope(local) && sameScope(local, prepared) && sameScope(local, target);
}

function matches(key: CreationKey, row: CatalogRecord) {
  return !!row && row !== "ordinary" && row.shard === key.shard && row.id === key.id &&
    row.plan === key.plan && row.schema === key.schema;
}

/** Decide after all awaits, in the same guarded turn as both inserts. Only an
 * explicit pair of absences permits insertion. This decision is never an ack. */
export function catalogClaim(request: CreationJournal, evidence: ClaimEvidence): "insert" | "replay" | null {
  const j = creationJournal(request);
  const { local, permit, probe, registration, reservation } = evidence;
  const separator = j.shard.indexOf(":");
  if (j.phase !== "claim" || !validCatalogScope(local) || local.schema !== j.schema ||
      separator < 1 || separator === j.shard.length - 1 || j.shard.slice(0, separator) !== local.kind ||
      wellFormed(j.shard) !== j.shard ||
      bucketOf(j.shard, local.n) !== local.bucket || !sameScope(local, permit) ||
      probe?.pristine !== true || !sameScope(local, probe.scope) || !matches(j, probe)) return null;
  if (registration === null && reservation === null) return "insert";
  return matches(j, registration) && matches(j, reservation) ? "replay" : null;
}

/** The initial binding on one physical copy. A later fence, generation or plan
 * permanently disqualifies this record from first-creation retries. */
export type InitialOwner = CreationKey & Readonly<{ copy: string; state: "staging" | "serving" }>;

/** A stage can allocate a copy only on pristine storage. Activation never creates
 * anything. The runtime checks the full binding before passing an existing row. */
export function advanceOwner(before: InitialOwner | null, request: CreationJournal, fresh: () => string): InitialOwner | null {
  const { plan, shard, id, schema, phase, copy } = creationJournal(request);
  if (phase !== "stage" && phase !== "activate") return null;
  if (!before) {
    if (phase !== "stage") return null;
    const value = fresh();
    if (!uuid(value)) throw new Error("Invalid initial owner copy");
    return { plan, shard, id, schema, copy: value, state: "staging" };
  }
  if (before.plan !== plan || before.id !== id || before.schema !== schema || before.shard !== shard || !uuid(before.copy) ||
      (before.state !== "staging" && before.state !== "serving")) return null;
  if (phase === "stage") return before;
  if (before.copy !== copy) return null;
  return before.state === "serving" ? before : { ...before, state: "serving" };
}
