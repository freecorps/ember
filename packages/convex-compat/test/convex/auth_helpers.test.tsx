// Convex's own tests of `src/react/auth_helpers.test.tsx` (get-convex/convex-js at npm/1.28.0; Convex, Inc., Apache License 2.0, ./LICENSE), over
// `@freecorps/ember-convex-compat`. What changed: the imports.
import { test } from "vitest";
import { Authenticated, AuthLoading, Unauthenticated } from "../../src/react.ts";

test("Helpers are valid children", () => {
  const _element = (
    <div>
      <Authenticated>Yay</Authenticated>
      <Unauthenticated>Nay</Unauthenticated>
      <AuthLoading>???</AuthLoading>
    </div>
  );
});

test("Helpers can take many children", () => {
  const _element = (
    <div>
      <Authenticated>
        <div>Yay</div>
        <div>Yay again</div>
      </Authenticated>
      <Unauthenticated>
        <div>Yay</div>
        <div>Yay again</div>
      </Unauthenticated>
      <AuthLoading>
        <div>Yay</div>
        <div>Yay again</div>
      </AuthLoading>
    </div>
  );
});
