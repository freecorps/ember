// `ember auth shards status [--inbox] [--json]` (#217 c6a, docs/design/auth-sharding.md §9): every Auth shard's lines
// from `GET /api/_ember/auth/status` (admin level 36, `auth/status-shards`), the shards that did not answer, and with
// `--inbox` profile sync's stuck users summed over the app shards (`?inbox=1`: it wakes each one). Exit status 1 when
// the answer is partial (a shard or app shard that did not answer or has no inbox, a sum that did not ask every app
// shard), so a script never reads a partial answer as a complete one.

import { halfwayLine, type SavedHalfway } from "./halfway.ts";
import { adminRequest, type AdminTarget } from "./shards.ts";

/** The admin feature this command needs (level 36). */
export const STATUS_SHARDS_FEATURE = "auth/status-shards";

export interface AuthShardLine {
  shard: number;
  objectId: string;
  grantKey: string;
  wrappedUnder: number | null;
  users?: number;
  sessions?: number;
  directoryEntries: number;
  directoryPending: number;
  outboxDepth: number;
  stuckQueues: Array<{ target: number; since: number; attempts: number; error: string | null }>;
  feedPages?: number;
  reconfirmRate?: number;
  beyondSupportedScale?: boolean;
  sensitiveRate: number;
  authBusy: number;
  syncOutboxDepth?: number;
  /** #217 c6d: the N and the fingerprint of the place key this shard first booted with. */
  bootShards?: number;
  placeKeyFp?: string;
  /** Transactions of the shard found saved halfway (#493). */
  savedHalfway?: SavedHalfway;
}

export interface AuthShardsStatus {
  grantKey: string;
  wrappedUnder: number | null;
  shards: AuthShardLine[];
  /** A shard that serves nothing (`AuthShardsChanged: <why>`, #217 c6d) is missing, with its boot record's N and fingerprint. */
  missingShards?: Array<{ shard: number; error: string; bootShards?: number; placeKeyFp?: string; savedHalfway?: SavedHalfway }>;
  authInbox?: {
    stuck: number;
    stuckProfileSync: Array<{ shard: string; userId: string; attempts: number; error: string | null }>;
    targets: number;
    truncated?: true;
    truncatedBy?: string[];
    notAsked?: number;
    missingTargets?: Array<{ shard: string; error: string }>;
    notSyncing?: string[];
  };
}

/** The status, from a runtime that serves it per shard; an environment at N = 1 is refused (`ember keys status`). */
export async function authShardsStatus(t: AdminTarget, o: { inbox?: boolean } = {}): Promise<AuthShardsStatus> {
  const caps = await adminRequest<{ features?: unknown }>(t, "GET", "/api/_ember/capabilities");
  if (!Array.isArray(caps.features) || !caps.features.includes(STATUS_SHARDS_FEATURE)) throw new Error(`the runtime predates ${STATUS_SHARDS_FEATURE} (admin level 36): deploy a newer runtime`);
  const r = await adminRequest<Partial<AuthShardsStatus>>(t, "GET", `/api/_ember/auth/status${o.inbox ? "?inbox=1" : ""}`);
  if (!Array.isArray(r.shards)) throw new Error("this environment has one Auth DO (ember.shards is 1): `ember keys status` reports it");
  return r as AuthShardsStatus;
}

const CHANGED = "AuthShardsChanged: ";
const rate = (n: number | undefined) => (n === undefined ? "-" : n.toFixed(1));

/** A table, one row per shard (as the runtime orders them: highest reconfirmation rate first), then what needs a look. */
export function formatAuthShards(s: AuthShardsStatus): string {
  const head = ["shard", "users", "sessions", "dir", "pending", "outbox", "sync", "feed", "reconfirm/s", "sensitive/s", "busy", "wrapped"];
  const rows = s.shards.map((l) => [l.shard, l.users ?? "-", l.sessions ?? "-", l.directoryEntries, l.directoryPending, l.outboxDepth, l.syncOutboxDepth ?? "-", l.feedPages ?? "-", rate(l.reconfirmRate), rate(l.sensitiveRate), l.authBusy, l.wrappedUnder ?? "-"].map(String));
  const width = head.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i]!.length)));
  const out = [head, ...rows].map((r) => r.map((c, i) => c.padStart(width[i]!)).join("  "));
  out.push(`grant key ${s.grantKey}; key material wrapped under generation ${s.wrappedUnder ?? "unknown (a shard is missing or has none)"}`);
  for (const l of s.shards) {
    if (l.savedHalfway) out.push(halfwayLine(`Auth shard ${l.shard}`, l.savedHalfway));
    if (l.beyondSupportedScale) out.push(`shard ${l.shard}: reconfirmation rate beyond the supported scale (D-b22)`);
    for (const q of l.stuckQueues) out.push(`shard ${l.shard}: queue to shard ${q.target} failing since ${new Date(q.since).toISOString()} (${q.attempts} attempts): ${q.error ?? "no error recorded"}`);
  }
  for (const m of s.missingShards ?? []) {
    out.push(m.error.startsWith(CHANGED) ? `SERVES NOTHING shard ${m.shard} (AuthShardsChanged): ${m.error.slice(CHANGED.length)}` : `MISSING shard ${m.shard}: ${m.error}`);
    if (m.savedHalfway) out.push(halfwayLine(`Auth shard ${m.shard}`, m.savedHalfway));
  }
  const inbox = s.authInbox;
  if (inbox) {
    const causes: Record<string, string> = {
      "targets-listed": "an Auth shard listed only its first 100",
      "invalid-target": "an Auth shard named an invalid one",
      "no-targets": "an Auth shard named none while others did",
      "auth-shard-missing": "an Auth shard did not answer",
      budget: `${inbox.notAsked ?? "some"} not asked within the invocation's Durable Object call budget`,
    };
    const cut = (inbox.truncatedBy ?? []).map((c) => causes[c] ?? c).join("; ") || "unknown";
    out.push(`profile sync: ${inbox.stuck} stuck user(s) over ${inbox.targets} app shard(s)${inbox.truncated ? ` (PARTIAL: not every app shard was asked: ${cut})` : ""}`);
    for (const u of inbox.stuckProfileSync) out.push(`  ${u.shard} ${u.userId}: ${u.attempts} attempts: ${u.error ?? "-"} (ember auth events skip ${u.userId} --kind profile --app-shard ${u.shard})`);
    for (const m of inbox.missingTargets ?? []) out.push(`MISSING app shard ${m.shard}: ${m.error}`);
    for (const t of inbox.notSyncing ?? []) out.push(`NOT SYNCING app shard ${t}: it answered without profile sync's inbox (its stuck users are not counted)`);
  }
  return out.join("\n");
}

/** Exit status: 1 when the answer is partial (an Auth or app shard missing or without an inbox, a truncated sum), else 0. */
export const authShardsExitCode = (s: AuthShardsStatus): number => (s.missingShards?.length || s.authInbox?.missingTargets?.length || s.authInbox?.notSyncing?.length || s.authInbox?.truncated ? 1 : 0);

/**
 * `ember auth shards restore-place-key` (#217 c6d, docs/design/auth-sharding.md §11.1): sets `EMBER_AUTH_PLACE_KEY`
 * again only when `key`'s fingerprint is the one every Auth shard with a boot record recorded (m-2 on #420); a shard that
 * did not answer, records that disagree or another key write nothing. No shard with a record (none booted with a key)
 * places no user: any 32-byte key is set. No message names the key.
 */
export async function restorePlaceKey(o: { status: () => Promise<AuthShardsStatus>; key: string; fingerprint: (key: string) => Promise<string>; put: (key: string) => Promise<void> }): Promise<void> {
  const nothing = "; nothing was written";
  const s = await o.status();
  const key = o.key.trim();
  const fp = await o.fingerprint(key).catch(() => null);
  if (fp === null) throw new Error(`restore-place-key: the key read is not 32 bytes (64 hex characters, or base64url)${nothing}`);
  const silent = (s.missingShards ?? []).filter((m) => !m.error.startsWith(CHANGED));
  if (silent.length) throw new Error(`restore-place-key: every Auth shard's boot record is needed, and ${silent.map((m) => `shard ${m.shard} did not answer (${m.error})`).join("; ")}${nothing}`);
  const older = s.shards.filter((l) => l.placeKeyFp === undefined);
  if (older.length) throw new Error(`restore-place-key: Auth shard ${older.map((l) => l.shard).join(", ")} reports no boot record while it serves (a runtime before #217 c6d)${nothing}`);
  const others = [...s.shards, ...(s.missingShards ?? [])].filter((l) => l.placeKeyFp !== undefined && l.placeKeyFp !== fp).map((l) => l.shard);
  if (others.length) throw new Error(`restore-place-key: this is not the key Auth shard ${others.sort((a, b) => a - b).join(", ")} first booted with (its fingerprint differs)${nothing}`);
  await o.put(key);
}
