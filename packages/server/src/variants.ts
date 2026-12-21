// What a write to a table must match (docs/design/union-tables.md): kept apart from schema.ts so the engine's light
// consumers (local optimistic mutations on a client) do not pull the schema builder and its index kinds.
import type { ObjectShape, Shape } from "@freecorps/ember-values";
import type { TableManifest } from "./schema.ts";

// One union shape per variants array: `validate` compiles a predicate per shape object (a WeakMap), so a fresh union
// per write would compile on every write.
const unions = new WeakMap<readonly ObjectShape[], Shape>();

/** A literal or a union of literals: the one kind of field whose type may differ between variants (their set merges). */
export const isLiteralSet = (s: Shape): boolean => s.kind === "literal" || (s.kind === "union" && s.members.every((m) => m.kind === "literal"));

/** The shape a write to `t` must match: the union of its variants (a union table), or its document. */
export function writeShapeOf(t: Pick<TableManifest, "document" | "variants">): Shape {
  const variants = t.variants;
  if (!variants) return t.document;
  let u = unions.get(variants);
  if (!u) unions.set(variants, (u = { kind: "union", members: variants }));
  return u;
}
