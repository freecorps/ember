// What an operator accepts (src/accept.ts, docs/design/partial-writes.md §5, #493), over every kind of turn that writes
// (cut-turns.ts), stopped at every one of its writes with the guard's mark stored: the shard really boots stopped, its data
// is accepted, and it must then work with all of it. No cut is skipped: what a known list of tables or of turns would
// miss is what costs a shard. In files that CI runs side by side: accept-sweep-*.test.ts. The acceptance alone, over the same migrations: packages/server/test/rebuild.test.ts.
import { evictDurableObject } from "cloudflare:test";
import { afterAll, beforeEach, expect, it, vi } from "vitest";
import { getEmberConfig, setEmberConfig } from "../src/config.ts";
import { cutTest, dumpTables } from "../src/cut-test.ts";
import { byHand } from "./alarms.ts";
import { accept, acceptAndCut, answers, codeOf, copied, cutAt, deploy, erasedWhole, fillCopies, filled, forget, fresh, inside, metaOf, mutate, oldRowsWhole, rowsOf, storeMark, tables, turns, v1, type Answers, type Inst, type Turn } from "./cut-turns.ts";
import { shardStub } from "./helpers.ts";
import { config } from "./worker.ts";

/** What the shard answers about every table of the deployed schema. */
const answersOf = async (i: Inst, shard: string): Promise<Record<string, Answers>> => {
  const out: Record<string, Answers> = {};
  for (const table of Object.keys(getEmberConfig().schema.manifest.tables)) out[table] = await answers(i, shard, table);
  return out;
};
const exists = (s: DurableObjectState, table: string) => s.storage.sql.exec("SELECT 1 AS x FROM sqlite_master WHERE name = ?", table).toArray().length > 0;
/** The files and bodies that documents name, by hand. A body is written after the document that has it: one that the cut left out was never there, and reads as gone. */
const namedFiles = (s: DurableObjectState): Record<string, number> => {
  const out: Record<string, number> = {};
  const rows = (sql: string, ...p: string[]) => s.storage.sql.exec(sql, ...p).toArray();
  for (const table of ["attached", "pages", "oldParts"].filter((t) => exists(s, t))) {
    for (const f of JSON.stringify(rows(`SELECT * FROM ${table}`).map((r) => Object.values(r))).match(/_storage_\w+/g) ?? []) {
      if (table !== "pages" || rows("SELECT 1 FROM _files WHERE id = ?", f).length) out[f] = (out[f] ?? 0) + 1;
    }
  }
  if (exists(s, "_ember_cold_refs")) for (const r of rows("SELECT id, n FROM _ember_cold_refs")) out[String(r.id)] = (out[String(r.id)] ?? 0) + Number(r.n);
  // (Archived rows that were erased: what named it adds up to nothing.)
  for (const [f, n] of Object.entries(out)) if (!n) delete out[f];
  return out;
};

/** The app's rows are those of `stopped`, also where the cut left them in a table that was to replace theirs. */
const sameRows = (s: DurableObjectState, stopped: string): void => {
  for (const table of Object.keys(tables)) {
    const from = stopped.includes(`${table}: `) ? [table] : [`${table}__compacting`, `${table}__declassing`];
    const rows = from.flatMap((t) => rowsOf(stopped, t));
    if (rows.length) expect(JSON.parse(JSON.stringify([...s.storage.sql.exec(`SELECT * FROM "${table}"`).raw()], (_k, x: unknown) => (x instanceof ArrayBuffer ? [...new Uint8Array(x)] : x))), table).toEqual(rows);
  }
};

/** Everything an accepted shard promises. `stopped`: its tables as the cut left them. */
async function healthy(shard: string, as: string, stopped: string, kept: Record<string, Answers> | null): Promise<void> {
  // At once, before an alarm tidies up: a caller that asks for its earlier outcomes reads every table that may hold one.
  expect(await inside(shard, (i) => i.mutation(as, "t:nothing", {}, null, true, { dedupKey: "never used" }))).toMatchObject({ ok: true });
  await filled(shard, as);
  const { found, files, jobs, meta, leases, garbage } = await inside(shard, async (i, s) => {
    const sql = (q: string) => s.storage.sql.exec(q).toArray();
    return {
      found: await answersOf(i, as),
      files: { counted: Object.fromEntries(sql("SELECT id, refcount FROM _files WHERE refcount > 0").map((r) => [r.id, r.refcount])), named: namedFiles(s), all: sql("SELECT id FROM _files").map((r) => r.id) },
      jobs: sql("SELECT id FROM _jobs").map((r) => r.id),
      meta: Object.fromEntries(sql("SELECT k, v FROM _ember_rt_meta").map((r) => [r.k, r.v])),
      leases: exists(s, "_ember_due") ? sql("SELECT job_id FROM _ember_due WHERE state = 'leased' AND job_id NOT IN (SELECT job_id FROM _jobs WHERE state NOT IN ('success', 'failed', 'canceled') AND job_id IS NOT NULL)") : [],
      garbage: sql("SELECT name FROM sqlite_master WHERE name LIKE '%\\_\\_compacting' ESCAPE '\\' OR name LIKE '%\\_\\_declassing' ESCAPE '\\' OR name IN ('_jobs_v3', '_ember_recount')"),
    };
  });
  // Every document is there, and every way to find it finds it.
  for (const [table, { all, by }] of Object.entries(found)) {
    const ids = all.map((d) => d._id).sort();
    for (const [how, hits] of Object.entries(by)) expect(hits, `${table} by ${how}`).toEqual(ids);
    if (kept?.[table]) expect(all, table).toEqual(kept[table].all);
  }
  if (rowsOf(stopped, "_ember_cold").some((r) => r[4] === "moving")) expect(await inside(shard, (_i, s) => oldRowsWhole(dumpTables(s.storage.sql)))).toBe(true);
  if (rowsOf(stopped, "_ember_cold")[0]?.[4] === "done") expect(await inside(shard, (_i, s) => erasedWhole(dumpTables(s.storage.sql)))).toBe(true);
  // (A file that was written again may have lost its new name.)
  expect(Number(meta.cold_accepted)).toBeGreaterThan(0);
  expect(files.counted).toEqual(files.named);
  for (const f of Object.keys(files.named)) expect(files.all).toContain(f);
  // A copy is only there to be filled again by its source.
  if ("auth:member" in found) {
    await expect
      .poll(() => inside(shard, async (i) => (await fillCopies(i, as, ...copied()), Object.entries(await answersOf(i, as)).flatMap(([table, x]) => (["shared", "auth:member"].includes(table) ? [[table, x.all.length]] : [])))), { timeout: 10_000 })
      .toEqual(expect.arrayContaining([["shared", 1], ["auth:member", 1]]));
  }
  // A job that is not due yet cannot have ended meanwhile.
  const waiting = [...rowsOf(stopped, "_jobs"), ...rowsOf(stopped, "_jobs_v3")].filter((r) => r.includes("pending") && Number(r[1]) > Date.now() + 60_000).map((r) => r[0]);
  for (const id of waiting) expect(jobs).toContain(id);
  expect(leases).toEqual([]);
  expect(garbage).toEqual([]);
  expect(meta).not.toHaveProperty("accept_trial");
  expect(meta).not.toHaveProperty("verify_schema");
}

/** The shard takes new work of every kind, and keeps it. */
async function works(t: Turn, shard: string, as: string): Promise<void> {
  // The turns below are the only ones: one that the platform makes beside them has the job, and they find nothing to do.
  const done = await byHand(shardStub(shard), () => inside(shard, async (i, s) => {
    const doc = await mutate(i, as, "t:put", { table: "docs", doc: { body: "text", room: "new", n: 1 } });
    const job = await i.enqueueJob(as, { fn: "t:job", args: { n: 77 }, runAt: Date.now() + 3_600_000 } as never);
    s.storage.sql.exec("UPDATE _jobs SET run_at = 1 WHERE id = (SELECT max(id) FROM _jobs)");
    const ran = () => s.storage.sql.exec("SELECT count(*) AS n FROM docs WHERE body = 'job 77'").one().n;
    // A turn may belong to one suspect of a kill, and the turn after it does not (`jobTurn`, shard.ts): two at most.
    await i.alarm();
    if (!ran()) await i.alarm();
    const command = await mutate(i, as, "t:command");
    const inbox = await i.authInbox(as, 1, [{ pseq: 9, fn: "t:nothing", args: { event: "create", user: { id: "u9" }, key: "create:u9:1", uver: 1, at: 1 } }] as never);
    const file = await i.fileGenerateUpload(as, {} as never);
    return { doc, job: job.id, command, inbox, file, ran: ran() };
  }));
  expect(done).toMatchObject({ doc: { ok: true }, command: { ok: true }, file: { ok: true }, ran: 1 });
  expect(done.job).toBeTruthy();
  // What was stopped can run again: whatever it made halfway is not in its way.
  const again = await inside(shard, async (i, s) => {
    try {
      const r = await t.run(i, s, as);
      return JSON.stringify(r ?? null);
    } catch (e) {
      return String(e);
    }
  }).catch((e: unknown) => String(e));
  expect(again).not.toMatch(/no such (table|column)|already exists|has no column/i);
  if (t.ends) await inside(shard, (i) => t.ends!(i, as));
  await evictDurableObject(shardStub(shard));
  expect(await codeOf(shard, as)).toBeNull();
  await filled(shard, as);
  const { docs } = await inside(shard, (i) => answersOf(i, as));
  for (const [how, found] of Object.entries(docs!.by)) expect(found, `docs by ${how}, after new writes`).toEqual(docs!.all.map((d) => d._id).sort());
}

/**
 * What a boot can tell two stored states apart by: every object, what is null in each table's rows, and the marks (their
 * values too, except times, ids and names, which are new in every shard).
 */
const stateOf = (s: DurableObjectState): string => {
  const { sql } = s.storage;
  const master = sql.exec("SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\' ORDER BY name").toArray();
  const mark = (x: unknown) => (typeof x === "string" && !/^cut:|\d{6}|[0-9a-f]{8}-[0-9a-f]{4}-/.test(x.replace(/^[0-9a-f]{64}$/, (h) => h.replace(/\d/g, "x"))) ? x : typeof x);
  const rows = master.flatMap((m) => {
    if (m.type !== "table" || String(m.sql).startsWith("CREATE VIRTUAL")) return [];
    const all = [...sql.exec(`SELECT * FROM "${String(m.name)}"`).raw()];
    return [/^_ember_(rt_meta|meta|indexes)$/.test(String(m.name)) ? all.map((r) => JSON.stringify([r[0], mark(r[1])])).sort() : all.map((r) => r.map((x) => x === null))];
  });
  return JSON.stringify([master, rows]);
};

const prepare = (): void => {
  beforeEach(() => {
    deploy(v1);
    // Every stop says so, with its stack: thousands of lines that no reader of a failure needs.
    for (const how of ["error", "warn"] as const) vi.spyOn(console, how).mockImplementation(() => undefined);
  });
  afterAll(() => {
    vi.restoreAllMocks();
    setEmberConfig(config);
  });
};

/** One test per turn of `which`. */
export function acceptSweep(which: (t: Turn) => boolean): void {
  prepare();
  for (const [name, t] of Object.entries(turns).filter(([, t]) => which(t))) {
    it(name, async () => {
      let stops = 0;
      for (let k = 0; ; k++) {
        const { shard, as, at, found, kept, code, cut } = await stopped(name, t, k);
        if (!cut) break;
        // Between two transactions no mark is open: what is stored is whole.
        if (code === null) continue;
        expect(code, at).toBe("PartialWrite");
        stops++;
        await said(at, async () => {
          // Before the restart, whose jobs and copies may change documents: the ones the cut left, as they were.
          expect(await accept(shard, as, (s) => sameRows(s, found))).toMatchObject({ ok: true });
          await healthy(shard, as, found, kept);
          await works(t, shard, as);
        });
        await forget(shard);
      }
      if (t.single) expect(stops).toBe(0);
      else expect(stops).toBeGreaterThan(0);
    }, 240_000);
  }
}

const said = async (at: string, f: () => Promise<void>): Promise<void> => {
  try {
    await f();
  } catch (e) {
    (e as Error).message = `${at}: ${(e as Error).message}`;
    throw e;
  }
};
/** A new shard, stopped before write `k` of `t` with the mark stored. */
async function stopped(name: string, t: Turn, k: number) {
  let kept: Record<string, Answers> | null = null;
  const recorded: Turn = {
    ...t,
    setup: async (i, s, shard) => {
      await t.setup?.(i, s, shard);
      if (t.keeps) kept = await answersOf(i, shard);
    },
  };
  const { shard, cut, found } = await cutAt(recorded, k, false, fresh("accept"), storeMark);
  cutTest.atEnd = undefined;
  const as = t.as ?? shard;
  return { shard, as, cut, found, kept: kept as Record<string, Answers> | null, code: cut ? await codeOf(shard, as) : null, at: `${name}, stopped at write ${k}` };
}

/** The deploys: a boot that goes from one version to another. */
const deploys = Object.entries(turns).filter(([, t]) => t.previous);
/** They by test file of `twiceSweep`, about as many pairs of cuts in each. */
const TWICE: string[][] = [
  ["a deploy's migration and what it does to the due rows", "a deploy that takes a table away and adds one"],
  ["a deploy's migration and the report it owes to the shard's bucket", "the first table of storage format 4"],
  ["a deploy that rebuilds the copies of other shards' tables", "the first table of storage format 4, on a shard of format 2"],
  ["the storage of every table becomes compact"],
  ["a deploy's migration that builds its new indexes itself"],
];

/** The deploy is rolled back while the shard is stopped: accepted under the version before, and then deployed again. */
export function rollbackSweep(): void {
  prepare();
  it.each(deploys)("%s", async (name, t) => {
    let stops = 0;
    for (let k = 0; ; k++) {
      const { shard, as, at, found, kept, code, cut } = await stopped(name, t, k);
      if (!cut) break;
      if (code === null) continue;
      stops++;
      await said(`${at}, then rolled back`, async () => {
        deploy(t.from ?? v1);
        expect(await accept(shard, as, (s) => sameRows(s, found))).toMatchObject({ ok: true });
        await healthy(shard, as, found, kept);
        // Runs the deploy again.
        await works(t, shard, as);
      });
      await forget(shard);
    }
    expect(stops).toBeGreaterThan(0);
  }, 240_000);
}

/**
 * The start after the acceptance is stopped too, at each of its writes: from every state that an acceptance leaves. Every
 * pair of cuts is made, accepted and started; `healthy` looks at each state once. `part`: the test file, from 0.
 */
export function twiceSweep(part: number): void {
  prepare();
  it("no deploy is left out", () => expect(TWICE.flat().sort()).toEqual(deploys.map(([name]) => name).sort()));
  it.each(deploys.filter(([name]) => TWICE[part]!.includes(name)))("%s", async (name, t) => {
    /** States an acceptance left: those the second cut starts from, and all that were looked at. */
    const from = new Set<string>();
    const seen = new Set<string>();
    let pairs = 0;
    for (let k = 0; ; k++) {
      const one = await stopped(name, t, k);
      if (!one.cut) break;
      if (one.code === null) continue;
      let state = "";
      expect(await accept(one.shard, one.as, (s) => void (state = stateOf(s)))).toMatchObject({ ok: true });
      await forget(one.shard);
      if (from.has(state)) continue;
      from.add(state);
      for (let k2 = 0; ; k2++) {
        const { shard, as, at, found, kept } = await stopped(name, t, k);
        const c = await acceptAndCut(t, shard, k2);
        cutTest.atEnd = undefined;
        if (!c.cut) break;
        pairs++;
        await said(`${at}, accepted, and stopped at write ${k2} of the next start`, async () => {
          // Between two transactions no mark is open, and what stops the shard then is a first start that did not end.
          const code = await codeOf(shard, as);
          let again = `not stopped, ${from.size}, ${k2}`;
          if (code !== null || metaOf(c.found, "accept_trial") === "running") {
            expect(code).toBe("PartialWrite");
            expect(await accept(shard, as, (s) => void (again = stateOf(s)))).toMatchObject({ ok: true });
          }
          if (seen.has(again)) return;
          seen.add(again);
          await healthy(shard, as, found, kept);
        });
        await forget(shard);
      }
    }
    expect(pairs).toBeGreaterThan(0);
  }, 240_000);
}
