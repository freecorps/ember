import { api } from "@functions/_generated/api";
import { isFull } from "@functions/lib/seats";
import { openGym } from "@helpers/gym";
import { ConvexError } from "convex/values";
import { expect, test } from "vitest";

test("the last seat goes to one member", async () => {
  const { t, as, classId, close } = await openGym({ seats: 1, members: ["Ana", "Bea"] });
  await as("Ana").mutation(api.classes.book, { classId });
  await expect(as("Bea").mutation(api.classes.book, { classId })).rejects.toThrow(ConvexError);
  expect(await t.query(api.classes.left, { classId })).toBe(0);
  expect(isFull(1, 1)).toBe(true);
  await close();
});
