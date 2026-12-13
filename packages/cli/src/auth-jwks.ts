// The `EMBER_AUTH_JWKS` secret (`ember keys rotate`, `ember deploy`): the Worker's verifier starts from it, so its
// first verifications need no Auth DO round trip. Cloudflare caps a Worker variable or secret at 5 KB (Free and Paid,
// developers.cloudflare.com/workers/platform/limits/), about 36 Ed25519 keys, so it holds the newest keys that fit
// under a budget: a key it lacks is verified through the Auth DO (one fetch per isolate, `verify-core.ts`), never
// refused. contracts.md "Key rotation".

/** Bytes `EMBER_AUTH_JWKS` may hold (UTF-8 of `{"keys":[...]}`), safely under Cloudflare's 5 KB. */
export const EMBER_AUTH_JWKS_BUDGET = 4_800;

/** A JWKS as the Auth DO answered it: `order: "newest-first"` from an Auth DO with #298, absent otherwise. */
export type JwksAnswer = { keys: Array<Record<string, unknown>>; order?: unknown };

export type EmbeddedJwks = {
  /** The secret's value, null when not even one key fits (nothing is written). */
  text: string | null;
  kept: number;
  total: number;
  /** The set said its order (newest first); otherwise its order is unknown. */
  ordered: boolean;
  /** N Auth shards: the shards merged one key each in turn (`embeddedJwksOf`). */
  shards?: number;
};

/**
 * The value to write: as many keys as fit in `budget` bytes of `{"keys":[...]}` (UTF-8). A set marked
 * `order: "newest-first"` (by the Auth DO that ordered it, carried in the set) gives its newest keys, the signing key
 * first. A set without the mark is in an unknown order (Better Auth's own `/jwks`, an older Auth DO or runtime, a
 * rollback: table order, in which the signing key is the first row after #298 moved it there, the last before), so
 * its first and its last key always go in, then the others from the end; they are written in the set's order.
 */
export function embeddedJwks(set: JwksAnswer, budget = EMBER_AUTH_JWKS_BUDGET): EmbeddedJwks {
  const keys = set.keys;
  const ordered = set.order === "newest-first";
  const n = keys.length;
  const priority = ordered ? keys.map((_, i) => i) : n <= 1 ? keys.map((_, i) => i) : [n - 1, 0, ...Array.from({ length: n - 2 }, (_, j) => n - 2 - j)];
  return fit(keys, priority, ordered, budget);
}

/** A JWK's public members only (B-3 on #419): a private one (`d`, `p`, `q`, `dp`, `dq`, `qi`, `k`, `oth`) never goes into `EMBER_AUTH_JWKS`. */
const PUBLIC_JWK = ["kty", "crv", "x", "y", "n", "e", "kid", "alg", "use", "key_ops"];
/** Kept in the key's own member order: a set without private members is written byte for byte as answered. */
export const publicJwk = (k: Record<string, unknown>) => Object.fromEntries(Object.entries(k).filter(([m]) => PUBLIC_JWK.includes(m)));

/**
 * The value to write from a rotation or JWKS answer. At N Auth shards (`shards`, #217 c6c, auth-sharding.md §7.1) whose
 * every line says its order: each shard's live key first, then each shard's next key in turn (by rank: each shard's
 * next newest), written in that order, stopping at the budget; a key left out is fetched by `kid` from its shard. A
 * line marked `static` (a partial emergency's missing shard, its keys the Worker's current `EMBER_AUTH_JWKS`, which
 * held them all) is taken in that set's order. A line without its order (an older Auth DO) leaves the union's order
 * unknown: `embeddedJwks` of it unordered (a top-level `order` ignored: the union has none), never a cut on a guessed order.
 * Every key keeps its public members only (`publicJwk`, B-3 and C-n3 on #419), whatever path wrote it. Without `shards`
 * (N = 1): `embeddedJwks`, as before.
 */
export function embeddedJwksOf(answer: JwksAnswer & { shards?: unknown }, budget = EMBER_AUTH_JWKS_BUDGET): EmbeddedJwks {
  if (!Array.isArray(answer.shards)) return embeddedJwks(answer, budget);
  const set = { ...answer, keys: answer.keys.map(publicJwk) };
  const lines = set.shards as Array<{ kids?: unknown; order?: unknown; static?: unknown }>;
  // A per-shard interleave has no union order, whatever a top-level `order` says (Mira 4905818188): cut it unordered.
  if (!lines.every((l) => (l.order === "newest-first" || l.static === true) && Array.isArray(l.kids))) return embeddedJwks({ keys: set.keys }, budget);
  const at = new Map(set.keys.map((k, i) => [String(k.kid), i]));
  const ranks = lines.map((l) => (l.kids as unknown[]).flatMap((kid) => at.get(String(kid)) ?? []));
  const priority: number[] = [];
  for (let r = 0; ranks.some((x) => r < x.length); r++) for (const x of ranks) if (r < x.length) priority.push(x[r]!);
  const rest = set.keys.flatMap((_, i) => (priority.includes(i) ? [] : [i]));
  return { ...fit(set.keys, [...priority, ...rest], true, budget), shards: lines.length };
}

/** As many keys as fit, taken in `priority` order: written in that order when `ordered`, else in the set's order. */
function fit(keys: Array<Record<string, unknown>>, priority: number[], ordered: boolean, budget: number): EmbeddedJwks {
  const n = keys.length;
  let text: string | null = null;
  let kept = 0;
  for (let i = 1; i <= priority.length; i++) {
    const take = priority.slice(0, i);
    const chosen = ordered ? take : [...take].sort((a, b) => a - b);
    const next = JSON.stringify({ keys: chosen.map((j) => keys[j]) });
    if (Buffer.byteLength(next, "utf8") > budget) break;
    text = next;
    kept = i;
  }
  return { text, kept, total: n, ordered };
}

/** The log line for a set that was not written whole (what was written, or that nothing was), or null. */
export function embeddedJwksNote(r: EmbeddedJwks): string | null {
  if (r.kept === r.total) return null;
  if (r.kept === 0) return `no key fits in EMBER_AUTH_JWKS (Cloudflare caps a secret at 5 KB): it was not written; the Worker verifies through the Auth DO`;
  const which = r.shards
    ? `${r.kept} of the ${r.total} keys of ${r.shards} Auth shards (each shard's live key first, then by rank: each shard's next newest)`
    : r.ordered
      ? `the ${r.kept} newest of ${r.total} keys`
      : `${r.kept} of ${r.total} keys (the set came without its order: its first and last, then from the end)`;
  return `EMBER_AUTH_JWKS holds ${which} (Cloudflare caps a secret at 5 KB); the Worker verifies a token signed with another key through the Auth DO`;
}
