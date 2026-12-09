// The directory root's loss (#218 slice 6b′, docs/design/catalog.md §4.5, §13 row 6b′), under the test flag (the
// `catalog` project, whose knobs here are the layout, the registry read's answer and its timeout): a root wiped while
// buckets hold groups, detected by each evidence path (a bucket's remembered `root_do_id`, `born` with the registry's
// `root_do_id`, `global:main`'s call), the conservative reset and its refinement, the reset path on a different
// `root_do_id` at any time (m2, Z3), a root of earlier code read as decided (Y2: the upgrade row), the occupancy
// cross-check, and a slow or failed registry read taking the conservative path without blocking a first write. A wipe is
// `deleteAll()` and an eviction, so the next call meets an empty root; time is driven by running the alarm explicitly.
import { env, evictDurableObject, runDurableObjectAlarm, runInDurableObject, SELF } from "cloudflare:test";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { bucketOf, DIR_PROTOCOL, type DirLayoutRecord } from "@freecorps/ember-server";
import { dirTest, type DirBucket } from "../src/directory.ts";
import type { Shard } from "../src/shard.ts";

const N = 16;
const REC: DirLayoutRecord = { layout: "buckets", n: N, incarnation: "inc-rootloss" };
const SECRET = `buckets:${N}:${REC.incarnation}`;
const L = { p: DIR_PROTOCOL, n: N, incarnation: REC.incarnation };

const byName = (name: string) => env.SHARD.get(env.SHARD.idFromName(name));
const root = () => byName("_dir:root");
const gm = () => byName("global:main");
const bucket = (b: number) => byName(`_dir:${b}`);
const call = (path: string, init: RequestInit = {}) => SELF.fetch(`http://ember${path}`, { ...init, headers: { authorization: "Bearer admin-secret" } });
const migration = async () => (await (await call("/api/_ember/shards/migration")).json()) as Record<string, unknown> & { losses: { since: number; acked: number; pending?: string[]; rows: Array<Record<string, unknown>> } | null };
const rowsOf = (stub: DurableObjectStub<Shard>, sql: string, ...params: SqlStorageValue[]) => runInDurableObject(stub, (_i: Shard, state) => state.storage.sql.exec(sql, ...params).toArray());
const meta = async (stub: DurableObjectStub<Shard>, k: string): Promise<string | null> => {
  const t = await rowsOf(stub, "SELECT 1 FROM sqlite_master WHERE name = '_ember_rt_meta'");
  return t.length ? (((await rowsOf(stub, "SELECT v FROM _ember_rt_meta WHERE k = ?", k))[0]?.v as string | undefined) ?? null) : null;
};
const resetLoss = async () => {
  const v = await meta(root(), "reset_loss");
  return v === null ? null : (JSON.parse(v) as { cause: string; conservative: boolean; refined: string | null; loss: number | null; ev?: string });
};
/** A shard name of kind `kind` whose bucket is `b`. */
const nameIn = (kind: string, b: number) => {
  for (;;) {
    const s = `${kind}:${crypto.randomUUID().slice(0, 8)}`;
    if (bucketOf(s, N) === b) return s;
  }
};

/** Empties an object's storage and evicts it: the next call meets an empty object (a lost root, a fresh bucket). */
const wipe = async (stub: DurableObjectStub<Shard>) => {
  await runInDurableObject(stub, async (_i: Shard, state) => {
    await state.storage.deleteAlarm();
    await state.storage.deleteAll();
  });
  await evictDurableObject(stub);
};
/** Forgets what `global:main` holds of the directory: the root identity it remembers and its restore traces (Z3). */
const forgetGm = () =>
  runInDurableObject(gm(), (_i: Shard, state) => {
    const has = (t: string) => state.storage.sql.exec("SELECT 1 FROM sqlite_master WHERE name = ?", t).toArray().length > 0;
    if (has("_ember_rt_meta")) state.storage.sql.exec("DELETE FROM _ember_rt_meta WHERE k = 'dir_root_do_id' OR k LIKE 'restore:%'");
    if (has("_ember_bookmarks")) state.storage.sql.exec("DELETE FROM _ember_bookmarks WHERE reason LIKE 'undo:%'");
  });
/** Runs the root's alarm until `done` holds (at most `max` invocations); time moves only here. */
const alarmUntil = async (done: () => Promise<boolean>, max = 12) => {
  for (let k = 0; k < max && !(await done()); k++) await runDurableObjectAlarm(root());
  expect(await done()).toBe(true);
};

const DB = () => env.EMBER_REGISTRY;
/** A registry with the columns the root reads and writes (§7.4), and this environment's row. */
const registry = async (rootDoId: string | null) => {
  await DB().batch([
    DB().prepare("DROP TABLE IF EXISTS environments"),
    DB().prepare("DROP TABLE IF EXISTS dir_losses"),
    DB().prepare("CREATE TABLE environments (project TEXT NOT NULL, env TEXT NOT NULL, dir_buckets INTEGER, dir_incarnation TEXT, dir_loss_since INTEGER NOT NULL DEFAULT 0, dir_loss_acked INTEGER NOT NULL DEFAULT 0, root_do_id TEXT, PRIMARY KEY (project, env))"),
    DB().prepare(
      "CREATE TABLE dir_losses (project TEXT NOT NULL, env TEXT NOT NULL, incarnation TEXT NOT NULL, loss INTEGER NOT NULL, cause TEXT NOT NULL, kind TEXT NOT NULL, scope TEXT NOT NULL, gen INTEGER, at INTEGER NOT NULL, deployed_at INTEGER, ack_fast INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (project, env, incarnation, loss), UNIQUE (project, env, incarnation, cause))",
    ),
    DB().prepare("INSERT INTO environments (project, env, dir_buckets, dir_incarnation, root_do_id) VALUES ('test', 'test', ?, ?, ?)").bind(N, REC.incarnation, rootDoId),
  ]);
};
const registryId = async () => ((await DB().prepare("SELECT root_do_id FROM environments WHERE project = 'test' AND env = 'test'").first()) as { root_do_id: string | null } | null)?.root_do_id ?? null;
const registryLosses = async () => (await DB().prepare("SELECT loss, cause FROM dir_losses ORDER BY loss").all()).results;

const USED = [1, 2, 3];
/**
 * The world before the loss: the root adopted the layout (decided `new` on its first, `global:main`-like call), bucket
 * 1 holds `held:*` (so it remembers the root), the root's alarm recorded its identity in the registry. Returns that id.
 */
const before = async (o: { born?: boolean } = {}) => {
  dirTest.layout = o.born ? `${SECRET}:born` : SECRET;
  for (const s of [root(), ...USED.map(bucket)]) await wipe(s);
  await forgetGm();
  await registry(null);
  expect(await root().adopt({ record: REC })).toMatchObject({ ok: true });
  const id0 = (await meta(root(), "dir_do_id"))!;
  expect(await bucket(1).dirRegister({ ...L, b: 1, shard: nameIn("held", 1) })).toMatchObject({ ok: true });
  expect(await meta(bucket(1), "root_do_id")).toBe(id0);
  await alarmUntil(async () => (await registryId()) === id0);
  return id0;
};
/** The bucket's re-assertion (the one its boot sends, V1), awaited. */
const reassert = (b: number) => runInDurableObject(bucket(b), (i: Shard) => (i as unknown as { dir: DirBucket }).dir.reassert());

beforeEach(() => {
  delete dirTest.registryRead;
  delete dirTest.registryTimeoutMs;
});
afterEach(() => {
  delete dirTest.layout;
  delete dirTest.registryRead;
  delete dirTest.registryTimeoutMs;
});
afterAll(async () => {
  await DB().batch([DB().prepare("DROP TABLE IF EXISTS environments"), DB().prepare("DROP TABLE IF EXISTS dir_losses")]);
});

describe("a root wiped while buckets hold groups, by each evidence path (§4.5 rules 1–3)", () => {
  it("rule 1, a bucket's remembered root_do_id: reset, layout re-adopted open, the loss owed then allocated by the registry, the rebuild, restores_lost", async () => {
    const id0 = await before();
    await wipe(root());
    await reassert(1);
    const id1 = (await meta(root(), "dir_do_id"))!;
    expect(id1).not.toBe(id0);
    expect(await meta(root(), "boot_check")).toBe("done");
    // Decided in the call's transaction: not conservative, numbered by the registry from the alarm (which workerd may
    // already have run on its own: the number is null or 1 here).
    expect(await resetLoss()).toMatchObject({ cause: `root-reset:${id1}`, conservative: false, refined: null });
    expect(await meta(root(), "restores_lost")).toBe("1");
    // The bucket now remembers the new root; the re-assertion's pairs are back in the occupancy.
    expect(await meta(bucket(1), "root_do_id")).toBe(id1);
    expect(await rowsOf(root(), "SELECT ns, grp, bucket FROM _ember_dir_occupancy")).toEqual([{ ns: "shards", grp: "held", bucket: 1 }]);
    expect(await migration()).toMatchObject({ root: "decided", layout: "buckets", state: "open", restoresLost: true });
    // Lossy from the decision on, pending or numbered: the listing refuses.
    expect((await call("/api/_ember/shards?kinds=all")).status).toBe(503);
    // The alarm: the registry allocates loss 1, the root mirrors it, rebuilds from every bucket, records its identity.
    await alarmUntil(async () => (await migration()).losses?.rows.find((r) => r.cause === `root-reset:${id1}`)?.rebuilt === true && (await registryId()) === id1);
    expect(await registryLosses()).toEqual([{ loss: 1, cause: `root-reset:${id1}` }]);
    expect((await migration()).losses).toMatchObject({ since: 1, acked: 0, rows: [{ loss: 1, cause: `root-reset:${id1}`, kind: "bump", scope: "all", conservative: false, refined: null, rebuilt: true }] });
    expect((await migration()).losses).not.toHaveProperty("pending");
    expect((await call("/api/_ember/shards?kinds=all")).status).toBe(503);
  });

  it("rule 2, born and the registry's root_do_id: a fresh bucket's first registration decides reset (no global:main call)", async () => {
    const id0 = await before({ born: true });
    expect(await registryId()).toBe(id0);
    await wipe(root());
    // Bucket 2 never met a root: its call carries no identity, so the registry decides.
    expect(await bucket(2).dirRegister({ ...L, b: 2, shard: nameIn("fresh", 2) })).toMatchObject({ ok: true });
    const id1 = (await meta(root(), "dir_do_id"))!;
    expect(await resetLoss()).toMatchObject({ cause: `root-reset:${id1}`, conservative: false });
    expect(await meta(root(), "restores_lost")).toBe("1");
    expect(await meta(gm(), "dir_root_do_id")).toBeNull(); // global:main was not asked
  });

  it("rule 2, born with no root_do_id in the registry: new, no loss, nothing lost", async () => {
    await before({ born: true });
    await wipe(root());
    await registry(null);
    // `new` adopts nothing (§4.5): the wiped root holds no layout, so the call is refused; adopting the secret's record
    // at a born root's first boot is the new-environment path (K6, slice 8). A wrong `new` is corrected by m2 below.
    expect(await bucket(2).dirRegister({ ...L, b: 2, shard: nameIn("fresh", 2) })).toMatchObject({ ok: false, reason: "not-adopted" });
    expect(await meta(root(), "boot_check")).toBe("done");
    expect(await resetLoss()).toBeNull();
    expect(await meta(root(), "restores_lost")).toBeNull();
    expect((await migration()).losses).toBeNull();
  });

  it("global:main as the caller: its remembered root_do_id decides reset; with none remembered it decides new (rule 3)", async () => {
    const id0 = await before();
    // A restore record makes global:main call the root (rootCall), which persists the root's identity.
    expect((await call("/api/_ember/restore", { method: "POST", body: JSON.stringify({ shard: "global:main", bookmark: "0000000a-0000000b-0000000c-0123456789abcdef" }) })).status).toBe(501);
    expect(await meta(gm(), "dir_root_do_id")).toBe(id0);
    await wipe(root());
    await registry(null); // the registry's identity would decide on its own (rule 2): out of the way
    expect((await call("/api/_ember/restore", { method: "POST", body: JSON.stringify({ shard: "global:main", bookmark: "0000000a-0000000b-0000000c-0123456789abcdef" }) })).status).toBe(501);
    const id1 = (await meta(root(), "dir_do_id"))!;
    expect(await resetLoss()).toMatchObject({ cause: `root-reset:${id1}`, conservative: false });
    expect(await meta(root(), "restores_lost")).toBe("1");
    expect(await meta(gm(), "dir_root_do_id")).toBe(id1);
    // global:main remembering nothing (a pre-6b′ global:main): new, then bucket 1's older identity takes the reset path (m2).
    await wipe(root());
    await forgetGm();
    expect(await root().adopt({ record: REC })).toMatchObject({ ok: true });
    expect(await resetLoss()).toBeNull();
    expect(await meta(root(), "restores_lost")).toBeNull();
    await reassert(1);
    const id2 = (await meta(root(), "dir_do_id"))!;
    expect(await resetLoss()).toMatchObject({ cause: `root-reset:${id2}`, conservative: false });
    expect(await meta(root(), "restores_lost")).toBe("1");
  });
});

describe("the conservative reset (rule 4) and its refinement (M3, Y5, Z3, AA5)", () => {
  it("no evidence: a conservative loss; a bucket remembering the older root refines it reset", async () => {
    await before();
    await wipe(root());
    await registry(null);
    expect(await bucket(2).dirRegister({ ...L, b: 2, shard: nameIn("fresh", 2) })).toMatchObject({ ok: true });
    const id1 = (await meta(root(), "dir_do_id"))!;
    expect(await resetLoss()).toMatchObject({ cause: `root-reset:${id1}`, conservative: true });
    expect(await meta(root(), "restores_lost")).toBe("1");
    // The rebuild reads bucket 1, which remembers the older root: refined reset.
    await alarmUntil(async () => (await resetLoss())?.refined === "reset");
    expect((await migration()).losses?.rows[0]).toMatchObject({ cause: `root-reset:${id1}`, conservative: true, refined: "reset", rebuilt: true });
  });

  it("no root existed before: refined new once every bucket answered and global:main shows no trace", async () => {
    dirTest.layout = SECRET;
    for (const s of [root(), ...USED.map(bucket)]) await wipe(s);
    await forgetGm();
    await registry(null);
    expect(await bucket(2).dirRegister({ ...L, b: 2, shard: nameIn("fresh", 2) })).toMatchObject({ ok: true });
    expect(await resetLoss()).toMatchObject({ conservative: true });
    await alarmUntil(async () => (await resetLoss())?.refined === "new");
    expect((await migration()).losses?.rows[0]).toMatchObject({ conservative: true, refined: "new", rebuilt: true, loss: 1 });
  });

  it("a bucket holding rows with no remembered identity vetoes new (AA5)", async () => {
    dirTest.layout = SECRET;
    for (const s of [root(), ...USED.map(bucket)]) await wipe(s);
    await forgetGm();
    await registry(null);
    expect(await bucket(3).dirRegister({ ...L, b: 3, shard: nameIn("anon", 3) })).toMatchObject({ ok: true });
    await runInDurableObject(bucket(3), (_i: Shard, state) => void state.storage.sql.exec("DELETE FROM _ember_rt_meta WHERE k = 'root_do_id'"));
    await wipe(root());
    expect(await bucket(2).dirRegister({ ...L, b: 2, shard: nameIn("fresh", 2) })).toMatchObject({ ok: true });
    await alarmUntil(async () => (await migration()).losses?.rows[0]?.rebuilt === true);
    await runDurableObjectAlarm(root());
    expect(await resetLoss()).toMatchObject({ conservative: true, refined: null, ev: "unknown" });
  });

  it("evidence after the acknowledgement (m2, Z3): refined reset and a root-reset-evidence loss", async () => {
    dirTest.layout = SECRET;
    for (const s of [root(), ...USED.map(bucket)]) await wipe(s);
    await forgetGm();
    await registry(null);
    expect(await bucket(2).dirRegister({ ...L, b: 2, shard: nameIn("fresh", 2) })).toMatchObject({ ok: true });
    const id1 = (await meta(root(), "dir_do_id"))!;
    await alarmUntil(async () => (await resetLoss())?.refined === "new");
    // The operator acknowledges it (the registry's counter, then the root's mirror).
    await DB().prepare("UPDATE environments SET dir_loss_acked = 1").run();
    expect((await call("/api/_ember/shards/losses", { method: "POST", body: JSON.stringify({ ack: { loss: 1, fast: false } }) })).status).toBe(200);
    expect((await call("/api/_ember/shards?kinds=all")).status).toBe(200);
    // Evidence arrives after the ack: bucket 2 re-asserts an older identity (as one whose answer was lost would).
    await runInDurableObject(bucket(2), (_i: Shard, state) => void state.storage.sql.exec("UPDATE _ember_rt_meta SET v = 'an-older-root' WHERE k = 'root_do_id'"));
    await reassert(2);
    expect(await resetLoss()).toMatchObject({ refined: "reset" });
    expect((await call("/api/_ember/shards?kinds=all")).status).toBe(503);
    await alarmUntil(async () => (await registryLosses()).length === 2);
    expect(await registryLosses()).toEqual([
      { loss: 1, cause: `root-reset:${id1}` },
      { loss: 2, cause: `root-reset-evidence:${id1}` },
    ]);
    expect((await migration()).losses).toMatchObject({ since: 2, acked: 1 });
    expect((await call("/api/_ember/shards?kinds=all")).status).toBe(503);
  });
});

describe("a slow or failed registry read (rule 4, AA4): the conservative path, never a blocked first write", () => {
  it("a read that never answers times out: conservative, and the first write completes", async () => {
    await before({ born: true });
    await wipe(root());
    dirTest.registryRead = () => new Promise(() => {});
    dirTest.registryTimeoutMs = 20;
    const t0 = Date.now();
    expect(await bucket(2).dirRegister({ ...L, b: 2, shard: nameIn("fresh", 2) })).toMatchObject({ ok: true });
    expect(Date.now() - t0).toBeLessThan(5_000);
    expect(await resetLoss()).toMatchObject({ conservative: true });
  });

  it("a transport failure is unreadable: conservative; a missing table reads as none (AA4): born decides new", async () => {
    await before({ born: true });
    await wipe(root());
    dirTest.registryRead = () => Promise.reject(new Error("D1_ERROR: network connection lost"));
    expect(await bucket(2).dirRegister({ ...L, b: 2, shard: nameIn("fresh", 2) })).toMatchObject({ ok: true });
    expect(await resetLoss()).toMatchObject({ conservative: true });
    await wipe(root());
    dirTest.registryRead = () => Promise.reject(new Error("D1_ERROR: no such table: environments: SQLITE_ERROR"));
    expect(await bucket(3).dirRegister({ ...L, b: 3, shard: nameIn("fresh", 3) })).toMatchObject({ ok: false, reason: "not-adopted" }); // `new` adopts nothing
    expect(await meta(root(), "boot_check")).toBe("done");
    expect(await resetLoss()).toBeNull();
    expect(await meta(root(), "restores_lost")).toBeNull();
  });
});

describe("a reset whose layouts disagree (§4.5: the mismatch, Gitar and Mira on #379)", () => {
  const errorOf = async (r: Response) => [r.status, ((await r.json()) as { error?: { code?: string } }).error?.code];

  it("stays undecided and is reported as such, every reader refuses it, and a secret that matches again ends it", async () => {
    const id0 = await before();
    await wipe(root());
    // The secret names another incarnation than bucket 1's record: rule 1 decides reset, and the records disagree.
    dirTest.layout = `buckets:${N}:inc-elsewhere`;
    await reassert(1);
    expect(await meta(root(), "boot_check")).toBe("pending");
    expect(JSON.parse((await meta(root(), "dir_mismatch"))!)).toMatchObject({ message: expect.stringMatching(/incarnation inc-rootloss; n = 16, incarnation inc-elsewhere/) });
    // Nothing else committed: no layout, no loss, no restores_lost (the decision is still open).
    for (const k of ["dir_layout", "reset_loss", "restores_lost", "id_owed"]) expect(await meta(root(), k)).toBeNull();
    // Reported as a mismatch, never as `global` (the #203 guard, the scrub and `migrate` read this).
    expect(await root().dirRootStatus()).toEqual({ ok: true, root: "pending", dirDoId: expect.any(String), mismatch: expect.stringMatching(/disagree/) });
    expect(await migration()).toMatchObject({ layout: "buckets", root: "pending", mismatch: expect.stringMatching(/disagree/) });
    expect(await errorOf(await call("/api/_ember/shards/buckets"))).toEqual([409, "directory_mismatch"]);
    expect(await errorOf(await call("/api/_ember/shards/buckets?check=occupancy"))).toEqual([409, "directory_mismatch"]);
    expect(await errorOf(await call("/api/_ember/shards/losses", { method: "POST", body: JSON.stringify({ ack: { loss: 1, fast: false } }) }))).toEqual([409, "directory_mismatch"]);
    expect(await root().dirCheckOccupancy([{ b: 1, pairs: [["shards", "held"]] }])).toMatchObject({ ok: false, code: "DirectoryMismatch", reason: "mismatch" });
    // A bucket's first contact and a reader are refused with it; the listing is not served.
    expect(await bucket(2).dirRegister({ ...L, b: 2, shard: nameIn("fresh", 2) })).toMatchObject({ ok: false, code: "DirectoryMismatch", reason: "mismatch" });
    expect(await root().dirOccupancy({ p: DIR_PROTOCOL, record: REC, ns: "shards" })).toMatchObject({ ok: false, code: "DirectoryMismatch", reason: "mismatch" });
    expect((await call("/api/_ember/shards?kinds=all")).status).not.toBe(200);
    expect(await meta(root(), "boot_check")).toBe("pending");
    // The secret matches again (`ember deploy` re-sends it from the registry): the next deciding call decides.
    dirTest.layout = SECRET;
    await reassert(1);
    const id1 = (await meta(root(), "dir_do_id"))!;
    expect(id1).not.toBe(id0);
    expect(await meta(root(), "boot_check")).toBe("done");
    expect(await meta(root(), "dir_mismatch")).toBeNull();
    expect(await resetLoss()).toMatchObject({ cause: `root-reset:${id1}`, conservative: false });
    expect(await meta(root(), "restores_lost")).toBe("1");
    const m = await migration();
    expect(m).toMatchObject({ layout: "buckets", root: "decided", incarnation: REC.incarnation, restoresLost: true });
    expect(m).not.toHaveProperty("mismatch");
  });

  it("decided again from the stored registry read: D1 is read once per root storage lifetime", async () => {
    await before();
    await wipe(root());
    // The registry names another incarnation (and no root of it): a fresh bucket's call (no identity) reads it.
    await DB().prepare("UPDATE environments SET dir_incarnation = 'inc-registry', root_do_id = NULL").run();
    let reads = 0;
    dirTest.registryRead = () => {
      reads++;
      return DB().prepare("SELECT root_do_id, dir_buckets, dir_incarnation FROM environments WHERE project = 'test' AND env = 'test'").first();
    };
    for (const b of [2, 3]) expect(await bucket(b).dirRegister({ ...L, b, shard: nameIn("fresh", b) })).toMatchObject({ ok: false, reason: "mismatch" });
    expect(reads).toBe(1);
    expect(await root().dirRootStatus()).toMatchObject({ root: "pending", mismatch: expect.stringMatching(/incarnation inc-registry/) });
  });
});

describe("evidence that throws (Mira on #379): rule 4's conservative reset, recorded, never re-run", () => {
  it("a secret that cannot be read: the decision is conservative and committed, and the next call does not decide again", async () => {
    await before();
    await wipe(root());
    let reads = 0;
    Object.defineProperty(dirTest, "layout", {
      configurable: true,
      enumerable: true,
      get() {
        reads++;
        throw new Error("test: the layout secret cannot be read");
      },
    });
    try {
      expect(await bucket(2).dirRegister({ ...L, b: 2, shard: nameIn("fresh", 2) })).toMatchObject({ ok: true });
      const id1 = (await meta(root(), "dir_do_id"))!;
      expect(await meta(root(), "boot_check")).toBe("done");
      // Re-adopted from the caller's record (the secret unknown), conservative, with its loss and restores_lost.
      expect(await resetLoss()).toMatchObject({ cause: `root-reset:${id1}`, conservative: true });
      expect(await meta(root(), "restores_lost")).toBe("1");
      expect(await meta(root(), "dir_layout")).toBe(JSON.stringify(REC));
      const after = reads;
      expect(await bucket(3).dirRegister({ ...L, b: 3, shard: nameIn("fresh", 3) })).toMatchObject({ ok: true });
      expect(reads).toBe(after); // no second decision
      expect(await meta(root(), "dir_do_id")).toBe(id1);
    } finally {
      Object.defineProperty(dirTest, "layout", { configurable: true, enumerable: true, writable: true, value: undefined });
    }
  });
});

describe("BB5's pull applies the newest ack with its own flag (Mira on #379)", () => {
  it("a fast ack of a newer loss crossing a conservative loss refined reset owes the evidence loss (AA5)", async () => {
    await before();
    await wipe(root());
    await registry(null);
    expect(await bucket(2).dirRegister({ ...L, b: 2, shard: nameIn("fresh", 2) })).toMatchObject({ ok: true });
    const id1 = (await meta(root(), "dir_do_id"))!;
    // Bucket 1 remembers the older root: the rebuild refines the conservative loss 1 `reset`.
    await alarmUntil(async () => (await resetLoss())?.refined === "reset" && (await registryLosses()).length === 1);
    // The operator acknowledged a newer loss 2 before the 2 W wait (`ack_fast`); the root has applied no ack yet.
    await DB().batch([
      DB().prepare("INSERT INTO dir_losses (project, env, incarnation, loss, cause, kind, scope, gen, at, ack_fast) VALUES ('test', 'test', ?, 2, 'bump:test', 'bump', 'all', 0, 1, 1)").bind(REC.incarnation),
      DB().prepare("UPDATE environments SET dir_loss_since = 2, dir_loss_acked = 2"),
    ]);
    expect(Number((await meta(root(), "loss_acked")) ?? 0)).toBe(0);
    // Five minutes pass: BB5's pull is due (the root found no ack at its last pull).
    await runInDurableObject(root(), (_i: Shard, state) => void state.storage.sql.exec("UPDATE _ember_rt_meta SET v = json_set(v, '$.pullAt', 0) WHERE k = 'reset_loss'"));
    await alarmUntil(async () => (await registryLosses()).some((r) => r.cause === `root-reset-evidence:${id1}`));
    expect(await registryLosses()).toEqual([
      { loss: 1, cause: `root-reset:${id1}` },
      { loss: 2, cause: "bump:test" },
      { loss: 3, cause: `root-reset-evidence:${id1}` },
    ]);
    expect((await migration()).losses).toMatchObject({ since: 3, acked: 2 });
  });
});

describe("a root of earlier code (Y2, the upgrade row)", () => {
  it("a root created by 6a′ code (no boot_check) is read as decided: no loss, no restores_lost; a different identity still resets (m2)", async () => {
    const id0 = await before();
    // 6a′ wrote no `boot_check`: the same root as that code left it.
    await runInDurableObject(root(), (_i: Shard, state) => void state.storage.sql.exec("DELETE FROM _ember_rt_meta WHERE k = 'boot_check'"));
    await evictDurableObject(root());
    expect(await bucket(1).dirRegister({ ...L, b: 1, shard: nameIn("held", 1) })).toMatchObject({ ok: true });
    await reassert(1);
    expect(await meta(root(), "dir_do_id")).toBe(id0);
    expect(await meta(root(), "boot_check")).toBeNull();
    expect(await resetLoss()).toBeNull();
    expect(await meta(root(), "restores_lost")).toBeNull();
    expect(await migration()).toMatchObject({ root: "decided", state: "open", losses: null });
    expect((await call("/api/_ember/shards?kinds=all")).status).toBe(200);
    await runInDurableObject(bucket(1), (_i: Shard, state) => void state.storage.sql.exec("UPDATE _ember_rt_meta SET v = 'an-older-root' WHERE k = 'root_do_id'"));
    await reassert(1);
    expect(await resetLoss()).toMatchObject({ cause: `root-reset:${id0}`, conservative: false });
  });
});

describe("the occupancy cross-check (V1, level 32)", () => {
  it("finds the pair the root lacks, inserts it, and a re-run finds nothing", async () => {
    await before();
    await runInDurableObject(root(), (_i: Shard, state) => void state.storage.sql.exec("DELETE FROM _ember_dir_occupancy"));
    const first = (await (await call("/api/_ember/shards/buckets?check=occupancy&from=0&limit=64")).json()) as Record<string, unknown>;
    expect(first).toEqual({ ok: true, n: N, check: "occupancy", missing: [["shards", "held", 1]], errors: [], next: null });
    expect(await rowsOf(root(), "SELECT ns, grp, bucket FROM _ember_dir_occupancy")).toEqual([{ ns: "shards", grp: "held", bucket: 1 }]);
    const again = (await (await call("/api/_ember/shards/buckets?check=occupancy")).json()) as Record<string, unknown>;
    expect(again).toMatchObject({ ok: true, missing: [], errors: [], next: null });
    expect((await call("/api/_ember/shards/buckets?check=other")).status).toBe(400);
    expect((await call("/api/_ember/shards/buckets?check=occupancy&t0=1")).status).toBe(400);
  });

  it("refuses a malformed body with `pairs` (Mira on #379), and a rolled-back repair reports nothing", async () => {
    await before();
    for (const items of [[{ b: 1 }], [{ b: 1, pairs: null }], [null], null, [{ b: N, pairs: [] }]]) {
      expect(await root().dirCheckOccupancy(items as never)).toMatchObject({ ok: false, code: "DirectoryMismatch", reason: "pairs" });
    }
    await runInDurableObject(root(), (_i: Shard, state) => {
      state.storage.sql.exec("DELETE FROM _ember_dir_occupancy");
      state.storage.sql.exec("CREATE TRIGGER fail_held BEFORE INSERT ON _ember_dir_occupancy BEGIN SELECT RAISE(ABORT, 'injected'); END");
    });
    try {
      const r = await call("/api/_ember/shards/buckets?check=occupancy");
      expect(r.status).toBe(503);
      expect(await rowsOf(root(), "SELECT * FROM _ember_dir_occupancy")).toEqual([]);
    } finally {
      await runInDurableObject(root(), (_i: Shard, state) => void state.storage.sql.exec("DROP TRIGGER fail_held"));
    }
    expect(await (await call("/api/_ember/shards/buckets?check=occupancy")).json()).toMatchObject({ ok: true, missing: [["shards", "held", 1]] });
  });

  it("an empty root refuses it and stays empty (an admin read never decides, Y1)", async () => {
    await before();
    await wipe(root());
    expect(await root().dirCheckOccupancy([{ b: 1, pairs: [["shards", "held"]] }])).toMatchObject({ ok: false });
    expect(await root().dirRootStatus()).toEqual({ ok: true, root: "none" });
    expect(await rowsOf(root(), "SELECT name FROM sqlite_master WHERE name LIKE '_ember_dir_%'")).toEqual([]);
  });
});
