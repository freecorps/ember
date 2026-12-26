// The other models of an organization in a `convexTest` whose Better Auth is registered (#242): invitations, teams and their
// members reach the organization's shard and run its triggers, as members do (convex-test.test.ts), and a subscription, which has
// no copy, is what `ctx.authAdmin` reads. A gym.
import { stripe } from "@better-auth/stripe";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type ActionCtx, actionGeneric as action, anyApi, defineSchema, defineShard, defineTable, defineTriggers, internalMutationGeneric as internalMutation, type MutationCtx, queryGeneric as query, unsafeRef, v } from "@freecorps/ember-server";
import { convexTest, type ConvexTestModules } from "@freecorps/ember-testing/convex-test";
import { organization } from "better-auth/plugins";
import { defineAuth } from "../../src/index.ts";
import { register } from "../../src/test.ts";

const NOW = 1_800_000_000_000;
const MODELS = ["invitation", "team", "teamMember"] as const;
type Doc = Record<string, unknown>;

const authConfig = defineAuth({
  emailAndPassword: { enabled: true },
  // (Stripe is never asked: the test writes the rows.)
  plugins: [organization({ teams: { enabled: true } }), stripe({ stripeClient: {} as never, stripeWebhookSecret: "whsec_test", subscription: { enabled: true, plans: [{ name: "pro", priceId: "price_pro" }] } })],
  ember: { replicate: { organization: { shard: "gym" } } },
} as never);
const schema = defineSchema({
  shards: { gym: defineShard({ key: v.string() }) },
  tables: { log: defineTable({ what: v.string() }) },
});
const log = (ctx: MutationCtx, what: string) => void ctx.db.insert("log", { what });
/** What a trigger says of a row, and the job that it schedules says again. */
const says = (model: string, d: Doc) => `${model} ${String(d.status ?? d.name ?? d.userId)}`;
const triggers = defineTriggers(
  Object.fromEntries(
    MODELS.map((model) => [
      `auth:${model}`,
      (ctx: MutationCtx, { operation, newDoc, oldDoc }: { operation: string; newDoc: Doc | null; oldDoc: Doc | null }) => {
        const what = `${operation}: ${[oldDoc, newDoc].flatMap((d) => (d ? [says(model, d)] : [])).join(" -> ")}`;
        log(ctx, what);
        ctx.scheduler.runAfter(1000, unsafeRef<"mutation">("gym:note"), { what });
      },
    ]),
  ) as never,
);
const gym = {
  log: query({ handler: (ctx) => ctx.db.query("log").collect().map((r) => r.what) }),
  rows: query({ args: { model: v.string() }, handler: (ctx, { model }) => ctx.db.query(`auth:${model}` as never).collect() }),
  note: internalMutation({ args: { what: v.string() }, handler: (ctx, { what }) => log(ctx, `later, ${what}`) }),
  plans: action({
    args: { referenceId: v.string() },
    handler: async (ctx: ActionCtx, { referenceId }) => (await ctx.authAdmin.subscription!.findMany([{ field: "referenceId", value: referenceId }])).map((s) => [s.plan, s.status, s.seats]),
  }),
};
const api = anyApi as never as { gym: { [K in keyof typeof gym]: never } };
const modules: ConvexTestModules = { "../ember/_generated/api.ts": {}, "../ember/gym.ts": gym, "../ember/auth.config.ts": { default: authConfig }, "../ember/triggers.ts": { default: triggers } };

const open: Array<{ close(): void }> = [];
/** Two gyms; Ana is in the first. */
async function start(authShards: number) {
  vi.useFakeTimers({ now: NOW });
  const t = convexTest(schema, modules, { authShards });
  open.push(t);
  const { adapter } = register(t);
  const create = async (model: string, data: Doc) => (await t.mutation(adapter.create, { input: { model, data } }))._id;
  const by = (id: string) => [{ field: "_id", value: id }];
  const at = (id: string) => ({ shard: `gym:${id}` }) as never;
  const iron = await create("organization", { name: "Iron", slug: "iron", createdAt: NOW });
  const steel = await create("organization", { name: "Steel", slug: "steel", createdAt: NOW });
  const ana = await create("user", { name: "Ana", email: "ana@gym.test", emailVerified: true, createdAt: NOW, updatedAt: NOW });
  await create("member", { organizationId: iron, userId: ana, role: "owner", createdAt: NOW });
  return {
    t,
    iron,
    steel,
    ana,
    create,
    update: (model: string, id: string, update: Doc) => t.mutation(adapter.updateOne, { input: { model, where: by(id), update } }),
    remove: (model: string, id: string) => t.mutation(adapter.deleteOne, { input: { model, where: by(id) } }),
    rows: (model: string, id: string): Promise<Doc[]> => t.query(api.gym.rows, { model } as never, at(id)),
    log: (id: string): Promise<string[]> => t.query(api.gym.log, {} as never, at(id)),
    /** The subscriptions of `of`, asked from the shard of the gym `id`. */
    plans: (id: string, of = id): Promise<unknown[]> => t.action(api.gym.plans, { referenceId: of } as never, at(id)),
  };
}
afterEach(() => {
  vi.useRealTimers();
  for (const t of open.splice(0)) t.close();
});

describe.each([1, 4])("%i Auth shards", (authShards) => {
  it("an invitation, a team and its member: the organization's shard has them, and its triggers run with each write, and what they schedule after it", async () => {
    const { t, iron, steel, ana, create, update, remove, rows, log } = await start(authShards);
    const invitation = await create("invitation", { organizationId: iron, email: "bia@gym.test", role: "member", status: "pending", expiresAt: NOW + 1e6, createdAt: NOW, inviterId: ana });
    const team = await create("team", { name: "Morning", organizationId: iron, memberCount: 0, createdAt: NOW });
    const seat = await create("teamMember", { teamId: team, userId: ana, createdAt: NOW });
    const inserted = ["insert: invitation pending", "insert: team Morning", `insert: teamMember ${ana}`];
    expect(await log(iron)).toEqual(inserted);
    expect(await rows("invitation", iron)).toMatchObject([{ id: invitation, organizationId: iron, email: "bia@gym.test", status: "pending" }]);
    expect(await rows("team", iron)).toMatchObject([{ id: team, organizationId: iron, name: "Morning" }]);
    expect(await rows("teamMember", iron)).toMatchObject([{ id: seat, teamId: team, userId: ana }]);

    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect((await log(iron)).slice(3)).toEqual(inserted.map((x) => `later, ${x}`));

    await update("invitation", invitation, { status: "accepted" });
    await update("team", team, { name: "Evening" });
    const later = NOW + 5000;
    await update("teamMember", seat, { createdAt: later });
    const updated = ["update: invitation pending -> invitation accepted", "update: team Morning -> team Evening", `update: teamMember ${ana} -> teamMember ${ana}`];
    expect((await log(iron)).slice(6)).toEqual(updated);
    expect([await rows("invitation", iron), await rows("team", iron), await rows("teamMember", iron)]).toMatchObject([[{ status: "accepted" }], [{ name: "Evening" }], [{ createdAt: later }]]);

    await remove("teamMember", seat);
    await remove("team", team);
    await remove("invitation", invitation);
    const deleted = [`delete: teamMember ${ana}`, "delete: team Evening", "delete: invitation accepted"];
    expect((await log(iron)).slice(9)).toEqual(deleted);
    for (const model of MODELS) expect(await rows(model, iron)).toEqual([]);

    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect((await log(iron)).slice(12)).toEqual([...updated, ...deleted].map((x) => `later, ${x}`));
    // The other gym was told nothing.
    expect(await log(steel)).toEqual([]);
  });

  it("a subscription: ctx.authAdmin reads it, for its own organization alone", async () => {
    const { iron, steel, create, update, remove, plans } = await start(authShards);
    const pro = await create("subscription", { plan: "pro", referenceId: iron, status: "active", seats: 5 });
    await create("subscription", { plan: "basic", referenceId: steel, status: "trialing" });
    expect(await plans(iron)).toEqual([["pro", "active", 5]]);
    expect(await plans(steel)).toEqual([["basic", "trialing", null]]);
    expect(await plans(steel, iron)).toEqual([]);
    await update("subscription", pro, { status: "canceled" });
    expect(await plans(iron)).toEqual([["pro", "canceled", 5]]);
    await remove("subscription", pro);
    expect(await plans(iron)).toEqual([]);
  });
});
