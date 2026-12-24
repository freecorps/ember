// What `ember codegen` types for the schema, by hand.
import {
  actionGeneric,
  internalActionGeneric,
  internalMutationGeneric,
  internalQueryGeneric,
  mutationGeneric,
  queryGeneric,
  type ActionBuilder,
  type DataModelFromSchema,
  type MutationBuilder,
  type QueryBuilder,
} from "@freecorps/ember-server";
import type schema from "../schema.ts";

export type DataModel = DataModelFromSchema<typeof schema>;
export const query = queryGeneric as QueryBuilder<DataModel, "public">;
export const internalQuery = internalQueryGeneric as QueryBuilder<DataModel, "internal">;
export const mutation = mutationGeneric as MutationBuilder<DataModel, "public">;
export const internalMutation = internalMutationGeneric as MutationBuilder<DataModel, "internal">;
export const action = actionGeneric as unknown as ActionBuilder<"public", DataModel>;
export const internalAction = internalActionGeneric as unknown as ActionBuilder<"internal", DataModel>;
