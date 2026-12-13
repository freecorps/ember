// Users and sessions of the project's Auth Durable Object: search, see a user's sessions (never their tokens) and
// revoke one or all. At N Auth shards (#217 c6b) the list pages by the runtime's opaque cursor, picks one shard or all,
// and says when a shard did not answer: its users come on a later page, and the count is not shown. Revoking deletes the sessions (no new token is issued for them) and cuts the user's live sockets
// on the catalog's shards; a JWT already issued expires within minutes.

import { useEffect, useState } from "react";
import { api, ApiError, path } from "../api.ts";
import { ago, fmtNum, fmtTime } from "../format.ts";
import { useApi, useSession } from "../hooks.ts";
import { Badge, ConfirmDialog, Dialog, Loading, Mono, Problem, Table } from "../ui.tsx";

interface User {
  id: string;
  email: string | null;
  name: string | null;
  emailVerified: boolean;
  createdAt: number | null;
}

interface Session {
  id: string;
  userId: string;
  createdAt: number | null;
  expiresAt: number | null;
  ipAddress: string | null;
  userAgent: string | null;
  active: boolean;
}

/** `POST auth/revoke`'s answer; level 34 (`auth-revoke-derived`) adds what the runtime derived and what it could not reach. */
type RevokeAnswer = {
  revoked: number;
  sockets: number;
  derived?: Record<string, number>;
  failed?: string[];
  unresolved?: string[];
  underived?: string[];
  partial?: string[];
  uncataloged?: Record<string, number>;
  lossy?: boolean;
};

/** What the runtime derived and what the cut did not cover, for the toast (empty against an older runtime). */
function revokeNotes(v: RevokeAnswer): string {
  const plural = (n: number, what: string) => `${n} ${what}${n === 1 ? "" : "s"}`;
  const sum = (r: Record<string, number> | undefined) => Object.values(r ?? {}).reduce((a, n) => a + n, 0);
  const notes = [
    ...(v.derived && Object.keys(v.derived).length ? [`${plural(sum(v.derived), "derived shard")} (${Object.entries(v.derived).map(([k, n]) => `${k} ${n}`).join(", ")})`] : []),
    ...(v.failed?.length ? [`${plural(v.failed.length, "shard")} unreachable`] : []),
    ...(v.unresolved?.length ? [`${plural(v.unresolved.length, "derived shard")} not checked`] : []),
    ...(sum(v.uncataloged) ? [`${plural(sum(v.uncataloged), "derived shard")} not in the catalog (not cut)`] : []),
    ...(v.underived?.length ? [`not derived for ${v.underived.join(", ")}`] : []),
    ...(v.partial?.length ? [`derived in part for ${v.partial.join(", ")}`] : []),
    ...(v.lossy ? ["the shard catalog reports a loss"] : []),
  ];
  return notes.length ? ` (${notes.join("; ")})` : "";
}

/** A page: at N Auth shards `next` is an opaque cursor, `shards` is N, and `total` is absent when a shard did not answer. */
type Page = { users: User[]; total?: number; next: number | string | null; shards?: number; missingShards?: Array<{ shard: number; error: string }> };

export function Users({ project, env, initialQuery }: { project: string; env: string; initialQuery?: string }) {
  // `initialQuery`: the route's search (`users/<email>`, the command palette's link).
  const [draft, setDraft] = useState(initialQuery ?? "");
  const [q, setQ] = useState(initialQuery ?? "");
  const [cursor, setCursor] = useState<number | string>(0);
  const [shard, setShard] = useState<number | null>(null);
  useEffect(() => {
    const t = setTimeout(() => {
      setQ(draft.trim());
      setCursor(0);
    }, 250);
    return () => clearTimeout(t);
  }, [draft]);
  const users = useApi<Page>(path("/api/users", { project, env, q, cursor: cursor || null, shard }));
  const n = users.data?.shards;
  const missing = users.data?.missingShards ?? [];
  // The shards this page asked: the one picked, else every shard the answer names (never fewer than it says missing).
  const asked = shard !== null ? 1 : Math.max(n ?? 1, missing.length);
  const [open, setOpen] = useState<User | null>(null);
  return (
    <>
      <div className="toolbar">
        <input type="search" placeholder="Search email or name…" value={draft} onChange={(e) => setDraft(e.target.value)} aria-label="Search users" />
        {n !== undefined && (
          <select
            aria-label="Auth shard"
            value={shard ?? ""}
            onChange={(e) => {
              setShard(e.target.value === "" ? null : Number(e.target.value));
              setCursor(0);
            }}
          >
            <option value="">All {n} Auth shards</option>
            {Array.from({ length: n }, (_, k) => (
              <option key={k} value={k}>
                Shard {k}
              </option>
            ))}
          </select>
        )}
        {users.data?.total !== undefined && <span className="muted small">{fmtNum(users.data.total)} users</span>}
        <span className="spacer" />
        <button type="button" onClick={users.reload}>
          Refresh
        </button>
      </div>
      {users.error ? (
        <Problem error={users.error} onRetry={users.reload} />
      ) : !users.data ? (
        <Loading lines={6} />
      ) : (
        <>
          {missing.length > 0 && (
            <div className="notice warn" role="status">
              Partial page: {asked - missing.length} of {asked} Auth shard{asked === 1 ? "" : "s"} answered; {missing.map((m) => `shard ${m.shard}`).join(", ")} did not. Their users come on a
              later page, and the count is unknown until every shard answers.
            </div>
          )}
          <Table
            label="Users"
            empty={q ? "No user matches." : "No users yet."}
            onRow={(i) => setOpen(users.data!.users[i]!)}
            cols={[{ h: "Email" }, { h: "Name" }, { h: "Verified" }, { h: "Created" }, { h: "Id" }]}
            rows={users.data.users.map((u) => [
              u.email ?? "—",
              u.name ?? "—",
              u.emailVerified ? <Badge tone="ok">verified</Badge> : <Badge>no</Badge>,
              <span title={fmtTime(u.createdAt)}>{ago(u.createdAt)}</span>,
              <Mono>{u.id}</Mono>,
            ])}
          />
          <div className="toolbar">
            <span className="spacer" />
            <button type="button" disabled={!cursor} onClick={() => setCursor(0)}>
              First page
            </button>
            <button type="button" disabled={users.data.next === null} onClick={() => setCursor(users.data!.next ?? 0)}>
              Next →
            </button>
          </div>
        </>
      )}
      {open && <SessionsDialog key={open.id} project={project} env={env} user={open} onClose={() => setOpen(null)} />}
    </>
  );
}

function SessionsDialog({ project, env, user, onClose }: { project: string; env: string; user: User; onClose: () => void }) {
  const s = useSession();
  const sessions = useApi<{ sessions: Session[] }>(path("/api/users/sessions", { project, env, user: user.id }));
  const [revoke, setRevoke] = useState<{ sessionId: string | null } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ApiError | null>(null);
  const run = async () => {
    if (!revoke) return;
    setBusy(true);
    setError(null);
    try {
      const r = await api.post<{ value: RevokeAnswer }>("/api/users/revoke", { project, env, userId: user.id, ...(revoke.sessionId ? { sessionId: revoke.sessionId } : {}) });
      s.toast({ text: `Ended ${r.value.revoked} session${r.value.revoked === 1 ? "" : "s"} of ${user.email ?? user.id}; ${r.value.sockets} live connection${r.value.sockets === 1 ? "" : "s"} cut${revokeNotes(r.value)}` });
      setRevoke(null);
      sessions.reload();
    } catch (e) {
      setError(e as ApiError);
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <Dialog open={!revoke} onClose={onClose} title={user.email ?? user.id} wide>
        <div className="dialog-body">
          <dl className="kv">
            <dt>Id</dt>
            <dd className="mono">{user.id}</dd>
            <dt>Name</dt>
            <dd>{user.name ?? "—"}</dd>
            <dt>Created</dt>
            <dd>{fmtTime(user.createdAt)}</dd>
          </dl>
          <h3>Sessions</h3>
          {sessions.error ? (
            <Problem error={sessions.error} />
          ) : !sessions.data ? (
            <Loading />
          ) : (
            <Table
              label="Sessions"
              empty="No sessions."
              cols={[{ h: "Started" }, { h: "Expires" }, { h: "IP" }, { h: "Device" }, { h: "" }, { h: "" }]}
              rows={sessions.data.sessions.map((x) => [
                <span title={fmtTime(x.createdAt)}>{ago(x.createdAt)}</span>,
                fmtTime(x.expiresAt),
                <Mono>{x.ipAddress ?? "—"}</Mono>,
                <span className="muted small" title={x.userAgent ?? ""}>
                  {(x.userAgent ?? "—").slice(0, 60)}
                </span>,
                x.active ? <Badge tone="ok">active</Badge> : <Badge>expired</Badge>,
                s.isAdmin ? (
                  <button type="button" className="small" onClick={() => (setError(null), setRevoke({ sessionId: x.id }))}>
                    Revoke
                  </button>
                ) : null,
              ])}
            />
          )}
        </div>
        {s.isAdmin && (
          <footer className="dialog-foot">
            <span className="spacer" />
            <button type="button" className="danger-text" disabled={!sessions.data?.sessions.length} onClick={() => (setError(null), setRevoke({ sessionId: null }))}>
              Sign out everywhere…
            </button>
          </footer>
        )}
      </Dialog>
      <ConfirmDialog
        open={!!revoke}
        title={revoke?.sessionId ? "Revoke this session?" : `Sign ${user.email ?? user.id} out everywhere?`}
        confirmLabel={revoke?.sessionId ? "Revoke session" : "Sign out everywhere"}
        danger
        busy={busy}
        error={error}
        onCancel={() => setRevoke(null)}
        onConfirm={() => void run()}
      >
        <p>
          The session{revoke?.sessionId ? "" : "s"} end now and their live connections are cut on the shards in the catalog. A token issued in the last minutes stays valid until it expires (5 min) elsewhere. Recorded in the audit log.
        </p>
      </ConfirmDialog>
    </>
  );
}
