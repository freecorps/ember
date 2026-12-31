// The keys of the objects that the runtime writes to an environment's replicas bucket (`.replicated()` tables in the pull
// layout, docs/design/replicated-snapshots.md §4.2), and the one place that says which keys are such.
//
// The runtime writes with these functions (`replicated-publish.ts`, `pull-failures.ts`), and `ember destroy` deletes only what
// `isReplicaKey` knows: a file bucket may have the same name. So a key takes its form here and nowhere else, and a new one
// gets its line in `KEYS`. A form that a released runtime wrote stays in `KEYS`: old buckets hold it.

/** @internal */
export const REPLICA_KEY_PREFIX = "rep/v1/";
/** @internal The one object that is written again and again; it names the snapshots and deltas. */
export const REPLICA_HEAD_KEY = `${REPLICA_KEY_PREFIX}head.json`;
/** @internal One object for each shard that cannot apply what is published. */
export const REPLICA_FAILED_PREFIX = `${REPLICA_KEY_PREFIX}failed/`;

/** `g`: the group (SHA-256 of its tables' manifests); `tl`: the lineage; `boot`: the incarnation that wrote it. */
type Part = { g: string; tl: readonly [gen: number, nonce: string]; boot: string };
const part = (p: Part): string => `${p.g}/${p.tl[0]}-${p.tl[1]}/${p.boot}`;

/** @internal `n` counts the boot's snapshots: a repair at the version of an earlier snapshot never reuses its keys (I-r1). */
export const replicaSnapKey = (p: Part & { seq: number; n: number; chunk: number }): string => `${REPLICA_KEY_PREFIX}snap/${part(p)}/${p.seq}-${p.n}/${p.chunk}.ndjson.gz`;
/** @internal */
export const replicaDeltaKey = (p: Part & { from: number; to: number }): string => `${REPLICA_KEY_PREFIX}delta/${part(p)}/${p.from}-${p.to}.ndjson.gz`;
/** @internal `shard`: `<kind>:<key>`; `hash`: the SHA-256 of that name. */
export const replicaFailedKey = (shard: string, hash: string): string => `${REPLICA_FAILED_PREFIX}${shard.slice(0, shard.indexOf(":"))}/${hash}.json`;

const INT = "(?:0|[1-9][0-9]*)";
const PART = `[0-9a-f]{64}/${INT}-[0-9a-f]{32}/[0-9a-f]{16}`;
const KEYS = [
  /^rep\/v1\/head\.json$/,
  new RegExp(`^rep/v1/snap/${PART}/${INT}-${INT}/${INT}\\.ndjson\\.gz$`),
  new RegExp(`^rep/v1/delta/${PART}/${INT}-${INT}\\.ndjson\\.gz$`),
  /^rep\/v1\/failed\/[A-Za-z][A-Za-z0-9_]{0,63}\/[0-9a-f]{64}\.json$/, // (the name of a shard kind: `NAME` in schema.ts)
];

/** @internal Whether `key` has, to its last character, a form that the runtime writes to a replicas bucket. */
export const isReplicaKey = (key: string): boolean => KEYS.some((k) => k.test(key));
