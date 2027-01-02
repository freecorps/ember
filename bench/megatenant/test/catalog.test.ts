import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { expect, test } from "vitest";
import { addIdentities, baseline, measureCatalog, populate, verify } from "../catalog.ts";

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

test.each([0, 10, 100] as const)("matched layouts for %i percent split names", (share) => {
  const control = measureCatalog("ordinary", 1000, 225000, share);
  const inline = measureCatalog("inline", 1000, 225000, share);
  const separate = measureCatalog("separate", 1000, 225000, share);
  for (const run of [inline, separate]) {
    expect(run.verified).toBe(1000);
    expect(run.paired).toBe(10 * share);
    expect(run.trees._ember_dir_shards_size).toBe(control.trees._ember_dir_shards_size);
    expect(run.trees.reservations).toBeGreaterThan(0);
  }
  expect(separate.trees._ember_dir_shards).toBe(control.trees._ember_dir_shards);
  expect(separate.trees.claims).toBe(separate.trees.reservations);
});

test.each(["inline", "separate"] as const)("%s preserves existing registrations and accepts the old insert after adding identity storage", layout => {
  const db = new DatabaseSync(":memory:");
  try {
    const names = populate(db, "ordinary", 20, 225, 0);
    addIdentities(db, layout);
    expect(verify(db, layout, names)).toEqual({ verified: 20, paired: 0 });
    db.exec("INSERT INTO _ember_dir_shards (kind, key, registered_at, gen, origin, malformed) VALUES ('usr','new',1,0,'shard',0)");
    expect(db.prepare("SELECT * FROM _ember_dir_shards WHERE key = 'new'").get()).toEqual({
      kind: "usr", key: "new", registered_at: 1, gen: 0, origin: "shard", malformed: 0,
      schema_id: null, db_size: null, last_write: null, reported_at: null, report_epoch: null, report_seq: null,
      ...(layout === "inline" ? { identity: null } : {}),
    });
    expect(db.prepare("SELECT * FROM reservations").all()).toEqual([]);
  } finally {
    db.close();
  }
});

test.each(["inline", "separate"] as const)("%s retains the initial schema when the report and its dictionary change", layout => {
  const db = new DatabaseSync(":memory:");
  try {
    const names = populate(db, layout, 10, 225, 10);
    // Only the first name was created at version 1. No report references it.
    db.exec("UPDATE _ember_dir_schemas SET version = 'reassigned' WHERE id = 1");
    db.exec("UPDATE _ember_dir_shards SET schema_id = 32 WHERE kind = 'org'");
    names[0]!.current = 32;
    expect(verify(db, layout, names)).toEqual({ verified: 10, paired: 1 });
  } finally {
    db.close();
  }
});

test.each([
  ["separate", "DELETE FROM claims", "Missing names in claims"],
  ["separate", "UPDATE claims SET identity = zeroblob(49)", "Invalid creation key in claims"],
  ["inline", "UPDATE _ember_dir_shards SET identity = NULL WHERE kind = 'org'", "Invalid creation key in _ember_dir_shards"],
  ["inline", "UPDATE _ember_dir_shards SET identity = zeroblob(49) WHERE kind = 'usr'", "Ordinary name has a creation key"],
  ["separate", "UPDATE reservations SET kind = 'usr'", "Unexpected catalog name in reservations"],
  ["inline", "UPDATE reservations SET identity = zeroblob(48)", "Invalid creation key in reservations"],
] as const)("detects damage in a mixed %s bucket after %s", (layout, damage, error) => {
  const db = new DatabaseSync(":memory:");
  try {
    const names = populate(db, layout, 20, 225, 10);
    db.exec(damage);
    expect(() => verify(db, layout, names)).toThrow(error);
  } finally {
    db.close();
  }
});
