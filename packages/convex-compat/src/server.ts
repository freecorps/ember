// What a client imports from `convex/server` (1.52.0): the types of its calls, and references by name. A backend's own
// imports are `ember migrate convex`'s work (@freecorps/ember-server).
import { anyApi as emberApi, makeFunctionReference as makeEmberReference } from "@freecorps/ember-client";
import type { Any, FunctionReference, FunctionType } from "./types.ts";

export { getFunctionName } from "@freecorps/ember-client";
export type { ArgsAndOptions, FunctionArgs, FunctionReference, FunctionReturnType, FunctionType, FunctionVisibility, OptionalRestArgs, PaginationOptions, PaginationResult } from "./types.ts";

type AnyModule = { [key: string]: AnyModule } & FunctionReference<Any, Any>;
/** Any path is a reference, with arguments and a result of any type. */
export type AnyApi = Record<string, Record<string, AnyModule>>;
export const anyApi = emberApi as unknown as AnyApi;

/** The reference of `"module:export"`. It says nothing of a shard: the function runs in the client's default one. */
export const makeFunctionReference = makeEmberReference as <Type extends FunctionType, Args = Any, Return = Any>(name: string) => FunctionReference<Type, "public", Args, Return>;
