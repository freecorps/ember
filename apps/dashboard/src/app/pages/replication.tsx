// Replication & Outbox: each replication source of the project (the Auth DO for org tables, `global:main` for
// `.replicated()` tables) with its outbox and its targets — how far each target acknowledged (its seq against the
// source's), what still waits and since when, retries against `maxAttempts`, parked targets and the last error — and a
// resync of one target (admin, confirmed, audited as replica.resync). Runtime admin `GET /api/_ember/replicas`;
// the outbox depth, the oldest waiting row and maxAttempts need admin API level 18 (`replicas/lag`). In the pull layout `global:main` has no
// targets: the shards that cannot apply what it publishes are listed instead (level 48).

import { useMemo, useState } from "react";
import { api, ApiError, path } from "../api.ts";
import { ago, fmtNum, fmtTime } from "../format.ts";
import { useApi, useSession } from "../hooks.ts";
import { Badge, ConfirmDialog, Empty, Loading, Mono, Problem, Section, Stat, Table } from "../ui.tsx";

interface TargetRow {
  target: string;
  last_seq: number;
  /** `global:main` only: how far the drain read the log for this target. */
  scan_seq?: number;
  snapshot: number;
  attempts: number;
  /** The `auth` source: sends in a row without an answer. They use up no attempt. */
  silent?: number;
  next_at: number;
  dead: number;
  last_error: string | null;
  delivered_at: number | null;
  pending: number;
  /** Level 18. */
  oldest_at?: number | null;
}

interface SourceStatus {
  enabled: boolean;
  journal: number;
  convert?: { failures: number; retryAt: number; error: string } | null;
  seq?: number;
  targets: TargetRow[];
  next: number | null;
  /** Level 18. */
  outbox?: { seq: number; depth: number; parked: number; oldestAt: number | null };
  maxAttempts?: number;
  /** The pull layout: the shards fetch their changes, and those that cannot apply them say so (level 48). */
  publish?: { layout: "pull" | "migrating" };
  failing?: { count: number; more: boolean; shards: FailingShard[] } | { error: string };
}

interface FailingShard {
  shard: string;
  error: { code: string; message: string };
  since: number;
  at: number;
  failures: number;
  held: { tl: [number, string]; seq: number } | null;
  wants: { tl: [number, string]; seq: number } | null;
  nextAt: number | null;
}

interface ReplicasBody {
  tables: Array<{ name: string; source: string }>;
  /** N Auth shards (#217 c5b2): `auth` and `auth:<k>`, one per Auth shard; a shard that did not answer is `{ ok: false, error }`. */
  sources: Record<string, SourceStatus | { ok: false; error: string }>;
}

/** Auth shard k > 0's source name, `auth:<k>` (k in 1..63, the server's family rule); its tables say `auth`. */
const AUTH_SHARD = /^auth:(?:[1-9]|[1-5][0-9]|6[0-3])$/;
/** The declared source of an actual one: `auth` for an Auth shard's, any other name as is (`fx:3` stays `fx:3`). */
const declared = (name: string) => (AUTH_SHARD.test(name) ? "auth" : name);

/** Targets the runtime lists per source (parked and retrying first). */
const TARGETS_LISTED = 100;

const SOURCE_LABEL: Record<string, string> = { auth: "Auth DO (organizations)", "global:main": "global:main (.replicated() tables)" };

const age = (at: number | null | undefined) => (typeof at === "number" && at > 0 ? ago(at).replace(/ ago$/, "") : "—");

function state(t: TargetRow, max: number | undefined): { label: string; tone: "ok" | "bad" | "warn" | "info" | undefined; title?: string } {
  if (t.dead) return { label: "parked", tone: "bad", title: `Failed ${t.attempts}${max ? ` of ${max}` : ""} attempts; ${t.next_at > Date.now() ? `next try ${fmtTime(t.next_at)}, or at a resync` : "waits for a resync"}` };
  // No answer is no refusal: it is sent again and never parked.
  if (t.silent) return { label: t.snapshot ? "resync: no answer" : "no answer", tone: "warn", title: `${t.silent} in a row, sent again; next ${fmtTime(t.next_at)}` };
  const tries = `${t.attempts}${max ? `/${max}` : ""}`;
  // A failed resync keeps `snapshot = 1` and counts its attempts (parked at maxAttempts): show the retry, not "queued".
  if (t.snapshot) return t.attempts > 0 ? { label: `resync retrying ${tries}`, tone: "warn", title: `Next attempt ${fmtTime(t.next_at)}` } : { label: "resync queued", tone: "info" };
  if (t.attempts > 0) return { label: `retrying ${tries}`, tone: "warn", title: `Next attempt ${fmtTime(t.next_at)}` };
  if (t.pending > 0) return { label: "delivering", tone: "info" };
  return { label: "in sync", tone: "ok" };
}

export function Replication({ project, env }: { project: string; env: string }) {
  const s = useSession();
  const data = useApi<ReplicasBody>(path("/api/replicas", { project, env }));
  const [q, setQ] = useState("");
  const [resync, setResync] = useState<{ source: string; target: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError | null>(null);
  const sources = useMemo(() => Object.entries(data.data?.sources ?? {}), [data.data]);
  const tablesOf = (source: string) => (data.data?.tables ?? []).filter((t) => t.source === source).map((t) => t.name);
  const lagFields = sources.some(([, v]) => "outbox" in v && v.outbox !== undefined);

  return (
    <>
      <div className="toolbar">
        <input type="search" placeholder="Filter targets…" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Filter targets" />
        <span className="spacer" />
        <button type="button" onClick={data.reload} disabled={data.loading}>
          Refresh
        </button>
      </div>
      {data.error ? (
        <Problem error={data.error} onRetry={data.reload} />
      ) : !data.data ? (
        <Loading lines={5} />
      ) : !sources.length ? (
        <Empty>No replication in this deployment: no .replicated() tables and no organization replication from auth (ember.replicate in auth.config.ts).</Empty>
      ) : (
        <>
          {!lagFields && (
            <div className="notice info">
              <strong>Outbox depth, oldest pending age and maxAttempts need a newer runtime</strong>
              <p className="muted">
                This runtime predates admin API level 18. Run <code>npm i @freecorps/ember-runtime@latest</code> and <code>ember deploy</code>; targets and resync work meanwhile.
              </p>
            </div>
          )}
          {sources.map(([name, src]) => (
            <SourcePanel
              key={name}
              name={name}
              src={src}
              tables={tablesOf(declared(name))}
              filter={q.trim()}
              canResync={s.isAdmin}
              onResync={(target) => (setError(null), setResync({ source: name, target }))}
            />
          ))}
        </>
      )}
      <ConfirmDialog
        open={!!resync}
        title={`Resync ${resync?.target ?? ""}?`}
        confirmLabel="Resync"
        busy={busy}
        error={error}
        onCancel={() => setResync(null)}
        onConfirm={async () => {
          if (!resync) return;
          setBusy(true);
          try {
            // A target's resync goes to its source by declared name: the runtime routes it to the target's home.
            const source = declared(resync.source);
            const r = await api.post<{ value: Record<string, { ok: boolean; targets?: number; error?: string }> }>("/api/replicas/resync", { project, env, shard: resync.target, source });
            const out = r.value?.[source];
            if (out && out.ok === false) throw new ApiError(409, "resync_refused", out.error ?? "the source refused the resync");
            s.toast({ text: `Resync of ${resync.target} queued`, detail: `from ${resync.source}` });
            setResync(null);
            data.reload();
          } catch (e) {
            setError(e as ApiError);
          } finally {
            setBusy(false);
          }
        }}
      >
        <p>
          <Mono>{resync?.source}</Mono> re-reads every row <Mono>{resync?.target}</Mono> should hold and replaces its replica rows with them; the deltas queued meanwhile apply on top. It clears a parked target. Recorded in the audit log.
        </p>
      </ConfirmDialog>
    </>
  );
}

/** The shards that cannot apply what `global:main` publishes, as each wrote it (pull layout). */
function Failing({ of, filter }: { of: NonNullable<SourceStatus["failing"]>; filter: string }) {
  if ("error" in of) {
    return (
      <div className="notice bad" role="alert">
        <strong>Unknown whether every shard can apply its changes</strong>
        <p className="err-text">{of.error}</p>
      </div>
    );
  }
  if (!of.count) return <p className="muted small">No shard reports that it cannot apply its changes.</p>;
  const shards = of.shards.filter((f) => !filter || f.shard.includes(filter));
  return (
    <>
      <div className="notice bad" role="alert">
        <strong>
          {fmtNum(of.count)}
          {of.more ? " or more shards" : of.count === 1 ? " shard" : " shards"} cannot apply the replicated changes
        </strong>
        <p>Each keeps the rows it has and tries again, up to an hour apart. A resync of all shards, or another version of the app, is tried at once.</p>
      </div>
      <Table
        label="Shards that cannot apply"
        empty="No failing shard matches."
        rowKeys={shards.map((f) => f.shard)}
        cols={[{ h: "Shard" }, { h: "Has seq", num: true }, { h: "Error" }, { h: "Failing for" }, { h: "Failures", num: true }, { h: "Reported" }, { h: "Next try" }]}
        rows={shards.map((f) => [
          <Mono>{f.shard}</Mono>,
          <span title={f.held ? `lineage ${f.held.tl.join("/")}` : undefined}>
            {f.held ? fmtNum(f.held.seq) : "no copy"}
            {f.wants && (
              <span className="muted" title={`lineage ${f.wants.tl.join("/")}`}>
                {" "}
                / {fmtNum(f.wants.seq)}
                {f.held && f.held.tl.join("/") !== f.wants.tl.join("/") ? " of a new lineage" : ""}
              </span>
            )}
          </span>,
          <span className="err-text">
            {f.error.code}: {f.error.message}
          </span>,
          <span title={fmtTime(f.since)}>{age(f.since)}</span>,
          fmtNum(f.failures),
          <span title={fmtTime(f.at)}>{ago(f.at)}</span>,
          f.nextAt !== null && f.nextAt > Date.now() ? fmtTime(f.nextAt) : <span className="muted">at its next check</span>,
        ])}
      />
      {of.shards.length < of.count && <p className="muted small">The {fmtNum(of.shards.length)} listed are not all of them.</p>}
    </>
  );
}

function SourcePanel({ name, src: given, tables, filter, canResync, onResync }: { name: string; src: SourceStatus | { ok: false; error: string }; tables: string[]; filter: string; canResync: boolean; onResync: (target: string) => void }) {
  if (!("targets" in given)) {
    return (
      <Section id={`source-${name}`} title={<>Source <Mono>{name}</Mono></>}>
        <div className="notice bad" role="alert">
          <strong>No answer from this source</strong>
          <p className="err-text">{given.error}</p>
        </div>
      </Section>
    );
  }
  const src = given;
  const seq = src.outbox?.seq ?? src.seq;
  const targets = src.targets.filter((t) => !filter || t.target.includes(filter));
  const parked = src.targets.filter((t) => t.dead).length;
  const max = src.maxAttempts;
  return (
    <Section
      id={`source-${name}`}
      title={
        <>
          Source <Mono>{name}</Mono> <span className="muted small">{SOURCE_LABEL[name] ?? (AUTH_SHARD.test(name) ? `Auth shard ${name.slice(5)} (organizations)` : "")}</span>
        </>
      }
      actions={tables.length ? <span className="muted small">tables: {tables.join(", ")}</span> : undefined}
    >
      {!src.enabled ? (
        <Empty>Replication is not enabled for this source.</Empty>
      ) : (
        <>
          <div className="stats" aria-label={`Outbox of ${name}`}>
            <Stat label="Outbox depth" value={src.outbox ? fmtNum(src.outbox.depth) : "—"} tone={src.outbox && src.outbox.depth > 1000 ? "warn" : undefined} hint={name === "global:main" ? "log rows kept" : "rows waiting"} />
            <Stat label="Oldest pending" value={src.outbox ? age(src.outbox.oldestAt) : "—"} tone={src.outbox?.oldestAt && Date.now() - src.outbox.oldestAt > 5 * 60_000 ? "warn" : undefined} hint={src.outbox?.oldestAt ? fmtTime(src.outbox.oldestAt) : undefined} />
            <Stat label="Source seq" value={seq === undefined ? "—" : fmtNum(seq)} />
            <Stat
              label="Parked targets"
              value={fmtNum(parked)}
              tone={parked ? "bad" : undefined}
              hint={[src.targets.length >= TARGETS_LISTED ? `of the ${TARGETS_LISTED} listed` : null, name !== "global:main" && src.outbox?.parked ? `${fmtNum(src.outbox.parked)} rows kept for inspection` : null].filter(Boolean).join("; ") || undefined}
            />
            <Stat label="maxAttempts" value={max === undefined ? "—" : fmtNum(max)} hint="before a batch is parked" />
            {src.journal > 0 && <Stat label="Journal" value={fmtNum(src.journal)} hint="changes not converted yet" />}
          </div>
          {src.convert && (
            <div className="notice bad" role="alert">
              <strong>Journal conversion failing</strong>
              <p>
                {fmtNum(src.convert.failures)} failures in a row, next try {fmtTime(src.convert.retryAt)}: <span className="err-text">{src.convert.error}</span>
              </p>
            </div>
          )}
          {src.failing && <Failing of={src.failing} filter={filter} />}
          <Table
            label={`Targets of ${name}`}
            empty={src.publish?.layout === "pull" ? "The shards fetch their changes from R2: this source keeps no list of them." : filter ? "No target matches." : "No targets yet."}
            rowKeys={targets.map((t) => t.target)}
            cols={[{ h: "Target" }, { h: "Acked seq", num: true }, { h: "Lag" }, { h: "State" }, { h: "Last error" }, { h: "Delivered" }, { h: "" }]}
            rows={targets.map((t) => {
              const st = state(t, max);
              return [
                <Mono>{t.target}</Mono>,
                <span title={seq !== undefined ? `source seq ${seq}` : undefined}>
                  {fmtNum(t.last_seq)}
                  {seq !== undefined && <span className="muted"> / {fmtNum(seq)}</span>}
                </span>,
                <span className={`lag${t.pending ? " warn" : ""}`}>
                  {t.pending ? `${fmtNum(t.pending)} pending` : "0 pending"}
                  {t.oldest_at ? <span className="muted"> · oldest {age(t.oldest_at)}</span> : null}
                </span>,
                <Badge tone={st.tone} title={st.title}>
                  {st.label}
                </Badge>,
                t.last_error ? <span className="err-text">{t.last_error}</span> : <span className="muted">—</span>,
                <span title={fmtTime(t.delivered_at)}>{ago(t.delivered_at)}</span>,
                canResync ? (
                  <button type="button" onClick={() => onResync(t.target)} aria-label={`Resync ${t.target}`}>
                    Resync
                  </button>
                ) : (
                  ""
                ),
              ];
            })}
          />
          {src.targets.length >= TARGETS_LISTED && <p className="muted small">The first {TARGETS_LISTED} targets (parked and retrying first).</p>}
        </>
      )}
    </Section>
  );
}
