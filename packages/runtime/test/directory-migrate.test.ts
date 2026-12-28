// `ember shards directory migrate` as the runtime serves it (#218 slice 4b2′, docs/design/catalog.md §9.1, §9.2) under
// the test flag (the `catalog` project's `define`): `start` closes the root, buckets refuse registrations while it says
// `closed` and count them, global:main refuses forwards and restores meanwhile; `--abort` before `open`; the
// CLI-driven copy and both sides of `GET /shards/migration/verify` (count and DocSetHash, a tail written by old code, a
// changed bucket); `open` (refused when `max(rowid)` moved; the W5 marker; the held shard registers on its retry);
// M2 after `open`; the legacy table's batched deletion, `keepLegacy` and `dropLegacy`; the root's registry sentinels.
// The steps run in order on one environment (isolated storage per file), as one migration would.
import { env, evictDurableObject, runInDurableObject, SELF } from "cloudflare:test";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { bucketOf, DIR_PROTOCOL, DocSetHash, type DirLayoutRecord } from "@freecorps/ember-server";
import { DIR_TEST_FLAG, dirTest, SENTINEL_KEY, type DirRoot, type SentinelSink } from "../src/directory.ts";
import { GATE_META } from "../src/directory-gate.ts";
import { BROADCAST_DDL } from "../src/replicated.ts";
import { SHARDS_TABLE_DDL } from "../src/metrics.ts";
import type { Shard } from "../src/shard.ts";
import { byHand, runAlarm } from "./alarms.ts";
import { alarmUntil, api, evicted } from "./helpers.ts";

const N = 32;
const REC: DirLayoutRecord = { layout: "buckets", n: N, incarnation: "mig-1" };
const SECRET = `buckets:${N}:${REC.incarnation}`;
const START = { n: N, incarnation: REC.incarnation };

const byName = (name: string) => env.SHARD.get(env.SHARD.idFromName(name));
const bucket = (b: number) => byName(`_dir:${b}`);
const root = () => byName("_dir:root");
const gm = () => byName("global:main");

const call = (path: string, init: RequestInit = {}) => SELF.fetch(`http://ember${path}`, { ...init, headers: { authorization: "Bearer admin-secret", ...(init.headers as Record<string, string> | undefined) } });
const getJson = async <T = Record<string, unknown>>(path: string) => (await call(path)).json() as Promise<T>;
const post = (body: unknown) => call("/api/_ember/shards/migration", { method: "POST", body: JSON.stringify(body) });

type Inner = { registerInCatalog(resync: boolean): Promise<void>; setShardName(name: string): void; getMeta(k: string): string | null; setMeta(k: string, v: string): void; maintenance(): Promise<void>; dir: unknown };
const inner = (i: Shard) => i as unknown as Inner;

async function rowsOf(stub: DurableObjectStub<Shard>, sql: string, ...params: SqlStorageValue[]): Promise<Array<Record<string, unknown>>> {
  return runInDurableObject(stub, (_i: Shard, state) => state.storage.sql.exec(sql, ...params).toArray());
}
const legacyCount = async () => Number((await rowsOf(gm(), "SELECT COUNT(*) AS n FROM _ember_shard_directory"))[0]!.n);
const legacyRow = async (shard: string) => (await rowsOf(gm(), "SELECT registered_at FROM _ember_shard_directory WHERE shard = ?", shard))[0]?.registered_at ?? null;
const bucketRow = async (shard: string) => (await rowsOf(bucket(bucketOf(shard, N)), "SELECT registered_at FROM _ember_dir_shards WHERE kind || ':' || key = ?", shard))[0]?.registered_at ?? null;

/** Registers `name` the way its boot does: the time it registered, or null when it did not. */
async function register(name: string): Promise<string | null> {
  return runInDurableObject(byName(name), async (i: Shard) => {
    inner(i).setShardName(name);
    await inner(i).registerInCatalog(false);
    return inner(i).getMeta("dir_registered") ?? inner(i).getMeta("catalog_registered");
  });
}

function names(kind: string, count: number): string[] {
  return Array.from({ length: count }, (_, i) => `${kind}:${crypto.randomUUID().slice(0, 8)}${i}`);
}

/** Legacy rows as old code wrote them. */
async function oldCodeWrites(rows: Array<{ shard: string; at: number }>): Promise<void> {
  await runInDurableObject(gm(), (_i: Shard, state) => {
    for (const q of BROADCAST_DDL) state.storage.sql.exec(q);
    for (const { shard, at } of rows) {
      const colon = shard.indexOf(":");
      state.storage.sql.exec("INSERT INTO _ember_shard_directory (shard, kind, key, registered_at) VALUES (?, ?, ?, ?)", shard, colon < 0 ? shard : shard.slice(0, colon), shard.slice(colon + 1), at);
    }
  });
}

/** The copy as the CLI drives it: `{ copy, after }` until `next` is null; the last cursor. */
async function copyAll(after = 0): Promise<number> {
  let at: Record<string, number> | null = { after };
  let last = after;
  for (let k = 0; at !== null && k < 500; k++) {
    const r = (await (await post({ copy: true, ...START, ...at })).json()) as { ok: boolean; next: Record<string, number> | null };
    expect(r.ok).toBe(true);
    if (r.next) last = r.next.after!;
    at = r.next;
  }
  return last;
}

/** `--abort`'s runtime half as the CLI drives it: the root, then the buckets in pages of 32. */
async function abortAll(incarnation: string, n: number): Promise<Response> {
  let res!: Response;
  for (let from: number | null = 0, k = 0; from !== null && k < 200; k++) {
    res = await post({ abort: true, incarnation, n, from });
    if (res.status !== 200) return res;
    from = ((await res.clone().json()) as { next: number | null }).next;
  }
  return res;
}

type Side = { count: number; sum: string; invalid: string[]; maxRowid: number; held: number; dirDoId?: string; state?: string };
/** Both sides of the verify, paged and summed as the CLI does (DocSetHash sums are additive). */
async function verify(side: "legacy" | "buckets"): Promise<Side> {
  const out: Side = { count: 0, sum: "0".repeat(32), invalid: [], maxRowid: 0, held: 0 };
  for (let at: number | null = 0, k = 0; at !== null && k < 100; k++) {
    type Page = { ok: boolean; count: number; sum: string; next: number | null; invalid?: string[]; maxRowid?: number; held?: number; dirDoId?: string; state?: string };
    const p: Page = await getJson<Page>(`/api/_ember/shards/migration/verify?side=${side}&${side === "legacy" ? "after" : "from"}=${at}`);
    expect(p.ok, JSON.stringify(p)).toBe(true);
    const h = new DocSetHash();
    h.merge({ count: out.count, sum: out.sum });
    h.merge({ count: p.count, sum: p.sum });
    Object.assign(out, { count: h.count, sum: h.sum, held: out.held + (p.held ?? 0), invalid: [...out.invalid, ...(p.invalid ?? [])] });
    if (p.maxRowid !== undefined) out.maxRowid = p.maxRowid;
    if (p.dirDoId !== undefined) Object.assign(out, { dirDoId: p.dirDoId, state: p.state });
    at = p.next;
  }
  return out;
}

const status = () => getJson<{ layout: string; state?: string | null; maxRowid: number; dirDoId: string | null; keepLegacy?: boolean }>("/api/_ember/shards/migration");

const VALID = names("legacy", 60);
const INVALID = ["nocolon", "bad name:x"];
/** A shard whose first registration falls in the pause. */
const [HELD] = names("newkind", 1);

beforeAll(async () => {
  expect(DIR_TEST_FLAG).toBe(true);
  await oldCodeWrites([...VALID, ...INVALID].map((shard, k) => ({ shard, at: 1_700_000_000_000 + k })));
});

afterEach(() => {
  delete dirTest.layout;
  delete dirTest.deleteBatch;
});

describe("`start` closes the registrations (§9.1 step 3)", () => {
  it("a CLI from before slice 6b′ (no `cli` level in its body) is refused at start and open, before anything (review B on #379, nm4)", async () => {
    // A 6a′ CLI's request, as it sends it: `{ start, n, incarnation }`.
    const old = await post({ start: true, ...START });
    expect(old.status).toBe(409);
    expect(await old.json()).toMatchObject({ error: { code: "cli_too_old", message: expect.stringMatching(/needs an ember CLI from admin API level 32/) } });
    expect(await status()).toMatchObject({ layout: "global" });
    expect((await post({ start: true, cli: 31, ...START })).status).toBe(409);
    expect((await post({ start: true, cli: 32, ...START })).status).toBe(200);
    const opened = await post({ open: true, incarnation: REC.incarnation, maxRowid: (await status()).maxRowid });
    expect(opened.status).toBe(409);
    expect(await status()).toMatchObject({ state: "closed", moved: false });
  });

  it("the root adopts the record `closed`; GET /shards/migration says so", async () => {
    expect((await post({ start: true, cli: 32, ...START })).status).toBe(200);
    expect(await status()).toMatchObject({ layout: "buckets", state: "closed" });
  });

  it("a new shard's registration is refused by its bucket (DirectoryClosed) and counted; global:main refuses its forward; nothing registers", async () => {
    dirTest.layout = SECRET;
    expect(await register(HELD!)).toBeNull();
    expect(await bucketRow(HELD!)).toBeNull();
    const b = bucketOf(HELD!, N);
    const before = ((await bucket(b).dirSum(b)) as { held: number }).held;
    expect(before).toBeGreaterThan(0);
    expect(await bucket(b).dirRegister({ p: DIR_PROTOCOL, ...START, b, shard: HELD! })).toMatchObject({ ok: false, code: "DirectoryClosed" });
    expect(await bucket(b).dirSum(b)).toMatchObject({ ok: true, held: before + 1 });
    // The forward: global:main refuses it while closed (the bucket's refusal), never a legacy row.
    expect(await gm().registerShard(HELD!).then(() => null, (e: unknown) => String(e))).toMatch(/DirectoryClosed/);
    expect(await legacyRow(HELD!)).toBeNull();
  });

  it("a restore of global:main is refused while the root says closed: 409 directory_busy, nothing scheduled", async () => {
    const res = await call("/api/_ember/restore", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ shard: "global:main", bookmark: "0000000a-0000000b-0000000c-0123456789abcdef" }) });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ ok: false, error: { code: "directory_busy" } });
    expect(await rowsOf(gm(), "SELECT v FROM _ember_rt_meta WHERE k = 'restore_pending'")).toEqual([]);
  });

  it("`open` is refused until the layout secret is deployed (not_deployed)", async () => {
    const res = await post({ open: true, cli: 32, incarnation: REC.incarnation, maxRowid: (await status()).maxRowid });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: { code: "not_deployed" } });
  });
});

describe("`--abort` before `open` (§9.1 Abort): back to the state before the migration (#351 B1, M2)", () => {
  /** Legacy rows the aborted copy copied, gone or changed in the legacy table before the re-run (a restore of global:main). */
  const EXTRA = names("gone", 3);

  it("another incarnation is refused; the right one drops the root's record, occupancy and owed sentinels, then every bucket's rows; registrations are global again", async () => {
    dirTest.layout = SECRET;
    await oldCodeWrites(EXTRA.map((shard) => ({ shard, at: 7 })));
    await copyAll(); // occupancy, sentinels and bucket rows exist, as after a copy
    expect(Number((await rowsOf(root(), "SELECT COUNT(*) AS n FROM _ember_dir_occupancy"))[0]!.n)).toBeGreaterThan(0);
    // A shard created in the pause (review A's A-m1 on #386, slice 7a′2): its first request's forced registry report is
    // skipped in the `buckets` layout but stays owed (`catalog_due`), through a tick, until `global` again.
    await env.EMBER_REGISTRY.prepare(SHARDS_TABLE_DDL).run();
    const registryRow = async (s: string) => (await env.EMBER_REGISTRY.prepare("SELECT shard FROM shards WHERE shard = ?").bind(s).all()).results;
    const [late] = names("pausenew", 1);
    // Its first request boots it (the migration's forced report); the gate holds it, its registration refused (503).
    expect((await api("mutation", { fn: "messages:send", args: { channel: "c", body: "x" }, shard: late! })).status).toBe(503);
    const tickLate = () => runInDurableObject(byName(late!), (i: Shard) => inner(i).maintenance());
    await tickLate();
    expect(await runInDurableObject(byName(late!), (i: Shard) => inner(i).getMeta("catalog_due"))).toBe("1");
    expect(await registryRow(late!)).toEqual([]);
    expect((await abortAll("other", N)).status).toBe(400);
    const res = await abortAll(REC.incarnation, N);
    expect(res.status, await res.clone().text()).toBe(200);
    // While the version still carries the secret the environment is bucketed (it routes into buckets), and a root
    // without a record says so (`rootLayout: false`, never `global`: #348 N1); abort's step 1 deployed the previous
    // version, which carries none, and from there the environment is global again.
    expect(await status()).toMatchObject({ layout: "buckets", rootLayout: false, moved: false });
    delete dirTest.layout;
    expect(await status()).toMatchObject({ layout: "global", moved: false });
    expect(await rowsOf(root(), "SELECT k FROM _ember_rt_meta WHERE k IN ('dir_layout', 'dir_state')")).toEqual([]);
    expect(await rowsOf(root(), "SELECT 1 FROM _ember_dir_occupancy")).toEqual([]);
    expect(await rowsOf(root(), "SELECT 1 FROM _ember_dir_sentinels")).toEqual([]);
    for (let b = 0; b < N; b++) {
      expect(await bucket(b).dirSum(b)).toMatchObject({ ok: true, count: 0, held: 0 });
      expect(await bucket(b).dirKinds(b)).toEqual({ ok: true, pairs: [] });
      expect(await rowsOf(bucket(b), "SELECT k FROM _ember_rt_meta WHERE k IN ('dir_layout', 'dir_state', 'root_do_id')")).toEqual([]);
    }
    // The pause's shard, idle since (nothing committed after its last tick): the tick pays only what is owed, and the
    // shard has its registry row.
    await tickLate();
    expect(await registryRow(late!)).toEqual([{ shard: late }]);
    // Idempotent; the previous version (no secret) registers through global:main, as before the migration.
    expect((await abortAll(REC.incarnation, N)).status).toBe(200);
    const [plain] = names("afterabort", 1);
    expect(await register(plain!)).not.toBeNull();
    expect(await legacyRow(plain!)).not.toBeNull();
  });

  it("a stale copy of the aborted run is refused, before and after another run starts; a re-run takes another n and incarnation", async () => {
    const stale = async () => ((await (await post({ copy: true, ...START, after: 0 })).json()) as { ok: boolean }).ok;
    expect(await stale()).toBe(false);
    const OTHER = { n: 16, incarnation: "mig-other" };
    expect((await post({ start: true, cli: 32, ...OTHER })).status).toBe(200);
    expect(await stale()).toBe(false);
    for (let b = 0; b < N; b++) expect(await bucket(b).dirSum(b)).toMatchObject({ ok: true, count: 0 });
    expect((await abortAll(OTHER.incarnation, OTHER.n)).status).toBe(200);
  });

  it("the legacy table changed after the abort (rows gone, a later registeredAt); the re-run starts closed again on empty buckets", async () => {
    await runInDurableObject(gm(), (_i: Shard, state) => {
      for (const shard of EXTRA) state.storage.sql.exec("DELETE FROM _ember_shard_directory WHERE shard = ?", shard);
      state.storage.sql.exec("UPDATE _ember_shard_directory SET registered_at = registered_at + 1000 WHERE shard = ?", VALID[1]!);
    });
    expect((await post({ start: true, cli: 32, ...START })).status).toBe(200);
    expect(await status()).toMatchObject({ layout: "buckets", state: "closed" });
    // Two registrations held in the pause (the second paced: no root call within the second).
    const b = bucketOf(HELD!, N);
    for (let k = 0; k < 2; k++) expect(await bucket(b).dirRegister({ p: DIR_PROTOCOL, ...START, b, shard: HELD! })).toMatchObject({ ok: false, code: "DirectoryClosed" });
  });
});

describe("the copy and the verify (§9.1 steps 5 and 6)", () => {
  let cursor = 0;

  it("both sides agree on count and DocSetHash; the names the catalog cannot hold are listed, not counted", async () => {
    dirTest.layout = SECRET;
    cursor = await copyAll();
    const legacy = await verify("legacy");
    const buckets = await verify("buckets");
    expect(legacy.invalid.sort()).toEqual([...INVALID].sort());
    expect(legacy.count).toBe((await legacyCount()) - INVALID.length);
    expect(buckets).toMatchObject({ count: legacy.count, sum: legacy.sum, state: "closed", dirDoId: (await status()).dirDoId, held: 2 });
  });

  it("a row old code wrote after the copy: max(rowid) moved, the sides differ, the tail's copy makes them agree", async () => {
    dirTest.layout = SECRET;
    const [late] = names("late", 1);
    await oldCodeWrites([{ shard: late!, at: 5 }]);
    const legacy = await verify("legacy");
    expect(legacy.maxRowid).toBeGreaterThan(cursor);
    expect((await verify("buckets")).sum).not.toBe(legacy.sum);
    cursor = await copyAll(cursor);
    expect((await verify("buckets")).sum).toBe(legacy.sum);
  });

  it("a bucket row removed, an extra row, a changed registeredAt: each makes the sides differ", async () => {
    const legacy = await verify("legacy");
    const name = VALID[0]!;
    const b = bucket(bucketOf(name, N));
    const [kind, key] = [name.slice(0, name.indexOf(":")), name.slice(name.indexOf(":") + 1)];
    const at = Number(await bucketRow(name));
    const edits: Array<[string, string]> = [
      ["UPDATE _ember_dir_shards SET registered_at = registered_at + 1 WHERE kind = ? AND key = ?", "UPDATE _ember_dir_shards SET registered_at = registered_at - 1 WHERE kind = ? AND key = ?"],
      ["UPDATE _ember_dir_shards SET key = key || 'x' WHERE kind = ? AND key = ?", "UPDATE _ember_dir_shards SET key = substr(key, 1, length(key) - 1) WHERE kind = ? AND key = ? || 'x'"],
    ];
    for (const [change, undo] of edits) {
      await rowsOf(b, change, kind, key);
      expect((await verify("buckets")).sum, change).not.toBe(legacy.sum);
      await rowsOf(b, undo, kind, key);
      expect((await verify("buckets")).sum).toBe(legacy.sum);
    }
    // Removed, then put back.
    const row = (await rowsOf(b, "SELECT * FROM _ember_dir_shards WHERE kind = ? AND key = ?", kind, key))[0]!;
    await rowsOf(b, "DELETE FROM _ember_dir_shards WHERE kind = ? AND key = ?", kind, key);
    expect(await verify("buckets")).toMatchObject({ count: legacy.count - 1 });
    const cols = Object.keys(row);
    await rowsOf(b, `INSERT INTO _ember_dir_shards (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`, ...(Object.values(row) as SqlStorageValue[]));
    expect(await verify("buckets")).toMatchObject({ count: legacy.count, sum: legacy.sum });
    expect(Number(await bucketRow(name))).toBe(at);
    // The root's occupancy missing a group a bucket holds (#351 m1): listed by the page that holds it, then whole again.
    const ob = bucketOf(name, N);
    const page = () => getJson<{ unoccupied: string[] }>(`/api/_ember/shards/migration/verify?side=buckets&from=${ob - (ob % 32)}`);
    expect((await page()).unoccupied).toEqual([]);
    await rowsOf(root(), "DELETE FROM _ember_dir_occupancy WHERE ns = 'shards' AND grp = ? AND bucket = ?", kind, ob);
    expect((await page()).unoccupied).toEqual([`${kind}@${ob}`]);
    await rowsOf(root(), "INSERT INTO _ember_dir_occupancy (ns, grp, bucket) VALUES ('shards', ?, ?)", kind, ob);
    expect((await page()).unoccupied).toEqual([]);
  });
});

describe("reports during the pause (slice 7a′1, review A M1 and m7)", () => {
  it("a shard whose row is not copied: one held registration per backoff window, not a loop; a fence is not counted as held", async () => {
    dirTest.layout = SECRET;
    let t = Date.now() + 10 * 365 * 86_400_000; // years ahead: no alarm fires by itself
    dirTest.now = () => t;
    dirTest.random = () => 0;
    vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const b = bucketOf(HELD!, N);
      let name: string;
      do name = `pausekind:${crypto.randomUUID().slice(0, 12)}`;
      while (bucketOf(name, N) !== b);
      const held = async () => ((await bucket(b).dirSum(b)) as { held: number }).held;
      // A legacy shard (registered with global:main before the migration, no bucket row yet) with a report due.
      await runInDurableObject(byName(name), (i: Shard) => {
        inner(i).setMeta("catalog_registered", "1700000000000");
        inner(i).setShardName(name);
      });
      const h0 = await held();
      await runInDurableObject(byName(name), async (i: Shard) => {
        (i as unknown as { reports: { markDue(now: number): void } }).reports.markDue(t);
        await (i as unknown as { sendDirReport(): Promise<void> }).sendDirReport();
      });
      // `unknown` (reports are accepted while closed), one registration refused and held, the report paced by it.
      expect(await held()).toBe(h0 + 1);
      const m = await runInDurableObject(byName(name), (i: Shard) => ({ at: inner(i).getMeta("dir_report_at"), rereg: inner(i).getMeta("dir_rereg_at"), due: inner(i).getMeta("dir_report_due") }));
      expect(m).toMatchObject({ at: m.rereg, due: "1" });
      expect(Number(m.at)).toBeGreaterThan(t);
      await runInDurableObject(byName(name), (i: Shard) => i.alarm());
      expect(await held()).toBe(h0 + 1);
      for (let w = 2; w <= 4; w++) {
        t = Number(await runInDurableObject(byName(name), (i: Shard) => inner(i).getMeta("dir_rereg_at")));
        await runInDurableObject(byName(name), (i: Shard) => i.alarm());
        expect(await held()).toBe(h0 + w);
      }
      // A report fence refused while closed is not a held registration (m7).
      expect(await bucket(b).dirReportFence({ p: DIR_PROTOCOL, ...START, b, shard: name })).toMatchObject({ ok: false, code: "DirectoryClosed" });
      expect(await held()).toBe(h0 + 4);
      // The count back to the pause's own registrations, as the steps below expect it.
      await rowsOf(bucket(b), "UPDATE _ember_rt_meta SET v = ? WHERE k = 'dir_held'", String(h0));
    } finally {
      delete dirTest.now;
      delete dirTest.random;
    }
  });
});

describe("`open` (§9.1 step 7, §9.2)", () => {
  it("refused when max(rowid) moved since the verify (rowid_moved); then the marker, the root `open`, and the held shard registers on its retry", async () => {
    dirTest.layout = SECRET;
    const { maxRowid } = await verify("legacy");
    const moved = await post({ open: true, cli: 32, incarnation: REC.incarnation, maxRowid: maxRowid - 1 });
    expect(moved.status).toBe(409);
    expect(await moved.json()).toMatchObject({ error: { code: "rowid_moved" } });
    expect(await status()).toMatchObject({ state: "closed" });
    // The pacing (#351 m5), on a frozen clock: a bucket that heard `closed` asks the root nothing within the second,
    // whatever the kind, so it still refuses right after `open`; a second later it asks again and registers.
    const [paced] = names("pacedkind", 1);
    const pb = bucketOf(paced!, N);
    // Ahead of any `closed` this bucket heard in real time (the copy's imports), so the first call reaches the root.
    const t0 = Date.now() + 10_000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(t0);
    const reg = () => bucket(pb).dirRegister({ p: DIR_PROTOCOL, ...START, b: pb, shard: paced! });
    try {
      expect(await reg()).toMatchObject({ ok: false, code: "DirectoryClosed" });
      // `--keep-legacy`: global:main keeps the table (its alarm deletes nothing until `--drop-legacy`).
      const res = await post({ open: true, cli: 32, incarnation: REC.incarnation, maxRowid, keepLegacy: true });
      expect(res.status, await res.clone().text()).toBe(200);
      expect(await res.json()).toMatchObject({ ok: true, lossy: false, record: REC });
      clock.mockReturnValue(t0 + 999);
      expect(await reg()).toMatchObject({ ok: false, code: "DirectoryClosed" });
      clock.mockReturnValue(t0 + 1000);
      expect(await reg()).toMatchObject({ ok: true });
    } finally {
      clock.mockRestore();
    }
    expect(await status()).toMatchObject({ layout: "buckets", state: "open", keepLegacy: true });
    expect(String((await rowsOf(gm(), "SELECT v FROM _ember_rt_meta WHERE k = 'rt_schema'"))[0]!.v)).toMatch(/^\d+\+catalog$/);
    // Idempotent, even with a stale maxRowid (a re-sent open after the alarm deleted rows); `--abort` is refused from
    // now on (no rollback after open).
    expect((await post({ open: true, cli: 32, incarnation: REC.incarnation, maxRowid })).status).toBe(200);
    expect((await post({ open: true, cli: 32, incarnation: REC.incarnation, maxRowid: maxRowid + 5 })).status).toBe(200);
    expect((await post({ open: true, cli: 32, incarnation: "mig-other", maxRowid })).status).toBe(400);
    expect(await status()).toMatchObject({ moved: true });
    const abort = await post({ abort: true, incarnation: REC.incarnation, n: N });
    expect(abort.status).toBe(409);
    expect(await abort.json()).toMatchObject({ error: { code: "directory_open" } });
    // The root's own refusal, whatever global:main says: the root drops nothing once open.
    expect(await root().dirAbort({ incarnation: REC.incarnation })).toMatchObject({ ok: false, reason: "open" });
    expect(await status()).toMatchObject({ layout: "buckets", state: "open" });
    // The held shard's gate retries at the end of its period (§5's persisted backoff, brought forward here); its bucket
    // learns `open` at that registration (a restarted bucket asks the root at once).
    const b = bucketOf(HELD!, N);
    await evictDurableObject(bucket(b));
    expect(await runInDurableObject(byName(HELD!), (i: Shard) => inner(i).getMeta(GATE_META.until))).not.toBeNull();
    await runInDurableObject(byName(HELD!), (i: Shard) => inner(i).setMeta(GATE_META.until, String(Date.now() - 1)));
    expect(await register(HELD!)).not.toBeNull();
    expect(await bucketRow(HELD!)).not.toBeNull();
    expect(await legacyRow(HELD!)).toBeNull();
    expect(await bucket(b).dirSum(b)).toMatchObject({ ok: true, state: "open" });
  });

  it("#351 B1: after abort, a re-run and open, the reader lists every copied legacy row (the root's occupancy is whole)", async () => {
    dirTest.layout = SECRET;
    const listed: string[] = [];
    for (let cursor: string | null = null, k = 0; k < 50; k++) {
      const p: { ok: boolean; shards: Array<{ shard: string }>; next: string | null } = await getJson(`/api/_ember/shards?kinds=all&limit=200${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
      expect(p.ok, JSON.stringify(p)).toBe(true);
      listed.push(...p.shards.map((x) => x.shard));
      if (!p.next) break;
      cursor = p.next;
    }
    expect(listed.filter((x) => x.startsWith("legacy:")).sort()).toEqual([...VALID].sort());
    expect(listed.filter((x) => x.startsWith("gone:"))).toEqual([]);
  });

  it("M2: after open, a receiving kind's announcement is still served and a stale-layout shard is forwarded, never held", async () => {
    dirTest.layout = SECRET;
    // Restarted buckets ask the root at once (no `closed` heard within the second), as after the pause's pacing.
    for (let b = 0; b < N; b++) await evicted(bucket(b));
    const [target] = names("receiver", 1);
    expect(await register(target!)).not.toBeNull();
    const at = Number(await bucketRow(target!));
    // The replica target's announcement (`dir`, §8): served with the marker present, no legacy row.
    expect(await gm().registerShard(target!, { dir: { registeredAt: at } })).toMatchObject({ registered: false });
    expect(await legacyRow(target!)).toBeNull();
    const [stale] = names("stalefwd", 1);
    const ack = await runInDurableObject(byName(stale!), async (i: Shard) => {
      inner(i).setShardName(stale!);
      inner(i).setMeta("dir_layout", JSON.stringify({ ...REC, incarnation: "stale-inc" }));
      await inner(i).registerInCatalog(false);
      return inner(i).getMeta("dir_registered");
    });
    expect(ack).not.toBeNull();
    expect(await bucketRow(stale!)).not.toBeNull();
    // Without the layout (legacy writes), global:main refuses: the catalog moved.
    delete dirTest.layout;
    expect(await gm().registerShard(names("legacywrite", 1)[0]!).then(() => null, (e: unknown) => String(e))).toMatch(/catalog/i);
  });

  it("the legacy table is deleted in batches by global:main's alarm; keepLegacy keeps it; dropLegacy resumes the deletion", async () => {
    dirTest.layout = SECRET;
    dirTest.deleteBatch = 7;
    const before = await legacyCount();
    expect(before).toBeGreaterThan(14);
    await runAlarm(gm());
    expect(await legacyCount()).toBe(before);
    expect(await status()).toMatchObject({ keepLegacy: true });
    // A batch while kept deletes nothing; once dropped, one batch, read around it in one synchronous section.
    const one = await runInDurableObject(gm(), (i: Shard, state) => {
      const kept = (i as unknown as { legacy: { deleteBatch(): boolean } }).legacy.deleteBatch();
      return { kept, a: Number(state.storage.sql.exec("SELECT COUNT(*) AS n FROM _ember_shard_directory").one().n) };
    });
    expect(one).toEqual({ kept: false, a: before });
    // The alarm by hand from here: by itself it may have deleted every batch before the look at one.
    const batch = await byHand(gm(), async () => {
      expect((await post({ dropLegacy: true })).status).toBe(200);
      expect(await status()).toMatchObject({ keepLegacy: false });
      return runInDurableObject(gm(), (i: Shard, state) => {
        const n = () => Number(state.storage.sql.exec("SELECT COUNT(*) AS n FROM _ember_shard_directory").one().n);
        const b = n();
        const more = (i as unknown as { legacy: { deleteBatch(): boolean } }).legacy.deleteBatch();
        return { deleted: b - n(), more, left: n() };
      });
    });
    expect(batch.deleted).toBe(Math.min(7, before));
    expect(batch.more).toBe(batch.left > 0);
    await alarmUntil(gm(), async () => (await legacyCount()) === 0);
    expect(await legacyCount()).toBe(0);
  });
});

describe("the root's registry sentinels (§7.3, K12)", () => {
  /** A registry sink that records its inserts, or fails them. */
  const sink = (fail = false) => {
    const rows: unknown[][] = [];
    const s: SentinelSink = {
      project: "test",
      env: "test",
      db: {
        prepare: () => ({
          bind: (...v: unknown[]) => ({
            run: async () => {
              if (fail) throw new Error("D1 down");
              rows.push(v);
              return {};
            },
          }),
        }),
      },
    };
    return { s, rows };
  };

  it("a kind occupied for the first time owes its sentinel; the alarm writes it once, and retries with a backoff when D1 fails", async () => {
    const out = await runInDurableObject(root(), async (i: Shard) => {
      const dir = inner(i).dir as DirRoot;
      expect(await dir.occupy({ p: DIR_PROTOCOL, b: 3, pairs: [["shards", "sentinelkind"]], layout: { n: N, incarnation: REC.incarnation } })).toMatchObject({ ok: true, adopted: true });
      const failing = sink(true);
      const t0 = Date.now();
      const retryAt = await dir.alarm(failing.s);
      const ok = sink();
      const next = await dir.alarm(ok.s);
      const again = await dir.alarm(ok.s);
      return { retryIn: (retryAt ?? 0) - t0, rows: ok.rows, next, again };
    });
    expect(out.retryIn).toBeGreaterThanOrEqual(60_000);
    expect(out.rows).toContainEqual(["test", "test", `sentinelkind:${SENTINEL_KEY}`, "sentinelkind", SENTINEL_KEY]);
    expect(out.next).toBeNull();
    expect(out.again).toBeNull();
  });

  it("without the registry binding the owed sentinels are kept, and written by a later alarm that has it (#351)", async () => {
    const out = await runInDurableObject(root(), async (i: Shard) => {
      const dir = inner(i).dir as DirRoot;
      dir.occupy({ p: DIR_PROTOCOL, b: 4, pairs: [["shards", "unboundkind"]], layout: { n: N, incarnation: REC.incarnation } });
      const unbound = await dir.alarm({ db: undefined, project: "test", env: "test" });
      const ok = sink();
      const next = await dir.alarm(ok.s);
      return { unbound, rows: ok.rows, next };
    });
    expect(out.unbound).toBeNull();
    expect(out.rows).toContainEqual(["test", "test", `unboundkind:${SENTINEL_KEY}`, "unboundkind", SENTINEL_KEY]);
    expect(out.next).toBeNull();
  });
});
