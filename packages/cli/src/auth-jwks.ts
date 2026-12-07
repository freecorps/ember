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
  const which = r.ordered ? `the ${r.kept} newest of ${r.total} keys` : `${r.kept} of ${r.total} keys (the set came without its order: its first and last, then from the end)`;
  return `EMBER_AUTH_JWKS holds ${which} (Cloudflare caps a secret at 5 KB); the Worker verifies a token signed with another key through the Auth DO`;
}
