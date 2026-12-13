// `ember auth shards status [--inbox] [--json]` (#217 c6a, docs/design/auth-sharding.md §9): every Auth shard's lines
// from `GET /api/_ember/auth/status` (admin level 36, `auth/status-shards`), the shards that did not answer, and with
// `--inbox` profile sync's stuck users summed over the app shards (`?inbox=1`: it wakes each one). Exit status 1 when
// the answer is partial (a shard or app shard that did not answer or has no inbox, a sum that did not ask every app
// shard), so a script never reads a partial answer as a complete one.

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
}

export interface AuthShardsStatus {
  grantKey: string;
  wrappedUnder: number | null;
  shards: AuthShardLine[];
  missingShards?: Array<{ shard: number; error: string }>;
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

const rate = (n: number | undefined) => (n === undefined ? "-" : n.toFixed(1));

/** A table, one row per shard (as the runtime orders them: highest reconfirmation rate first), then what needs a look. */
export function formatAuthShards(s: AuthShardsStatus): string {
  const head = ["shard", "users", "sessions", "dir", "pending", "outbox", "sync", "feed", "reconfirm/s", "sensitive/s", "busy", "wrapped"];
  const rows = s.shards.map((l) => [l.shard, l.users ?? "-", l.sessions ?? "-", l.directoryEntries, l.directoryPending, l.outboxDepth, l.syncOutboxDepth ?? "-", l.feedPages ?? "-", rate(l.reconfirmRate), rate(l.sensitiveRate), l.authBusy, l.wrappedUnder ?? "-"].map(String));
  const width = head.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i]!.length)));
  const out = [head, ...rows].map((r) => r.map((c, i) => c.padStart(width[i]!)).join("  "));
  out.push(`grant key ${s.grantKey}; key material wrapped under generation ${s.wrappedUnder ?? "unknown (a shard is missing or has none)"}`);
  for (const l of s.shards) {
    if (l.beyondSupportedScale) out.push(`shard ${l.shard}: reconfirmation rate beyond the supported scale (D-b22)`);
    for (const q of l.stuckQueues) out.push(`shard ${l.shard}: queue to shard ${q.target} failing since ${new Date(q.since).toISOString()} (${q.attempts} attempts): ${q.error ?? "no error recorded"}`);
  }
  for (const m of s.missingShards ?? []) out.push(`MISSING shard ${m.shard}: ${m.error}`);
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
