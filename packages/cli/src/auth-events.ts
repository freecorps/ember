// `ember auth events skip <userId> --kind profile [--app-shard S]` (#217 c5c, docs/design/auth-sharding.md §5.2): the
// operator's last resort for a user whose profile row an app shard's subscriber keeps refusing (`status().authInbox
// .stuckProfileSync`). Each app shard skips only a user it reports stuck; the rest answer `notStuck`. Session events
// (`--kind session`) come with #235 (D-89) and are refused here, never sent.

import { adminRequest, type AdminTarget } from "./shards.ts";

export interface SkipResult {
  shard: string;
  skipped?: number;
  notStuck?: true;
  error?: string;
}

/** Skips `userId`'s stuck profile rows on the app shards that hold them (`appShard`: that one only). */
export async function skipAuthEvents(t: AdminTarget, o: { userId: string; kind: string; appShard?: string }): Promise<SkipResult[]> {
  if (o.kind === "session") throw new Error("--kind session: session events reach app shards with #235; only --kind profile can be skipped today");
  if (o.kind !== "profile") throw new Error(`--kind ${o.kind}: expected profile`);
  const r = await adminRequest<{ value?: { shards?: unknown } }>(t, "POST", "/api/_ember/auth/events/skip", { userId: o.userId, kind: "profile", ...(o.appShard ? { appShard: o.appShard } : {}) });
  const shards = r.value?.shards;
  if (!Array.isArray(shards) || !shards.every((s) => typeof s === "object" && s !== null && typeof (s as SkipResult).shard === "string")) throw new Error("POST /api/_ember/auth/events/skip: an answer without shards");
  return shards as SkipResult[];
}

/** One line per app shard; an empty list says the user's Auth shard names no app shard holding a row of theirs. */
export function formatSkip(userId: string, rows: SkipResult[]): string {
  if (!rows.length) return `no app shard holds a profile row of ${userId}`;
  return rows.map((r) => `${r.shard}: ${r.error !== undefined ? `error: ${r.error}` : r.notStuck ? "not stuck (nothing skipped)" : r.skipped !== undefined ? `skipped the row at uver ${r.skipped}` : "skipped"}`).join("\n");
}

/** Exit status: 1 when an app shard failed to answer. */
export const skipExitCode = (rows: SkipResult[]): number => (rows.some((r) => r.error !== undefined) ? 1 : 0);
