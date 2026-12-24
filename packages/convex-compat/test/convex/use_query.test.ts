// Convex's own tests of `src/react/use_query.test.ts` (get-convex/convex-js at npm/1.28.0; Convex, Inc., Apache License 2.0, ./LICENSE), over
// `@freecorps/ember-convex-compat`. What changed: the imports, and the api, which `_generated/api`
// types on Ember.
import { describe, test } from "vitest";
import type { useQuery as useQueryReal } from "../../src/react.ts";
import { anyApi, type FunctionReference } from "../../src/server.ts";

// Intentional noop, we're just testing types.
const useQuery = (() => {}) as unknown as typeof useQueryReal;

type API = {
  module: {
    noArgs: FunctionReference<"query", "public", Record<string, never>, string>;
    args: FunctionReference<"query", "public", { _arg: string }, string>;
  };
};
const api = anyApi as unknown as API;

// Test the existing behavior of useQuery types.
// The change to consider is adding an options object.
// These rely on OptionalRestArgs / OptionalRestArgsOrSkip
// see https://github.com/get-convex/convex/pull/13978
describe("useQuery types", () => {
  test("Queries with arguments", () => {
    useQuery(api.module.args, { _arg: "asdf" });

    // @ts-expect-error extra args is an error
    useQuery(api.module.args, { _arg: "asdf", arg2: 123 });

    // @ts-expect-error wrong arg type is an error
    useQuery(api.module.args, { _arg: 1 });

    // @ts-expect-error eliding args object is an error
    useQuery(api.module.args);
  });

  test("Queries without arguments", () => {
    // empty args are allowed
    useQuery(api.module.noArgs, {});

    // eliding args object is allowed
    useQuery(api.module.noArgs);

    // @ts-expect-error adding args is not allowed
    useQuery(api.module.noArgs, { _arg: 1 });
  });
});
