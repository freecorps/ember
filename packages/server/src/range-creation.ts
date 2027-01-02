// Directory and owner rules for first creation (#225). The plan name fixes generation, version,
// owner and epoch at 1 and the interval at [0, 65536). Never use this to restore.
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
