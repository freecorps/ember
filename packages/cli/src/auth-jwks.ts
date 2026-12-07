// The `EMBER_AUTH_JWKS` secret (`ember keys rotate`, `ember deploy`): the Worker's verifier starts from it, so its
// first verifications need no Auth DO round trip. Cloudflare caps a Worker variable or secret at 5 KB (Free and Paid,
// developers.cloudflare.com/workers/platform/limits/), about 36 Ed25519 keys, so it holds the newest keys that fit
// under a budget: a key it lacks is verified through the Auth DO (one fetch per isolate, `verify-core.ts`), never
// refused. contracts.md "Key rotation".

/** Bytes `EMBER_AUTH_JWKS` may hold (UTF-8 of `{"keys":[...]}`), safely under Cloudflare's 5 KB. */
export const EMBER_AUTH_JWKS_BUDGET = 4_800;

/**
 * The value to write: the newest keys whose `{"keys":[...]}` fits in `budget` bytes, newest first. `newestFirst`: the
 * set comes newest first (an Auth DO with #298 says so); otherwise it is in table order, oldest first, and is read from
 * the end. `text` null: not even the newest key fits.
 */
export function embeddedJwks(keys: Array<Record<string, unknown>>, newestFirst: boolean, budget = EMBER_AUTH_JWKS_BUDGET): { text: string | null; kept: number; total: number } {
  const ordered = newestFirst ? keys : [...keys].reverse();
  let text: string | null = null;
  let kept = 0;
  for (let i = 1; i <= ordered.length; i++) {
    const next = JSON.stringify({ keys: ordered.slice(0, i) });
    if (Buffer.byteLength(next, "utf8") > budget) break;
    text = next;
    kept = i;
  }
  return { text, kept, total: keys.length };
}

/** The log line for a set that did not fit whole, or null. */
export function embeddedJwksNote(r: { kept: number; total: number }): string | null {
  if (r.kept === r.total) return null;
  return (
    `EMBER_AUTH_JWKS holds the ${r.kept} newest of ${r.total} keys (Cloudflare caps a secret at 5 KB); ` +
    `the Worker verifies a token signed with another key through the Auth DO`
  );
}
