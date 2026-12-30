// `ember shards directory status` (#218, docs/design/catalog.md §9.2, §15 row 33): the bucketed shard catalog's layout
// as the runtime reports it (`GET /api/_ember/shards/migration`). Read-only.

import { halfwayLine, isSavedHalfway, type SavedHalfway } from "./halfway.ts";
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
  /**
   * Level 29 (#218 slice 5a′): the root's loss counters and its newest loss rows; null before any loss, absent before
   * level 29. Level 32 (6b′): `pending`, root-reset losses the root decided and the allocator has not numbered yet.
   */
  losses?: LossFacts | null;
  /** Level 32 (6b′): a reset of the root's storage lost its restore records (§4.5, m3): a later `migrate` starts lossy. */
  restoresLost?: boolean;
  /** Level 32: the layouts a reset root could re-adopt disagree, and the root refuses every call (§4.5). */
  mismatch?: string;
  /** Level 32: false when a decided root holds no layout in a bucketed environment (it lost it, §4.5 m2). */
  rootLayout?: false;
  /** Transactions of the directory root found saved halfway (#493). */
  savedHalfway?: SavedHalfway;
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
  const o = v as { since?: unknown; acked?: unknown; rows?: unknown; pending?: unknown };
  if (typeof v !== "object" || !isCount(o.since) || !isCount(o.acked) || !Array.isArray(o.rows)) return bad("losses");
  if (o.pending !== undefined && !(Array.isArray(o.pending) && o.pending.every(isText))) return bad("losses");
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
  return { since: o.since, acked: o.acked, rows, ...(Array.isArray(o.pending) && o.pending.length ? { pending: o.pending as string[] } : {}) };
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
  return {
    layout, n, incarnation, root, dirDoId, maxRowid,
    ...(state !== undefined ? { state } : {}),
    ...(losses !== undefined ? { losses } : {}),
    ...(typeof raw.keepLegacy === "boolean" ? { keepLegacy: raw.keepLegacy } : {}),
    ...(typeof raw.restoresLost === "boolean" ? { restoresLost: raw.restoresLost } : {}),
    ...(isText(raw.mismatch) ? { mismatch: raw.mismatch } : {}),
    ...(raw.rootLayout === false ? { rootLayout: false as const } : {}),
    ...(isSavedHalfway(raw.savedHalfway) ? { savedHalfway: raw.savedHalfway } : {}),
    ...(isText(raw.note) ? { note: raw.note } : {}),
  };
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
  if (s.root === "pending") lines.push("            the root's boot check has not decided yet (a reset of its storage is decided on its next deciding call, catalog §4.5)");
  if (s.losses) {
    const rowLine = (r: LossRow) => {
      const root = /^root-reset/.test(r.cause) ? `  ${r.rebuilt ? "rebuilt" : "rebuilding"}${r.conservative ? `, conservative${r.refined ? `, refined ${r.refined}` : ", unrefined"}` : ""}` : "";
      return `  ${String(r.loss).padStart(4)}  ${r.cause}  scope ${r.scope}  ${new Date(r.at).toISOString()}${root}${r.loss <= s.losses!.acked ? `  acknowledged${r.ackFast ? " (fast)" : ""}` : ""}`;
    };
    lines.push(`losses      ${s.losses.since > s.losses.acked ? `LOSSY: loss ${s.losses.since} recorded, acknowledged up to ${s.losses.acked} (\`ember shards directory ack-loss ${s.losses.since}\`)` : `${s.losses.since} recorded, all acknowledged`}`, ...s.losses.rows.map(rowLine));
    if (s.losses.pending?.length) lines.push(`            LOSSY: root-reset loss pending allocation: ${s.losses.pending.join(", ")} (the root's alarm records it)`);
  }
  if (s.restoresLost) lines.push("restores    a reset of the directory root lost its restore records: a later `migrate` starts lossy");
  if (s.mismatch) lines.push(`MISMATCH    ${s.mismatch}`);
  if (s.rootLayout === false) lines.push("NO LAYOUT   the directory root lost its layout: the first bucket that remembers the older root re-adopts it (catalog §4.5)");
  if (s.savedHalfway) lines.push(halfwayLine("the directory root", s.savedHalfway));
  if (s.note) lines.push(`note        ${s.note}`);
  return lines.join("\n");
}

/** The directory root's mismatch (§4.5): its layouts disagree, and every call is refused until an operator acts. */
export class DirectoryMismatchError extends Error {
  override name = "DirectoryMismatchError";
  readonly mismatch: string;
  constructor(mismatch: string) {
    super(`the directory root refuses every call: ${mismatch}`);
    this.mismatch = mismatch;
  }
}

/**
 * Level 32: the occupancy cross-check (§4.5, V1). Not `shards-occupancy-check`, the name the 4b2′–6a′ guards read as
 * already checked: a runtime advertising only that one (none ships) is a gap here, and those CLIs keep theirs.
 */
export const OCCUPANCY_CHECK_FEATURE = "shards-occupancy-cross-check";

/** One page of the cross-check asks the root and 64 buckets, which all start at the first one of a new environment: 15.7 s were measured (#1049). */
export const OCCUPANCY_TIMEOUT_MS = 60_000;

/** Whether the same read may be answered a moment later: a deadline, a 5xx, or no answer at all; never what the runtime decided. */
const mayAnswerLater = (e: unknown): boolean => !(e instanceof AdminApiError) || e.code === "timeout" || e.status >= 500;

/**
 * The occupancy cross-check over every bucket (catalog §4.5 "Cross-check on admin paths", V1): `GET
 * /shards/buckets?check=occupancy` in pages of 64 buckets. `missing`: each `kind@bucket` (or `ns:group@bucket`) a
 * bucket held while the root's occupancy lacked it (the runtime inserted it: a re-run can be complete); `errors`: the
 * buckets that could not be read. Either makes a run that needs completeness (the #203 guard, the scrub) not complete.
 * A page that does not answer is asked again (after 0.5 and 2 s): it only reads, and what the first try started answers the next.
 */
export async function occupancyCheck(t: AdminTarget, o: { sleep?: (ms: number) => Promise<void> } = {}): Promise<{ missing: string[]; errors: string[] }> {
  const target = { ...t, timeoutMs: t.timeoutMs ?? OCCUPANCY_TIMEOUT_MS };
  const read = async (from: number, waits = [500, 2000]): Promise<{ missing?: unknown; errors?: unknown; next?: unknown }> => {
    try {
      return await adminRequest(target, "GET", `/api/_ember/shards/buckets?check=occupancy&from=${from}&limit=64`);
    } catch (e) {
      if (!waits.length || !mayAnswerLater(e)) throw e;
      await (o.sleep ?? sleep)(waits[0]!);
      return read(from, waits.slice(1));
    }
  };
  const missing: string[] = [];
  const errors: string[] = [];
  for (let from: number | null = 0; from !== null; ) {
    let page: { missing?: unknown; errors?: unknown; next?: unknown };
    try {
      page = await read(from);
    } catch (e) {
      // 409 `directory_mismatch` (§4.5): the root refuses every call until an operator acts; never a transient failure.
      if (e instanceof AdminApiError && e.code === "directory_mismatch") throw new DirectoryMismatchError(e.message.replace(/^.*?directory_mismatch: /, ""));
      throw e;
    }
    if (!Array.isArray(page.missing) || !Array.isArray(page.errors) || !(page.next === null || (isCount(page.next) && page.next > from))) throw new Error(`GET /api/_ember/shards/buckets?check=occupancy answered an unexpected page: ${JSON.stringify(page).slice(0, 200)}`);
    for (const m of page.missing as unknown[]) {
      const [ns, grp, b] = Array.isArray(m) ? m : [];
      missing.push(`${ns === "shards" ? String(grp) : `${String(ns)}:${String(grp)}`}@${String(b)}`);
    }
    for (const e of page.errors as Array<{ b?: unknown; error?: unknown }>) errors.push(`bucket ${String(e?.b)}: ${String(e?.error)}`);
    from = page.next as number | null;
  }
  return { missing, errors };
}
