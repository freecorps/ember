import { vi } from "vitest";

// Vitest loads this one itself, so the mock is as good as in any other suite.
vi.mock("../helper.ts", () => ({ mocked: true }));
