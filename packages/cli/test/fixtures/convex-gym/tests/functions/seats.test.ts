import { expect, test } from "vitest";
import { api } from "../../convex/_generated/api";
import { openGym } from "../helpers/gym";

test("a seat is taken by who books it", async () => {
  const { t, as, classId, close } = await openGym({ members: ["Ana"] });
  await as("Ana").mutation(api.classes.book, { classId });
  expect(await t.query(api.classes.left, { classId })).toBe(1);
  await close();
});
