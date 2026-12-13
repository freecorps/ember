/**
 * What the Worker asks every Auth shard at N > 1 (docs/design/auth-sharding.md §7.2, §9, #217 c6): each call bounded
 * and failing alone, a shard that does not answer reported (`missingShards`), never answered for by another one and
 * never read as "nothing there" (gotcha 23). Light: no Better Auth import (`lazy.ts` reads it).
 */
import type { AuthKeyStatus } from "../refresh/keys.ts";
import type { AuthDeadline } from "./flag.ts";

/** One fan-out call's bound (D-95): a shard that does not answer within it is reported, never waited on. */
export const SHARD_CALL_MS = 2_000;

export type ShardAnswer<T> = { shard: number; ok: true; value: T } | { shard: number; ok: false; error: string };

/** `f` on each of the N shards in parallel, each call bounded (`deadline`: a test's gate, else 2 s) and failing alone. */
export function eachShard<T>(n: number, f: (k: number) => Promise<T>, deadline?: () => Promise<unknown> | undefined): Promise<ShardAnswer<T>[]> {
  return Promise.all(
    Array.from({ length: n }, async (_, k): Promise<ShardAnswer<T>> => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const gate = deadline?.() ?? new Promise((r) => (timer = setTimeout(r, SHARD_CALL_MS)));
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
}

/** The status hook's answer at N > 1: the whole tier's key fields, each shard's, and the shards that did not answer. */
export type ShardedAuthStatus = AuthKeyStatus & { shards: AuthShardStatus[]; missingShards?: Array<{ shard: number; error: string }> };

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
  const missing: Array<{ shard: number; error: string }> = [];
  for (const a of answers) {
    if (!a.ok) missing.push({ shard: a.shard, error: a.error });
    else if (a.value.shard !== a.shard) {
      const got = typeof a.value.shard === "number" ? `AuthMisrouted: Auth shard ${a.shard} answered as shard ${a.value.shard}` : `Auth shard ${a.shard} answered without its shard lines (an older @freecorps/ember-auth)`;
      missing.push({ shard: a.shard, error: got });
    } else shards.push({ ...a.value, grantKey: grantKeyOf(a.value.grantKey), wrappedUnder: typeof a.value.wrappedUnder === "number" ? a.value.wrappedUnder : null });
  }
  if (!shards.length) throw Object.assign(new Error(`AuthRemoteUnavailable: no Auth shard answered (${missing.map((m) => `${m.shard}: ${m.error}`).join("; ")})`), { code: "AuthRemoteUnavailable" });
  const gens = shards.map((s) => s.wrappedUnder);
  const has = <K extends keyof AuthShardStatus>(k: K) => shards.filter((s) => s[k] !== undefined);
  const cvs = has("claimsVersion").map((s) => s.claimsVersion!);
  const gs = has("getSession").map((s) => s.getSession!);
  const off = gs.find((g) => !g.on);
  const rate = (s: AuthShardStatus) => s.reconfirmRate ?? 0;
  const whole = missing.length === 0;
  return {
    grantKey: shards.reduce<AuthKeyStatus["grantKey"]>((w, s) => (GRANT_RANK[s.grantKey] > GRANT_RANK[w] ? s.grantKey : w), "ok"),
    wrappedUnder: !whole || gens.some((g) => g === null) ? null : Math.min(...(gens as number[])),
    ...(cvs.length ? { claimsVersion: { ...cvs[0]!, open: cvs.some((c) => c.open), previousOpen: cvs.some((c) => c.previousOpen) } } : {}),
    ...(whole && has("sessions").length ? { sessions: shards.reduce((t, s) => t + (s.sessions ?? 0), 0) } : {}),
    ...(whole && has("reconfirmRate").length ? { reconfirmRate: shards.reduce((t, s) => t + rate(s), 0), beyondSupportedScale: shards.some((s) => s.beyondSupportedScale === true) } : {}),
    ...(whole && gs.length ? { getSession: off ?? { on: true } } : {}),
    shards: [...shards].sort((a, b) => rate(b) - rate(a) || a.shard - b.shard),
    ...(missing.length ? { missingShards: missing } : {}),
  };
}

/** `EmberAuthHook.status` at N > 1 (both entry points): every shard's `authStatus()` (`deadline`: a test's gate), merged. */
export function tierStatus(layout: { n: number; deadline?: (of: AuthDeadline) => Promise<unknown> | undefined }, status: (k: number) => Promise<AuthKeyStatus>): Promise<ShardedAuthStatus> {
  return eachShard(layout.n, (k) => status(k) as Promise<AuthShardStatus>, layout.deadline && (() => layout.deadline!("status"))).then(mergeStatus);
}
