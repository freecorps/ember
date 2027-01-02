import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { expect, test } from "vitest";
import { baseline, measureCatalog, populate, verify } from "../catalog.ts";

test("the control uses the deployed registration, size index and schema dictionary definitions", () => {
  const source = readFileSync(new URL("../../../packages/runtime/src/directory.ts", import.meta.url), "utf8");
  const ddl = source.split("const BUCKET_DDL = [")[1]!.split("];")[0]!;
  for (const sql of baseline) expect(ddl).toContain(sql);
});

test("the same names reproduce page totals and keep the same size index", () => {
  const measure = (layout: "ordinary" | "text" | "compact") => measureCatalog(layout, 1024, 225000);
  const ordinary = measure("ordinary"), text = measure("text"), compact = measure("compact");
  expect(measure("compact")).toEqual(compact);
  expect(ordinary.paired).toBe(0);
  for (const r of [text, compact]) {
    expect(r.verified).toBe(1024);
    expect(r.paired).toBe(1024);
    expect(r.trees._ember_dir_shards_size).toBe(ordinary.trees._ember_dir_shards_size);
    expect(r.bytes).toBeGreaterThan(ordinary.bytes);
  }
  expect(compact.bytes).toBeLessThan(text.bytes);
});

test.each([
  ["compact", "DELETE FROM _ember_dir_schemas WHERE id = 1", "Invalid creation key in _ember_dir_shards"],
  ["compact", "UPDATE _ember_dir_schemas SET version = 'reused' WHERE id = 1", "Invalid creation key in _ember_dir_shards"],
  ["compact", "UPDATE reservations SET initial_version = 2", "Invalid creation key in reservations"],
  ["text", "UPDATE _ember_dir_shards SET creation = 'wrong'", "Invalid creation key in _ember_dir_shards"],
  ["compact", "DELETE FROM reservations", "Missing names"],
  ["ordinary", "UPDATE _ember_dir_shards SET report_epoch = 0", "Invalid registration"],
] as const)("rejects a damaged %s run after %s", (layout, damage, error) => {
  const db = new DatabaseSync(":memory:");
  try {
    const expected = populate(db, layout, 20, 225);
    db.exec(damage);
    expect(() => verify(db, layout, expected)).toThrow(error);
  } finally {
    db.close();
  }
});
