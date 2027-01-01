// The host supplies the id and independently inspects the committed token after losing one patch.
import { defineSchema, defineShard, defineTable, mutationGeneric, v, type GenericId, type SqlDriver } from "@freecorps/ember-server";
import { rootRangeEngine } from "../../../packages/server/src/range-storage.ts";

const schema = defineSchema({ shards: { org: defineShard({ key: v.string() }) },
  tables: { roots: defineTable({ org: v.string(), n: v.number() }, { idPrefix: "root" }).shard("org", "org") } });

export function writeRoot(driver: SqlDriver, time: number, key: string, n: number) {
  const engine = rootRangeEngine({ schema, driver, now: () => time }, "org:a", n === 1 ? "create" : "open");
  const id = key as GenericId<"roots">;
  engine.runMutation(mutationGeneric({ handler: ctx => {
    if (n === 1) ctx.db.insert("roots", { org: "a", n }, { id });
    else ctx.db.patch(id, { n });
  } }), {});
}

const grouped = defineSchema({ shards: { org: defineShard({ key: v.string() }) }, tables: {
  roots: defineTable({ org: v.string() }, { idPrefix: "root" }).shard("org", "org"),
  items: defineTable({ org: v.string(), root: v.id("roots") }, { idPrefix: "item" }).shard("org", "org").within("roots", "root"),
  parts: defineTable({ org: v.string(), item: v.id("items") }).shard("org", "org").within("items", "item"),
} });

export function writeGroup(driver: SqlDriver, time: number, ids: [string, string, string], step: "create" | "attach" | "delete") {
  const engine = rootRangeEngine({ schema: grouped, driver, now: () => time, random: () => 0.5 }, "org:a", step === "create" ? "create" : "open");
  const [a, b, item] = ids as [GenericId<"roots">, GenericId<"roots">, GenericId<"items">];
  engine.runMutation(mutationGeneric({ handler: ({ db }) => {
    if (step === "attach") return db.patch(item, { root: b });
    if (step === "delete") return db.delete(item);
    db.insert("roots", { org: "a" }, { id: a });
    db.insert("roots", { org: "a" }, { id: b });
    db.insert("items", { org: "a", root: a }, { id: item });
    db.insert("parts", { org: "a", item });
    db.delete(a);
  } }), {});
}
