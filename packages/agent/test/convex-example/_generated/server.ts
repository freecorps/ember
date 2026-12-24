// What `ember codegen` types for the schema, by hand.
import {
  actionGeneric,
  httpActionGeneric,
  internalActionGeneric,
  internalMutationGeneric,
  mutationGeneric,
  queryGeneric,
  type ActionBuilder,
  type ActionCtx as GenericActionCtx,
  type DataModelFromSchema,
  type HttpActionBuilder,
  type MutationBuilder,
  type MutationCtx as GenericMutationCtx,
  type QueryBuilder,
  type QueryCtx as GenericQueryCtx,
} from "@freecorps/ember-server";
import type schema from "../schema.ts";

export type DataModel = DataModelFromSchema<typeof schema>;
export type QueryCtx = GenericQueryCtx<DataModel>;
export type MutationCtx = GenericMutationCtx<DataModel>;
export type ActionCtx = GenericActionCtx<DataModel>;
export const query = queryGeneric as QueryBuilder<DataModel, "public">;
export const mutation = mutationGeneric as MutationBuilder<DataModel, "public">;
export const internalMutation = internalMutationGeneric as MutationBuilder<DataModel, "internal">;
export const action = actionGeneric as unknown as ActionBuilder<"public", DataModel>;
export const httpAction = httpActionGeneric as unknown as HttpActionBuilder<DataModel>;
export const internalAction = internalActionGeneric as unknown as ActionBuilder<"internal", DataModel>;
