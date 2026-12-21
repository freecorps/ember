import { defineConfig } from "vitest/config";
import { sourceResolve } from "../../vitest.shared.mjs";

/**
 * Auth commands and Auth triggers' model check (#235, docs/design/auth-commands.md §14): pure state machines in Node,
 * no workerd (no workerd project includes `test/commands-model`). CI runs it in two jobs, `test (auth commands model
 * 1/2)` and `2/2`, split by file with `EMBER_COMMANDS_MODEL_PART`: part 1 is the two redirect files (the largest), part
 * 2 every other file, so a new file always lands in part 2. Without the variable it runs every file. Locally, run it
 * alone: it is a heavy suite.
 */
const REDIRECT = "test/commands-model/commands-redirect*.test.ts";
const part = process.env["EMBER_COMMANDS_MODEL_PART"];
if (part !== undefined && part !== "1" && part !== "2") throw new Error(`EMBER_COMMANDS_MODEL_PART must be 1 or 2, not ${part}`);

export default defineConfig({
  ...sourceResolve,
  test: {
    include: part === "1" ? [REDIRECT] : ["test/commands-model/*.test.ts"],
    exclude: part === "2" ? [REDIRECT, "**/node_modules/**"] : ["**/node_modules/**"],
    environment: "node",
    testTimeout: 300_000,
  },
});
