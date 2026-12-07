// `ember shards directory status` and `ember shards directory prune --quarantined` (#218 slice 2, docs/design/catalog.md
// §9.2, §15 row 33): the bucketed shard catalog's migration as the runtime reports it (`GET /api/_ember/shards/migration`)
// and the legacy copy's quarantine (`GET`/`POST /api/_ember/shards/quarantine`). `status` only reads. A prune records
// its drop in the account registry's `audit_log` (the dashboard's table) before sending it and closes the row with the
// outcome; a prune with nothing to drop (a `global` environment has no quarantine) sends and records nothing.

import { AdminApiError, adminRequest, table, type AdminTarget } from "./shards.ts";

export interface MigrationStatus {
  layout: "global" | "buckets";
  n: number | null;
  incarnation: string | null;
  /** The directory root: `none` (never created), `decided`, or `unknown` (it could not be read). */
  root: "none" | "decided" | "unknown";
  dirDoId: string | null;
  /** The root's values (DD7); `unknown` when the root could not be read. */
  legacy: string;
  legacyFrozenAt: number | null | "unknown";
  globalMain: { legacy: string; legacyFrozenAt: number | null };
  copy: { cursor: number; maxRowid: number; batchEnd: number | null };
  quarantined: number;
  note?: string;
}

export interface QuarantineReport {
  entries: Array<{ shard: string; rowId: number; registeredAt: number; at: number }>;
  drops: Array<{ shard: string; at: number; reason: string; caller: string | null }>;
  dropped: string[];
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * The migration status; a root that could not be read is asked again (after 0.5, 2 and 5 s) before it is reported as
 * `unknown`. null: the runtime predates the endpoint (admin API level 21), so the environment is in the `global` layout.
 */
export async function directoryStatus(t: AdminTarget, o: { sleep?: (ms: number) => Promise<void> } = {}): Promise<MigrationStatus | null> {
  for (const wait of [500, 2000, 5000, -1]) {
    let s: MigrationStatus & { ok?: true };
    try {
      s = await adminRequest<MigrationStatus & { ok?: true }>(t, "GET", "/api/_ember/shards/migration");
      delete s.ok;
    } catch (e) {
      if (e instanceof AdminApiError && e.status === 404) return null;
      throw e;
    }
    if (s.root !== "unknown" || wait < 0) return s;
    await (o.sleep ?? sleep)(wait);
  }
  throw new Error("unreachable");
}

export const quarantineOf = (t: AdminTarget) => adminRequest<QuarantineReport>(t, "GET", "/api/_ember/shards/quarantine");

const when = (ms: number) => new Date(ms).toISOString();

export function formatDirectoryStatus(s: MigrationStatus | null, q?: QuarantineReport): string {
  if (!s) return "layout      global (this runtime predates the bucketed catalog: no migration to report)";
  const lines = [
    `layout      ${s.layout === "buckets" ? `buckets (n = ${s.n}, incarnation ${s.incarnation})` : "global"}`,
    `legacy      ${s.legacy}${s.globalMain.legacy !== s.legacy ? ` (global:main: ${s.globalMain.legacy})` : ""}`,
    `root        ${s.root}${s.dirDoId ? ` (${s.dirDoId})` : ""}`,
  ];
  if (s.legacyFrozenAt === "unknown") lines.push("frozen      unknown (the directory root could not be read)");
  else if (s.legacyFrozenAt !== null) lines.push(`frozen      legacy frozen at ${when(s.legacyFrozenAt)}: an out-of-CLI rollback misses registrations after it (run \`ember shards directory retire\` once available)`);
  if (s.layout === "buckets") lines.push(`copy        ${s.copy.cursor} / ${s.copy.maxRowid} legacy rows${s.copy.batchEnd !== null ? ` (batch to ${s.copy.batchEnd})` : ""}`);
  lines.push(`quarantine  ${s.quarantined}${s.quarantined && !q ? " (list with --quarantine)" : ""}`);
  if (s.note) lines.push(`note        ${s.note}`);
  if (q) {
    lines.push("", q.entries.length ? table(["QUARANTINED", "ROWID", "REGISTERED", "SINCE"], q.entries.map((e) => [JSON.stringify(e.shard), String(e.rowId), when(e.registeredAt), when(e.at)]), [1]) : "no quarantined row");
    if (q.drops.length) lines.push("", table(["DROPPED", "AT", "REASON", "CALLER"], q.drops.map((d) => [JSON.stringify(d.shard), when(d.at), d.reason, d.caller ?? ""])));
  }
  return lines.join("\n");
}

/** Where a prune's drop is recorded (the account registry), and who makes it. */
export interface PruneAudit {
  exec(sql: string, ...params: unknown[]): Promise<Array<Record<string, unknown>>>;
  actor: string;
  project: string;
  env: string;
}

/** D1's clock in ms, as the dashboard's lease and audit rows use it (catalog §4.1). */
const D1_NOW_MS = "CAST(unixepoch('subsec') * 1000 AS INTEGER)";

/**
 * `prune --quarantined <name…|all>` (P1): drops the named entries the quarantine holds. The audit row is inserted
 * first (`started`; if that fails nothing is sent), then the drop, then the row's outcome. Names the quarantine does
 * not hold are reported, not sent; nothing to drop records nothing.
 */
export async function pruneQuarantined(t: AdminTarget, names: string[] | "all", audit: PruneAudit): Promise<{ dropped: string[]; missing: string[]; auditId: number | null }> {
  const held = new Set((await quarantineOf(t)).entries.map((e) => e.shard));
  const want = names === "all" ? [...held] : names.filter((n) => held.has(n));
  const missing = names === "all" ? [] : names.filter((n) => !held.has(n));
  if (!want.length) return { dropped: [], missing, auditId: null };
  const args = JSON.stringify({ drop: names === "all" ? "all" : want }).slice(0, 2000);
  const rows = await audit.exec(
    `INSERT INTO audit_log (at, actor, via, role, project, env, shard, action, target, args, outcome) VALUES (${D1_NOW_MS}, ?, 'cli', 'cli', ?, ?, 'global:main', 'shards.quarantine.prune', ?, ?, 'started') RETURNING id`,
    audit.actor, audit.project, audit.env, `${want.length} quarantined row${want.length === 1 ? "" : "s"}`, args,
  );
  const auditId = Number(rows[0]?.id);
  if (!Number.isSafeInteger(auditId)) throw new Error("ember shards directory prune: the audit_log insert returned no id; nothing was dropped");
  const finish = (outcome: "ok" | "error", status: number, error: string | null) =>
    audit.exec(`UPDATE audit_log SET outcome = ?, status = ?, error = ?, finished_at = ${D1_NOW_MS} WHERE id = ?`, outcome, status, error, auditId);
  try {
    const r = await adminRequest<QuarantineReport>(t, "POST", "/api/_ember/shards/quarantine", { drop: names === "all" ? "all" : want, caller: `cli:${audit.actor}` });
    await finish("ok", 200, null);
    return { dropped: r.dropped, missing, auditId };
  } catch (e) {
    await finish("error", e instanceof AdminApiError ? e.status : 0, String((e as Error).message).slice(0, 500));
    throw e;
  }
}
