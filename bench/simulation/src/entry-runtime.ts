// What an isolate of the runtime holds (build.ts makes one file of it).
import { DirBucket } from "../../../packages/runtime/src/directory.ts";
import { readCatalogPreparation, prepareCatalog, enableCatalog, catalogPermit } from "../../../packages/runtime/src/range-enrollment.ts";
import { defineApp, verifyRangeRestart, type CreationJournal, type FrozenRange, resumeCatalogIssue, advanceCatalogIssue, catalogIssueTarget, catalogClaim, catalogIdentity, readCatalogRecords, ordinaryCatalogWrite } from "@freecorps/ember-server";
import { createEmberWorker } from "@freecorps/ember-runtime";
import { confirmSealedRange, sealRangeTurn, readSealedRange } from "../../../packages/runtime/src/range-history.ts";
import { inspectRangeDeployment, rangeBoot } from "../../../packages/runtime/src/range-object.ts";
import { fixedRangeRpc, rangeRpc } from "../../../packages/runtime/src/range-rpc.ts";
import { rangeMutationPlan } from "../../../packages/runtime/src/range-placement.ts";
import { rangeRootMutation, rangeStaticMutations } from "../../../packages/runtime/src/range-mutation.ts";
import { rangeRootQuery } from "../../../packages/runtime/src/range-query.ts";
import { rangeDispatch } from "../../../packages/runtime/src/range-dispatch.ts";
import { schema as ownerSchema, publishedSchema, groupApp, groupEngine, readItem, editItem, checkPoint, probeGroup, writeGroup, writeRoot, getRoot, byClaim, byArgument, bounded, refused, postRoot, bump, increment, patchRoot } from "./range-storage.ts";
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
const reader = (pin?: CreationJournal) => rangeRootQuery({ schema: pin ? publishedSchema : ownerSchema, functions: { "roots:get": getRoot } }, "roots:get", pin);
const ownerApp = { schema: publishedSchema, functions: {
  "roots:byClaim": byClaim, "roots:byArgument": byArgument, "roots:bounded": bounded, "roots:refused": refused,
  "roots:get": getRoot, "roots:bump": bump, "roots:post": postRoot, "items:get": readItem, "items:edit": editItem(false),
} };
const changedApp = { schema: publishedSchema, functions: { ...ownerApp.functions, "items:edit": editItem(true) } };
const writer = (pin: CreationJournal, changed = false) =>
  rangeRootMutation(rangeMutationPlan(changed ? changedApp : ownerApp), "roots:bump", pin);
const rpc = (pin: CreationJournal | readonly CreationJournal[], auth: Parameters<typeof rangeRpc>[4], now: () => number, changed = false,
  admitShard?: import("@freecorps/ember-server").AdmitShard) =>
  rangeRpc({ ...(changed ? changedApp : ownerApp), ...(admitShard && { app: { admitShard } }) }, pin, "sim-v1", { queries: ["roots:get", "items:get", "roots:byClaim", "roots:byArgument", "roots:bounded", "roots:refused"], mutations: ["roots:bump", "roots:post", "items:edit"] }, auth, now);
const fixed = (map: Parameters<typeof rangeStaticMutations>[1], clock: () => number) => {
  const fn = "roots:increment";
  const installed = rangeStaticMutations(rangeMutationPlan({ schema: ownerSchema, functions: { [fn]: increment } }), map, clock);
  return { stamp: installed.stamp, writer: installed.bind(fn) };
};
const fixedAuth: Parameters<typeof fixedRangeRpc>[4] = {
  verifier: { async verify(subject) { return { subject }; } }, async admit() { return true; },
};
const groupRpc = (map: Parameters<typeof fixedRangeRpc>[1], now: () => number) =>
  fixedRangeRpc({ ...groupApp, app: defineApp({ origins: ["https://page.test"] }) }, map, "fixed-sim",
    { queries: ["items:parent", "items:count"], mutations: ["items:attach", "items:touch"] },
    fixedAuth, now, "groups");
const fixedRpc = (map: Parameters<typeof fixedRangeRpc>[1], now: () => number) =>
  fixedRangeRpc({ schema: ownerSchema, functions: { "roots:get": getRoot, "roots:increment": increment } },
    map, "fixed-sim", { queries: ["roots:get"], mutations: ["roots:increment"] },
    fixedAuth, now);
export const ranges = { inspectRangeDeployment, rangeBoot, groupRpc, groupEngine, fixedRpc, fixed, rpc, readPublishedRange, writer, reader, queryWorker: reader(), queryOwner: reader(), txnActivation, verifyRangeRestart, confirmSealedRange, sealRangeTurn, readSealedRange, patchRoot, patchActivation, patchDispatch: patchActivation("fresh"), resumeCatalogIssue, readCatalogPreparation, advanceCatalogIssue, catalogIssueTarget, provisionRange, DirBucket, prepareCatalog, enableCatalog, catalogPermit, catalogIdentity, readCatalogRecords, ordinaryCatalogWrite, catalogClaim, probeLegacyShard, ownerApp, changedApp, initialOwnerTurn, beginCreation, acknowledgeCreation, checkPoint, probeGroup, writeGroup, writeRoot, locate, signals, checkRangeSql, rangeIds, directRangeMutation, stageRangeOutcomes, RangeRouter, rangeDirectoryName, rangeOwnerName, readRangeMap, runOnRange, DoSqlDriver };
