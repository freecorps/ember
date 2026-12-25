// JSON forms of Ember values.
// - Wire/storage JSON: plain JSON with tagged objects for what JSON cannot carry:
//     bigint -> {"$int64": "123"}, Uint8Array -> {"$bytes": "<base64>"},
//     NaN / Infinity / -Infinity / -0 -> {"$float": "NaN" | "Infinity" | "-Infinity" | "-0"}.
//   Field names starting with "$" are rejected by validation, so tags cannot collide with user data.
// - JSON Schema of a Shape (for OpenAPI / tooling), describing the wire form.

import { literalValue, type Shape } from "./shape.ts";
import { isPlainObject } from "./validate.ts";

export type JSONValue = null | boolean | number | string | JSONValue[] | { [k: string]: JSONValue };

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const B64_URL = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
/** char code -> 6-bit value (both alphabets: `+`/`-` are 62, `/`/`_` 63), -1 for anything else. */
const B64_LOOKUP = (() => {
  const t = new Int8Array(128).fill(-1);
  for (let i = 0; i < 64; i++) {
    t[B64.charCodeAt(i)] = i;
    t[B64_URL.charCodeAt(i)] = i;
  }
  return t;
})();

const B64_CODES = Uint8Array.from(B64, (c) => c.charCodeAt(0));
const B64_URL_CODES = Uint8Array.from(B64_URL, (c) => c.charCodeAt(0));
/** Base64 is ASCII, so valid UTF-8: the platform decoder, where there is one, turns the char codes into the string natively. */
const ascii = typeof TextDecoder === "function" ? new TextDecoder() : undefined;

/** Standard base64 (with padding). `url` = base64url without padding. Pure JS: no Buffer/btoa. */
export function bytesToBase64(bytes: Uint8Array, url = false): string {
  const A = url ? B64_URL_CODES : B64_CODES;
  const len = bytes.length;
  const rest = len % 3;
  const full = len - rest;
  // The output's char codes in one array, decoded once (no string built per 3 bytes).
  const out = new Uint8Array((((len + 2) / 3) | 0) * 4);
  let o = 0;
  for (let i = 0; i < full; i += 3) {
    const n = (bytes[i]! << 16) | (bytes[i + 1]! << 8) | bytes[i + 2]!;
    out[o++] = A[n >> 18]!;
    out[o++] = A[(n >> 12) & 63]!;
    out[o++] = A[(n >> 6) & 63]!;
    out[o++] = A[n & 63]!;
  }
  if (rest === 1) {
    const n = bytes[full]! << 16;
    out[o++] = A[n >> 18]!;
    out[o++] = A[(n >> 12) & 63]!;
    if (!url) {
      out[o++] = 61;
      out[o++] = 61;
    }
  } else if (rest === 2) {
    const n = (bytes[full]! << 16) | (bytes[full + 1]! << 8);
    out[o++] = A[n >> 18]!;
    out[o++] = A[(n >> 12) & 63]!;
    out[o++] = A[(n >> 6) & 63]!;
    if (!url) out[o++] = 61;
  }
  const codes = out.subarray(0, o);
  return ascii ? ascii.decode(codes) : codes.reduce((s, c) => s + String.fromCharCode(c), "");
}

/** Either alphabet, padding optional (trailing `=` only). */
export function base64ToBytes(s: string): Uint8Array {
  let len = s.length;
  while (len > 0 && s.charCodeAt(len - 1) === 61) len--;
  if (len % 4 === 1) throw new Error("Invalid base64");
  const at = (i: number): number => {
    const c = s.charCodeAt(i);
    const v = c < 128 ? B64_LOOKUP[c]! : -1;
    if (v < 0) throw new Error("Invalid base64");
    return v;
  };
  const out = new Uint8Array(Math.floor((len * 3) / 4));
  let o = 0;
  for (let i = 0; i < len; i += 4) {
    const a = at(i);
    const b = at(i + 1);
    const c = i + 2 < len ? at(i + 2) : 0;
    const d = i + 3 < len ? at(i + 3) : 0;
    const n = (a << 18) | (b << 12) | (c << 6) | d;
    out[o++] = n >> 16;
    if (i + 2 < len) out[o++] = (n >> 8) & 255;
    if (i + 3 < len) out[o++] = n & 255;
  }
  return out;
}

/** `out[k] = value`, a "__proto__" key too: it is data (JSON.parse and JSON.stringify take it as such), never a prototype. */
function put(out: object, k: string, value: unknown): void {
  if (k === "__proto__") Object.defineProperty(out, k, { value, enumerable: true, writable: true, configurable: true });
  else (out as Record<string, unknown>)[k] = value;
}

/**
 * The name of a built-in that is no Ember value ("Date", "Map", "ArrayBuffer", "Promise", ...): its data is not in its
 * fields, so JSON would make `{}` of it. "" for anything else: an object of an app's class is its own fields as JSON.
 */
function builtIn(x: object): string {
  const name = isPlainObject(x) ? "Object" : Object.prototype.toString.call(x).slice(8, -1);
  return name === "Object" ? "" : name;
}

/**
 * Ember value -> JSON-safe value (tags for bigint, bytes and non-finite / negative-zero numbers). Throws for what JSON
 * does not carry (`unencodable` says where it is): a function, a symbol, a `Date`, a `Map`, a `Set`, an `ArrayBuffer` or another built-in.
 */
export function toJSONValue(x: unknown): JSONValue {
  switch (typeof x) {
    case "string":
    case "boolean":
      return x;
    case "number":
      if (Number.isFinite(x) && !Object.is(x, -0)) return x;
      return { $float: Number.isNaN(x) ? "NaN" : Object.is(x, -0) ? "-0" : x > 0 ? "Infinity" : "-Infinity" };
    case "bigint":
      return { $int64: x.toString() };
    case "undefined":
      return null;
    case "object": {
      if (x === null) return null;
      if (x instanceof Uint8Array) return { $bytes: bytesToBase64(x) };
      if (Array.isArray(x)) return x.map(toJSONValue);
      const other = builtIn(x);
      if (other) throw new Error(`Cannot convert ${other} to JSON`);
      const out: Record<string, JSONValue> = {};
      for (const [k, item] of Object.entries(x)) {
        if (item === undefined) continue;
        put(out, k, toJSONValue(item));
      }
      return out;
    }
    default:
      throw new Error(`Cannot convert ${typeof x} to JSON`);
  }
}

/** Inverse of `toJSONValue`. */
export function fromJSONValue(x: unknown): unknown {
  if (Array.isArray(x)) return x.map(fromJSONValue);
  if (!isPlainObject(x)) return x;
  const tag = untag(x);
  if (tag !== NOT_A_TAG) return tag;
  const out: Record<string, unknown> = {};
  for (const [k, item] of Object.entries(x)) {
    put(out, k, fromJSONValue(item));
  }
  return out;
}

const NOT_A_TAG: unique symbol = Symbol("ember.notATag");

/** The value a tag object (`{$int64}`, `{$bytes}`, `{$float}` with a string) stands for; NOT_A_TAG otherwise. */
function untag(x: Record<string, unknown>): unknown {
  const keys = Object.keys(x);
  if (keys.length !== 1) return NOT_A_TAG;
  const k = keys[0]!;
  const val = x[k];
  if (typeof val !== "string") return NOT_A_TAG;
  if (k === "$int64") return BigInt(val);
  if (k === "$bytes") return base64ToBytes(val);
  if (k === "$float") return val === "-0" ? -0 : Number(val);
  return NOT_A_TAG;
}

/**
 * `fromJSONValue(x)` for a value JSON.parse just made (nobody else holds it): tags are replaced in place, and only
 * the containers that hold one are touched (no copy of every object and array).
 */
function reviveInPlace(x: unknown): unknown {
  if (Array.isArray(x)) {
    for (let i = 0; i < x.length; i++) {
      const item = x[i];
      if (typeof item === "object" && item !== null) {
        const r = reviveInPlace(item);
        if (r !== item) x[i] = r;
      }
    }
    return x;
  }
  if (typeof x !== "object" || x === null) return x;
  const o = x as Record<string, unknown>;
  const keys = Object.keys(o);
  if (keys.length === 1) {
    const tag = untag(o);
    if (tag !== NOT_A_TAG) return tag;
  }
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i]!;
    const item = o[k];
    if (typeof item !== "object" || item === null) continue;
    const r = reviveInPlace(item);
    if (r === item) continue;
    put(o, k, r);
  }
  return o;
}

/**
 * True when `JSON.stringify(x)` already is the canonical tagged JSON of `x`: nothing to tag (bigint, bytes,
 * non-finite or negative-zero numbers), nothing `toJSONValue` would reject (functions, symbols) and only plain
 * objects and arrays (no `toJSON`, Dates or class instances, which JSON.stringify would render differently).
 * Walks without allocating; a cycle overflows the stack as `toJSONValue` does.
 */
function plainJson(x: unknown): boolean {
  switch (typeof x) {
    case "string":
    case "boolean":
    case "undefined":
      return true;
    case "number":
      // Finite and not -0 (1 / -0 is -Infinity).
      return Number.isFinite(x) && (x !== 0 || 1 / x > 0);
    case "object": {
      if (x === null) return true;
      // JSON.stringify would call it (arrays included); toJSONValue ignores it.
      if (typeof (x as { toJSON?: unknown }).toJSON === "function") return false;
      if (Array.isArray(x)) {
        for (let i = 0; i < x.length; i++) if (!plainJson(x[i])) return false;
        return true;
      }
      const proto = Object.getPrototypeOf(x);
      if (proto !== Object.prototype && proto !== null) return false;
      for (const k in x as Record<string, unknown>) {
        if (!Object.prototype.hasOwnProperty.call(x, k)) continue;
        if (!plainJson((x as Record<string, unknown>)[k])) return false;
      }
      return true;
    }
    default:
      return false;
  }
}

/** One pass when there is nothing to tag (the common case); the same text as `JSON.stringify(toJSONValue(x))`. */
export const stringifyValue = (x: unknown): string => {
  if (x === undefined) return "null";
  return plainJson(x) ? JSON.stringify(x) : JSON.stringify(toJSONValue(x));
};
/**
 * `JSON.parse` alone when the text cannot hold a tag. A tag key is a JSON string that decodes to `$int64`, `$bytes` or
 * `$float`: its text starts `"$` or `"\u` (a `\u0024`; no other escape spells `$` or a letter), and when it starts
 * `"$` the rest is plain (TAG_KEY) or holds a `\u` escape. Anything that may hold one takes the tag-decoding pass.
 */
export const parseValue = (s: string): unknown => {
  // Only the three tags are ever decoded (`fromJSONValue`): other `"$…` keys pass through as they are.
  // One scan for the common text (no string starting `"$` or `"\`), cheaper than the exact tests that follow.
  if (!MAYBE_TAG.test(s)) return JSON.parse(s);
  if (!ESCAPED_START.test(s) && (!DOLLAR_START.test(s) || (!TAG_KEY.test(s) && !ANY_U_ESCAPE.test(s)))) return JSON.parse(s);
  return reviveInPlace(JSON.parse(s));
};
// RegExps with a character class, not `includes` nor literal patterns: V8 scans for these short needles several
// times faster that way (measured in scripts/bench-hot-path.ts).
const MAYBE_TAG = /"[\\$]/;
const ESCAPED_START = /"\\[u]/;
const DOLLAR_START = /"[$]/;
const ANY_U_ESCAPE = /[\\]u/;
const TAG_KEY = /"\$(?:int64|bytes|float)"/;

/**
 * The canonical tagged JSON text of an Ember value (wire protocol, change log, `_json` column):
 * `{"$int64":"…"}`, `{"$bytes":"<base64>"}`, `{"$float":"NaN"|"Infinity"|"-Infinity"|"-0"}`.
 */
export const encodeJson = stringifyValue;
/** Inverse of `encodeJson`. */
export const decodeJson = parseValue;

/** Like `encodeJson` but with object keys sorted (stable cache keys, hashing). */
export function encodeJsonStable(x: unknown): string {
  // One walk writing the text: the same as `JSON.stringify` of `toJSONValue(x)` with every object's keys sorted
  // (`Object.fromEntries` of the sorted keys), without building the tagged copy and then the sorted one.
  return stableJson(x);
}

/** A float `toJSONValue` tags (NaN, ±Infinity, -0), as its tag object's text. */
const floatTag = (x: number): string => `{"$float":"${Number.isNaN(x) ? "NaN" : Object.is(x, -0) ? "-0" : x > 0 ? "Infinity" : "-Infinity"}"}`;

function stableJson(x: unknown): string {
  switch (typeof x) {
    case "string":
    case "boolean":
      return JSON.stringify(x);
    case "number":
      return Number.isFinite(x) && !Object.is(x, -0) ? JSON.stringify(x) : floatTag(x);
    case "bigint":
      return `{"$int64":"${x.toString()}"}`;
    case "undefined":
      return "null";
    case "object": {
      if (x === null) return "null";
      if (x instanceof Uint8Array) return `{"$bytes":"${bytesToBase64(x)}"}`;
      if (Array.isArray(x)) {
        // A hole and an undefined item are both `null` (`map` keeps the hole, JSON.stringify writes it as null).
        // The length is read once, as `map` does: an item whose conversion grows the array does not add items.
        // `map` reads only an index the array has (`HasProperty`, inherited ones included): a Proxy whose `get`
        // answers for a missing index is still a hole.
        const n = x.length;
        let s = "[";
        for (let i = 0; i < n; i++) s += (i ? "," : "") + (i in x ? stableJson(x[i]) : "null");
        return s + "]";
      }
      const other = builtIn(x);
      if (other) throw new Error(`Cannot convert ${other} to JSON`);
      // `toJSONValue` walks `Object.entries` (own enumerable string keys), leaving undefined values out. Its values
      // are all read before any is converted (a getter's side effects land before the conversion of its siblings).
      const pairs: Array<[string, string]> = [];
      let indexLike = false;
      for (const [k, item] of Object.entries(x)) {
        if (item === undefined) continue;
        pairs.push([k, stableJson(item)]);
        const c = k.charCodeAt(0);
        if (c >= 48 && c <= 57) indexLike = true;
      }
      // Keys are distinct: code-unit order, as `Array.prototype.sort` sorts strings.
      pairs.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
      if (indexLike) {
        // An object lists its array-index keys ("0", "10"...) first, in numeric order, whatever the insertion
        // order: the order JSON.stringify walks the sorted copy in. Only a key starting with a digit can be one.
        // The same object maps each key to its text (`fromEntries` defines a "__proto__" key as own data).
        const text = Object.fromEntries(pairs) as Record<string, string>;
        let s = "{";
        let first = true;
        for (const k of Object.keys(text)) {
          s += `${first ? "" : ","}${JSON.stringify(k)}:${text[k]!}`;
          first = false;
        }
        return s + "}";
      }
      let s = "{";
      for (let i = 0; i < pairs.length; i++) s += `${i ? "," : ""}${JSON.stringify(pairs[i]![0])}:${pairs[i]![1]}`;
      return s + "}";
    }
    default:
      throw new Error(`Cannot convert ${typeof x} to JSON`);
  }
}

// ---------------------------------------------------------------------------------------------- what is refused
//
// Apart from the encoders, which only name it: most bundles never say where it is, and carry none of this.

const INSTEAD: Record<string, string> = {
  Date: "its getTime() or toISOString()",
  Map: "Object.fromEntries(map) or [...map]",
  Set: "[...set]",
  ArrayBuffer: "new Uint8Array(buffer)",
};

/**
 * Why `x` cannot be encoded, or undefined when it can: the first function, symbol or built-in object in it that is no
 * Ember value, as `Cannot convert Date to JSON (at when.from): give its getTime() or toISOString()`. `root` is what `x`
 * itself is called in the path. Throws on a cycle, as the encoders do.
 */
export function unencodable(x: unknown, root = ""): string | undefined {
  const found = refused(x);
  if (!found) return undefined;
  const at = root ? root + found.path : found.path.replace(/^\./, "");
  const give = Object.prototype.hasOwnProperty.call(INSTEAD, found.what) ? `: give ${INSTEAD[found.what]!}` : "";
  return `Cannot convert ${found.what} to JSON${at && ` (at ${at})`}${give}`;
}

/** `encode(x)`; when it refuses, its error says where (`unencodable`). */
export function encodeOrSay<T>(encode: (x: unknown) => T, x: unknown): T {
  try {
    return encode(x);
  } catch (e) {
    const why = unencodable(x);
    throw why ? new Error(why) : e;
  }
}

/** The path is made on the way out: nothing is allocated for a value that has nothing to refuse. */
function refused(x: unknown): { what: string; path: string } | undefined {
  if (typeof x === "function" || typeof x === "symbol") return { what: typeof x, path: "" };
  if (typeof x !== "object" || x === null || x instanceof Uint8Array) return undefined;
  if (Array.isArray(x)) {
    for (let i = 0; i < x.length; i++) {
      const found = refused(x[i]);
      if (found) return { what: found.what, path: `[${i}]${found.path}` };
    }
    return undefined;
  }
  const what = builtIn(x);
  if (what) return { what, path: "" };
  for (const k in x) {
    if (!Object.prototype.hasOwnProperty.call(x, k)) continue;
    const found = refused((x as Record<string, unknown>)[k]);
    if (found) return { what: found.what, path: `.${k}${found.path}` };
  }
  return undefined;
}

// ---------------------------------------------------------------------------------------------- JSON Schema

export type JsonSchema = Record<string, unknown>;

const FLOAT_SPECIALS: ReadonlyArray<readonly [string, number]> = [
  ["NaN", NaN],
  ["Infinity", Infinity],
  ["-Infinity", -Infinity],
  ["-0", -0],
];

/** JSON Schema has no flags: `i`, `m` and `s` become an inline group (`(?i:...)`); `u`/`v` are the JSON Schema default. */
function patternWithFlags(pattern: string, flags: string | undefined): string {
  const mods = (flags ?? "").replace(/[^ims]/g, "");
  return mods ? `(?${mods}:${pattern})` : pattern;
}

/** JSON Schema (2020-12) of the wire form of `shape`. `blobs`: what a `v.blob()` is there, as in `ValidateOptions`. */
export function toJsonSchema(shape: Shape, blobs?: "reference"): JsonSchema {
  switch (shape.kind) {
    case "string": {
      const c = shape.checks;
      if (!c) return { type: "string" };
      return {
        type: "string",
        ...(c.minLength !== undefined ? { minLength: c.minLength } : {}),
        ...(c.maxLength !== undefined ? { maxLength: c.maxLength } : {}),
        ...(c.pattern !== undefined ? { pattern: patternWithFlags(c.pattern, c.flags) } : {}),
        ...(c.format === "email" ? { format: "email" } : c.format === "url" ? { format: "uri" } : c.format === "uuid" ? { format: "uuid" } : {}),
      };
    }
    case "file":
      return { type: "string", "x-ember-file": true };
    case "blob":
      return blobs === "reference"
        ? { type: "object", properties: { id: { type: "string" }, size: { type: "integer", minimum: 0 } }, required: ["id", "size"], additionalProperties: false, "x-ember-blob": true }
        : { anyOf: [{ type: "string" }, toJsonSchema({ kind: "bytes" })], "x-ember-blob": true };
    case "id":
      return { type: "string", "x-ember-id": shape.table };
    case "number": {
      const c = shape.checks;
      const plain = {
        type: c?.int ? "integer" : "number",
        ...(c?.min !== undefined ? { minimum: c.min } : {}),
        ...(c?.max !== undefined ? { maximum: c.max } : {}),
      };
      // The tagged specials the refinements still accept (same rules as the runtime check).
      const specials = FLOAT_SPECIALS.filter(([, x]) => !c || ((!c.int || Number.isInteger(x)) && (c.min === undefined || x >= c.min) && (c.max === undefined || x <= c.max)));
      if (!specials.length) return plain;
      return {
        anyOf: [plain, { type: "object", properties: { $float: { enum: specials.map(([tag]) => tag) } }, required: ["$float"], additionalProperties: false }],
      };
    }
    case "int64":
      return int64Schema;
    case "boolean":
      return { type: "boolean" };
    case "null":
      return { type: "null" };
    case "bytes":
      return { type: "object", properties: { $bytes: { type: "string", contentEncoding: "base64" } }, required: ["$bytes"], additionalProperties: false };
    case "any":
      return {};
    case "literal": {
      const val = literalValue(shape);
      return typeof val === "bigint"
        ? { type: "object", properties: { $int64: { const: val.toString() } }, required: ["$int64"], additionalProperties: false }
        : { const: val };
    }
    case "array":
      return {
        type: "array",
        items: toJsonSchema(shape.item, blobs),
        ...(shape.checks?.minItems !== undefined ? { minItems: shape.checks.minItems } : {}),
        ...(shape.checks?.maxItems !== undefined ? { maxItems: shape.checks.maxItems } : {}),
      };
    case "record":
      return { type: "object", additionalProperties: toJsonSchema(shape.value, blobs), propertyNames: { pattern: "^[^$]" } };
    case "object": {
      const properties: Record<string, JsonSchema> = {};
      const required: string[] = [];
      for (const [k, f] of Object.entries(shape.fields)) {
        const p = toJsonSchema(f.shape, blobs);
        if (f.description !== undefined) p.description = f.description;
        if (f.default !== undefined) p.default = f.default;
        properties[k] = p;
        if (!f.optional) required.push(k);
      }
      return { type: "object", properties, required, additionalProperties: false };
    }
    case "union":
      return { anyOf: shape.members.map((m) => toJsonSchema(m, blobs)) };
  }
}

const int64Schema: JsonSchema = {
  type: "object",
  properties: { $int64: { type: "string", pattern: "^-?[0-9]+$" } },
  required: ["$int64"],
  additionalProperties: false,
};
