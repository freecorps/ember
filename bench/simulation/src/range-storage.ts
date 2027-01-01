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
