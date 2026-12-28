import { vi } from "vitest";

vi.mock("../packages/lib/src/state.ts", () => ({ count: 7, bump: () => 7 }));
