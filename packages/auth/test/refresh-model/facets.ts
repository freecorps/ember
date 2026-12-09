/**
 * The model's searches (docs/design/auth-refresh.md §8): one BFS per facet, each enabling the actors and steps of one
 * part of the design within its bounds, so that every search is exhaustive within its bounds. The facets are grouped
 * by part: the protocol, the assembly, and the combinations review A asked for, whose parts cross (boots with keys,
 * folds with two isolates, `signingKey()`'s steps with the prune, the colo cache with a revocation) or whose steps and
 * clocks no other facet reaches (slides and org switches, RPC failures, clocks past R and K). `JOBS` packs them into
 * CI jobs, each under 2 minutes.
 * Each seeded bug runs on the facet that reaches it, with the invariants its counterexample may break (§8's list).
 */
import { S, type Act, type Boot, type Config, type Inv } from "./model.ts";

type Facet = Omit<Config, "bugs" | "name"> & { name: string };

const base = { sessions: 1, isolates: 1, skews: [0], deltas: [1, 3], maxGrants: 2 } as const;
/** The DO path in one step and Worker refreshes, whose waits fetch what they need inline (D-b11, D-b20). */
const worker: Act[] = ["token", "refresh"];

export const PROTOCOL: Facet[] = [
  // Revocations, user writes and a shortened expiry; the isolate's clock behind by S.
  { ...base, name: "revoke", skews: [-S], maxWrites: 2, horizon: 8, actions: [...worker, "signOut", "userUpdate", "shorten"] },
  // Pages closing under a snapshot: filler rows, a revocation, open and closed copies, truncated runs; no time passes.
  { ...base, name: "pages", maxWrites: 4, horizon: 0, actions: ["refresh", "fetch", "noise", "signOut"] },
  // Two isolates, one behind and one ahead: a grant derived in one, refreshed in the other.
  { ...base, name: "two-isolates", isolates: 2, skews: [-S, S], maxWrites: 1, horizon: 7, actions: [...worker, "signOut"] },
  // The DO path's separate steps (safe point, session read, final check) with writes between them.
  { ...base, name: "token-steps", maxWrites: 2, horizon: 7, actions: ["tokenSteps", "refresh", "signOut", "userUpdate"] },
  // Interleaved transactions: open, other writes meanwhile, commit or crash; the safe point and the output gate, with
  // grants issued under an open transaction kept beside the older one.
  { ...base, name: "interleave", maxWrites: 2, horizon: 7, actions: [...worker, "interleave", "crash", "signOut", "signIn"] },
  // Planned key rotations (`k:`); background fetches delivered late, `signingKey()` in its two steps; stability
  // checked (I13).
  { ...base, name: "keys", maxWrites: 1, horizon: 7, actions: [...worker, "fetch", "async", "rotate"], i13: true },
  // An emergency rotation (`kx:`, a new `Kr`) while an isolate holds the deleted key; fetches at any point.
  { ...base, name: "emergency", maxWrites: 1, horizon: 7, actions: [...worker, "fetch", "emergency"] },
  // Claims version bumps and their rollouts.
  { ...base, name: "claims", maxWrites: 2, horizon: 10, deltas: [1, 4], actions: [...worker, "bump"] },
  // `client-fresh`, a `{ subject }` revocation and the retry that must succeed (I14), I9.
  { ...base, name: "fresh", maxWrites: 0, horizon: 12, actions: [...worker, "fresh", "member"] },
  // A forged grant and a poisoned colo entry (MACs).
  { ...base, name: "forge", sessions: 2, maxWrites: 0, horizon: 2, actions: [...worker, "fetch", "forge", "poison", "colo"] },
  // `--auth-secret` rotations by the CLI, `Kr` created before or after the first (I15).
  { ...base, name: "secrets", maxWrites: 0, horizon: 0, actions: ["secrets"] },
  // Q12 (docs/design/get-session-worker.md §7): Worker `/get-session` answers from `b` beside `/token`'s refreshes, with
  // user writes, a sign-out and DO answers that slide once due (I17).
  { ...base, name: "get-session", maxWrites: 2, horizon: 10, actions: [...worker, "gs", "signOut", "userUpdate"] },
  // A boot whose output config hides a name (G11: W = 0); `updateAge` past the horizon, so no slide bounds the grants.
  { ...base, name: "get-session-hide", maxWrites: 1, horizon: 10, updateAge: 30, actions: ["token", "gs", "hide"] },
  // Q12 turned off and back on at the DO (a G5 condition, a plugin's init, a rollback: review A of #364, B1 and B2) with
  // a hide, in each order of the three boots; the clock in steps of 3 ticks (B = 6: a step lands past it).
  { ...base, name: "get-session-q12", maxWrites: 3, horizon: 10, deltas: [3], updateAge: 30, actions: ["token", "gs", "hide", "q12"] },
];

export const ASSEMBLY: Facet[] = [
  // Folds into the spill, its cap, prunes, filters, cached pages, grants derived across folds; stability checked (I13).
  { ...base, name: "spill", maxWrites: 5, horizon: 9, deltas: [9], actions: [...worker, "fetch", "noise", "signOut", "prune"], i13: true },
  // A filter cached before more folds (filter pinning); no time passes.
  { ...base, name: "filters", maxWrites: 6, horizon: 0, actions: ["refresh", "fetch", "noise", "signOut"] },
  // Prune step 3's gate: a burst folds two pages, a grant, its revocation in an exact page, a quiet period, one prune.
  { ...base, name: "prune-gate", maxWrites: 7, horizon: 9, deltas: [9], actions: ["token", "refresh", "noise", "signOut", "prune"] },
  // A planned rotation whose `k:` row is folded into the spill while an isolate holds the retired key; I13 checked.
  { ...base, name: "spill-keys", maxWrites: 5, horizon: 7, deltas: [7], actions: ["refresh", "fetch", "noise", "rotate"], i13: true },
  // Boots: trigger re-creates, mode off and on, pre-feed releases, coverage changes, with fetches and colo copies across
  // them; stability checked (I13).
  {
    ...base,
    name: "mode",
    maxWrites: 2,
    horizon: 6,
    actions: [...worker, "boot", "signOut", "fetch", "colo"],
    boots: ["recreate", "off", "on", "preKeep", "preRebuild", "cov"] satisfies Boot[],
    i13: true,
  },
  // A rollback to a pre-feed release, with and without a table rebuild, then the roll-forward: one more write than `mode`.
  { ...base, name: "rebuild", maxWrites: 3, horizon: 8, actions: [...worker, "boot", "signOut"], boots: ["preKeep", "preRebuild", "on"] satisfies Boot[] },
];

/**
 * The combinations review A asked for (b2-8): parts of the design two at a time, and the steps and clocks no other facet
 * reaches.
 */
export const COMBINATIONS: Facet[] = [
  // The same with two sessions (one's transaction open while the other's grants refresh), on a shorter clock.
  { ...base, name: "interleave-2s", sessions: 2, maxWrites: 2, horizon: 4, actions: [...worker, "interleave", "crash", "signOut", "signIn"] },
  // Long clocks: past reconfirmAfter (R = 24, check 6). K is not modeled: a key fetch may happen at any time, which
  // includes the background refetch at K.
  { ...base, name: "long", maxWrites: 1, horizon: 28, deltas: [3, 9, 17], actions: [...worker, "fetch", "signOut", "userUpdate"] },
  // DO renewals that write no row or a session row (a slide, an org switch, a shortened expiry): stability (I13).
  { ...base, name: "renewals", maxWrites: 2, horizon: 8, actions: [...worker, "org", "slide", "shorten"], i13: true },
  // Keys across boots: a rotation, an emergency rotation, mode off and on, a trigger re-create, with fetches.
  {
    ...base,
    name: "keys-boots",
    maxWrites: 2,
    horizon: 4,
    actions: [...worker, "fetch", "rotate", "emergency", "boot"],
    boots: ["recreate", "off", "on"] satisfies Boot[],
  },
  // `signingKey()`'s safe point and its page as separate steps with a prune between them (b2, B1): a revocation, a
  // quiet period past feedRetention, one write into the next page, the prune; an RPC failure loses an answer.
  { ...base, name: "key-prune", maxWrites: 2, horizon: 9, deltas: [9], actions: ["token", "refresh", "fetch", "async", "rpcFail", "signOut", "noise", "prune"] },
  // Two isolates, one behind and one ahead, across folds: a grant derived in one, refreshed in the other.
  { ...base, name: "two-isolates-folds", isolates: 2, skews: [-S, S], maxWrites: 4, horizon: 1, actions: [...worker, "noise", "signOut"] },
  // The colo cache over a revocation and the clock: copies put, got, poisoned (a page with no valid MAC).
  { ...base, name: "colo", maxWrites: 1, horizon: 7, actions: [...worker, "fetch", "colo", "poison", "signOut"] },
];

/**
 * Restrictions of a shipped facet that a seed needs so that its counterexample is the one it is about (each explores a
 * subset of its parent's states, so the parent's clean run covers its clean run): bug 3 refreshes its grant only after
 * the crash; bug 26 creates `Kr` only after the first rotation.
 */
export const SEED_ONLY: Facet[] = [
  { ...base, name: "interleave-crash", maxWrites: 2, horizon: 7, actions: [...worker, "interleave", "crash", "signOut", "signIn"], quietTx: true },
  { ...base, name: "secrets-late", maxWrites: 0, horizon: 0, actions: ["secrets"], krAfter: 1 },
];

/**
 * The CI jobs (§8: each under 2 minutes). A job is a budget unit, not a part of the design: the facets above are
 * grouped by part; the jobs pack them so that each takes at most ≈ 65 s on CI's runner (≈ 1.5× the dev laptop), 60 %
 * of the budget with room for runner variance. Every facet is in exactly one job (`model.test.ts` checks it). CI time
 * in seconds per facet, from run 47969811224, in the comments.
 */
const JOB_LAYOUT: Array<[string, string[]]> = [
  // 17.1 + 0.1 + 4.6 + 15.3 + 14.5 + 10.7 + 0.5 + 0 = 62.8
  ["protocol", ["revoke", "pages", "two-isolates", "token-steps", "claims", "fresh", "forge", "secrets"]],
  // 25.9 + 9.0 + 19.5 + 4.0 = 58.4
  ["keys", ["keys", "emergency", "keys-boots", "key-prune"]],
  // 15.9 + 18.0 + 31.5 = 65.4
  ["boots", ["mode", "rebuild", "renewals"]],
  // 27.4 + 1.0 + 22.2 = 50.6
  ["assembly", ["spill", "filters", "prune-gate"]],
  // 23.2 + 14.2 + 18.8 = 56.2: orderings over time (an open transaction, long clocks, a fold under a held key)
  ["sequences", ["interleave", "long", "spill-keys"]],
  // 48.0 + 2.6 + 6.0 = 56.6: more than one actor (two sessions, two isolates, the shared colo cache)
  ["actors", ["interleave-2s", "two-isolates-folds", "colo"]],
  // 19.6 + 1.4 + 0.7 = 21.7 on the dev laptop (not yet measured on CI): Q12's body bound (I17)
  ["get-session", ["get-session", "get-session-hide", "get-session-q12"]],
];
const FACETS = [...PROTOCOL, ...ASSEMBLY, ...COMBINATIONS];
export const JOBS: Array<[string, Facet[]]> = JOB_LAYOUT.map(([job, names]) => [job, names.map((n) => facetOf(n))]);
/** Every shipped facet's name (each must be in exactly one job). */
export const FACET_NAMES: string[] = FACETS.map((f) => f.name);

export interface SeededBug {
  n: number;
  what: string;
  facet: string;
  breaks: Inv[];
  /** The faults the seed turns on, when more than bug `n` itself (a compound seed). */
  faults?: number[];
}

/**
 * Seeded faults that must find **nothing**: one layer of a defence in depth removed while another still holds. Each runs
 * a complete search. Faults 34 and 35 are not bugs of §8's list; they only build bug 5's compound seed (fault 37 is bug
 * 9's page half, fault 36 the B1 order).
 */
export interface MaskedSeed {
  what: string;
  facet: string;
  faults: number[];
}

export const BUGS: SeededBug[] = [
  { n: 1, what: "a feed check that skips u:<sub>", facet: "revoke", breaks: ["I2", "I1"] },
  { n: 2, what: "iat taken from the Worker clock", facet: "revoke", breaks: ["I3"] },
  { n: 3, what: "a grant issued from a DO answer produced before its commit, with a crash in between", facet: "interleave-crash", breaks: ["I6"] },
  { n: 4, what: "a stale feed treated as fresh (the age check removed)", facet: "revoke", breaks: ["I1"] },
  {
    n: 5,
    what: "a key cache that ignores the kx: entry of an emergency rotation, with the emergency keeping Kr and writing no k: row (compound: §4.3's Kr replacement and k: grace each mask it alone)",
    facet: "emergency",
    breaks: ["I7"],
    faults: [5, 34, 35],
  },
  { n: 6, what: "the safe point read after the session read in /token", facet: "token-steps", breaks: ["I1", "I2"] },
  { n: 7, what: "a safe head that ignores the open transaction", facet: "interleave", breaks: ["I8", "I1", "I3"] },
  { n: 8, what: "a prune that deletes rows inside a page, with a cached page kept", facet: "spill", breaks: ["I8", "I16"] },
  { n: 9, what: "a cached grant accepted without its MAC", facet: "forge", breaks: ["I5", "I6"] },
  { n: 9, what: "a page accepted without its MAC (fault 37: bug 9's page half, a poisoned colo page that omits a revocation)", facet: "colo", breaks: ["I1", "I3", "I8"], faults: [37] },
  { n: 10, what: "a Worker iat allowed below the grant's", facet: "fresh", breaks: ["I9"] },
  { n: 11, what: "a session UPDATE trigger that ignores a shortened expiresAt", facet: "revoke", breaks: ["I4"] },
  { n: 12, what: "a boot after a pre-feed rollback that rebuilt a table keeps the epoch", facet: "rebuild", breaks: ["I1", "I3"] },
  { n: 13, what: "the DO keeps serving pages after a mode-off boot dropped the triggers, epoch kept", facet: "mode", breaks: ["I12", "I1", "I3"] },
  { n: 14, what: "a Worker that ignores RefreshDisabled and keeps its last snapshot alive", facet: "mode", breaks: ["I12", "I1", "I3"] },
  { n: 15, what: "the epoch bumped on an atomic trigger re-create", facet: "mode", breaks: ["I13"] },
  { n: 16, what: "a cap prune that drops rows without folding them into the spill", facet: "spill", breaks: ["I13", "I1", "I8"] },
  { n: 17, what: "a page's at = read time while the head is held back by an open transaction", facet: "interleave-2s", breaks: ["I1", "I3", "I8"] },
  { n: 18, what: "an open copy of an older page combined with a newer head", facet: "pages", breaks: ["I8", "I1"] },
  { n: 19, what: "a key cache that ignores the spill after a fold moved the key's row there", facet: "spill-keys", breaks: ["I7"] },
  { n: 20, what: "client-fresh served by the Worker path", facet: "fresh", breaks: ["I14"] },
  { n: 21, what: "an HTTP 401 with revoked retried without fresh", facet: "fresh", breaks: ["I14"] },
  { n: 22, what: "an older spill filter used with a newer floor", facet: "filters", breaks: ["I8", "I1"] },
  { n: 23, what: "the head of a truncated response adopted", facet: "pages", breaks: ["I8", "I1"] },
  { n: 24, what: "a missing page treated as empty for a grant below it", facet: "pages", breaks: ["I8", "I1"] },
  { n: 25, what: "iat' rounded up instead of down", facet: "revoke", breaks: ["I3"] },
  { n: 26, what: "Kr re-wrapped neither at boot nor by rotateJwks, Kr created after the first rotation", facet: "secrets-late", breaks: ["I15"] },
  { n: 27, what: "the claims-version check skipped", facet: "claims", breaks: ["I2"] },
  { n: 28, what: "a prune that deletes page(head)", facet: "spill", breaks: ["I16", "I1"] },
  { n: 29, what: "a Worker-issued grant's at set to the Worker's clock, refreshed in the other isolate", facet: "two-isolates", breaks: ["I1", "I3"] },
  { n: 30, what: "the retired-key grace measured from when the isolate first saw the k: row", facet: "keys", breaks: ["I7"] },
  { n: 31, what: "the DO path's final check skipped, a sign-out between the session read and the answer", facet: "token-steps", breaks: ["I3"] },
  { n: 32, what: "prune step 3 run while folded pages remain", facet: "prune-gate", breaks: ["I8", "I1"] },
  { n: 33, what: "a grant two claims versions behind accepted after its turn in the earlier rollout", facet: "claims", breaks: ["I2"] },
  { n: 36, what: "signingKey()'s page built from a safe point a prune overtook (the first b2 code, B1): page(head) below the new floor, empty, closed, MAC-valid", facet: "key-prune", breaks: ["I1", "I3", "I8"] },
  { n: 38, what: "the Worker answers /get-session without check 8 (a body after a user write)", facet: "get-session", breaks: ["I17", "I1", "I3"] },
  { n: 39, what: "b not replaced on a DO renewal (the old rows after a write the renewal saw)", facet: "get-session", breaks: ["I17"] },
  { n: 40, what: "a due slide served (the DO's expiresAt moves past the body's)", facet: "get-session", breaks: ["I17"] },
  { n: 41, what: "a hide recorded with a rollout's W instead of 0 (a hidden name served after the DO's boot)", facet: "get-session-hide", breaks: ["I17"] },
  { n: 42, what: "Q12 back on with no new epoch and W null (the toggle rule first): a body from before it was off served (B1, D-70)", facet: "get-session-q12", breaks: ["I17"] },
  { n: 43, what: "a body served under a snapshot whose claims version has no ~b suffix (Q12 off at the DO)", facet: "get-session-q12", breaks: ["I17"] },
  { n: 44, what: "Q12 off at the DO keeps the claims version's ~b suffix (a plugin's init disabling /get-session)", facet: "get-session-q12", breaks: ["I17"] },
];

export const MASKED: MaskedSeed[] = [
  { what: "bug 5 alone: masked by the Kr replacement (§4.3), by design", facet: "emergency", faults: [5] },
  { what: "an emergency rotation that keeps Kr, the kx: check on: masked by that check", facet: "emergency", faults: [34] },
  { what: "bug 5 with an emergency that keeps Kr: masked by the k: grace of the same commit (§4.2)", facet: "emergency", faults: [5, 34] },
];

export function facetOf(name: string): Facet {
  const f = [...PROTOCOL, ...ASSEMBLY, ...COMBINATIONS, ...SEED_ONLY].find((x) => x.name === name);
  if (!f) throw new Error(`no facet named ${JSON.stringify(name)}`);
  return f;
}
export const configOf = (f: Facet, bugs: number[] = []): Config => ({ ...f, bugs });
