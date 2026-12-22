// What an operator accepts (src/accept.ts, docs/design/partial-writes.md §5, #493), over every kind of turn that writes
// (cut-turns.ts), stopped at every one of its writes with the guard's mark stored: the shard really boots stopped, its data
// is accepted, and it must then work with all of it. No cut is skipped: what a known list of tables or of turns would
// miss is what costs a shard. In two files, for CI: accept-sweep-boots.test.ts and accept-sweep-turns.test.ts. The acceptance alone, over the same migrations: packages/server/test/rebuild.test.ts.
import { evictDurableObject } from "cloudflare:test";
import { afterAll, beforeEach, expect, it } from "vitest";
import { getEmberConfig, setEmberConfig } from "../src/config.ts";
import { cutTest } from "../src/cut-test.ts";
import { accept, answers, codeOf, cutAt, deploy, fillCopies, filled, fresh, inside, mutate, rowsOf, storeMark, tables, turns, v1, type Answers, type Inst, type Turn } from "./cut-turns.ts";
import { shardStub, sleep } from "./helpers.ts";
import { config } from "./worker.ts";

/** What the shard answers about every table of the deployed schema. */
const answersOf = async (i: Inst, shard: string): Promise<Record<string, Answers>> => {
  const out: Record<string, Answers> = {};
  for (const table of Object.keys(getEmberConfig().schema.manifest.tables)) out[table] = await answers(i, shard, table);
  return out;
};
const exists = (s: DurableObjectState, table: string) => s.storage.sql.exec("SELECT 1 AS x FROM sqlite_master WHERE name = ?", table).toArray().length > 0;
/** The files that documents name, by hand. */
const namedFiles = (s: DurableObjectState): Record<string, number> => {
  const out: Record<string, number> = {};
  if (!exists(s, "attached")) return out;
  for (const r of s.storage.sql.exec("SELECT * FROM attached").toArray()) {
    for (const f of JSON.stringify(Object.values(r)).match(/_storage_\w+/g) ?? []) out[f] = (out[f] ?? 0) + 1;
  }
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
  expect(files.counted).toEqual(files.named);
  for (const f of Object.keys(files.named)) expect(files.all).toContain(f);
  // A copy is only there to be filled again by its source.
  if ("auth:member" in found) {
    await expect
      .poll(() => inside(shard, async (i) => (await fillCopies(i, as, 2, "1"), Object.entries(await answersOf(i, as)).flatMap(([table, x]) => (["shared", "auth:member"].includes(table) ? [[table, x.all.length]] : [])))), { timeout: 10_000 })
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
  const done = await inside(shard, async (i, s) => {
    const doc = await mutate(i, as, "t:put", { table: "docs", doc: { body: "text", room: "new", n: 1 } });
    const job = await i.enqueueJob(as, { fn: "t:job", args: { n: 77 }, runAt: Date.now() + 3_600_000 } as never);
    s.storage.sql.exec("UPDATE _jobs SET run_at = 1 WHERE id = (SELECT max(id) FROM _jobs)");
    await i.alarm();
    const command = await mutate(i, as, "t:command");
    const inbox = await i.authInbox(as, 1, [{ pseq: 9, fn: "t:nothing", args: { event: "create", user: { id: "u9" }, key: "create:u9:1", uver: 1, at: 1 } }] as never);
    const file = await i.fileGenerateUpload(as, {} as never);
    return { doc, job: job.id, command, inbox, file, ran: s.storage.sql.exec("SELECT count(*) AS n FROM docs WHERE body = 'job 77'").one().n };
  });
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
  await evictDurableObject(shardStub(shard));
  expect(await codeOf(shard, as)).toBeNull();
  await filled(shard, as);
  const { docs } = await inside(shard, (i) => answersOf(i, as));
  for (const [how, found] of Object.entries(docs!.by)) expect(found, `docs by ${how}, after new writes`).toEqual(docs!.all.map((d) => d._id).sort());
}

/** One test per turn of `which`. */
export function acceptSweep(which: (t: Turn) => boolean): void {
  beforeEach(() => deploy(v1));
  afterAll(() => setEmberConfig(config));
  for (const [name, t] of Object.entries(turns).filter(([, t]) => which(t))) {
    it(name, async () => {
      let stops = 0;
      for (let k = 0; ; k++) {
        let kept: Record<string, Answers> | null = null;
        const recorded: Turn = {
          ...t,
          setup: async (i, s, shard) => {
            await t.setup?.(i, s, shard);
            if (t.keeps) kept = await answersOf(i, shard);
          },
        };
        const c = await cutAt(recorded, k, false, fresh("accept"), storeMark);
        if (!c.cut) break;
        cutTest.atEnd = undefined;
        const as = t.as ?? c.shard;
        const code = await codeOf(c.shard, as);
        // Between two transactions no mark is open: what is stored is whole.
        if (code === null) continue;
        const at = `${name}, stopped at write ${k}`;
        expect(code, at).toBe("PartialWrite");
        stops++;
        try {
          // Before the restart, whose jobs and copies may change documents: the ones the cut left, as they were.
          expect(await accept(c.shard, as, (s) => sameRows(s, c.found))).toMatchObject({ ok: true });
          await healthy(c.shard, as, c.found, kept);
          await works(t, c.shard, as);
        } catch (e) {
          (e as Error).message = `${at}: ${(e as Error).message}`;
          throw e;
        }
        await sleep(0);
      }
      if (t.single) expect(stops).toBe(0);
      else expect(stops).toBeGreaterThan(0);
    }, 240_000);
  }
}
