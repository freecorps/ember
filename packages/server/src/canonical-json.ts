// Canonical JSON (sorted keys, no whitespace): what the schema's hashes and the due binding keys hash, so equal values
// always hash the same. A module of its own so `schema.ts` and `due.ts` share it without importing each other.
import type { JSONValue } from "@freecorps/ember-values";

export function canonicalJson(x: JSONValue): string {
  if (Array.isArray(x)) return `[${x.map(canonicalJson).join(",")}]`;
  if (x && typeof x === "object") {
    return `{${Object.keys(x)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(x[k]!)}`)
      .join(",")}}`;
  }
  return JSON.stringify(x);
}
