// What the encoders refuse, said for people: what it is, where, and what to give in its place.
import { builtIn } from "./built-in.ts";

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
