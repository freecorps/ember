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
interface Filter {
  field(name: string): unknown;
  eq(a: unknown, b: unknown): unknown;
}
interface Range {
  eq(field: string, value: unknown): Range;
}
interface Q {
  take(n: number): Row[];
  filter(p: (q: Filter) => unknown): Q;
  withIndex(index: string, r: (q: Range) => Range): Q;
}
interface Db {
  query(table: string): Q;
}
type Ctx = { db: unknown };

/** Rows shown per table (the screen is a glance, not an export). */
export const DASHBOARD_ROWS = 200;
/** A counter reads at most this many rows and shows `"10000+"` above it (never a truncated number as if exact). */
export const DASHBOARD_COUNT_CAP = 10_000;

const q = (ctx: Ctx, table: string): Q => (ctx.db as Db).query(table);
const rows = (ctx: Ctx, table: string, n = DASHBOARD_ROWS): Row[] => q(ctx, table).take(n);
const fp = (b: unknown): string | null => (b instanceof Uint8Array ? Array.from(b.subarray(0, 8), (x) => x.toString(16).padStart(2, "0")).join("") : null);
/** `n` rows of a capped read as the counter shows it. */
const capped = (n: number, cap = DASHBOARD_COUNT_CAP): number | string => (n > cap ? `${cap}+` : n);
const count = (ctx: Ctx, table: string, cap = DASHBOARD_COUNT_CAP): number | string => capped(rows(ctx, table, cap + 1).length, cap);
/** A pending revocation: `resolvedSeq` is set (to the `remove_member` link's seq) once it is signed, never before. */
const unresolved = (f: Filter) => f.eq(f.field("resolvedSeq"), undefined);
const isUnresolved = (r: Row) => r.resolvedSeq === undefined || r.resolvedSeq === null;

/** Counters of the shard. */
export function overview(ctx: Ctx) {
  const states = rows(ctx, "org_state");
  return {
    orgs: states.length,
    scopes: count(ctx, "scopes"),
    members: count(ctx, "org_members"),
    grants: count(ctx, "e2ee_grants"),
    // A filtered read (pushed down to SQL), capped like the other counters: not a page of the table filtered after.
    pendingRevocations: capped(q(ctx, "pending_revocations").filter(unresolved).take(DASHBOARD_COUNT_CAP + 1).length),
    users: count(ctx, "users"),
    devices: count(ctx, "user_devices"),
    ktLogs: rows(ctx, "kt_log").length,
    migrationJobs: rows(ctx, "migration_jobs").length,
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
  const of = (table: "users" | "dir_users") =>
    rows(ctx, table).map((u) => {
      const mine = q(ctx, table === "users" ? "user_devices" : "dir_user_devices")
        .withIndex("by_user", (r) => r.eq("userId", u.userId))
        .take(DASHBOARD_COUNT_CAP + 1);
      return { _id: u._id, userId: u.userId, chainGen: u.chainGen, seq: u.seq, suite: u.suite ?? null, devices: capped(mine.length), revoked: capped(mine.filter((d) => d.revoked === true).length) };
    });
  return of("users").concat(of("dir_users"));
}

/** Pending revocations (a member removed in Better Auth whose `remove_member` is not signed yet). */
export function revocations(ctx: Ctx) {
  return rows(ctx, "pending_revocations").map((r) => ({ _id: r._id, orgId: r.orgId, userId: r.userId, reason: r.reason, at: r.at, resolved: !isUnresolved(r) }));
}

/** Key Transparency logs of this shard: size, last STH time, batch state. Never the log's signing key. */
export function kt(ctx: Ctx) {
  // Per log, through each table's index on `logId` and capped per log: one busy log never starves the others, and a
  // count above the cap reads "10000+".
  const per = (table: "kt_pending" | "kt_blocked", logId: unknown) =>
    capped(
      q(ctx, table)
        .withIndex(table === "kt_pending" ? "by_order" : "by_entity", (r) => r.eq("logId", logId))
        .take(DASHBOARD_COUNT_CAP + 1).length,
    );
  return rows(ctx, "kt_log").map((l) => ({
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
