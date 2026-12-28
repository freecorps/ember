/**
 * Rows written per operation (Cloudflare bills $1 per million SQLite rows written; `cursor.rowsWritten` counts
 * one per table row and one per index entry an INSERT/UPDATE touches, one per deleted row). The shard's driver
 * sums every cursor (`inspect().rows`), so each number below is the real billed count of that operation on the
 * shard, steady state (after the change log reached its trim window). Prints the table (docs/spikes/rows-written.md)
 * and pins upper bounds.
 */
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { ServerMessage } from "../src/protocol.ts";
import { runAlarm } from "./alarms.ts";
import { api, connect, hello, is, shardStub, type Client } from "./helpers.ts";

type MRes = Extract<ServerMessage, { t: "mres" }> & { value?: any };

const written = async (shard: string) => (await shardStub(shard).inspect()).rows.written;

/** Rows written by `op`, averaged over `n` runs (each run in its own group-commit batch). */
async function perOp(shard: string, n: number, op: (i: number) => Promise<unknown>): Promise<number> {
  const w0 = await written(shard);
  for (let i = 0; i < n; i++) await op(i);
  return ((await written(shard)) - w0) / n;
}

let midSeq = 0;
async function mut(c: Client, fn: string, args: Record<string, unknown>): Promise<MRes> {
  const mid = `m${++midSeq}`;
  c.send({ t: "mut", mid, fn, args });
  const r = await c.waitFor<MRes>(is("mres", (m) => m.mid === mid));
  if (!r.ok) throw new Error(`${fn}: ${JSON.stringify(r)}`);
  return r;
}

const table: Array<[string, number]> = [];
const row = (name: string, v: number) => {
  table.push([name, Math.round(v * 100) / 100]);
  return v;
};

describe("rows written per operation", () => {
  it("measures mutations, subscriptions and jobs", async ({ annotate }) => {
    const shard = "rows:bench";
    const c = await connect(shard);
    await hello(c, "bench-client");
    // Warm up past the change-log trim window (256 versions): every later commit pays its steady-state cost.
    for (let i = 0; i < 270; i++) await mut(c, "runs:add", { label: `warm${i}` });

    const N = 40;
    const wsRuns = row("insert, 0 user indexes (WS, dedup)", await perOp(shard, N, (i) => mut(c, "runs:add", { label: `r${i}` })));
    // A client that acknowledges settled mutations (feature "ack"): its outcomes never become dedup rows.
    const ca = await connect("rows:ack");
    await hello(ca, "ack-client", undefined, ["ack"]);
    const acked = async (label: string) => {
      const r = await mut(ca, "runs:add", { label });
      ca.send({ t: "ack", mids: [r.mid] });
      return r;
    };
    for (let i = 0; i < 270; i++) await acked(`warm${i}`);
    const wsAcked = row("insert, 0 user indexes (WS, client acks)", await perOp("rows:ack", N, (i) => acked(`a${i}`)));
    const fails = (ws: typeof c) => async (i: number) => {
      const mid = `fail${i}`;
      ws.send({ t: "mut", mid, fn: "messages:send", args: { channel: "f", body: "fail" } });
      expect(await ws.waitFor<MRes>(is("mres", (m) => m.mid === mid))).toMatchObject({ ok: false });
    };
    // No effect (nothing written, or an error), for a client that acks: the outcome stays in memory / the next ring
    // row, never a dedup row.
    const noopWs = row("mutation writing nothing (WS, client acks)", await perOp("rows:ack", N, () => mut(ca, "misc:noop", {})));
    const failWs = row("mutation that fails (WS, client acks)", await perOp("rows:ack", N, fails(ca)));
    ca.close();
    // Without "ack" the client never says it is done with an outcome: a dedup row, as for any other outcome.
    const noopNoAck = row("mutation writing nothing (WS, no ack)", await perOp(shard, N, () => mut(c, "misc:noop", {})));
    const failNoAck = row("mutation that fails (WS, no ack)", await perOp(shard, N, fails(c)));
    const httpRuns = row("insert, 0 user indexes (HTTP, no dedup)", await perOp(shard, N, (i) => api("mutation", { fn: "runs:add", args: { label: `h${i}` }, shard })));
    row("insert, 1 index + search index (WS)", await perOp(shard, N, (i) => mut(c, "messages:send", { channel: "b", body: `hello ${i}` })));
    const wide = row("insert, 3 user indexes (WS)", await perOp(shard, N, (i) => mut(c, "wide:add", { a: `a${i}`, b: i, c: `c${i}` })));
    // Read-modify-write of one of the three indexed fields: the document and that one index entry.
    const bump = row("patch 1 of 3 indexed fields, after a query (WS)", await perOp(shard, N, (i) => mut(c, "wide:bump", { a: `a${i}` })));
    // An optional field under one index (PR 3a): absent, a plain index still holds an entry (its key is `undefined`);
    // a sparse one holds none (NULL key, outside the partial index).
    const plainAbsent = row("insert, optional field absent, plain index (WS)", await perOp(shard, N, (i) => mut(c, "wide:addOpt", { sparse: false, a: `p${i}` })));
    const sparseAbsent = row("insert, optional field absent, sparse index (WS)", await perOp(shard, N, (i) => mut(c, "wide:addOpt", { sparse: true, a: `s${i}` })));
    const plainPresent = row("insert, optional field present, plain index (WS)", await perOp(shard, N, (i) => mut(c, "wide:addOpt", { sparse: false, a: `r${i}`, k: `k${i}` })));
    const sparsePresent = row("insert, optional field present, sparse index (WS)", await perOp(shard, N, (i) => mut(c, "wide:addOpt", { sparse: true, a: `t${i}`, k: `k${i}` })));
    const plainIds: string[] = [];
    const sparseIds: string[] = [];
    for (let i = 0; i < N; i++) plainIds.push((await mut(c, "wide:addOpt", { sparse: false, a: `q${i}` })).value);
    for (let i = 0; i < N; i++) sparseIds.push((await mut(c, "wide:addOpt", { sparse: true, a: `u${i}` })).value);
    const plainEnter = row("patch optional field absent → present, plain index (WS)", await perOp(shard, N, (i) => mut(c, "wide:setOpt", { id: plainIds[i], k: `k${i}` })));
    const sparseEnter = row("patch optional field absent → present, sparse index (WS)", await perOp(shard, N, (i) => mut(c, "wide:setOpt", { id: sparseIds[i], k: `k${i}` })));
    // Patch / delete on `messages` (one index; the search index is FTS5 over the body).
    const ids: string[] = [];
    for (let i = 0; i < N; i++) ids.push((await mut(c, "messages:send", { channel: "p", body: `x ${i}` })).value);
    row("patch, search-indexed field (WS)", await perOp(shard, N, (i) => mut(c, "messages:edit", { id: ids[i], body: `y ${i}` })));
    row("delete, 1 index + search index (WS)", await perOp(shard, N, (i) => mut(c, "messages:remove", { id: ids[i] })));

    // Subscriptions: start (snap) and stop, on a socket that already said hello; then a reconnect: a new socket
    // resubscribes with `resume` (the common reconnect path). Clients that negotiate "ident" (the current client)
    // and older ones (identity of each snapshot recorded in `_ember_sub_ident`).
    for (const [label, features] of [["", ["rowdiff", "ident"]], [", client without \"ident\"", undefined]] as const) {
      const s = await connect(shard);
      const clientId = `sub-client${label.length}`;
      await hello(s, clientId, undefined, features ? [...features] : undefined);
      const ik = new Map<number, string | undefined>();
      const base = label ? 3000 : 1000;
      row(`subscription start${label}`, await perOp(shard, N, async (i) => {
        const qid = base + i;
        s.send({ t: "sub", qid, fn: "messages:list", args: { channel: `s${i}` } });
        ik.set(qid, (await s.waitFor<Extract<ServerMessage, { t: "snap" }> & { ik?: string }>(is("snap", (m) => m.qid === qid))).ik);
      }));
      if (features) expect(ik.get(base)).toBeTypeOf("string");
      const r = await connect(shard);
      const ready = await hello(r, clientId, undefined, features ? [...features] : undefined);
      row(`subscription resume (reconnect)${label}`, await perOp(shard, N, async (i) => {
        const qid = base + i;
        const resume = { version: ready.version, epoch: ready.epoch, ...(ik.get(qid) ? { ik: ik.get(qid) } : {}) };
        r.send({ t: "sub", qid, fn: "messages:list", args: { channel: `s${i}` }, resume } as any);
        expect(await r.waitFor(is("snap", (m) => m.qid === qid))).toMatchObject({ unchanged: true });
      }));
      r.close();
      const noop = await perOp(shard, N, () => mut(s, "misc:noop", {}));
      row(`subscription stop${label}`, await perOp(shard, N, async (i) => {
        s.send({ t: "unsub", qid: base + i });
        await mut(s, "misc:noop", {}); // barrier: frames on one socket run in order
      }) - noop);
      s.close();
    }

    // Scheduler: scheduling one job a minute out (job row only), then scheduling one that runs now (the alarm
    // fires on its own: schedule + run, the run inserting one `runs` row and deleting the job).
    const later = row("mutation scheduling 1 job, 60 s out (WS)", await perOp(shard, N, (i) => mut(c, "jobs:later", { label: `l${i}` })));
    const pendingBefore = (await shardStub(shard).inspect()).jobs.length;
    const sched = await perOp(shard, N, async (i) => {
      await mut(c, "jobs:schedule", { items: [{ delayMs: 0, label: `j${i}` }] });
      await runAlarm(shardStub(shard));
    });
    expect((await shardStub(shard).inspect()).jobs.length).toBe(pendingBefore);
    row("schedule 1 job + run it (inserts 1 row)", sched);
    c.close();

    const report = `rows written per operation (shard ${shard})\n| operation | rows |\n|---|---|\n${table.map(([k, v]) => `| ${k} | ${v} |`).join("\n")}`;
    console.error(report);
    await annotate(report);
    // The measured budgets (docs/spikes/rows-written.md), exact, plus the transaction guard's rows (turn-guard.ts,
    // docs/design/partial-writes.md §1, #493): 1 for a commit with changes, whose change record closes it; 2 for any
    // other transaction of several writes; 0 for a single write or none.
    const [RECORDED, ROW] = [1, 2];
    expect(wsRuns).toBeGreaterThan(0); // the counter works here; 0 would make every guard vacuous
    // A sparse index skips the entry of a document without its field: one row less than the plain index.
    expect(sparseAbsent).toBeLessThanOrEqual(plainAbsent - 0.5);
    // With the field it holds the entry, as the plain index does: the same cost as a plain insert with the field.
    expect(Math.abs(sparsePresent - plainPresent)).toBeLessThanOrEqual(0.5);
    expect(sparseEnter).toBeLessThanOrEqual(plainEnter);
    expect(wsRuns).toBe(3 + RECORDED);
    expect(wsAcked).toBe(2 + RECORDED);
    expect(httpRuns).toBeCloseTo(2.13 + RECORDED, 1); // 0.13: the 5 outcomes the WebSocket mutations left in the ring (its size here) become dedup rows
    // Was 1 (a dedup row per outcome).
    expect(noopWs).toBe(0);
    expect(failWs).toBe(0);
    expect(noopNoAck).toBe(1); // the dedup row alone, no guard
    expect(failNoAck).toBe(1);
    expect(wide).toBe(6 + RECORDED);
    // Doc + by_b entry + ring row + dedup row: an UPDATE of every column would also rewrite by_a and by_c (6).
    expect(bump).toBe(4 + RECORDED);
    // The job row, its two index entries and the dedup row; no change record. Then the run, whose insert has one.
    expect(later).toBe(4 + ROW);
    expect(sched).toBeCloseTo(8.13 + ROW + RECORDED, 1);
  }, 240_000);

  it("compact format 3 in a Durable Object: no `_k_by_creation_time` column, marker 3, same rows written", async ({ annotate }) => {
    const shard = "rows:format3";
    const c = await connect(shard);
    await hello(c, "format3-client");
    for (let i = 0; i < 270; i++) await mut(c, "runs:add", { label: `warm${i}` });
    const insert = await perOp(shard, 20, (i) => mut(c, "runs:add", { label: `r${i}` }));
    c.close();
    const info = await runInDurableObject(shardStub(shard), (_i, state) => {
      const one = (q: string) => state.storage.sql.exec(q).toArray()[0] as Record<string, unknown>;
      return {
        ddl: String(one(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'runs'`).sql),
        marker: one(`SELECT value FROM _ember_meta WHERE key = 'storage'`).value,
        // What format 2 stored per row in `_k_by_creation_time`: [_creationTime, _id] (tag + 8 bytes, tag + id + 0).
        keyBytes: Number(one(`SELECT avg(1 + 8 + 1 + length(CAST("_id" AS BLOB)) + 1) AS b FROM runs`).b),
      };
    });
    expect(info.ddl).not.toContain("_k_by_creation_time");
    expect(info.marker).toBe("3");
    const report = `compact format 3 (shard ${shard}): insert (WS, dedup) ${Math.round(insert * 100) / 100} rows written; ${info.keyBytes} bytes of by_creation_time key no longer stored per document`;
    console.error(report);
    await annotate(report);
    // The column was never indexed: rows written are the format 2 budget (insert test above, with the guard's row).
    expect(insert).toBe(4);
  }, 120_000);
});
