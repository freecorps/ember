import { type ErrorSpec, type GenericValidator, type Infer, type Shape } from "@freecorps/ember-values";

export type EmberErrorCode =
  | "ValidationError"
  | "NotFound"
  | "TooManyReads"
  /** More documents read in one transaction than `limits.documentsRead` (16 384 by default). */
  | "TooManyDocumentsRead"
  | "TooManyWrites"
  /** More bytes of documents read in one transaction than `limits.bytesRead` (16 MiB by default). */
  | "TooManyBytesRead"
  /** More bytes of documents written in one mutation than `limits.bytesWritten` (16 MiB by default). */
  | "TooManyBytesWritten"
  | "DocumentTooLarge"
  | "SchemaError"
  | "MigrationRefused"
  /** The shard's `_ember_meta.storage` is newer than this runtime's format (a rollback under a newer runtime). */
  | "StorageFormatTooNew"
  /** The shard's runtime tables (`_ember_rt_meta.rt_schema`) are newer than this runtime's (a runtime rollback). */
  | "RuntimeSchemaTooNew"
  /** A transaction of the shard was saved halfway: it runs nothing until an operator restores it (#493). */
  | "PartialWrite"
  /** The platform does not check foreign keys, which keep a transaction from being saved halfway: the shard runs nothing (#493). */
  | "TransactionGuardOff"
  | "IndexNotReady"
  | "FunctionNotFound"
  | "InvalidFunction"
  | "AsyncHandler"
  | "QueryError"
  | "InvalidCursor"
  | "FileNotFound"
  | "FileInUse"
  /** A part of a file (`ctx.storage.open`) whose object was deleted or replaced after it was opened. */
  | "FileChanged"
  | "StorageError"
  /** More than 2 MiB in one `v.blob()` field. */
  | "BlobTooLarge"
  /** An object written to a `v.blob()` field that is no reference this mutation has read from a document of the shard. */
  | "BlobRefUnknown"
  /** An envelope (`.e2ee()`) without the key of a body its document refers to: the body was replaced since the client read it. Read again and repeat. */
  | "E2eeBodyConflict"
  /** The shard holds as many bytes of `v.blob()` bodies as may wait for their copy to R2. Nothing was written: retry later. */
  | "BlobBacklogFull"
  /** Export or import of a shard with `v.blob()` fields by a caller that does not say it knows them (an older CLI). */
  | "BlobsNotUnderstood"
  /** Export of a shard that has old rows in R2 (`.retain()`) by a caller that does not say it knows of them (an older CLI). */
  | "ArchiveNotUnderstood"
  /** The old rows of the shard in R2 are not what they were at the page before: what reads all of it begins again. */
  | "ArchiveChanged"
  /** `ctx.tokens` without `EMBER_TOKEN_SECRET`, or with one shorter than 32 bytes (#248). */
  | "TokenSecretMissing"
  /** `ctx.directory` in a public action, also when a cron or the scheduler runs it (#248). */
  | "DirectoryForbidden"
  /** `ctx.directory` in an environment whose shard catalog is not bucketed: global indexes live in its buckets (#248). */
  | "DirectoryLayoutMissing"
  /** `ctx.directory` without `EMBER_DIRECTORY_SECRET` (#248). */
  | "DirectorySecretMissing"
  /** A query run offline (on a client replica) used something only the server has: aggregates, ctx.db.sql, files. */
  | "OfflineUnsupported"
  /** `ctx.sql` used without `defineSchema({ privateSql })`, or naming a schema table or an Ember internal. */
  | "PrivateSql"
  /** Raw SQL cannot establish that every row is local to a split shard's serving range (#225). */
  | "SplitSql"
  /** `ctx.auth.require()` without a signed-in caller. */
  | "Unauthenticated"
  /** A function declared for one shard kind called on another (`shard:` in its definition). */
  | "WrongShard"
  /** A mutation answered with something that has no wire form (a function, a cycle, a getter that throws): rolled back (#520). */
  | "ResultNotEncodable"
  /** An action read a declared env var (`defineApp({ env })`) that is not set or invalid. */
  | "EnvMissing"
  /**
   * A query or mutation read the module-level `env` (`./_generated/server`) for a var not listed in
   * `defineApp({ publicEnv })`. `data`: `{ name }`.
   */
  | "EnvNotPublic"
  /** `defineTriggers` / `createEngine({ triggers })` naming a table that is not the app's, or a trigger that is not a function. */
  | "InvalidTrigger"
  /** Triggers ran more than the per-mutation cap (a trigger whose writes keep firing triggers). */
  | "TriggerLoop"
  /** `defineTxnState` with a wrong option, two states of one name, or `ctx.txn` where there is none (a component's function). */
  | "InvalidTxnState"
  /** `ctx.txn.get(slot)` after the slot's turn to flush (in the flush of a later one, or after the mutation): it would be lost. */
  | "TxnStateFlushed"
  /** `ctx.txn` state used in a part of the mutation that was rolled back, its error caught: the engine cannot undo the value. */
  | "TxnStateRolledBack"
  /** Import (`ember import`): a table number of the snapshot already names another table in this shard. */
  | "ImportConflict"
  /** Import: documents sent to a table that `import/begin` did not prepare. */
  | "ImportNotBegun"
  /** Import: a request of a plan whose place another one took (`import/load`, `replaces`). */
  | "ImportReplaced"
  /** A write to a replica table (`auth:member`, ...): only its source's replication writes it. */
  | "ReadOnlyTable"
  /** `ctx.authCommands` at more than one Auth shard, with a `where` or `data` that names no single owner (#235). */
  | "CommandNotRoutable"
  /** `ctx.authCommands` under an `opts.key` whose first command is still pending with other content (#235). */
  | "CommandKeyReused"
  /** A row of a `.within(parent, field)` table whose parent is not in this shard. `data`: `{ table, field, parent }`. */
  | "ParentNotFound"
  /** A delete of a row that others are within, with `onDelete: "restrict"`. `data`: `{ table, id, child }`. */
  | "ChildrenExist"
  /** A write to a row that is old enough to leave the shard (`.retain()`), or an insert within one. `data`: `{ table, id, root }`. */
  | "RetainedRowImmutable"
  /** `ctx.db.get(id)` of a row that is in the archive (`.retain()`), where it cannot be read. `data`: `{ table, id }`. */
  | "ArchivedDocument"
  /** A query that needs more files of the archive (`.retain()`) than one run may open. `data`: `{ files, bytes }`, the limits. */
  | "ArchiveTooWide"
  /** `ctx.db.insert(table, doc, { id })` with an id a document already has (an insert never overwrites). */
  | "DocumentExists"
  /**
   * A write would grow a `.replicated()` set group past the pull layout's cap (20,000 rows or 32 MiB decoded,
   * docs/design/replicated-snapshots.md Q6): nothing was written. `data`: `{ limit: "replicatedGroup", rows, bytes,
   * maxRows, maxBytes }`. Only under the pull layout (#220).
   */
  | "LimitExceeded"
  /**
   * Nothing was written or read; retry later. `data` is an `UnavailableData` when the runtime knows why (the bucketed
   * shard catalog, #218): `reason` names the cause and `retryAfterMs`, when present, when to retry. The `.e2ee()`
   * catalog gate already returned this code (untyped, without `data`). One exception, `reason: "auth"`: a write of
   * `ctx.authAdmin` whose answer did not come may have been applied.
   */
  | "Unavailable";

/** Why an `Unavailable` error was raised (catalog §15 row 25). */
export type UnavailableReason =
  /** The shard's first commit waits for its catalog registration, which failed (nothing was written). */
  | "registration"
  /** A catalog source (a bucket, the directory root, `global:main`'s legacy table) could not be read. */
  | "directory"
  /** A `ctx.shards` page ran out of the invocation's subrequest budget. */
  | "subrequests"
  /** The caller and the directory disagree on the layout or the protocol (the internal `DirectoryMismatch`). */
  | "protocol"
  /** `global:main`'s legacy catalog was retired (`"<n>+catalog"`) and this runtime cannot read the buckets. */
  | "catalog-moved"
  /**
   * `ember replicas migrate`'s pause (#220, replicated-snapshots.md §11.3 step 3): a commit in `global:main` that writes a
   * `.replicated()` table is refused until the step resumes (`retryAfterMs`); other writes and every read continue.
   */
  | "maintenance"
  /** `ctx.authAdmin`: the Auth shard did not answer in time, or could not serve the call yet (#235). */
  | "auth"
  /**
   * `ctx.auth.user()`: the first copy of Better Auth's users is on its way to this shard, as in the moments after its
   * organization was created. A live query runs again when it arrives. `onError` is not told (#1100).
   */
  | "copying"
  /**
   * The shard runs another version of the app than its caller, one without the function: a deploy has not reached it yet, or two
   * versions are in service (a gradual deployment). Nothing ran, and it was tried for some seconds already. `onError` is not told (#1142).
   */
  | "deploying";

/** The `data` of an `Unavailable` error raised by the runtime. */
export interface UnavailableData {
  reason: UnavailableReason;
  retryAfterMs?: number;
}

/** A typed engine error. `code` is stable and goes on the wire (`{code, message, data?, kind?}`). */
export class EmberError<Code extends string = EmberErrorCode> extends Error {
  override readonly name: string = "EmberError";
  /** `"app"`: thrown by application code through `defineErrors`; `"system"`: everything else. */
  readonly kind: "app" | "system" = "system";
  constructor(
    readonly code: Code,
    message: string,
    readonly data?: unknown,
  ) {
    super(message);
  }
}

export const isEmberError = (e: unknown): e is EmberError<string> => e instanceof EmberError;

// ------------------------------------------------------------------------------------------- app errors

const ERROR_FACTORY = Symbol.for("ember.errorFactory");

/** An application error (`errors.X(data)`): `kind: "app"`, a code of the app, and a payload checked by its validator. */
export class AppError<Code extends string = string, Data = unknown> extends EmberError<Code> {
  override readonly name: string = "AppError";
  override readonly kind = "app" as const;
  declare readonly data: Data;
  /** HTTP status for typed routes (`defineErrors({ X: { status } })`). */
  readonly status: number | undefined;
  constructor(code: Code, message: string, data: Data, status?: number) {
    super(code, message, data);
    this.status = status;
  }
}

export type ErrorDefinition = {
  /** The payload's validator (omit for errors without data). */
  data?: GenericValidator;
  /** Default message: a string or a function of the payload. */
  message?: string | ((data: never) => string);
  /** HTTP status of typed routes answering with it (default 400). */
  status?: number;
};
type DataOf<D> = D extends { data: infer V extends GenericValidator } ? Infer<V> : undefined;

export interface ErrorFactory<Code extends string = string, Data = unknown> {
  /** Builds the error (`throw errors.RoomNotFound({ roomId })`). The payload is validated. */
  (...args: undefined extends Data ? [data?: Data, options?: { message?: string }] : [data: Data, options?: { message?: string }]): AppError<Code, Data>;
  readonly code: Code;
  readonly shape: Shape | null;
  /** HTTP status for typed routes (default 400). */
  readonly status?: number;
  /** The default message when it is a string (codegen copies it to the generated types). */
  readonly message?: string;
  /** Whether `e` is this error (any `AppError` or wire error with this code). */
  is(e: unknown): e is AppError<Code, Data>;
  /** Phantom: the `ErrorSpec` this factory produces. */
  readonly __spec?: ErrorSpec<Code, Data>;
}
export type AnyErrorFactory = ErrorFactory<string, any>;
/** `ErrorSpec` union of a list of factories. */
export type ErrorSpecsOf<L extends readonly AnyErrorFactory[]> = SpecOf<L[number]>;
type SpecOf<F> = F extends { readonly code: infer C extends string; readonly __spec?: ErrorSpec<string, infer D> } ? ErrorSpec<C, D> : never;

export const isErrorFactory = (x: unknown): x is AnyErrorFactory => typeof x === "function" && (x as unknown as Record<symbol, unknown>)[ERROR_FACTORY] === true;

const CODE = /^[A-Z][A-Za-z0-9]{0,63}$/;

/**
 * The application's error codes (docs/design/dx.md §3.2). Each entry is a factory: `throw errors.RoomNotFound({ roomId })`.
 * Codes are PascalCase and unique across the app (codegen refuses one code defined twice with different data); the
 * payload goes to the client validated and typed
 * (`isError(e, api.rooms.get, "RoomNotFound")` narrows `e.data`).
 */
export function defineErrors<const Defs extends Record<string, ErrorDefinition>>(defs: Defs): { readonly [K in keyof Defs & string]: ErrorFactory<K, DataOf<Defs[K]>> } {
  const out: Record<string, AnyErrorFactory> = {};
  for (const [code, def] of Object.entries(defs)) {
    if (!CODE.test(code)) throw new Error(`defineErrors: ${JSON.stringify(code)} is not a PascalCase error code`);
    const shape = def.data?.shape ?? null;
    if (def.status !== undefined && (!Number.isInteger(def.status) || def.status < 400 || def.status > 599)) throw new Error(`defineErrors: ${code}.status must be a 4xx/5xx status`);
    const factory = (data?: unknown, options?: { message?: string }) => {
      if (def.data) {
        const r = def.data.validate(data);
        if (!r.ok) throw new EmberError("ValidationError", `errors.${code}: invalid data${r.path ? ` at ${r.path}` : ""}: ${r.message}`);
      } else if (data !== undefined) {
        throw new EmberError("ValidationError", `errors.${code} takes no data`);
      }
      const message = options?.message ?? (typeof def.message === "function" ? (def.message as (d: unknown) => string)(data) : def.message) ?? code;
      return new AppError(code, message, data, def.status);
    };
    Object.defineProperties(factory, {
      code: { value: code, enumerable: true },
      status: { value: def.status, enumerable: true },
      message: { value: typeof def.message === "string" ? def.message : undefined, enumerable: true },
      shape: { value: shape, enumerable: true },
      is: { value: (e: unknown) => isAppError(e) && e.code === code },
      [ERROR_FACTORY]: { value: true },
      name: { value: code },
    });
    out[code] = factory as unknown as AnyErrorFactory;
  }
  return Object.freeze(out) as never;
}

/** An application error, thrown here or received from another function (same shape on the wire). */
export const isAppError = (e: unknown): e is AppError<string, unknown> =>
  e instanceof AppError || (typeof e === "object" && e !== null && (e as { kind?: unknown }).kind === "app" && typeof (e as { code?: unknown }).code === "string");

// ------------------------------------------------------------------------------------------------ wire

/** A payload on the wire (any Ember value; typed this way so Durable Object RPC accepts it). */
export type WireData = object | string | number | boolean | bigint | null;
/** What travels to the client for a failed call. `data` only for errors that carry one. */
export type WireError = { code: string; message: string; data?: WireData; kind?: "app"; /** HTTP status of an app error (`defineErrors({ X: { status } })`). */ status?: number };

/** Wire form of any thrown value. `fallback` is the code of values that carry none. */
export function errorInfo(e: unknown, fallback = "Error"): WireError {
  try {
    const info = infoOf(e, fallback);
    if (e instanceof Error) thrownAs.set(info, e);
    return info;
  } catch {
    // Anything can be thrown: an object without a prototype has no text, and a getter of it may throw. A caller here is
    // often about to undo that one mutation, and its neighbours with it if this threw.
    return { code: fallback, message: "What was thrown cannot be read" };
  }
}

/** What each `errorInfo` was made from: for the app's `onError` alone, and never a part of what is sent. */
const thrownAs = new WeakMap<object, Error>();
/** The error that `info`, this very object, was made from by `errorInfo` in this isolate; undefined: not known. */
export const thrownOf = (info: object): Error | undefined => thrownAs.get(info);

function infoOf(e: unknown, fallback: string): WireError {
  if (isAppError(e)) {
    const out: WireError = { code: e.code, message: String((e as { message?: unknown }).message ?? e.code), kind: "app" };
    if (e.data !== undefined) out.data = e.data as WireData;
    const status = (e as { status?: unknown }).status;
    if (typeof status === "number") out.status = status;
    return out;
  }
  if (e instanceof EmberError) return e.data === undefined ? { code: e.code, message: e.message } : { code: e.code, message: e.message, data: e.data as WireData };
  const code = typeof (e as { code?: unknown })?.code === "string" ? (e as { code: string }).code : fallback;
  // An EmberError that crossed Durable Object RPC: workerd rebuilds a plain Error with its own `name`, `code` and `data`,
  // and marks it `remote: true` (`Unavailable { reason }` from `global:main`, #218). Keep `data`, as for the EmberError
  // it was. Any other error's `data` stays out of the wire, a local error named `EmberError` included (the client
  // SDK's, another library's): the name alone does not say that the runtime threw it.
  if (e instanceof Error && e.name === "EmberError" && (e as { remote?: unknown }).remote === true && code !== fallback) {
    const data = (e as { data?: unknown }).data;
    return data === undefined ? { code, message: e.message } : { code, message: e.message, data: data as WireData };
  }
  return { code, message: String(e instanceof Error ? e.message : e) };
}

/** Rebuilds a thrown error from its wire form (an action calling a shard, a job outcome). */
export function errorFromWire(w: WireError): EmberError<string> {
  return w.kind === "app" ? new AppError(w.code, w.message, w.data, w.status) : new EmberError(w.code, w.message, w.data);
}

// ------------------------------------------------------------------------------------------------ onError

/** What kind of execution failed (`defineApp({ onError })`). */
export type FunctionErrorKind = "query" | "mutation" | "action" | "job" | "http";

/** An unhandled error of an Ember function, as `defineApp({ onError })` receives it. */
export interface FunctionErrorReport {
  /** The function (`messages:send`, `@email/lib:deliver`, `http:POST /hooks/*`). */
  fn: string;
  kind: FunctionErrorKind;
  shard: string;
  /** The error code (`"Error"` for a plain thrown value) and message, as the caller saw them. */
  code: string;
  message: string;
  /** The `name` of what was thrown, where it is an error: `"TypeError"`, whose `code` is `"Error"`. */
  name?: string;
  /** Its stack, where it is an error and the runtime still has it. */
  stack?: string;
  /** When it failed (ms). */
  at: number;
}

/**
 * `defineApp({ onError })`: called once per unhandled error, wherever it happened (the Worker or a shard), after the
 * failure was returned to the caller (it never changes what the caller sees). Its promise is waited on with
 * `waitUntil` (or awaited in an action), and a throw or rejection is logged, never propagated. `env` is the Worker's.
 */
export type FunctionErrorHandler = (report: FunctionErrorReport, env: Record<string, unknown>) => void | Promise<void>;

/**
 * Codes the runtime answers with when it refuses a call (validation, auth, limits, a missing function or id): the
 * caller's mistake or an expected condition, not a bug. `onError` is not called for them, nor for application errors
 * (`defineErrors`).
 */
export const REFUSAL_CODES: ReadonlySet<string> = new Set([
  "ValidationError",
  "InvalidArgument",
  "InvalidCursor",
  "FunctionNotFound",
  "InvalidFunction",
  "NotFound",
  "Unauthenticated",
  "Unauthorized",
  "Forbidden",
  "WrongShard",
  "SplitSql",
  "RateLimited",
  "EnvMissing",
  "TooManyReads",
  "TooManyWrites",
  "TooManyDocumentsRead",
  "TooManyBytesRead",
  "TooManyBytesWritten",
  "DocumentTooLarge",
  "BlobTooLarge",
  "BlobRefUnknown",
  "E2eeBodyConflict",
  "LimitExceeded",
  "IndexNotReady",
  "MigrationRefused",
  "ReadOnlyTable",
  "DocumentExists",
  "ParentNotFound",
  "ChildrenExist",
  "RetainedRowImmutable",
  "ArchivedDocument",
  "ArchiveTooWide",
  "bad_shard",
]);

/** Whether `onError` hears about this failure: not an application error, not a refusal, nor what passes by itself (`passes`). */
export function isReportableError(e: { code: string; kind?: string; data?: unknown }): boolean {
  return e.kind !== "app" && !REFUSAL_CODES.has(e.code) && !(e.code === "Unavailable" && passes(e.data));
}

/** Never throws: `data` is what the function threw, and a shard asks after it committed the others of the batch. */
function passes(data: unknown): boolean {
  try {
    const reason = (data as { reason?: unknown } | null | undefined)?.reason;
    // A copy that is on its way; a deploy that is, whose error was `FunctionNotFound` before (a refusal).
    return reason === ("copying" satisfies UnavailableReason) || reason === ("deploying" satisfies UnavailableReason);
  } catch {
    return false;
  }
}
