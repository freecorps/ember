/**
 * The `e2eeComponent` screen in the Ember Dashboard (docs/design/e2ee.md §9.2 `apps/dashboard`, PR 8): READ-ONLY state
 * of the shard picked in the dashboard (an org's shard, or `global:main` for the replicated directory). It shows what
 * the server stores in clear anyway and never a key: chain heads and policy (`org_state`), scopes and epochs with a
 * public-key fingerprint (`scopes`), member and grant counts, pending revocations, the directory's users and devices
 * (public keys only by fingerprint), the Key Transparency logs (`kt_log`, never `kt_log_keys`) and migration jobs.
 *
 * What it is not: verification. Everything here is the server's own reading, which a compromised server can fake;
 * only a client's verifier (`verifyOrgSigchain`, `verifyUserWithKt`…) authenticates a chain. The screen says so.
 *
 * Migration jobs: the `migration_jobs` rows as they are (PR 3's skeleton; PR 7 writes them). Starting, pausing or
 * cancelling one, with the typed confirmation of a destructive action, is PR 7's (`ember e2ee migrate`); its functions
 * join this screen as `rowActions` through `e2eeDashboardSpec(fns, { migrationActions })`, the extension point.
 * Internal: `component.ts` registers the queries and the spec.
 */

import type { DashboardQuery, DashboardSpecInput, DashboardWrite } from "@freecorps/ember-server";

type Row = Record<string, unknown>;
interface Range {
  eq(field: string, value: unknown): Range;
}
interface Q {
  take(n: number): Row[];
  order(o: "asc" | "desc"): Q;
  withIndex(index: string, r?: (q: Range) => Range): Q;
}
interface Db {
  query(table: string): Q;
}
type Ctx = { db: unknown };

/** Rows shown per table (the screen is a glance, not an export). */
export const DASHBOARD_ROWS = 200;
/** A counter reads at most this many rows and shows `"1000+"` above it (never a truncated number as if exact). */
export const DASHBOARD_COUNT_CAP = 1_000;
/**
 * Rows one screen query reads at most, every counter and table of it together: far below the engine's limit of
 * 16,384 documents per transaction, however busy the shard (many logs, many users). A counter the budget cuts short
 * shows what it read with a `+` (`"340+"`, `"0+"`), never a number as if exact.
 */
export const DASHBOARD_READ_BUDGET = 12_000;

const q = (ctx: Ctx, table: string): Q => (ctx.db as Db).query(table);
const rows = (ctx: Ctx, table: string, n = DASHBOARD_ROWS): Row[] => q(ctx, table).take(n);
const fp = (b: unknown): string | null => (b instanceof Uint8Array ? Array.from(b.subarray(0, 8), (x) => x.toString(16).padStart(2, "0")).join("") : null);

/** The reads left to one screen query (`DASHBOARD_READ_BUDGET`), shared by everything it reads. */
class Budget {
  private left = DASHBOARD_READ_BUDGET;
  /** At most `n` rows of `query`, fewer when the budget is short; `short`: the budget, not the data, stopped it. */
  take(query: Q, n: number): { rows: Row[]; short: boolean } {
    const k = Math.max(0, Math.min(n, this.left));
    const got = k > 0 ? query.take(k) : [];
    this.left -= got.length;
    return { rows: got, short: k < n && got.length === k };
  }
  /** A counter: up to `DASHBOARD_COUNT_CAP`, `"1000+"` above it, `"n+"` when the budget ran out first. */
  count(query: Q): number | string {
    const r = this.take(query, DASHBOARD_COUNT_CAP + 1);
    return counted(r.rows.length, r.short);
  }
}
const counted = (n: number, short: boolean): number | string => (n > DASHBOARD_COUNT_CAP ? `${DASHBOARD_COUNT_CAP}+` : short ? `${n}+` : n);
/**
 * The pending revocations, through the index `by_resolved` (`resolvedSeq` is set to the `remove_member` link's seq once
 * it is signed, never before; resolved rows are never deleted). Not a `.filter()`: the engine counts the rows a filter
 * drops toward the read limit, and 17,000 resolved rows made `overview` throw `TooManyDocumentsRead` (re-check S1).
 */
const pending = (ctx: Ctx) => q(ctx, "pending_revocations").withIndex("by_resolved", (r) => r.eq("resolvedSeq", undefined));
const isUnresolved = (r: Row) => r.resolvedSeq === undefined || r.resolvedSeq === null;
/** `by_resolved` still backfilling (the deploy that added it, on a shard with revocations): shown as such, not a number. */
const BACKFILLING = "indexing…";
const whileBackfilling = <T>(read: () => T, otherwise: T): T => {
  try {
    return read();
  } catch (e) {
    if ((e as { code?: unknown } | null)?.code === "IndexNotReady") return otherwise;
    throw e;
  }
};

/** Counters of the shard. */
export function overview(ctx: Ctx) {
  const b = new Budget();
  return {
    orgs: b.count(q(ctx, "org_state")),
    scopes: b.count(q(ctx, "scopes")),
    members: b.count(q(ctx, "org_members")),
    grants: b.count(q(ctx, "e2ee_grants")),
    // An index range, capped like the other counters: never a scan of the resolved ones.
    pendingRevocations: whileBackfilling<number | string>(() => b.count(pending(ctx)), BACKFILLING),
    users: b.count(q(ctx, "users")),
    devices: b.count(q(ctx, "user_devices")),
    ktLogs: b.count(q(ctx, "kt_log")),
    migrationJobs: b.count(q(ctx, "migration_jobs")),
  };
}

/** Each org chain's head and the policy the server holds for it. */
export function chains(ctx: Ctx) {
  return rows(ctx, "org_state").map((s) => {
    const policy = (s.policy ?? {}) as { enabled?: boolean; suite?: string; verificationMode?: string; adminRecovery?: boolean; modules?: unknown };
    return {
      _id: s._id,
      orgId: s.orgId,
      chainGen: s.chainGen,
      seq: s.seq,
      head: fp(s.head),
      rootSuite: s.rootSuite,
      rootKey: fp(s.rootKey),
      admins: Array.isArray(s.admins) ? s.admins.length : 0,
      enabled: policy.enabled === true,
      suite: policy.suite ?? null,
      verificationMode: policy.verificationMode ?? null,
      adminRecovery: policy.adminRecovery === true,
      modules: policy.modules === "all" ? "all" : Array.isArray(policy.modules) ? policy.modules.join(", ") : null,
    };
  });
}

/** Scopes by epoch (newest first per scope) with a fingerprint of the published public key. */
export function scopes(ctx: Ctx) {
  return rows(ctx, "scopes")
    .map((s) => ({ _id: s._id, orgId: s.orgId, chainGen: s.chainGen, scope: s.scope, epoch: s.epoch, kem: s.kem, corporate: s.corporate === true, seq: s.seq, publicKey: fp(s.publicKey) }))
    .sort((a, b) => String(a.scope).localeCompare(String(b.scope)) || Number(b.epoch) - Number(a.epoch));
}

/**
 * The directory (this shard's copy): users and their devices, public keys by fingerprint. Each user's devices are read
 * from the table of the same mode as the user row (`users` → `user_devices` when replicated in `global:main`,
 * `dir_users` → `dir_user_devices` in an `e2ee_dir:<userId>` shard when sharded), through the `by_user` index: never a
 * page of every device matched in memory. In sharded mode pick the user's `e2ee_dir:` shard to see them.
 */
export function directory(ctx: Ctx) {
  const b = new Budget();
  // Both user lists first (2 × DASHBOARD_ROWS, far below the budget), then their devices: busy users of `users` never
  // leave `dir_users` empty as if it had none (re-check N3); only their device counts read as a lower bound.
  const lists = (["users", "dir_users"] as const).map((table) => ({ table, users: b.take(q(ctx, table), DASHBOARD_ROWS) }));
  return lists.flatMap(({ table, users }) => {
    const list = users.rows.map((u) => {
      const mine = b.take(
        q(ctx, table === "users" ? "user_devices" : "dir_user_devices").withIndex("by_user", (r) => r.eq("userId", u.userId)),
        DASHBOARD_COUNT_CAP + 1,
      );
      return {
        _id: u._id,
        userId: u.userId,
        chainGen: u.chainGen,
        seq: u.seq,
        suite: u.suite ?? null,
        devices: counted(mine.rows.length, mine.short),
        revoked: counted(mine.rows.filter((d) => d.revoked === true).length, mine.short || mine.rows.length > DASHBOARD_COUNT_CAP),
      };
    });
    // A list the budget cut short (not reachable with today's constants, kept if they change) ends with a marker
    // row, never a list that looks complete or empty.
    return users.short ? [...list, truncatedRow(table, list.length)] : list;
  });
}

/** The row a list cut short by the read budget ends with: `userId` reads `"dir_users: 12+ (read budget)"`. */
const truncatedRow = (table: string, shown: number) => ({ _id: `${table}:truncated`, userId: `${table}: ${shown}+ (read budget)`, chainGen: null, seq: null, suite: null, devices: null, revoked: null, truncated: true });

/**
 * Revocations (a member removed in Better Auth; `resolved` once its `remove_member` is signed): the pending ones first
 * (`by_resolved`), then the most recently resolved, `DASHBOARD_ROWS` in all.
 */
export function revocations(ctx: Ctx) {
  const open = whileBackfilling(() => pending(ctx).take(DASHBOARD_ROWS), null);
  const list = open ?? rows(ctx, "pending_revocations");
  const rest = open && open.length < DASHBOARD_ROWS ? q(ctx, "pending_revocations").withIndex("by_resolved").order("desc").take(DASHBOARD_ROWS - open.length).filter((r) => !isUnresolved(r)) : [];
  return list.concat(rest).map((r) => ({ _id: r._id, orgId: r.orgId, userId: r.userId, reason: r.reason, at: r.at, resolved: !isUnresolved(r) }));
}

/** Key Transparency logs of this shard: size, last STH time, batch state. Never the log's signing key. */
export function kt(ctx: Ctx) {
  // Per log, through each table's index on `logId` and capped per log (a count above the cap reads "1000+"), all of
  // it within the query's read budget: one busy log reads at most the cap, and many logs never pass the read limit.
  const b = new Budget();
  const per = (table: "kt_pending" | "kt_blocked", logId: unknown) => b.count(q(ctx, table).withIndex(table === "kt_pending" ? "by_order" : "by_entity", (r) => r.eq("logId", logId)));
  return b.take(q(ctx, "kt_log"), DASHBOARD_ROWS).rows.map((l) => ({
    _id: l._id,
    logId: l.logId,
    treeSize: l.treeSize,
    logRoot: fp(l.logRoot),
    mapRoot: fp(l.mapRoot),
    timestamp: l.timestamp,
    sthKey: fp(l.sthKey),
    scheduled: l.scheduled === true,
    failures: l.failures ?? 0,
    gate: l.gate ?? null,
    pending: per("kt_pending", l.logId),
    blocked: per("kt_blocked", l.logId),
  }));
}

/** Migration jobs as stored (see the module notes). */
export function migrations(ctx: Ctx) {
  return rows(ctx, "migration_jobs").map((j) => ({ _id: j._id, orgId: j.orgId, kind: j.kind, table: j.table, state: j.state, createdAt: j.createdAt, updatedAt: j.updatedAt }));
}

/** Registered dashboard queries (as `component.ts` builds them). */
export type E2eeDashboardFns = Record<"overview" | "chains" | "scopes" | "directory" | "revocations" | "kt" | "migrations", DashboardQuery>;

/**
 * The screen (`defineComponent({ dashboard })`). `migrationActions`: PR 7's job functions (pause, resume, cancel…),
 * added to the migration jobs table as row actions (`fromRow: { jobId: "_id" }`); a destructive one gets the
 * dashboard's typed confirmation on protected environments.
 */
export function e2eeDashboardSpec(f: E2eeDashboardFns, o: { migrationActions?: Array<{ id: string; label: string; fn: DashboardWrite; destructive?: boolean; description?: string }> } = {}): DashboardSpecInput {
  return {
    label: "E2EE",
    icon: "shield",
    description: "Read-only state of end-to-end encryption on this shard: chain heads and policy, scopes and epochs, the directory, Key Transparency and migrations. The server's own reading, never a key: only a client's verifier authenticates a chain.",
    tabs: [
      {
        id: "chains",
        label: "Chains",
        blocks: [
          {
            kind: "stats",
            id: "overview",
            query: f.overview,
            items: [
              { label: "Orgs", path: "orgs", format: "number" },
              { label: "Scopes (epochs)", path: "scopes", format: "number" },
              { label: "Members", path: "members", format: "number" },
              { label: "Grants", path: "grants", format: "number" },
              { label: "Pending revocations", path: "pendingRevocations", format: "number" },
              { label: "Migration jobs", path: "migrationJobs", format: "number" },
            ],
          },
          {
            kind: "table",
            id: "chains",
            query: f.chains,
            rowKey: "_id",
            columns: [
              { label: "Org", path: "orgId", format: "code" },
              { label: "Generation", path: "chainGen", format: "number" },
              { label: "Head seq", path: "seq", format: "number" },
              { label: "Head", path: "head", format: "code" },
              { label: "E2EE", path: "enabled", format: "boolean" },
              { label: "Suite", path: "suite", format: "badge" },
              { label: "Verification", path: "verificationMode", format: "badge" },
              { label: "Admin recovery", path: "adminRecovery", format: "boolean" },
              { label: "Admins", path: "admins", format: "number" },
              { label: "Modules", path: "modules" },
            ],
          },
          {
            kind: "table",
            id: "revocations",
            query: f.revocations,
            rowKey: "_id",
            columns: [
              { label: "Org", path: "orgId", format: "code" },
              { label: "User", path: "userId", format: "code" },
              { label: "Reason", path: "reason", format: "badge" },
              { label: "Since", path: "at", format: "ago" },
              { label: "Resolved", path: "resolved", format: "boolean" },
            ],
          },
        ],
      },
      {
        id: "scopes",
        label: "Scopes",
        blocks: [
          {
            kind: "table",
            id: "scopes",
            query: f.scopes,
            rowKey: "_id",
            columns: [
              { label: "Scope", path: "scope", format: "code" },
              { label: "Epoch", path: "epoch", format: "number" },
              { label: "KEM", path: "kem", format: "badge" },
              { label: "Generation", path: "chainGen", format: "number" },
              { label: "Announced at seq", path: "seq", format: "number" },
              { label: "Corporate", path: "corporate", format: "boolean" },
              { label: "Public key", path: "publicKey", format: "code" },
            ],
          },
        ],
      },
      {
        id: "directory",
        label: "Directory",
        blocks: [
          {
            kind: "table",
            id: "users",
            query: f.directory,
            rowKey: "_id",
            columns: [
              { label: "User", path: "userId", format: "code" },
              { label: "Generation", path: "chainGen", format: "number" },
              { label: "Head seq", path: "seq", format: "number" },
              { label: "Suite", path: "suite", format: "badge" },
              { label: "Devices", path: "devices", format: "number" },
              { label: "Revoked", path: "revoked", format: "number" },
            ],
          },
        ],
      },
      {
        id: "kt",
        label: "Key Transparency",
        blocks: [
          {
            kind: "table",
            id: "logs",
            query: f.kt,
            rowKey: "_id",
            columns: [
              { label: "Log", path: "logId", format: "code" },
              { label: "Tree size", path: "treeSize", format: "number" },
              { label: "Last STH", path: "timestamp", format: "ago" },
              { label: "Log root", path: "logRoot", format: "code" },
              { label: "Batch scheduled", path: "scheduled", format: "boolean" },
              { label: "Pending", path: "pending", format: "number" },
              { label: "Blocked", path: "blocked", format: "number" },
              { label: "Failures", path: "failures", format: "number" },
              { label: "Gate", path: "gate", format: "badge" },
            ],
          },
        ],
      },
      {
        id: "migrations",
        label: "Migrations",
        blocks: [
          {
            kind: "table",
            id: "jobs",
            query: f.migrations,
            rowKey: "_id",
            columns: [
              { label: "Org", path: "orgId", format: "code" },
              { label: "Kind", path: "kind", format: "badge" },
              { label: "Table", path: "table", format: "code" },
              { label: "State", path: "state", format: "badge" },
              { label: "Created", path: "createdAt", format: "ago" },
              { label: "Updated", path: "updatedAt", format: "ago" },
            ],
            ...(o.migrationActions?.length ? { rowActions: o.migrationActions.map((a) => ({ ...a, fromRow: { jobId: "_id" } })) } : {}),
          },
        ],
      },
    ],
  };
}
