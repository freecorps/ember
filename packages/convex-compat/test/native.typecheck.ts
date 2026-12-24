// Which types are Ember's own and which are Convex's: an app can take the first from Ember's packages as they are.
// Checked by `tsgo -b`, never run.
import type * as Client from "@freecorps/ember-client";
import { useMutation, useQueries, useQuery } from "@freecorps/ember-react";
import type * as Values from "@freecorps/ember-values";
import type * as CompatServer from "../src/server.ts";
import * as compat from "../src/react.ts";
import { anyApi } from "../src/server.ts";
import type * as CompatValues from "../src/values.ts";

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
type Both<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
const is = <T extends true>(): T | void => {};

type Row = { _id: string; n: number };
type List = CompatServer.FunctionReference<"query", "public", { list: string }, Row[]>;
type Add = CompatServer.FunctionReference<"mutation", "public", { n: number }, null>;
declare const list: List;
declare const count: CompatServer.FunctionReference<"query", "public", Record<string, never>, number>;
declare const add: Add;
declare const none: CompatServer.FunctionReference<"mutation", "public", Record<string, never>, null>;
declare const optional: CompatServer.FunctionReference<"query", "public", { n?: number }, number>;
declare const wide: CompatServer.FunctionReference<"query">;
declare const wideWrite: CompatServer.FunctionReference<"mutation">;
declare const maybe: boolean;

is<Equal<CompatServer.FunctionArgs<List>, Client.FunctionArgs<List>>>();
is<Equal<CompatServer.FunctionReturnType<List>, Client.FunctionReturnType<List>>>();
is<Equal<CompatServer.FunctionType, Client.FunctionType>>();
is<Equal<CompatServer.PaginationOptions, Client.PaginationOptions>>();
is<Equal<CompatServer.PaginationResult<Row>, Client.PaginationResult<Row>>>();
is<Equal<CompatValues.GenericId<"a">, Values.GenericId<"a">>>();
is<Equal<CompatValues.Infer<CompatValues.VString>, Values.Infer<Values.VString>>>();
is<Equal<CompatValues.Validator<string>, Values.Validator<string>>>();

// `FunctionReference<"query">` is a public one on Convex, and any on Ember: the two are not one.
// @ts-expect-error not both ways
is<Both<CompatServer.FunctionReference<"query">, Client.FunctionReference<"query">>>();

export function Component() {
    const a = [useQuery(list, { list: "a" }), compat.useQuery(list, { list: "a" })] as const;
  is<Equal<(typeof a)[0], (typeof a)[1]>>();
  useQuery(list, "skip");
  useQuery(count);
  // @ts-expect-error the arguments are missing
  useQuery(list);
  // @ts-expect-error of the wrong type
  useQuery(list, { list: 1 });
  // As Convex's own examples call it: what is asked for depends on a state, and `{}` or `undefined` for no arguments.
  useQuery(list, maybe ? { list: "a" } : "skip");
  useQuery(count, maybe ? {} : "skip");
  useQuery(count, maybe ? undefined : "skip");
  useQuery(count, {});
  useQuery(optional, {});
  useQuery(optional);
  useQuery(anyApi.a!.b!, { x: 1 });
  useQuery(anyApi.a!.b!);
  useQuery(anyApi.a!.b!, maybe ? { x: 1 } : "skip");
  useQuery(wide, { x: 1 });
  useMutation(anyApi.a!.b!);
  const free = [useMutation(wideWrite), compat.useMutation(wideWrite)] as const;
  void free[0]({ x: 1 });
  void free[0]();
  void useMutation(none)();
  void useMutation(none)({});
  // Called, the result is the same. Handed on, its type is another one.
  // @ts-expect-error `withOptimisticUpdate` takes Ember's store
  const prop: compat.ReactMutation<Add> = useMutation(add);
  void prop;
  // What takes a mutation of the compat package takes Ember's.
  const send: (args: { n: number }) => Promise<null> = useMutation(add);
  void send;

  // Convex's answers are `any`, and Ember's are typed: code that reads one as it was does not compile.
  const both = [compat.useQueries({ rows: { query: list, args: { list: "a" } } }), useQueries({ rows: { query: list, args: { list: "a" } } })] as const;
  void both[0].rows.length;
  // @ts-expect-error `undefined`, or an error
  void both[1].rows.length;
}

export function useWrapped<Q extends CompatServer.FunctionReference<"query">>(q: Q, ...args: compat.OptionalRestArgsOrSkip<Q>) {
  // Over a type parameter, Ember's hook does not take Convex's arguments.
  // @ts-expect-error `OptionalRestArgsOrSkip` is Convex's
  useQuery(q, ...args);
  return compat.useQuery(q, ...args);
}
