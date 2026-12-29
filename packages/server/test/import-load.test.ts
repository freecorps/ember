// The requests of an import's plan (docs/design/import-at-scale.md §3, #223): several tables in one transaction, written once, whatever
// comes again, late or after its plan was replaced; and the hash of several tables, page by page.
import { describe, expect, test } from "vitest";
import {
  classicTables, createEngine, DocSetHash, defineSchema, defineTable, LOAD_MAX_DOCS, makeConvexId, mutationGeneric, queryGeneric, seededRandom, v,
  type Doc, type ImportLoad, type ImportLoadAnswer, type ImportLoadSteps,
} from "../src/index.ts";
import { readStorage } from "../src/storage.ts";
import { createNodeSqliteDriver } from "../src/testing.ts";

type Row = Record<string, any>;
const T0 = 1_700_000_000_000;
const DAY = 86_400_000;
const foreignIds = { convex: { 1: "orgs", 2: "tasks", 3: "notes" } };
const NUMBER: Record<string, number> = { orgs: 1, tasks: 2, notes: 3 };
const TABLES = Object.keys(NUMBER);
const rnd = seededRandom(223);
const schema = defineSchema({
  tables: {
    orgs: defineTable({ name: v.string() }),
    tasks: defineTable({ org: v.id("orgs"), n: v.number() }).index("by_org", ["org"]).aggregate("per_org", { by: ["org"], count: true }),
    notes: defineTable({ s: v.string() }).searchIndex("search", { searchField: "s" }),
  },
});
const functions = {
  f: {
    all: queryGeneric({ args: { t: v.string() }, handler: (ctx: any, a: any) => ctx.db.query(a.t).collect() }),
    put: mutationGeneric({ args: { id: v.string(), doc: v.any() }, handler: (ctx: any, a: any) => ctx.db.patch(a.id, a.doc) }),
    remove: mutationGeneric({ args: { id: v.string() }, handler: (ctx: any, a: any) => ctx.db.delete(a.id) }),
    insert: mutationGeneric({ args: { t: v.string(), doc: v.any() }, handler: (ctx: any, a: any) => ctx.db.insert(a.t, a.doc) }),
  },
};

function open(driver = createNodeSqliteDriver()) {
  const engine = createEngine({ schema, functions: functions as any, driver, now: () => T0 + DAY, random: seededRandom(5), storage: { shard: () => "org:a" } });
  engine.migrate();
  const { importer } = engine;
  const sql = (s: string, ...p: any[]) => driver.exec(s, ...p).rows as Row[];
  return {
    engine, driver, importer, sql,
    all: (t: string) => engine.runQuery("f:all", { t }).value as Doc[],
    run: (f: string, args: Row) => engine.runMutation(`f:${f}`, args).value as any,
    /** Every row that the shard has, but for the clock's. */
    dump: () =>
      sql(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`)
        .map((r) => `${r.name}: ${JSON.stringify(sql(`SELECT * FROM "${r.name}"`), (k, x) => (k === "at" ? undefined : typeof x === "bigint" ? String(x) : x))}`)
        .join("\n"),
    load: (plan: string, number: number, tables: Record<string, unknown[]>, o: Partial<ImportLoad> = {}, steps?: ImportLoadSteps) =>
      importer.load({ plan, number, foreignIds, tables: Object.entries(tables).map(([table, docs]) => ({ table, docs })), ...o }, steps),
  };
}
const id = (t: string) => makeConvexId(NUMBER[t]!, rnd);
const org = (x: Row = {}): Row => ({ _id: id("orgs"), _creationTime: T0, name: "o", ...x });
const task = (orgId: string, x: Row = {}): Row => ({ _id: id("tasks"), _creationTime: T0, org: orgId, n: 1, ...x });
const note = (x: Row = {}): Row => ({ _id: id("notes"), _creationTime: T0, s: "a", ...x });
const code = (f: () => unknown): string => {
  try {
    f();
  } catch (e) {
    return (e as { code: string }).code;
  }
  return "none";
};

describe("import/load", () => {
  test("several tables in one request: the same shard as `begin` and a batch for each table", () => {
    const [a, b] = [open(), open()];
    const o = org();
    const tables = { orgs: [o, org({ _creationTime: T0 + 5 })], tasks: [task(o._id), task(o._id, { _creationTime: T0 + 1 / 4096 })], notes: [note()] };
    expect(a.load("p", 1, tables)).toEqual({ state: "applied", tables: [{ table: "orgs", written: 2, invalid: [] }, { table: "tasks", written: 2, invalid: [] }, { table: "notes", written: 1, invalid: [] }] });
    b.importer.begin({ foreignIds, tables: TABLES });
    for (const [t, docs] of Object.entries(tables)) b.importer.documents(t, docs);
    expect(a.dump().split("\n").filter((l) => !l.startsWith("_import_loads"))).toEqual(b.dump().split("\n"));
    expect(TABLES.map((t) => readStorage((s, ...p) => a.sql(s, ...p) as any, t).perMs)).toEqual([4096, 4096, 4096]);
    expect(a.importer.finish()).toEqual(b.importer.finish());
  });

  test("the last number again gets the same answer, and nothing is written over what the app did since", () => {
    const s = open();
    const [o, bad] = [org(), org({ name: 5 })];
    const tables = { orgs: [o, bad] };
    const first = s.load("p", 1, tables);
    expect(first).toMatchObject({ state: "applied", tables: [{ written: 1, invalid: [{ index: 1, id: bad._id, message: expect.stringContaining("name") }] }] });
    s.run("put", { id: o._id, doc: { name: "of the app" } });
    const steps: string[] = [];
    const told = { begins: () => void steps.push("begins"), changes: () => void steps.push("changes") as undefined };
    const before = s.dump();
    expect(s.importer.answered({ plan: "p", number: 1 })).toEqual(first);
    expect(s.load("p", 1, tables, {}, told)).toEqual(first);
    expect([s.dump() === before, steps, s.all("orgs").map((d) => d.name)]).toEqual([true, [], ["of the app"]]);
  });

  test("a copy that comes after a later request writes nothing", () => {
    const s = open();
    const o = org();
    s.load("p", 1, { orgs: [o] });
    s.load("p", 2, { notes: [note()] });
    s.run("remove", { id: o._id });
    const before = s.dump();
    expect([s.load("p", 1, { orgs: [o] }), s.all("orgs"), s.dump() === before]).toEqual([{ state: "late" }, [], true]);
  });

  test("closed: one that came gives its answer, and one that did not never writes", () => {
    const s = open();
    const [o, late] = [org(), org()];
    const first = s.load("p", 1, { orgs: [o] });
    expect(s.importer.close({ plan: "p", number: 1 })).toEqual(first);
    expect(s.importer.close({ plan: "p", number: 2 })).toEqual({ state: "closed" });
    expect(s.importer.close({ plan: "p", number: 2 })).toEqual({ state: "closed" });
    expect(s.load("p", 2, { orgs: [late] })).toEqual({ state: "closed" });
    // The first of a plan, too. And the plan goes on.
    expect(s.importer.close({ plan: "q", number: 1 })).toEqual({ state: "closed" });
    expect(s.load("q", 1, { orgs: [late] })).toEqual({ state: "closed" });
    expect(s.all("orgs").map((d) => d._id)).toEqual([o._id]);
    expect(s.load("p", 3, { orgs: [late] })).toMatchObject({ state: "applied" });
    expect(s.all("orgs")).toHaveLength(2);
  });

  test("a plan that another one replaced is refused, also when none of its requests came before; other imports are not", () => {
    const s = open();
    const first = s.load("old", 1, { orgs: [org()] });
    s.load("other", 1, { orgs: [org()] });
    s.load("new", 1, { orgs: [org()] }, { replaces: ["old", "older"] });
    const before = s.dump();
    expect([code(() => s.load("old", 2, { orgs: [org()] })), code(() => s.load("old", 1, { orgs: [org()] })), code(() => s.load("older", 1, { orgs: [org()] }))]).toEqual(["ImportReplaced", "ImportReplaced", "ImportReplaced"]);
    expect(s.dump()).toBe(before);
    // What became of its last request can still be asked, and that does not open it again.
    expect([s.importer.close({ plan: "old", number: 1 }), s.importer.close({ plan: "old", number: 2 })]).toEqual([first, { state: "closed" }]);
    expect(code(() => s.load("old", 3, { orgs: [org()] }))).toBe("ImportReplaced");
    expect([s.load("other", 2, { orgs: [org()] }).state, s.load("new", 2, { orgs: [org()] }, { replaces: ["old"] }).state]).toEqual(["applied", "applied"]);
    expect(s.all("orgs")).toHaveLength(5);
    // The request that said so may never come, and be closed, or have come: its plan's next one need not say it again.
    expect(s.importer.close({ plan: "next", number: 1, replaces: ["new"] })).toEqual({ state: "closed" });
    expect(code(() => s.load("new", 3, { orgs: [org()] }))).toBe("ImportReplaced");
    expect(s.importer.close({ plan: "next", number: 1, replaces: ["other"] })).toEqual({ state: "closed" });
    expect(code(() => s.load("other", 3, { orgs: [org()] }))).toBe("ImportReplaced");
  });

  test("one that fails leaves nothing, and its number is free: tables, map and what is in memory are as before", () => {
    const s = open();
    const o = org();
    s.run("insert", { t: "orgs", doc: { name: "mine" } });
    const before = s.dump();
    expect(code(() => s.load("p", 1, { orgs: [o], tasks: [task(o._id, { n: "x" })] }, { strict: true }))).toBe("ValidationError");
    expect(code(() => s.load("p", 1, { orgs: [o] }, {}, { wrote: () => { throw Object.assign(new Error("full"), { code: "Full" }); } }))).toBe("Full");
    expect(code(() => s.load("p", 1, { orgs: [o], nothing: [] }))).toBe("ValidationError");
    expect([s.dump() === before, s.engine.tableOfId(o._id)]).toEqual([true, undefined]);
    s.run("insert", { t: "orgs", doc: { name: "two" } });
    expect(s.all("orgs").map((d) => d.name)).toEqual(["mine", "two"]);
    expect(s.load("p", 1, { orgs: [o], tasks: [task(o._id)] }, { strict: true })).toMatchObject({ state: "applied" });
    expect(s.all("orgs").map((d) => d.name).sort()).toEqual(["mine", "o", "two"]);
  });

  test("a table is prepared once for a plan, and again for the next one", () => {
    const s = open();
    const told: string[][] = [];
    const steps = { prepared: (r: { converted: string[] }) => void told.push(r.converted) };
    const o = org();
    s.load("p", 1, { orgs: [o] }, {}, steps);
    s.load("p", 2, { orgs: [org()] }, {}, steps);
    s.load("p", 3, { orgs: [org()], tasks: [task(o._id)] }, {}, steps);
    // The map has numbers that it did not have.
    s.importer.load({ plan: "p", number: 4, foreignIds: { convex: { ...foreignIds.convex, 9: "notes" } }, tables: [] }, steps);
    s.importer.close({ plan: "p", number: 5 });
    s.load("p", 6, { orgs: [org()] }, {}, steps);
    expect(told).toEqual([["orgs"], ["tasks"], []]);
    // One that was classic, because an older runtime had it, is tried again by the next plan only.
    s.driver.exec(`INSERT INTO "_ember_meta" ("key", "value") VALUES ('classic_tables', '["notes"]') ON CONFLICT ("key") DO UPDATE SET "value" = excluded."value"`);
    expect(classicTables(s.driver).has("notes")).toBe(true);
    s.load("p", 7, { notes: [note()] }, {}, steps);
    expect([told.at(-1), classicTables(s.driver).has("notes")]).toEqual([["notes"], false]);
  });

  test("what it refuses by itself: a plan or a number that is none, more documents than an answer may have to name", () => {
    const s = open();
    const bad = (o: Row) => code(() => s.importer.load({ plan: "p", number: 1, tables: [], ...o } as ImportLoad));
    for (const o of [{ plan: "" }, { plan: "a b" }, { plan: 5 }, { plan: "x".repeat(65) }, { number: 0 }, { number: 1.5 }, { number: "1" }, { replaces: ["p"] }, { replaces: "q" }, { tables: undefined }, { tables: [{ table: "orgs" }] }, { tables: [null] }, { tables: [{ table: "orgs", docs: [] }, { table: "orgs", docs: [] }] }]) expect([o, bad(o)]).toEqual([o, "ValidationError"]);
    expect(code(() => s.importer.close({ plan: "p" } as never))).toBe("ValidationError");
    expect(bad({ tables: [{ table: "orgs", docs: Array(LOAD_MAX_DOCS / 2 + 1).fill({}) }, { table: "notes", docs: Array(LOAD_MAX_DOCS / 2).fill({}) }] })).toBe("ValidationError");
    // The longest answer there is fits in a row (2 MB in a Durable Object).
    for (const [i, x] of ["€", "\u0001", "\ud800", "😀"].entries()) {
      const worst = s.load("p", i + 1, { orgs: Array.from({ length: LOAD_MAX_DOCS }, () => ({ _id: x.repeat(5000), _creationTime: 1, name: "x" })) });
      expect(s.sql(`SELECT length(CAST(answer AS BLOB)) AS n FROM _import_loads`)[0]!.n).toBeLessThan(1_900_000);
      expect(s.load("p", i + 1, {})).toEqual(worst);
    }
    // (Half of a pair would be cut down again and again.)
    expect((s.importer.close({ plan: "p", number: 4 }) as { tables: Array<{ invalid: Array<{ id: string }> }> }).tables[0]!.invalid[0]!.id).toHaveLength(99);
  });

  test("the rows of plans that sent nothing for a month go", () => {
    const s = open();
    s.load("old", 1, { orgs: [org()] });
    s.load("recent", 1, { orgs: [org()] });
    s.driver.exec(`UPDATE _import_loads SET at = at - ? WHERE plan = 'old'`, 31 * DAY);
    s.driver.exec(`UPDATE _import_loads SET at = at - ? WHERE plan = 'recent'`, 29 * DAY);
    s.load("p", 1, { orgs: [org()] });
    expect(s.sql(`SELECT plan FROM _import_loads ORDER BY plan`).map((r) => r.plan)).toEqual(["p", "recent"]);
    // But for the plan that is asked about, whatever the call writes.
    s.driver.exec(`UPDATE _import_loads SET at = at - ? WHERE plan = 'p'`, 31 * DAY);
    expect(s.importer.close({ plan: "p", number: 1, replaces: ["gone"] })).toMatchObject({ state: "applied" });
  });

  test("random requests, repeated, late, closed, replaced and failed, between writes of the app: the shard is that of a model that writes each once", () => {
    for (let seed = 1; seed <= 40; seed++) {
      const r = seededRandom(seed);
      const pick = <T>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;
      const s = open();
      const want = new Map<string, Row>();
      type Sent = { plan: string; number: number; docs: Row[]; answer: ImportLoadAnswer | null };
      const sent: Sent[] = [];
      const plans = new Map([["p0", 0]]);
      const replaced = new Set<string>();
      const where = (k: number) => `seed ${seed}, step ${k}`;
      const send = (x: Sent, o: Partial<ImportLoad> = {}, steps?: ImportLoadSteps) => s.load(x.plan, x.number, Object.fromEntries(["notes", "orgs"].map((t) => [t, x.docs.filter((d) => ("s" in d ? "notes" : "orgs") === t)])), o, steps);
      for (let k = 0; k < 60; k++) {
        const dice = r();
        const plan = [...plans.keys()].at(-1)!;
        if (dice < 0.35) {
          const known = [...want.values()].filter(() => r() < 0.2);
          const docs: Row[] = [...known.map((d) => ({ ...d, ...("s" in d ? { s: `v${k}` } : { name: `v${k}` }) })), ...Array.from({ length: Math.floor(r() * 4) }, () => (r() < 0.5 ? note : org)({ _creationTime: T0 + Math.floor(r() * 3) }))];
          const x: Sent = { plan, number: plans.get(plan)! + 1, docs, answer: null };
          plans.set(plan, x.number);
          sent.push(x);
          // Its answer is lost, or it never came.
          if (r() < 0.2) continue;
          if (r() < 0.2) expect(() => send(x, {}, { wrote: () => { throw new Error("cut"); } }), where(k)).toThrow("cut");
          else {
            x.answer = send(x);
            expect(x.answer.state, where(k)).toBe("applied");
            for (const d of docs) want.set(d._id, d);
          }
        } else if (dice < 0.6 && sent.length) {
          // A copy of any request, or the question what became of it.
          const x = pick(sent);
          const last = x.number === plans.get(x.plan);
          const close = r() < 0.4;
          if (!close && replaced.has(x.plan)) expect(code(() => send(x)), where(k)).toBe("ImportReplaced");
          else if (close) {
            const got = s.importer.close(x);
            const seen = sent.filter((y) => y.plan === x.plan && y.number > x.number && y.answer).length > 0;
            if (!seen) x.answer ??= got;
            expect(got, where(k)).toEqual(seen ? { state: "late" } : x.answer);
          } else {
            const got = send(x);
            const seen = sent.some((y) => y.plan === x.plan && y.number > x.number && y.answer);
            if (seen) expect(got, where(k)).toEqual({ state: "late" });
            else {
              if (!x.answer) for (const d of x.docs) want.set(d._id, d);
              x.answer ??= got;
              expect([got, got.state === "applied" || last || x.answer.state === "closed"], where(k)).toEqual([x.answer, true]);
            }
          }
        } else if (dice < 0.65) {
          const next = `p${plans.size}`;
          plans.set(next, 1);
          const x: Sent = { plan: next, number: 1, docs: [note()], answer: null };
          sent.push(x);
          x.answer = send(x, { replaces: [plan] });
          want.set(x.docs[0]!._id, x.docs[0]!);
          replaced.add(plan);
        } else if (want.size) {
          const d = pick([...want.values()]);
          if (r() < 0.3) s.run("remove", { id: d._id }), want.delete(d._id);
          else {
            const x = "s" in d ? { s: `app${k}` } : { name: `app${k}` };
            s.run("put", { id: d._id, doc: x });
            want.set(d._id, { ...d, ...x });
          }
        }
      }
      const got = [...s.all("notes"), ...s.all("orgs")].map((d) => [d._id, d.s ?? d.name]).sort();
      expect(got, `seed ${seed}`).toEqual([...want.values()].map((d) => [d._id, d.s ?? d.name]).sort());
    }
  });
});

describe("import/hash of several tables", () => {
  const full = () => {
    const s = open();
    const orgs = Array.from({ length: 7 }, (_, i) => org({ _creationTime: i }));
    s.load("p", 1, { orgs, tasks: [task(orgs[0]!._id)], notes: Array.from({ length: 5 }, (_, i) => note({ _creationTime: T0 + (i >> 1) })) });
    return s;
  };

  test("the pages of any size add up to the hash of each table, and a page has at most one document more than asked for", () => {
    const s = full();
    const one = (t: string) => {
      const { count, sum } = s.importer.hash(t, 0, 5000);
      return { count, sum };
    };
    const tables = ["orgs", "tasks", "_storage", "notes"];
    for (const limit of [1, 2, 3, 5, 7, 8, 11, 12, 13, 5000]) {
      const got = new Map<string, DocSetHash>();
      let pages = 0;
      for (let after: string | null = null; ; ) {
        const page = s.importer.hashes(tables, after, limit);
        expect(page.tables.reduce((n, t) => n + t.count, 0), `limit ${limit}`).toBeLessThanOrEqual(limit + 1);
        for (const t of page.tables) got.set(t.table, got.get(t.table) ?? new DocSetHash()), got.get(t.table)!.merge(t);
        expect(++pages).toBeLessThan(40);
        if ((after = page.next) === null) break;
      }
      expect([limit, ...tables.map((t) => ({ count: got.get(t)!.count, sum: got.get(t)!.sum }))]).toEqual([limit, ...tables.map(one)]);
      if (limit === 5000) expect(pages).toBe(1);
    }
  });

  test("a place that is in none of the tables, no table, and one that is not the app's are refused", () => {
    const s = full();
    for (const [tables, after] of [[["orgs"], "notes:0"], [["orgs"], "orgs"], [["orgs"], "orgs:-1"], [["orgs"], ""], [[], null], [["nothing"], null], [["orgs", "notes", "orgs"], null]] as const) expect([after, code(() => s.importer.hashes(tables, after))]).toEqual([after, "ValidationError"]);
  });
});
