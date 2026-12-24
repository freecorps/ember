// What `ember codegen` types for the schema, by hand.
import {
  mutationGeneric,
  queryGeneric,
  type ActionCtx as GenericActionCtx,
  type DataModelFromSchema,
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
