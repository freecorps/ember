import { test, vi } from "vitest";
import "../packages/lib/src/state.ts";

test("swallows the refusal", async () => {
  vi.doMock("../packages/lib/src/state.ts", () => ({ count: 7 }));
  await import("../packages/lib/src/index.ts").catch(() => {});
  await import("../packages/lib/src/index.ts");
});
