// The README's import in an `emberTest`: the same as in workerd (test/workerd).
import { emberTest } from "@freecorps/ember-testing";
import { expect, it } from "vitest";
import { functions, schema } from "./app.ts";

it("an action imports a stored file in batches, and a limit refuses it before a row is written", async () => {
  using t = emberTest({ schema, modules: functions as never }) as any;
  const file = await t.action("files:put", { kind: "good" });
  await expect(t.action("imports:run", { file, limits: { rowsPerSheet: 1_199 } })).rejects.toMatchObject({ code: "XlsxTooLarge", data: { limit: "rowsPerSheet", max: 1_199, sheet: "Customers" } });
  expect((await t.query("imports:count", {})).count).toBe(0);
  expect(await t.action("imports:run", { file })).toBe(3);
  expect(await t.query("imports:count", {})).toEqual({ count: 1_200, first: [1, "Synthetic 0", "2025-12-09"], last: 1_200 });
  expect(await t.action("imports:run", { file: "none" })).toBe(null);
});
