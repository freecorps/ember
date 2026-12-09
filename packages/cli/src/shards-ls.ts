// `ember shards ls` over the live catalog (#218 slice 7a′2, docs/design/catalog.md §7.2, §15 row 9). Once an
// environment is in the `buckets` layout its shards stop upserting their D1 row, so the registry's `shards` table is a
// snapshot frozen at the switch (new shards are not in it at all). With the admin token, on a runtime that says
// `buckets`, the listing is the union of the runtime's `GET /api/_ember/shards?kinds=all&fields=report` stream and the
// registry's rows, in shard order: SIZE, LAST WRITE and REPORTED from the bucket's last report (within 2×, then ¼),
// else the registry row, each marked approximate (`~`, `approx` in `--json`), and a row only the registry knows marked
// `source: "registry"`. Never a stale D1 list shown as the catalog: without the token, with a runtime that cannot be
// read or that predates `shards-report`, the registry's rows are printed under a "registry snapshot" label. A `global`
// environment read with the token is today's listing (its registry rows are the catalog).

import { compareCodePoints } from "@freecorps/ember-server";
import { isShardName, KINDS_ALL_FEATURE } from "./catalog.ts";
import { adminFetch, adminRequest, bytes, table, type AdminTarget, type CatalogShard } from "./shards.ts";

/** The admin feature of `fields=report` (level 33, slice 7a′1). */
export const REPORT_FEATURE = "shards-report";
const APPROX = ["dbSize", "lastWrite", "reportedAt"] as const;
export type ApproxField = (typeof APPROX)[number];

/** A row of `ember shards ls`: the registry's columns, any of them unknown (null) for a shard the registry lacks. */
export interface ListedShard {
  shard: string;
  kind: string;
  key: string;
  schemaVersion: string | null;
  dbSize: number | null;
  lastWrite: number | null;
  reportedAt: number | null;
  /** The columns that are approximate (the live listing of a bucketed environment). */
  approx?: ApproxField[];
  /** `registry`: the row comes from the registry alone (a snapshot, or a shard the live catalog did not list). */
  source?: "registry";
}

export interface ShardListing {
  shards: ListedShard[];
  /** Set when the listing is the registry snapshot: why the live catalog was not read. */
  snapshot?: string;
  /** The live catalog of a bucketed environment (the union), not the registry's rows. */
  live?: true;
  /** The live catalog has an unacknowledged loss (catalog §4.4): it may miss shards. */
  lossy?: true;
}

type LiveRow = { shard: string; kind: string; key: string; schemaVersion: string | null; dbSize: number | null; lastWrite: number | null; reportedAt: number | null };
const str = (x: unknown) => (typeof x === "string" ? x : null);
const num = (x: unknown) => (typeof x === "number" && Number.isFinite(x) ? x : null);
const message = (e: unknown) => String((e as Error)?.message ?? e);

/** The runtime's features and layout (`capabilities.directory.layout`; a runtime without it is `global`). */
async function capabilities(t: AdminTarget): Promise<{ features: string[]; layout: string }> {
  const { res, text } = await adminFetch(t, "GET", "/api/_ember/capabilities");
  // A runtime without the endpoint predates the catalog: `global`, as every environment was then.
  if (res.status === 404) return { features: [], layout: "global" };
  const body = ((): { ok?: unknown; features?: unknown; directory?: { layout?: unknown } } | null => {
    try {
      return JSON.parse(text) as { ok?: unknown; features?: unknown; directory?: { layout?: unknown } } | null;
    } catch {
      return null;
    }
  })();
  if (!res.ok || body?.ok !== true) throw new Error(`GET /api/_ember/capabilities answered HTTP ${res.status}`);
  const features = Array.isArray(body.features) ? body.features.filter((f): f is string => typeof f === "string") : [];
  return { features, layout: body.directory?.layout === "buckets" ? "buckets" : "global" };
}

/** The runtime's catalog with each row's last report, every page (`kind`: that kind's rows only), and whether it is lossy. */
async function liveRows(t: AdminTarget, kind: string | undefined): Promise<{ rows: LiveRow[]; lossy: boolean }> {
  const rows: LiveRow[] = [];
  let lossy = false;
  // One kind: from just before its first name, until a row past its range (names sort by kind first, in code points:
  // `<kind>:` precedes every one of its names, and a row of another kind sorts either before it, skipped, or after it).
  let cursor: string | null = kind ? `${kind}:` : null;
  for (let pages = 0; pages < 100_000; pages++) {
    const q = ["kinds=all", "fields=report", "lossy=ok", ...(cursor ? [`cursor=${encodeURIComponent(cursor)}`] : [])].join("&");
    const body = await adminRequest<{ shards?: unknown; next?: unknown; lossy?: unknown }>(t, "GET", `/api/_ember/shards?${q}`);
    if (!Array.isArray(body.shards)) throw new Error("GET /api/_ember/shards: an answer without shards");
    if (body.lossy === true) lossy = true;
    for (const x of body.shards as Array<Record<string, unknown>>) {
      const shard = str(x.shard);
      if (shard === null) continue;
      if (kind && !shard.startsWith(`${kind}:`)) {
        if (compareCodePoints(shard, `${kind}:`) < 0) continue;
        return { rows, lossy };
      }
      rows.push({ shard, kind: str(x.kind) ?? shard.slice(0, shard.indexOf(":")), key: str(x.key) ?? shard.slice(shard.indexOf(":") + 1), schemaVersion: str(x.schemaVersion), dbSize: num(x.dbSize), lastWrite: num(x.lastWrite), reportedAt: num(x.reportedAt) });
    }
    if (body.next === null || body.next === undefined) return { rows, lossy };
    if (typeof body.next !== "string" || body.next === cursor) throw new Error("GET /api/_ember/shards: a page without progress");
    cursor = body.next;
  }
  throw new Error("GET /api/_ember/shards: too many pages");
}

const marked = (s: Omit<ListedShard, "approx" | "source">): ListedShard => {
  const approx = APPROX.filter((f) => s[f] !== null);
  return approx.length ? { ...s, approx } : { ...s };
};
const maxOf = (a: number | null, b: number | null) => (a === null ? b : b === null ? a : Math.max(a, b));

/**
 * `ember shards ls`'s rows: `registry` reads the registry's rows (sentinels dropped, catalog §7.3), `registryLayout`
 * the layout the registry records for the environment, `admin` is the environment's Worker with the admin token (null:
 * none given, so the snapshot), `kind` one kind only.
 */
export async function shardListing(o: { registry: () => Promise<CatalogShard[]>; registryLayout?: () => Promise<"buckets" | "global" | null>; admin: (() => AdminTarget) | null; kind?: string }): Promise<ShardListing> {
  const registry = (await o.registry()).filter((s) => isShardName(s.shard) && (!o.kind || s.kind === o.kind));
  const snapshot = (why: string): ShardListing => ({ shards: registry.map((s) => ({ ...s, source: "registry" as const })), snapshot: why });
  if (!o.admin) return snapshot("no admin token: set EMBER_ADMIN_TOKEN or pass --admin-token to list the live catalog");
  let target: AdminTarget;
  let caps: { features: string[]; layout: string };
  try {
    target = o.admin();
    caps = await capabilities(target);
  } catch (e) {
    return snapshot(`the runtime could not be read: ${message(e)}`);
  }
  // `global`: every shard upserts its registry row, so the registry is the catalog (today's listing). Unless the
  // registry itself records `buckets` (a URL that reaches another Worker, a runtime that does not say): never the
  // frozen rows unlabeled (review A, A-m5).
  if (caps.layout !== "buckets") {
    if ((await o.registryLayout?.().catch(() => null)) === "buckets") return snapshot("the registry records the buckets layout but the runtime reports none: check --env and the Worker's URL");
    return { shards: registry.map((s) => ({ ...s })) };
  }
  if (!caps.features.includes(REPORT_FEATURE) || !caps.features.includes(KINDS_ALL_FEATURE)) return snapshot(`the runtime predates ${REPORT_FEATURE} (admin level 33): deploy a newer runtime to list the live catalog`);
  let live: { rows: LiveRow[]; lossy: boolean };
  try {
    live = await liveRows(target, o.kind);
  } catch (e) {
    return snapshot(`the live catalog could not be read: ${message(e)}`);
  }
  const byName = new Map(registry.map((s) => [s.shard, s]));
  const shards: ListedShard[] = [];
  for (const r of live.rows) {
    const reg = byName.get(r.shard);
    byName.delete(r.shard);
    // The bucket's last report first; the registry row (frozen at the switch) for what no report carried yet.
    shards.push(marked({ shard: r.shard, kind: r.kind, key: r.key, schemaVersion: r.schemaVersion ?? reg?.schemaVersion ?? null, dbSize: r.dbSize ?? reg?.dbSize ?? null, lastWrite: maxOf(r.lastWrite, reg?.lastWrite ?? null), reportedAt: r.reportedAt ?? reg?.reportedAt ?? null }));
  }
  for (const reg of byName.values()) shards.push({ ...marked(reg), source: "registry" });
  shards.sort((a, b) => compareCodePoints(a.shard, b.shard));
  return { shards, live: true, ...(live.lossy ? { lossy: true as const } : {}) };
}

const when = (ms: number | null) => (ms ? new Date(ms).toISOString().replace("T", " ").slice(0, 19) : "-");

/** The label above a snapshot: the count of shards it cannot show is unknown until `/shards/stats` (#333, 7a″). */
export const snapshotLabel = (why: string): string => `registry snapshot (${why}); shards it cannot show: unknown`;
export const LOSSY_NOTE = "the shard catalog has an unacknowledged loss, so this listing may miss shards: see `ember shards directory status`";

export function formatShardListing(l: ShardListing): string {
  const head = [...(l.snapshot !== undefined ? [snapshotLabel(l.snapshot)] : []), ...(l.lossy ? [LOSSY_NOTE] : [])].map((x) => `${x}\n\n`).join("");
  if (!l.shards.length) return `${head}${l.live ? "No shards in the catalog for this environment yet (a shard registers itself at its first request)." : "No shards in the registry catalog for this environment yet (a shard reports itself after its first writes)."}`;
  const approx = (s: ListedShard, f: ApproxField, text: string) => (s.approx?.includes(f) ? `${text}~` : text);
  const out = table(
    ["SHARD", "KIND", "SIZE", "SCHEMA", "LAST WRITE", "REPORTED"],
    l.shards.map((s) => [s.shard, s.kind, approx(s, "dbSize", s.dbSize === null ? "-" : bytes(s.dbSize)), s.schemaVersion?.slice(0, 12) ?? "-", approx(s, "lastWrite", when(s.lastWrite)), approx(s, "reportedAt", when(s.reportedAt))]),
    [2],
  );
  const total = l.shards.reduce((a, s) => a + (s.dbSize ?? 0), 0);
  const tilde = l.shards.some((s) => s.approx?.includes("dbSize")) ? "~" : "";
  return `${head}${out}\n\n${l.shards.length} shard${l.shards.length === 1 ? "" : "s"}, ${bytes(total)}${tilde}`;
}
