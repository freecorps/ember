// `ember shards directory status` and `ember shards directory prune --quarantined` (#218 slice 2, docs/design/catalog.md
// §9.2, §15 row 33): the bucketed shard catalog's migration as the runtime reports it (`GET /api/_ember/shards/migration`)
// and the legacy copy's quarantine (`GET`/`POST /api/_ember/shards/quarantine`, paged by row id). `status` only reads. A
// prune records its drop in the account registry's `audit_log` (the dashboard's table) before sending it and closes the
// row with the outcome; a prune with nothing to drop (a `global` environment has no quarantine) sends and records nothing.

import { summarizeArgs } from "@freecorps/ember-dashboard/audit";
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
  /** The most recent drops (the runtime returns the last 100). */
  drops: Array<{ shard: string; at: number; reason: string; caller: string | null }>;
  /** The row id to page from (`?after=`), null on the last page. */
  next?: number | null;
  dropped: string[];
}

/** The names one prune POST carries (the runtime takes a body of up to 1 MiB). */
export const DROP_CHUNK = 1000;

/** The message for a runtime below admin API level 22, which has no quarantine endpoint. */
export const PREDATES = "this runtime predates the bucketed catalog: it has no quarantine (its layout is global)";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * The migration status; a root that could not be read is asked again (after 0.5, 2 and 5 s) before it is reported as
 * `unknown`. null: the runtime predates the endpoint (admin API level 22), so the environment is in the `global` layout.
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

/** The whole quarantine, every page; a runtime without the endpoint (404) is refused with {@link PREDATES}. */
export async function quarantineOf(t: AdminTarget): Promise<QuarantineReport> {
  const out: QuarantineReport = { entries: [], drops: [], next: null, dropped: [] };
  let after: number | null = null;
  do {
    let page: QuarantineReport;
    try {
      page = await adminRequest<QuarantineReport>(t, "GET", `/api/_ember/shards/quarantine${after === null ? "" : `?after=${after}`}`);
    } catch (e) {
      if (e instanceof AdminApiError && e.status === 404) throw new Error(`ember shards directory: ${PREDATES}`);
      throw e;
    }
    out.entries.push(...page.entries);
    if (after === null) out.drops = page.drops;
    const next: number | null = page.next ?? null;
    if (next !== null && after !== null && next <= after) throw new Error("ember shards directory: the quarantine's paging did not advance");
    after = next;
  } while (after !== null);
  return out;
}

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
 * `prune --quarantined` (P1): drops the named entries the quarantine holds (`all`: every entry the listing showed, sent
 * by name, so a row quarantined after the listing is neither dropped nor missing from the audit). The audit row is
 * inserted first (`started`; if that fails nothing is sent), then the drop, then the row's outcome. Names the
 * quarantine does not hold are reported, not sent; nothing to drop records nothing.
 *
 * The audit row never contradicts the drop. A drop the runtime refused before dropping anything (`PRE_DROP`: a
 * malformed body, auth, no endpoint) closes it `error`. Any other failure (no answer, a timeout, a broken connection,
 * a 5xx from the runtime or a gateway after the send: the batch may have been applied) closes it `unknown`, never
 * `error`. Either message starts with the batch's number, the rows confirmed dropped before it and the recovery
 * command; only the trailing name preview is cut to fit the 500 characters. A close that fails too leaves the row
 * `started`, and the drop's own error is thrown, not the close's. A drop that happened closes it `ok`, and a close
 * that fails then is returned as `auditWarning` (the row still says `started`), never recorded as `error`.
 */
/**
 * The statuses `POST /shards/quarantine` answers before it reaches `dirQuarantine` (admin-api.ts: 400 for a malformed
 * body, 405, the admin auth's 401/403, 404 from a runtime without the endpoint): only these prove the batch was not
 * applied. Every other failure may come after the drop.
 */
const PRE_DROP = new Set([400, 401, 403, 404, 405]);
const AUDIT_ERROR_MAX = 500;

export async function pruneQuarantined(t: AdminTarget, names: string[] | "all", audit: PruneAudit): Promise<{ dropped: string[]; missing: string[]; auditId: number | null; auditWarning?: string }> {
  const held = new Set((await quarantineOf(t)).entries.map((e) => e.shard));
  const want = names === "all" ? [...held] : [...new Set(names.filter((n) => held.has(n)))];
  const missing = names === "all" ? [] : names.filter((n) => !held.has(n));
  if (!want.length) return { dropped: [], missing, auditId: null };
  // Persisted `args` is always valid JSON, bounded as the dashboard's (contracts.md "Audit log").
  const args = JSON.stringify(summarizeArgs({ drop: want, ...(names === "all" ? { all: true } : {}) }));
  const rows = await audit.exec(
    `INSERT INTO audit_log (at, actor, via, role, project, env, shard, action, target, args, outcome) VALUES (${D1_NOW_MS}, ?, 'cli', 'cli', ?, ?, 'global:main', 'shards.quarantine.prune', ?, ?, 'started') RETURNING id`,
    audit.actor, audit.project, audit.env, `${want.length} quarantined row${want.length === 1 ? "" : "s"}`, args,
  );
  const auditId = Number(rows[0]?.id);
  if (!Number.isSafeInteger(auditId)) throw new Error("ember shards directory prune: the audit_log insert returned no id; nothing was dropped");
  const finish = (outcome: "ok" | "error" | "unknown", status: number, error: string | null) =>
    audit.exec(`UPDATE audit_log SET outcome = ?, status = ?, error = ?, finished_at = ${D1_NOW_MS} WHERE id = ?`, outcome, status, error, auditId);
  const dropped: string[] = [];
  let batch: string[] = [];
  let at = 0;
  try {
    for (let i = 0; i < want.length; i += DROP_CHUNK) {
      at = i;
      batch = want.slice(i, i + DROP_CHUNK);
      const r = await adminRequest<QuarantineReport>(t, "POST", "/api/_ember/shards/quarantine", { drop: batch, caller: `cli:${audit.actor}` });
      dropped.push(...r.dropped);
    }
  } catch (e) {
    const refused = e instanceof AdminApiError && PRE_DROP.has(e.status);
    const rows = `${batch.length} row${batch.length === 1 ? "" : "s"}`;
    // The batch's number, what is confirmed and the recovery command come first; only the name preview is cut.
    const context =
      `batch ${at / DROP_CHUNK + 1} of ${Math.ceil(want.length / DROP_CHUNK)} (${rows}) ${refused ? "was refused before any drop" : "may have been dropped: its answer was lost or failed, so whether it was is unknown"}; ` +
      `${dropped.length} row${dropped.length === 1 ? "" : "s"} confirmed dropped before it; \`ember shards directory status --quarantine\` shows what remains; `;
    const head = context + String((e as Error).message).slice(0, 160);
    const preview = `; names: ${JSON.stringify((summarizeArgs({ drop: batch }) as { drop: unknown }).drop)}`;
    const room = AUDIT_ERROR_MAX - head.length;
    const message = preview.length <= room ? head + preview : head + (room > 1 ? `${preview.slice(0, room - 1)}…` : "");
    await finish(refused ? "error" : "unknown", e instanceof AdminApiError ? e.status : 0, message).catch(() => undefined);
    // The operator sees what the audit row says (whether the batch may have been dropped, how to check), not the bare
    // error, which stays reachable as `cause` (#310).
    throw new Error(`ember shards directory prune: ${context}${String((e as Error).message)} (audit_log #${auditId})`, { cause: e });
  }
  try {
    await finish("ok", 200, null);
  } catch (e) {
    return { dropped, missing, auditId, auditWarning: `the drop happened, but closing audit_log #${auditId} failed (${String((e as Error).message).slice(0, 200)}): the row still says started` };
  }
  return { dropped, missing, auditId };
}
