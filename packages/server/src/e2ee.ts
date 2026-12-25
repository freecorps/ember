// `.e2ee()` (docs/design/e2ee.md §4): the schema config and its manifest, the document the server stores for such a
// table, and the checks of every write. Crypto-agnostic: the server never encrypts nor decrypts; it stores `_e2ee`
// (an `E2eeEnvelope` checked structurally), keeps the covered fields out of the row, and refuses a document that mixes
// the two (invariant §2.2.1).
//
//   mode "optional"   a document is either in clear (covered fields as declared, no `_e2ee`) or encrypted (`_e2ee`,
//                     none of the covered fields). Covered fields keep their (nullable) columns.
//   mode "required"   every document is encrypted: covered fields have no column at all, but a `v.blob()`'s.
//
// The one covered field beside `_e2ee` is a `v.blob()`: the reference to a body that the client sealed (e2ee-bodies.ts).
//
// Storage: a dedicated `"_e2ee" TEXT` column holding the envelope as Ember's tagged JSON (the same text `_json` uses:
// `{"$bytes": …}` for the binary parts), `NULL` for a document in clear; one `"_bi_<name>" TEXT` column per blind
// index (a base64url HMAC the client computes, PR 6). Tables without `.e2ee()` are untouched: no column, no check.

import { isPlainObject, shapeAtPath, validate, type FieldShape, type ObjectShape, type Shape, type ValidateOptions } from "@freecorps/ember-values";
import { E2EE_WKMS, e2eeEnvelopeValidator, isE2eeEnvelope, type E2eeEnvelope, type E2eeWkm } from "./e2ee-envelope.ts";
import { EmberError } from "./errors.ts";
import { shapeHasFiles } from "./files.ts";

/** The system field (and column) holding a document's envelope. */
export const E2EE_FIELD = "_e2ee";
/** Prefix of the blind index columns (`_bi_<name>`). */
export const BLIND_INDEX_PREFIX = "_bi_";
export const blindIndexField = (name: string): string => `${BLIND_INDEX_PREFIX}${name}`;
/** A blind index value as `@freecorps/ember-e2ee` stores it: 16 bytes, canonical base64url without padding. */
const BLIND_VALUE = /^[A-Za-z0-9_-]{21}[AQgw]$/;

export type BlindIndexNormalization = "exact" | "lowercase" | "email";
const NORMALIZATIONS: readonly BlindIndexNormalization[] = ["exact", "lowercase", "email"];

/** How a document's key scope is resolved: the caller's org, the user, or `<kind>:<doc[field]>`. */
export type E2eeScope<F extends string = string> = "org" | "user" | { kind: string; field: F };

/** `defineTable(...).e2ee(config)` (docs/design/e2ee.md §4.1). */
export type E2eeTableConfig<F extends string = string, B extends string = string> = {
  /** "optional": documents in clear and encrypted side by side (a toggle per org/scope). "required": encrypted only. */
  mode: "optional" | "required";
  /** The scope owning each document's key; `{ kind, field }`: `_e2ee.scope` is `<kind>:<doc[field]>`. */
  scope: E2eeScope<F>;
  /** Opt-in: encrypts these top-level fields. Exactly one of `fields` / `exclude`. */
  fields?: readonly F[];
  /** Opt-out: encrypts every top-level field except these (a field added later is encrypted by default). */
  exclude?: readonly F[];
  /** Blind indexes (`_bi_<name>` columns, indexable with `.index()`): equality on an encrypted field. Leaks equality. */
  blindIndexes?: Record<B, { field: F; normalize?: BlindIndexNormalization }>;
  /**
   * Key-wrapping modes accepted for this table's envelopes (default `["scope-aes-gcm"]`). The client imposes it on
   * open (`expect.wkm` comes from here, never from the envelope); the engine refuses a write in another mode. Add an
   * `hpke-*` mode only for zero-access flows: those envelopes do not authenticate their writer (§3.2).
   */
  wkms?: readonly E2eeWkm[];
};

/** `TableManifest.e2ee`: the resolved config (part of the schema hash; absent on tables without `.e2ee()`). */
export type E2eeManifest = {
  mode: "optional" | "required";
  scope: E2eeScope;
  /** The encrypted top-level fields, in schema order (resolved from `fields` or `exclude`). */
  fields: string[];
  /** Present when declared with `exclude` (opt-out). */
  exclude?: string[];
  /** Accepted key-wrapping modes, in `E2EE_WKMS` order. */
  wkms: E2eeWkm[];
  blindIndexes?: Record<string, { field: string; normalize: BlindIndexNormalization }>;
};

const NAME = /^[A-Za-z][A-Za-z0-9_]{0,59}$/;
const SCOPE_KIND = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const CONFIG_KEYS = new Set(["mode", "scope", "fields", "exclude", "blindIndexes", "wkms"]);

const flatten = (s: Shape): Shape[] => (s.kind === "union" ? s.members.flatMap(flatten) : [s]);
/** A field whose every value is a string (string, id, file, string literal; null allowed). */
const isStringField = (f: FieldShape): boolean =>
  flatten(f.shape).every((m) => m.kind === "string" || m.kind === "id" || m.kind === "file" || m.kind === "null" || (m.kind === "literal" && typeof m.value === "string")) &&
  flatten(f.shape).some((m) => m.kind !== "null");
/** A `v.blob()`, nullable or not: `checkTableBlobs` refuses the ones inside another type. */
const isBodyField = (f: FieldShape): boolean => flatten(f.shape).some((m) => m.kind === "blob");
/** The encrypted `v.blob()` fields of a document: the ones with a sealed body (e2ee-bodies.ts). */
export const bodyFields = (document: ObjectShape, encrypted: readonly string[]): string[] => encrypted.filter((k) => Object.hasOwn(document.fields, k) && isBodyField(document.fields[k]!));
/** The kind of scope key a member of a scope field's shape gives (`_e2ee.scope` is `<kind>:<String(value)>`). */
const scopeKeyKind = (m: Shape): "string" | "number" | "int64" | undefined => {
  if (m.kind === "string" || m.kind === "id") return "string";
  if (m.kind === "number" || m.kind === "int64") return m.kind;
  if (m.kind === "literal") return typeof m.value === "string" ? "string" : typeof m.value === "number" ? "number" : typeof m.value === "object" ? "int64" : undefined;
  return undefined;
};
/**
 * A field that can name a key scope (`{ kind, field }`): every value a string, every value a number, or every value an
 * int64, never null nor a boolean. One kind only: `String()` makes `"1"`, `1` and `1n` the same key, so a union of
 * kinds would let two documents with different values share a scope.
 */
const isScopeKeyField = (f: FieldShape): boolean => {
  const kinds = new Set(flatten(f.shape).map(scopeKeyKind));
  return kinds.size === 1 && !kinds.has(undefined);
};
/**
 * The scope key of a document's `{ kind, field }` field, or undefined when it holds no string, finite number nor bigint.
 * NaN and ±Infinity are not keys, and -0 is refused (`String(-0)` is `"0"`: it would share the scope of 0).
 */
const scopeKeyOf = (x: unknown): string | undefined =>
  typeof x === "string" || typeof x === "bigint" ? String(x) : typeof x === "number" && Number.isFinite(x) && !Object.is(x, -0) ? String(x) : undefined;

function names(table: string, what: string, xs: unknown, document: ObjectShape): string[] {
  if (!Array.isArray(xs) || xs.some((x) => typeof x !== "string")) throw new Error(`Table ${table}: .e2ee({ ${what} }) is a list of field names`);
  const out = xs as string[];
  if (new Set(out).size !== out.length) throw new Error(`Table ${table}: .e2ee({ ${what} }) lists a field twice`);
  for (const f of out) {
    if (f.includes(".")) throw new Error(`Table ${table}: .e2ee({ ${what} }) takes top-level fields, not ${f}`);
    if (!Object.hasOwn(document.fields, f)) throw new Error(`Table ${table}: .e2ee({ ${what} }) names unknown field ${f}`);
  }
  return out;
}

/**
 * Checks `.e2ee(config)` against the table (docs/design/e2ee.md §4.1, rules 1–2; the index rules are `checkE2eeIndex`)
 * and returns its manifest. Throws an Error (a definition mistake) naming the table.
 */
export function resolveE2ee(table: string, config: unknown, document: ObjectShape, shardField: string | undefined): E2eeManifest {
  if (!isPlainObject(config)) throw new Error(`Table ${table}: .e2ee() takes { mode, scope, fields | exclude, blindIndexes?, wkms? }`);
  const c = config as Record<string, unknown>;
  for (const k of Object.keys(c)) if (!CONFIG_KEYS.has(k)) throw new Error(`Table ${table}: .e2ee() has no option ${JSON.stringify(k)}`);
  if (c.mode !== "optional" && c.mode !== "required") throw new Error(`Table ${table}: .e2ee({ mode }) is "optional" or "required"`);

  // 1. Exactly one of fields / exclude, resolving to at least one field.
  if ((c.fields === undefined) === (c.exclude === undefined)) throw new Error(`Table ${table}: .e2ee() needs exactly one of fields (opt-in) or exclude (opt-out)`);
  let fields: string[];
  let exclude: string[] | undefined;
  if (c.fields !== undefined) {
    const listed = new Set(names(table, "fields", c.fields, document));
    fields = Object.keys(document.fields).filter((f) => listed.has(f));
  } else {
    exclude = names(table, "exclude", c.exclude, document);
    const out = new Set(exclude);
    fields = Object.keys(document.fields).filter((f) => !out.has(f));
  }
  if (!fields.length) throw new Error(`Table ${table}: .e2ee() encrypts no field (${exclude ? "exclude lists them all" : "fields is empty"})`);
  const encrypted = new Set(fields);

  // 2. Routing metadata stays in clear: the shard field and the scope field.
  if (shardField !== undefined && encrypted.has(shardField.split(".")[0]!)) {
    throw new Error(`Table ${table}: shard field ${shardField} cannot be encrypted (it routes the document)`);
  }
  let scope: E2eeScope;
  if (c.scope === "org" || c.scope === "user") scope = c.scope;
  else if (isPlainObject(c.scope)) {
    const { kind, field, ...rest } = c.scope as Record<string, unknown>;
    if (Object.keys(rest).length || typeof kind !== "string" || !SCOPE_KIND.test(kind) || typeof field !== "string") {
      throw new Error(`Table ${table}: .e2ee({ scope }) is "org", "user" or { kind, field } (kind: [A-Za-z][A-Za-z0-9_-]*)`);
    }
    const f = Object.hasOwn(document.fields, field) ? document.fields[field] : undefined;
    if (!f || f.optional) throw new Error(`Table ${table}: .e2ee({ scope: { field } }) must be a required top-level field, not ${field}`);
    if (encrypted.has(field)) throw new Error(`Table ${table}: scope field ${field} cannot be encrypted (it names the document's key)`);
    if (!isScopeKeyField(f)) throw new Error(`Table ${table}: scope field ${field} must hold strings, numbers or int64s, one kind only (never null nor a boolean, nor a union of kinds: "1" and 1 would share a scope)`);
    scope = { kind, field };
  } else throw new Error(`Table ${table}: .e2ee({ scope }) is "org", "user" or { kind, field }`);

  let wkms: E2eeWkm[] = ["scope-aes-gcm"];
  if (c.wkms !== undefined) {
    const xs = c.wkms;
    if (!Array.isArray(xs) || !xs.length || xs.some((x) => !(E2EE_WKMS as readonly unknown[]).includes(x)) || new Set(xs).size !== xs.length) {
      throw new Error(`Table ${table}: .e2ee({ wkms }) is a non-empty list of ${E2EE_WKMS.join(", ")} without repeats`);
    }
    wkms = E2EE_WKMS.filter((m) => xs.includes(m));
  }

  let blindIndexes: E2eeManifest["blindIndexes"];
  if (c.blindIndexes !== undefined) {
    if (!isPlainObject(c.blindIndexes)) throw new Error(`Table ${table}: .e2ee({ blindIndexes }) is { name: { field, normalize? } }`);
    blindIndexes = {};
    // SQLite column names are case-insensitive: `Email` and `email` would be the same `_bi_` column.
    const columns = new Map<string, string>();
    for (const name of Object.keys(c.blindIndexes).sort()) {
      const b = (c.blindIndexes as Record<string, unknown>)[name];
      if (!NAME.test(name)) throw new Error(`Table ${table}: invalid blind index name ${name} (column ${blindIndexField(name)})`);
      const other = columns.get(name.toLowerCase());
      if (other !== undefined) throw new Error(`Table ${table}: blind indexes ${other} and ${name} differ only by case (SQLite column names do not)`);
      columns.set(name.toLowerCase(), name);
      if (!isPlainObject(b)) throw new Error(`Table ${table}: blind index ${name} is { field, normalize? }`);
      const { field, normalize = "exact", ...rest } = b as Record<string, unknown>;
      if (Object.keys(rest).length) throw new Error(`Table ${table}: blind index ${name} has no option ${JSON.stringify(Object.keys(rest)[0])}`);
      if (typeof field !== "string" || !encrypted.has(field)) throw new Error(`Table ${table}: blind index ${name} must be over an encrypted field, not ${String(field)}`);
      if (!isStringField(document.fields[field]!)) throw new Error(`Table ${table}: blind index ${name}: field ${field} must hold strings`);
      if (!NORMALIZATIONS.includes(normalize as BlindIndexNormalization)) throw new Error(`Table ${table}: blind index ${name}: normalize is ${NORMALIZATIONS.join(", ")}`);
      blindIndexes[name] = { field, normalize: normalize as BlindIndexNormalization };
    }
  }

  return {
    mode: c.mode,
    scope,
    fields,
    ...(exclude ? { exclude } : {}),
    wkms,
    ...(blindIndexes && Object.keys(blindIndexes).length ? { blindIndexes } : {}),
  };
}

/** The top-level fields an index reads (every kind: the db key, FTS text and filters, aggregate groups and values…). */
export const indexReadFields = (spec: { kind: string; fields: string[]; config?: unknown }): string[] => indexReadPaths(spec).map((f) => f.split(".")[0]!);

/** `indexReadFields`, each with its whole path. */
export function indexReadPaths(spec: { kind: string; fields: string[]; config?: unknown }): string[] {
  const out = [...spec.fields];
  if (spec.kind === "aggregate" && isPlainObject(spec.config)) {
    const c = spec.config as { sum?: unknown; min?: unknown; max?: unknown };
    for (const xs of [c.sum, c.min, c.max]) if (Array.isArray(xs)) for (const f of xs) if (typeof f === "string") out.push(f);
  }
  return out;
}

/**
 * Rule 3 of §4.1 for one index of a table with `.e2ee()`: in "required" mode no index of any kind reads an encrypted
 * field (equality goes through a blind index); `_e2ee` is never indexed; `_bi_*` only by db indexes. Returns the spec
 * to store: in "optional" mode a db index over an encrypted field is sparse (an encrypted document has no value there,
 * so it costs no index row).
 */
export function checkE2eeIndex<S extends { kind: string; name: string; fields: string[]; config?: unknown; sparse?: true }>(table: string, e: E2eeManifest, spec: S): S {
  const encrypted = new Set(e.fields);
  const read = indexReadFields(spec);
  for (const f of read) {
    if (f === E2EE_FIELD) throw new Error(`Table ${table}: index ${spec.name} cannot read _e2ee`);
    if (f.startsWith(BLIND_INDEX_PREFIX) && spec.kind !== "db") throw new Error(`Table ${table}: ${f} is a blind index column: only .index() reads it`);
  }
  const hit = read.find((f) => encrypted.has(f));
  if (hit === undefined) return spec;
  if (e.mode === "required") {
    const how = spec.kind === "db" ? " (declare a blind index in .e2ee({ blindIndexes }) and index its _bi_ column)" : "";
    throw new Error(`Table ${table}: index ${spec.name} reads encrypted field ${hit}, which a "required" .e2ee() table never stores${how}`);
  }
  return spec.kind === "db" && !spec.sparse ? { ...spec, sparse: true as const } : spec;
}

/** Whether an index reads an encrypted field (it then covers only documents in clear). */
export function readsEncrypted(e: E2eeManifest | undefined, spec: { kind: string; fields: string[]; config?: unknown }): boolean {
  if (!e) return false;
  const encrypted = new Set(e.fields);
  return indexReadFields(spec).some((f) => encrypted.has(f));
}

const ENVELOPE_SHAPE: Shape = e2eeEnvelopeValidator.shape;
const stored = new WeakMap<ObjectShape, WeakMap<E2eeManifest, ObjectShape>>();

/**
 * The document the server stores for a table: `document` itself without `.e2ee()` (the same object). With it, the
 * fields in clear, then (optional mode) the encrypted fields as optional, `_e2ee` (required in "required" mode) and the
 * `_bi_*` fields. What the layout, the migration planner and the file refcounts work from (`_e2ee.files` included).
 */
export function storedDocument(document: ObjectShape, e: E2eeManifest | undefined): ObjectShape {
  if (!e) return document;
  let byConfig = stored.get(document);
  const hit = byConfig?.get(e);
  if (hit) return hit;
  const encrypted = new Set(e.fields);
  const fields: Record<string, FieldShape> = {};
  for (const [k, f] of Object.entries(document.fields)) {
    if (!encrypted.has(k)) fields[k] = f;
    // (A `v.blob()` keeps its column in both modes: the reference to the sealed body, e2ee-bodies.ts.)
    else if (e.mode === "optional" || isBodyField(f)) fields[k] = f.optional ? f : { ...f, optional: true };
  }
  fields[E2EE_FIELD] = { shape: ENVELOPE_SHAPE, optional: e.mode === "optional" };
  for (const name of Object.keys(e.blindIndexes ?? {})) fields[blindIndexField(name)] = { shape: { kind: "string" }, optional: true };
  const out: ObjectShape = { kind: "object", fields };
  if (!byConfig) stored.set(document, (byConfig = new WeakMap()));
  byConfig.set(e, out);
  return out;
}

// ------------------------------------------------------------------------------------------------ writes

/** What the engine (and the importer) check a write of an `.e2ee()` table against, built once per table. */
export type E2eeWritePlan = {
  table: string;
  manifest: E2eeManifest;
  mode: "optional" | "required";
  encrypted: readonly string[];
  /** The full (plaintext) document: what a document in clear is validated against. */
  document: ObjectShape;
  /** The fields in clear only: what the rest of an encrypted document is validated against. */
  meta: ObjectShape;
  /** The covered `v.blob()` fields, and whether a document may be without one. */
  bodies: ReadonlyMap<string, boolean>;
  /** `_bi_<name>` field names. */
  blind: ReadonlySet<string>;
  wkms: ReadonlySet<E2eeWkm>;
  /** The table's documents may hold files (some field, encrypted or not, has `v.file()`): `_e2ee.files` allowed. */
  hasFiles: boolean;
};

export function e2eePlan(table: string, document: ObjectShape, e: E2eeManifest, hasFiles: boolean): E2eeWritePlan {
  const encrypted = new Set(e.fields);
  const meta: ObjectShape = { kind: "object", fields: Object.fromEntries(Object.entries(document.fields).filter(([k]) => !encrypted.has(k))) };
  return {
    table,
    manifest: e,
    mode: e.mode,
    encrypted: e.fields,
    document,
    meta,
    bodies: new Map(e.fields.flatMap((k) => (isBodyField(document.fields[k]!) ? [[k, document.fields[k]!.optional || flatten(document.fields[k]!.shape).some((m) => m.kind === "null")] as const] : []))),
    blind: new Set(Object.keys(e.blindIndexes ?? {}).map(blindIndexField)),
    wkms: new Set(e.wkms),
    hasFiles,
  };
}

/** Whether `k` is a system field a write of this table may set (`_e2ee`, a declared `_bi_*`). */
export const isE2eeSystemField = (plan: E2eeWritePlan, k: string): boolean => k === E2EE_FIELD || plan.blind.has(k);

/** A refused write: its message and the offending path. */
export type E2eeRefusal = { message: string; path: string };

/**
 * Checks one document of an `.e2ee()` table (`fields`: everything but `_id`/`_creationTime`, `_e2ee` and `_bi_*`
 * included). Always: `_e2ee` structurally valid and in an accepted mode, no covered field beside it (of a `v.blob()` its
 * reference and nothing else; whether it is the envelope's: `checkBodies` in e2ee-bodies.ts), its scope the
 * document's, `_bi_*` values well formed, `required` documents encrypted. With `validation` (the schema's
 * `schemaValidation`), the rest against the schema: the whole document in clear, or its fields in clear. Returns
 * undefined when the document may be written.
 */
export function checkE2eeDoc(plan: E2eeWritePlan, fields: Record<string, unknown>, validation: ValidateOptions | null): E2eeRefusal | undefined {
  let rest: Record<string, unknown> | undefined;
  for (const k of Object.keys(fields)) {
    if (!k.startsWith("_")) continue;
    if (!isE2eeSystemField(plan, k)) return { message: `System field ${k} cannot be written`, path: k };
    const x = fields[k];
    if (k !== E2EE_FIELD && x !== undefined && (typeof x !== "string" || !BLIND_VALUE.test(x))) {
      return { message: `e2ee: ${k} must be a blind index (22 base64url characters)`, path: k };
    }
    rest ??= { ...fields };
    delete rest[k];
  }
  let own = rest ?? fields;
  const env = fields[E2EE_FIELD];
  if (env === undefined) {
    if (plan.mode === "required") return { message: `e2ee: table ${plan.table} requires encrypted writes (_e2ee)`, path: E2EE_FIELD };
    if (validation) {
      const r = validate(plan.document, own, validation);
      if (!r.ok) return { message: `Document for ${plan.table} is invalid: ${r.path}: ${r.message}`, path: r.path };
    }
    return undefined;
  }
  // Invariant §2.2.1: a covered field never sits in clear next to `_e2ee` (null is a value too).
  for (const f of plan.encrypted) {
    if (own[f] === undefined) continue;
    if (!plan.bodies.has(f) || !isReference(own[f])) return { message: `e2ee: plaintext fields not allowed alongside _e2ee (${f})`, path: f };
    if (own === fields) own = { ...fields };
    delete own[f];
  }
  if (!isE2eeEnvelope(env)) return { message: `e2ee: _e2ee of ${plan.table} is not a valid E2eeEnvelope v1`, path: E2EE_FIELD };
  const e = env as E2eeEnvelope;
  if (!plan.wkms.has(e.wkm)) return { message: `e2ee: table ${plan.table} accepts ${[...plan.wkms].join(", ")} envelopes, not ${e.wkm}`, path: `${E2EE_FIELD}.wkm` };
  if (e.files?.length && !plan.hasFiles) return { message: `e2ee: table ${plan.table} has no file field, so _e2ee.files must be empty`, path: `${E2EE_FIELD}.files` };
  const scope = plan.manifest.scope;
  const kind = typeof scope === "string" ? scope : scope.kind;
  if (typeof scope === "object") {
    // Checked whatever `schemaValidation` says: an encrypted document always names its scope key in clear.
    const key = scopeKeyOf(own[scope.field]);
    if (key === undefined) return { message: `e2ee: scope field ${scope.field} of ${plan.table} must hold a string, a finite number (not -0) or a bigint`, path: scope.field };
    if (e.scope !== `${kind}:${key}`) return { message: `e2ee: _e2ee.scope must be ${kind}:<${scope.field}> (${kind}:${key})`, path: `${E2EE_FIELD}.scope` };
  }
  if (!e.scope.startsWith(`${kind}:`) || e.scope.length === kind.length + 1) {
    return { message: `e2ee: _e2ee.scope of ${plan.table} must be ${kind}:<key>`, path: `${E2EE_FIELD}.scope` };
  }
  if (validation) {
    const r = validate(plan.meta, own, validation);
    if (!r.ok) return { message: `Document for ${plan.table} is invalid: ${r.path}: ${r.message}`, path: r.path };
  }
  return undefined;
}

/** The reference of a `v.blob()`, as a document holds it: `{ id, size }` and nothing else. */
const isReference = (x: unknown): boolean => validate({ kind: "blob" }, x, { blobs: "reference" }).ok;

/** Whether a stored document is encrypted (has `_e2ee`). */
export const isEncryptedDoc = (doc: Record<string, unknown> | null | undefined): boolean => !!doc && doc[E2EE_FIELD] !== undefined && doc[E2EE_FIELD] !== null;

/** Does a field shape hold an object (for `shapeAtPath` on `_bi_*`/`_e2ee` paths of the stored document). */
export const storedFieldAt = (document: ObjectShape, e: E2eeManifest | undefined, path: string): FieldShape | undefined =>
  shapeAtPath(e ? storedDocument(document, e) : document, path);

// ------------------------------------------------------------------------------------------------ function args

/**
 * The definition check of a `mutation({ e2ee: { table } })` against its table's `.e2ee()` (`fields`), which the
 * builder cannot see: run by the engine before the first call and by codegen. Refused: no argument named like an
 * encrypted field (nothing to seal: a plain mutation), a middleware argument named like one (a sealed call does
 * not carry it, so the middleware would read `undefined`), and an `e2ee.id` argument named like one (the id the
 * envelope binds is never encrypted: a sealed call would drop it). Returns the reason, or undefined.
 *
 * Only top-level argument names are compared: an encrypted field's plaintext nested in another argument (or in a
 * `v.any()`) reaches the handler as is. Storage stays protected: `checkE2eeDoc` refuses any write that puts it in clear.
 */
export function e2eeFunctionProblem(args: ObjectShape, e: Pick<E2eeManifest, "fields">, middlewareArgs: readonly string[] = [], id?: string): string | undefined {
  if (id !== undefined && e.fields.includes(id)) return `e2ee.id (${id}) is an encrypted field of the table: the id the envelope binds is never encrypted (a sealed call would drop it)`;
  const fromMiddleware = middlewareArgs.find((a) => e.fields.includes(a));
  if (fromMiddleware !== undefined) return `a middleware argument (${fromMiddleware}) is named like an encrypted field: sealed calls do not carry it`;
  if (!e.fields.some((f) => Object.hasOwn(args.fields, f))) return `no argument is named like an encrypted field (${e.fields.join(", ")}): nothing to seal`;
  return undefined;
}

const SEALED_BODY_ARG: FieldShape = { shape: { kind: "union", members: [{ kind: "bytes" }, { kind: "null" }] }, optional: true };

/** `mutation({ e2ee: { table } })`: the table's mode, the arguments a sealed call leaves out and the shape of its arguments. */
export type E2eeArgsPlan = { table: string; mode: "optional" | "required"; sealedFields: readonly string[]; plain: ObjectShape; sealed: ObjectShape };

export function e2eeArgsPlan(args: ObjectShape, plan: E2eeWritePlan): E2eeArgsPlan {
  const sealedFields = plan.encrypted.filter((f) => Object.hasOwn(args.fields, f));
  const fields: ObjectShape["fields"] = {};
  for (const [k, f] of Object.entries(args.fields)) if (!sealedFields.includes(k)) fields[k] = f;
  fields[E2EE_FIELD] = { shape: ENVELOPE_SHAPE, optional: false };
  // A sealed body beside the envelope that has its key, `null` to remove the document's, nothing to keep it (e2ee-bodies.ts).
  const bodies = sealedFields.filter((f) => plan.bodies.has(f));
  for (const f of bodies) fields[f] = SEALED_BODY_ARG;
  for (const b of plan.blind) fields[b] = { shape: { kind: "string" }, optional: true };
  return { table: plan.table, mode: plan.mode, sealedFields: sealedFields.filter((f) => !plan.bodies.has(f)), plain: args, sealed: { kind: "object", fields } };
}

/**
 * The args shape a call of an `e2ee: { table }` mutation is checked against (docs/design/e2ee.md §4.3): its own, for
 * arguments in clear ("optional" tables only), or, with `_e2ee`, the same without the arguments named like an
 * encrypted field and with `_e2ee` and the `_bi_*` fields (a `v.blob()` one is there as sealed bytes). Arguments in clear beside `_e2ee` are refused. Throws
 * `ValidationError`.
 */
export function e2eeArgsShape(name: string, p: E2eeArgsPlan, args: unknown): ObjectShape {
  const a = (typeof args === "object" && args !== null ? args : {}) as Record<string, unknown>;
  const env = a[E2EE_FIELD];
  if (env === undefined) {
    if (p.mode === "required") throw new EmberError("ValidationError", `e2ee: ${name} writes ${p.table}, which requires encrypted writes (_e2ee)`, { path: E2EE_FIELD });
    return p.plain;
  }
  for (const f of p.sealedFields) {
    if (a[f] !== undefined) throw new EmberError("ValidationError", `e2ee: plaintext fields not allowed alongside _e2ee (${f})`, { path: f });
  }
  if (!isE2eeEnvelope(env)) throw new EmberError("ValidationError", `e2ee: _e2ee of ${name} is not a valid E2eeEnvelope v1`, { path: E2EE_FIELD });
  return p.sealed;
}

/**
 * What the E2EE client plugin (`@freecorps/ember-e2ee/client`, docs/design/e2ee.md §4.3, §8.3) needs of a schema,
 * without the schema: per `.e2ee()` table its id prefix (a document's `_id` names its table), mode, key scope,
 * encrypted fields, accepted key-wrapping modes (`expect.wkm` on open comes from here, never from an envelope) and,
 * per encrypted field holding files (`v.file()`), its shape (the client lists those ids in `_e2ee.files`); per
 * `mutation({ e2ee })` its table, the arguments it seals and the argument holding the document id; per public query
 * whose return type names a `.e2ee()` "required" table (`returnTables`), every `.e2ee()` table it names (the client
 * then refuses an object of its result that carries an encrypted field of those "required" tables in clear, unless
 * the object's `_id` names one of the query's "optional" tables and the field is that table's own). Codegen emits it as `_generated/e2ee.js`
 * (`e2eeManifest`). Data only: no crypto, no server code.
 */
export type E2eeClientManifest = {
  readonly tables: Readonly<Record<string, E2eeClientTable>>;
  readonly functions: Readonly<Record<string, { readonly table: string; readonly fields: readonly string[]; readonly id?: string }>>;
  readonly queries?: Readonly<Record<string, readonly string[]>>;
};
export type E2eeClientTable = {
  readonly prefix: string;
  readonly mode: "optional" | "required";
  readonly scope: E2eeScope;
  readonly fields: readonly string[];
  readonly wkms: readonly E2eeWkm[];
  readonly files?: Readonly<Record<string, Shape>>;
  /** The encrypted `v.blob()` fields (present only when there are some), and what a document without one has there: nothing, or `null`. */
  readonly bodies?: Readonly<Record<string, "required" | "optional" | "nullable">>;
  /** The table's blind indexes (present only when it declares some): the client computes and checks `_bi_*`. */
  readonly blindIndexes?: Readonly<Record<string, { readonly field: string; readonly normalize: BlindIndexNormalization }>>;
};

/** The client manifest of a schema's tables and an app's functions (see `E2eeClientManifest`). */
export function e2eeClientManifest(
  tables: Readonly<Record<string, { idPrefix: string; document: ObjectShape; e2ee?: E2eeManifest }>>,
  functions: readonly { name: string; e2ee?: { table: string; fields: string[]; id?: string } }[],
  queries: Readonly<Record<string, readonly string[]>> = {},
): E2eeClientManifest {
  const t: Record<string, E2eeClientTable> = {};
  for (const [name, m] of Object.entries(tables)) {
    const e = m.e2ee;
    if (!e) continue;
    const files: Record<string, Shape> = {};
    const { bodies } = e2eePlan(name, m.document, e, false);
    for (const f of e.fields) {
      const s = m.document.fields[f]?.shape;
      if (s && shapeHasFiles(s)) files[f] = s;
    }
    t[name] = {
      prefix: m.idPrefix,
      mode: e.mode,
      scope: e.scope,
      fields: e.fields,
      wkms: e.wkms,
      ...(Object.keys(files).length ? { files } : {}),
      ...(bodies.size ? { bodies: Object.fromEntries([...bodies].map(([f, optional]) => [f, !optional ? "required" : flatten(m.document.fields[f]!.shape).some((x) => x.kind === "null") ? "nullable" : "optional"])) } : {}),
      ...(e.blindIndexes && Object.keys(e.blindIndexes).length ? { blindIndexes: e.blindIndexes } : {}),
    };
  }
  const f: E2eeClientManifest["functions"] = Object.fromEntries(functions.filter((x) => x.e2ee).map((x) => [x.name, { table: x.e2ee!.table, fields: x.e2ee!.fields, ...(x.e2ee!.id !== undefined ? { id: x.e2ee!.id } : {}) }]));
  const q: Record<string, string[]> = {};
  for (const [name, ts] of Object.entries(queries)) {
    // Every `.e2ee()` table of the query (an "optional" one is exempt only where listed), when one is "required".
    const listed = [...new Set(ts)].filter((x) => t[x] !== undefined).sort();
    if (listed.some((x) => t[x]!.mode === "required")) q[name] = listed;
  }
  return { tables: t, functions: f, ...(Object.keys(q).length ? { queries: q } : {}) };
}

/**
 * The tables whose documents a return type holds (for `E2eeClientManifest.queries`): from a `returns:` shape, every
 * object with `_id: v.id("t")` (or a union of ids: every table of it); from an inferred type as codegen prints it,
 * every `Doc<"t">` and every table of an `_id`'s `Id<"t">`, `Id<"a" | "b">` or `Id<"a"> | Id<"b">` (codegen appends
 * the definitions of the named types the printed type refers to, so aliases are read through).
 */
export function returnTables(returns: Shape | undefined, printed?: string): string[] {
  const out = new Set<string>();
  const ids = (s: Shape | undefined): void => {
    if (s?.kind === "id") out.add(s.table);
    else if (s?.kind === "union") s.members.forEach(ids);
  };
  const walk = (s: Shape): void => {
    switch (s.kind) {
      case "object": {
        ids(s.fields._id?.shape);
        for (const f of Object.values(s.fields)) walk(f.shape);
        return;
      }
      case "array":
        return walk(s.item);
      case "record":
        return walk(s.value);
      case "union":
        return s.members.forEach(walk);
      default:
        return;
    }
  };
  if (returns) walk(returns);
  if (printed) {
    // A string literal type, a union of them, and `Id<…>` (one or a union of them) after `_id:`.
    const lit = String.raw`"(?:[^"\\]|\\.)+"`;
    const lits = String.raw`\s*${lit}(?:\s*\|\s*${lit})*\s*`;
    const re = new RegExp(String.raw`\bDoc<(${lits})>|\b_id\??:\s*(Id<${lits}>(?:\s*\|\s*Id<${lits}>)*)`, "g");
    for (const m of printed.matchAll(re)) for (const [q] of (m[1] ?? m[2])!.matchAll(new RegExp(lit, "g"))) out.add(JSON.parse(q) as string);
  }
  return [...out].sort();
}

/**
 * The queries of a client manifest that list an "optional" and a "required" `.e2ee()` table sharing an encrypted
 * field name (codegen warns about each). The client's forged-document refusal cannot cover that field there: an
 * object in clear under the optional table's `_id` may carry it (that table's legitimate plaintext), so a server
 * can show the required table's field in clear under a borrowed `_id`, as `e2eeMeta(doc).mode === "plaintext"`.
 */
export function e2eeQueryOverlaps(m: E2eeClientManifest): { query: string; field: string; optional: string; required: string }[] {
  const out: { query: string; field: string; optional: string; required: string }[] = [];
  for (const [query, names] of Object.entries(m.queries ?? {})) {
    for (const req of names) {
      const r = m.tables[req];
      if (r?.mode !== "required") continue;
      for (const opt of names) {
        const o = m.tables[opt];
        if (o?.mode !== "optional") continue;
        for (const field of r.fields) if (o.fields.includes(field)) out.push({ query, field, optional: opt, required: req });
      }
    }
  }
  return out;
}
