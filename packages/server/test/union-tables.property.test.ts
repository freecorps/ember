// Property test of union tables (#245, docs/design/union-tables.md): over random variant sets and random documents,
// the engine (and a client's optimistic mutation) accepts a document exactly when some variant validates it, judged
// by an oracle written here from the variants' definitions (not the validator); and the migration planner accepts a
// change of variants exactly when every stored document matches one of the new ones.

import { describe, expect, test } from "vitest";
import { createNodeSqliteDriver } from "../src/testing.ts";
import {
  createEngine,
  defineSchema,
  defineTable,
  localSchema,
  mutationGeneric,
  overlayReader,
  prepareLocalDatabase,
  runLocalMutation,
  sqlLocalReader,
  v,
  type SchemaDefinition,
} from "../src/index.ts";
import { columnSpecFor, type GenericValidator, type ObjectShape } from "@freecorps/ember-values";
import { prng } from "./fixtures.ts";

type Kind = "string" | "number" | "boolean" | "lit:a" | "lit:b" | "nullable";
/** One type per field name (a union table stores one type per field): the pool every variant draws from. */
const FIELDS: Record<string, Kind> = { a: "string", b: "number", c: "boolean", d: "lit:a", e: "nullable", f: "string", g: "number" };
const NAMES = Object.keys(FIELDS);
type Variant = { tag: string | null; fields: Record<string, { optional: boolean }> };

const validatorOf = (k: Kind): GenericValidator =>
  k === "string" ? v.string() : k === "number" ? v.number() : k === "boolean" ? v.boolean() : k === "lit:a" ? v.literal("a") : k === "lit:b" ? v.literal("b") : v.nullable(v.number());
const fits = (k: Kind, x: unknown): boolean =>
  k === "string" ? typeof x === "string" : k === "number" ? typeof x === "number" : k === "boolean" ? typeof x === "boolean" : k === "lit:a" ? x === "a" : k === "lit:b" ? x === "b" : x === null || typeof x === "number";

function objectOf(variant: Variant): GenericValidator {
  const props: Record<string, GenericValidator> = {};
  if (variant.tag !== null) props.tag = v.literal(variant.tag);
  for (const [n, f] of Object.entries(variant.fields)) props[n] = f.optional ? v.optional(validatorOf(FIELDS[n]!)) : validatorOf(FIELDS[n]!);
  return v.object(props);
}
const schemaOf = (variants: Variant[]): SchemaDefinition<any, any> =>
  defineSchema({ tables: { t: defineTable(v.union(...(variants.map(objectOf) as [GenericValidator, ...GenericValidator[]]))) } });

/** The oracle: some variant has every key of the document, with a value of its type, and none of its required keys missing. */
const matches = (variant: Variant, doc: Record<string, unknown>): boolean => {
  for (const [k, x] of Object.entries(doc)) {
    if (k === "tag") {
      if (variant.tag === null || x !== variant.tag) return false;
      continue;
    }
    if (!variant.fields[k] || !fits(FIELDS[k]!, x)) return false;
  }
  if (variant.tag !== null && !("tag" in doc)) return false;
  return Object.entries(variant.fields).every(([k, f]) => f.optional || k in doc);
};
const accepted = (variants: Variant[], doc: Record<string, unknown>) => variants.some((x) => matches(x, doc));

/** Some field of both documents is stored differently (column class, nullability, or `_json`). */
const storageMoves = (a: ObjectShape, b: ObjectShape): boolean =>
  Object.entries(a.fields).some(([n, f]) => {
    const g = b.fields[n];
    if (!g) return false;
    const x = columnSpecFor(f);
    const y = columnSpecFor(g);
    return (x ? `${x.cls}:${x.nullable}` : "json") !== (y ? `${y.cls}:${y.nullable}` : "json");
  });

function gen(seed: number) {
  const r = prng(seed);
  const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;
  const variants = (): Variant[] => {
    const n = 1 + Math.floor(r() * 4);
    // Tagged (a discriminator), untagged, or mixed: the union is checked member by member either way.
    const tagged = r() < 0.6;
    return Array.from({ length: n }, (_, i) => {
      const fields: Variant["fields"] = {};
      for (const name of NAMES) if (r() < 0.4) fields[name] = { optional: r() < 0.3 };
      return { tag: tagged || r() < 0.3 ? `v${i}` : null, fields };
    });
  };
  const value = (k: Kind): unknown => {
    // Mostly a value of the field's type, sometimes another one.
    if (r() < 0.8) return k === "string" ? pick(["", "x", "yz"]) : k === "number" ? pick([0, 1.5, -3]) : k === "boolean" ? r() < 0.5 : k === "lit:a" ? "a" : k === "lit:b" ? "b" : pick([null, 2]);
    return pick<unknown>(["s", 7, true, null, "a", "b"]);
  };
  // A document built from one variant (so many are accepted), then perturbed: a field dropped, added or retagged.
  const doc = (vs: Variant[]): Record<string, unknown> => {
    const base = pick(vs);
    const d: Record<string, unknown> = {};
    if (base.tag !== null) d.tag = base.tag;
    for (const [n, f] of Object.entries(base.fields)) if (!f.optional || r() < 0.5) d[n] = value(FIELDS[n]!);
    const m = r();
    if (m < 0.15) {
      const keys = Object.keys(d);
      if (keys.length) delete d[pick(keys)];
    } else if (m < 0.35) {
      const n = pick(NAMES);
      d[n] = value(FIELDS[n]!);
    } else if (m < 0.45) d.tag = pick(["v0", "v1", "v2", "v3", "nope"]);
    return d;
  };
  return { r, pick, variants, doc };
}

describe("union tables: property", () => {
  test("a write is accepted exactly when some variant validates it (engine and optimistic mutation)", () => {
    let total = 0;
    let ok = 0;
    for (let seed = 1; seed <= 150; seed++) {
      const g = gen(seed);
      const vs = g.variants();
      const schema = schemaOf(vs);
      const engine = createEngine({ schema, driver: createNodeSqliteDriver() });
      engine.migrate();
      const ls = localSchema(schema.manifest);
      const local = createNodeSqliteDriver();
      prepareLocalDatabase(local, ls);
      const reader = overlayReader(sqlLocalReader(local, ls), ls);
      for (let i = 0; i < 25; i++) {
        const d = g.doc(vs);
        const want = accepted(vs, d);
        const insert = mutationGeneric({ handler: (ctx: any) => ctx.db.insert("t", d) }) as any;
        let server = true;
        try {
          engine.runMutation(insert, {});
        } catch (e) {
          expect((e as { code?: string }).code, `seed ${seed}: ${JSON.stringify(d)}`).toBe("ValidationError");
          server = false;
        }
        let client = true;
        try {
          runLocalMutation(insert, {}, { schema: ls, reader });
        } catch {
          client = false;
        }
        expect({ seed, d, server, client }).toEqual({ seed, d, server: want, client: want });
        total++;
        if (want) ok++;
      }
    }
    // The generator exercises both outcomes.
    expect(ok).toBeGreaterThan(total * 0.3);
    expect(ok).toBeLessThan(total * 0.9);
  });

  test("a change of variants migrates exactly when every stored document matches a new variant", () => {
    let applied = 0;
    let refused = 0;
    for (let seed = 1000; seed <= 1100; seed++) {
      const g = gen(seed);
      const before = g.variants();
      // The new variants: some old ones kept, some fields made optional or required, maybe a new one.
      const after: Variant[] = before
        .filter(() => g.r() < 0.7)
        .map((x) => ({ tag: x.tag, fields: Object.fromEntries(Object.entries(x.fields).map(([n, f]) => [n, { optional: g.r() < 0.2 ? !f.optional : f.optional }])) }));
      if (!after.length || g.r() < 0.3) after.push(...g.variants().slice(0, 1).map((x) => ({ ...x, tag: x.tag === null ? null : "new" })));
      const driver = createNodeSqliteDriver();
      const old = createEngine({ schema: schemaOf(before), driver });
      old.migrate();
      const stored: Record<string, unknown>[] = [];
      for (let i = 0; i < 6; i++) {
        const d = g.doc(before);
        if (!accepted(before, d)) continue;
        old.runMutation(mutationGeneric({ handler: (ctx: any) => ctx.db.insert("t", d) }) as any, {});
        stored.push(d);
      }
      // Ember's storage rule, the same for every table: a field moving between `_json` and a column (a nullable one
      // becoming required in the merged document, say) is refused while the table has data.
      const moves = stored.length > 0 && storageMoves(schemaOf(before).manifest.tables.t!.document, schemaOf(after).manifest.tables.t!.document);
      const want = !moves && stored.every((d) => accepted(after, d));
      let got = true;
      try {
        createEngine({ schema: schemaOf(after), driver }).migrate();
      } catch (e) {
        expect((e as { code?: string }).code, (e as Error).message).toBe("MigrationRefused");
        got = false;
      }
      expect({ seed, before, after, stored, got }).toEqual({ seed, before, after, stored, got: want });
      if (want) applied++;
      else refused++;
    }
    expect(applied).toBeGreaterThan(10);
    expect(refused).toBeGreaterThan(10);
  });
});
