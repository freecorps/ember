import { isPlainObject } from "./validate.ts";

/**
 * The name of a built-in that is no Ember value ("Date", "Map", "ArrayBuffer", "Promise", ...): its data is not in its
 * fields, so JSON would make `{}` of it. "" for anything else: an object of an app's class is its own fields as JSON.
 */
export function builtIn(x: object): string {
  const name = isPlainObject(x) ? "Object" : Object.prototype.toString.call(x).slice(8, -1);
  return name === "Object" ? "" : name;
}
