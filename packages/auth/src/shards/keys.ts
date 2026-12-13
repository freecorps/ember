/**
 * Key operations at N Auth shards (docs/design/auth-sharding.md §7.1, §7.3, §15 row 12, #217 c6c): a rotation (plain,
 * once, emergency) and the JWKS read run on every shard, each call bounded and failing alone. The answer is whole or
 * thrown: a shard that did not answer, answered another shard's keys or did not confirm an emergency fails the call
 * (`AuthRemoteUnavailable`, naming it, with the answering shards' lines), never a partial answer read as done. Light: no
 * Better Auth import (`lazy.ts` reads it).
 */
import type { OrderedJwks, RotatedJwks } from "../refresh/keys.ts";
import type { RotatedKeys } from "../refresh/emergency.ts";
import { eachShard } from "./admin.ts";
import type { AuthDeadline } from "./flag.ts";

/** A rotation's call bound: the shard wakes (its boot re-wraps its key material), mints and orders its keys. */
export const ROTATE_CALL_MS = 10_000;

type Layout = { n: number; deadline?: (of: AuthDeadline) => Promise<unknown> | undefined };

/**
 * M-2 on #419: at N > 1 an emergency rotation needs the caller's opt-in (`shards: true`), which only a caller that reads
 * a partial failure's lines sends (`ember keys rotate` at level 38). Without it the call is refused before any shard is
 * asked: an older CLI would read a partial emergency's failure as "run --resume", which would publish the keys of a
 * shard that never rotated. `code` `cli_outdated` (the runtime's 400, which an older CLI reads as "nothing changed").
 */
export function needsShardsOptIn(): Error {
  return Object.assign(
    new Error("AuthCliOutdated: at N Auth shards an emergency rotation must be asked with { shards: true } by a caller that handles a shard that did not rotate (update @freecorps/ember-cli); nothing was changed"),
    { code: "cli_outdated" },
  );
}

/**
 * One shard's line (§15 row 12): its generation, its published `kids` (newest first with `order`, as its set said),
 * and an emergency's deleted kids and new grant key.
 */
export type RotatedShard = {
  shard: number;
  wrappedUnder: number | null;
  kids: string[];
  order?: "newest-first";
  replayed?: true;
  deletedKids?: string[];
  grantKid?: string;
  /**
   * A failed emergency only (M-1 on #419): the shard's public keys, so the CLI can rewrite `EMBER_AUTH_JWKS` without the
   * deleted ones while a shard is missing. `static: true`: a missing shard's line, its keys those of the Worker's own
   * static set (already published), never confirmed live.
   */
  keys?: Array<Record<string, unknown>>;
  static?: true;
};

type Missing = Array<{ shard: number; error: string }>;

/** Every shard's set, or `AuthRemoteUnavailable` naming the shards that failed, with the lines of the ones that answered. */
async function onEveryShard<T extends OrderedJwks>(layout: Layout, call: (k: number) => Promise<T>, check: (v: T, k: number) => string | null, ms?: number) {
  const answers = await eachShard(layout.n, call, layout.deadline && (() => layout.deadline!("keys")), ms);
  const got: Array<{ shard: number; value: T }> = [];
  const missing: Missing = [];
  for (const a of answers) {
    const why = a.ok ? check(a.value, a.shard) : a.error;
    if (why === null && a.ok) got.push({ shard: a.shard, value: a.value });
    else missing.push({ shard: a.shard, error: why ?? "no answer" });
  }
  return { got, missing };
}

/** A shard's set holds only keys whose `kid` names it (§7.1): another shard's set is that shard misrouted, never merged. */
function ownKeys(set: OrderedJwks, k: number, shardOfKid: (kid: unknown) => number): string | null {
  if (!Array.isArray(set?.keys)) return `Auth shard ${k} answered no key set`;
  const other = set.keys.find((key) => shardOfKid(key.kid) !== k);
  return other ? `AuthMisrouted: Auth shard ${k} answered key ${String(other.kid)} of shard ${shardOfKid(other.kid)}` : null;
}

const lineOf = (shard: number, r: RotatedJwks): RotatedShard => ({
  shard,
  wrappedUnder: typeof r.wrappedUnder === "number" ? r.wrappedUnder : null,
  kids: r.keys.map((key) => String(key.kid)),
  ...(r.order === "newest-first" ? { order: r.order } : {}),
  ...(r.replayed === true ? { replayed: true as const } : {}),
  ...(Array.isArray(r.deletedKids) ? { deletedKids: r.deletedKids } : {}),
  ...(typeof r.grantKid === "string" ? { grantKid: r.grantKid } : {}),
});

const unavailable = (what: string, missing: Missing, extra: object) =>
  Object.assign(new Error(`AuthRemoteUnavailable: ${what} needs every Auth shard, and shard ${missing.map((m) => `${m.shard} (${m.error})`).join(", ")} failed`), {
    code: "AuthRemoteUnavailable",
    missingShards: missing,
    ...extra,
  });

/**
 * `EmberAuthHook.rotateKeys`/`rotateKeysOnce` at N > 1 (§7.3): `rotate(k)` on every shard (the run's rotation id makes a
 * re-run replay the shards that rotated). Whole: the keys of every shard, shard by shard; `wrappedUnder` the oldest
 * generation (absent when a shard has none); `shards` each one's line; an emergency confirmed only when every shard
 * confirmed it (`deletedKids` their union). Otherwise `AuthRemoteUnavailable`, whose `shards` say what the answering
 * ones did: an emergency re-run rotates them again, an accepted cost in an incident.
 */
export async function tierRotate(
  layout: Layout,
  rotate: (k: number) => Promise<RotatedJwks>,
  o: { emergency: boolean; shardOfKid: (kid: unknown) => number; staticJwks?: () => { keys?: unknown } | null },
): Promise<RotatedKeys> {
  const what = o.emergency ? "the emergency key rotation" : "the key rotation";
  const { got, missing } = await onEveryShard(
    layout,
    rotate,
    (r, k) => ownKeys(r, k, o.shardOfKid) ?? (o.emergency && (r.emergency !== true || !Array.isArray(r.deletedKids)) ? `Auth shard ${k} did not confirm the emergency (an older @freecorps/ember-auth)` : null),
    ROTATE_CALL_MS,
  );
  const shards = got.map((g) => lineOf(g.shard, g.value));
  if (missing.length) throw unavailable(what, missing, { shards: o.emergency ? emergencyLines(got, missing, o) : shards });
  const gens = shards.map((s) => s.wrappedUnder);
  return {
    keys: got.flatMap((g) => g.value.keys as Array<Record<string, unknown>>),
    ...(shards.length > 0 && gens.every((g) => g !== null) ? { wrappedUnder: Math.min(...(gens as number[])) } : {}),
    ...(shards.every((s) => s.replayed) ? { replayed: true as const } : {}),
    ...(o.emergency ? { emergency: true as const, deletedKids: shards.flatMap((s) => s.deletedKids ?? []), embeddedJwksStale: true as const } : {}),
    shards,
  };
}

/**
 * A failed emergency's lines (M-1 on #419): each answering shard's with its public keys, and each missing shard's from
 * the Worker's static set (`EMBER_AUTH_JWKS`, its keys by their kid's shard), marked `static`. The CLI rewrites
 * `EMBER_AUTH_JWKS` from them without the deleted keys, so the leaked ones stop being trusted while a shard is down, and
 * the missing shards' published keys stay in it (a cold isolate keeps verifying their tokens without an Auth RPC).
 */
function emergencyLines(got: Array<{ shard: number; value: RotatedJwks }>, missing: Missing, o: { shardOfKid: (kid: unknown) => number; staticJwks?: () => { keys?: unknown } | null }): RotatedShard[] {
  let known: Array<Record<string, unknown>> = [];
  try {
    const set = o.staticJwks?.();
    if (Array.isArray(set?.keys)) known = set.keys as Array<Record<string, unknown>>;
  } catch {
    // An unreadable static set: the missing shards' lines are empty (their keys fetched by kid), never a failed answer.
  }
  const lines: RotatedShard[] = got.map((g) => ({ ...lineOf(g.shard, g.value), keys: g.value.keys as Array<Record<string, unknown>> }));
  for (const m of missing) {
    const keys = known.filter((k) => o.shardOfKid(k.kid) === m.shard);
    lines.push({ shard: m.shard, wrappedUnder: null, kids: keys.map((k) => String(k.kid)), keys, static: true });
  }
  return lines.sort((a, b) => a.shard - b.shard);
}

/**
 * `EmberAuthHook.jwks` at N > 1 (§7.1, D-80's rule for the public `/jwks`): every shard's set, read from it, shard by
 * shard, with each shard's line; a shard that fails fails the read, never a partial set.
 */
export async function tierJwks(layout: Layout, read: (k: number) => Promise<OrderedJwks>, shardOfKid: (kid: unknown) => number): Promise<OrderedJwks & { shards: Array<Pick<RotatedShard, "shard" | "kids" | "order">> }> {
  const { got, missing } = await onEveryShard(layout, read, (set, k) => ownKeys(set, k, shardOfKid));
  const shards = got.map((g) => ({ shard: g.shard, kids: g.value.keys.map((key) => String(key.kid)), ...(g.value.order === "newest-first" ? { order: g.value.order } : {}) }));
  if (missing.length) throw unavailable("the JWKS", missing, { shards });
  return { keys: got.flatMap((g) => g.value.keys), shards };
}
