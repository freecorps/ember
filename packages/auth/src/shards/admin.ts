/**
 * What the Worker asks every Auth shard at N > 1 (docs/design/auth-sharding.md §7.2, §9, #217 c6): each call bounded
 * and failing alone, a shard that does not answer reported (`missingShards`), never answered for by another one and
 * never read as "nothing there" (gotcha 23). Light: no Better Auth import (`lazy.ts` reads it).
 */
import type { AdminUser, ShardUsersPage, UserListQuery, UserPosition } from "../admin.ts";
import type { EncryptedStatus } from "../reencrypt.ts";
import type { AuthKeyStatus } from "../refresh/keys.ts";
import type { AuthDeadline } from "./flag.ts";

/** One fan-out call's bound (D-95): a shard that does not answer within it is reported, never waited on. */
export const SHARD_CALL_MS = 2_000;

export type ShardAnswer<T> = { shard: number; ok: true; value: T } | { shard: number; ok: false; error: string };

/** `f` on each of the N shards in parallel, each call bounded (`deadline`: a test's gate, else `ms`) and failing alone. */
export function eachShard<T>(n: number, f: (k: number) => Promise<T>, deadline?: () => Promise<unknown> | undefined, ms = SHARD_CALL_MS): Promise<ShardAnswer<T>[]> {
  return Promise.all(
    Array.from({ length: n }, async (_, k): Promise<ShardAnswer<T>> => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const gate = deadline?.() ?? new Promise((r) => (timer = setTimeout(r, ms)));
      const late = gate.then(() => {
        throw new Error(`Auth shard ${k} did not answer in time`);
      });
      late.catch(() => undefined);
      try {
        return { shard: k, ok: true, value: await Promise.race([f(k), late]) };
      } catch (e) {
        return { shard: k, ok: false, error: e instanceof Error ? e.message : String(e) };
      } finally {
        clearTimeout(timer);
      }
    }),
  );
}

/** Events per second over the last minute, in memory (a restart starts again at 0): nothing is written to count it. */
export class WindowRate {
  #start = 0;
  #count = 0;
  #last = 0;
  constructor(readonly windowMs = 60_000) {}
  #roll(now: number): void {
    if (now - this.#start < this.windowMs) return;
    const windows = Math.floor((now - this.#start) / this.windowMs);
    this.#last = windows === 1 ? this.#count : 0;
    this.#count = 0;
    this.#start += windows * this.windowMs;
  }
  note(now: number): void {
    this.#roll(now);
    this.#count++;
  }
  rate(now: number): number {
    this.#roll(now);
    const overlap = Math.max(0, 1 - (now - this.#start) / this.windowMs);
    return (this.#last * overlap + this.#count) / (this.windowMs / 1000);
  }
}

/** One Auth shard's line of `GET /api/_ember/auth/status` at N > 1 (§9, §15 row 13). */
export interface AuthShardStatus extends AuthKeyStatus {
  shard: number;
  /** The Durable Object's id (hex), to find the shard in Cloudflare's dashboard and logs. */
  objectId: string;
  /** Users homed here (absent without a user table) and the uniqueness directory's entries, counted at `countedAt`, at most every 5 minutes. */
  users?: number;
  directoryEntries: number;
  countedAt: number;
  /** Directory entries pending longer than the timeout (§5.2): a reservation whose request never finished. */
  directoryPending: number;
  /** Messages waiting in this shard's queues to the other shards (§5.2), and the queues failing for over a minute. */
  outboxDepth: number;
  stuckQueues: Array<{ target: number; since: number; attempts: number; error: string | null }>;
  /** This feed's window in pages (§7.2), while the shard serves Worker refresh. */
  feedPages?: number;
  /** `sensitive` session checks (`lookupSession` by session id) per second over the last minute, in memory. */
  sensitiveRate: number;
  /** 503 answers (AUTH_BUSY, AuthRemoteUnavailable) this object gave since it started (#407). */
  authBusy: number;
  /** With profile sync (the runtime's outbox): rows waiting to leave, and the app shards this shard sends to. */
  syncOutboxDepth?: number;
  syncTargets?: { shards: string[]; truncated: boolean };
  /** #217 c6d (§11.1): the N, hint and fingerprint of the `EMBER_AUTH_PLACE_KEY` this shard first booted with (never the key). */
  bootShards?: number;
  bootHint?: string;
  placeKeyFp?: string;
  /** Why this shard serves nothing (`AuthShardsChanged`); `mergeStatus` lists such a shard in `missingShards`. */
  shardsChanged?: string;
}

/** The status hook's answer at N > 1: the whole tier's key fields, each shard's, and the shards that did not answer. */
export type ShardedAuthStatus = AuthKeyStatus & {
  shards: AuthShardStatus[];
  /** A shard that serves nothing (`AuthShardsChanged`, #217 c6d) is missing too, with its boot record's N and fingerprint, and a transaction saved halfway. */
  missingShards?: Array<{ shard: number; error: string; bootShards?: number; bootHint?: string; placeKeyFp?: string; savedHalfway?: AuthKeyStatus["savedHalfway"] }>;
  /** #217 c6c (B-1 on #419): the serving isolate's static set's fingerprint (`staticFingerprint`), null without one. */
  staticJwks?: string | null;
  /** Where that set comes from (C-2 on #419): the `jwks` option in code, `EMBER_AUTH_JWKS`, or none. */
  staticSource?: "settings" | "env" | null;
};

const GRANT_RANK: Record<AuthKeyStatus["grantKey"], number> = { ok: 0, absent: 1, unreadable: 2 };
const grantKeyOf = (g: unknown): AuthKeyStatus["grantKey"] => (typeof g === "string" && Object.hasOwn(GRANT_RANK, g) ? (g as AuthKeyStatus["grantKey"]) : "unreadable");

/**
 * The whole tier's status from each shard's (§7.2, §7.3). An answer is read for the shard it was asked of: one naming
 * another shard, or none (an older build), is missing. `wrappedUnder` is the oldest generation, or null when any shard is
 * missing or has none (the CLI deletes a generation only then: never on a partial answer); `grantKey` the worst shard's
 * (an unknown value is `unreadable`). Only when every shard answered: `sessions` and `reconfirmRate` summed,
 * `beyondSupportedScale` any shard's, `getSession` on only when every shard serves it (a partial sum is never a
 * total). `claimsVersion` is the lowest answering shard's record, every shard's from the same config (a deploy's
 * boot may leave one apart: each shard's line keeps its own), with `open` and `previousOpen` ORed over the shards that
 * answered: with `missingShards`, a missing shard's rollout is not in it. Shards are listed with the highest
 * reconfirmation rate first (§7.2).
 */
export function mergeStatus(answers: ShardAnswer<AuthShardStatus>[]): ShardedAuthStatus {
  const shards: AuthShardStatus[] = [];
  const missing: NonNullable<ShardedAuthStatus["missingShards"]> = [];
  for (const a of answers) {
    if (!a.ok) missing.push({ shard: a.shard, error: a.error });
    else if (a.value.shard !== a.shard) {
      const got = typeof a.value.shard === "number" ? `AuthMisrouted: Auth shard ${a.shard} answered as shard ${a.value.shard}` : `Auth shard ${a.shard} answered without its shard lines (an older @freecorps/ember-auth)`;
      missing.push({ shard: a.shard, error: got });
    } else if (typeof a.value.shardsChanged === "string") {
      const { bootShards, bootHint, placeKeyFp, savedHalfway } = a.value;
      missing.push({ shard: a.shard, error: `AuthShardsChanged: ${a.value.shardsChanged}`, ...(bootShards === undefined ? {} : { bootShards }), ...(bootHint === undefined ? {} : { bootHint }), ...(placeKeyFp === undefined ? {} : { placeKeyFp }), ...(savedHalfway === undefined ? {} : { savedHalfway }) });
    } else shards.push({ ...a.value, grantKey: grantKeyOf(a.value.grantKey), wrappedUnder: typeof a.value.wrappedUnder === "number" ? a.value.wrappedUnder : null });
  }
  // A shard that serves nothing still answered (its line is in `missing`): the tier's status says why (#217 c6d).
  if (!shards.length && !missing.some((m) => m.error.startsWith("AuthShardsChanged: "))) throw Object.assign(new Error(`AuthRemoteUnavailable: no Auth shard answered (${missing.map((m) => `${m.shard}: ${m.error}`).join("; ")})`), { code: "AuthRemoteUnavailable" });
  const gens = shards.map((s) => s.wrappedUnder);
  const has = <K extends keyof AuthShardStatus>(k: K) => shards.filter((s) => s[k] !== undefined);
  const cvs = has("claimsVersion").map((s) => s.claimsVersion!);
  const gs = has("getSession").map((s) => s.getSession!);
  const off = gs.find((g) => !g.on);
  const rate = (s: AuthShardStatus) => s.reconfirmRate ?? 0;
  const whole = missing.length === 0;
  const encrypted = whole ? mergeEncrypted(shards) : null;
  return {
    grantKey: shards.length ? shards.reduce<AuthKeyStatus["grantKey"]>((w, s) => (GRANT_RANK[s.grantKey] > GRANT_RANK[w] ? s.grantKey : w), "ok") : "unreadable",
    wrappedUnder: !whole || gens.some((g) => g === null) ? null : Math.min(...(gens as number[])),
    ...(encrypted ? { encrypted } : {}),
    ...(cvs.length ? { claimsVersion: { ...cvs[0]!, open: cvs.some((c) => c.open), previousOpen: cvs.some((c) => c.previousOpen) } } : {}),
    ...(whole && has("sessions").length ? { sessions: shards.reduce((t, s) => t + (s.sessions ?? 0), 0) } : {}),
    ...(whole && has("reconfirmRate").length ? { reconfirmRate: shards.reduce((t, s) => t + rate(s), 0), beyondSupportedScale: shards.some((s) => s.beyondSupportedScale === true) } : {}),
    ...(whole && gs.length ? { getSession: off ?? { on: true } } : {}),
    shards: [...shards].sort((a, b) => rate(b) - rate(a) || a.shard - b.shard),
    ...(missing.length ? { missingShards: missing } : {}),
  };
}

/** Every shard's `encrypted` as one (#299): summed, as far as the shard furthest behind; null when a shard has none. */
function mergeEncrypted(shards: AuthShardStatus[]): EncryptedStatus | null {
  const all = shards.map((s) => s.encrypted);
  if (!all.length || !all.every((e) => e !== undefined)) return null;
  const under: Record<string, number> = {};
  for (const e of all) for (const [g, n] of Object.entries(e.under)) under[g] = (under[g] ?? 0) + n;
  const state = (["counting", "waiting", "moving", "done"] as const).find((s) => all.some((e) => e.state === s))!;
  const movesAt = Math.max(...all.map((e) => e.movesAt ?? 0));
  // A generation is of no use only where it is of none to every shard that has values under it.
  const unreadable = Object.keys(under).map(Number).filter((g) => all.every((e) => !e.under[g] || e.unreadable?.includes(g)));
  const countedAt = Math.min(...all.map((e) => e.countedAt ?? 0));
  return { newest: Math.min(...all.map((e) => e.newest)), under, state, ...(unreadable.length && state !== "counting" ? { unreadable } : {}), ...(movesAt ? { movesAt } : {}), ...(countedAt ? { countedAt } : {}), ...(all.some((e) => e.inCookies) ? { inCookies: true } : {}) };
}

/** `EmberAuthHook.status` at N > 1 (both entry points): every shard's `authStatus()` (`deadline`: a test's gate), merged. */
export function tierStatus(layout: { n: number; deadline?: (of: AuthDeadline) => Promise<unknown> | undefined }, status: (k: number) => Promise<AuthKeyStatus>): Promise<ShardedAuthStatus> {
  return eachShard(layout.n, (k) => status(k) as Promise<AuthShardStatus>, layout.deadline && (() => layout.deadline!("status"))).then(mergeStatus);
}

/** The dashboard's user list at N > 1 (§9): a page, the opaque cursor of the next, and the shards that did not answer. */
export type TierUsers = { users: AdminUser[]; total?: number; next: string | null; shards: number; missingShards?: Array<{ shard: number; error: string }> };
/** `admin.users`' answer without `partial` (D-105): N = 1's, whole, at every N. */
export type WholeUsers = { users: AdminUser[]; total: number; next: number | null };

/**
 * §9: the most rows one page at N > 1 holds in the isolate that merges it, all shards together: an offset page's
 * N × (offset + limit) (`/admin/list-users`, `admin.users` without `partial`), a cursor page's N × (limit + 1).
 */
export const LIST_DEPTH = 10_000;

const coded = (code: string, message: string) => Object.assign(new Error(`${code}: ${message}`), { code });
/**
 * SQLite's ascending order of stored values (every merge of rows the shards sorted): NULL first, then numbers, then
 * text by its code points (BINARY over UTF-8), never JavaScript's UTF-16 order.
 */
export const sqliteOrder = (a: unknown, b: unknown): number => {
  if (a === b || (a == null && b == null)) return 0;
  if (a == null || b == null) return a == null ? -1 : 1;
  if (typeof a !== typeof b) return typeof a === "number" ? -1 : 1;
  if (typeof a === "number") return a < (b as number) ? -1 : 1;
  const [x, y] = [[...String(a)], [...String(b)]];
  for (let i = 0; i < Math.min(x.length, y.length); i++) if (x[i] !== y[i]) return x[i]!.codePointAt(0)! - y[i]!.codePointAt(0)!;
  return x.length - y.length;
};
// `createdAt` is NOT NULL (Better Auth's `required`): a NULL one has no place in the walk (its row-value test is NULL).
const isPosition = (p: unknown): p is UserPosition => Array.isArray(p) && p.length === 2 && (typeof p[0] === "string" || typeof p[0] === "number") && typeof p[1] === "string";

/** The cursor: base64url of `{ v: 1, n, s, p }`, each shard's position (null: from its start). Never chooses a route. */
function decodeCursor(c: string, n: number, s: number | null): Array<UserPosition | null> {
  let v: { v?: unknown; n?: unknown; s?: unknown; p?: unknown };
  try {
    v = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(c.replaceAll("-", "+").replaceAll("_", "/")), (ch) => ch.charCodeAt(0))));
  } catch {
    throw coded("AuthBadCursor", "the cursor is not one this list answered");
  }
  if (v?.v !== 1 || v.n !== n || v.s !== s || !Array.isArray(v.p) || v.p.length !== n || !v.p.every((p) => p === null || isPosition(p))) {
    throw coded("AuthBadCursor", `the cursor is not one this list answered (${n} Auth shards, ${s === null ? "every shard" : `shard ${s}`})`);
  }
  return v.p as Array<UserPosition | null>;
}
const encodeCursor = (o: { n: number; s: number | null; p: Array<UserPosition | null> }) =>
  btoa(String.fromCharCode(...new TextEncoder().encode(JSON.stringify({ v: 1, ...o })))).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");

type Layout = { n: number; deadline?: (of: AuthDeadline) => Promise<unknown> | undefined };
type PageOf = (k: number, o: { q?: string; limit: number; after: UserPosition | null }) => Promise<ShardUsersPage>;

/**
 * Each shard asked (`asked`) for its page, each call bounded and failing alone: the pages that answered, each user with
 * its position, merged by `(createdAt, id)` descending in SQLite's order, and the shards that did not. An answer
 * stamped for another shard, or whose positions do not match its users one for one, is a shard missing: never merged,
 * never in a cursor. None answering is `AuthRemoteUnavailable`.
 */
async function askShards(layout: Layout, asked: (k: number) => boolean, ask: (k: number) => Promise<ShardUsersPage>) {
  const answers = await eachShard(layout.n, (k) => (asked(k) ? ask(k) : Promise.resolve(null)), layout.deadline && (() => layout.deadline!("users")));
  const got = new Map<number, ShardUsersPage>();
  const missing: Array<{ shard: number; error: string }> = [];
  for (const a of answers.filter((x) => asked(x.shard))) {
    if (!a.ok) missing.push({ shard: a.shard, error: a.error });
    else if (a.value?.shard !== a.shard) missing.push({ shard: a.shard, error: `AuthMisrouted: Auth shard ${a.shard} answered as shard ${String(a.value?.shard)}` });
    else if (!Array.isArray(a.value.users) || !Array.isArray(a.value.at) || a.value.at.length !== a.value.users.length || !a.value.at.every(isPosition)) missing.push({ shard: a.shard, error: `AuthBadAnswer: Auth shard ${a.shard} answered a page whose positions do not match its users` });
    else got.set(a.shard, a.value);
  }
  const named = () => missing.map((m) => `shard ${m.shard} (${m.error})`).join(", ");
  if (!got.size) throw coded("AuthRemoteUnavailable", `no Auth shard answered: ${named()}`);
  const rows = [...got].flatMap(([k, p]) => p.users.map((u, i) => ({ k, u, at: p.at[i] as UserPosition })));
  rows.sort((x, y) => sqliteOrder(y.at[0], x.at[0]) || sqliteOrder(y.at[1], x.at[1]));
  return { got, missing, rows, named, total: () => [...got.values()].reduce((t, p) => t + p.total, 0) };
}

/**
 * `EmberAuthHook.admin.users` at N > 1 (§9, both entry points). With `partial` (D-105: the runtime's endpoint, the
 * dashboard): each shard (or only `shard`) asked for `limit + 1` users after its own position in the cursor, merged, the
 * first `limit` kept. Each shard's position moves to its last row kept; a shard that did not answer keeps its own, so
 * its users come on a later page (out of the order) and are never skipped. `total` only when every shard asked answered
 * (a partial sum is never a total), an empty page with a shard missing is refused, never a "none", and the list ends
 * (`next` null) only when every shard showed its last user. A numeric offset is refused: the next page is `next`.
 * Without `partial`, N = 1's answer (`wholeUsers`).
 */
export async function tierUsers(layout: Layout, q: UserListQuery, page: PageOf): Promise<TierUsers | WholeUsers> {
  const { n } = layout;
  // `listUsers`' bounds (N = 1): 1 to 200, 50 when absent.
  const asked = Math.floor(Number(q.limit ?? 50));
  const limit = Number.isNaN(asked) ? 50 : Math.max(1, Math.min(200, asked));
  const s = q.shard ?? null;
  if (s !== null && !(Number.isInteger(s) && s >= 0 && s < n)) throw coded("AuthBadCursor", `shard must be one of the ${n} Auth shards (0 to ${n - 1})`);
  if (q.partial !== true) return wholeUsers(layout, q, limit, page);
  // A cursor page holds N × (per + 1) rows: within §9's bound, so at most 155 users a page at N = 64 (a page shorter
  // than `limit` still carries `next`).
  const per = Math.max(1, Math.min(limit, Math.floor(LIST_DEPTH / n) - 1));
  if (typeof q.cursor === "number" && q.cursor !== 0) throw coded("AuthBadCursor", "at N Auth shards the list pages by its cursor (the answer's `next`), not by an offset");
  const pos = typeof q.cursor === "string" && q.cursor ? decodeCursor(q.cursor, n, s) : Array<UserPosition | null>(n).fill(null);
  const mine = (k: number) => s === null || k === s;
  // One user more than the page: a shard that has none after its page is known to be done without another round trip.
  const { got, missing, rows, named, total } = await askShards(layout, mine, (k) => page(k, { ...(q.q ? { q: q.q } : {}), limit: per + 1, after: pos[k] ?? null }));
  const kept = rows.slice(0, per);
  if (!kept.length && missing.length) throw coded("AuthRemoteUnavailable", `no user on the ${got.size} Auth shard(s) that answered, and ${named()} did not: not an empty list`);
  const next = [...pos];
  for (const r of kept) next[r.k] = r.at;
  const done = !missing.length && [...got].every(([k, p]) => p.users.length <= per && kept.filter((r) => r.k === k).length === p.users.length);
  return {
    users: kept.map((r) => r.u),
    ...(missing.length ? { missingShards: missing } : { total: total() }),
    next: done ? null : encodeCursor({ n, s, p: next }),
    shards: n,
  };
}

/**
 * `admin.users` at N > 1 without `partial` (D-105): N = 1's answer and type, offsets included, or a throw. Each shard's
 * first `offset + limit` users merged (as `/admin/list-users`' scatter), within §9's 10,000 rows (`AuthListTooDeep`);
 * a shard missing is `AuthRemoteUnavailable`, never a partial page typed as whole. An opaque cursor or `shard` needs
 * `partial`.
 */
async function wholeUsers(layout: Layout, q: UserListQuery, limit: number, page: PageOf): Promise<WholeUsers> {
  if (typeof q.cursor === "string" && !/^\d*$/.test(q.cursor)) throw coded("AuthBadCursor", "an opaque cursor is `partial: true`'s");
  if (q.shard !== undefined) throw coded("AuthBadCursor", "`shard` is `partial: true`'s");
  const offset = Math.max(0, Math.floor(Number(q.cursor) || 0));
  if (layout.n * (offset + limit) > LIST_DEPTH) throw coded("AuthListTooDeep", `an offset page holds offset + limit users of each of the ${layout.n} Auth shards: at most ${LIST_DEPTH} in all (deeper, \`partial: true\`'s cursor, §9)`);
  const { missing, rows, named, total } = await askShards(layout, () => true, (k) => page(k, { ...(q.q ? { q: q.q } : {}), limit: offset + limit, after: null }));
  if (missing.length) throw coded("AuthRemoteUnavailable", `the whole list needs every Auth shard, and ${named()} did not answer (\`partial: true\` pages around it)`);
  const users = rows.slice(offset, offset + limit).map((r) => r.u);
  const all = total();
  return { users, total: all, next: offset + users.length < all ? offset + users.length : null };
}
