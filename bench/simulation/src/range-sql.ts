// Run in the faultable runtime bundle. The host checks the persisted effects on its own disk.
import { answerCopy, createEngine, defineSchema, defineTable, mutationGeneric, v, type SqlDriver } from "@freecorps/ember-server";
import { RANGE_ENGINE } from "../../../packages/server/src/range-sql.ts";

const schema = defineSchema({ tables: { marks: defineTable({ n: v.number() }) } });

export function checkRangeSql(driver: SqlDriver, operation: string, mode: "direct" | "getter" | "batch") {
  const attempt = mutationGeneric({
    handler: (ctx) => {
      const sql = () => {
        try {
          if (operation === "ctx.db.sql") ctx.db.sql`SELECT n FROM marks`;
          else if (operation === "ctx.sql.exec") ctx.sql.exec("SELECT 1");
          else ctx.sql.transaction(() => {});
        } catch {
          // Try to commit anyway.
        }
        return 7;
      };
      // For this fixed stream the first attempt enters the branch and a replay would skip it.
      const enter = mode !== "batch" || ctx.random() > 0.73;
      ctx.db.insert("marks", { n: 1 });
      if (enter && mode !== "getter") sql();
      ctx.db.insert("marks", { n: 2 });
      return mode === "getter" ? { get n() { return sql(); } } : null;
    },
  });
  const good = mutationGeneric({ handler: () => null });
  const functions = { probe: { attempt, good } };
  const options = { schema, driver, functions, random: () => 0, [RANGE_ENGINE]: true as const };
  const engine = createEngine(options);
  engine.migrate();
  const item = { name: "probe:attempt", args: {}, ctx: { identity: null } };
  const items = mode === "batch" ? [item, { ...item, name: "probe:good" }] : [item];
  const results = engine.commitMutationBatch(items, (r) => r, { answer: (value) => answerCopy(value).value });
  if (mode === "batch" && !results[1]?.ok) throw new Error("SQL refusal lost a sibling");
  const result = results[0]!;
  if (result.ok) return null;
  const { code, data } = result.error;
  return { code, operation: data && typeof data === "object" && "operation" in data ? data.operation : undefined };
}
