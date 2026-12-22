// The Schedules page's due indexes (#247, docs/design/due-indexes.md §10): what each `.due()` index of a shard has
// waiting, and its parked rows with their errors, retried after a confirmation.

import { useState } from "react";
import { api, type ApiError, path } from "../api.ts";
import { ago, fmtNum, fmtTime } from "../format.ts";
import { useApi, useSession } from "../hooks.ts";
import { Badge, ConfirmDialog, Loading, Mono, Problem, Section, Table } from "../ui.tsx";

/** A due index as the runtime's `GET due` lists it. */
interface Due {
  table: string;
  index: string;
  fn: string;
  next: number | null;
  /** Counted up to 10,000. */
  dueNow: number;
  retrying: number;
  leased: number;
  parked: number;
  halted: boolean;
  deferredUntil: number | null;
  /** False while its index is being built. */
  ready: boolean;
}

interface ParkedRow {
  id: string;
  due: number | null;
  attempts: number;
  lastError: string | null;
  parkedAt: number | null;
}

/** The parked rows to give back: one, or (`id` null) every one of the index. */
type Retry = { table: string; index: string; id: string | null; parked: number };

type Scope = { project: string; env: string; shard: string };

const DUE_COUNT_MAX = 10_000;
const PAGE = 50;
const nameOf = (d: { table: string; index: string }) => `${d.table}.${d.index}`;

function DueState({ due }: { due: Due }) {
  if (due.halted) return <Badge tone="bad">halted</Badge>;
  if (!due.ready) return <Badge tone="warn">index being built</Badge>;
  if (due.deferredUntil !== null && due.deferredUntil > Date.now()) return <Badge tone="warn">held until {fmtTime(due.deferredUntil)}</Badge>;
  return <Badge tone="ok">ok</Badge>;
}

export function DueIndexes(scope: Scope) {
  const s = useSession();
  const { shard } = scope;
  const list = useApi<{ value: Due[] }>(path("/api/due", { ...scope }));
  const [retry, setRetry] = useState<Retry | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError | null>(null);
  /** Bumped by a retry: the parked tables start over at their first page. */
  const [round, setRound] = useState(0);
  const ask = (r: Retry) => {
    setError(null);
    setRetry(r);
  };
  const reload = () => {
    list.reload();
    setRound((n) => n + 1);
  };
  const confirm = async () => {
    if (!retry) return;
    setBusy(true);
    try {
      const { table, index, id } = retry;
      const r = await api.post<{ value: { retried: number } }>("/api/due/retry", { ...scope, table, index, ...(id === null ? {} : { ids: [id] }) });
      const n = r.value.retried;
      s.toast({ text: n ? `${fmtNum(n)} row${n === 1 ? "" : "s"} of ${nameOf(retry)} will be delivered again` : `No row of ${nameOf(retry)} was parked any more` });
      setRetry(null);
      reload();
    } catch (e) {
      setError(e as ApiError);
    } finally {
      setBusy(false);
    }
  };
  const due = list.data?.value ?? [];
  return (
    <Section
      id="due"
      title={
        <>
          Due indexes on <Mono>{shard}</Mono>
        </>
      }
      actions={
        <button type="button" onClick={reload}>
          Refresh
        </button>
      }
    >
      {list.error ? (
        <Problem error={list.error} onRetry={list.reload} />
      ) : !list.data ? (
        <Loading />
      ) : (
        <>
          <Table
            label="Due indexes"
            empty={
              <>
                No due indexes. Declare one with <code>.due()</code> in <code>ember/schema.ts</code>.
              </>
            }
            rowKeys={due.map(nameOf)}
            cols={[{ h: "Index" }, { h: "Handler" }, { h: "State" }, { h: "Next" }, { h: "Due now", num: true }, { h: "Retrying", num: true }, { h: "Leased", num: true }, { h: "Parked", num: true }]}
            rows={due.map((d) => [
              <Mono>{nameOf(d)}</Mono>,
              <Mono>{d.fn}</Mono>,
              <DueState due={d} />,
              d.next === null ? "—" : fmtTime(d.next),
              d.dueNow >= DUE_COUNT_MAX ? `${fmtNum(DUE_COUNT_MAX)}+` : fmtNum(d.dueNow),
              fmtNum(d.retrying),
              fmtNum(d.leased),
              d.parked ? <span className="bad">{fmtNum(d.parked)}</span> : "0",
            ])}
          />
          {due
            .filter((d) => d.parked > 0)
            .map((d) => (
              <Parked key={`${nameOf(d)}/${round}`} scope={scope} due={d} onRetry={ask} />
            ))}
        </>
      )}
      <ConfirmDialog
        open={!!retry}
        title={!retry ? "" : retry.id === null ? `Retry every parked row of ${nameOf(retry)}?` : "Retry this row?"}
        confirmLabel={retry?.id === null ? "Retry all" : "Retry"}
        busy={busy}
        error={error}
        onCancel={() => setRetry(null)}
        onConfirm={() => void confirm()}
      >
        {retry && (
          <p>
            {retry.id === null ? `The parked rows (${fmtNum(retry.parked)} at the last refresh)` : <Mono>{retry.id}</Mono>} of <Mono>{nameOf(retry)}</Mono> on <Mono>{shard}</Mono> {retry.id === null ? "are" : "is"} delivered again as soon as due, with fresh attempts. A row whose handler still fails is parked again.
          </p>
        )}
        <p className="muted">Recorded in the audit log.</p>
      </ConfirmDialog>
    </Section>
  );
}

/** The parked rows of one due index, a page at a time. */
function Parked({ scope, due, onRetry }: { scope: Scope; due: Due; onRetry: (r: Retry) => void }) {
  const s = useSession();
  const { table, index, parked } = due;
  const [cursors, setCursors] = useState<Array<string | null>>([null]);
  const list = useApi<{ value: { rows: ParkedRow[]; cursor: string | null } }>(path("/api/due/parked", { ...scope, table, index, cursor: cursors[cursors.length - 1] ?? null, limit: PAGE }));
  const rows = list.data?.value.rows ?? [];
  const next = list.data?.value.cursor ?? null;
  return (
    <>
      <div className="toolbar">
        <h3>
          Parked in <Mono>{nameOf(due)}</Mono>
        </h3>
        <span className="spacer" />
        {s.isAdmin && (
          <button type="button" onClick={() => onRetry({ table, index, id: null, parked })}>
            Retry all…
          </button>
        )}
      </div>
      <p className="muted small hint">{due.halted ? "This index is halted: it delivers nothing until parked rows are retried, changed or deleted. " : ""}A parked row used up its attempts and is not delivered again until it is retried, its due field changes, or it is deleted.</p>
      {list.error ? (
        <Problem error={list.error} onRetry={list.reload} />
      ) : !list.data ? (
        <Loading />
      ) : (
        <>
          <Table
            label={`Parked rows of ${nameOf(due)}`}
            empty="No parked row on this page."
            rowKeys={rows.map((r) => r.id)}
            cols={[{ h: "Row" }, { h: "Due" }, { h: "Parked" }, { h: "Attempts", num: true }, { h: "Last error" }, { h: "" }]}
            rows={rows.map((r) => [
              <Mono>{r.id}</Mono>,
              r.due === null ? "—" : fmtTime(r.due),
              r.parkedAt === null ? "—" : <span title={fmtTime(r.parkedAt)}>{ago(r.parkedAt)}</span>,
              fmtNum(r.attempts),
              r.lastError ?? "",
              s.isAdmin ? (
                <button type="button" className="small" onClick={() => onRetry({ table, index, id: r.id, parked })}>
                  Retry
                </button>
              ) : null,
            ])}
          />
          {(cursors.length > 1 || next !== null) && (
            <div className="toolbar">
              <span className="spacer" />
              <button type="button" disabled={cursors.length < 2} onClick={() => setCursors((c) => c.slice(0, -1))}>
                ← Prev
              </button>
              <span className="muted small">page {cursors.length}</span>
              <button type="button" disabled={next === null} onClick={() => setCursors((c) => [...c, next])}>
                Next →
              </button>
            </div>
          )}
        </>
      )}
    </>
  );
}
