// `ember shards accept <kind:key> --by <name>` (#493, docs/design/partial-writes.md §5): the way out of a shard stopped by
// `PartialWrite` that keeps what was written since the last bookmark. The other one is `ember restore`.

import { listBookmarks, promptYesNo, type BookmarkRow } from "./restore.ts";
import { AdminApiError, adminRequest, type AdminTarget } from "./shards.ts";

/** Counting the file references again reads every document of the tables with files. */
const ACCEPT_TIMEOUT_MS = 120_000;

/** `POST /api/_ember/partial-write/accept` (runtime restore.ts `AcceptResponse`). */
export interface AcceptResponse {
  shard: string;
  accepted: { at: number; by: string; undo: string | null };
  staged: Array<{ table: string; index: string; kind: string }>;
  refcounts: number | null;
  refused: { code: string; message: string } | null;
}

export interface AcceptOptions {
  shard: string;
  by?: string;
  yes?: boolean;
  json?: boolean;
  confirm?: (question: string) => Promise<boolean>;
  log?: (line: string) => void;
}

const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");

/** Returns the runtime's answer, or null when the operator did not confirm. */
export async function acceptCommand(t: AdminTarget, o: AcceptOptions): Promise<AcceptResponse | null> {
  const log = o.log ?? ((l: string) => console.log(l));
  const by = o.by?.trim();
  if (!by) throw new Error("shards accept needs --by <name>: the shard records who accepted the data");
  if (o.json && !o.yes) throw new Error("shards accept --json needs --yes: it prints the answer only, not what it is about to do");
  const { shard } = o;
  const status = await adminRequest<{ shards: Array<{ shard: string; migrationError: { code?: string; message?: string } | null }> }>(t, "GET", `/api/_ember/status?shard=${encodeURIComponent(shard)}`);
  const stop = status.shards.find((s) => s.shard === shard)?.migrationError ?? null;
  if (stop?.code !== "PartialWrite") throw new Error(`${shard} is not stopped by a half-saved transaction${stop ? ` but by ${stop.code}: ${stop.message}` : ""}; nothing was changed`);

  if (!o.json) {
    const last = await listBookmarks({ url: t.url, adminToken: t.adminToken, ...(t.fetch ? { fetch: t.fetch } : {}) }, shard)
      .then((rows) => rows.filter((r) => r.bookmark).reduce<BookmarkRow | null>((a, b) => (a && a.at > b.at ? a : b), null))
      .catch(() => null);
    log(`accept the data of ${shard} as it is`);
    log("  A transaction was saved halfway: some of its writes are there and the rest are not, and nothing says which.");
    log("  Documents, jobs and files stay as they are. Aggregates, search and vector indexes are built again (queries that use them");
    log("  fail with IndexNotReady until then; external indexes are sent every document again), and file references are counted again.");
    log("  Clients load everything anew. One that was not told its mutation had run sends it again, over what was half saved.");
    log(`  The other way out loses what was written since instead: ember restore --shard ${shard} --to ${last ? `${last.bookmark} (${last.reason}, ${iso(last.at)})` : "<bookmark>"}`);
  }
  if (!o.yes && !(await (o.confirm ?? promptYesNo)(`Accept the data of ${shard}, as ${by}?`))) {
    log("cancelled");
    return null;
  }
  let r: AcceptResponse;
  try {
    r = await adminRequest<AcceptResponse>({ ...t, timeoutMs: t.timeoutMs ?? ACCEPT_TIMEOUT_MS }, "POST", "/api/_ember/partial-write/accept", { shard, by });
  } catch (e) {
    if (e instanceof AdminApiError && e.status === 404) throw new Error("the deployed runtime cannot accept a half-saved transaction (it needs admin API level 41): deploy a newer one, or restore the shard");
    throw e;
  }
  if (o.json) {
    log(JSON.stringify(r, null, 2));
    return r;
  }
  log(`accepted ${shard} (by ${r.accepted.by}, ${iso(r.accepted.at)})`);
  if (r.staged.length) log(`  building again: ${r.staged.map((x) => `${x.table}.${x.index}`).join(", ")} (ember shards inspect ${shard} shows the rows left)`);
  if (r.refcounts !== null) log(`  file references counted: ${r.refcounts} file(s) in use`);
  if (r.refused) log(`  the shard still refuses work: ${r.refused.code}: ${r.refused.message}`);
  if (r.accepted.undo) log(`  back to the stopped shard: ember restore --shard ${shard} --to ${r.accepted.undo}`);
  return r;
}
