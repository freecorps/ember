import { ConvexError } from "convex/values";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api, components, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { isFull } from "./lib/seats";
import { openGym } from "./test.setup";

type Gym = ReturnType<typeof openGym>;

const addClass = (t: Gym, name: string, seats: number): Promise<Id<"classes">> => t.run(async (ctx) => await ctx.db.insert("classes", { gym: "north", name, seats }));

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("booking", () => {
  test("takes a seat, and reminds the member through the pool", async () => {
    const t = openGym();
    const classId = await addClass(t, "Yoga", 2);
    const ana = t.withIdentity({ subject: "ana", name: "Ana" });
    const bookingId = await ana.mutation(api.classes.book, { classId });
    expect(await t.query(api.classes.left, { classId })).toBe(1);
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const reminders = await t.run(async (ctx) => await ctx.db.query("reminders").collect());
    expect(reminders).toMatchObject([{ bookingId, text: "See you at Yoga" }]);
  });

  test("is refused to nobody, for no class, and in a full one", async () => {
    const t = openGym();
    const classId = await addClass(t, "Spin", 1);
    await expect(t.mutation(api.classes.book, { classId })).rejects.toThrow(ConvexError);
    await t.withIdentity({ subject: "ana" }).mutation(api.classes.book, { classId });
    const late = t.withIdentity({ subject: "bea" }).mutation(api.classes.book, { classId });
    await expect(late).rejects.toMatchObject({ data: { code: "FULL", message: "Spin is full" } });
    await t.run(async (ctx) => await ctx.db.delete(classId));
    await expect(t.withIdentity({ subject: "bea" }).mutation(api.classes.book, { classId })).rejects.toMatchObject({ data: "NO_SUCH_CLASS" });
  });

  test("is limited for each member", async () => {
    const t = openGym();
    const classId = await addClass(t, "Open gym", 100);
    const ana = t.withIdentity({ subject: "ana" });
    for (let i = 0; i < 3; i++) await ana.mutation(api.classes.book, { classId });
    await expect(ana.mutation(api.classes.book, { classId })).rejects.toThrow();
    await t.withIdentity({ subject: "bea" }).mutation(api.classes.book, { classId });
    expect(await t.query(api.classes.left, { classId })).toBe(96);
  });

  test("is cancelled at its time", async () => {
    const t = openGym();
    const classId = await addClass(t, "Boxing", 5);
    const bookingId = await t.withIdentity({ subject: "ana" }).mutation(api.classes.book, { classId });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    await t.mutation(api.classes.cancelLater, { bookingId, delayMs: 60_000 });
    const pending = async () =>
      await t.run(async (ctx) => {
        const jobs = await ctx.db.system.query("_scheduled_functions").collect();
        return jobs.filter((j) => j.state.kind === "pending").map((j) => j.name);
      });
    expect(await pending()).toEqual(["classes:cancel"]);
    vi.advanceTimersByTime(59_000);
    await t.finishInProgressScheduledFunctions();
    expect(await t.query(api.classes.left, { classId })).toBe(4);
    vi.advanceTimersByTime(2_000);
    await t.finishInProgressScheduledFunctions();
    expect(await pending()).toEqual([]);
    expect(await t.query(api.classes.left, { classId })).toBe(5);
  });
});

test("functions written in the test await what they read, one after another", async () => {
  const t = openGym();
  const ids = [await addClass(t, "Yoga", 2), await addClass(t, "Spin", 1)];
  const total = await t.mutation(async (ctx) => {
    let sum = 0;
    for (const id of ids) {
      const c = await ctx.db.get(id);
      await ctx.db.patch(id, { seats: c!.seats + 1 });
      sum += c!.seats;
    }
    return sum;
  });
  expect(total).toBe(3);
  const after = await t.query(async (ctx) => {
    const [first, second] = await Promise.all(ids.map((id) => ctx.db.get(id)));
    return [first?.seats, second?.seats];
  });
  expect(after).toEqual([3, 2]);
  await expect(
    t.run(async (ctx) => {
      for await (const c of ctx.db.query("classes")) await ctx.db.delete(c._id);
      throw new Error("not today");
    }),
  ).rejects.toThrow("not today");
  expect(await t.query(api.classes.list, { gym: "north" })).toHaveLength(2);
  expect(await t.action(api.classes.names, { gym: "north" })).toEqual(["Yoga", "Spin"]);
  expect(await (await t.fetch("/classes?gym=north")).json()).toEqual(["Yoga", "Spin"]);
});

test("a photo of the class is in storage", async () => {
  const t = openGym();
  const classId = await addClass(t, "Yoga", 2);
  const photo = await t.run(async (ctx) => {
    const id = await ctx.storage.store(new Blob(["a photo"], { type: "image/png" }));
    await ctx.db.patch(classId, { photo: id });
    return id;
  });
  const file = await t.run(async (ctx) => await ctx.db.system.get(photo));
  expect(file).toMatchObject({ size: 7, contentType: "image/png" });
  expect(await t.run(async (ctx) => await (await ctx.storage.get(photo))!.text())).toBe("a photo");
});

test("the migration gives old bookings a code", async () => {
  const t = openGym();
  const classId = await addClass(t, "Yoga", 5);
  await t.run(async (ctx) => {
    await ctx.db.insert("bookings", { classId, userId: "ana" });
    await ctx.db.insert("bookings", { classId, userId: "bea", code: "OLD" });
  });
  await t.mutation(internal.migrations.run, {});
  await t.finishAllScheduledFunctions(vi.runAllTimers);
  expect(await t.run(async (ctx) => (await ctx.db.query("bookings").collect()).map((b) => b.code))).toEqual(["B-ana", "OLD"]);
  const status = await t.query(components.migrations.lib.getStatus, {});
  expect(status).toMatchObject([{ name: "migrations:addCodes", isDone: true }]);
});

test("the coach has a thread for each question", async () => {
  const t = openGym();
  const threadId = await t.mutation(api.coach.ask, { text: "How often should I train?" });
  expect(await t.query(api.coach.messages, { threadId })).toEqual(["How often should I train?"]);
});

test("a full class", () => {
  expect([isFull(2, 1), isFull(2, 2)]).toEqual([false, true]);
});
