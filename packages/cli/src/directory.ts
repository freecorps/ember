// `ember shards directory status` (#218, docs/design/catalog.md §9.2, §15 row 33): the bucketed shard catalog's layout
// as the runtime reports it (`GET /api/_ember/shards/migration`). Read-only.

import type { LossFacts, LossRow } from "./directory-losses.ts";
import { adminRequest, AdminApiError, type AdminTarget } from "./shards.ts";

export interface MigrationStatus {
  layout: "global" | "buckets";
  n: number | null;
  incarnation: string | null;
  /**
   * The directory root: `none` (never created), `decided`, or `unknown` (it could not be read). Another value (a later
   * runtime's state) is kept as answered: the #203 guard treats anything but `decided` as not decided.
   */
  root: string;
  dirDoId: string | null;
  /**
   * The highest rowid of `global:main`'s legacy catalog table (0 without the table); from a runtime below admin API
   * level 26, its `copy.maxRowid`, or null when it reports none.
   */
  maxRowid: number | null;
  /** Level 27: the root's migration state (`closed` while `migrate` pauses registrations, `open`); absent before. */
  state?: "closed" | "open" | null;
  /** Level 27: `global:main` keeps its legacy table after `open` (`migrate --keep-legacy`). */
  keepLegacy?: boolean;
  /** Level 29 (#218 slice 5a′): the root's loss counters and its newest loss rows; null before any loss, absent before level 29. */
  losses?: LossFacts | null;
  note?: string;
}

/** The endpoint's answer, unchecked: level 26's, or an older runtime's (its `copy` carries `maxRowid`; its other fields are dropped). */
type Answer = { [K in keyof MigrationStatus]?: unknown } & { copy?: { maxRowid?: unknown } | null };

const isCount = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;
const isText = (v: unknown): v is string => typeof v === "string" && v.length > 0;
const isTime = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/** The root's loss facts as answered; any field that does not fit makes the whole status unreadable (a lossy read never looks complete). */
function lossesOf(v: unknown, bad: (field: string) => never): LossFacts | null | undefined {
  if (v === undefined) return undefined;
  if (v === null) return null;
  const o = v as { since?: unknown; acked?: unknown; rows?: unknown };
  if (typeof v !== "object" || !isCount(o.since) || !isCount(o.acked) || !Array.isArray(o.rows)) return bad("losses");
  const rows: LossRow[] = o.rows.map((x: Record<string, unknown> | null) => {
    if (typeof x !== "object" || x === null || Array.isArray(x)) return bad("losses");
    const kind = x.kind === "legacy" || x.kind === "bump" ? x.kind : bad("losses");
    if (!isCount(x.loss) || !isText(x.cause) || !isText(x.scope) || !isTime(x.at)) return bad("losses");
    const gen = x.gen === null || x.gen === undefined ? null : isCount(x.gen) ? x.gen : bad("losses");
    const deployedAt = x.deployedAt === null || x.deployedAt === undefined ? null : isTime(x.deployedAt) ? x.deployedAt : bad("losses");
    const refined = x.refined === "new" || x.refined === "reset" ? x.refined : null;
    return {
      loss: x.loss, cause: x.cause, kind, scope: x.scope, gen, at: x.at, deployedAt, ackFast: x.ackFast === true,
      ...(typeof x.rebuilt === "boolean" ? { rebuilt: x.rebuilt } : {}),
      ...(typeof x.conservative === "boolean" ? { conservative: x.conservative } : {}),
      ...(x.refined !== undefined ? { refined } : {}),
    };
  });
  return { since: o.since, acked: o.acked, rows };
}

/**
 * The answer as a {@link MigrationStatus}, or an error naming the field that does not fit: a status that cannot be
 * read is never reported as one (the #203 guard counts it as a gap).
 */
function migrationStatusOf(raw: Answer): MigrationStatus {
  const bad = (field: string): never => {
    throw new Error(`GET /api/_ember/shards/migration answered an unexpected ${field}: ${JSON.stringify((raw as Record<string, unknown>)[field] ?? null).slice(0, 100)}`);
  };
  const layout = raw.layout === "global" || raw.layout === "buckets" ? raw.layout : bad("layout");
  const root = isText(raw.root) ? raw.root : bad("root");
  const n = raw.n === null || raw.n === undefined ? null : isCount(raw.n) ? raw.n : bad("n");
  const incarnation = raw.incarnation === null || raw.incarnation === undefined ? null : isText(raw.incarnation) ? raw.incarnation : bad("incarnation");
  const dirDoId = raw.dirDoId === null || raw.dirDoId === undefined ? null : isText(raw.dirDoId) ? raw.dirDoId : bad("dirDoId");
  const maxRowid = isCount(raw.maxRowid) ? raw.maxRowid : isCount(raw.copy?.maxRowid) ? raw.copy.maxRowid : null;
  const state = raw.state === "closed" || raw.state === "open" ? raw.state : raw.state === null ? null : raw.state === undefined ? undefined : bad("state");
  const losses = lossesOf(raw.losses, bad);
  return { layout, n, incarnation, root, dirDoId, maxRowid, ...(state !== undefined ? { state } : {}), ...(losses !== undefined ? { losses } : {}), ...(typeof raw.keepLegacy === "boolean" ? { keepLegacy: raw.keepLegacy } : {}), ...(isText(raw.note) ? { note: raw.note } : {}) };
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * The migration status; a root that could not be read is asked again (after 0.5, 2 and 5 s) before it is reported as
 * `unknown`. null: the runtime predates the endpoint (admin API level 22), so the environment is in the `global` layout.
 */
export async function directoryStatus(t: AdminTarget, o: { sleep?: (ms: number) => Promise<void> } = {}): Promise<MigrationStatus | null> {
  for (const wait of [500, 2000, 5000, -1]) {
    let raw: Answer;
    try {
      raw = await adminRequest<Answer>(t, "GET", "/api/_ember/shards/migration");
    } catch (e) {
      if (e instanceof AdminApiError && e.status === 404) return null;
      throw e;
    }
    const s = migrationStatusOf(raw);
    if (s.root !== "unknown" || wait < 0) return s;
    await (o.sleep ?? sleep)(wait);
  }
  throw new Error("unreachable");
}

export function formatDirectoryStatus(s: MigrationStatus | null): string {
  if (!s) return "layout      global (this runtime predates the bucketed catalog: no migration to report)";
  const lines = [
    `layout      ${s.layout === "buckets" ? `buckets (n = ${s.n}, incarnation ${s.incarnation})` : "global"}`,
    `root        ${s.root}${s.dirDoId ? ` (${s.dirDoId})` : ""}`,
    `legacy      ${s.maxRowid === null ? "unknown" : `max rowid ${s.maxRowid}`} (global:main's catalog table${s.keepLegacy ? ", kept: --keep-legacy" : ""})`,
  ];
  if (s.state) lines.push(`state       ${s.state}${s.state === "closed" ? " (a migration pauses shard registrations: `ember shards directory migrate` resumes it)" : ""}`);
  if (s.losses) lines.push(`losses      ${s.losses.since > s.losses.acked ? `LOSSY: loss ${s.losses.since} recorded, acknowledged up to ${s.losses.acked} (\`ember shards directory ack-loss ${s.losses.since}\`)` : `${s.losses.since} recorded, all acknowledged`}`, ...s.losses.rows.map((r) => `  ${String(r.loss).padStart(4)}  ${r.cause}  scope ${r.scope}  ${new Date(r.at).toISOString()}${r.loss <= s.losses!.acked ? `  acknowledged${r.ackFast ? " (fast)" : ""}` : ""}`));
  if (s.note) lines.push(`note        ${s.note}`);
  return lines.join("\n");
}
