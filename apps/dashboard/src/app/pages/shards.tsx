// Shards of an environment (the catalog; live status on demand) and one shard's detail: status, live counters, bookmarks with
// "record now" and "restore to this" (admin; typed confirmation on protected environments).

import { useEffect, useState } from "react";
import { api, ApiError, path } from "../api.ts";
import { ago, blobBacklogText, fmtBytes, fmtNum, fmtTime, short } from "../format.ts";
import { href, useApi, useSession } from "../hooks.ts";
import { ShardGate } from "../shard-gate.tsx";
import { Badge, ConfirmDialog, Empty, Loading, Mono, Problem, Section, Stat, Table } from "../ui.tsx";
import { catalogState, migrationState, statusPath } from "./health.tsx";
import type { BlobUsageBody, BlobWaiting, Bookmark, ShardRow, StatusBody } from "./types.ts";

/** How long the filter waits after the last keystroke (each search is one D1 query; no shard is woken). */
export const SHARD_SEARCH_DEBOUNCE_MS = 250;

export function Shards({ project, env, shard }: { project: string; env: string; shard?: string }) {
  const [q, setQ] = useState("");
  const [term, setTerm] = useState("");
  useEffect(() => {
    const t = setTimeout(() => setTerm(q.trim()), SHARD_SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(t);
  }, [q]);
  // The catalog (D1) only: typing, paging and opening the screen never wake a shard. The live status of the listed
  // shards (up to 50 Durable Objects) is asked for by the button; the detail of a selected shard asks for its own.
  const list = useApi<{ shards: ShardRow[]; expected?: string | null }>(path("/api/shards", { project, env, q: term }));
  // A bucketed catalog (#218 slice 8: every new environment) is not in the registry's D1 table read above: no shard
  // row is ever written there, so an empty list would read as "no shards" (the bucket-aware screen is #333).
  const caps = useApi<{ directory?: "global" | "buckets" | null }>(path("/api/capabilities", { project, env }));
  const bucketed = caps.data?.directory === "buckets";
  const rows = list.data?.shards ?? [];
  const [check, setCheck] = useState<string[] | null>(null);
  const status = useApi<StatusBody>(check?.length ? statusPath(project, env, check) : null);
  const live = new Map((status.data?.shards ?? []).map((s) => [s.shard, s]));
  const selected = shard ? rows.findIndex((r) => r.shard === shard) : -1;
  return (
    <div className={shard ? "split" : undefined}>
      <div>
        <div className="toolbar">
          <input type="search" placeholder="Filter shards…" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Filter shards" />
          <span className="muted small">Catalog: reported after each migration and hourly while active.</span>
          <button type="button" onClick={list.reload}>
            Refresh
          </button>
          <button
            type="button"
            disabled={!rows.length || status.loading}
            title="Asks the project for the live status of the listed shards (wakes up to 50 Durable Objects)"
            onClick={() => {
              const names = rows.slice(0, 50).map((r) => r.shard);
              if (check && check.join("\n") === names.join("\n")) status.reload();
              else setCheck(names);
            }}
          >
            {status.loading ? "Checking…" : "Check live status"}
          </button>
        </div>
        {status.error && <Problem error={status.error} onRetry={status.reload} />}
        {list.error ? (
          <Problem error={list.error} onRetry={list.reload} />
        ) : !list.data ? (
          <Loading lines={6} />
        ) : (
          <>
            {/* Decided by the layout the runtime reports, never by the rows (review A on #390, A-M1): a migrated environment
                keeps its older D1 rows, listed below the notice. */}
            {bucketed && (
              <div className="notice info" role="status" aria-label="Bucketed shard catalog">
                <strong>This environment's shard catalog is bucketed</strong>
                <p className="muted">
                  Its shards are listed in the catalog's buckets, not in the registry this screen reads, so{" "}
                  {rows.length ? "only the shards registered before the catalog moved appear below" : "none appear here"}. Listing them on this screen comes with #333;
                  meanwhile, run <code>ember shards ls --env {env}</code>.
                </p>
              </div>
            )}
            {(!bucketed || rows.length > 0) && (
              <Table
                label="Shards"
                empty={q ? "No shard matches." : "No shard has reported yet. Shards report to the catalog after their first migration."}
                selected={selected >= 0 ? selected : null}
                onRow={(i) => (location.hash = href({ project, env, section: "shards", shard: rows[i]!.shard }))}
                cols={[{ h: "Shard" }, { h: "Size", num: true }, { h: "Schema" }, { h: "Migration" }, { h: "Last write" }, { h: "Reported" }]}
                rows={rows.map((s) => {
                  // A live answer from before a deploy (another expected schema) no longer says anything: the catalog does.
                  const fresh = live.get(s.shard);
                  const st = fresh && (!list.data?.expected || fresh.expectedVersion === list.data.expected) ? fresh : undefined;
                  const m = st ? migrationState(st) : catalogState(s, list.data?.expected);
                  return [
                    <Mono>{s.shard}</Mono>,
                    fmtBytes(st?.databaseSize ?? s.db_size),
                    <Mono>{short(st?.schemaVersion ?? s.schema_version)}</Mono>,
                    <Badge {...(m.tone ? { tone: m.tone } : {})}>{m.text}</Badge>,
                    ago(s.last_write),
                    ago(s.reported_at),
                  ];
                })}
              />
            )}
          </>
        )}
      </div>
      {shard && (
        <ShardGate key={shard} project={project} env={env} shard={shard}>
          <ShardDetail project={project} env={env} shard={shard} />
        </ShardGate>
      )}
    </div>
  );
}

interface Inspection {
  version: number;
  subs: number;
  queries: number;
  shared: number;
  stats: { reruns: number; identityRuns: number; batches: number; booted: number };
  rows: { read: number; written: number };
  jobs: unknown[];
  bookmarks: number;
  /** Bodies of `v.blob()` fields; null: the shard never had one. Absent from an older runtime. */
  blobs?: BlobWaiting | null;
}

/** The bodies of `v.blob()` fields. What waits comes with the shard's counters; the numbers per table read a row for each body, so only on demand. */
function Bodies({ scope, waiting, size }: { scope: { project: string; env: string; shard: string }; waiting: BlobWaiting; size: number | undefined }) {
  const [count, setCount] = useState(false);
  const usage = useApi<BlobUsageBody>(count ? path("/api/blobs", scope) : null);
  const atLeast = usage.data?.atLeast ? "at least " : "";
  return (
    <Section
      title="Bodies (v.blob())"
      id="bodies"
      actions={
        <button type="button" onClick={() => (count ? usage.reload() : setCount(true))} disabled={usage.loading}>
          {count ? "Count again" : "Count per table"}
        </button>
      }
    >
      {waiting.bytes * 2 > waiting.limit ? (
        <div className={waiting.bytes >= waiting.limit * 0.9 ? "notice bad" : "notice"}>{blobBacklogText(waiting)}</div>
      ) : (
        <p className={waiting.lastError ? "bad small" : "muted small"}>
          {waiting.bodies ? `${fmtNum(waiting.bodies)} wait for their copy to R2 (${fmtBytes(waiting.bytes)}), the oldest written ${ago(waiting.oldestAt)}` : "None waits for its copy to R2"}
          {waiting.lastError ? `; ${waiting.lastError}` : "."}
        </p>
      )}
      {usage.error ? (
        <Problem error={usage.error} />
      ) : usage.data ? (
        <>
          <Table
            label="Bodies per table"
            empty="No bodies."
            cols={[{ h: "Table" }, { h: "Bodies", num: true }, { h: "Bytes", num: true }, { h: "In the shard", num: true }, { h: "Deleted, kept for a restore", num: true }]}
            rows={usage.data.tables.map((t) => [
              <Mono>{t.table}</Mono>,
              `${atLeast}${fmtNum(t.bodies)}`,
              `${atLeast}${fmtBytes(t.bytes)}`,
              `${fmtNum(t.hereBodies)} · ${fmtBytes(t.hereBytes)}`,
              `${fmtNum(t.goneBodies)} · ${fmtBytes(t.goneBytes)}`,
            ])}
          />
          <p className="muted small">
            The rest is in R2. The shard's own database has {fmtBytes(size)}.{usage.data.atLeast ? " Only the first 100,000 files and bodies were counted." : ""}
          </p>
        </>
      ) : count ? (
        <Loading />
      ) : null}
    </Section>
  );
}

function ShardDetail({ project, env, shard }: { project: string; env: string; shard: string }) {
  const s = useSession();
  const scope = { project, env, shard };
  const status = useApi<StatusBody>(path("/api/status", scope));
  const inspect = useApi<{ shard: Inspection }>(path("/api/inspect", scope));
  const marks = useApi<{ bookmarks: Bookmark[]; retentionMs: number; now: number }>(path("/api/bookmarks", scope));
  const [restore, setRestore] = useState<Bookmark | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError | null>(null);
  const st = status.data?.shards[0];
  const m = migrationState(st);
  const i = inspect.data?.shard;

  const record = async () => {
    setBusy(true);
    try {
      const r = await api.post<{ bookmark: Bookmark }>("/api/bookmark", { ...scope, label: "dashboard" });
      s.toast({ text: `Bookmark recorded on ${shard}`, detail: r.bookmark.bookmark });
      marks.reload();
    } catch (e) {
      s.toast({ kind: "bad", text: (e as ApiError).message });
    } finally {
      setBusy(false);
    }
  };
  const doRestore = async (typed: string | null) => {
    if (!restore) return;
    setBusy(true);
    setError(null);
    try {
      const r = await api.post<{ undo: string }>("/api/restore", { ...scope, bookmark: restore.bookmark, ...(typed ? { confirm: typed } : {}) });
      s.toast({ text: `${shard} restored to bookmark #${restore.id}. Undo bookmark:`, detail: r.undo });
      setRestore(null);
      marks.reload();
      status.reload();
    } catch (e) {
      setError(e as ApiError);
    } finally {
      setBusy(false);
    }
  };

  return (
    <aside className="detail" aria-label={`Shard ${shard}`}>
      <header className="detail-head">
        <h2>
          <Mono>{shard}</Mono>
        </h2>
        <a className="icon" href={href({ project, env, section: "shards" })} aria-label="Close shard detail">
          ×
        </a>
      </header>
      <div className="detail-links">
        <a href={href({ project, env, section: "data", shard })}>Browse data →</a>
      </div>
      {status.error ? (
        <Problem error={status.error} />
      ) : !st ? (
        <Loading lines={2} />
      ) : (
        <div className="stats compact">
          <Stat label="Migration" value={<Badge {...(m.tone ? { tone: m.tone } : {})}>{m.text}</Badge>} />
          <Stat label="Size" value={fmtBytes(st.databaseSize)} />
          <Stat label="Version" value={fmtNum(st.version)} hint="commits" />
          <Stat label="Schema" value={<Mono>{short(st.schemaVersion)}</Mono>} />
        </div>
      )}
      {st?.migrationError && (
        <div className="notice bad">
          <strong>{st.migrationError.code}</strong>
          <p>{st.migrationError.message}</p>
        </div>
      )}
      <Section title="Live" id="live">
        {inspect.error ? (
          <Problem error={inspect.error} />
        ) : !i ? (
          <Loading lines={2} />
        ) : (
          <dl className="kv">
            <dt>Subscriptions</dt>
            <dd>{fmtNum(i.subs)}</dd>
            <dt>Cached queries</dt>
            <dd>
              {fmtNum(i.queries)} <span className="muted">({fmtNum(i.shared)} shared)</span>
            </dd>
            <dt>Re-runs since boot</dt>
            <dd>{fmtNum(i.stats.reruns)}</dd>
            <dt>Rows read / written</dt>
            <dd>
              {fmtNum(i.rows.read)} / {fmtNum(i.rows.written)}
            </dd>
            <dt>Pending jobs</dt>
            <dd>{fmtNum(i.jobs.length)}</dd>
          </dl>
        )}
      </Section>
      {i?.blobs && <Bodies scope={scope} waiting={i.blobs} size={st?.databaseSize} />}
      <Section
        title="Bookmarks"
        id="bookmarks"
        actions={
          s.isAdmin && (
            <button type="button" onClick={record} disabled={busy}>
              Record bookmark
            </button>
          )
        }
      >
        {marks.error ? (
          <Problem error={marks.error} />
        ) : !marks.data ? (
          <Loading />
        ) : !marks.data.bookmarks.length ? (
          <Empty>No bookmarks yet. The shard records one at each deploy, migration and hour of activity.</Empty>
        ) : (
          <Table
            label="Bookmarks"
            cols={[{ h: "#", num: true }, { h: "When" }, { h: "Reason" }, { h: "" }]}
            rows={[...marks.data.bookmarks].reverse().slice(0, 50).map((b) => [
              fmtNum(b.id),
              <span title={fmtTime(b.at)}>{ago(b.at)}</span>,
              <Mono>{b.reason}</Mono>,
              s.isAdmin && b.bookmark ? (
                <button type="button" className="small" onClick={() => (setError(null), setRestore(b))}>
                  Restore…
                </button>
              ) : null,
            ])}
          />
        )}
      </Section>
      <ConfirmDialog
        open={!!restore}
        title={`Restore ${shard}?`}
        confirmLabel="Restore shard"
        danger
        expected={s.isProtected(env) ? shard : null}
        busy={busy}
        error={error}
        onCancel={() => setRestore(null)}
        onConfirm={doRestore}
      >
        {restore && (
          <>
            <p>
              Every write to <Mono>{shard}</Mono> after bookmark #{restore.id} ({fmtTime(restore.at)}, <Mono>{restore.reason}</Mono>) is undone. Connected clients resubscribe.
            </p>
            <p className="muted">The answer carries an undo bookmark that brings the current state back. This is recorded in the audit log.</p>
          </>
        )}
      </ConfirmDialog>
    </aside>
  );
}
