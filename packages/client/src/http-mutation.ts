// A mutation over HTTP. A function and not a client method, so apps that do not use it do not bundle it.
import { isPlainObject } from "@freecorps/ember-values";
import type { EmberClient, MutationReference, ShardOptions } from "./client.ts";
import { EmberError, errorFromWire, type Outcome, type WireErrorLike } from "./errors.ts";
import { getFunctionName, type ArgsAndOptions } from "./functions.ts";
import { copyArgs, stringify } from "./wire.ts";

/** Who called a write over HTTP: the source (`authGen`) and its token then (undefined: not known yet, null: signed out). */
export interface Asker {
  readonly gen: number;
  token: string | null | undefined;
}

/** The client, as far as this goes (its private members: this is its own code, out of the bundle of who does not use it). */
interface Host {
  readonly closed: boolean;
  readonly px: { mutationArgs?: unknown } | undefined;
  asker(): Asker;
  checkArgs(fn: string, args: Record<string, unknown>): void;
  shardOrWait(opts: ShardOptions | undefined, ref: MutationReference, args: unknown): string | Promise<string>;
  post(kind: "mutation", payload: string, path: "mutation", by: Asker): Promise<{ status: number; body: unknown }>;
  out(kind: "mutation", fn: string, shard: string, value: unknown): unknown;
}

/**
 * The refusals of `POST /api/mutation` that say that nothing was written, by status: what the Worker answers before the
 * shard is asked, and what the shard answers instead of a commit. A list and not a rule, because a gateway in between
 * answers JSON of its own, with any status. The range refusal also needs a complete error response and a known operation.
 * Other system codes are unknown outcomes. `test/workerd/http-outcome.workerd.test.ts` exercises the ordinary
 * runtime. `test/http-outcome.test.ts` holds the list against the server's codes.
 */
export const NOTHING_WRITTEN: Readonly<Record<number, string>> = {
  400:
    // The Worker's own, and a plain `throw` of the function (its transaction is undone).
    "bad_request bad_shard unauthenticated Error " +
    "Unauthenticated WrongShard FunctionNotFound InvalidFunction AsyncHandler ValidationError NotFound ParentNotFound ChildrenExist RetainedRowImmutable ArchivedDocument ArchiveTooWide DocumentExists DocumentTooLarge BlobTooLarge BlobRefUnknown E2eeBodyConflict BlobBacklogFull " +
    "TooManyReads TooManyDocumentsRead TooManyBytesRead TooManyWrites TooManyBytesWritten LimitExceeded QueryError InvalidCursor " +
    "IndexNotReady PrivateSql SplitSql ReadOnlyTable FileNotFound FileInUse EnvNotPublic TokenSecretMissing TriggerLoop InvalidTxnState " +
    "TxnStateFlushed TxnStateRolledBack CommandNotRoutable CommandKeyReused ResultNotEncodable SchemaError Unavailable " +
    // A shard that runs nothing until it is migrated, or its runtime is newer.
    "MigrationRefused MigrationFailed StorageFormatTooNew RuntimeSchemaTooNew TransactionGuardOff",
  401: "unauthenticated",
  403: "shard_refused",
  413: "too_large",
  429: "auth_unavailable shard_rate_limited",
  503: "auth_unavailable Unavailable",
};

/** An application error (`defineErrors`) is the function's own, whatever its code: only Ember says `kind: "app"`. */
export function httpOutcome(status: number, body: { ok?: unknown; error?: WireErrorLike | undefined } | null): Outcome {
  const error = body?.error;
  const code = error?.code;
  if (typeof code !== "string") return "unknown";
  if (status === 400 && error?.kind === "app") return "rejected";
  // The private range owner reports these operations only after rollback.
  // Check the wire message before errorFromWire supplies a fallback for missing text.
  if (status === 400 && code === "RangeCoordinatorRequired" && error?.kind === undefined) {
    if (body?.ok !== false || typeof error?.message !== "string" || !isPlainObject(error.data)) return "unknown";
    if (!Object.hasOwn(error.data, "operation")) return "unknown";
    const { operation } = error.data;
    if (operation === "nonlocal id" || operation === "scan" || operation === "aggregate") return "rejected";
  }
  return NOTHING_WRITTEN[status]?.split(" ").includes(code) ? "rejected" : "unknown";
}

/**
 * Runs a mutation with one `POST /api/mutation`: for a script, a server or a page about to go, where a socket is not
 * worth opening. `client.mutation` is the one for an app's screens; this one has none of what the socket's queue gives:
 *
 * - It is sent once. The server cannot tell a second copy from a new call, so an answer that is lost, or that is not
 *   Ember's (`network_error`, `bad_response`, a gateway's own error, a shard that failed on the way) rejects with
 *   `outcome: "unknown"`: it may have run, and only the app can know whether to call again. With `outcome: "rejected"`
 *   nothing was written. The one case it is sent again by itself is a token refused before anything ran, with a newer
 *   one when both are JWTs of the same user (another kind of token does not say whose it is: it rejects).
 * - It runs as who called it, or not at all: `identity_changed` when someone else signed in (or nobody is) before it was
 *   sent, `auth_failed` when the token source fails with no token still good. Both are `"rejected"`.
 * - It is not stored nor queued offline, keeps no order with other calls (`await` the one before), and runs no
 *   optimistic update, the ones in the client's `optimisticUpdates` included.
 * - It refuses a client whose plugin transforms mutations (E2EE): their work is tied to the queue.
 */
export async function mutateOverHttp<M extends MutationReference>(client: EmberClient, ref: M, ...rest: ArgsAndOptions<M, ShardOptions>): Promise<M["_returnType"]> {
  const c = client as unknown as Host;
  // Before anything is awaited: the caller may sign in as someone else on the next line.
  const by = c.asker();
  const [given, opts] = rest as unknown as [Record<string, unknown> | undefined, ShardOptions | undefined];
  if (c.closed) throw new EmberError("closed", "client closed", undefined, { outcome: "rejected" });
  if (c.px?.mutationArgs) throw new EmberError("bad_args", "mutateOverHttp: this client has a plugin that transforms mutations; use client.mutation");
  if (given !== undefined && (typeof given !== "object" || given === null || Array.isArray(given))) throw new EmberError("bad_args", "args must be an object");
  const fn = getFunctionName(ref);
  // As they are now: the call may wait for a token, and the object is the caller's.
  const args = copyArgs(given ?? {});
  c.checkArgs(fn, args);
  const shard = await c.shardOrWait(opts, ref, args);
  // (Its shard may be the one of a token that was not known at the call: it goes with that identity.)
  if (by.token === undefined) by.token = c.asker().token;
  const { status, body } = await c.post("mutation", stringify({ fn, args, shard }), "mutation", by);
  const b = body as { ok?: boolean; value?: unknown; error?: WireErrorLike } | null;
  if (b?.ok !== true) throw errorFromWire({ message: `HTTP ${status}`, ...b?.error }, `http_${status}`, httpOutcome(status, b));
  try {
    return (await c.out("mutation", fn, shard, b.value)) as M["_returnType"];
  } catch (e) {
    // It ran, and a plugin could not read what it returned: never "rejected".
    if (e instanceof Error && !(e as { outcome?: unknown }).outcome && Object.isExtensible(e)) Object.assign(e, { outcome: "unknown" satisfies Outcome });
    throw e;
  }
}
