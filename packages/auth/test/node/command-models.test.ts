/** The models a command may write (#235, `commands.ts`) are exactly those `ctx.authCommands` names: the list is a local copy. */
import type { AuthCommandModelName } from "@freecorps/ember-server";
import { expect, expectTypeOf, it } from "vitest";
import { COMMAND_MODELS } from "../../src/commands.ts";

it("COMMAND_MODELS is AuthCommandModelName, no more and no less (checked by the typecheck), each once", () => {
  expectTypeOf<(typeof COMMAND_MODELS)[number]>().toEqualTypeOf<AuthCommandModelName>();
  expect(new Set(COMMAND_MODELS).size).toBe(COMMAND_MODELS.length);
});
