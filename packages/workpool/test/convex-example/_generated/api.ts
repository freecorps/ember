import { anyApi, componentsOf, type ApiFromModules, type FilterApi, type FunctionReference } from "@freecorps/ember-server";
import app from "../ember.config.ts";
import type * as errorData from "../errorData.ts";
import type * as example from "../example.ts";

/** This repository's `exactOptionalPropertyTypes`, off as in the example's tsconfig: an optional argument may be `undefined`. */
type Loose<T> =
  T extends FunctionReference<infer Type, infer Vis, infer Args, infer Ret, infer Errs, infer Shard>
    ? FunctionReference<Type, Vis, { [K in keyof Args]: {} extends Pick<Args, K> ? Args[K] | undefined : Args[K] }, Ret, Errs, Shard>
    : { [K in keyof T]: Loose<T[K]> };
type Api = Loose<ApiFromModules<{ example: typeof example; errorData: typeof errorData }>>;
export const api = anyApi as unknown as FilterApi<Api, "public">;
export const internal = anyApi as unknown as FilterApi<Api, "internal">;
export const components = componentsOf(app);
