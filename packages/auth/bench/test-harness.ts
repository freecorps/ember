/**
 * What a `convexTest` costs on an app with a large schema: 250 tables with several indexes each, a third of them with a
 * search index, 120 modules, a component, and Better Auth with organizations. Each test has a user and an organization of its
 * own and closes nothing, as a suite that came from convex-test: `global:main`, one `org:` shard and the auth database.
 *
 * `bun run bench:test-harness`: the time of each test and the memory of the process after every 50 of them.
 * `HARNESS_TESTS` (default 200), `HARNESS_TABLES` (250). Plain Node, never part of `bun run check`. It asserts what the
 * tests read, never a time.
 */
import { anyApi, defineApp, defineComponent, defineSchema, defineShard, defineTable, mutationGeneric as mutation, queryGeneric as query, v } from "@freecorps/ember-server";
import { convexTest, type ConvexTestModules } from "@freecorps/ember-testing/convex-test";
import { organization } from "better-auth/plugins";
import { afterAll, expect, it } from "vitest";
import { defineAuth } from "../src/index.ts";
import { register } from "../src/test.ts";

const TESTS = Number(process.env.HARNESS_TESTS ?? 200);
const TABLES = Number(process.env.HARNESS_TABLES ?? 250);
const MODULES = 120;

const auth = defineAuth({
  emailAndPassword: { enabled: true },
  plugins: [organization()],
  ember: { replicate: { organization: { shard: "org" } } },
} as never);

const fieldsOf = (i: number) => ({
  title: v.string(),
  body: v.optional(v.string()),
  status: v.union(v.literal("open"), v.literal("done"), v.literal("archived")),
  owner: v.optional(v.string()),
  parent: v.optional(v.id(`t${Math.max(0, i - 1)}`)),
  amount: v.optional(v.number()),
  due: v.optional(v.number()),
  tags: v.optional(v.array(v.string())),
  meta: v.optional(v.object({ source: v.string(), score: v.number(), nested: v.optional(v.object({ a: v.string(), b: v.boolean() })) })),
});
const tableOf = (i: number) => {
  const t = defineTable(fieldsOf(i)).index("by_status", ["status"]).index("by_owner_status", ["owner", "status"]).index("by_due", ["due"]).index("by_parent", ["parent", "status", "due"]);
  return i % 3 ? t : t.searchIndex("search_title", { searchField: "title", filterFields: ["status"] });
};
const schema = defineSchema({
  shards: { org: defineShard({ key: v.string() }) },
  tables: Object.fromEntries(Array.from({ length: TABLES }, (_, i) => [`t${i}`, tableOf(i)])),
});

/** As a file of the app: functions, and the validators and constants that it exports beside them. */
const moduleOf = (m: number) => ({
  fields: fieldsOf(m),
  LABELS: Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`label_${i}`, { en: `Label ${i}`, order: i, colors: ["red", "blue"] }])),
  ...Object.fromEntries(
    Array.from({ length: 5 }, (_, f) => [
      [`list${f}`, query({ args: { status: v.optional(v.string()) }, handler: (ctx) => ctx.db.query(`t${m}`).collect() })],
      [`add${f}`, mutation({ args: { title: v.string() }, handler: (ctx, { title }) => ctx.db.insert(`t${m}`, { title, status: "open" }) })],
    ]).flat(),
  ),
});
const notes = defineComponent({
  name: "notes",
  schema: defineSchema({ tables: { notes: defineTable({ text: v.string() }).index("by_text", ["text"]) } }),
  functions: { lib: { add: mutation({ args: { text: v.string() }, handler: (ctx, { text }) => ctx.db.insert("notes", { text }) }) } },
});
const modules: ConvexTestModules = {
  "../ember/_generated/api.ts": {},
  "../ember/auth.config.ts": async () => ({ default: auth }),
  "../ember/ember.config.ts": async () => ({ default: defineApp().use(notes) }),
  ...Object.fromEntries(Array.from({ length: MODULES }, (_, m) => [`../ember/m${m}.ts`, ((loaded) => async () => loaded)(moduleOf(m))])),
};
const api = anyApi as never as Record<string, Record<string, never>>;

const times: number[] = [];
const memory: string[] = [];
const MB = (n: number) => Math.round(n / 2 ** 20);
const noteMemory = (n: number) => {
  const { rss, heapUsed, external } = process.memoryUsage();
  memory.push(`${n}: ${MB(rss)} MB (heap ${MB(heapUsed)}, external ${MB(external)})`);
};
noteMemory(0);

it.each(Array.from({ length: TESTS }, (_, i) => i))("test %i", async (i) => {
  const from = performance.now();
  const t = convexTest(schema, modules);
  const { adapter } = register(t);
  const now = Date.now();
  const user = await t.mutation(adapter.create, { input: { model: "user", data: { name: "Ana", email: `ana${i}@bench.test`, emailVerified: true, createdAt: now, updatedAt: now } } });
  const org = await t.mutation(adapter.create, { input: { model: "organization", data: { name: "Bench", slug: `bench-${i}`, createdAt: now } } });
  await t.mutation(adapter.create, { input: { model: "member", data: { organizationId: org._id, userId: user._id, role: "owner", createdAt: now } } });
  const shard = { shard: `org:${org._id}` };
  await t.mutation(api.m3!.add0!, { title: "one" } as never, shard as never);
  expect(await t.query(api.m3!.list0!, {} as never, shard as never)).toMatchObject([{ title: "one", status: "open" }]);
  await t.mutation(api.m4!.add0!, { title: "two" } as never);
  expect(await t.query(api.m4!.list0!, {} as never)).toHaveLength(1);
  times.push(performance.now() - from);
  if ((i + 1) % 50 === 0) noteMemory(i + 1);
});

afterAll(() => {
  const [first, ...rest] = times;
  const sorted = rest.sort((a, b) => a - b);
  const at = (p: number) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))]!.toFixed(1);
  console.log([`${TABLES} tables, ${times.length} tests`, `first ${first!.toFixed(0)} ms, then median ${at(0.5)} ms, p90 ${at(0.9)} ms, max ${at(1)} ms`, `memory after n tests: ${memory.join("; ")}`].join("\n"));
});
