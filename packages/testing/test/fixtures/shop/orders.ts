import { actionGeneric as action, AppError, internalActionGeneric as internalAction, mutationGeneric as mutation, queryGeneric as query, unsafeRef, v } from "@freecorps/ember-server";
import { env, quote } from "./prices.ts";

const ROW = { name: "tea", closedAt: undefined, lines: [{ kg: 1, note: undefined }] };
const REFUSED = { code: "FORBIDDEN", message: "Not yours", seen: 2 };
const refuse = (data: unknown): never => {
  throw new AppError("Forbidden", "Not yours", data);
};

export const add = mutation({ args: { kg: v.number() }, handler: (ctx, { kg }) => ctx.db.insert("orders", { price: quote(kg) }) });
export const prices = query({ handler: (ctx) => ctx.db.query("orders").collect().map((o) => o.price) });
export const region = action({ handler: async () => ({ isLocal: !env.REGION_URL || env.REGION_URL.includes("localhost"), read: env.REGION_URL ?? null }) });
export const secret = internalAction({ args: { a: v.number() }, handler: async (_ctx, { a }) => a + 1 });

export const rowOf = query({ handler: () => ROW });
export const writeRow = mutation({ handler: () => ROW });
export const actRow = action({ handler: async () => ROW });
/** Which of the answers that an action gets have the key. */
export const keys = action({ handler: async (ctx) => {
  const rows = [
    await ctx.runQuery(unsafeRef<"query">("orders:rowOf"), {}),
    await ctx.runMutation(unsafeRef<"mutation">("orders:writeRow"), {}),
    await ctx.runAction(unsafeRef<"action">("orders:actRow"), {}),
  ] as object[];
  return rows.map((r) => "closedAt" in r);
} });

export const refuseQuery = query({ handler: () => refuse(REFUSED) });
export const refuseMutation = mutation({ handler: () => refuse(REFUSED) });
export const refuseAction = action({ handler: async () => refuse(REFUSED) });
export const refuseText = mutation({ handler: () => refuse("closed on Sundays") });
export const caught = action({ handler: async (ctx) => ctx.runMutation(unsafeRef<"mutation">("orders:refuseMutation"), {}).catch((e: Error) => e.message) });

export const picture = mutation({ args: { file: v.file() }, handler: (ctx, { file }) => ctx.storage.getUrl(file) });
export const pictureOf = action({ args: { file: v.file() }, handler: async (ctx, { file }) => ctx.storage.getUrl(file) });
export const upload = mutation({ handler: (ctx) => ctx.storage.generateUploadUrl({ contentType: "text/plain" }) });
export const save = action({ args: { text: v.string() }, handler: async (ctx, { text }) => ctx.storage.store(new Blob([text], { type: "text/plain" })) });
