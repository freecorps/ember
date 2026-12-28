import { test, vi } from "vitest";
import { count } from "../packages/lib/src/index.ts";

vi.mock("../packages/lib/src/state.ts", () => ({ count: 7 }));
test("never runs", () => void count);
