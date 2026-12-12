// `ember auth events skip <userId> --kind profile [--app-shard S]` (#217 c5c, docs/design/auth-sharding.md §5.2): the
// operator's last resort for a user whose profile row an app shard's subscriber keeps refusing (`status().authInbox
// .stuckProfileSync`). Each app shard skips only a user it reports stuck; the rest answer `notStuck`. Session events
// (`--kind session`) come with #235 (D-89) and are refused here, never sent.

import { adminRequest, type AdminTarget } from "./shards.ts";

export interface SkipResult {
  shard: string;
  /** The skipped row's `uver` (0: a row that was waiting to be reconciled through the user's home). */
  skipped?: number;
  /** The skipped row's event (`needsForce`: the stuck row's). */
  event?: "create" | "update" | "delete" | "reconcile";
  notStuck?: true;
  /** The stuck row is the user's delete: not skipped without `--force` (the app would keep the user's data). */
  needsForce?: true;
  uver?: number;
  error?: string;
}

/** Skips `userId`'s stuck profile rows on the app shards that hold them (`appShard`: that one only; `force`: a delete too). */
export async function skipAuthEvents(t: AdminTarget, o: { userId: string; kind: string; appShard?: string; force?: boolean }): Promise<SkipResult[]> {
  if (o.kind === "session") throw new Error("--kind session: session events reach app shards with #235; only --kind profile can be skipped today");
  if (o.kind !== "profile") throw new Error(`--kind ${o.kind}: expected profile`);
  const r = await adminRequest<{ value?: { shards?: unknown } }>(t, "POST", "/api/_ember/auth/events/skip", { userId: o.userId, kind: "profile", ...(o.appShard ? { appShard: o.appShard } : {}), ...(o.force ? { force: true } : {}) });
  const shards = r.value?.shards;
  if (!Array.isArray(shards) || !shards.every((s) => typeof s === "object" && s !== null && typeof (s as SkipResult).shard === "string")) throw new Error("POST /api/_ember/auth/events/skip: an answer without shards");
  return shards as SkipResult[];
}

/** What one app shard did, and for a delete or a create what it means for the app's copy (review A m2). */
function skipLine(userId: string, r: SkipResult): string {
  if (r.error !== undefined) return `${r.shard}: error: ${r.error}`;
  if (r.notStuck) return `${r.shard}: not stuck (nothing skipped)`;
  if (r.needsForce)
    return (
      `${r.shard}: not skipped: the stuck row is ${userId}'s delete${r.uver !== undefined ? ` (uver ${r.uver})` : ""}. Skipping it leaves the user's data in the app. ` +
      `Fix the subscriber (internal.users.sync) so the delete applies, or pass --force and remove the user's data on ${r.shard} yourself`
    );
  const at = r.skipped !== undefined ? ` at uver ${r.skipped}` : "";
  switch (r.event) {
    case "delete":
      return (
        `${r.shard}: skipped the delete${at}. WARNING: the app on ${r.shard} still holds ${userId}'s data: users.sync never ran for this delete, and Ember will not send it again ` +
        `(the user stays deleted in the sync state: no later row or reconcile brings the profile back). Remove the data yourself, e.g. with an internal mutation run on ${r.shard} that deletes the user's rows`
      );
    case "create":
      return `${r.shard}: skipped the create${at}: the app never received ${userId}; the user's next change arrives as a create`;
    case "reconcile":
      return `${r.shard}: skipped a row waiting to be reconciled through ${userId}'s home; the user's next change arrives as usual`;
    case "update":
      return `${r.shard}: skipped the update${at}: the app keeps ${userId}'s older copy until the next change`;
    default:
      return r.skipped !== undefined ? `${r.shard}: skipped the row${at}` : `${r.shard}: skipped`;
  }
}

/** One line per app shard; an empty list says the user's Auth shard names no app shard holding a row of theirs. */
export function formatSkip(userId: string, rows: SkipResult[]): string {
  if (!rows.length) return `no app shard holds a profile row of ${userId}`;
  return rows.map((r) => skipLine(userId, r)).join("\n");
}

/** Exit status: 1 when an app shard failed to answer, or refused to skip a delete without `--force`. */
export const skipExitCode = (rows: SkipResult[]): number => (rows.some((r) => r.error !== undefined || r.needsForce) ? 1 : 0);
