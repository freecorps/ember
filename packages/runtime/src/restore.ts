// Point-in-time recovery (PLAN §11 `ember restore`, §19 "Operations"; evidence R6 in docs/spikes/remote/RESULTS.md).
//
// R6 showed that `getCurrentBookmark` + `onNextSessionRestoreBookmark` + `ctx.abort()` restores a Durable Object
// exactly and that the returned undo bookmark brings the newer state back, but that `getBookmarkForTime` is coarse
// (it resolves to an older checkpoint and fails for the first minutes of a DO's life). So every shard records its
// own bookmarks in `_ember_bookmarks`:
//   - `deploy:<versionId>`: on the first boot under a new Worker version, before the migration and before any
//     request runs (the state the previous code left behind);
//   - `migrate`: right after a schema migration;
//   - `hourly`: from the hourly maintenance alarm while the shard is active;
//   - `manual:<label>`: on demand (`POST /api/_ember/bookmark`);
//   - `pre-restore` / `undo:<id>` / `restore:<id>`: around a restore.
// The table lives in the shard's own SQLite, so a restore rolls it back too: the restore keeps a copy of every row
// and re-imports the newer ones into the restored database (they stay valid: later bookmarks are still in the
// 30-day history, which is what makes the undo bookmark work).
//
// Restore state machine (one restore = one nonce; docs/design/contracts.md "PITR"):
//   prepare  (old instance) pre-restore row; marker `restore_pending=<nonce>`; System journal entry; then
//            `onNextSessionRestoreBookmark` (→ undo). Any failure before scheduling removes marker and entry.
//   abort    `ctx.abort()`: the next session starts from the bookmark. The marker is newer than the bookmark, so
//            the restored database never has it.
//   finish   (new instance) outcome `restore:<nonce>` first: `failed` → not scheduled, `done` → same answer,
//            `applied` → redo the non-transactional steps. No outcome and marker of this nonce present → not applied:
//            same instance = not restarted yet (abort again), another instance = restarted without the restore
//            (outcome `failed`: nothing changed, and a later finish keeps failing). Neither → applied: re-import rows,
//            `undo:` row, new epoch (outcome `applied`); close sockets, re-arm; `restore:` row + outcome `done`.
//            Restarted onto runtime tables newer than this runtime understands (RuntimeSchemaTooNew: a bookmark taken
//            under a newer runtime) → `restore_still_ahead`, nothing written; the journal entry stays pending until a
//            runtime that understands those tables finishes it (it holds the rows and the undo bookmark).
// Restoring a shard refused by RuntimeSchemaTooNew from the older runtime (a newer runtime turned out broken and the
// Worker was rolled back) needs `discardNewer` (`ember restore --discard-newer`): whatever the newer runtime wrote after
// the bookmark is lost (the undo bookmark brings it back). Its runtime tables belong to the newer runtime, so prepare
// writes nothing into them: no `pre-restore` row (the undo bookmark is that state) and no `restore_pending` marker.
// The marker lives in the object's key-value storage instead (`AHEAD_MARKER_KEY`, in the same SQLite database, so the
// restore rolls it back too). After the restart, "no longer ahead" proves the restore applied on its own (this runtime
// never lowers `rt_schema`); the marker only tells "not applied" from "applied a bookmark that is still ahead"
// (`aheadFinishDecision`). `bookmarkNow` stays refused on such a shard (it would write `_ember_bookmarks`).
// Nothing in the shard survives the restore, so the System DO journals every scheduled restore and its alarm
// completes it (finish, abort again if needed) if the Worker request dies between prepare and finish. A restore is
// never reported as done before finish confirmed it applied.

import { isAcceptedBy, type AcceptAnswer, type AcceptResult } from "./accept.ts";
import type { InboxMarks } from "./auth-inbox.ts";
import { stringify } from "./wire.ts";
import { READ_ONLY_CODES, refusedCommit } from "./turn-guard.ts";

/** Durable Object PITR history (Cloudflare): bookmarks older than this cannot be restored. */
export const PITR_RETENTION_MS = 30 * 24 * 3_600_000;

export interface BookmarkRow {
  id: number;
  at: number;
  bookmark: string;
  reason: string;
  /**
   * #217 c5c (review A B2): at N Auth shards, the auth inbox's marks read before this bookmark was taken (at or below
   * those in its state). A restore of it owes the profile audit from them. Absent: the audit asks from 0. With #396 the
   * epoch of each mark rides under `e` (`InboxMarks`).
   */
  inbox?: InboxMarks;
}

export interface RestorePrepared {
  /** The platform's undo bookmark (restores the state right before this restore). */
  undo: string;
  /** Every bookmark row before the restore (re-imported into the restored database). */
  rows: BookmarkRow[];
  /** This restore's id (the `restore_pending` marker). */
  nonce: string;
  /** Id of the object instance that scheduled it (a restart makes a new one). */
  instance: string;
}

export interface RestoreFinishInfo {
  nonce: string;
  instance: string;
  rows: BookmarkRow[];
  /** Null when the System DO completes a restore whose undo bookmark it never learned. */
  undo: string | null;
  bookmark: string;
  label: string;
}

/**
 * A restore's outcome on its shard (meta `restore:<nonce>`), written after the `restore_pending` marker (so the
 * restored database never has it) and never deleted: `failed` = never applied (a later finish of this nonce keeps failing); `applied` = the
 * transactional part of finish ran; `done` = finish completed every step.
 */
export type RestoreOutcome =
  | { stage: "failed"; at: number }
  | { stage: "applied" | "done"; at: number; bookmark: string; undo: string | null; label: string };

/**
 * `restoreFinish` refusals: the token the error message starts with. Anchored, because a message may quote a shard
 * name or a bookmark that contains another token.
 */
export const NOT_APPLIED = /^restore_not_applied\b/;
export const NOT_SCHEDULED = /^restore_not_scheduled\b/;
/** workerd's answer for a method that the object's version does not have. */
const NO_COPIES_CALL = /does not implement the method "?restoreCopies\b/;
/**
 * The shard restarted onto runtime tables newer than this runtime understands (RuntimeSchemaTooNew): nothing was
 * written, and the journal entry is kept (retried with backoff) until a runtime that understands them finishes it.
 */
export const STILL_AHEAD = /^restore_still_ahead\b/;

/**
 * Key-value marker of a restore prepared on a shard that only reads: refused by RuntimeSchemaTooNew (`restorePrepare`
 * with `discardNewer`) or by PartialWrite (turn-guard.ts). Not in a SQL table: nothing is written to those.
 */
export const AHEAD_MARKER_KEY = "ember:restore-from-ahead";

export interface AheadMarker {
  nonce: string;
  /** `pending`: scheduled (the restored database never has it); `failed`: scheduling failed, nothing will apply. */
  stage: "pending" | "failed";
}

export const isAheadMarker = (x: unknown): x is AheadMarker =>
  !!x && typeof x === "object" && typeof (x as AheadMarker).nonce === "string" && ((x as AheadMarker).stage === "pending" || (x as AheadMarker).stage === "failed");

/**
 * `restoreFinish` on a shard still refused by RuntimeSchemaTooNew after the restart (nothing in its SQL tables can be
 * read or written). `marker`: this shard's `AHEAD_MARKER_KEY` value.
 *   - `not_scheduled`: this nonce's scheduling failed (marker `failed`): nothing applied, ever;
 *   - `not_applied`: the marker of this nonce is there and this is the instance that scheduled it: not restarted yet;
 *   - `failed`: the marker is there but the object restarted: it restarted without the restore (the marker is newer
 *     than the bookmark, so a restored database never has it). The caller marks it `failed`;
 *   - `still_ahead`: no marker of this nonce: the restore applied, onto a database that is still ahead (a bookmark
 *     taken under the newer runtime), or the restore was prepared while the shard was compatible (#108). Only a runtime
 *     that understands these tables can finish it: nothing is written and the journal keeps the entry.
 * A shard that is no longer ahead never gets here: that alone proves the restore applied (the normal finish).
 */
export function aheadFinishDecision(marker: AheadMarker | null, info: Pick<RestoreFinishInfo, "nonce" | "instance">, instance: string): "not_scheduled" | "not_applied" | "failed" | "still_ahead" {
  if (!marker || marker.nonce !== info.nonce) return "still_ahead";
  if (marker.stage === "failed") return "not_scheduled";
  return info.instance === instance ? "not_applied" : "failed";
}

export interface RestoreResult {
  ok: true;
  shard: string;
  restoredTo: string;
  undo: string;
  /** Shard state after the restore (new epoch: clients resubscribe with full snapshots). */
  version: number;
  epoch: string;
  schemaVersion: string | null;
  /** The shard's copies of other sources' rows (`auth:*`), asked for again; absent: it has none. */
  copies?: RestoreCopies;
}

/** `fresh`: they hold the source's rows of after the restore. `waiting`: still the bookmark's; the shard goes on asking. */
export type RestoreCopies = "fresh" | "waiting";

/** `00000000-00000008-00005119-<hash>`: the format `getCurrentBookmark` returns (R6). */
export const BOOKMARK_RE = /^[0-9a-f]{8}-[0-9a-f]{8}-[0-9a-f]{8}-[0-9a-f]{16,}$/i;

export const isBookmark = (s: string) => BOOKMARK_RE.test(s);

// ------------------------------------------------------------------ Worker admin endpoints

/** What the admin endpoints need from a Shard stub. */
export interface RestoreRpc {
  bookmarks(shard: string): Promise<BookmarkRow[]>;
  bookmarkNow(shard: string, reason: string): Promise<BookmarkRow | null>;
  restorePrepare(shard: string, bookmark: string, label: string, opts?: { discardNewer?: boolean }): Promise<RestorePrepared>;
  restoreAbort(): Promise<void>;
  restoreFinish(shard: string, info: RestoreFinishInfo): Promise<{ version: number; epoch: string; schemaVersion: string | null }>;
  restoreCopies(shard: string): Promise<RestoreCopies | null>;
  acceptPartialWrite(shard: string, by: string): Promise<AcceptAnswer>;
  status(shard: string): Promise<{ ready: boolean; migrationError: { code: string; message: string } | null }>;
}

/** `POST /api/_ember/partial-write/accept`. */
export interface AcceptResponse extends AcceptResult {
  ok: true;
  shard: string;
  /** Why the restarted shard still refuses work, if it does: the deployed schema, or another state of its storage. */
  refused: { code: string; message: string } | null;
}

/** The System DO's restore journal, as the Worker uses it. */
export interface RestoreJournal {
  restoreSettle(nonce: string): Promise<void>;
}

const reply = (body: unknown, status = 200) => new Response(stringify(body), { status, headers: { "content-type": "application/json" } });
const fail = (status: number, code: string, message: string) => reply({ ok: false, error: { code, message } }, status);

/** The answer to a name that the admin API does not open (admin-shard.ts), or null. */
type RefuseShard = (shard: string, given?: unknown) => Promise<Response | null>;

/**
 * `POST /api/_ember/partial-write/accept { shard, by }`: the data a half-saved transaction left stays as it is (accept.ts).
 * 409 on a shard that is not stopped by one, or that only a restore can bring back.
 */
async function handleAccept(request: Request, stub: (shard: string) => RestoreRpc, refuseShard: RefuseShard): Promise<Response> {
  if (request.method !== "POST") return fail(405, "method_not_allowed", "use POST");
  const body = (await request.json().catch(() => null)) as { shard?: unknown; by?: unknown } | null;
  const shard = typeof body?.shard === "string" ? body.shard : "";
  const closed = await refuseShard(shard, body?.shard);
  if (closed) return closed;
  if (!isAcceptedBy(body?.by)) return fail(400, "bad_request", "by must say who accepts the data: 1 to 200 characters on one line");
  let r: AcceptAnswer;
  try {
    r = await stub(shard).acceptPartialWrite(shard, body.by.trim());
  } catch (e) {
    // The object was reset or killed (its memory or CPU limit), possibly after the transaction was durable.
    return fail(500, "accept_unconfirmed", `${shard} was stopped while it accepted the data (${(e as Error)?.message ?? String(e)}): GET /api/_ember/status says whether it is accepted or still stopped, with its data either way`);
  }
  if (!r.ok) return fail(409, r.code, r.message);
  // Accepted and durable. The object restarts to run again (the call fails by design); its first calls may still meet the
  // instance that is going away.
  await stub(shard).restoreAbort().catch(() => undefined);
  let last: unknown;
  for (let i = 0; i < 6; i++) {
    try {
      const { migrationError } = await stub(shard).status(shard);
      const refused = migrationError && { code: migrationError.code, message: migrationError.message };
      return reply({ ok: true, shard, ...r.value, refused } satisfies AcceptResponse);
    } catch (e) {
      last = e;
      await new Promise((done) => setTimeout(done, 100 * 2 ** i));
    }
  }
  return fail(500, "restart_unconfirmed", `the data of ${shard} was accepted, but the shard did not answer after its restart (${(last as Error)?.message ?? String(last)}): look at GET /api/_ember/status`);
}

/**
 * `GET /api/_ember/bookmarks?shard=` (list), `POST /api/_ember/bookmark {shard, label?}` (record now) and
 * `POST /api/_ember/restore {shard, bookmark, label?, discardNewer?}`. The caller has checked the admin token. Target resolution
 * (deploy / time) happens in the CLI, which shows the choice and asks for confirmation; this endpoint restores an
 * exact bookmark.
 */
export async function handleRestoreRequest(
  request: Request,
  url: URL,
  stub: (shard: string) => RestoreRpc,
  refuseShard: RefuseShard,
  journal: RestoreJournal | null = null,
): Promise<Response | null> {
  const path = url.pathname;
  if (path === "/api/_ember/bookmarks") {
    if (request.method !== "GET") return fail(405, "method_not_allowed", "use GET");
    const shard = url.searchParams.get("shard") ?? "global:main";
    const closed = await refuseShard(shard);
    if (closed) return closed;
    return reply({ ok: true, shard, now: Date.now(), retentionMs: PITR_RETENTION_MS, bookmarks: await stub(shard).bookmarks(shard) });
  }
  if (path === "/api/_ember/partial-write/accept") return handleAccept(request, stub, refuseShard);
  if (path !== "/api/_ember/bookmark" && path !== "/api/_ember/restore") return null;
  if (request.method !== "POST") return fail(405, "method_not_allowed", "use POST");
  let body: { shard?: unknown; bookmark?: unknown; label?: unknown; discardNewer?: unknown };
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return fail(400, "bad_request", "expected a JSON body");
  }
  const shard = typeof body.shard === "string" ? body.shard : "";
  const closed = await refuseShard(shard, body.shard);
  if (closed) return closed;
  const label = typeof body.label === "string" && /^[\w.:@-]{1,80}$/.test(body.label) ? body.label : "";
  if (path === "/api/_ember/bookmark") {
    const row = await stub(shard).bookmarkNow(shard, label ? `manual:${label}` : "manual");
    return row ? reply({ ok: true, shard, bookmark: row }) : fail(501, "pitr_unavailable", "this runtime has no point-in-time recovery (local workerd?)");
  }
  const bookmark = typeof body.bookmark === "string" ? body.bookmark.trim() : "";
  if (!isBookmark(bookmark)) return fail(400, "bad_bookmark", "bookmark must look like 0000000a-0000000b-0000000c-<hash>");
  const id = label || new Date().toISOString().replace(/[:.]/g, "");
  let prepared: RestorePrepared;
  try {
    // `discardNewer`: the operator accepts losing what a newer runtime wrote after the bookmark, on a shard refused by
    // RuntimeSchemaTooNew (ignored on any other shard). Without it such a shard refuses (409).
    prepared = await stub(shard).restorePrepare(shard, bookmark, id, body.discardNewer === true ? { discardNewer: true } : {});
  } catch (e) {
    const msg = (e as Error).message ?? String(e);
    if (/invalid bookmark/i.test(msg)) return fail(400, "bad_bookmark", msg);
    if (/restore_in_progress/.test(msg)) return fail(409, "restore_in_progress", msg);
    // global:main (catalog §4.6, F6): the directory root did not record the restore.
    if (/directory_unavailable/.test(msg)) return fail(503, "directory_unavailable", msg);
    // global:main while `ember shards directory migrate` runs (the root says `closed`, catalog §4.6): finish or abort it.
    if (/directory_busy/.test(msg)) return fail(409, "directory_busy", msg);
    const code = (e as { code?: unknown } | null)?.code;
    if (typeof code === "string" && READ_ONLY_CODES.includes(code)) return fail(409, code, msg);
    if (/point-in-time recovery/i.test(msg)) return fail(501, "pitr_unavailable", `${msg} (local workerd has no PITR; restore works on Cloudflare)`);
    // Another transaction of the shard may have been the refused one, and the reset applies a restore already scheduled.
    const refused = refusedCommit(msg);
    if (refused) return fail(503, "unavailable", `${shard} ${refused}; the restore may have been scheduled before: look at GET /api/_ember/status before asking again`);
    return fail(500, "restore_failed", msg);
  }
  // The restore applies when the object restarts: abort it (the call itself fails by design, so its error says
  // nothing), then let restoreFinish tell whether it applied. Abort again only while finish says "not restarted".
  const info: RestoreFinishInfo = { nonce: prepared.nonce, instance: prepared.instance, rows: prepared.rows, undo: prepared.undo, bookmark, label: id };
  const settle = () => journal?.restoreSettle(prepared.nonce).catch(() => undefined);
  let abort = true;
  let last: unknown = null;
  for (let i = 0; i < 6; i++) {
    if (abort) await stub(shard).restoreAbort().catch(() => undefined);
    try {
      const after = await stub(shard).restoreFinish(shard, info);
      await settle();
      // The restore is done whatever this says: a call that fails knows only that the copies were not seen to come. A shard
      // of an older version (a gradual deploy) has no such call: nothing is known of its copies, so nothing is said.
      const copies = await stub(shard).restoreCopies(shard).catch((e: unknown) => (NO_COPIES_CALL.test((e as Error)?.message ?? String(e)) ? null : ("waiting" as const)));
      const out: RestoreResult = { ok: true, shard, restoredTo: bookmark, undo: prepared.undo, ...after, ...(copies ? { copies } : {}) };
      return reply(out);
    } catch (e) {
      const msg = (e as Error)?.message ?? String(e);
      if (NOT_SCHEDULED.test(msg)) {
        await settle();
        return fail(500, "restore_failed", `${msg} (the shard keeps its current data)`);
      }
      if (STILL_AHEAD.test(msg)) {
        // Not settled: the System journal keeps the entry (rows, undo bookmark) for the runtime that can finish it.
        const body = { ok: false, error: { code: "restore_still_ahead", message: msg }, shard, restoredTo: bookmark, undo: prepared.undo, pending: journal !== null };
        return reply(body, 409);
      }
      // Not restarted yet: abort again. Anything else: the aborted instance may still be shutting down; retry.
      abort = NOT_APPLIED.test(msg);
      last = e;
      await new Promise((r) => setTimeout(r, 100 * 2 ** i));
    }
  }
  return fail(
    500,
    "restore_unconfirmed",
    `restore of ${shard} to ${bookmark} is scheduled but not confirmed (${(last as Error)?.message ?? last}): it applies when the shard restarts${journal ? " and the System DO completes it" : ""}; undo bookmark ${prepared.undo}`,
  );
}
