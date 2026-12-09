// The shards `POST /api/_ember/auth/revoke` derives (#218 slice 7a′2, docs/design/catalog.md §7.2, K19, W22). "Sign
// out everywhere" is a security fan-out: it must reach every shard of the environment it can derive, whatever list the
// caller sends (a dashboard reading the registry's D1 snapshot misses every shard created since the `buckets` switch).
//
// - The source is the Auth DO: for each claim name, the values the user's tokens may carry that it knows (the user
//   row's `email` and `name`, `emailVerified`, and `org` from the memberships and the sessions' active organizations),
//   read before the sessions are deleted. For every kind declared with `fromAuth(<claim>)`, each value names a shard
//   `<kind>:<value>`. A kind whose claim the Auth DO does not know (a custom claim of `ember.claims`, `sid`, an older
//   auth package, a user row not found) is reported `underived`, never guessed.
// - A derived shard is cut only once the catalog holds it, so a revocation never creates a shard: `dirGet` on its
//   bucket in the `buckets` layout (then `global:main`'s legacy table while it is still served, i.e. during `migrate`'s
//   pause before `open`), the legacy table (`legacyHas`) in the `global` layout. A lookup that cannot answer leaves the
//   shard `unresolved` (reported, not cut); a root that reports an unacknowledged loss, or cannot say, sets `lossy`.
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

/** `global:main` refused the legacy table because the catalog moved into the buckets (W5): it holds nothing to add. */
export class LegacyMoved extends Error {
  override name = "LegacyMoved";
}

/** What the derivation reads: the catalog of the layout the endpoint knows. Each call throws when it cannot answer. */
export interface RevokeCatalog {
  /** The `buckets` layout this Worker knows (its secret), or null: the `global` layout. */
  layout: DirLayout | null;
  /** The names of `shards` (at most {@link LEGACY_HAS_MAX}) `global:main`'s legacy table holds; {@link LegacyMoved} once moved. */
  legacy(shards: string[]): Promise<string[]>;
  /** Whether bucket `b` holds `shard`'s row (`dirGet`). */
  bucket(b: number, shard: string): Promise<boolean>;
  /** Whether the root reports an unacknowledged loss (catalog §4.4) for the kind `grp`. */
  lossy(grp: string): Promise<boolean>;
}

export interface DerivedTargets {
  /** The derived shards the catalog holds: the ones to cut, in code-point order. */
  shards: string[];
  /** Per `fromAuth` kind whose claim the Auth DO knows: how many of its shards the catalog holds. */
  derived: Record<string, number>;
  /** The `fromAuth` kinds whose claim the Auth DO does not know, sorted: nothing was derived for them. */
  underived: string[];
  /** Derived shards whose existence could not be checked (a lookup failed, or the invocation's budget ran out): not cut. */
  unresolved: string[];
  /** The root reports an unacknowledged loss, or could not be asked: a lost row may hide a shard. */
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
 * ({@link knownClaims}; undefined: nothing known, every kind `underived`), `valid` the endpoint's shard-name check.
 * Every catalog call spends `budget`; one it cannot spend leaves its shards `unresolved`.
 */
export async function deriveRevokeTargets(o: { kinds: Map<string, string[]>; claims: Record<string, string[]> | undefined; valid: (shard: string) => boolean; catalog: RevokeCatalog; budget: RpcBudget }): Promise<DerivedTargets> {
  const derived: Record<string, number> = {};
  const underived = new Set<string>();
  const kindOf = new Map<string, string>();
  for (const [claim, kinds] of o.kinds) {
    const values = o.claims?.[claim];
    for (const kind of kinds) {
      if (!values) {
        underived.add(kind);
        continue;
      }
      derived[kind] ??= 0;
      // A shard name the endpoint refuses (a value with a space, too long) cannot exist: nothing to cut there.
      for (const v of values) if (v && o.valid(`${kind}:${v}`)) kindOf.set(`${kind}:${v}`, kind);
    }
  }
  const names = [...kindOf.keys()].sort(compareCodePoints);
  const found = new Set<string>();
  const unresolved: string[] = [];
  let lossy = false;
  /** `list`'s names the legacy table holds; a moved table holds none when `movedIsNone` (the buckets layout's fallback). */
  const fromLegacy = async (list: string[], movedIsNone: boolean) => {
    for (let i = 0; i < list.length; i += LEGACY_HAS_MAX) {
      const chunk = list.slice(i, i + LEGACY_HAS_MAX);
      if (!o.budget.take()) {
        unresolved.push(...chunk);
        continue;
      }
      try {
        for (const s of await o.catalog.legacy(chunk)) if (kindOf.has(s)) found.add(s);
      } catch (e) {
        if (movedIsNone && e instanceof LegacyMoved) return;
        unresolved.push(...chunk);
      }
    }
  };
  const layout = o.catalog.layout;
  if (names.length && layout) {
    lossy = !o.budget.take() || (await o.catalog.lossy(kindOf.get(names[0]!)!).catch(() => true));
    const missing: string[] = [];
    await eachLimited(names, REVOKE_IN_FLIGHT, async (s) => {
      if (!o.budget.take()) return void unresolved.push(s);
      try {
        if (await o.catalog.bucket(bucketOf(s, layout.n), s)) found.add(s);
        else missing.push(s);
      } catch {
        unresolved.push(s);
      }
    });
    // `migrate`'s pause before `open`: a legacy row may not be copied yet. Once moved, global:main refuses (W5).
    if (missing.length) await fromLegacy(missing.sort(compareCodePoints), true);
  } else if (names.length) {
    await fromLegacy(names, false);
  }
  const shards = names.filter((s) => found.has(s));
  for (const s of shards) derived[kindOf.get(s)!]! += 1;
  return { shards, derived, underived: [...underived].sort(), unresolved: unresolved.sort(compareCodePoints), ...(lossy ? { lossy: true as const } : {}) };
}
