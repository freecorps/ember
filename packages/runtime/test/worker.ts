import { DurableObject } from "cloudflare:workers";
import { cronJobs } from "@freecorps/ember-server";
import { remoteAuth, verifySessionLookupRequest } from "@freecorps/ember-auth/worker";
import { authOutbox, createEmberWorker, type ActionJobMessage, type AuthOutboxOptions, type AuthReplicaSpec, type AuthReplicationStatus, type EmberConfig } from "../src/index.ts";
import { getEmberConfig } from "../src/config.ts";
import { appTriggers, functionsV1, probes as appProbes, schemaV1 } from "./app.ts";
import { app, componentFunctions, hooksFunctions, http, officialFunctions, tokenFunctions } from "./components-app.ts";

import type { RangeInspector, RangePeer } from "../src/range-rpc.ts";
import { RangeObject, rangeBoot } from "../src/range-object.ts";
import { restartApp } from "./range-reboot-app.ts";

const restart = rangeBoot(() => [restartApp().deployment]);
export class RestartRangeBox extends RangeObject<Cloudflare.Env> {
  readonly #instance = crypto.randomUUID();

  constructor(state: DurableObjectState, env: Cloudflare.Env) {
    super(state, env, restart, env.RESTART_BOX);
  }

  async instanceId() { return this.#instance; }
}

// The test installs each object's own deployment directly, outside the RPC.
export class RangeBox extends DurableObject implements RangePeer {
  peer!: RangePeer & RangeInspector;
  inspectRange() { return this.peer.inspectRange(); }
  publishedMap(expected: Parameters<RangePeer["publishedMap"]>[0]) {
    return this.peer.publishedMap(expected);
  }
  publishedCall(call: Parameters<RangePeer["publishedCall"]>[0]) {
    return this.peer.publishedCall(call);
  }
}

export { Shard, System } from "../src/index.ts";

/** Same isolate as the tests: lets tests observe side effects outside SQL. */
export const probes = {
  ...appProbes,
  actions: [] as ActionJobMessage[],
  /** Every `verify(token, { sensitive: true })` call (token). */
  sensitiveVerifies: [] as string[],
  /** Every verify call: whether it came with the request's `waitUntil` (the JWKS refresh in the background needs it). */
  verifyWaitUntil: [] as Array<{ token: string; waitUntil: boolean }>,
  /** Sessions revoked in the fake "Auth DO": their tokens still verify locally (like a 5-min JWT), not sensitively. */
  revoked: new Set<string>(),
  /** Alarm runs of the outbox test DO, by name (a held-back row must not make the alarm spin). */
  outboxAlarms: new Map<string, number>(),
  /** Runs of the wrapped class's own alarm (the Auth DO's, the uniqueness directory's on Auth shards), by name. */
  ownAlarms: new Map<string, number>(),
  /** Calls to the mock Images binding. */
  images: [] as Array<{ transform: Record<string, unknown>; format: string; inputBytes: number }>,
  /** Sessions of the fake origin backend (remote auth, L14): sid → alive; and the lookups it answered. */
  originSessions: new Map<string, boolean>(),
  originLookups: [] as string[],
  /** Deliveries of the replication test DO (`ReplicaBox`). */
  /** Its targets that never answer (#597). */
  replicaHangs: new Set<string>(),
  /** #597: a target that answers after so many ms, if the alarm that called it is still open then (`cut`: how often not). */
  replicaSlow: new Map<string, number>(),
  replicaCut: 0,
  /** A target that answers only once this settles; and every call to a target, as it starts. */
  replicaHolds: new Map<string, Promise<void>>(),
  replicaCalls: [] as string[],
  replicaDeliveries: [] as Array<{ target: string; args: import("@freecorps/ember-server").ReplicaApplyArgs }>,
};

/**
 * Remote auth during a migration (PLAN §22 L14): JWTs of another backend (`REMOTE_ORIGIN`, Ed25519 key below), whose
 * sessions are checked for `sensitive` calls at its lookup endpoint. The origin is faked in this isolate; it checks
 * Ember's signature like a real one would (`verifySessionLookupRequest`).
 */
export const REMOTE_ORIGIN = "https://origin.test";
export const REMOTE_KEY = { kty: "OKP", crv: "Ed25519", x: "WvQ-Z0Mi4JMPNMHN-GeH0c_PDLgRvYEm2MBjoM8CmMQ", d: "yjAuzQbjEfWgOr0WRkNZ-M0FmaiGAra8kLyQED86xug" };
const LOOKUP_SECRET = "runtime-test-lookup-secret";
export const remote = remoteAuth({
  from: REMOTE_ORIGIN,
  jwks: { keys: [{ kty: "OKP", crv: "Ed25519", x: REMOTE_KEY.x, kid: "origin-1", alg: "EdDSA" }] },
  sessionLookup: { url: `${REMOTE_ORIGIN}/ember/session`, secret: LOOKUP_SECRET },
  fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
    const q = await verifySessionLookupRequest(new Request(input, init), LOOKUP_SECRET);
    if (!q.ok) return new Response(q.reason, { status: q.status });
    probes.originLookups.push(q.sid);
    return Response.json({ active: probes.originSessions.get(q.sid) === true });
  }) as typeof fetch,
});

export const input: EmberConfig = {
  schema: schemaV1,
  functions: { ...functionsV1, components: componentFunctions, official: officialFunctions, hooks: hooksFunctions, tokens: tokenFunctions },
  // Components (PLAN §12): composed with the schema by createEmberWorker.
  app,
  http,
  triggers: appTriggers,
  // createEngine omitted: the real @freecorps/ember-server engine is the default.
  auth: {
    verify(token, opts) {
      probes.verifyWaitUntil.push({ token, waitUntil: typeof opts?.waitUntil === "function" });
      // A JWT (three dot-separated parts): the origin backend's, through the real remoteAuth.
      if (token.split(".").length === 3) return remote.verify(token, opts);
      const [kind, subject, ms] = token.split(":");
      if (!subject) return null;
      // `down:<subject>`: no check of this token can be made, sensitive or not (a session token whose lookup in the
      // Auth DO throws). test/http-failure-status.test.ts.
      if (kind === "down") throw new Error("injected: the Auth DO's lookupSession RPC failed");
      if (opts?.sensitive) {
        probes.sensitiveVerifies.push(token);
        if (probes.revoked.has(subject)) return null;
        // `unreachable:<subject>`: the session store cannot be asked (the Auth DO's `lookupSession` RPC throws, as an
        // overloaded or reset object's does). test/http-failure-status.test.ts.
        if (kind === "unreachable") throw new Error("injected: the Auth DO's lookupSession RPC failed");
      }
      if (kind === "unreachable") return { subject };
      if (kind === "good") return { subject };
      // `org:<subject>:<org>`: a session with an active organization (the `org` claim of an Ember JWT).
      if (kind === "org") return { subject, claims: { org: ms } };
      // `sess:<subject>:<sid>:<iat seconds>`: a session's token, as an app's JWT would carry them.
      if (kind === "sess") return { subject, iat: Number(token.split(":")[3] ?? 0), claims: { sid: ms } };
      // `nosid:<subject>:<sid>`: a session's token that says nothing about when it was issued.
      if (kind === "nosid") return { subject, claims: { sid: ms } };
      if (kind === "expired") return { subject, exp: 1 };
      // Expires `ms` milliseconds from now (fractional seconds are fine for tests).
      if (kind === "soon") return { subject, exp: (Date.now() + Number(ms ?? 200)) / 1000 };
      return null;
    },
    // Stands in for @freecorps/ember-auth's /api/auth/* handler.
    fetch(request) {
      const url = new URL(request.url);
      return url.pathname.startsWith("/api/auth/") ? Response.json({ auth: url.pathname.slice("/api/auth/".length) }) : null;
    },
  },
  groupCommit: { windowMs: 5, maxBatch: 100 },
  scheduler: { maxAttempts: 3, backoffBaseMs: 20, backoffMaxMs: 100 },
  changeLogVersions: 5,
  reactivity: { searchDebounceMs: 150 },
  backfillChunk: 2,
  // Every new index is staged, as over a large table (test/index-build-shard.test.ts has the default).
  indexBuildBudget: false,
  dispatchAction: async (_env, msg) => {
    probes.actions.push(msg);
    if ((msg.args as { fail?: boolean }).fail) throw new Error("queue down");
  },
  files: {
    gcGraceMs: 1000,
    // Stands in for the Images binding: "transforms" by prefixing the bytes with the requested width/format.
    images: {
      input(stream: ReadableStream<Uint8Array>) {
        let t: Record<string, unknown> = {};
        const chain = {
          transform(x: Record<string, unknown>) {
            t = { ...t, ...x };
            return chain;
          },
          async output(o: { format: string }) {
            const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
            const out = new TextEncoder().encode(`thumb:${t.width}:${o.format}:${new TextDecoder().decode(bytes)}`);
            probes.images.push({ transform: t, format: o.format, inputBytes: bytes.length });
            return { response: () => new Response(out), contentType: () => o.format, image: () => new Response(out).body! };
          },
        };
        return chain;
      },
      async info(stream: ReadableStream<Uint8Array>) {
        const bytes = new Uint8Array(await new Response(stream).arrayBuffer());
        return { width: 10, height: 20, format: "image/png", fileSize: bytes.length };
      },
    },
  },
  // crons.ts style: cronJobs() (the runtime also accepts a plain CronDef[]).
  crons: cronJobs({ shard: "org:crons" })
    .daily("morning", { hour: 9 }, "jobs:record", { label: "morning" }, { tz: "America/Sao_Paulo" })
    .interval("every-5", { minutes: 5 }, "jobs:record", { label: "every-5" }),
};

const worker = createEmberWorker(input);
/** The composed config (app + components) the Worker runs with: tests restore it with setEmberConfig(config). */
export const config: EmberConfig = getEmberConfig();
export default worker;

/** The auth outbox on a plain SQLite DO (stands in for @freecorps/ember-auth's Auth DO, which calls `onUserChange`). */
export const outbox = authOutbox({
  shard: (u) => `org:${typeof u.org === "string" ? u.org : "sync"}`,
  maxAttempts: 3,
  backoffBaseMs: 20,
  backoffMaxMs: 40,
  journalGraceMs: 300,
  sendTimeoutMs: 1_500,
});
class OutboxBase extends DurableObject {
  /** The outbox this object's hook calls (the one that wraps its class). */
  protected outboxOf(): ReturnType<typeof authOutbox> {
    return outbox;
  }
  async change(event: "create" | "update" | "delete", user: Record<string, unknown>) {
    await this.outboxOf().onUserChange(event, user, { storage: this.ctx.storage, env: this.env as unknown as Record<string, unknown> });
  }
  /**
   * A user table with the same journal triggers @freecorps/ember-auth installs (userJournalDDL). `hook: false`
   * simulates an Auth DO that died between the committed write and Better Auth's after-hook.
   */
  async writeUser(event: "create" | "update" | "delete", user: { id: string; email?: string; org?: string }, hook = true) {
    const sql = this.ctx.storage.sql;
    sql.exec(`CREATE TABLE IF NOT EXISTS "user" (id TEXT PRIMARY KEY, email TEXT, org TEXT)`);
    const now = "CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER)";
    sql.exec(`CREATE TABLE IF NOT EXISTS _ember_user_journal (seq INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL, event TEXT NOT NULL, at INTEGER NOT NULL, data TEXT)`);
    sql.exec(`CREATE TRIGGER IF NOT EXISTS j_c AFTER INSERT ON "user" BEGIN INSERT INTO _ember_user_journal (user_id, event, at) VALUES (NEW.id, 'create', ${now}); END`);
    sql.exec(`CREATE TRIGGER IF NOT EXISTS j_u AFTER UPDATE ON "user" BEGIN INSERT INTO _ember_user_journal (user_id, event, at) VALUES (NEW.id, 'update', ${now}); END`);
    sql.exec(`CREATE TRIGGER IF NOT EXISTS j_d AFTER DELETE ON "user" BEGIN INSERT INTO _ember_user_journal (user_id, event, at, data) VALUES (OLD.id, 'delete', ${now}, json_object('id', OLD.id, 'email', OLD.email, 'org', OLD.org)); END`);
    if (event === "create") sql.exec(`INSERT INTO "user" (id, email, org) VALUES (?, ?, ?)`, user.id, user.email ?? null, user.org ?? null);
    else if (event === "update") sql.exec(`UPDATE "user" SET email = ? WHERE id = ?`, user.email ?? null, user.id);
    else sql.exec(`DELETE FROM "user" WHERE id = ?`, user.id);
    if (hook) await this.change(event, user);
  }
  async userForSync(id: string) {
    return (this.ctx.storage.sql.exec(`SELECT id, email, org FROM "user" WHERE id = ?`, id).toArray()[0] as Record<string, unknown> | undefined) ?? null;
  }
  async journal() {
    return this.ctx.storage.sql.exec(`SELECT user_id, event FROM _ember_user_journal ORDER BY seq`).toArray();
  }
  /** The wrapped class's own alarm, as @freecorps/ember-auth's Auth DO has one (#217 c2): the wrap runs it after its drain. */
  override async alarm() {
    const name = this.ctx.id.name ?? this.ctx.id.toString();
    probes.ownAlarms.set(name, (probes.ownAlarms.get(name) ?? 0) + 1);
  }
}
const WrappedOutbox = outbox.wrap(OutboxBase) as unknown as new (ctx: DurableObjectState, env: unknown) => OutboxBase & { alarm(): Promise<void> };
export class OutboxBox extends WrappedOutbox {
  override async alarm() {
    const name = this.ctx.id.name ?? this.ctx.id.toString();
    probes.outboxAlarms.set(name, (probes.outboxAlarms.get(name) ?? 0) + 1);
    await super.alarm();
  }
}
export type OutboxBoxInstance = InstanceType<typeof OutboxBase> & { outbox(): Promise<import("../src/index.ts").OutboxRow[]>; alarm(): Promise<void> };

/**
 * Profile sync off: an app with auth and no sync function (here `test:noProfileSync` does not exist). The triggers
 * journal user writes all the same, and nothing consumes those rows.
 */
const noSyncOutbox = authOutbox({ fn: "test:noProfileSync", journalGraceMs: 50 });
class NoSyncBase extends OutboxBase {
  protected override outboxOf() {
    return noSyncOutbox;
  }
}
const WrappedNoSync = noSyncOutbox.wrap(NoSyncBase) as unknown as new (ctx: DurableObjectState, env: unknown) => NoSyncBase & { alarm(): Promise<void> };
export class NoSyncBox extends WrappedNoSync {
  override async alarm() {
    const name = this.ctx.id.name ?? this.ctx.id.toString();
    probes.outboxAlarms.set(name, (probes.outboxAlarms.get(name) ?? 0) + 1);
    await super.alarm();
  }
}
export type NoSyncBoxInstance = InstanceType<typeof NoSyncBase> & { outbox(): Promise<import("../src/index.ts").OutboxRow[]>; alarm(): Promise<void> };

/**
 * Organization replication on a plain SQLite DO (stands in for the Auth DO): `organization` and `member` tables the
 * test creates, the journal written by hand, deliveries recorded in memory (`probes.replicaDeliveries`).
 */
export const replicaSpec: AuthReplicaSpec = {
  shardKind: "org",
  version: "v1",
  journal: "_ember_replica_journal",
  tables: [
    { name: "auth:organization", source: "auth", idType: "string", fields: [{ name: "name", type: "string", optional: false }], model: "organization", table: "organization", columns: { name: { column: "name", kind: "string" } } },
    { name: "auth:member", source: "auth", idType: "string", fields: [{ name: "organizationId", type: "string", optional: false }, { name: "role", type: "string", optional: false }], model: "member", table: "member", columns: { organizationId: { column: "organizationId", kind: "string" }, role: { column: "role", kind: "string" } } },
  ],
};
/** The alarm of a `ReplicaBox` that ran last. */
let replicaAlarm = { over: false };
const replication: AuthOutboxOptions["replication"] = {
  backoffBaseMs: 1_000,
  backoffMaxMs: 4_000,
  timeoutMs: 4_000,
  deliver: async (_env, target, args) => {
    probes.replicaCalls.push(target);
    if (probes.replicaHangs.has(target)) return new Promise(() => {});
    const slow = probes.replicaSlow.get(target);
    if (slow !== undefined) {
      const alarm = replicaAlarm;
      await (probes.replicaHolds.get(target) ?? new Promise((r) => setTimeout(r, slow)));
      if (alarm.over) return new Promise(() => void probes.replicaCut++);
    }
    probes.replicaDeliveries.push({ target, args });
    if ("snapshot" in args && args.snapshot) return { seq: args.snapshot.end?.cut ?? 0, applied: args.snapshot.rows.length, skipped: 0 };
    const rows = (args as { rows: Array<{ seq: number }> }).rows;
    return { seq: rows.at(-1)?.seq ?? 0, applied: rows.length, skipped: 0 };
  },
};
const replicaOutbox = authOutbox({ fn: "test:noProfileSync", replicate: replicaSpec, replication });
/** Its methods named as the Auth class's: each leaves the journal row a write of organization `org` leaves. */
class ReplicaBase extends DurableObject {
  #write(org: string) {
    this.ctx.storage.sql.exec(`INSERT INTO _ember_replica_journal (model, row_id, event, org, at) VALUES ('organization', ?, 'upsert', ?, 0)`, org, org);
  }
  async handle(org: string) {
    this.#write(org);
  }
  async remote(org: string) {
    this.#write(org);
  }
  async deliver(org: string) {
    this.#write(org);
  }
}
export class ReplicaBox extends (replicaOutbox.wrap(ReplicaBase) as unknown as new (ctx: DurableObjectState, env: unknown) => ReplicaBase & { alarm(): Promise<void> }) {
  override async alarm() {
    const mine: { over: boolean } = { over: false };
    replicaAlarm = mine;
    try {
      await super.alarm();
    } finally {
      mine.over = true;
    }
  }
}
export type ReplicaBoxInstance = ReplicaBase & {
  alarm(): Promise<void>;
  replicaStatus(shard?: string): Promise<AuthReplicationStatus>;
};

/**
 * #217 c5c review B M-A: an Auth DO at N = 1 (no `APP_SYNC`) with profile sync and org replication both on, as shard 0
 * of an earlier N > 1 layout is when it runs at N = 1 again: the test gives it the `_ember_auth_user_sev` that layout
 * left. Its outbox decides N > 1 from the class, so the table changes nothing.
 */
const n1Outbox = authOutbox({ shard: (u) => `org:${typeof u.org === "string" ? u.org : "sync"}`, maxAttempts: 3, backoffBaseMs: 20, backoffMaxMs: 40, journalGraceMs: 300, replicate: replicaSpec, replication });
class N1LeftoverBase extends OutboxBase {
  protected override outboxOf() {
    return n1Outbox;
  }
}
export class N1LeftoverBox extends (n1Outbox.wrap(N1LeftoverBase) as unknown as new (ctx: DurableObjectState, env: unknown) => N1LeftoverBase) {}
export type N1LeftoverBoxInstance = N1LeftoverBase & { alarm(): Promise<void> };

/**
 * #217 c5c: an Auth shard at N = 2 on a plain SQLite DO (stands in for @freecorps/ember-auth's Auth DO with `layout`),
 * named `sync-auth:<k>`, wrapped by the real outbox: a `user` table, the meta row's `uver` bumped by triggers on every
 * write (as `refs.ts`'s, a delete leaving the tombstone), `_ember_auth_user_sev`, and the consistent read behind the
 * registered symbol the wrap reads (`APP_SYNC`). The app shards get its rows in their inbox (`Shard.authInbox`).
 */
export const APP_SYNC_SYMBOL = Symbol.for("ember.auth.appSync");
export const syncOutbox = authOutbox({ shard: (u) => `org:${typeof u.org === "string" ? u.org : "sync"}`, maxAttempts: 3, backoffBaseMs: 20, backoffMaxMs: 40, journalGraceMs: 300, auditPage: 3 });
class SyncAuthBase extends DurableObject {
  readonly self: number;
  constructor(ctx: DurableObjectState, env: unknown) {
    super(ctx, env as never);
    this.self = Number((ctx.id.name ?? "sync-auth:0").split(":")[1] ?? 0);
    const sql = ctx.storage.sql;
    sql.exec(`CREATE TABLE IF NOT EXISTS "user" (id TEXT PRIMARY KEY, email TEXT, org TEXT)`);
    sql.exec(`CREATE TABLE IF NOT EXISTS "_ember_auth_user_meta" ("userId" TEXT PRIMARY KEY, "uver" INTEGER NOT NULL, "deleted" INTEGER NOT NULL, "deletedAt" INTEGER) WITHOUT ROWID`);
    const bump = (row: "NEW" | "OLD", deleted: 0 | 1) =>
      `INSERT INTO "_ember_auth_user_meta" ("userId", "uver", "deleted", "deletedAt") VALUES (${row}.id, 1, ${deleted}, NULL) ON CONFLICT ("userId") DO UPDATE SET "uver" = "uver" + 1, "deleted" = ${deleted}`;
    sql.exec(`CREATE TRIGGER IF NOT EXISTS m_i AFTER INSERT ON "user" BEGIN ${bump("NEW", 0)}; END`);
    sql.exec(`CREATE TRIGGER IF NOT EXISTS m_u AFTER UPDATE ON "user" BEGIN ${bump("NEW", 0)}; END`);
    sql.exec(`CREATE TRIGGER IF NOT EXISTS m_d AFTER DELETE ON "user" BEGIN ${bump("OLD", 1)}; END`);
    sql.exec(`CREATE TABLE IF NOT EXISTS "_ember_auth_user_sev" ("userId" TEXT NOT NULL, "target" TEXT NOT NULL, "kind" TEXT NOT NULL, "sev" INTEGER, "source" INTEGER NOT NULL, "pseq" INTEGER NOT NULL, PRIMARY KEY ("userId", "target", "kind")) WITHOUT ROWID`);
  }
  [APP_SYNC_SYMBOL]() {
    const sql = this.ctx.storage.sql;
    return {
      self: this.self,
      n: 2,
      read: (id: string) => {
        const r = sql.exec(`SELECT (SELECT json_object('id', id, 'email', email, 'org', org) FROM "user" WHERE id = ?) AS "row", (SELECT "uver" FROM "_ember_auth_user_meta" WHERE "userId" = ?) AS "uver"`, id, id).toArray()[0]!;
        const uver = r.uver === null ? null : Number(r.uver);
        return r.row === null ? { deleted: true as const, uver } : { user: JSON.parse(String(r.row)) as { id: string }, uver: uver ?? 0 };
      },
    };
  }
  /** The Auth class's own status (#217 c6a): the wrap adds profile sync's lines to it. */
  async authStatus() {
    return { grantKey: "absent", wrappedUnder: null, shard: this.self };
  }
  /** A user write and its after-hook (`hook: false`: the DO died between them, the journal is not modeled here). */
  async writeUser(event: "create" | "update" | "delete", user: { id: string; email?: string; org?: string }) {
    const sql = this.ctx.storage.sql;
    const old = sql.exec(`SELECT id, email, org FROM "user" WHERE id = ?`, user.id).toArray()[0] ?? {};
    if (event === "create") sql.exec(`INSERT INTO "user" (id, email, org) VALUES (?, ?, ?)`, user.id, user.email ?? null, user.org ?? null);
    else if (event === "update") sql.exec(`UPDATE "user" SET email = ? WHERE id = ?`, user.email ?? null, user.id);
    else sql.exec(`DELETE FROM "user" WHERE id = ?`, user.id);
    await syncOutbox.onUserChange(event, event === "delete" ? { ...old, id: user.id } : user, { storage: this.ctx.storage, env: this.env as unknown as Record<string, unknown>, shard: this[APP_SYNC_SYMBOL]() } as never);
  }
}
export class SyncAuthBox extends (syncOutbox.wrap(SyncAuthBase) as unknown as new (ctx: DurableObjectState, env: unknown) => SyncAuthBase) {}
export type SyncAuthBoxInstance = SyncAuthBase & {
  alarm(): Promise<void>;
  outbox(): Promise<import("../src/index.ts").OutboxRow[]>;
  appSyncRow(userId: string): Promise<unknown>;
  appSyncTargets(userId: string): Promise<string[]>;
  authStatus(): Promise<{ grantKey: string; wrappedUnder: number | null; shard: number; syncOutboxDepth?: number; syncTargets?: { shards: string[]; truncated: boolean } }>;
  appSyncAudit(target: string, mark: number, cursor?: import("../src/auth-sync-out.ts").AuditCursor, epoch?: string | null): Promise<import("../src/auth-sync-out.ts").AuditPage>;
  appSyncRows(userIds: string[]): Promise<Array<import("../src/auth-sync-out.ts").AppSyncRead | { error: string }>>;
};
