// Property test of union tables (#245, docs/design/union-tables.md): over random variant sets and random documents,
// the engine (and a client's optimistic mutation) accepts a document exactly when some variant validates it, judged
// by an oracle written here from the variants' definitions (not the validator); and the migration planner accepts a
// change of variants (and of the fields' types) exactly when the stored documents allow it: none stored, or no field
// moving storage or changing type other than by a widening or between literal sets, and every document matching one
// of the new variants.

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

type Kind = "string" | "number" | "boolean" | "lit:a" | "lit:b" | "lits" | "nullable" | "id:users" | "id:posts" | "ids:users" | "ids:posts" | "file";
/**
 * One type per field name and schema (a union table stores one type per field): the kinds every variant of a schema
 * draws from. Each field's kind is drawn per seed from its own pool; `file` only ever appears as a change (a stored
 * file id needs a stored file).
 */
type Kinds = Record<string, Kind>;
const POOLS: Record<string, readonly Kind[]> = {
  a: ["string", "id:users"],
  b: ["number", "nullable"],
  c: ["boolean"],
  d: ["lit:a", "lit:b", "lits"],
  e: ["nullable", "number"],
  f: ["string", "ids:users"],
  g: ["number", "lit:b"],
};
const NAMES = Object.keys(POOLS);
/** The type changes a field may take between two schemas: widenings, literal set narrowings, and type changes. */
const CHANGES: Record<Kind, readonly Kind[]> = {
  string: ["id:users", "file", "lit:a"],
  number: ["nullable", "string"],
  boolean: ["string"],
  "lit:a": ["lit:b", "lits"],
  "lit:b": ["lit:a", "lits"],
  lits: ["lit:a", "lit:b"],
  nullable: ["number"],
  "id:users": ["id:posts", "string"],
  "id:posts": ["id:users"],
  "ids:users": ["ids:posts"],
  "ids:posts": ["ids:users"],
  file: ["string"],
};
type Ids = { user: string; post: string };
type Variant = { tag: string | null; fields: Record<string, { optional: boolean }> };

const validatorOf = (k: Kind): GenericValidator => {
  switch (k) {
    case "string":
      return v.string();
    case "number":
      return v.number();
    case "boolean":
      return v.boolean();
    case "lit:a":
      return v.literal("a");
    case "lit:b":
      return v.literal("b");
    case "lits":
      return v.union(v.literal("a"), v.literal("b"));
    case "nullable":
      return v.nullable(v.number());
    case "id:users":
      return v.id("users");
    case "id:posts":
      return v.id("posts");
    case "ids:users":
      return v.array(v.id("users"));
    case "ids:posts":
      return v.array(v.id("posts"));
    case "file":
      return v.file();
  }
};
const fits = (k: Kind, x: unknown, ids: Ids): boolean => {
  switch (k) {
    case "string":
    case "file":
      return typeof x === "string";
    case "number":
      return typeof x === "number";
    case "boolean":
      return typeof x === "boolean";
    case "lit:a":
      return x === "a";
    case "lit:b":
      return x === "b";
    case "lits":
      return x === "a" || x === "b";
    case "nullable":
      return x === null || typeof x === "number";
    case "id:users":
      return x === ids.user;
    case "id:posts":
      return x === ids.post;
    case "ids:users":
      return Array.isArray(x) && x.every((y) => y === ids.user);
    case "ids:posts":
      return Array.isArray(x) && x.every((y) => y === ids.post);
  }
};
const literalSet = (k: Kind) => k === "lit:a" || k === "lit:b" || k === "lits";
/** Every value of `from` is one of `to`, stored the same way: the only widenings the kinds above have. */
const widens = (from: Kind, to: Kind) => to === "lits" && (from === "lit:a" || from === "lit:b");

function objectOf(variant: Variant, kinds: Kinds): GenericValidator {
  const props: Record<string, GenericValidator> = {};
  if (variant.tag !== null) props.tag = v.literal(variant.tag);
  for (const [n, f] of Object.entries(variant.fields)) props[n] = f.optional ? v.optional(validatorOf(kinds[n]!)) : validatorOf(kinds[n]!);
  return v.object(props);
}
const schemaOf = (variants: Variant[], kinds: Kinds): SchemaDefinition<any, any> =>
  defineSchema({
    tables: {
      users: defineTable({ name: v.string() }),
      posts: defineTable({ title: v.string() }),
      t: defineTable(v.union(...(variants.map((x) => objectOf(x, kinds)) as [GenericValidator, ...GenericValidator[]]))),
    },
  });

/** The oracle: some variant has every key of the document, with a value of its type, and none of its required keys missing. */
const matches = (variant: Variant, kinds: Kinds, ids: Ids, doc: Record<string, unknown>): boolean => {
  for (const [k, x] of Object.entries(doc)) {
    if (k === "tag") {
      if (variant.tag === null || x !== variant.tag) return false;
      continue;
    }
    if (!variant.fields[k] || !fits(kinds[k]!, x, ids)) return false;
  }
  if (variant.tag !== null && !("tag" in doc)) return false;
  return Object.entries(variant.fields).every(([k, f]) => f.optional || k in doc);
};
const accepted = (variants: Variant[], kinds: Kinds, ids: Ids, doc: Record<string, unknown>) => variants.some((x) => matches(x, kinds, ids, doc));

/** Some field of both documents is stored differently (column class, nullability, or `_json`). */
const storageMoves = (a: ObjectShape, b: ObjectShape): boolean =>
  Object.entries(a.fields).some(([n, f]) => {
    const g = b.fields[n];
    if (!g) return false;
    const x = columnSpecFor(f);
    const y = columnSpecFor(g);
    return (x ? `${x.cls}:${x.nullable}` : "json") !== (y ? `${y.cls}:${y.nullable}` : "json");
  });
const declared = (vs: Variant[], n: string) => vs.some((x) => Object.hasOwn(x.fields, n));

function gen(seed: number) {
  const r = prng(seed);
  const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;
  const kinds = (): Kinds => Object.fromEntries(NAMES.map((n) => [n, pick(POOLS[n]!)]));
  const changed = (k: Kinds): Kinds => Object.fromEntries(NAMES.map((n) => [n, r() < 0.25 ? pick(CHANGES[k[n]!]) : k[n]!]));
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
  const value = (k: Kind, ids: Ids): unknown => {
    // Mostly a value of the field's type, sometimes another one (an id of the other table among them).
    if (r() < 0.8) {
      switch (k) {
        case "string":
        case "file":
          return pick(["", "x", "yz"]);
        case "number":
          return pick([0, 1.5, -3]);
        case "boolean":
          return r() < 0.5;
        case "lit:a":
          return "a";
        case "lit:b":
          return "b";
        case "lits":
          return pick(["a", "b"]);
        case "nullable":
          return pick([null, 2]);
        case "id:users":
          return ids.user;
        case "id:posts":
          return ids.post;
        case "ids:users":
          return pick([[], [ids.user], [ids.user, ids.user]]);
        case "ids:posts":
          return pick([[], [ids.post]]);
      }
    }
    return pick<unknown>(["s", 7, true, null, "a", "b", ids.user, ids.post, [ids.post], ["s"]]);
  };
  // A document built from one variant (so many are accepted), then perturbed: a field dropped, added or retagged.
  const doc = (vs: Variant[], ks: Kinds, ids: Ids): Record<string, unknown> => {
    const base = pick(vs);
    const d: Record<string, unknown> = {};
    if (base.tag !== null) d.tag = base.tag;
    for (const [n, f] of Object.entries(base.fields)) if (!f.optional || r() < 0.5) d[n] = value(ks[n]!, ids);
    const m = r();
    if (m < 0.15) {
      const keys = Object.keys(d);
      if (keys.length) delete d[pick(keys)];
    } else if (m < 0.35) {
      const n = pick(NAMES);
      d[n] = value(ks[n]!, ids);
    } else if (m < 0.45) d.tag = pick(["v0", "v1", "v2", "v3", "nope"]);
    return d;
  };
  return { r, pick, kinds, changed, variants, doc };
}

/** One user and one post, for the id fields. */
function seedIds(engine: ReturnType<typeof createEngine>): Ids {
  const user = engine.runMutation(mutationGeneric({ handler: (ctx: any) => ctx.db.insert("users", { name: "u" }) }) as any).value as string;
  const post = engine.runMutation(mutationGeneric({ handler: (ctx: any) => ctx.db.insert("posts", { title: "p" }) }) as any).value as string;
  return { user, post };
}

describe("union tables: property", () => {
  test("a write is accepted exactly when some variant validates it (engine and optimistic mutation)", () => {
    let total = 0;
    let ok = 0;
    for (let seed = 1; seed <= 150; seed++) {
      const g = gen(seed);
      const ks = g.kinds();
      const vs = g.variants();
      const schema = schemaOf(vs, ks);
      const engine = createEngine({ schema, driver: createNodeSqliteDriver() });
      engine.migrate();
      const ids = seedIds(engine);
      const ls = localSchema(schema.manifest);
      const local = createNodeSqliteDriver();
      prepareLocalDatabase(local, ls);
      const reader = overlayReader(sqlLocalReader(local, ls), ls);
      for (let i = 0; i < 25; i++) {
        const d = g.doc(vs, ks, ids);
        const want = accepted(vs, ks, ids, d);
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

  test("a change of variants (and of field types) migrates exactly when the stored documents allow it", () => {
    let applied = 0;
    let refused = 0;
    let typeChanges = 0;
    for (let seed = 1000; seed <= 1150; seed++) {
      const g = gen(seed);
      const ksBefore = g.kinds();
      const before = g.variants();
      // The new variants: some old ones kept, some fields made optional or required, maybe a new one; and some
      // fields' types changed (a literal set narrowed or widened, a string becoming an id or a file, an id of
      // another table, an id inside a `_json` array).
      const ksAfter = g.changed(ksBefore);
      const after: Variant[] = before
        .filter(() => g.r() < 0.7)
        .map((x) => ({ tag: x.tag, fields: Object.fromEntries(Object.entries(x.fields).map(([n, f]) => [n, { optional: g.r() < 0.2 ? !f.optional : f.optional }])) }));
      if (!after.length || g.r() < 0.3) after.push(...g.variants().slice(0, 1).map((x) => ({ ...x, tag: x.tag === null ? null : "new" })));
      const driver = createNodeSqliteDriver();
      const old = createEngine({ schema: schemaOf(before, ksBefore), driver });
      old.migrate();
      const ids = seedIds(old);
      const stored: Record<string, unknown>[] = [];
      for (let i = 0; i < 6; i++) {
        const d = g.doc(before, ksBefore, ids);
        if (!accepted(before, ksBefore, ids, d)) continue;
        old.runMutation(mutationGeneric({ handler: (ctx: any) => ctx.db.insert("t", d) }) as any, {});
        stored.push(d);
      }
      // Ember's rules, the same for every table, refuse while the table has data: a field moving between `_json` and
      // a column (a nullable one becoming required in the merged document, say), and a field of both schemas whose
      // type changes other than by a widening or between two literal sets (the only change checked row by row).
      const moves = storageMoves(schemaOf(before, ksBefore).manifest.tables.t!.document, schemaOf(after, ksAfter).manifest.tables.t!.document);
      const retyped = NAMES.some(
        (n) => declared(before, n) && declared(after, n) && ksBefore[n] !== ksAfter[n] && !widens(ksBefore[n]!, ksAfter[n]!) && !(literalSet(ksBefore[n]!) && literalSet(ksAfter[n]!)),
      );
      if (retyped) typeChanges++;
      const want = stored.length === 0 || (!moves && !retyped && stored.every((d) => accepted(after, ksAfter, ids, d)));
      let got = true;
      try {
        createEngine({ schema: schemaOf(after, ksAfter), driver }).migrate();
      } catch (e) {
        expect((e as { code?: string }).code, (e as Error).message).toBe("MigrationRefused");
        got = false;
      }
      expect({ seed, ksBefore, ksAfter, before, after, stored, got }).toEqual({ seed, ksBefore, ksAfter, before, after, stored, got: want });
      if (want) applied++;
      else refused++;
    }
    expect(applied).toBeGreaterThan(10);
    expect(refused).toBeGreaterThan(10);
    expect(typeChanges).toBeGreaterThan(10);
  });
});
