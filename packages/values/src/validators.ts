// `v.*` validators. Each is a frozen `{ kind, shape, isOptional }`, its parts (`fields`, `members`, `element`, ...: the
// introspection Convex's validators have) and a `validate` helper; the TypeScript type (`Infer<V>`) and the dotted
// field paths of objects are phantom type parameters.

import { literalValue, type Checks, type FieldShape, type LiteralValue, type Shape } from "./shape.ts";
import { validate, withDefaults, type ValidateOptions, type ValidationResult } from "./validate.ts";
import { fromJSONValue, toJSONValue } from "./json.ts";

export type Optionality = "required" | "optional";

/** A document id: a string at runtime (`<prefix>_<ulid>`), tagged with its table at the type level. */
export type GenericId<TableName extends string> = string & { readonly __tableName: TableName };
/** A file reference (metadata row id; bytes live in R2). */
export type FileId = string & { readonly __file: true };
/**
 * What a document holds in a `v.blob()` field: the id of a body of this shard and its size in bytes. Only the database
 * makes one; `__blob` exists in the type alone.
 */
export type BlobRef = { readonly id: string; readonly size: number; readonly __blob: true };
/** The content of a `v.blob()` in function arguments: text, or bytes. */
export type BlobContent = string | Uint8Array;
/** What a write takes for a `v.blob()` field: new content, or a reference this transaction has read. */
export type BlobInput = BlobContent | ArrayBuffer | BlobRef;

/** The Standard Schema v1 interface (https://standardschema.dev): `v.*` validators plug into form libraries as is. */
export interface StandardSchemaV1<T, I = T> {
  readonly "~standard": {
    readonly version: 1;
    readonly vendor: "ember";
    /** The value with its `.default()`s filled in, or the issues. */
    validate(value: unknown): { readonly value: T; readonly issues?: undefined } | { readonly issues: ReadonlyArray<{ readonly message: string; readonly path?: ReadonlyArray<PropertyKey> }> };
    /** Phantom: what callers pass (optional with a `.default()`) and what they get back. */
    readonly types?: { readonly input: I; readonly output: T };
  };
}

/** What every validator has, whatever its kind. */
interface ValidatorBase<T, Opt extends Optionality, FieldPaths extends string, D extends boolean> extends StandardSchemaV1<T, [D] extends [true] ? T | undefined : T> {
  readonly shape: Shape;
  /** `"optional"` for `v.optional(...)` and after `.default()`, else `"required"` (as in Convex: a string, not a boolean). */
  readonly isOptional: Opt;
  /** Validates a runtime value against this validator. */
  validate(value: unknown, options?: ValidateOptions): ValidationResult;
  /** Shown in the generated types (JSDoc of the field) and in JSON Schema / OpenAPI. */
  readonly description?: string;
  /** `.default(value)`: the value (JSON with tags) an absent argument takes. */
  readonly defaultValue?: unknown;
  /** A copy with a description. */
  describe(text: string): this;
  /**
   * For TypeScript alone, as in Convex: the type of the values (`typeof loan.type`), with `undefined` for an optional one.
   * Never there at runtime.
   */
  readonly type: [Opt, D] extends ["optional", false] ? T | undefined : T;
  /** Phantom: the type of the values, whether it is optional or not (`Infer`). */
  readonly __type?: T;
  /** Phantom: dotted paths into this value (objects only), for index field typing. */
  readonly fieldPaths?: FieldPaths;
  /** Phantom: has a default. */
  readonly __default?: D;
}

// One interface per kind, named and parameterised as Convex's (`VString<Type, IsOptional>`, `VArray<Type, Element,
// IsOptional>`, ...; `D`, Ember's own, is last), so code that introspects validators reads the same: `kind` tells them
// apart, and the parts of the composite ones are validators too. `.optional()` is what `v.optional()` returns and
// `.default(value)` what a function argument uses (the handler always gets a value; not allowed in table schemas).

/** `v.string()`: refinements chain (`v.string().min(1).max(200).email()`). */
export interface VString<T = string, Opt extends Optionality = "required", D extends boolean = false> extends ValidatorBase<T, Opt, never, D> {
  readonly kind: "string";
  optional(): VString<T, "optional", D>;
  default(value: T): VString<T, "optional", true>;
  /** At least `n` characters (code points). */
  min(n: number): this;
  /** At most `n` characters (code points). */
  max(n: number): this;
  /** Not empty (`min(1)`). */
  nonempty(): this;
  email(): this;
  /** An http(s) URL. */
  url(): this;
  uuid(): this;
  /** Matches the regular expression (its source and flags are kept: no closures). */
  regex(re: RegExp): this;
}
/** `v.number()` / `v.float64()`: `int()`, `min()`, `max()` (inclusive). Its `kind` is `"float64"`, as in Convex. */
export interface VFloat64<T = number, Opt extends Optionality = "required", D extends boolean = false> extends ValidatorBase<T, Opt, never, D> {
  readonly kind: "float64";
  optional(): VFloat64<T, "optional", D>;
  default(value: T): VFloat64<T, "optional", true>;
  int(): this;
  min(n: number): this;
  max(n: number): this;
  /** `> 0`. */
  positive(): this;
  /** `>= 0`. */
  nonnegative(): this;
}
/** `v.int64()`. */
export interface VInt64<T = bigint, Opt extends Optionality = "required", D extends boolean = false> extends ValidatorBase<T, Opt, never, D> {
  readonly kind: "int64";
  optional(): VInt64<T, "optional", D>;
  default(value: T): VInt64<T, "optional", true>;
}
/** `v.boolean()`. */
export interface VBoolean<T = boolean, Opt extends Optionality = "required", D extends boolean = false> extends ValidatorBase<T, Opt, never, D> {
  readonly kind: "boolean";
  optional(): VBoolean<T, "optional", D>;
  default(value: T): VBoolean<T, "optional", true>;
}
/** `v.null()`. */
export interface VNull<T = null, Opt extends Optionality = "required", D extends boolean = false> extends ValidatorBase<T, Opt, never, D> {
  readonly kind: "null";
  optional(): VNull<T, "optional", D>;
  default(value: T): VNull<T, "optional", true>;
}
/** `v.bytes()`. */
export interface VBytes<T = Uint8Array, Opt extends Optionality = "required", D extends boolean = false> extends ValidatorBase<T, Opt, never, D> {
  readonly kind: "bytes";
  optional(): VBytes<T, "optional", D>;
  default(value: T): VBytes<T, "optional", true>;
}
/** `v.any()` and `v.unsafeAny()`. */
export interface VAny<T = unknown, Opt extends Optionality = "required", D extends boolean = false> extends ValidatorBase<T, Opt, never, D> {
  readonly kind: "any";
  optional(): VAny<T, "optional", D>;
  default(value: T): VAny<T, "optional", true>;
}
/** `v.file()`: the one kind Convex does not have (a Convex storage id is `v.id("_storage")`, kind `"id"`). */
export interface VFile<T = FileId, Opt extends Optionality = "required", D extends boolean = false> extends ValidatorBase<T, Opt, never, D> {
  readonly kind: "file";
  optional(): VFile<T, "optional", D>;
  default(value: T): VFile<T, "optional", true>;
}
/**
 * `v.blob()`: a large body (HTML, a transcript, a JSON export) that is written as a string or bytes and read as a
 * reference `{ id, size }`. In `args` it is the content, in `returns` and in a document the reference.
 */
export interface VBlob<T = BlobRef, Opt extends Optionality = "required", D extends boolean = false> extends ValidatorBase<T, Opt, never, D> {
  readonly kind: "blob";
  optional(): VBlob<T, "optional", D>;
  default(value: BlobContent): VBlob<T, "optional", true>;
}
type TableNameOf<T> = T extends GenericId<infer TableName> ? TableName : string;
/** `v.id("table")`. */
export interface VId<T, Opt extends Optionality = "required", D extends boolean = false> extends ValidatorBase<T, Opt, never, D> {
  readonly kind: "id";
  readonly tableName: TableNameOf<T>;
  optional(): VId<T, "optional", D>;
  default(value: T): VId<T, "optional", true>;
}
/** `v.literal(value)`; `value` is the literal itself (a `bigint` for an int64 one). */
export interface VLiteral<T, Opt extends Optionality = "required", D extends boolean = false> extends ValidatorBase<T, Opt, never, D> {
  readonly kind: "literal";
  readonly value: T;
  optional(): VLiteral<T, "optional", D>;
  default(value: T): VLiteral<T, "optional", true>;
}
/** `v.array(element)`: `min()`, `max()` items. */
export interface VArray<T, Element extends GenericValidator = GenericValidator, Opt extends Optionality = "required", D extends boolean = false> extends ValidatorBase<T, Opt, never, D> {
  readonly kind: "array";
  readonly element: Element;
  optional(): VArray<T, Element, "optional", D>;
  default(value: T): VArray<T, Element, "optional", true>;
  min(n: number): this;
  max(n: number): this;
  nonempty(): this;
}
/** `v.record(value)`. `key` is always `v.string()`: an Ember record checks its values, and its keys are any strings. */
export interface VRecord<T, Key extends GenericValidator = VString, Value extends GenericValidator = GenericValidator, Opt extends Optionality = "required", FieldPaths extends string = never, D extends boolean = false>
  extends ValidatorBase<T, Opt, FieldPaths, D> {
  readonly kind: "record";
  readonly key: Key;
  readonly value: Value;
  optional(): VRecord<T, Key, Value, "optional", FieldPaths, D>;
  default(value: T): VRecord<T, Key, Value, "optional", FieldPaths, true>;
}
/** `v.object(fields)`: its `fields` and the composition helpers (each returns a new validator, as optional as this one). */
export interface VObject<T, F extends PropertyValidators, Opt extends Optionality = "required", FieldPaths extends string = ObjectFieldPaths<F>, D extends boolean = false> extends ValidatorBase<T, Opt, FieldPaths, D> {
  readonly kind: "object";
  readonly fields: F;
  optional(): VObject<T, F, "optional", FieldPaths, D>;
  default(value: T): VObject<T, F, "optional", FieldPaths, true>;
  /** Only the given fields. */
  pick<const K extends keyof F & string>(...keys: K[]): ObjectValidator<Expand<Pick<F, K>>, Opt>;
  /** Every field but the given ones. */
  omit<const K extends keyof F & string>(...keys: K[]): ObjectValidator<Expand<Omit<F, K>>, Opt>;
  /** Every field optional. */
  partial(): ObjectValidator<{ [K in keyof F]: VOptional<F[K]> }, Opt>;
  /** These fields added (or replaced). */
  extend<const G extends PropertyValidators>(fields: G): ObjectValidator<Expand<Omit<F, keyof G> & G>, Opt>;
}
/** `v.union(...members)`, and `v.nullable(x)`, which is `v.union(x, v.null())`. */
export interface VUnion<T, Members extends GenericValidator[], Opt extends Optionality = "required", FieldPaths extends string = NonNullable<Members[number]["fieldPaths"]>, D extends boolean = false>
  extends ValidatorBase<T, Opt, FieldPaths, D> {
  readonly kind: "union";
  readonly members: Members;
  optional(): VUnion<T, Members, "optional", FieldPaths, D>;
  default(value: T): VUnion<T, Members, "optional", FieldPaths, true>;
}
/** What `v.optional(inner)` returns: the same kind of validator, with the same parts. */
export type VOptional<V extends GenericValidator> = ReturnType<V["optional"]>;

/**
 * Any validator of a `T`: the union of the kinds, so `switch (validator.kind)` narrows to `members`, `fields`, ... as with
 * Convex's (`Validator<any, any, any>` takes every validator, with a `.default()` or not).
 */
export type Validator<T, Opt extends Optionality = "required", FieldPaths extends string = never, D extends boolean = boolean> =
  | VString<T, Opt, D>
  | VFloat64<T, Opt, D>
  | VInt64<T, Opt, D>
  | VBoolean<T, Opt, D>
  | VNull<T, Opt, D>
  | VBytes<T, Opt, D>
  | VAny<T, Opt, D>
  | VFile<T, Opt, D>
  | VBlob<T, Opt, D>
  | VId<T, Opt, D>
  | VLiteral<T, Opt, D>
  | VArray<T, Validator<any, Optionality, string, boolean>, Opt, D>
  | VRecord<T, Validator<any, Optionality, string, boolean>, Validator<any, Optionality, string, boolean>, Opt, FieldPaths, D>
  | VObject<T, Record<string, Validator<any, Optionality, string, boolean>>, Opt, FieldPaths, D>
  | VUnion<T, Validator<any, Optionality, string, boolean>[], Opt, FieldPaths, D>;

export type StringValidator<T extends string = string> = VString<T>;
export type NumberValidator = VFloat64;
export type ArrayValidator<T> = VArray<T[]>;
export type ObjectValidator<F extends PropertyValidators, Opt extends Optionality = "required"> = VObject<ObjectType<F>, F, Opt>;

export type GenericValidator = Validator<any, Optionality, any, boolean>;
export type Infer<V extends GenericValidator> = V extends { readonly __type?: infer T } ? T : never;
/** What callers pass for `V`: like `Infer`, but fields of (nested) `v.object`s with a `.default()` are optional. */
export type InferInput<V extends GenericValidator> = V extends { readonly kind: "object"; readonly fields: infer F extends PropertyValidators } ? ObjectInputType<F> : Infer<V>;
export type PropertyValidators = Record<string, GenericValidator>;

/** Whether a validator, or an object of them, has a `v.blob()` anywhere. (An untyped one is not looked into: it has no end.) */
export type HasBlob<V> = [GenericValidator] extends [V]
  ? false
  : V extends { readonly kind: infer K }
    ? K extends "blob"
      ? true
      : K extends "object"
        ? V extends { readonly fields: infer F }
          ? HasBlob<F>
          : false
        : K extends "array"
          ? V extends { readonly element: infer E }
            ? HasBlob<E>
            : false
          : K extends "record"
            ? V extends { readonly value: infer E }
              ? HasBlob<E>
              : false
            : K extends "union"
              ? V extends { readonly members: ReadonlyArray<infer M> }
                ? AnyBlob<M>
                : false
              : false
    : string extends keyof V
      ? false
      : true extends { [K in keyof V]: HasBlob<V[K]> }[keyof V]
        ? true
        : false;
type AnyBlob<M> = [GenericValidator] extends [M] ? false : true extends (M extends unknown ? HasBlob<M> : never) ? true : false;
/** `T` with `To` in the place of each reference of a `v.blob()`. */
export type MapBlobRefs<T, To> = 0 extends 1 & T
  ? T
  : T extends BlobRef
    ? To
    : T extends string | number | bigint | boolean | null | undefined | Uint8Array
      ? T
      : T extends object
        ? { [K in keyof T]: MapBlobRefs<T[K], To> }
        : T;
/** `T`, the value of the validators `V`, as function arguments have it: with content where a document has a reference. */
export type WithBlobContent<V, T> = HasBlob<V> extends true ? MapBlobRefs<T, BlobContent> : T;

export type Expand<T> = T extends object ? (T extends infer O ? { [K in keyof O]: O[K] } : never) : T;

/** Required in the value a handler sees: not optional, or optional with a default. */
type RequiredKeys<F extends PropertyValidators> = {
  [K in keyof F]: F[K]["isOptional"] extends "optional" ? (NonNullable<F[K]["__default"]> extends true ? K : never) : K;
}[keyof F];
type OptionalKeys<F extends PropertyValidators> = Exclude<keyof F, RequiredKeys<F>>;
/** Required for callers: not optional (a default makes it optional). */
type InputRequiredKeys<F extends PropertyValidators> = { [K in keyof F]: F[K]["isOptional"] extends "optional" ? never : K }[keyof F];

/** The value (what a handler gets: defaults filled in). */
export type ObjectType<F extends PropertyValidators> = Expand<
  { [K in RequiredKeys<F>]: Infer<F[K]> } & { [K in OptionalKeys<F>]?: Infer<F[K]> }
>;
/** What callers pass (fields with a default are optional). */
export type ObjectInputType<F extends PropertyValidators> = Expand<
  { [K in InputRequiredKeys<F>]: InferInput<F[K]> } & { [K in Exclude<keyof F, InputRequiredKeys<F>>]?: InferInput<F[K]> }
>;

/** "a" | "a.b" | ... for an object validator's fields (nested objects recurse, everything else is a leaf). */
export type ObjectFieldPaths<F extends PropertyValidators> = {
  [K in keyof F & string]: K | JoinPath<K, NonNullable<F[K]["fieldPaths"]>>;
}[keyof F & string];
type JoinPath<K extends string, P> = [P] extends [never] ? never : P extends string ? `${K}.${P}` : never;

type Meta = { description?: string | undefined; defaultValue?: unknown };
/** Standard Schema paths: `a.b[2]` → ["a", "b", 2]. */
const pathSegments = (path: string): PropertyKey[] =>
  path === "$" || path === ""
    ? []
    : path
        .split(/\.|\[(\d+)\]/)
        .filter(Boolean)
        .map((x) => (/^\d+$/.test(x) ? Number(x) : x));

/** The validators (or the value) inside a composite one, as `kind` names them. */
type Parts = Record<string, unknown>;

/** Refinements by kind: what `.min(x)` and `.max(x)` set, and those that take no argument. */
const REFINEMENTS: { [kind in Shape["kind"]]?: readonly [min: keyof Checks, max: keyof Checks, others: Record<string, Checks>] } = {
  string: ["minLength", "maxLength", { nonempty: { minLength: 1 }, email: { format: "email" }, url: { format: "url" }, uuid: { format: "uuid" } }],
  number: ["min", "max", { int: { int: true }, positive: { min: Number.MIN_VALUE }, nonnegative: { min: 0 } }],
  array: ["minItems", "maxItems", { nonempty: { minItems: 1 } }],
};

function make<V = GenericValidator>(shape: Shape, parts?: Parts, isOptional: Optionality = "required", meta: Meta = {}): V {
  const { kind } = shape;
  const check = (value: unknown, options?: ValidateOptions): ValidationResult =>
    isOptional === "optional" && value === undefined ? { ok: true as const } : validate(shape, value, options);
  const next = (opt: Optionality, more?: Meta) => make(shape, parts, opt, { ...meta, ...more });
  const self: Record<string, unknown> = {
    // Convex's name for a number.
    kind: kind === "number" ? "float64" : kind,
    ...parts,
    shape,
    isOptional,
    ...meta,
    validate: check,
    describe: (description: string) => next(isOptional, { description }),
    optional: () => next("optional"),
    default: (value: unknown) => {
      const r = validate(shape, value);
      if (!r.ok) throw new Error(`.default(): the default is invalid${r.path !== "$" ? ` at ${r.path}` : ""}: ${r.message}`);
      // Stored with its own nested defaults filled: omitting the field = passing the full default.
      return next("optional", { defaultValue: toJSONValue(withDefaults(shape, value)) });
    },
    "~standard": Object.freeze({
      version: 1,
      vendor: "ember",
      validate: (value: unknown) => {
        const filled = value === undefined && meta.defaultValue !== undefined ? fromJSONValue(meta.defaultValue) : withDefaults(shape, value);
        const r = check(filled);
        return r.ok ? { value: filled } : { issues: [{ message: r.message, path: pathSegments(r.path) }] };
      },
    }),
  };
  // Refinements of strings, numbers and arrays: each returns a new validator with one more check.
  const refinements = REFINEMENTS[kind];
  if (refinements) {
    const refine = (c: Checks) => make({ ...shape, checks: { ...(shape as { checks?: Checks }).checks, ...c } } as Shape, parts, isOptional, meta);
    const number = kind === "number";
    ["min", "max"].forEach((name, i) => {
      self[name] = (x: number) => {
        if (!Number.isFinite(x) || (!number && (x < 0 || !Number.isInteger(x)))) throw new Error(`.${name}(): expected a ${number ? "finite number" : "non-negative integer"}`);
        return refine({ [refinements[i] as keyof Checks]: x });
      };
    });
    for (const [name, checks] of Object.entries(refinements[2])) self[name] = () => refine(checks);
    if (kind === "string") {
      self.regex = (re: RegExp) => {
        if (!(re instanceof RegExp)) throw new Error(".regex(): expected a RegExp");
        if (re.sticky) throw new Error(".regex(): the sticky flag (y) is not supported (anchor the pattern with ^)");
        const flags = re.flags.replace(/[gd]/g, "");
        return refine({ pattern: re.source, ...(flags ? { flags } : {}) });
      };
    }
  }
  // `pick`/`omit`/`partial`/`extend`: a new object validator, as optional as this one (its description and default go).
  if (kind === "object") {
    const fields = parts!.fields as PropertyValidators;
    const pick = (keep: boolean) => (...keys: string[]) => {
      for (const k of keys) if (!(k in fields)) throw new Error(`v.object(): no field ${JSON.stringify(k)}`);
      return object(Object.fromEntries(Object.entries(fields).filter(([k]) => keys.includes(k) === keep)), isOptional);
    };
    self.pick = pick(true);
    self.omit = pick(false);
    self.partial = () => object(Object.fromEntries(Object.entries(fields).map(([k, f]) => [k, f.isOptional === "optional" ? f : f.optional()])), isOptional);
    self.extend = (more: PropertyValidators) => object({ ...fields, ...more }, isOptional);
  }
  return Object.freeze(self) as V;
}

const object = <V = GenericValidator>(fields: PropertyValidators, isOptional?: Optionality): V => make(objectShape(fields), { fields: Object.freeze({ ...fields }) }, isOptional);

/** The members of a union, and those of the unions in it; any other shape alone. */
const membersOf = (shape: Shape): Shape[] => (shape.kind === "union" ? shape.members.flatMap(membersOf) : [shape]);

const FIELD_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

function objectShape(fields: PropertyValidators): Shape {
  const out: Record<string, FieldShape> = {};
  for (const [k, f] of Object.entries(fields)) {
    if (!FIELD_NAME.test(k)) throw new Error(`Invalid field name ${JSON.stringify(k)}: use [A-Za-z_][A-Za-z0-9_]*`);
    if (!f?.shape) throw new Error(`Field ${k} is not a validator`);
    const field: FieldShape = { shape: f.shape, optional: f.isOptional === "optional" };
    if (f.defaultValue !== undefined) field.default = f.defaultValue;
    if (f.description !== undefined) field.description = f.description;
    out[k] = field;
  }
  return { kind: "object", fields: out };
}

export const v = {
  string: (): VString => make({ kind: "string" }),
  /** IEEE-754 double. Alias: `v.float64()`. */
  number: (): VFloat64 => make({ kind: "number" }),
  float64: (): VFloat64 => make({ kind: "number" }),
  /** 64-bit signed integer, a `bigint` at runtime. */
  int64: (): VInt64 => make({ kind: "int64" }),
  boolean: (): VBoolean => make({ kind: "boolean" }),
  null: (): VNull => make({ kind: "null" }),
  bytes: (): VBytes => make({ kind: "bytes" }),
  file: (): VFile => make({ kind: "file" }),
  /** A body too large for its row: written as a string or bytes, read as a reference (docs/design/blob-fields.md). */
  blob: (): VBlob => make({ kind: "blob" }),
  /** Any value (`unknown` in TypeScript: narrow it before use). `v.unsafeAny()` types it as `any`. */
  any: (): VAny => make({ kind: "any" }),
  /** Any value, typed `any` (no checking at all downstream). Prefer `v.any()`. */
  unsafeAny: (): VAny<any> => make({ kind: "any" }),
  id: <const TableName extends string>(table: TableName): VId<GenericId<TableName>> => make({ kind: "id", table }, { tableName: table }),
  literal: <const L extends LiteralValue>(value: L): VLiteral<L> => make({ kind: "literal", value: typeof value === "bigint" ? { $int64: value.toString() } : value }, { value }),
  array: <V extends GenericValidator>(item: V): VArray<Infer<V>[], V> => make({ kind: "array", item: item.shape }, { element: item }),
  record: <V extends GenericValidator>(value: V, ...more: never[]): VRecord<Record<string, Infer<V>>, VString, V> => {
    // Convex's `v.record(keys, values)` from untyped code would silently check the values with the keys' validator.
    if (more.length) throw new Error("v.record(keys, values): keys are strings, write v.record(values)");
    return make({ kind: "record", value: value.shape }, { key: v.string(), value });
  },
  object: <F extends PropertyValidators>(fields: F): ObjectValidator<F> => object(fields),
  union: <const Vs extends GenericValidator[]>(...members: Vs): VUnion<Infer<Vs[number]>, Vs> => {
    if (!members.length) throw new Error("v.union() needs at least one member");
    const kinds = members.flatMap((m) => membersOf(m.shape)).map((m) => m.kind);
    if (kinds.includes("blob") && kinds.some((k) => k !== "blob" && k !== "null")) {
      throw new Error("v.union(): a v.blob() goes with v.null() only (beside another type, nothing says whether a string or an object is a body)");
    }
    return make({ kind: "union", members: members.map((m) => m.shape) }, { members: Object.freeze([...members]) });
  },
  /** Optional field (keeps the inner validator's description and `.default()`). */
  optional: <V extends GenericValidator>(inner: V): VOptional<V> => inner.optional() as VOptional<V>,
  /** Shorthand for `v.union(inner, v.null())`. A default goes after it: `v.nullable(v.number()).default(null)`. */
  nullable: <V extends GenericValidator>(inner: V): VUnion<Infer<V> | null, [V, VNull]> => {
    if (inner.defaultValue !== undefined) throw new Error("v.nullable(): put .default() after v.nullable(...), not inside it");
    const union = v.union(inner, v.null());
    return inner.description === undefined ? union : union.describe(inner.description);
  },
};

/**
 * `args.paginationOpts` of a paginated query (what `usePaginatedQuery` sends): `{ numItems, cursor, endCursor? }`.
 * Built in a pure call, so a client bundle that does not use it leaves it out.
 */
export const paginationOptsValidator = /* @__PURE__ */ (() =>
  v.object({
    numItems: v.number(),
    cursor: v.nullable(v.string()),
    endCursor: v.optional(v.nullable(v.string())),
    maximumRowsRead: v.optional(v.number()),
    maximumBytesRead: v.optional(v.number()),
  }))();

/** What `.paginate()` returns, for a `returns:` validator. */
export function paginationResultValidator<V extends GenericValidator>(item: V) {
  return v.object({ page: v.array(item), isDone: v.boolean(), continueCursor: v.string() });
}

/** Builds a validator from a Shape (e.g. one read back from a manifest), its parts built the same way. */
export function validatorFromShape(shape: Shape, optional = false): GenericValidator {
  return fromShape(shape, optional ? "optional" : "required");
}

function fromShape(shape: Shape, isOptional?: Optionality, meta?: Meta): GenericValidator {
  return make(shape, partsOf(shape), isOptional, meta);
}

const metaOf = (x: Meta): Meta => ({
  ...(x.description !== undefined ? { description: x.description } : {}),
  ...(x.defaultValue !== undefined ? { defaultValue: x.defaultValue } : {}),
});

/** The parts of a validator given its shape alone; `v.*` pass the validators they were given. */
function partsOf(shape: Shape): Parts | undefined {
  switch (shape.kind) {
    case "id":
      return { tableName: shape.table };
    case "literal":
      return { value: literalValue(shape) };
    case "array":
      return { element: fromShape(shape.item) };
    case "record":
      return { key: v.string(), value: fromShape(shape.value) };
    case "object":
      return { fields: Object.freeze(Object.fromEntries(Object.entries(shape.fields).map(([k, f]) => [k, fromShape(f.shape, f.optional ? "optional" : "required", metaOf({ description: f.description, defaultValue: f.default }))]))) };
    case "union":
      return { members: Object.freeze(shape.members.map((m) => fromShape(m))) };
  }
  return undefined;
}

/**
 * A validator instance (`v.string()`, `v.object({...})`), not an object of validators: a field map may have fields
 * named `shape` or `isOptional`, but their values are validators, never a `validate` function or an optionality.
 */
export function isValidator(x: unknown): x is GenericValidator {
  if (typeof x !== "object" || x === null) return false;
  const o = x as { shape?: unknown; isOptional?: unknown; validate?: unknown };
  return typeof o.validate === "function" && (o.isOptional === "optional" || o.isOptional === "required") && typeof o.shape === "object" && o.shape !== null;
}
