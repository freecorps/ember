// #225. Only the guard can classify a refusal. Never inspect a handler's
// error code, message or data to decide whether a coordinator is needed.
export type RangeRefusal =
  | { code: "SplitSql"; operation: "ctx.db.sql" | "ctx.sql.exec" | "ctx.sql.transaction" }
  | { code: "RangeCoordinatorRequired"; operation: "nonlocal id" | "scan" | "aggregate" };

const refusals = new WeakMap<Error, RangeRefusal>();

export function refuseRange(error: Error, refusal: RangeRefusal): never {
  refusals.set(error, Object.freeze(refusal));
  throw error;
}

/** @internal Read only after the guarded operation has unwound. */
export function rangeRefusal(error: unknown): RangeRefusal | undefined {
  return error instanceof Error ? refusals.get(error) : undefined;
}
