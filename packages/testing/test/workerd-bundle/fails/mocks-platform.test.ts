import { test, vi } from "vitest";
import { count } from "../packages/lib/src/index.ts";

vi.mock("cloudflare:workers", () => ({}));
test("never runs", () => void count);
