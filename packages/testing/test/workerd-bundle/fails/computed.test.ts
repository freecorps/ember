import { test } from "vitest";
import { ran } from "../packages/lib/src/log.ts";

test("imports what the build does not have", async () => {
  ran.push("test");
  const name = "only-other";
  await import(new URL(`../packages/lib/src/${name}.ts`, (import.meta as unknown as { url: string }).url).href);
});
