// Where a row of a `.shard(kind, field)` table may be (#214, docs/design/shard-key.md): in the shard `<kind>:<key>` whose
// key its field holds, and in no other. The one rule, for the engine's writes, the shard's import and the CLI's check of a
// snapshot. What builds on it (keys without the shard field, groups that are never split) needs it to hold for every row.

import { EmberError } from "./errors.ts";
import { fieldOf } from "./layout.ts";
import type { TableManifest } from "./schema.ts";
import type { OwnKey } from "./storage.ts";

/**
 * Why a document of `table` with `fields` may not be written in `shard`, or undefined when it may: also for a table without
 * `.shard()`, and for a shard without a name (a test's engine). The key is compared as `checkShard` compares a function's.
 *
 * `before`: the stored document of a patch or a replace. One that was misplaced before the rule was enforced keeps its
 * value: it can be changed, repaired and deleted. No write makes a new one.
 *
 * `own`: the key that the table's index keys leave out (storage.ts). Every row holds that very string, and another value with the same text
 * is refused too.
 */
export function misplaced(
  table: string,
  t: Pick<TableManifest, "shard">,
  fields: Record<string, unknown>,
  shard: string | null | undefined,
  before?: Record<string, unknown>,
  own?: OwnKey,
): Misplaced | undefined {
  // Both are asked, for the schema may name another field than the one that the keys leave out. Where both refuse, the schema's says it better.
  const no = byRule(table, t, fields, shard, before);
  if (no || !own || fieldOf(fields, own.field) === own.value) return no;
  return { message: `${table}.${own.field} must be the string ${JSON.stringify(own.value)} in every row of this shard, whose index keys leave it out (docs/design/key-format-4.md §6)`, data: { table, field: own.field, expected: own.value, shard: shard ?? "" } };
}

type Misplaced = { message: string; data: { table: string; field: string; expected: string; shard: string } };

function byRule(table: string, t: Pick<TableManifest, "shard">, fields: Record<string, unknown>, shard: string | null | undefined, before?: Record<string, unknown>): Misplaced | undefined {
  const s = t.shard;
  if (!s || !shard) return undefined;
  const value = keyOf(fieldOf(fields, s.field));
  if (before && keyOf(fieldOf(before, s.field)) === value) return undefined;
  if (value === undefined) {
    return { message: `${table}.${s.field} holds no shard key (a string, a number, an int64 or a boolean): it says which "${s.name}" shard the row is in`, data: { table, field: s.field, expected: s.name, shard } };
  }
  const expected = `${s.name}:${value}`;
  if (expected === shard) return undefined;
  const data = { table, field: s.field, expected, shard };
  if (!shard.startsWith(`${s.name}:`)) {
    return { message: `${table} is in "${s.name}" shards (.shard("${s.name}", "${s.field}")), and this is ${shard}: declare \`shard\` on the function that writes it, or take .shard() off the table`, data };
  }
  return { message: `${table}.${s.field} is ${JSON.stringify(value)}, which belongs in ${expected}, not in ${shard}`, data };
}

/** A shard key as a shard's name has it. Undefined: `x` is none (absent or null without the schema's validation, an object), so not the shard "undefined". */
const keyOf = (x: unknown): string | undefined => (typeof x === "string" || typeof x === "number" || typeof x === "bigint" || typeof x === "boolean" ? String(x) : undefined);

/** Throws `WrongShard` for what `misplaced` refuses. */
export function checkPlace(...args: Parameters<typeof misplaced>): void {
  const no = misplaced(...args);
  if (no) throw new EmberError("WrongShard", no.message, no.data);
}
