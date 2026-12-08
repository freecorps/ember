// `ember shards directory migrate` as the runtime serves it (#218 slice 4b2′, docs/design/catalog.md §9.1, §9.2) under
// the test flag (the `catalog` project's `define`): `start` closes the root, buckets refuse registrations while it says
// `closed` and count them, global:main refuses forwards and restores meanwhile; `--abort` before `open`; the
// CLI-driven copy and both sides of `GET /shards/migration/verify` (count and DocSetHash, a tail written by old code, a
// changed bucket); `open` (refused when `max(rowid)` moved; the W5 marker; the held shard registers on its retry);
// M2 after `open`; the legacy table's batched deletion, `keepLegacy` and `dropLegacy`; the root's registry sentinels.
// The steps run in order on one environment (isolated storage per file), as one migration would.
import { env, evictDurableObject, runDurableObjectAlarm, runInDurableObject, SELF } from "cloudflare:test";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { bucketOf, DIR_PROTOCOL, DocSetHash, type DirLayoutRecord } from "@freecorps/ember-server";
import { DIR_TEST_FLAG, dirTest, SENTINEL_KEY, type DirRoot, type SentinelSink } from "../src/directory.ts";
import { GATE_META } from "../src/directory-gate.ts";
import { BROADCAST_DDL } from "../src/replicated.ts";
import type { Shard } from "../src/shard.ts";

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

type Inner = { registerInCatalog(resync: boolean): Promise<void>; setShardName(name: string): void; getMeta(k: string): string | null; setMeta(k: string, v: string): void; dir: unknown };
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
  it("the root adopts the record `closed`; GET /shards/migration says so", async () => {
    expect((await post({ start: true, ...START })).status).toBe(200);
    expect(await status()).toMatchObject({ layout: "buckets", state: "closed" });
  });

  it("a new shard's registration is refused by its bucket (DirectoryClosed) and counted; global:main refuses its forward; nothing registers", async () => {
    dirTest.layout = SECRET;
    expect(await register(HELD!)).toBeNull();
    expect(await bucketRow(HELD!)).toBeNull();
    const b = bucketOf(HELD!, N);
    expect(await bucket(b).dirRegister({ p: DIR_PROTOCOL, ...START, b, shard: HELD! })).toMatchObject({ ok: false, code: "DirectoryClosed" });
    expect(await bucket(b).dirSum(b)).toMatchObject({ ok: true, held: expect.any(Number) });
    expect(((await bucket(b).dirSum(b)) as { held: number }).held).toBeGreaterThanOrEqual(2);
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
    const res = await post({ open: true, maxRowid: (await status()).maxRowid });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: { code: "not_deployed" } });
  });
});

describe("`--abort` before `open` (§9.1 Abort)", () => {
  it("another incarnation is refused; the right one drops the root's record, occupancy and owed sentinels; registrations are global again", async () => {
    dirTest.layout = SECRET;
    await copyAll(); // occupancy and sentinels exist, as after a copy
    expect(Number((await rowsOf(root(), "SELECT COUNT(*) AS n FROM _ember_dir_occupancy"))[0]!.n)).toBeGreaterThan(0);
    expect((await post({ abort: true, incarnation: "other" })).status).toBe(400);
    const res = await post({ abort: true, incarnation: REC.incarnation });
    expect(res.status, await res.clone().text()).toBe(200);
    expect(await status()).toMatchObject({ layout: "global" });
    expect(await rowsOf(root(), "SELECT k FROM _ember_rt_meta WHERE k IN ('dir_layout', 'dir_state')")).toEqual([]);
    expect(await rowsOf(root(), "SELECT 1 FROM _ember_dir_occupancy")).toEqual([]);
    expect(await rowsOf(root(), "SELECT 1 FROM _ember_dir_sentinels")).toEqual([]);
    // Idempotent; the previous version (no secret) registers through global:main, as before the migration.
    expect((await post({ abort: true, incarnation: REC.incarnation })).status).toBe(200);
    delete dirTest.layout;
    const [plain] = names("afterabort", 1);
    expect(await register(plain!)).not.toBeNull();
    expect(await legacyRow(plain!)).not.toBeNull();
    // A re-run reuses the incarnation (the copied rows are inert and overwritten idempotently): closed again.
    expect((await post({ start: true, ...START })).status).toBe(200);
    expect(await status()).toMatchObject({ layout: "buckets", state: "closed" });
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
    expect(buckets).toMatchObject({ count: legacy.count, sum: legacy.sum, state: "closed", dirDoId: (await status()).dirDoId });
    expect(buckets.held).toBeGreaterThanOrEqual(2);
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
  });
});

describe("`open` (§9.1 step 7, §9.2)", () => {
  it("refused when max(rowid) moved since the verify (rowid_moved); then the marker, the root `open`, and the held shard registers on its retry", async () => {
    dirTest.layout = SECRET;
    const { maxRowid } = await verify("legacy");
    const moved = await post({ open: true, maxRowid: maxRowid - 1 });
    expect(moved.status).toBe(409);
    expect(await moved.json()).toMatchObject({ error: { code: "rowid_moved" } });
    expect(await status()).toMatchObject({ state: "closed" });
    // `--keep-legacy`: global:main keeps the table (its alarm deletes nothing until `--drop-legacy`).
    const res = await post({ open: true, maxRowid, keepLegacy: true });
    expect(res.status, await res.clone().text()).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, lossy: expect.any(Boolean), record: REC });
    expect(await status()).toMatchObject({ layout: "buckets", state: "open", keepLegacy: true });
    expect(String((await rowsOf(gm(), "SELECT v FROM _ember_rt_meta WHERE k = 'rt_schema'"))[0]!.v)).toMatch(/^\d+\+catalog$/);
    // Idempotent, even with a stale maxRowid (a re-sent open after the alarm deleted rows); `--abort` is refused from
    // now on (no rollback after open).
    expect((await post({ open: true, maxRowid })).status).toBe(200);
    expect((await post({ open: true, maxRowid: maxRowid + 5 })).status).toBe(200);
    const abort = await post({ abort: true, incarnation: REC.incarnation });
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

  it("M2: after open, a receiving kind's announcement is still served and a stale-layout shard is forwarded, never held", async () => {
    dirTest.layout = SECRET;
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
    await runDurableObjectAlarm(gm());
    expect(await legacyCount()).toBe(before);
    expect(await status()).toMatchObject({ keepLegacy: true });
    // A batch while kept deletes nothing; once dropped, one batch, read around it in one synchronous section (the
    // alarm also runs on its own).
    const one = await runInDurableObject(gm(), (i: Shard, state) => {
      const kept = (i as unknown as { legacy: { deleteBatch(): boolean } }).legacy.deleteBatch();
      return { kept, a: Number(state.storage.sql.exec("SELECT COUNT(*) AS n FROM _ember_shard_directory").one().n) };
    });
    expect(one).toEqual({ kept: false, a: before });
    expect((await post({ dropLegacy: true })).status).toBe(200);
    expect(await status()).toMatchObject({ keepLegacy: false });
    const batch = await runInDurableObject(gm(), (i: Shard, state) => {
      const n = () => Number(state.storage.sql.exec("SELECT COUNT(*) AS n FROM _ember_shard_directory").one().n);
      const b = n();
      const more = (i as unknown as { legacy: { deleteBatch(): boolean } }).legacy.deleteBatch();
      return { deleted: b - n(), more, left: n() };
    });
    expect(batch.deleted).toBe(Math.min(7, before));
    expect(batch.more).toBe(batch.left > 0);
    for (let k = 0; k < 50 && (await legacyCount()) > 0; k++) await runDurableObjectAlarm(gm());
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
      dir.occupy({ p: DIR_PROTOCOL, b: 3, pairs: [["shards", "sentinelkind"]], layout: { n: N, incarnation: REC.incarnation } });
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
});
