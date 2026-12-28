import { test, vi } from "vitest";
import { count } from "../packages/lib/src/state.ts";

vi.mock<{ count: number; bump: () => number }>(import("../packages/lib/src/state.ts"), () => ({ count: 7, bump: () => 7 }));
test("never runs", () => void count);
