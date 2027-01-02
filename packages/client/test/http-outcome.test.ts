// `NOTHING_WRITTEN` (http-mutation.ts) against the codes of the server: every code of `EmberErrorCode` is placed here by
// hand (a new one fails the type check until it is), and one that is not placed as "nothing was written" is not in the
// list. The runtime's own answers: test/workerd/http-outcome.workerd.test.ts.
import type { EmberErrorCode } from "@freecorps/ember-server";
import { expect, it } from "vitest";
import { httpOutcome, NOTHING_WRITTEN } from "../src/http-mutation.ts";

/** `nothing`: a mutation refused with it wrote nothing. Otherwise why its outcome is not known, or that no mutation gives it. */
const CODES: Record<EmberErrorCode, "nothing" | "may have written" | "not a mutation's"> = {
  ValidationError: "nothing",
  NotFound: "nothing",
  TooManyReads: "nothing",
  TooManyDocumentsRead: "nothing",
  TooManyWrites: "nothing",
  TooManyBytesRead: "nothing",
  TooManyBytesWritten: "nothing",
  DocumentTooLarge: "nothing",
  BlobTooLarge: "nothing",
  BlobRefUnknown: "nothing",
  E2eeBodyConflict: "nothing",
  BlobBacklogFull: "nothing",
  BlobsNotUnderstood: "not a mutation's",
  ArchiveNotUnderstood: "not a mutation's",
  ArchiveChanged: "not a mutation's",
  SchemaError: "nothing",
  MigrationRefused: "nothing",
  StorageFormatTooNew: "nothing",
  RuntimeSchemaTooNew: "nothing",
  // The shard that finds it may have saved this very call.
  PartialWrite: "may have written",
  TransactionGuardOff: "nothing",
  IndexNotReady: "nothing",
  FunctionNotFound: "nothing",
  InvalidFunction: "nothing",
  AsyncHandler: "nothing",
  QueryError: "nothing",
  InvalidCursor: "nothing",
  FileNotFound: "nothing",
  FileInUse: "nothing",
  FileChanged: "not a mutation's",
  // R2, which a transaction does not undo.
  StorageError: "may have written",
  TokenSecretMissing: "nothing",
  DirectoryForbidden: "not a mutation's",
  DirectoryLayoutMissing: "not a mutation's",
  DirectorySecretMissing: "not a mutation's",
  OfflineUnsupported: "not a mutation's",
  PrivateSql: "nothing",
  SplitSql: "nothing",
  Unauthenticated: "nothing",
  WrongShard: "nothing",
  ResultNotEncodable: "nothing",
  EnvMissing: "not a mutation's",
  EnvNotPublic: "nothing",
  InvalidTrigger: "not a mutation's",
  TriggerLoop: "nothing",
  InvalidTxnState: "nothing",
  TxnStateFlushed: "nothing",
  TxnStateRolledBack: "nothing",
  ImportConflict: "not a mutation's",
  ImportNotBegun: "not a mutation's",
  ImportReplaced: "not a mutation's",
  ReadOnlyTable: "nothing",
  CommandNotRoutable: "nothing",
  CommandKeyReused: "nothing",
  DocumentExists: "nothing",
  ParentNotFound: "nothing",
  ChildrenExist: "nothing",
  RetainedRowImmutable: "nothing",
  ArchivedDocument: "nothing",
  ArchiveTooWide: "nothing",
  LimitExceeded: "nothing",
  Unavailable: "nothing",
};
/** What is not an engine's code: the Worker's own refusals, a plain `throw`, and a shard whose migration failed. */
const OTHERS = ["bad_request", "bad_shard", "unauthenticated", "Error", "MigrationFailed"];

it("a 400 says that nothing was written with exactly these codes", () => {
  const nothing = Object.entries(CODES).flatMap(([code, says]) => (says === "nothing" ? [code] : []));
  expect(NOTHING_WRITTEN[400]!.split(" ").sort()).toEqual([...nothing, ...OTHERS].sort());
  for (const code of Object.keys(CODES)) expect([code, httpOutcome(400, { ok: false, error: { code } })]).toEqual([code, nothing.includes(code) ? "rejected" : "unknown"]);
});

it("no code, a name of every object's, another status: unknown", () => {
  for (const [status, error] of [
    [400, undefined], [400, {}], [400, { code: "" }], [400, { code: "constructor" }], [400, { code: "ValidationError NotFound" }],
    [500, { code: "SplitSql" }], [500, { code: "ValidationError" }], [404, { code: "not_found" }], [200, { code: "ValidationError" }], [503, { code: "unavailable" }],
  ] as const) expect([status, error, httpOutcome(status, { ok: false, error })]).toEqual([status, error, "unknown"]);
});

it("only a known coordinator refusal on 400 says the guarded mutation rolled back", () => {
  const refusal = { code: "RangeCoordinatorRequired", message: "A coordinator is required" };
  for (const operation of ["nonlocal id", "scan", "aggregate"]) {
    const error = { ...refusal, data: { operation } };
    expect(httpOutcome(400, { ok: false, error })).toBe("rejected");
    for (const status of [200, 403, 429, 500, 503]) expect(httpOutcome(status, { ok: false, error })).toBe("unknown");
    expect(httpOutcome(400, { ok: false, error: { ...error, kind: "gateway" } })).toBe("unknown");
  }
  for (const data of [undefined, null, "scan", ["scan"], {}, { operation: "move" }, { operation: ["scan"] }])
    expect(httpOutcome(400, { ok: false, error: { ...refusal, data } })).toBe("unknown");
  expect(httpOutcome(400, { ok: false, error: { ...refusal, kind: "app", data: 42n } })).toBe("rejected");
});
