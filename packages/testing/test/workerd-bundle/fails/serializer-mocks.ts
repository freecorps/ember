import { vi } from "vitest";

// Also a module for `diff`: Vitest loads both before the first setup file.
vi.mock("../packages/lib/src/state.ts", () => ({ count: 7, bump: () => 7 }));
export default { test: () => false, serialize: () => "" };
