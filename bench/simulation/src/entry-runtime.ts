// What an isolate of the runtime holds (build.ts makes one file of it).
import { DirBucket } from "../../../packages/runtime/src/directory.ts";
import { readCatalogPreparation, prepareCatalog, enableCatalog, catalogPermit } from "../../../packages/runtime/src/range-enrollment.ts";
import { verifyRangeRestart, type CreationJournal, type FrozenRange, resumeCatalogIssue, advanceCatalogIssue, catalogIssueTarget, catalogClaim, catalogIdentity, readCatalogRecords, ordinaryCatalogWrite } from "@freecorps/ember-server";
import { createEmberWorker } from "@freecorps/ember-runtime";
import { confirmSealedRange, sealRangeTurn, readSealedRange } from "../../../packages/runtime/src/range-history.ts";
import { rangeRpc } from "../../../packages/runtime/src/range-rpc.ts";
import { rangeRootMutation } from "../../../packages/runtime/src/range-mutation.ts";
import { rangeRootQuery } from "../../../packages/runtime/src/range-query.ts";
import { rangeDispatch } from "../../../packages/runtime/src/range-dispatch.ts";
import { schema as ownerSchema, checkPoint, writeGroup, writeRoot, getRoot, bump, increment, patchRoot } from "./range-storage.ts";
import { locate } from "./range-arguments.ts";
import { checkRangeSql } from "./range-sql.ts";
import { functions, schema } from "./app.ts";
import { provisionRange } from "../../../packages/runtime/src/range-provision.ts";
import { initialOwnerTurn } from "../../../packages/runtime/src/range-owner.ts";
import { readPublishedRange, beginCreation, acknowledgeCreation, probeLegacyShard } from "../../../packages/runtime/src/range-journal.ts";
import { directRangeMutation, stageRangeOutcomes } from "../../../packages/runtime/src/range-outcomes.ts";
import { RangeRouter, rangeDirectoryName, rangeOwnerName, readRangeMap, runOnRange } from "../../../packages/runtime/src/ranges.ts";
import * as signals from "../../../packages/server/src/range-signals.ts";
import * as rangeIds from "../../../packages/server/src/range-ids.ts";
import { DoSqlDriver } from "../../../packages/runtime/src/sql-driver.ts";

export { Shard } from "@freecorps/ember-runtime";
export const worker = (config: object) => createEmberWorker({ schema, functions, ...config });

// Bundle the internal #225 path in the same program so source mutations reach the code under test.
const patchActivation = (activation: FrozenRange | "fresh") => rangeDispatch(activation, ownerSchema, "roots:increment", increment.args);
const txnActivation = (pin: FrozenRange) => rangeDispatch(pin, schema, "app:txn", functions.app.txn.args);
const reader = (pin?: CreationJournal) => rangeRootQuery({ schema: ownerSchema, functions: { "roots:get": getRoot } }, "roots:get", pin);
const writer = (pin: CreationJournal) => rangeRootMutation({ schema: ownerSchema, functions: { "roots:bump": bump } }, "roots:bump", pin);
const rpc = (pin: CreationJournal, admit: Parameters<typeof rangeRpc>[4], now: () => number) =>
  rangeRpc({ schema: ownerSchema, functions: { "roots:get": getRoot, "roots:bump": bump } }, pin, "sim-v1",
    { queries: ["roots:get"], mutations: ["roots:bump"] }, admit, now);
export const ranges = { rpc, readPublishedRange, writer, reader, queryWorker: reader(), queryOwner: reader(), txnActivation, verifyRangeRestart, confirmSealedRange, sealRangeTurn, readSealedRange, patchRoot, patchActivation, patchDispatch: patchActivation("fresh"), resumeCatalogIssue, readCatalogPreparation, advanceCatalogIssue, catalogIssueTarget, provisionRange, DirBucket, prepareCatalog, enableCatalog, catalogPermit, catalogIdentity, readCatalogRecords, ordinaryCatalogWrite, catalogClaim, probeLegacyShard, ownerSchema, initialOwnerTurn, beginCreation, acknowledgeCreation, checkPoint, writeGroup, writeRoot, locate, signals, checkRangeSql, rangeIds, directRangeMutation, stageRangeOutcomes, RangeRouter, rangeDirectoryName, rangeOwnerName, readRangeMap, runOnRange, DoSqlDriver };
