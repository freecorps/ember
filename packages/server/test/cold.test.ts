// The archive's side in the shard (`src/cold.ts`, #222, docs/design/cold-tier.md §7): which groups go, that a row is on one side at any
// moment, and what is said of a row that has left. The files are strings here; R2 and the turns are the runtime's (runtime `test/cold.test.ts`).
import { describe, expect, test } from "vitest";
import { checkImportDoc, countRefs, createEngine, defineSchema, defineTable, defineTriggers, docDigest, DocSetHash, groupsOfLines, makeIdMicros, planMigration, readLine, seededRandom, v, writeRetained } from "../src/index.ts";
import { decodeJson } from "@freecorps/ember-values";
import { COLD_LIMITS, finishMove, idHash } from "../src/cold.ts";
import { countMoved } from "../src/fine.ts";
import { recountFiles } from "../src/rebuild.ts";
import { readStorage, rowidOf, timeOf } from "../src/storage.ts";
import { archive, at, DAY, error, FORMATS, groupsNow, NOW, shards, shop, type T } from "./cold-shard.ts";
import { addFile, prng } from "./fixtures.ts";

const TABLES = ["orders", "lines", "notes", "carts"];

const ORDER = { org: v.string(), status: v.string(), closedAt: v.optional(v.number()), n: v.optional(v.number()), scan: v.optional(v.file()), text: v.optional(v.string()) };
/** The orders of `shop` with other fields; `retain`: with its rule too. */
const orders = (extra: object = {}, retain = false) => {
  const t = defineTable({ ...ORDER, ...extra }).shard("org", "org").index("by_status_closed", ["status", "closedAt"]);
  return retain ? t.retain({ hot: "30d", by: "closedAt", where: { status: "closed" } } as any) : t;
};

function order(t: T, age: number, lines = 2, more: object = {}) {
  return t.tx((db: any) => {
    const id = db.insert("orders", { org: "a", status: "open", ...more });
    const ids = Array.from({ length: lines }, (_, qty) => db.insert("lines", { org: "a", order: id, qty }));
    for (const line of ids) db.insert("notes", { org: "a", line });
    db.patch(id, { status: "closed", closedAt: NOW - age });
    return id as string;
  }).value;
}
const docs = (t: T, table: string): any[] => t.run((db) => db.query(table).collect()).value as any[];
const hash = (all: Iterable<Record<string, unknown>>) => {
  const h = new DocSetHash();
  for (const d of all) h.add(d);
  return { count: h.count, sum: h.sum };
};
/** The documents of a file that count. */
const inFile = (a: { file: { upto: number }; text: string }) => a.text.split("\n").slice(0, a.file.upto).map((l) => readLine(l));

describe.each(FORMATS)("%s", (_, opts) => {
  test("whole groups leave in the order of `by`, and shard and file together hold what the shard held", () => {
    const t = at(shop, opts);
    const ages = [40, 31, 30, 29, 90, 0];
    const ids = ages.map((d) => order(t, d * DAY));
    t.insert("orders", { org: "a", status: "open", closedAt: NOW - 99 * DAY });
    t.insert("orders", { org: "a", status: "closed" });
    const before = TABLES.map((x) => docs(t, x));
    const a = archive(t, { turn: 1 });
    expect(inFile(a).filter((x) => x.table === "orders").map((x) => x.doc._id)).toEqual([ids[4], ids[0], ids[1], ids[2]]);
    expect(inFile(a).slice(0, 5).map((x) => x.table)).toEqual(["orders", "lines", "lines", "notes", "notes"]);
    expect(a.file).toMatchObject({ state: "done", table: "orders", by: "closedAt", where: { status: "closed" }, rows: 20, upto: 20, lo: NOW - 90 * DAY, hi: NOW - 30 * DAY });
    TABLES.forEach((x, i) => expect([x, hash([...docs(t, x), ...inFile(a).filter((r) => r.table === x).map((r) => r.doc)])]).toEqual([x, hash(before[i]!)]));
    expect(hash(inFile(a).map((r) => r.doc))).toEqual({ count: 20, sum: a.file.sum });
    expect(docs(t, "orders").length).toBe(4);
    // Subscribers and indexes hear of each row, as of a delete.
    expect(a.changes.map((c) => [c.table, c.id, c.after])).toEqual(inFile(a).map((r) => [r.table, r.doc._id, null]));
    expect(t.sql(`SELECT count(*) AS n FROM "orders"`)[0]!.n).toBe(4);
    expect(groupsNow(t)).toEqual([]);
  });

  test("a row that has left is not taken for a deleted one, and no write finds a way around it", () => {
    // (Not any id of classic storage can be given to an insert: some are no time of today's ids.)
    const t = at(shop, { ...opts, random: seededRandom(1) });
    const id = order(t, 40 * DAY);
    const [line] = docs(t, "lines");
    const cart = t.insert("carts", { org: "a", order: id });
    const never = t.insert("orders", { org: "a", status: "open" });
    t.del(never);
    archive(t);
    const archived = { code: "ArchivedDocument", data: { table: "orders", id } };
    expect(error(() => t.run((db) => db.get(id as never)))).toEqual(archived);
    expect(error(() => t.tx((db) => void db.get(id as never)))).toEqual(archived);
    expect(t.run((db) => [db.get(never as never), db.get(cart as never)]).value).toEqual([null, expect.objectContaining({ order: id })]);
    const frozen = (table: string, id: string | null) => ({ code: "RetainedRowImmutable", data: { table, id, root: null } });
    expect(error(() => t.patch(id, { n: 1 }))).toEqual(frozen("orders", id));
    expect(error(() => t.tx((db) => db.replace(id as never, { org: "a", status: "x" } as never)))).toEqual(frozen("orders", id));
    expect(error(() => t.del(line._id))).toEqual(frozen("lines", line._id));
    expect(error(() => t.tx((db: any) => db.increment(id, "n", 1)))).toEqual(frozen("orders", id));
    expect(error(() => t.insert("lines", { org: "a", order: id, qty: 1 }))).toEqual(frozen("lines", null));
    expect(error(() => t.insert("lines", { org: "a", order: never, qty: 1 }))).toMatchObject({ code: "ParentNotFound" });
    expect(error(() => t.tx((db: any) => db.insert("orders", { org: "a", status: "open" }, { id })))).toEqual({ code: "DocumentExists", data: { table: "orders", id } });
  });
});

test("a row whose parent left before the tables were a group stays, as frozen as the group: only writeRetained reaches it", () => {
  const loose = defineSchema({ shards, tables: { ...shop.tables, lines: defineTable({ org: v.string(), order: v.id("orders"), qty: v.any() }).shard("org", "org") } });
  const before = at(loose);
  const id = order(before, 40 * DAY, 1);
  archive(before);
  const t = at(shop, { driver: before.driver });
  const [line, note] = [docs(t, "lines")[0]._id, docs(t, "notes")[0]._id];
  const write = (f: (db: any) => unknown) => error(() => t.tx(f));
  const frozen = (table: string, row: string) => ({ code: "RetainedRowImmutable", data: { table, id: row, root: id } });
  expect([write((db) => db.patch(line, {})), write((db) => db.delete(line)), write((db) => db.patch(note, {}))]).toEqual([frozen("lines", line), frozen("lines", line), frozen("notes", note)]);
  expect(write((db) => writeRetained({ db }, () => db.insert("lines", { org: "a", order: id, qty: 1 })))).toMatchObject({ code: "RetainedRowImmutable", data: { id: null } });
  // Nor is anything put below the row that stayed.
  const under = (db: any) => db.insert("notes", { org: "a", line });
  expect([write(under), write((db) => writeRetained({ db }, () => under(db)))]).toEqual([1, 2].map(() => ({ code: "RetainedRowImmutable", data: { table: "notes", id: null, root: id } })));
  const alone = before.tx((db: any) => {
    const gone = db.insert("lines", { org: "a", order: id, qty: 0 });
    const n = db.insert("notes", { org: "a", line: gone });
    db.delete(gone);
    return n;
  }).value;
  expect(write((db) => writeRetained({ db }, () => db.patch(alone, { line })))).toEqual(frozen("notes", alone));
  expect(write((db) => writeRetained({ db }, () => (db.patch(line, { qty: 5 }), db.delete(note), db.delete(line))))).toBe("written");
  // One whose parent is simply gone is as free as before.
  const open = order(t, 0, 1);
  const [left] = docs(t, "lines");
  t.patch(open, { n: 1 });
  t.del(open);
  expect(write((db) => db.patch(left._id, { qty: 2 }))).toBe("written");
});

test("an engine that was just made finds the rows, whichever way its first call goes", () => {
  const t = at();
  const id = order(t, 40 * DAY);
  const woken = () => createEngine({ schema: shop, driver: t.driver, now: () => NOW, shardName: () => "org:a" }).cold;
  expect(woken().next(t.rule, NOW)?.id).toBe(id);
  const { groups } = woken().read(t.rule, NOW, null, { rows: 100, chars: Infinity }, () => {});
  expect(groups.map((g) => [g.id, g.lines.length])).toEqual([[id, 5]]);
  const file = t.driver.transaction(() => woken().claim(t.rule, "c/x", NOW));
  t.driver.transaction(() => woken().written(file, groups, { bytes: 1, size: 1 }, NOW));
  expect(t.driver.transaction(() => woken().move(file, groups, groups[0]!.lines.map((l) => docDigest(readLine(l).doc)), NOW))).toMatchObject({ moved: 5, ended: false });
});

test("each file says which shapes its documents had, written once", () => {
  const t = at();
  for (const age of [40, 41]) {
    order(t, age * DAY);
    archive(t);
  }
  const shapes = t.sql(`SELECT f.id, s.shape FROM _ember_cold f JOIN _ember_cold_shapes s ON s.id = f.shape`);
  expect(shapes.length).toBe(2);
  expect(t.sql(`SELECT id FROM _ember_cold_shapes`).length).toBe(1);
  const { orders, lines, notes } = shop.manifest.tables;
  expect(decodeJson(String(shapes[0]!.shape))).toEqual({
    orders: { document: orders!.document },
    lines: { document: lines!.document, within: ["orders", "order"] },
    notes: { document: notes!.document, within: ["lines", "line"] },
  });
});

test("the values of a document are the same in the file, also the odd ones", () => {
  const t = at();
  const random = prng(5);
  const odd = [-0, 0, NaN, Infinity, -Infinity, 1e-320, 2 ** 53, 9_007_199_254_740_993n, -1n, null, "", "a\nb\u2028\u0000\"\\", "🜁", new Uint8Array([0, 255]), [], {}, { "": 1, a: [null, { b: 1n }] }];
  const value = (): unknown => (random() < 0.7 ? odd[Math.floor(random() * odd.length)] : random() < 0.5 ? [value(), value()] : { x: value(), y: value() });
  const id = order(t, 40 * DAY, 0);
  t.driver.exec(`UPDATE "orders" SET "status" = 'open'`);
  for (let i = 0; i < 300; i++) t.insert("lines", { org: "a", order: id, qty: value() });
  t.driver.exec(`UPDATE "orders" SET "status" = 'closed'`);
  const before = docs(t, "lines");
  const a = archive(t);
  expect(a.ended).toBe(false);
  const after = inFile(a).filter((r) => r.table === "lines").map((r) => r.doc);
  expect(after.length).toBe(300);
  after.forEach((d, i) => expect(d).toStrictEqual(before[i]));
  expect(hash(after)).toEqual(hash(before));
});

test("a shard that dies between two turns goes on from the file, and no row is on both sides", () => {
  const t = at();
  for (let i = 0; i < 6; i++) order(t, (40 + i) * DAY);
  const before = TABLES.map((x) => docs(t, x));
  const cut = archive(t, { turn: 2, stop: 2 });
  expect([cut.file.state, cut.file.upto, docs(t, "orders").length]).toEqual(["moving", 20, 2]);
  const both = () => TABLES.map((x) => hash([...docs(t, x), ...cut.text.split("\n").slice(0, t.cold.files("moving", "done")[0]!.upto).map(readLine).filter((r) => r.table === x).map((r) => r.doc)]));
  expect(both()).toEqual(before.map(hash));
  // Another start: the file is all there is.
  const [file] = t.cold.files("moving");
  const left = groupsOfLines(cut.text.split("\n").slice(file!.upto), "orders", "closedAt");
  const r = t.driver.transaction(() => t.cold.move(file!, left, left.flatMap((g) => g.lines.map((l) => docDigest(readLine(l).doc))), t.clock.now));
  expect([r.ended, r.moved, docs(t, "orders").length]).toEqual([false, 10, 0]);
  expect(both()).toEqual(before.map(hash));
  expect(t.cold.files("moving")[0]!.sum).toBe(hash(cut.text.trim().split("\n").map((l) => readLine(l).doc)).sum);
});

describe("a group that is not as its lines say ends the file there", () => {
  const cases: Array<[string, (t: T, ids: string[]) => void]> = [
    ["a row changed", (t) => t.driver.exec(`UPDATE "orders" SET "n" = 7 WHERE "closedAt" = ?`, NOW - 41 * DAY)],
    ["a row below changed", (t, [, b]) => t.driver.exec(`UPDATE "lines" SET "org" = 'b' WHERE "order" = ?`, b!)],
    ["a row more", (t, [, b]) => { t.driver.exec(`UPDATE "orders" SET "status" = 'open'`); t.insert("lines", { org: "a", order: b!, qty: 9 }); t.driver.exec(`UPDATE "orders" SET "status" = 'closed'`); }],
    ["a row less", (t, [, b]) => t.driver.exec(`DELETE FROM "notes" WHERE "line" IN (SELECT "_id" FROM "lines" WHERE "order" = ?)`, b!)],
    ["no row at all", (t, [, b]) => t.driver.exec(`DELETE FROM "orders" WHERE "_id" = ?`, b!)],
    ["held since", (t, [, b]) => t.cold.hold(b!, NOW + DAY, "restored")],
  ];
  test.each(cases)("%s", (_, change) => {
    const t = at();
    const ids = [42, 41, 40].map((d) => order(t, d * DAY));
    const groups = groupsNow(t);
    change(t, ids);
    const a = archive(t, { groups });
    expect([a.ended, a.file.state, a.file.rows, a.file.upto, a.file.hi]).toEqual([true, "done", 15, 5, NOW - 42 * DAY]);
    expect(docs(t, "orders").map((d) => d._id)).toContain(ids[2]);
    expect(error(() => t.run((db) => db.get(ids[0] as never)))).toMatchObject({ code: "ArchivedDocument" });
  });

  test("a longer time since, and nothing has left: the file is given up", () => {
    const t = at();
    order(t, 40 * DAY);
    const groups = groupsNow(t);
    t.clock.now -= 11 * DAY;
    const a = archive(t, { groups });
    expect([a.ended, a.file.state, a.file.upto]).toEqual([true, "gone", 0]);
    expect(t.cold.holds("orders")).toBe(false);
    const times = (file: typeof a.file) => [...t.cold.times(file, (s, ...p) => t.sql(s, ...p))];
    expect(times(a.file)).toEqual([NOW - 40 * DAY]);
    t.cold.forget([a.file.id]);
    expect(t.cold.files("gone")).toEqual([]);
    // Another file may get its number, and has times of its own.
    expect(t.sql("SELECT * FROM _ember_cold_times")).toEqual([]);
    order(t, 50 * DAY);
    const b = archive(t);
    expect([b.file.id, times(b.file)]).toEqual([a.file.id, [NOW - 50 * DAY]]);
  });
});

describe("when the next row is old enough", () => {
  test("is known from the index, past the rows that are held", () => {
    const t = at();
    expect(t.cold.next(t.rule, NOW)).toBeNull();
    const [a, b] = [order(t, 10 * DAY), order(t, 5 * DAY)];
    t.insert("orders", { org: "a", status: "open", closedAt: 0 });
    expect(t.cold.next(t.rule, NOW)).toEqual({ at: NOW + 20 * DAY, id: a });
    t.cold.hold(a, NOW + 90 * DAY, "restored");
    expect(t.cold.next(t.rule, NOW)).toEqual({ at: NOW + 25 * DAY, id: b });
    t.cold.hold(b, NOW + 80 * DAY, "restored");
    expect(t.cold.next(t.rule, NOW)).toEqual({ at: NOW + 80 * DAY, id: b });
    expect(t.cold.next(t.rule, NOW + 85 * DAY)!.id).toBe(b);
  });

  test("not while an index that finds the rows is being built", () => {
    const t = at();
    order(t, 40 * DAY);
    const staged = { orders: "by_status_closed", lines: "by_order", notes: "by_line" };
    for (const [table, index] of Object.entries(staged)) {
      const isStaged = (x: string, i: string) => x === table && i === index;
      const was = (t.cold as any).d.isStaged;
      (t.cold as any).d.isStaged = isStaged;
      expect(t.cold.next(t.rule, NOW)).toBeNull();
      (t.cold as any).d.isStaged = was;
    }
    expect(t.cold.next(t.rule, NOW)).not.toBeNull();
  });
});

test("pages of groups, and one that does not fit in a file stays", () => {
  const t = at();
  const ids = [45, 44, 43, 42].map((d) => order(t, d * DAY));
  const big = order(t, 50 * DAY, 0);
  t.driver.exec(`UPDATE "orders" SET "status" = 'open' WHERE "_id" = ?`, big);
  t.tx((db: any) => { for (let qty = 0; qty < COLD_LIMITS.rows; qty++) db.insert("lines", { org: "a", order: big, qty }); });
  t.driver.exec(`UPDATE "orders" SET "status" = 'closed' WHERE "_id" = ?`, big);
  const tooBig: string[] = [];
  const got: string[] = [];
  for (let cursor: Uint8Array | null = null; ; ) {
    const page = t.cold.read(t.rule, NOW, cursor, { rows: 6, chars: Infinity }, (id) => tooBig.push(id));
    got.push(page.groups.map((g) => g.id).join());
    if (!(cursor = page.cursor)) break;
  }
  expect([got.filter(Boolean), tooBig]).toEqual([[`${ids[0]},${ids[1]}`, `${ids[2]},${ids[3]}`], [big]]);
});

describe.each(FORMATS)("large documents, %s", (_, opts) => {
  /** The characters that each statement gave, by the most. */
  const watched = (t: T) => {
    const { exec } = t.driver;
    const seen = { most: 0 };
    t.driver.exec = (sql, ...p) => {
      const r = exec.call(t.driver, sql, ...p);
      seen.most = Math.max(seen.most, r.rows.reduce((n, row) => n + Object.values(row).reduce<number>((m, x) => m + (typeof x === "string" ? x.length : 0), 0), 0));
      return r;
    };
    return seen;
  };

  test("are read a few at a time, and a page ends with them", () => {
    const t = at(shop, opts);
    // (SQLite counts the characters of a text up to its first NUL.)
    const text = `\0${"x".repeat(400_000)}`;
    const ids = Array.from({ length: 12 }, (_, i) => order(t, (60 - i) * DAY, 1, { text }));
    const seen = watched(t);
    expect(t.cold.next(t.rule, NOW)!.id).toBe(ids[0]);
    const page = t.cold.read(t.rule, NOW, null, { rows: 250, chars: 1_000_000 }, () => {});
    expect(page.groups.map((g) => g.id)).toEqual(ids.slice(0, 3));
    expect(seen.most).toBeLessThan(500_000);
    const a = archive(t, { turn: 1 });
    expect([a.file.upto, docs(t, "orders").length, inFile(a)[0]!.doc.text]).toEqual([36, 0, text]);
  });

  test("a group of too many characters is given up before it is all read", () => {
    const t = at(shop, opts);
    const big = t.tx((db: any) => {
      const id = db.insert("orders", { org: "a", status: "open" });
      for (let i = 0; i < 40; i++) db.insert("lines", { org: "a", order: id, qty: "x".repeat(400_000) });
      db.patch(id, { status: "closed", closedAt: NOW - 50 * DAY });
      return id;
    }).value;
    const other = order(t, 40 * DAY, 1);
    const seen = watched(t);
    const tooBig: string[] = [];
    const first = t.cold.read(t.rule, NOW, null, { rows: 250, chars: 1_000_000 }, (id) => tooBig.push(id));
    expect([first.groups, tooBig, seen.most < 500_000]).toEqual([[], [big], true]);
    expect(t.cold.read(t.rule, NOW, first.cursor, { rows: 250, chars: 1_000_000 }, () => {}).groups.map((g) => g.id)).toEqual([other]);
  });
});

/** The lines of a file as groups, and `restore` of those that `which` names. */
const back = (t: T, a: { file: { id: number }; text: string }, which: (id: string) => boolean = () => true, until = t.clock.now + 7 * DAY) => {
  const file = t.cold.files("moving", "done").find((f) => f.id === a.file.id)!;
  return t.driver.transaction(() => t.cold.restore(file, groupsOfLines(a.text.split("\n"), "orders", "closedAt").filter((g) => which(g.id)), until, t.clock.now));
};

/** The file is written again without the groups that `gone` names, and what counts no more. */
const again = (t: T, id: number, text: string, gone: (id: string) => boolean = () => false, key = "cold/again") => {
  const file = t.cold.file(id)!;
  const there = t.cold.counting(file, groupsOfLines(text.split("\n").slice(0, file.upto), "orders", "closedAt"));
  const kept = there.filter((g) => !gone(g.id));
  const next = kept.map((g) => `${g.lines.join("\n")}\n`).join("");
  const to = kept.length ? t.driver.transaction(() => t.cold.claimAgain(file, key, t.clock.now)) : null;
  const { sum } = hash(kept.flatMap((g) => g.lines.map((l) => readLine(l).doc)));
  const r = t.driver.transaction(() => t.cold.rewritten(file, to, kept, there.filter((g) => gone(g.id)), { bytes: next.length, size: next.length, sum }, t.clock.now));
  return { ...r, text: next };
};

describe.each(FORMATS)("erased rows, %s", (_, opts) => {
  test("are nowhere, and the others count as before, in a file that has nothing else", () => {
    const t = at(shop, opts);
    const file = addFile(t.driver, 1);
    const ids = [60, 50, 40].map((d) => order(t, d * DAY, 2, { scan: file }));
    const named = () => [t.cold.refs(file), t.sql(`SELECT "refcount" AS n FROM "_files"`)[0]!.n];
    const a = archive(t);
    expect(named()).toEqual([3, 3]);
    const times = () => [...t.cold.times(t.cold.file(a.file.id)!, (sql, ...p) => t.driver.exec(sql, ...p).rows)];
    expect(times().length).toBe(3);
    const r = again(t, a.file.id, a.text, (id) => id === ids[0]);
    expect([r.rows, named()]).toEqual([5, [2, 2]]);
    expect(r.changes.map((c) => [c.table, c.before?._id === c.id, c.after])).toEqual(["orders", "lines", "lines", "notes", "notes"].map((x) => [x, true, null]));
    expect(t.run((db) => db.get(ids[0] as never)).value).toBeNull();
    expect(error(() => t.run((db) => db.get(ids[1] as never)))).toMatchObject({ code: "ArchivedDocument" });
    const now = t.cold.file(a.file.id)!;
    expect(now).toMatchObject({ key: "cold/again", rows: 10, upto: 10, back: 0, lo: NOW - 50 * DAY, hi: NOW - 40 * DAY, sum: hash(inFile({ file: now, text: r.text }).map((x) => x.doc)).sum });
    expect(times()).toEqual([NOW - 50 * DAY, NOW - 40 * DAY]);
    expect(t.cold.wrong(now, r.text.trim().split("\n").map(readLine).map((x) => ({ table: x.table, id: x.doc._id })))).toBeUndefined();
    expect(t.cold.files("gone").map((f) => [f.key, f.bytes])).toEqual([["cold/x", a.text.length]]);
    // What stays can still come back, and be erased.
    expect(back(t, { file: a.file, text: r.text }, (id) => id === ids[1]).rows).toBe(5);
    expect([again(t, a.file.id, r.text, () => true).rows, named(), t.cold.readable(), docs(t, "orders").map((d) => d._id)]).toEqual([5, [0, 1], [], [ids[1]]]);
  });

  test("of a table that the schema has no more", () => {
    const t = at(shop, opts);
    const file = addFile(t.driver, 1);
    order(t, 40 * DAY, 1, { scan: file });
    const a = archive(t);
    const next = at(defineSchema({ shards, tables: { carts: defineTable({ org: v.string() }).shard("org", "org") } }) as never, { ...opts, driver: t.driver }) as T;
    expect([again(next, a.file.id, a.text, () => true), next.cold.refs(file), t.sql(`SELECT "refcount" AS n FROM "_files"`)[0]!.n]).toMatchObject([{ rows: 3, changes: [] }, 0, 0]);
  });
});

test("a file with lines that count no more is written again without them, some time after the last change", () => {
  const t = at();
  const ids = [60, 50, 40].map((d) => order(t, d * DAY));
  const a = archive(t);
  expect(t.cold.dirty(Infinity)).toEqual([]);
  t.clock.now += 1000;
  back(t, a, (id) => id === ids[0]);
  expect([t.cold.dirty(NOW + 999).length, t.cold.dirty(NOW + 1000).length]).toEqual([0, 1]);
  const r = again(t, a.file.id, a.text);
  expect([r.changes, r.rows, t.cold.dirty(Infinity), t.cold.file(a.file.id)!.upto]).toEqual([[], 0, [], 10]);
  // One that ended before its last line: that group is still in the shard.
  t.clock.now += 40 * DAY;
  order(t, 0);
  const b = archive(t, { turn: 1, stop: 1 });
  expect(t.cold.dirty(Infinity)).toEqual([]);
  t.driver.transaction(() => t.cold.end(t.cold.files("moving")[0]!, t.clock.now));
  expect(t.cold.dirty(Infinity).map((f) => f.id)).toEqual([b.file.id]);
});

test("no object goes that a file which is read has the name of, and none that the shard names is nobody's", () => {
  const t = at();
  const ids = [60, 50].map((d) => order(t, d * DAY));
  const a = archive(t);
  again(t, a.file.id, a.text, (id) => id === ids[0]);
  expect([t.cold.forgotten(NOW - 1, 9), t.cold.forgotten(NOW, 9)]).toEqual([{ ids: [], keys: [] }, { ids: [2], keys: ["cold/x"] }]);
  expect(t.cold.nameless(["cold/x", "cold/again", "cold/y"])).toEqual(["cold/y"]);
  // As if only the first half of it had been saved.
  t.driver.exec(`UPDATE _ember_cold SET key = 'cold/x' WHERE id = 1`);
  expect(t.cold.forgotten(NOW, 9)).toEqual({ ids: [2], keys: [] });
});

test("a file whose number another one had before begins with nothing of it", () => {
  const t = at();
  const file = addFile(t.driver, 1);
  order(t, 40 * DAY, 0, { scan: file });
  const a = archive(t);
  back(t, a, undefined, NOW);
  t.driver.transaction(() => t.cold.forget(t.cold.forgotten(NOW, 9).ids));
  expect(t.sql(`SELECT * FROM _ember_cold_refs`)).toEqual([]);
  const b = archive(t);
  expect([b.file.id, b.file.upto, t.cold.refs(file)]).toEqual([a.file.id, 1, 1]);
});

describe.each(FORMATS)("restored rows, %s", (name, opts) => {
  /** Every column of every row. (A classic table gives a row another number.) */
  const stored = (t: T) => TABLES.map((x) => t.sql(`SELECT * FROM "${x}"`).map(({ _rowid, ...r }) => JSON.stringify(name === "classic" ? r : { _rowid, ...r }, (_, v) => (v instanceof Uint8Array ? [...v] : v))).sort());

  test("are the rows that left, for whoever reads them, until they leave again", () => {
    const t = at(shop, opts);
    const file = addFile(t.driver, 1);
    const ids = [40, 50, 60, 70].map((d) => order(t, d * DAY, 2, { scan: file, text: "x".repeat(d) }));
    const refs = () => [countRefs(t.driver, shop.manifest, file), t.sql(`SELECT "refcount" AS n FROM "_files"`)[0]!.n];
    const before = stored(t);
    const a = archive(t);
    const some = back(t, a, (id) => id === ids[1] || id === ids[2]);
    expect([some.groups, some.rows, some.moved]).toEqual([2, 10, 0]);
    expect(some.changes.map((c) => [c.table, c.before])).toEqual([1, 2].flatMap(() => ["orders", "lines", "lines", "notes", "notes"].map((x) => [x, null])));
    expect(refs()).toEqual([4, 4]);
    expect(docs(t, "orders").map((d) => d._id).sort()).toEqual([ids[1], ids[2]].sort());
    expect([error(() => t.run((db) => db.get(ids[0] as never))), t.cold.archived(ids[1]!), t.cold.file(a.file.id)]).toMatchObject([{ code: "ArchivedDocument" }, false, { upto: 20, back: 10 }]);
    // Asked for again, nothing comes twice.
    expect(back(t, a, (id) => id === ids[1])).toEqual({ changes: [], groups: 0, rows: 0, moved: 0 });
    expect(back(t, a).rows).toBe(10);
    expect(stored(t)).toEqual(before);
    expect([refs(), t.cold.readable(), t.cold.files("gone").length]).toEqual([[4, 4], [], 1]);
    // They stay for as long as was said, and leave as they did the first time. The file of before counts no more.
    expect([groupsNow(t), t.cold.next(t.rule, t.clock.now)?.at]).toEqual([[], NOW + 7 * DAY]);
    t.clock.now += 8 * DAY;
    const b = archive(t);
    expect([b.file.upto, docs(t, "orders"), refs()]).toEqual([20, [], [4, 4]]);
    expect(b.text).toBe(a.text);
    expect(back(t, b).rows).toBe(20);
    expect(stored(t)).toEqual(before);
  });

  test("from a file that still moves, whose rest leaves all the same", () => {
    const t = at(shop, opts);
    const ids = [40, 50, 60].map((d) => order(t, d * DAY));
    const a = archive(t, { turn: 2, stop: 1 });
    expect(back(t, a, (id) => id === ids[2]).rows).toBe(5);
    expect(back(t, a, (id) => id === ids[1]).rows).toBe(5);
    const [file] = t.cold.files("moving");
    expect([file!.upto, file!.back]).toEqual([10, 10]);
    const rest = groupsOfLines(a.text.split("\n").slice(10), "orders", "closedAt");
    t.driver.transaction(() => (t.cold.move(file!, rest, rest.flatMap((g) => g.lines.map((l) => docDigest(readLine(l).doc))), t.clock.now), t.cold.end(file!, t.clock.now)));
    expect([t.cold.files("done").length, docs(t, "orders").map((d) => d._id).sort()]).toEqual([1, [ids[1], ids[2]].sort()]);
    expect(back(t, a).rows).toBe(5);
    expect(t.cold.files("gone").length).toBe(1);
    // One whose rows are all back when it ends holds nothing either.
    t.clock.now += 8 * DAY;
    const b = archive(t, { turn: 1, stop: 1 });
    expect(back(t, b).rows).toBe(5);
    t.driver.transaction(() => t.cold.end(t.cold.files("moving")[0]!, t.clock.now));
    expect([t.cold.files("done"), t.cold.files("gone").length]).toEqual([[], 2]);
  });
});

test("a restored group is written as any other until its time is over, and leaves as it is then; one that is too large for a file stays frozen", () => {
  const t = at();
  const [id, other] = [50, 40].map((d) => order(t, d * DAY)) as [string, string];
  const a = archive(t);
  back(t, a, (x) => x === id, NOW + DAY);
  const [line, note] = [docs(t, "lines")[0]._id, docs(t, "notes")[1]._id];
  const frozen = { code: "RetainedRowImmutable" };
  t.patch(id, { n: 7 });
  t.patch(line, { qty: 9 });
  t.del(note);
  const added = t.insert("lines", { org: "a", order: id, qty: 3 });
  expect(error(() => t.insert("lines", { org: "a", order: other, qty: 3 }))).toMatchObject(frozen);
  t.clock.now += DAY;
  for (const write of [() => t.patch(id, { n: 8 }), () => t.del(line), () => t.insert("lines", { org: "a", order: id, qty: 3 })]) expect(error(write)).toMatchObject(frozen);
  const b = archive(t);
  expect(inFile(b).map((x) => x.doc)).toMatchObject([{ _id: id, n: 7 }, { _id: line, qty: 9 }, {}, { _id: added }, {}]);
  const large = order(t, 40 * DAY);
  t.driver.transaction(() => t.cold.hold(large, t.clock.now + DAY, "size"));
  expect(error(() => t.patch(large, { n: 1 }))).toMatchObject(frozen);
});

test("a group that is still in the shard is held by any of its rows, and one held already for longer", () => {
  const t = at();
  const id = order(t, 40 * DAY);
  const young = order(t, 0);
  const [note] = docs(t, "notes");
  const hold = (x: string, until: number) => t.driver.transaction(() => t.cold.holdHere(x, until, t.clock.now));
  const cart = t.insert("carts", { org: "a" });
  expect([hold(young, NOW + DAY), hold(cart, NOW + DAY), hold("orders_none", NOW + DAY), hold("x", NOW + DAY)]).toEqual([null, null, null, null]);
  expect(error(() => t.patch(id, { n: 1 }))).toMatchObject({ code: "RetainedRowImmutable" });
  expect(hold(note._id, NOW + DAY)).toBe(id);
  t.patch(id, { n: 0 });
  expect(hold(id, NOW + 2 * DAY)).toBe(id);
  t.clock.now += 1.5 * DAY;
  t.patch(id, { n: 1 });
  expect(groupsNow(t)).toEqual([]);
  // Open for a while, it is not old; it is held for longer all the same.
  t.patch(id, { status: "open" });
  expect(hold(note._id, NOW + 3 * DAY)).toBe(id);
  t.patch(id, { status: "closed" });
  t.clock.now += DAY;
  expect(groupsNow(t)).toEqual([]);
  t.patch(id, { status: "open" });
  t.clock.now += DAY;
  expect(hold(id, NOW + 9 * DAY)).toBeNull();
  t.patch(id, { status: "closed" });
  expect(groupsNow(t).map((g) => g.id)).toEqual([id]);
});

test("a table that the schema has no more: its files are checked as any other, and do not come back", () => {
  const t = at();
  order(t, 40 * DAY);
  const a = archive(t);
  const next = at(defineSchema({ shards, tables: { users: defineTable({ org: v.string() }).shard("org", "org") } }) as never, { driver: t.driver }) as T;
  expect(next.cold.wrong(next.cold.file(a.file.id)!, inFile(a).map((x) => ({ table: x.table, id: x.doc._id })))).toBeUndefined();
  expect(() => back(next, a)).toThrow("the schema has no table orders any more");
  expect(next.cold.file(a.file.id)!.back).toBe(0);
});

test("a file whose number another one had before begins with nothing of it", () => {
  const t = at();
  const file = addFile(t.driver, 1);
  order(t, 40 * DAY, 0, { scan: file });
  const a = archive(t);
  back(t, a, undefined, NOW);
  t.driver.transaction(() => t.cold.forget([a.file.id]));
  expect(t.sql(`SELECT * FROM _ember_cold_refs`)).toEqual([]);
  const b = archive(t);
  expect([b.file.id, b.file.upto, t.cold.refs(file)]).toEqual([a.file.id, 1, 1]);
});

test("no trigger hears of a restored row, and one whose place another has does not come back", () => {
  const seen: string[] = [];
  const triggers = defineTriggers({ orders: (_: any, c: any) => void seen.push(c.operation) } as never);
  const t = at(shop, { triggers });
  const id = order(t, 40 * DAY, 0);
  const a = archive(t);
  seen.length = 0;
  const { _creationTime } = readLine(a.text.split("\n")[0]!).doc;
  t.driver.exec(`INSERT INTO "orders" ("_rowid", "_id", "_creationTime", "org", "status") VALUES (?, 'orders_other', ?, 'a', 'open')`, Math.round(_creationTime * 1000), _creationTime);
  expect(error(() => back(t, a))).toEqual({ code: "DocumentExists", data: { table: "orders", id } });
  // Nothing of it is left.
  expect([t.cold.file(a.file.id)?.back, t.cold.archived(id), t.sql(`SELECT * FROM _ember_cold_held`)]).toEqual([0, true, []]);
  t.driver.exec(`DELETE FROM "orders"`);
  expect([back(t, a).rows, seen]).toEqual([1, []]);
});

/** The document has the place of that time in its table, and the time with it. */
function takePlace(t: T, id: string, time: number) {
  const storage = readStorage((sql, ...p) => t.driver.exec(sql, ...p).rows, "orders");
  const at = rowidOf(storage, time);
  t.driver.exec(`UPDATE "orders" SET "_rowid" = ?, "_creationTime" = ? WHERE "_id" = ?`, at, timeOf(storage, at), id);
}

test("a table that was stored anew since gives a row the place of its time, or the next one that is free", () => {
  const old = at(shop, { tableStorage: "classic" });
  const ids = [40, 50, 60].map((d) => order(old, d * DAY, 1));
  const stay = order(old, 0, 1);
  const a = archive(old);
  const t = at(shop, { driver: old.driver });
  t.engine.upgrade.queue();
  while (!t.engine.upgrade.step().done);
  // One of them finds another document at its time.
  const [first] = a.text.split("\n").map((l) => l && readLine(l).doc) as any[];
  // One came by an import at another time than it has, and one at the time that it gets now.
  const all = a.text.trimEnd().split("\n").map(readLine);
  const [line, note] = ["lines", "notes"].map((x) => all.find((l) => l.table === x)!.doc);
  t.sql(`CREATE TABLE IF NOT EXISTS _import_moved (tbl TEXT NOT NULL, id TEXT NOT NULL, time REAL NOT NULL, at REAL NOT NULL, PRIMARY KEY (tbl, id)) STRICT, WITHOUT ROWID`);
  t.sql(`INSERT OR REPLACE INTO _import_moved VALUES ('lines', '${line!._id}', 5, ${line!._creationTime}), ('notes', '${note!._id}', ${Math.round((note!._creationTime as number) * 4096) / 4096}, ${note!._creationTime})`);
  const came = new Map(t.engine.importer.asTheyCame(all).map((l) => [l.doc._id, l.doc]));
  takePlace(t, stay, first._creationTime);
  const r = back(t, a);
  expect(r.rows).toBe(9);
  const was = new Map(groupsOfLines(a.text.split("\n"), "orders", "closedAt").flatMap((g) => g.lines.map((l) => readLine(l).doc)).map((d) => [d._id, d]));
  let moved = 0;
  for (const [id, d] of was) {
    const { value } = t.run((db) => db.get(id as never)) as { value: any };
    expect(Math.abs(value._creationTime - d._creationTime)).toBeLessThan(0.0015);
    if (value._creationTime !== d._creationTime) moved++;
    expect({ ...value, _creationTime: 0 }).toEqual({ ...d, _creationTime: 0 });
  }
  expect([r.moved, moved > 0]).toEqual([moved, true]);
  // What compares them with a snapshot knows them by the time that they came with.
  for (const { table, doc } of all) expect(t.engine.importer.asTheyCame([{ table, doc: t.run((db) => db.get(doc._id as never)).value as never }])[0]!.doc).toEqual(came.get(doc._id));
  expect(came.get(line!._id)!._creationTime).toBe(5);
  expect(t.run((db: any) => ids.map((id) => db.query("lines").withIndex("by_order", (q: any) => q.eq("order", id)).collect().length)).value).toEqual([1, 1, 1]);
  expect(new Set(t.sql(`SELECT "_rowid" AS r FROM "orders"`).map((x) => x.r)).size).toBe(4);
});

test("a restore that was saved halfway and is undone leaves the times that documents were imported with", () => {
  const old = at(shop, { tableStorage: "classic" });
  const id = order(old, 40 * DAY, 1);
  const [was] = docs(old, "orders");
  const stay = order(old, 0, 1);
  old.sql(`CREATE TABLE _import_moved (tbl TEXT NOT NULL, id TEXT NOT NULL, time REAL NOT NULL, at REAL NOT NULL, PRIMARY KEY (tbl, id)) STRICT, WITHOUT ROWID`);
  old.sql(`INSERT INTO _import_moved VALUES ('orders', '${id}', 5, ${was._creationTime})`);
  const a = archive(old);
  // The table is stored anew, and another document has the place of its time.
  const t = at(shop, { driver: old.driver });
  t.engine.upgrade.queue();
  while (!t.engine.upgrade.step().done);
  takePlace(t, stay, was._creationTime);
  const before = t.sql(`SELECT * FROM _import_moved`);
  const exec = t.driver.exec.bind(t.driver);
  t.driver.exec = ((sql: string, ...p: never[]) => {
    if (sql.includes("taking = NULL")) throw new Error("test: cut");
    return exec(sql, ...p);
  }) as typeof t.driver.exec;
  const groups = groupsOfLines(a.text.split("\n"), "orders", "closedAt");
  expect(() => t.cold.restore(t.cold.file(a.file.id)!, groups, NOW + DAY, t.clock.now)).toThrow("test: cut");
  t.driver.exec = exec;
  expect(t.sql(`SELECT * FROM _import_moved WHERE tbl = 'orders'`)).not.toEqual(before);
  finishMove(t.driver, new Set(TABLES));
  expect(t.sql(`SELECT * FROM _import_moved`)).toEqual(before);
  const next = at(shop, { driver: t.driver });
  expect(next.engine.importer.asTheyCame([readLine(a.text.split("\n")[0]!)])[0]!.doc._creationTime).toBe(5);
  expect(back(next, a).moved).toBeGreaterThan(0);
  expect(next.engine.importer.asTheyCame([{ table: "orders", doc: docs(next, "orders").find((d) => d._id === id) }])[0]!.doc._creationTime).toBe(5);
});

test.each(["boot", "upgrade", "a field that moves to JSON"])("a table that has all its rows in the archive takes them back after it is stored anew: %s", (how) => {
  const old = at(shop, { tableStorage: "classic" });
  const ids = [order(old, 40 * DAY, 0), order(old, 50 * DAY, 1)];
  const a = archive(old);
  expect(old.sql(`SELECT count(*) AS n FROM orders`)).toEqual([{ n: 0 }]);
  let t = at(shop, { driver: old.driver });
  if (how !== "boot") {
    t.engine.upgrade.queue();
    while (!t.engine.upgrade.step().done);
  }
  if (how.startsWith("a field")) t = at(defineSchema({ shards, tables: { ...shop.tables, orders: orders({ n: v.optional(v.union(v.number(), v.null())) }, true) } }) as never, { driver: old.driver }) as T;
  expect(back(t, a).rows).toBe(4);
  expect(docs(t, "orders").map((d) => d._id).sort()).toEqual([...ids].sort());
  for (const d of docs(t, "orders")) expect(t.run((db) => db.get(d._id)).value).toEqual(d);
});

test("a row whose index keys the table would leave out wrongly stays in the archive", () => {
  const by = (field: string) => defineSchema({
    shards,
    tables: { orders: defineTable({ org: v.string(), owner: v.string(), status: v.string(), closedAt: v.optional(v.number()) }).shard("org", field as "org").index("by_owner", ["owner"]).index("by_org", ["org"]).index("by_status_closed", ["status", "closedAt"]).retain({ hot: "30d", by: "closedAt", where: { status: "closed" } }) },
  });
  const old = at(by("org") as never) as T;
  for (const owner of ["a", "z"]) old.patch(old.insert("orders", { org: "a", owner, status: "open" }), { status: "closed", closedAt: NOW - 40 * DAY });
  const a = archive(old);
  const t = at(by("owner") as never, { driver: old.driver }) as T;
  t.engine.upgrade.queue();
  while (!t.engine.upgrade.step().done);
  expect(readStorage((sql, ...p) => t.driver.exec(sql, ...p).rows, "orders").own?.field).toBe("owner");
  expect(() => back(t, a)).toThrow(/orders.owner must be the string "a"/);
  expect(docs(t, "orders")).toEqual([]);
});

test("a row that is new does not get the place of one that came back", () => {
  const old = at();
  order(old, 40 * DAY, 0);
  const a = archive(old);
  const t = at(shop, { driver: old.driver });
  t.clock.now = NOW - 1000;
  order(t, 0, 0);
  back(t, a);
  t.clock.now = NOW;
  for (let i = 0; i < 3; i++) order(t, 0, 0);
  expect(docs(t, "orders").length).toBe(5);
});

test("the status counts what counts, and the holds that hold", () => {
  const t = at();
  const ids = [40, 50, 60].map((d) => order(t, d * DAY));
  const a = archive(t);
  back(t, a, (id) => id === ids[1], NOW + DAY);
  t.driver.transaction(() => t.cold.hold(ids[2]!, NOW + 2 * DAY, "size"));
  const table = { table: "orders", by: "closedAt", files: 1, documents: 10, bytes: expect.any(Number), from: NOW - 60 * DAY, to: NOW - 40 * DAY };
  expect(t.cold.status(NOW)).toEqual({ tables: [table], held: { restored: 1, tooLarge: 1 }, deleting: { files: 0, bytes: 0 } });
  expect(t.cold.status(NOW + DAY)).toMatchObject({ held: { restored: 0, tooLarge: 1 } });
  back(t, a);
  expect(t.cold.status(NOW)).toMatchObject({ tables: [], deleting: { files: 1, bytes: t.cold.files("gone")[0]!.bytes } });
});

test("a file whose documents do not count as the shard says is found out", () => {
  const t = at();
  const ids = [40, 50].map((d) => order(t, d * DAY));
  const a = archive(t);
  const lines = a.text.trim().split("\n").map(readLine).map(({ table, doc }) => ({ table, id: doc._id }));
  const wrong = (of = lines) => t.cold.wrong(t.cold.file(a.file.id)!, of);
  expect([wrong(), wrong(lines.slice(1))]).toEqual([undefined, "it has 9 documents, not 10"]);
  back(t, a, (id) => id === ids[0]);
  expect(wrong()).toBeUndefined();
  // A row on both sides, and one on none.
  t.driver.exec(`INSERT INTO _ember_cold_ids (h, file) VALUES (?, ?)`, idHash(ids[0]!), a.file.id);
  expect(wrong()).toBe("6 of its documents count, not 5");
  t.driver.exec(`UPDATE _ember_cold SET back = 4`);
  const [again] = [at(shop, { driver: t.driver })];
  expect(again.cold.wrong(again.cold.file(a.file.id)!, lines)).toBe(`${ids[0]} is in the shard too`);
});

test("two documents of one hash are in two files, so that each can come back without the other", () => {
  const t = at();
  const ids = [60, 50, 40].map((d) => order(t, d * DAY, 0));
  const groups = groupsNow(t);
  const cut = archive(t, { groups, turn: 1, stop: 1 });
  // As if the first one had the hash of the second.
  t.driver.exec(`INSERT INTO _ember_cold_ids (h, file) VALUES (?, ?)`, idHash(ids[1]!), cut.file.id);
  const move = (gs: typeof groups) => t.driver.transaction(() => t.cold.move(cut.file, gs, gs.flatMap((g) => g.lines.map((l) => docDigest(readLine(l).doc))), NOW));
  expect(move(groups.slice(1))).toEqual({ changes: [], moved: 0, ended: true });
  // Nor in one turn. The others go.
  expect(move([groups[2]!, groups[2]!])).toMatchObject({ moved: 1, ended: true });
  expect(docs(t, "orders").map((d) => d._id)).toEqual([ids[1]]);
});

test("files keep their references: from the archive, after a recount too", () => {
  const t = at();
  const [a, b] = [addFile(t.driver, 1), addFile(t.driver, 2)];
  const id = order(t, 0, 1, { scan: a });
  const [note] = docs(t, "notes");
  t.patch(note._id, { file: b });
  t.insert("orders", { org: "a", status: "open", scan: a });
  t.clock.now += 31 * DAY;
  const counts = () => t.sql(`SELECT "id", "refcount" AS n FROM "_files" ORDER BY "id"`);
  const before = counts();
  expect(before.map((r) => r.n).sort()).toEqual([1, 2]);
  archive(t);
  expect(error(() => t.run((db) => db.get(id as never)))).toMatchObject({ code: "ArchivedDocument" });
  expect(counts()).toEqual(before);
  t.driver.transaction(() => recountFiles(t.driver, shop.manifest));
  expect(counts()).toEqual(before);
  expect([countRefs(t.driver, shop.manifest, a), countRefs(t.driver, shop.manifest, b)]).toEqual([2, 1]);
});

test("no trigger runs, and a mutation that is undone leaves no tables behind", () => {
  const seen: string[] = [];
  const triggers = defineTriggers({ orders: (_: any, c: any) => void seen.push(c.operation) } as never);
  const t = at(shop, { triggers });
  order(t, 40 * DAY);
  seen.length = 0;
  expect(() => t.driver.transaction(() => { t.cold.claim(t.rule, "k", NOW); throw new Error("undone"); })).toThrow("undone");
  expect([t.cold.hasTables(), t.cold.files("writing")]).toEqual([false, []]);
  archive(t);
  expect([seen, docs(t, "orders")]).toEqual([[], []]);
});

test("a shard without an archive pays nothing for an id that is not there", () => {
  const reads = (t: T, id: string) => (t.tx((db) => void db.get(id as never)) as unknown as { usage: { rowsRead: number } }).usage.rowsRead;
  const t = at();
  const id = t.insert("orders", { org: "a", status: "open" });
  t.del(id);
  const plain = reads(t, id);
  order(t, 40 * DAY);
  expect(reads(t, id)).toBe(plain);
  archive(t);
  expect(reads(t, id)).toBe(plain);
});

test("an id made by hand is not in the archive because another one is", () => {
  const t = at();
  for (let i = 0; i < 40; i++) order(t, 40 * DAY, 3);
  archive(t);
  const random = seededRandom(3);
  for (let i = 0; i < 5000; i++) expect(t.cold.archived(makeIdMicros("orders", NOW * 1000 + i, random))).toBe(false);
});

test("nothing is imported into a table that has an archive", () => {
  const t = at();
  order(t, 40 * DAY);
  t.engine.importer.begin({ tables: ["orders"] });
  t.engine.importer.finish();
  archive(t);
  for (const table of ["orders", "notes"]) expect(error(() => t.engine.importer.begin({ tables: [table] }))).toMatchObject({ code: "ImportConflict" });
  expect(error(() => t.engine.importer.begin({ tables: ["carts"] }))).toBe("written");
  // Also once the schema has no `.retain()`.
  const { orders: _, ...rest } = shop.tables as Record<string, any>;
  const later = at(defineSchema({ shards, tables: { ...rest, orders: orders() } }), { driver: t.driver });
  for (const table of ["orders", "lines", "notes"]) expect([table, error(() => later.engine.importer.begin({ tables: [table] }))]).toMatchObject([table, { code: "ImportConflict" }]);
});

describe("a schema that archived documents may not fit", () => {
  const { orders: _, lines, notes, ...rest } = shop.tables as Record<string, any>;
  const line = (extra: object = {}) => defineTable({ org: v.string(), order: v.id("orders"), qty: v.any(), ...extra }).shard("org", "org");
  const refused = (t: T, tables: Record<string, any>, opts: object = {}) => {
    const schema = defineSchema({ shards, tables: { ...rest, orders: orders(), lines, notes, ...tables } });
    return planMigration(t.driver, schema.manifest, schema.indexKinds, { shard: "org:a", compact: true, ...opts }).steps.flatMap((s: any) => (s.op === "refuse" ? [`${s.table}.${s.field ?? ""}`] : []));
  };
  /** A shard whose only orders have left it, so nothing but the archive can refuse. */
  const gone = (schema: any = shop) => {
    const t = at(schema);
    order(t, 40 * DAY);
    archive(t);
    expect(docs(t, "orders")).toEqual([]);
    return t;
  };

  test("is refused, whatever the shard itself has", () => {
    const t = gone();
    const says = (tables: Record<string, any>) => refused(t, tables);
    expect(says({ orders: orders() })).toEqual([]);
    expect(says({ orders: orders({ more: v.optional(v.string()), status: v.union(v.string(), v.null()) }) })).toEqual([]);
    expect(says({ orders: orders({ more: v.string(), closedAt: v.number(), n: v.optional(v.string()) }) })).toEqual(["orders.closedAt", "orders.n", "orders.more"]);
    expect(says({ lines: line({ qty: v.number() }).within("orders", "order") })).toEqual(["lines.qty"]);
    expect(says({ orders: defineTable(v.union(v.object({ org: v.string(), status: v.literal("open") }), v.object({ org: v.string(), status: v.literal("closed"), closedAt: v.number() }))).shard("org", "org") })).toEqual(["orders."]);
    expect(says({ orders: orders({ constructor: v.string() }) })).toEqual(["orders.constructor"]);
    // Another table of the shard is as before, and so is one that this schema does not have.
    expect(says({ carts: defineTable({ org: v.string(), more: v.string() }).shard("org", "org") })).toEqual([]);
    // Refused at boot too, with the reason.
    const next = defineSchema({ shards, tables: { ...rest, lines, notes, orders: orders({ more: v.string() }) } });
    expect(() => at(next, { driver: t.driver })).toThrow(/orders: archived documents may not have more/);
  });

  test("a table of the group stays where its archived rows are found", () => {
    const t = gone();
    expect(refused(t, { lines: line() })).toEqual(["lines."]);
    expect(refused(t, { lines: line({ other: v.optional(v.id("orders")) }).within("orders", "order", { onDelete: "restrict" }) })).toEqual([]);
    expect(refused(t, { orders: orders({ cart: v.id("carts") }).within("carts", "cart" as never) })).toEqual(["orders.", "orders.cart"]);
  });

  test("a field and a table that went come back as they were, or not at all", () => {
    const t = gone();
    const { text: _text, ...fields } = ORDER;
    const without = defineSchema({ shards, tables: { ...rest, notes, lines, orders: defineTable(fields).shard("org", "org") } });
    const later = at(without, { driver: t.driver });
    expect(refused(later, { orders: orders({ text: v.optional(v.number()) }) })).toEqual(["orders.text"]);
    expect(refused(later, { orders: orders() })).toEqual([]);
    const none = at(defineSchema({ shards, tables: { orders: orders() } }), { driver: t.driver });
    expect(refused(none, { lines: line({ order: v.string() }) })).toEqual(["lines.", "lines.order"]);
    expect(refused(none, {})).toEqual([]);
  });

  test("every shape is compared, also those of files that a later schema made, and none of a file that nothing left with", () => {
    const t = gone();
    const wider = defineSchema({ shards, tables: { ...rest, notes, lines, orders: orders({ status: v.union(v.string(), v.null()) }, true) } });
    const later = at(wider, { driver: t.driver });
    later.driver.transaction(() => later.cold.claim(later.rule, "cold/y", NOW));
    expect(refused(later, { orders: orders() })).toEqual([]);
    order(later, 50 * DAY);
    archive(later);
    expect(refused(later, { orders: orders() })).toEqual(["orders.status"]);
  });

  test("encrypted documents are compared as they are stored", () => {
    const sealed = (mode: "optional" | "required") => defineTable(ORDER).shard("org", "org").e2ee({ fields: ["text"], scope: "org", mode } as any);
    const t = gone();
    expect(refused(t, { orders: sealed("optional") })).toEqual([]);
    expect(refused(t, { orders: sealed("required") })).toEqual(["orders._e2ee"]);
  });

  test("encrypted documents stay encrypted, and none of their fields in clear becomes one that is not", () => {
    for (const was of ["optional", "required"] as const) {
      const sealed = (fields: string[], mode: string = was, retain = false) => {
        const t = defineTable(ORDER).shard("org", "org").index("by_status_closed", ["status", "closedAt"]).e2ee({ fields, scope: { kind: "org", field: "org" }, mode } as any);
        return retain ? (t as any).retain({ hot: "30d", by: "closedAt", where: { status: "closed" } }) : t;
      };
      const t = at(defineSchema({ shards, tables: { ...rest, notes, lines, orders: sealed(["text"], was, true) } }) as never) as T;
      const id = t.insert("orders", { org: "a", status: "open", n: 1, ...(was === "required" ? { _e2ee: { __e2ee: 1, alg: "aes-256-gcm", scope: "org:a", epoch: 0, wk: new Uint8Array(80), wkm: "scope-aes-gcm", iv: new Uint8Array(12), ct: new Uint8Array(40), kc: new Uint8Array(32) } } : {}) });
      t.patch(id, { status: "closed", closedAt: NOW - 40 * DAY });
      archive(t);
      expect(docs(t, "orders")).toEqual([]);
      expect(refused(t, { orders: sealed(["text"]) })).toEqual([]);
      expect(refused(t, { orders: sealed(["text", "n"]) })).toEqual(["orders.n"]);
      expect(refused(t, { orders: sealed(["text", "n"], "required") })).toContain("orders.n");
      expect(refused(t, { orders: orders() })).toEqual(["orders._e2ee"]);
    }
  });

  // Each change with the row in the shard, and then in the archive: planTable's rules (migrate.ts) are those of `sealedRefusals`.
  const E2EE = { fields: ["text", "memo"], scope: { kind: "org", field: "org" }, wkms: ["scope-aes-gcm", "hpke-x25519"], blindIndexes: { text: { field: "text", normalize: "exact" } } };
  const table = (mode: string, c: object = {}, f: object = {}, retain = false) => {
    const doc = Object.fromEntries(Object.entries({ ...ORDER, ...WRAP, ...f }).filter(([, x]) => x));
    const t = defineTable(doc as typeof ORDER).shard("org", "org").index("by_status_closed", ["status", "closedAt"]).e2ee({ ...E2EE, mode, ...c } as any);
    return retain ? (t as any).retain({ hot: "30d", by: "closedAt", where: { status: "closed" } }) : t;
  };
  const schemaOf = (t: any) => defineSchema({ shards, tables: { ...rest, notes, lines, orders: t } }) as never;
  const ENVELOPE = { __e2ee: 1, alg: "aes-256-gcm", scope: "org:a", epoch: 0, wk: new Uint8Array(80), wkm: "scope-aes-gcm", iv: new Uint8Array(12), ct: new Uint8Array(40), kc: new Uint8Array(32) };
  /** A shard with one old order, which is encrypted. */
  const encrypted = (mode: string, more: (t: T) => object = () => ({})) => {
    const t = at(schemaOf(table(mode, {}, {}, true))) as T;
    const id = t.insert("orders", { org: "a", status: "open", _e2ee: ENVELOPE, _bi_text: "A".repeat(22), ...more(t) });
    t.patch(id, { status: "closed", closedAt: NOW - 40 * DAY });
    return t;
  };
  const WRAP = { memo: v.optional(v.union(v.literal("a"), v.literal("b"))) };
  test.each([
    ["nothing", {}, {}, []],
    ["a new optional encrypted field", { fields: ["text", "memo", "more"] }, { more: v.optional(v.string()) }, []],
    ["a wider type", {}, { memo: v.optional(v.union(v.literal("a"), v.literal("b"), v.literal("c"))) }, []],
    ["one more way to wrap keys", { wkms: ["scope-aes-gcm", "hpke-x25519", "hpke-x25519-mlkem768"] }, {}, []],
    ["a field that leaves .e2ee()", { fields: ["text"] }, {}, ["memo"]],
    ["another scope", { scope: "org" }, {}, ["_e2ee"]],
    ["one way less to wrap keys", { wkms: ["hpke-x25519"] }, {}, ["_e2ee"]],
    ["another type", {}, { memo: v.optional(v.number()) }, ["memo"]],
    ["a new required encrypted field", { fields: ["text", "memo", "more"] }, { more: v.string() }, ["more"]],
    ["an encrypted field that is required now", {}, { memo: v.union(v.literal("a"), v.literal("b")) }, ["memo"]],
    ["a blind index of another kind", { blindIndexes: { text: { field: "text", normalize: "email" } } }, {}, ["_bi_text"]],
  ] as Array<[string, object, object, string[]]>)("encrypted documents: %s is as in the shard", (_, config, fields, no) => {
    for (const mode of ["optional", "required"]) {
      const t = encrypted(mode);
      const next = { orders: table(mode, config, fields) };
      const says = () => [...new Set(refused(t, next))].sort();
      expect([mode, says()]).toEqual([mode, no.map((f) => `orders.${f}`)]);
      archive(t);
      expect(docs(t, "orders")).toEqual([]);
      expect([mode, says()]).toEqual([mode, no.map((f) => `orders.${f}`)]);
      // Each is one that the guard of a deploy knows (it reads `e2ee`), and says that no data migration mends it.
      const { manifest, indexKinds } = defineSchema({ shards, tables: { ...rest, lines, notes, ...next } });
      const known = planMigration(t.driver, manifest, indexKinds, { shard: "org:a", compact: true }).steps.flatMap((s: any) => (s.op === "refuse" && s.archive && s.e2ee ? [s.field] : []));
      expect([mode, [...new Set(known)].sort()]).toEqual([mode, no]);
      expect(refused(t, next, { e2eeAllow: { migration: true } }).length > 0).toBe(no.length > 0);
      // What the operator gives up for rows in the shard, they may here too.
      const given = _.startsWith("a field that leaves") || _.startsWith("one way less");
      expect(refused(t, next, { e2eeAllow: { downgrade: true } }).length > 0).toBe(no.length > 0 && !given);
    }
  });

  test("encrypted documents: a field that the schema has no more is no reason, and the last file field is one if a file is named", () => {
    for (const mode of ["optional", "required"]) {
      const t = encrypted(mode);
      archive(t);
      expect(refused(t, { orders: table(mode, { fields: ["text"] }, { memo: undefined }) })).toEqual([]);
      expect(refused(t, { orders: table(mode, {}, { scan: undefined }) })).toEqual([]);
      const named = encrypted(mode, (x) => ({ scan: addFile(x.driver, 1) }));
      archive(named);
      expect(refused(named, { orders: table(mode, {}, { scan: undefined }) })).toEqual(["orders._e2ee"]);
    }
  });

  test("encrypted documents: what was allowed for one file does not hide what another refuses", () => {
    const [A, B, C] = ["scope-aes-gcm", "hpke-x25519", "hpke-x25519-mlkem768"];
    const t = at(schemaOf(table("optional", { wkms: [A, B, C] }, {}, true))) as T;
    const old = (x: T) => {
      const id = x.insert("orders", { org: "a", status: "open" });
      x.patch(id, { status: "closed", closedAt: NOW - 40 * DAY });
      archive(x);
    };
    const allowed = (wkms: unknown[]) => {
      const schema = schemaOf(table("optional", { wkms }, {}, true)) as any;
      return at(schema, { driver: t.driver, e2eeAllow: { downgrade: true, version: schema.manifest.version } }) as T;
    };
    const says = (wkms: unknown[]) => refused(t, { orders: table("optional", { wkms }) });
    old(t);
    old(allowed([A, B]));
    allowed([A, C]);
    // Of the first file, C was never given up together with B.
    expect(says([A])).toEqual(["orders._e2ee"]);
    allowed([A]);
    expect(says([A])).toEqual([]);
    // Fewer documents that nobody can open: nothing to allow.
    expect(says([A, B])).toEqual([]);
  });

  test("encrypted documents: a downgrade that the operator allowed is not asked for again", () => {
    const one = { wkms: ["scope-aes-gcm"] };
    for (const [from, to, further] of [
      [["required"], ["optional"], ["optional", { fields: ["text"] }]],
      [["optional"], ["optional", { fields: ["text"] }], ["optional", { fields: ["text"], ...one }]],
      [["optional"], ["optional", one], ["optional", { wkms: ["hpke-x25519"] }]],
    ] as Array<Array<[string, object?]>>) {
      const t = encrypted(from![0]);
      archive(t);
      const schema = schemaOf(table(...to!, {}, true)) as any;
      expect(() => at(schema, { driver: t.driver })).toThrow(/archive/);
      at(schema, { driver: t.driver, e2eeAllow: { downgrade: true, version: schema.manifest.version } });
      const [mode, config] = to!;
      expect(refused(t, { orders: table(mode, config, { extra: v.optional(v.string()) }) })).toEqual([]);
      // Another one is.
      expect(refused(t, { orders: table(...further!) })).not.toEqual([]);
    }
  });
});

describe("what an export and `ember import verify` read", () => {
  const lines = (a: { text: string }) => a.text.trimEnd().split("\n").map(readLine);

  test("the archive's mark is another one after each thing that changes what counts", () => {
    const t = at();
    const [a, b] = [order(t, 41 * DAY), order(t, 40 * DAY)];
    const marks = [t.cold.mark()];
    const groups = groupsNow(t);
    const file = t.driver.transaction(() => t.cold.claim(t.rule, "cold/x", t.clock.now));
    t.driver.transaction(() => t.cold.written(file, groups, { bytes: 1, size: 1 }, t.clock.now));
    // No row has left yet.
    expect(t.cold.mark()).toEqual(marks[0]);
    const step = (f: () => unknown) => (t.driver.transaction(f), marks.push(t.cold.mark()));
    for (const g of groups) step(() => t.cold.move(file, [g], g.lines.map((l) => docDigest(readLine(l).doc)), t.clock.now));
    t.driver.transaction(() => t.cold.end(file, t.clock.now));
    expect(t.cold.mark()).toEqual(marks.at(-1));
    step(() => t.cold.restore(t.cold.file(file.id)!, groups.slice(0, 1), NOW + DAY, t.clock.now));
    expect(marks.map((m) => [m.files, m.documents])).toEqual([[0, 0], [1, 5], [1, 10], [1, 5]]);
    expect(new Set(marks.map((m) => m.mark)).size).toBe(4);
    expect(t.cold.countedNow(t.cold.file(file.id)!, groups.flatMap((g) => g.lines.map(readLine))).filter((l) => l.table === "orders").map((l) => l.doc._id)).toEqual([b]);
    expect(docs(t, "orders").map((d) => d._id)).toEqual([a]);
  });

  test("old rows come with the files that they name, and without a table that the schema has no more", () => {
    const t = at();
    const [kept, gone] = [addFile(t.driver, 1), addFile(t.driver, 2)];
    order(t, 40 * DAY, 1, { scan: kept });
    order(t, 41 * DAY, 0, { scan: gone });
    const a = archive(t);
    t.sql(`DELETE FROM _files WHERE id = '${gone}'`);
    t.sql(`INSERT INTO _files_deleted (id, at) VALUES ('${gone}', 1)`);
    const page = t.engine.importer.archivePage(lines(a));
    expect(page).toEqual({ docs: lines(a), refs: [kept], deleted: [gone] });
    const next = at(defineSchema({ shards, tables: { orders: orders({}, true) } }) as never, { driver: t.driver }) as T;
    expect(next.engine.importer.archivePage(lines(a))).toMatchObject({ docs: lines(a).filter((l) => l.table === "orders"), without: ["lines", "notes"] });
  });

  test("old rows come without a field that the schema has no more, which an import would refuse", () => {
    const t = at();
    order(t, 41 * DAY, 1, { text: "a note" });
    order(t, 40 * DAY, 0);
    const a = archive(t);
    const { text: _text, ...less } = ORDER;
    const next = at(defineSchema({ shards, tables: { ...shop.tables, orders: defineTable(less).shard("org", "org").index("by_status_closed", ["status", "closedAt"]).retain({ hot: "30d", by: "closedAt", where: { status: "closed" } }) } }) as never, { driver: t.driver }) as T;
    const page = next.engine.importer.archivePage(lines(a));
    expect(page.withoutFields).toEqual([{ table: "orders", field: "text", documents: 1 }]);
    expect(page.docs).toEqual(lines(a).map(({ table, doc: { text: _t, ...doc } }) => ({ table, doc })));
    const [first] = page.docs;
    expect(checkImportDoc("orders", next.engine.manifest.tables.orders!, first!.doc, { tableOfId: () => "orders", documentSize: 1e6 })).toEqual(first!.doc);
    expect(checkImportDoc("orders", next.engine.manifest.tables.orders!, lines(a)[0]!.doc, { tableOfId: () => "orders", documentSize: 1e6 })).toBe("text: Unexpected field");
  });

  test("a document whose time an import moved is compared by the one it came with, also after another import", () => {
    const t = at();
    const id = order(t, 40 * DAY, 0);
    const [was] = docs(t, "orders");
    t.sql(`CREATE TABLE _import_moved (tbl TEXT NOT NULL, id TEXT NOT NULL, time REAL NOT NULL, at REAL NOT NULL, PRIMARY KEY (tbl, id)) STRICT, WITHOUT ROWID`);
    t.sql(`INSERT INTO _import_moved VALUES ('orders', '${id}', 5, ${was._creationTime}), ('carts', 'carts_x', 5, 6)`);
    const a = archive(t);
    expect(t.engine.importer.asTheyCame(lines(a)).map((l) => l.doc)).toEqual([{ ...was, _creationTime: 5 }]);
    countMoved(t.driver, () => ({ compact: false }) as never, (table) => t.cold.holds(table));
    expect(t.sql(`SELECT id FROM _import_moved`)).toEqual([{ id }]);
  });
});
