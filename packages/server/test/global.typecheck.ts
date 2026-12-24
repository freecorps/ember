// Global indexes (docs/design/routing.md §3.1): `{ global: true }` names the index in the data model, and a lookup takes
// only such an index, with a value for every field in order. Checked by `tsc -b`.
import { defineSchema, defineTable, v, type DataModelFromSchema, type ActionCtx, type DirectoryReader, type GenericId, type GlobalIndexKey, type GlobalIndexName } from "../src/index.ts";

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const assert = <T extends true>() => {};

const schema = defineSchema({
  tables: {
    identities: defineTable({ provider: v.union(v.literal("google"), v.literal("github")), email: v.optional(v.string()), team: v.nullable(v.number()) })
      .index("by_provider_email", ["provider", "email"], { global: true })
      .index("by_team", ["team"], { global: true })
      .index("by_email", ["email"])
      .index("by_email_too", ["email"], { global: false }),
    notes: defineTable({ body: v.string() }).index("by_body", ["body"]),
  },
});
type DM = DataModelFromSchema<typeof schema>;

assert<Equal<GlobalIndexName<DM>, "identities.by_provider_email" | "identities.by_team">>();
assert<Equal<GlobalIndexKey<DM, "identities.by_provider_email">, readonly ["google" | "github", string]>>();
assert<Equal<GlobalIndexKey<DM, "identities.by_team">, readonly [number | null]>>();

export async function lookups(directory: DirectoryReader<DM>) {
  const page = await directory.lookup("identities.by_provider_email", ["google", "a@b.example"], { cursor: null });
  assert<Equal<(typeof page.claimants)[number]["ids"], GenericId<"identities">[]>>();
  // @ts-expect-error the index is not global
  await directory.lookup("identities.by_email", ["a@b.example"]);
  // @ts-expect-error a field is missing
  await directory.lookup("identities.by_provider_email", ["google"]);
  // @ts-expect-error not a value of the field
  await directory.lookup("identities.by_provider_email", ["gitlab", "a@b.example"]);
  // @ts-expect-error a missing field has no entry
  await directory.lookup("identities.by_provider_email", ["google", undefined]);
}

/** A helper that knows no schema takes any name and any values: the lookup checks both when it runs. */
export async function helper(ctx: ActionCtx, index: string) {
  const page = await ctx.directory.lookup(index, ["a@b.example", 1]);
  assert<Equal<(typeof page.claimants)[number]["shard"], string>>();
  await ctx.directory.lookup("mailboxes.by_address", ["a@b.example"]);
  // @ts-expect-error the key is a list of values
  await ctx.directory.lookup(index, "a@b.example");
}
