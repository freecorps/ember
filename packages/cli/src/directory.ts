// `ember shards directory status` (#218, docs/design/catalog.md §9.2, §15 row 33): the bucketed shard catalog's layout
// as the runtime reports it (`GET /api/_ember/shards/migration`). Read-only.

import { adminRequest, AdminApiError, type AdminTarget } from "./shards.ts";

export interface MigrationStatus {
  layout: "global" | "buckets";
  n: number | null;
  incarnation: string | null;
  /** The directory root: `none` (never created), `decided`, or `unknown` (it could not be read). */
  root: "none" | "decided" | "unknown";
  dirDoId: string | null;
  /**
   * The highest rowid of `global:main`'s legacy catalog table (0 without the table); from a runtime below admin API
   * level 26, its `copy.maxRowid`, or null when it reports none.
   */
  maxRowid: number | null;
  note?: string;
}

/** The endpoint's answer: level 26's, or an older runtime's (its `copy` carries `maxRowid`; its other fields are dropped). */
type Answer = Omit<MigrationStatus, "maxRowid"> & { maxRowid?: unknown; copy?: { maxRowid?: unknown } };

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
    const maxRowid = typeof raw.maxRowid === "number" ? raw.maxRowid : typeof raw.copy?.maxRowid === "number" ? raw.copy.maxRowid : null;
    const s: MigrationStatus = { layout: raw.layout, n: raw.n, incarnation: raw.incarnation, root: raw.root, dirDoId: raw.dirDoId, maxRowid, ...(raw.note ? { note: raw.note } : {}) };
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
    `legacy      ${s.maxRowid === null ? "unknown" : `max rowid ${s.maxRowid}`} (global:main's catalog table)`,
  ];
  if (s.note) lines.push(`note        ${s.note}`);
  return lines.join("\n");
}
