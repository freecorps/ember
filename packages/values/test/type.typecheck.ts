// `typeof validator.type` (#245): the type of the values, as Convex's validators have it, never `T | undefined` for one that
// is required. `Infer` says what it did. Checked by `tsc -b`.
import { type GenericValidator, type Infer, type PropertyValidators, v, type Validator, type VOptional, type VString } from "../src/index.ts";

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const assert = <T extends true>() => {};

const vLoan = v.object({ book: v.string(), days: v.number(), note: v.optional(v.string()), reader: v.nullable(v.object({ name: v.string() })) });
const vState = v.union(v.literal("out"), v.literal("back"));

type Loan = typeof vLoan.type;
assert<Equal<Loan, { book: string; days: number; reader: { name: string } | null; note?: string }>>();
assert<Equal<typeof vState.type, "out" | "back">>();
assert<Equal<Pick<typeof vLoan.type, "book">, { book: string }>>();
assert<Equal<(typeof vLoan.type)["days"], number>>();
assert<Equal<(typeof vLoan.fields.reader)["type"], { name: string } | null>>();
const all = v.array(vLoan);
assert<Equal<(typeof all.type)[number], Loan>>();
/** Nothing is possibly undefined. */
export const late = (loan: typeof vLoan.type, more: typeof all.type): number => loan.days + more.length;

// One that is optional may be `undefined`, as Convex's `v.optional(...)`; with a default there is always a value.
const vNote = v.optional(v.string());
assert<Equal<typeof vNote.type, string | undefined>>();
assert<Equal<(typeof vLoan.fields.note)["type"], string | undefined>>();
const vDays = v.number().default(7);
assert<Equal<typeof vDays.type, number>>();

// `Infer`: the value itself, also of an optional one, whose field is `note?: string` and not `string | undefined`.
assert<Equal<Infer<typeof vLoan>, Loan>>();
assert<Equal<Infer<typeof vNote>, string>>();
assert<Equal<Infer<VOptional<VString<"a">>>, "a">>();
assert<Equal<Infer<GenericValidator>, any>>();

/** A helper for any validator, as apps write it: what it gives has the type of the values. */
export function parse<V extends Validator<any, "required", any>>(validator: V, value: unknown): V["type"] {
  const r = validator.validate(value);
  if (!r.ok) throw new Error(r.message);
  return value as V["type"];
}
assert<Equal<ReturnType<typeof parse<typeof vState>>, "out" | "back">>();
export const fields = <F extends PropertyValidators>(of: F): F => of;
