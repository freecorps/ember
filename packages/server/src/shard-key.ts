// Where a row of a `.shard(kind, field)` table may be (#214, docs/design/shard-key.md): in the shard `<kind>:<key>` whose
// key its field holds, and in no other. The one rule, for the engine's writes, the shard's import and the CLI's check of a
// snapshot. What builds on it (keys without the shard field, groups that are never split) needs it to hold for every row.

import { EmberError } from "./errors.ts";
import { fieldOf } from "./layout.ts";
import type { TableManifest } from "./schema.ts";

/**
 * Why a document of `table` with `fields` may not be written in `shard`, or undefined when it may: also for a table without
 * `.shard()`, and for a shard without a name (a test's engine). The key is compared as `checkShard` compares a function's.
 *
 * `before`: the stored document of a patch or a replace. One that was misplaced before the rule was enforced keeps its
 * value: it can be changed, repaired and deleted. No write makes a new one.
 */
export function misplaced(
  table: string,
  t: Pick<TableManifest, "shard">,
  fields: Record<string, unknown>,
  shard: string | null | undefined,
  before?: Record<string, unknown>,
): { message: string; data: { table: string; field: string; expected: string; shard: string } } | undefined {
  const s = t.shard;
  if (!s || !shard) return undefined;
  const value = String(fieldOf(fields, s.field));
  const expected = `${s.name}:${value}`;
  if (expected === shard || (before && String(fieldOf(before, s.field)) === value)) return undefined;
  const data = { table, field: s.field, expected, shard };
  if (!shard.startsWith(`${s.name}:`)) {
    return { message: `${table} is in "${s.name}" shards (.shard("${s.name}", "${s.field}")), and this is ${shard}: declare \`shard\` on the function that writes it, or take .shard() off the table`, data };
  }
  return { message: `${table}.${s.field} is ${JSON.stringify(value)}, which belongs in ${expected}, not in ${shard}`, data };
}

/** Throws `WrongShard` for what `misplaced` refuses. */
export function checkPlace(...args: Parameters<typeof misplaced>): void {
  const no = misplaced(...args);
  if (no) throw new EmberError("WrongShard", no.message, no.data);
}
