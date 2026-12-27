// What Convex names become in Ember: imports of `convex/server` / `convex/values`, the `_generated` modules, the
// ctx methods that turn synchronous (PLAN D6) and the builders. A test checks that every Ember name here is exported
// by `@freecorps/ember-server` (test/migrate-convex.test.ts), so this table cannot drift from the package.

export const EMBER_SERVER = "@freecorps/ember-server";
export const EMBER_VALUES = "@freecorps/ember-values";

/** `convex/server` and `convex/values` names Ember exports under the same name. */
export const SAME_NAME = new Set([
  "v",
  "defineSchema",
  "defineTable",
  "cronJobs",
  "httpRouter",
  "paginationOptsValidator",
  "paginationResultValidator",
  "makeFunctionReference",
  "getFunctionName",
  "anyApi",
  "createFunctionHandle",
  "Infer",
  "GenericId",
  "PaginationOptions",
  "PaginationResult",
  "FunctionReference",
  "FunctionReturnType",
  "FunctionArgs",
  "FunctionHandle",
  "FunctionType",
  "WithoutSystemFields",
  "Scheduler",
  "Auth",
  "StorageReader",
  "StorageWriter",
  "IndexRange",
  "IndexRangeBuilder",
  "Expression",
  "ExpressionOrValue",
  "FilterBuilder",
  "OrderedQuery",
  "Query",
  "QueryInitializer",
  "CronJobs",
  "RegisteredQuery",
  "RegisteredMutation",
  "RegisteredAction",
  "ApiFromModules",
  "FilterApi",
  "GenericDataModel",
  "NamedTableInfo",
  "HttpRouter",
  "SchemaDefinition",
  "TableDefinition",
  "queryGeneric",
  "mutationGeneric",
  "actionGeneric",
  "internalQueryGeneric",
  "internalMutationGeneric",
  "internalActionGeneric",
  "httpActionGeneric",
  "defineApp",
  "defineComponent",
]);

/** `convex/server` / `convex/values` names Ember has under another name (imported as `Ember as Convex`). */
export const RENAMED: Record<string, string> = {
  GenericQueryCtx: "QueryCtx",
  GenericMutationCtx: "MutationCtx",
  GenericActionCtx: "ActionCtx",
  GenericDatabaseReader: "DatabaseReader",
  GenericDatabaseWriter: "DatabaseWriter",
  DataModelFromSchemaDefinition: "DataModelFromSchema",
  UserIdentity: "Identity",
  TableNamesInDataModel: "TableNamesIn",
  componentsGeneric: "anyComponents",
  ROUTABLE_HTTP_METHODS: "HTTP_METHODS",
  RoutableMethod: "HttpMethod",
  PublicHttpAction: "RegisteredHttpAction",
  Value: "JSONValue",
};

/** Validator types Ember keeps in `@freecorps/ember-values` (a dependency of `@freecorps/ember-server`). */
export const VALUES_ONLY = new Set([
  "Validator", "PropertyValidators", "ObjectType", "GenericValidator", "ObjectValidator", "JSONValue",
  // One per kind, with Convex's type parameters (#245).
  "VId", "VFloat64", "VInt64", "VBoolean", "VBytes", "VString", "VNull", "VAny", "VObject", "VLiteral", "VArray", "VRecord", "VUnion", "VOptional",
]);

/** Notes for renamed names whose shape differs. */
export const RENAME_NOTES: Record<string, string> = {
  UserIdentity: "Ember's `Identity` is `{ subject, issuer?, exp?, iat?, claims? }`: profile fields (email, name...) are in `claims`",
  Value: "Convex `Value` includes ArrayBuffer and bigint; Ember's `JSONValue` is plain JSON",
};

/** Builders exported by `_generated/server` (Convex and Ember alike) and their generic forms in `convex/server`. */
export const BUILDERS: Record<string, BuilderKind> = {
  query: "query",
  internalQuery: "query",
  mutation: "mutation",
  internalMutation: "mutation",
  action: "action",
  internalAction: "action",
  httpAction: "action",
  queryGeneric: "query",
  internalQueryGeneric: "query",
  mutationGeneric: "mutation",
  internalMutationGeneric: "mutation",
  actionGeneric: "action",
  internalActionGeneric: "action",
  httpActionGeneric: "action",
};
export type BuilderKind = "query" | "mutation" | "action";

/** convex-helpers builders wrapping another builder (first argument). */
/** A module that has them. (Also by its file: `./_generated/server.ts`.) */
export const isServerModule = (module: string): boolean => /^convex\/server$|(^|\/)_generated\/server(\.[cm]?[jt]s)?$/.test(module);
export const CUSTOM_BUILDERS = new Set(["customQuery", "customMutation", "customAction", "zCustomQuery", "zCustomMutation", "zCustomAction"]);

/** Ctx types: parameters typed with these (or a type built from them) are database helpers. */
export const CTX_TYPES: Record<string, { kind: BuilderKind; path: string[] }> = {
  QueryCtx: { kind: "query", path: ["ctx"] },
  GenericQueryCtx: { kind: "query", path: ["ctx"] },
  MutationCtx: { kind: "mutation", path: ["ctx"] },
  GenericMutationCtx: { kind: "mutation", path: ["ctx"] },
  DatabaseReader: { kind: "query", path: ["ctx", "db"] },
  GenericDatabaseReader: { kind: "query", path: ["ctx", "db"] },
  DatabaseWriter: { kind: "mutation", path: ["ctx", "db"] },
  GenericDatabaseWriter: { kind: "mutation", path: ["ctx", "db"] },
  ActionCtx: { kind: "action", path: ["ctx"] },
  GenericActionCtx: { kind: "action", path: ["ctx"] },
};

/** ctx paths whose calls return a Promise in Convex and a value in Ember queries and mutations. */
export function isSyncCtxCall(segs: readonly string[]): boolean {
  const [root, a, b] = segs;
  if (root !== "ctx" || a === undefined) return false;
  if (a === "db") return b !== undefined && ["get", "insert", "patch", "replace", "delete", "normalizeId", "query", "system"].includes(b);
  if (a === "runQuery" || a === "runMutation") return segs.length === 2;
  if (a === "storage") return b !== undefined && ["getUrl", "getMetadata", "delete", "generateUploadUrl"].includes(b) && segs.length === 3;
  if (a === "scheduler") return b !== undefined && ["runAfter", "runAt", "cancel", "get", "list"].includes(b) && segs.length === 3;
  if (a === "auth") return b === "getUserIdentity" && segs.length === 3;
  if (a === "meta") return b === "getTransactionMetrics" && segs.length === 3;
  return false;
}

/** Terminal methods of a query chain (anything else on `ctx.db.query(...)` is still a query). */
export const QUERY_TERMINALS = new Set(["collect", "first", "unique", "take", "paginate"]);

/** Fields of Convex's `UserIdentity` that Ember's `Identity` has at the top level. */
export const IDENTITY_FIELDS = new Set(["subject", "issuer", "exp", "iat", "claims"]);

export const WEEKDAYS: Record<string, number> = { sunday: 0, monday: 1, tuesday: 2, wednesday: 3, thursday: 4, friday: 5, saturday: 6 };

/**
 * Functions that an official component (or convex-helpers) runs in a query or a mutation of its own, each checked in its
 * published source: the function or the method it is given to, which argument, and the members to it (`*`: any).
 * `()` is what `makeMigration(…)` returns. `ctx`: of a component that Ember has, what the member that is given a ctx runs in.
 */
export const COMPONENT_CALLBACKS: ReadonlyArray<{ module: string; call: string; argument: number; members: ReadonlyArray<readonly string[]>; ctx?: readonly [member: string, kind: "query" | "mutation"] }> = [
  { module: "@convex-dev/migrations", call: "define", argument: 0, members: [["migrateOne"], ["customRange"]], ctx: ["migrateOne", "mutation"] },
  { module: "convex-helpers/server/migrations", call: "()", argument: 0, members: [["migrateOne"], ["customRange"]] },
  { module: "@convex-dev/workpool", call: "defineOnComplete", argument: 0, members: [["handler"]], ctx: ["handler", "mutation"] },
  { module: "@convex-dev/rate-limiter", call: "hookAPI", argument: 1, members: [["key"]], ctx: ["key", "query"] },
  { module: "@convex-dev/r2", call: "clientApi", argument: 0, members: [["checkUpload"], ["checkReadKey"], ["checkReadBucket"], ["checkDelete"], ["onUpload"], ["onDelete"], ["onSyncMetadata"]] },
  { module: "@convex-dev/prosemirror-sync", call: "syncApi", argument: 0, members: [["checkRead"], ["checkWrite"], ["onSnapshot"]] },
  { module: "@convex-dev/resend", call: "defineOnEmailEvent", argument: 0, members: [[]] },
  { module: "@convex-dev/workos-authkit", call: "events", argument: 0, members: [["*"]] },
  { module: "@convex-dev/workos-authkit", call: "actions", argument: 0, members: [["*"]] },
  { module: "@convex-dev/better-auth", call: "createClient", argument: 1, members: [["triggers", "*", "onCreate"], ["triggers", "*", "onUpdate"], ["triggers", "*", "onDelete"]] },
  { module: "@convex-dev/auth", call: "convexAuth", argument: 0, members: [["callbacks", "createOrUpdateUser"], ["callbacks", "afterUserCreatedOrUpdated"]] },
];
