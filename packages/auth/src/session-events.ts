/**
 * `ember.replicate.events.session` (#235, docs/design/auth-commands.md §9): the app's subscription to its users' session
 * events, checked, and the hook an app shard's calls go through. No Better Auth here: both entry points use it. The
 * triggers and the reads are `session-journal.ts`; the queue is the runtime's (`auth-session-out.ts`).
 */
import type { FunctionReference } from "@freecorps/ember-server";

export type SessionEventKind = "create" | "update" | "delete";
const KINDS: readonly SessionEventKind[] = ["create", "update", "delete"];

export interface SessionEventsOptions {
  /**
   * The app shard a session's events go to, like `` (s) => `user:${s.userId}` ``. It gets only fields that never change,
   * so that a session's events all go to one shard. Synchronous; a new deploy may change it for the events after it.
   */
  to: (session: { id: string; userId: string; createdAt: number }) => string;
  /** The internal mutation that gets each event (`authSessionEvent` of `@freecorps/ember-server` is its `args` validator). */
  fn: FunctionReference<"mutation", "internal">;
  /** Default `["create", "delete"]`. `"update"` is opt-in: a session's expiry slides as it is used. */
  kinds?: readonly SessionEventKind[];
}

/** A checked subscription: `fn` by name. */
export interface SessionSubscription {
  to: SessionEventsOptions["to"];
  fn: string;
  kinds: readonly SessionEventKind[];
}

/** The registered symbol of the Auth class's method answering its `SessionSource` (undefined: the app does not subscribe). */
export const SESSION_EVENTS = Symbol.for("ember.auth.sessionEvents");

/** `FUNCTION_NAME` of `@freecorps/ember-server`: a reference's `"module:export"`. */
const FUNCTION_NAME = Symbol.for("ember.functionName");
const isObject = (v: unknown): v is Record<PropertyKey, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** The subscription of an `ember` block, or null without one. Throws on anything else, `who` first in the message. */
export function sessionSubscriptionOf(ember: unknown, who: string): SessionSubscription | null {
  const events = (ember as { replicate?: { events?: unknown } } | undefined)?.replicate?.events;
  if (events === undefined) return null;
  const at = `${who}: ember.replicate.events`;
  if (!isObject(events)) throw new Error(`${at} must be an object like { session: { to, fn } }`);
  for (const k of Object.keys(events)) if (k !== "session") throw new Error(`${at}.${k}: only session events are sent to the app (events.session)${k === "subscription" ? "; an organization's subscriptions are copied into its shard, where a trigger sees them change: ember.replicate.subscription" : ""}`);
  const s = events.session;
  if (s === undefined) return null;
  if (!isObject(s)) throw new Error(`${at}.session must be an object like { to: (s) => \`user:\${s.userId}\`, fn: internal.sessions.onEvent }`);
  for (const k of Object.keys(s)) if (k !== "to" && k !== "fn" && k !== "kinds") throw new Error(`${at}.session.${k}: unknown option (to, fn, kinds)`);
  if (typeof s.to !== "function") throw new Error(`${at}.session.to must be a function from a session to an app shard, like (s) => \`user:\${s.userId}\``);
  const fn = (s.fn as Record<symbol, unknown> | null | undefined)?.[FUNCTION_NAME];
  if (typeof fn !== "string") throw new Error(`${at}.session.fn must be a reference to an internal mutation, like internal.sessions.onEvent`);
  const kinds = s.kinds ?? ["create", "delete"];
  if (!Array.isArray(kinds) || !kinds.length || kinds.some((k) => !KINDS.includes(k as SessionEventKind))) throw new Error(`${at}.session.kinds must list one or more of ${KINDS.join(", ")}`);
  return { to: s.to as SessionEventsOptions["to"], fn, kinds: KINDS.filter((k) => kinds.includes(k)) };
}

type AuditCursor = { after: number; until: number; all?: boolean };
type AuditPage = { sent: number; next: AuditCursor | null };
type ResyncUser = { userId: string; reason: "gap" | "restore" };
/** What the runtime's outbox wrap adds to an Auth object whose app subscribes: the app shards' calls (RPC). */
interface SessionEventsRpc {
  sessionResync(target: string, users: ResyncUser[]): Promise<void>;
  sessionAudit(target: string, mark: number, cursor: AuditCursor | undefined, epoch: string | null): Promise<AuditPage>;
  sessionTargets(userId: string): Promise<string[]>;
}
/** `EmberAuth.sessionEvents` (the runtime's `EmberAuthHook.sessionEvents`). */
export interface SessionEventsHook<E> {
  shards: number;
  resync(env: E, source: number, target: string, users: ResyncUser[]): Promise<void>;
  audit(env: E, source: number, target: string, mark: number, cursor: AuditCursor | undefined, epoch: string | null): Promise<AuditPage>;
  targets(env: E, userId: string): Promise<string[]>;
}
/** The hook at `n` Auth objects: `home` is the one a user's sessions are on. */
export function sessionEventsHook<E>(n: number, stub: (env: E, k: number) => unknown, home: (userId: string) => number): SessionEventsHook<E> {
  const rpc = (env: E, k: number) => stub(env, k) as SessionEventsRpc;
  return {
    shards: n,
    resync: (env, k, target, users) => rpc(env, k).sessionResync(target, users),
    audit: (env, k, target, mark, cursor, epoch) => rpc(env, k).sessionAudit(target, mark, cursor, epoch),
    targets: (env, userId) => rpc(env, home(userId)).sessionTargets(userId),
  };
}
