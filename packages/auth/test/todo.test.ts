import { describe, expect, it } from "vitest";
import { defineAuth, resolveAuthConfig, todo } from "../src/index.ts";

// What the CLI makes of it (the types, the deploy's refusal, the built Worker): packages/cli/test/auth-todo.test.ts.
describe("todo(): an option still missing", () => {
  it("throws in workerd, naming the option, in both forms of defineAuth", () => {
    const message = "TODO(ember): ember/auth.config.ts is missing the plugin vault() (auth.ts:20): port it (see the migration report)";
    expect(() => defineAuth({ plugins: [todo("the plugin vault() (auth.ts:20)", "plugin")] })).toThrow(message);
    const factory = defineAuth(() => ({ plugins: [todo("the plugin vault() (auth.ts:20)", "plugin")] }));
    expect(() => resolveAuthConfig(factory, {})).toThrow(message);
  });
});
