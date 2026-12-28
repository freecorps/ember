import { test, vi } from "vitest";

// Vitest runs no `afterAll` of a file that has nothing to run.
vi.mock("../packages/lib/src/state.ts", () => ({ count: 7 }));
test.skip("never runs", () => {});
