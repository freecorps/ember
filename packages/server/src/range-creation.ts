// Directory, catalog and owner rules for first creation (#225). The plan name fixes generation, version,
// owner and epoch at 1 and the interval at [0, 65536). Never use this to restore.
import { hex, hexToBytes } from "./sigv4.ts";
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

// The runtime separately checks the deployed kind and physical object.
function catalogName(shard: string) {
  if (typeof shard !== "string" || wellFormed(shard) !== shard) return false;
  const separator = shard.indexOf(":");
  return separator > 0 && separator < shard.length - 1 && !shard.startsWith("global:") && !shard.startsWith("auth:");
}

/** Each copy is self-contained except for the logical name in its primary key.
 * Ordinary names of an enrolled kind also need an explicit marker. */
export function catalogIdentity(record: Exclude<CatalogRecord, null>): ArrayBuffer {
  if (record === "ordinary") return new Uint8Array([0]).buffer;
  const { id, schema, shard } = creationJournal({ ...record, phase: "claim", copy: null });
  if (!catalogName(shard)) throw new Error("Invalid range catalog name");
  const bytes = new Uint8Array(49);
  bytes[0] = 1;
  bytes.set(hexToBytes(id.replaceAll("-", "")), 1);
  bytes.set(hexToBytes(schema), 17);
  return bytes.buffer;
}

function readIdentity(shard: string, blob: ArrayBuffer | null): CatalogRecord | undefined {
  if (blob === null) return null;
  if (!(blob instanceof ArrayBuffer)) return undefined;
  const bytes = new Uint8Array(blob);
  if (bytes.length === 1 && bytes[0] === 0) return "ordinary";
  if (bytes.length !== 49 || bytes[0] !== 1) return undefined;
  const raw = hex(bytes.subarray(1, 17));
  const id = raw.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5");
  if (!uuid(id)) return undefined;
  return { plan: "single-v1", shard, id, schema: hex(bytes.subarray(17)) };
}

type CatalogPair = Pick<ClaimEvidence, "registration" | "reservation">;

/** Project three reads of the same canonical name, before any writes. Only
 * a missing row is passed as null. A null result stops the entire turn.
 * The caller must still check both identities with the writer's rule. */
export function readCatalogRecords(shard: string, row: "present" | "absent" | "malformed",
  claim: ArrayBuffer | null, reservation: ArrayBuffer | null): CatalogPair | null {
  if (!catalogName(shard)) return null;
  if (row !== "present" && row !== "absent") return null;
  if ((row === "absent") !== (claim === null)) return null;
  const a = readIdentity(shard, claim), b = readIdentity(shard, reservation);
  if (a === undefined || b === undefined) return null;
  return { registration: a, reservation: b };
}

/** After enrollment and authority checks. A standalone ordinary report
 * requires "replay" and cannot insert. Neither case may replace a split name. */
export function ordinaryCatalogWrite(pair: CatalogPair): "insert" | "replay" | null {
  if (pair.registration === null && pair.reservation === null) return "insert";
  return pair.registration === "ordinary" && pair.reservation === "ordinary" ? "replay" : null;
}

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

/** Internal issuer record. Only an independent rollout can initialize an open
 * slot. A missing slot is never equivalent to an open one. */
export type CatalogIssue = Readonly<{ deployment: Omit<CatalogScope, "storage"> } & (
  { phase: "open"; target: null } | { phase: "pinned" | "confirmed"; target: CatalogScope }
)>;
export type CatalogProof = Readonly<{ inventory: CatalogScope | null; writersExcluded: boolean }>;

export type CatalogReply = Readonly<{ kind: "prepared" | "enabled"; scope: CatalogScope }>;
export type CatalogDecision = { phase: "open" | "confirmed" } | { phase: "pinned"; target: CatalogScope };
export interface CatalogTransport {
  prepared(): Promise<CatalogReply | null>;
  enable(target: CatalogScope): Promise<CatalogReply | null>;
}

/** One attempt. The adapter returns committed decisions only. The transport
 * reads existing preparation and delivers to an independently selected bucket.
 * A confirmed receipt says nothing about current bucket health. */
export async function resumeCatalogIssue(
  decide: (reply?: CatalogReply) => Promise<CatalogDecision | null>, io: CatalogTransport,
): Promise<boolean> {
  let decision = await decide();
  if (decision?.phase === "open") {
    const offer = await io.prepared();
    if (offer?.kind !== "prepared") return false;
    decision = await decide(offer);
  }
  if (decision?.phase === "pinned") {
    const receipt = await io.enable({ ...decision.target });
    if (receipt?.kind !== "enabled" || !sameScope(decision.target, receipt.scope)) return false;
    decision = await decide(receipt);
  }
  return decision?.phase === "confirmed";
}

function verifiedInventory(slot: CatalogIssue, proof: CatalogProof): CatalogScope | null {
  const { inventory } = proof;
  if (proof.writersExcluded !== true || !inventory || !validCatalogScope(inventory) ||
      !sameScope(inventory, { ...slot.deployment, storage: inventory.storage })) return null;
  if (slot.phase === "open") return slot.target === null ? inventory : null;
  return (slot.phase === "pinned" || slot.phase === "confirmed") && sameScope(inventory, slot.target) ? inventory : null;
}

/** Decide inside the external record's atomic update. A new object needs a
 * commit, the same object means replay, null refuses. Never send from here. */
export function advanceCatalogIssue(slot: CatalogIssue | null, proof: CatalogProof,
  reply: CatalogReply): CatalogIssue | null {
  if (!slot) return null;
  const inventory = verifiedInventory(slot, proof);
  if (!inventory) return null;
  if (reply.kind === "prepared") {
    if (!sameScope(inventory, reply.scope)) return null;
    if (slot.phase !== "open") return slot;
    return { deployment: { ...slot.deployment }, phase: "pinned", target: { ...inventory } };
  }
  if (reply.kind !== "enabled" || slot.phase === "open" || !sameScope(slot.target, reply.scope)) return null;
  return slot.phase === "confirmed" ? slot : { deployment: { ...slot.deployment }, phase: "confirmed", target: { ...slot.target } };
}

/** Use only a committed read. A receipt is historical and needs no new send. */
export function catalogIssueTarget(slot: CatalogIssue | null, proof: CatalogProof): CatalogScope | null {
  if (!slot || slot.phase !== "pinned" || !verifiedInventory(slot, proof)) return null;
  return { ...slot.target };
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
  if (j.phase !== "claim" || !validCatalogScope(local) || local.schema !== j.schema ||
      !catalogName(j.shard) || !j.shard.startsWith(local.kind + ":") ||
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
