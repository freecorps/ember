// The shards `POST /api/_ember/auth/revoke` derives (#218 slice 7a′2, docs/design/catalog.md §7.2, K19, W22). "Sign
// out everywhere" is a security fan-out: it must reach every shard of the environment it can derive, whatever list the
// caller sends (a dashboard reading the registry's D1 snapshot misses every shard created since the `buckets` switch).
//
// - The source is the Auth DO (`revokeClaims`): per claim name, the values the user's tokens may carry that it knows,
//   read before the sessions are deleted: the payload Ember's tokens are minted from (`email`, `name`, `emailVerified`,
//   `sid`, `org` with the memberships), with `ember.claims` run over the same session rows. For every kind declared with
//   `fromAuth(<claim>)`, each value names a shard `<kind>:<value>`. A kind whose claim it does not know is `underived`,
//   one it knows in part `partial`: never guessed, never reported complete.
// - A derived shard is cut only once the catalog holds it, so a revocation never creates a shard: `dirGet` on its
//   bucket in the `buckets` layout (skipped where the root's occupancy says the kind has no row; then `global:main`'s
//   legacy table while it is still served, i.e. during `migrate`'s pause before `open`), the legacy table (`legacyHas`)
//   in the `global` layout. A candidate the catalog does not hold is counted `uncataloged` (a shard serving the user
//   before its registration commits is one: the catalog-lag residual); a lookup that cannot answer leaves it
//   `unresolved`; a root that reports a loss for a derived kind, or cannot say, sets `lossy`. All reported, none cut.
// - Nothing here comes from the request: the user id the endpoint already took names the user, and the Auth DO and the
//   catalog name the shards.

import { bucketOf, compareCodePoints, type DirLayout } from "@freecorps/ember-server";
import type { RpcBudget } from "./directory-merge.ts";

/** The most names one `legacyHas` call takes. */
export const LEGACY_HAS_MAX = 500;
/** The most values of one claim the runtime derives from: an answer with more is taken as not known (`underived`). */
export const DERIVED_VALUES_MAX = 1_000;
/** Catalog lookups and cuts in flight at once. */
export const REVOKE_IN_FLIGHT = 16;

/** What the derivation reads: the catalog of the layout the endpoint knows. Each call throws when it cannot answer. */
export interface RevokeCatalog {
  /** The `buckets` layout this Worker knows (its secret), or null: the `global` layout. */
  layout: DirLayout | null;
  /** The names of `shards` (at most {@link LEGACY_HAS_MAX}) `global:main`'s legacy table holds; `"moved"` once it moved (W5). */
  legacy(shards: string[]): Promise<string[] | "moved">;
  /** Whether bucket `b` holds `shard`'s row (`dirGet`). */
  bucket(b: number, shard: string): Promise<boolean>;
  /** The root's occupancy of kind `grp`: the buckets that may hold its rows, and whether it reports an unacknowledged loss. */
  occupancy(grp: string): Promise<{ lossy: boolean; buckets: ReadonlySet<number> }>;
}

export interface DerivedTargets {
  /** The derived shards the catalog holds (each one handed to `cut` as soon as it was found), in code-point order. */
  shards: string[];
  /** Per `fromAuth` kind whose claim the Auth DO knows: how many of its shards the catalog holds. */
  derived: Record<string, number>;
  /** The `fromAuth` kinds whose claim the Auth DO does not know, sorted: nothing was derived for them. */
  underived: string[];
  /** Derived kinds whose claim the Auth DO knows only in part (a source it could not read whole): shards may be missed. */
  partial: string[];
  /** Per kind, the derived candidates the catalog does not hold: not cut (cutting would create them; a shard serving
   *  the user before its registration commits is one of them, catalog §7.2's catalog-lag residual). */
  uncataloged: Record<string, number>;
  /** Derived shards whose existence could not be checked (a lookup failed, or the invocation's budget ran out): not cut. */
  unresolved: string[];
  /** The root reports an unacknowledged loss for one of the derived kinds, or could not be asked: a lost row may hide a shard. */
  lossy?: true;
}

/** The `fromAuth` kinds of the app's functions (components included), by claim name. */
export function fromAuthKinds(fns: Iterable<{ shard: unknown }>): Map<string, string[]> {
  const by = new Map<string, Set<string>>();
  for (const f of fns) {
    const s = f.shard as { kind?: unknown; fromClaim?: unknown } | null;
    if (!s || typeof s.kind !== "string" || typeof s.fromClaim !== "string") continue;
    let kinds = by.get(s.fromClaim);
    if (!kinds) by.set(s.fromClaim, (kinds = new Set()));
    kinds.add(s.kind);
  }
  return new Map([...by].map(([claim, kinds]) => [claim, [...kinds].sort()]));
}

/**
 * The Auth DO's `claims` answer as the derivation takes it: a claim whose value is not a list of at most
 * {@link DERIVED_VALUES_MAX} strings is left out (not known), so a malformed or oversized answer derives nothing for it.
 */
export function knownClaims(raw: unknown): Record<string, string[]> | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  const out: Record<string, string[]> = {};
  for (const [claim, values] of Object.entries(raw)) {
    if (Array.isArray(values) && values.length <= DERIVED_VALUES_MAX && values.every((v) => typeof v === "string")) out[claim] = values as string[];
  }
  return out;
}

/** Runs `f` over `items`, at most `n` at a time. */
export async function eachLimited<T>(items: readonly T[], n: number, f: (x: T) => Promise<void>): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < items.length) await f(items[next++]!);
  };
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, worker));
}

/**
 * The shards to cut for a user (catalog §7.2): `kinds` from {@link fromAuthKinds}, `claims` from the Auth DO
 * ({@link knownClaims}; undefined: nothing known, every kind `underived`) and the claims it knows only in part
 * (`partial`), `valid` the endpoint's shard-name check. Each shard the catalog holds is handed to `cut` as soon as it is
 * found, so the budget goes to cuts before more lookups. Every catalog call spends `budget`; one it cannot spend leaves
 * its shards `unresolved`.
 */
export async function deriveRevokeTargets(o: {
  kinds: Map<string, string[]>;
  claims: Record<string, string[]> | undefined;
  partial?: readonly string[];
  valid: (shard: string) => boolean;
  catalog: RevokeCatalog;
  budget: RpcBudget;
  cut: (shard: string) => Promise<void>;
}): Promise<DerivedTargets> {
  const derived: Record<string, number> = {};
  const underived = new Set<string>();
  const partial = new Set<string>();
  const kindOf = new Map<string, string>();
  for (const [claim, kinds] of o.kinds) {
    const values = o.claims?.[claim];
    for (const kind of kinds) {
      if (!values) {
        underived.add(kind);
        continue;
      }
      derived[kind] ??= 0;
      if (o.partial?.includes(claim)) partial.add(kind);
      // A shard name the endpoint refuses (a value with a space, too long) cannot exist: nothing to cut there.
      for (const v of values) if (v && o.valid(`${kind}:${v}`)) kindOf.set(`${kind}:${v}`, kind);
    }
  }
  const names = [...kindOf.keys()].sort(compareCodePoints);
  // One state per name, so the sets the answer reports are exact.
  const state = new Map<string, "found" | "absent" | "unresolved">();
  const found = async (s: string) => {
    state.set(s, "found");
    await o.cut(s);
  };
  let lossy = false;
  /** `list`'s names the legacy table holds, cut; the others absent. A moved table holds none when `movedIsNone`. */
  const fromLegacy = async (list: string[], movedIsNone: boolean) => {
    for (let i = 0; i < list.length; i += LEGACY_HAS_MAX) {
      const chunk = list.slice(i, i + LEGACY_HAS_MAX);
      let held: string[] | "moved" | null = null;
      if (o.budget.take()) held = await o.catalog.legacy(chunk).catch(() => null);
      if (held === null || (held === "moved" && !movedIsNone)) {
        for (const s of chunk) state.set(s, "unresolved");
        continue;
      }
      const has = new Set(held === "moved" ? [] : held);
      for (const s of chunk) if (!has.has(s)) state.set(s, "absent");
      await eachLimited(chunk.filter((s) => has.has(s)), REVOKE_IN_FLIGHT, found);
    }
  };
  const layout = o.catalog.layout;
  if (names.length && layout) {
    // Each derived kind's occupancy (a loss is per kind): a failed or unbudgeted call counts as lossy, and while
    // lossy no bucket is skipped. Otherwise a bucket the root does not list for the kind holds none of its rows (§4.5).
    const occupied = new Map<string, ReadonlySet<number> | null>();
    for (const kind of new Set(kindOf.values())) {
      const occ = o.budget.take() ? await o.catalog.occupancy(kind).catch(() => null) : null;
      if (!occ || occ.lossy) lossy = true;
      occupied.set(kind, occ && !occ.lossy ? occ.buckets : null);
    }
    const missing: string[] = [];
    await eachLimited(names, REVOKE_IN_FLIGHT, async (s) => {
      const b = bucketOf(s, layout.n);
      const occ = occupied.get(kindOf.get(s)!);
      if (occ && !occ.has(b)) return void missing.push(s);
      if (!o.budget.take()) return void state.set(s, "unresolved");
      const has = await o.catalog.bucket(b, s).catch(() => null);
      if (has === null) state.set(s, "unresolved");
      else if (has) await found(s);
      else missing.push(s);
    });
    // `migrate`'s pause before `open`: a legacy row may not be copied yet. Once moved, the buckets are the catalog (W5).
    if (missing.length) await fromLegacy(missing.sort(compareCodePoints), true);
  } else if (names.length) {
    await fromLegacy(names, false);
  }
  const shards = names.filter((s) => state.get(s) === "found");
  for (const s of shards) derived[kindOf.get(s)!]! += 1;
  const uncataloged: Record<string, number> = {};
  for (const s of names) if (state.get(s) === "absent") uncataloged[kindOf.get(s)!] = (uncataloged[kindOf.get(s)!] ?? 0) + 1;
  const unresolved = names.filter((s) => state.get(s) === "unresolved");
  return { shards, derived, underived: [...underived].sort(), partial: [...partial].sort(), uncataloged, unresolved, ...(lossy ? { lossy: true as const } : {}) };
}
