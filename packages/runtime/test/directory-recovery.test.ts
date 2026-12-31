// The bucketed catalog's recovery as the runtime serves it (#218 slice 6a′, docs/design/catalog.md §2 "Admission
// control", §4.3, §4.5, §6.2, §9.3), under the test flag (the `catalog` project): admission control shedding each class
// in its fixed order (V16), a registered shard's re-registration at its persisted `dir_rereg_at` after a generation
// bump (and its retries after a shed and after a failure, the `late` flag, m10), the bucket's per-generation shed record
// (failures seen inside its code only for a re-registration carrying `g`, DD9, EE17), the availability watch firing and
// not firing (DD1, its gap check before its stop check, EE10, `started_at` and `t0`, EE9), the legacy spread, no 24 h
// path in the `buckets` layout, the root's occupancy rebuild after a recorded `bump` loss, `GET /shards/buckets` and
// `capabilities.directory.gens`. Time is driven (`dirTest.now`, a clock years ahead so no alarm fires by itself) and
// jitter fixed (`dirTest.random`); no test waits on the wall clock. The build that ships is test/directory-shipped.test.ts.
import { env, runInDurableObject, SELF } from "cloudflare:test";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { bucketOf, DIR_PROTOCOL, stableHash, type DirLayoutRecord } from "@freecorps/ember-server";
import { dirTest, type DirBucket, type DirRoot } from "../src/directory.ts";
import { Admission, ADMISSION_LIMITS, shedRecord, watchFire, watchStart, watchTouch, type ShedRow } from "../src/directory-recovery.ts";
import type { Shard } from "../src/shard.ts";
import { runAlarm } from "./alarms.ts";

const N = 32;
const REC: DirLayoutRecord = { layout: "buckets", n: N, incarnation: "inc-recovery" };
const SECRET = `buckets:${N}:${REC.incarnation}`;
const L = { p: DIR_PROTOCOL, n: N, incarnation: REC.incarnation };
const MIN = 60_000;

const byName = (name: string) => env.SHARD.get(env.SHARD.idFromName(name));
const root = () => byName("_dir:root");
const bucket = (b: number) => byName(`_dir:${b}`);
const call = (path: string, init: RequestInit = {}) => SELF.fetch(`http://ember${path}`, { ...init, headers: { authorization: "Bearer admin-secret" } });
const record = (r: Record<string, unknown>) => call("/api/_ember/shards/losses", { method: "POST", body: JSON.stringify({ record: r }) });

type Inner = {
  getMeta(k: string): string | null;
  setMeta(k: string, v: string): void;
  deleteMeta(k: string): void;
  setShardName(name: string): void;
  registerInCatalog(resync: boolean): Promise<void>;
  registrationDue(): boolean;
  dir: DirBucket;
};
const inner = (i: Shard) => i as unknown as Inner;
const meta = (name: string, ...ks: string[]) => runInDurableObject(byName(name), (i: Shard) => Object.fromEntries(ks.map((k) => [k, inner(i).getMeta(k)])));
const shedOf = (b: number) => runInDurableObject(bucket(b), (_i: Shard, s) => s.storage.sql.exec("SELECT gen, n, last_at AS lastAt, watch, watch_at AS watchAt, started_at AS startedAt FROM _ember_dir_shed ORDER BY gen").toArray());
/** `n` reads admitted by bucket `b` at the current instant (admission counts every admitted call, V16). */
const reads = (b: number, n: number) => runInDurableObject(bucket(b), (i: Shard) => {
  for (let k = 0; k < n; k++) inner(i).dir.get({ b, shard: "org:none" });
});
/** A shard name of kind `kind` in bucket `b`. */
function nameIn(b: number, kind = "org"): string {
  for (;;) {
    const s = `${kind}:${crypto.randomUUID().slice(0, 12)}`;
    if (bucketOf(s, N) === b) return s;
  }
}
/** `name`'s first registration (the gate's, started by its name's arrival), settled. */
async function registered(name: string): Promise<void> {
  await runInDurableObject(byName(name), (i: Shard) => inner(i).setShardName(name));
  for (let k = 0; k < 200 && (await meta(name, "dir_registered")).dir_registered === null; k++) await new Promise((r) => setTimeout(r, 10));
  expect((await meta(name, "dir_registered")).dir_registered).not.toBeNull();
}

let clock = Date.now() + 10 * 365 * 86_400_000;
beforeAll(async () => {
  dirTest.now = () => clock;
  dirTest.random = () => 0;
  expect(await root().adopt({ record: REC })).toMatchObject({ ok: true });
  dirTest.layout = SECRET;
});
afterAll(() => {
  for (const k of ["now", "random", "layout", "gen", "failRegister", "failBucket", "registerAttempts"] as const) delete dirTest[k];
});
beforeEach(() => {
  clock += 10 * MIN; // every test starts in a fresh admission window
  delete dirTest.gen;
});

describe("admission control (V16): the fixed order", () => {
  it("sheds reports, then imports, then re-registrations, and first registrations only at the hard ceiling; reads and fences never", () => {
    const a = new Admission();
    const t = 5_000_000;
    const at = (n: number) => {
      while (a.rate() < n) expect(a.admit("read", t, 0)).toBeNull();
    };
    at(ADMISSION_LIMITS.report);
    expect([a.admit("report", t, 0), a.admit("import", t, 0.5)]).toEqual([1000, null]);
    at(ADMISSION_LIMITS.import);
    expect([a.admit("import", t, 0.5), a.admit("rereg", t, 0)]).toEqual([1500, null]);
    at(ADMISSION_LIMITS.rereg);
    expect([a.admit("rereg", t, 0), a.admit("first", t, 0)]).toEqual([1000, null]);
    at(ADMISSION_LIMITS.first);
    expect(a.admit("first", t, 0.999)).toBe(1999);
    // Reads and `dirReportFence` are never shed, whatever the rate; shed calls are not counted.
    const r = a.rate();
    expect([a.admit("read", t, 0), a.admit("fence", t, 0)]).toEqual([null, null]);
    expect(a.rate()).toBe(r + 2);
    // A second later the window is empty again.
    expect(a.admit("report", t + 1000, 0)).toBeNull();
    expect(a.rate()).toBe(1);
  });

  it("a clock that goes backwards restarts the window instead of counting into a second it no longer covers (Mira, #367)", () => {
    const a = new Admission();
    while (a.rate() < ADMISSION_LIMITS.report) expect(a.admit("read", 5000, 0)).toBeNull();
    expect(a.admit("report", 5000, 0)).toBe(1000);
    // Two seconds back: a new window (one call), not the 500 of the second at t = 5000.
    expect(a.admit("report", 3000, 0)).toBeNull();
    expect(a.rate()).toBe(1);
    // Back at t = 5000 (two seconds later for this window): empty again, nothing stale.
    expect(a.admit("report", 5000, 0)).toBeNull();
    expect(a.rate()).toBe(1);
    // Within a slot's 100 ms backwards: a new window too (a lower slot), counting from there.
    expect([a.admit("report", 4950, 0), a.rate()]).toEqual([null, 1]);
  });

  it("a bucket: a re-registration above 800/s is shed (DirectoryBusy, counted per generation), a first registration only above 950/s, reads never", async () => {
    const b = 3;
    const old = nameIn(b);
    expect(await bucket(b).dirRegister({ ...L, b, shard: old })).toMatchObject({ ok: true });
    clock += 1000;
    await reads(b, 799);
    // 799 reads + nothing else: a re-registration is the 800th call, admitted.
    expect(await bucket(b).dirRegister({ ...L, b, shard: old, gen: 1 })).toMatchObject({ ok: true, gen: 1 });
    // At 800: shed with retry-after, and recorded under its generation (a re-registration carrying g).
    expect(await bucket(b).dirRegister({ ...L, b, shard: old, gen: 2 })).toEqual({ ok: false, code: "DirectoryBusy", reason: "admission", message: expect.stringMatching(/re-registration threshold; retry in 1000 ms/), retryAfterMs: 1000 });
    expect(await shedOf(b)).toEqual([{ gen: 2, n: 1, lastAt: clock, watch: "running", watchAt: clock, startedAt: clock }]);
    // A first registration is admitted up to the hard ceiling.
    expect(await bucket(b).dirRegister({ ...L, b, shard: nameIn(b) })).toMatchObject({ ok: true });
    await reads(b, ADMISSION_LIMITS.first - 802);
    expect(await bucket(b).dirRegister({ ...L, b, shard: nameIn(b) })).toMatchObject({ ok: true });
    expect(await bucket(b).dirRegister({ ...L, b, shard: nameIn(b) })).toMatchObject({ ok: false, code: "DirectoryBusy", message: expect.stringMatching(/first-registration threshold/) });
    // A shed first registration records nothing (EE17); reads still pass.
    expect((await shedOf(b)).map((r) => r.n)).toEqual([1]);
    expect(await bucket(b).dirGet({ b, shard: old })).toMatchObject({ ok: true, row: { shard: old, gen: 1 } });
    expect(await bucket(b).dirPage({ ...L, b, ns: "shards", range: "org", limit: 1 })).toMatchObject({ ok: true });
    // The copy (`dirImport`) is shed at 650/s.
    expect(await bucket(b).dirImport({ ...L, b, rows: [] })).toMatchObject({ ok: false, code: "DirectoryBusy", message: expect.stringMatching(/import threshold/) });
    clock += 1000;
    expect(await bucket(b).dirRegister({ ...L, b, shard: old, gen: 2 })).toMatchObject({ ok: true, gen: 2 });
  });
});

describe("re-registration after a bump (m10, §4.3)", () => {
  it("picks dir_rereg_at = now + hash(name) mod W, re-registers once at it, and clears it in the same write", async () => {
    const b = 5;
    const name = nameIn(b);
    await registered(name);
    expect(await meta(name, "dir_gen", "dir_rereg_at")).toEqual({ dir_gen: "0", dir_rereg_at: null });
    // No bump: nothing is due, ever (no 24 h path in the buckets layout), even a day after the last ack.
    clock += 2 * 86_400_000;
    expect(await runInDurableObject(byName(name), (i: Shard) => inner(i).registrationDue())).toBe(false);
    expect((await meta(name, "dir_rereg_at")).dir_rereg_at).toBeNull();
    dirTest.gen = JSON.stringify({ b: { [b]: [1, 3600] } });
    const due = clock + (stableHash(`ember-rereg:${name}`) % 3_600_000);
    expect(await runInDurableObject(byName(name), (i: Shard) => inner(i).registrationDue())).toBe(due <= clock);
    expect((await meta(name, "dir_rereg_at")).dir_rereg_at).toBe(String(due));
    // Persisted: a later check does not move it.
    expect(await runInDurableObject(byName(name), (i: Shard) => inner(i).registrationDue())).toBe(false);
    expect((await meta(name, "dir_rereg_at")).dir_rereg_at).toBe(String(due));
    clock = due;
    await runInDurableObject(byName(name), (i: Shard) => inner(i).registerInCatalog(false));
    expect(await meta(name, "dir_gen", "dir_rereg_at", "dir_rereg_fail")).toEqual({ dir_gen: "1", dir_rereg_at: null, dir_rereg_fail: null });
    expect(await bucket(b).dirGet({ b, shard: name })).toMatchObject({ ok: true, row: { gen: 1 } });
    // A rollback's lower generation in the secret is ignored: nothing due.
    dirTest.gen = JSON.stringify({ all: [0, 600] });
    expect(await runInDurableObject(byName(name), (i: Shard) => inner(i).registrationDue())).toBe(false);
  });

  it("a shed re-registration retries after retry-after (+ ≤ 50% jitter) and is counted; a failed one backs off, and the retry carries late", async () => {
    const b = 6;
    const name = nameIn(b);
    await registered(name);
    dirTest.gen = JSON.stringify({ all: [1, 600] });
    await runInDurableObject(byName(name), (i: Shard) => inner(i).setMeta("dir_rereg_at", String(clock)));
    // The bucket is at its re-registration threshold: the shard's call is shed.
    await reads(b, ADMISSION_LIMITS.rereg);
    await runInDurableObject(byName(name), (i: Shard) => inner(i).registerInCatalog(false));
    expect(await meta(name, "dir_gen", "dir_rereg_at", "dir_rereg_fail")).toEqual({ dir_gen: "0", dir_rereg_at: String(clock + 1000), dir_rereg_fail: null });
    expect(await shedOf(b)).toEqual([{ gen: 1, n: 1, lastAt: clock, watch: "running", watchAt: clock, startedAt: clock }]);
    // A bucket that cannot be reached: the first failure backs off 60 s · 2^1 (jitter 0), and is counted in meta.
    clock += 1000;
    dirTest.failRegister = 1;
    await runInDurableObject(byName(name), (i: Shard) => inner(i).registerInCatalog(false));
    expect(await meta(name, "dir_rereg_at", "dir_rereg_fail")).toEqual({ dir_rereg_at: String(clock + 120_000), dir_rereg_fail: "1" });
    expect((await shedOf(b))[0]).toMatchObject({ n: 1 });
    // The retry succeeds and carries `late`: the bucket counts it in its transaction (n + 1, last_at = now).
    clock += 120_000;
    delete dirTest.failRegister;
    await runInDurableObject(byName(name), (i: Shard) => inner(i).registerInCatalog(false));
    expect(await meta(name, "dir_gen", "dir_rereg_at", "dir_rereg_fail")).toEqual({ dir_gen: "1", dir_rereg_at: null, dir_rereg_fail: null });
    expect((await shedOf(b))[0]).toMatchObject({ gen: 1, n: 2, lastAt: clock, watch: "running" });
  });

  it("a failure inside the bucket's code is recorded best-effort only for a re-registration carrying g (DD9, EE17)", async () => {
    const b = 8;
    const old = nameIn(b);
    expect(await bucket(b).dirRegister({ ...L, b, shard: old })).toMatchObject({ ok: true });
    // In the bucket's own object (a throw across the RPC would surface as workerd's uncaught exception).
    const failing = (a: { shard: string; gen?: number; rereg?: boolean }) =>
      runInDurableObject(bucket(b), async (i: Shard) => {
        dirTest.failBucket = 1;
        return inner(i).dir.register({ ...L, b, ...a }).then(() => "registered", (e: Error) => e.message);
      });
    // A first registration (the gate's call: no row and no `rereg`) that fails inside the bucket records nothing (EE17).
    expect(await failing({ shard: nameIn(b), gen: 4 })).toMatch(/failed inside its code/);
    expect(await shedOf(b)).toEqual([]);
    // Nor a re-registration without a generation (a legacy shard's: no bump to watch).
    expect(await failing({ shard: old })).toMatch(/failed inside its code/);
    expect(await shedOf(b)).toEqual([]);
    // A re-registration carrying g: n + 1 in its own transaction.
    expect(await failing({ shard: old, gen: 4 })).toMatch(/failed inside its code/);
    expect(await shedOf(b)).toEqual([{ gen: 4, n: 1, lastAt: clock, watch: "running", watchAt: clock, startedAt: clock }]);
  });

  it("review A B2 (probe W1): a registered shard whose row the bucket lost re-registers as a re-registration: its failure and its late retry are recorded", async () => {
    const b = 17;
    const name = nameIn(b);
    expect(await bucket(b).dirRegister({ ...L, b, shard: name })).toMatchObject({ ok: true });
    // The incident the bump recovers: the bucket lost this shard's row.
    await runInDurableObject(bucket(b), (_i: Shard, s) => {
      s.storage.sql.exec("DELETE FROM _ember_dir_shards WHERE key = ?", name.slice(name.indexOf(":") + 1));
    });
    expect(await bucket(b).dirGet({ b, shard: name })).toMatchObject({ ok: true, row: null });
    const before = (await shedOf(b)).filter((r) => r.gen === 7);
    expect(before).toEqual([]);
    // The shard (registered) re-registers for generation 7 (`rereg`); the call fails inside the bucket's code: n + 1.
    const failed = await runInDurableObject(bucket(b), async (i: Shard) => {
      dirTest.failBucket = 1;
      return inner(i).dir.register({ ...L, b, shard: name, gen: 7, rereg: true }).then(() => "registered", (e: Error) => e.message);
    });
    expect(failed).toMatch(/failed inside its code/);
    expect((await shedOf(b)).filter((r) => r.gen === 7)).toEqual([{ gen: 7, n: 1, lastAt: clock, watch: "running", watchAt: clock, startedAt: clock }]);
    // Its retry carries `late` and succeeds: n + 1 again, last_at = now (ack-loss's max(2W, 90 min) moves with it);
    // watch_at stays the watch's own last firing.
    clock += 120_000;
    expect(await bucket(b).dirRegister({ ...L, b, shard: name, gen: 7, late: true, rereg: true })).toMatchObject({ ok: true, gen: 7 });
    expect((await shedOf(b)).filter((r) => r.gen === 7)).toEqual([{ gen: 7, n: 2, lastAt: clock, watch: "running", watchAt: clock - 120_000, startedAt: clock - 120_000 }]);
    expect(await bucket(b).dirGet({ b, shard: name })).toMatchObject({ ok: true, row: { gen: 7 } });
  });

  it("review A B2 through the shard: a registered shard whose row was lost is shed at the re-registration threshold (not admitted as a first registration) and recorded", async () => {
    const b = 10;
    const name = nameIn(b);
    await registered(name);
    await runInDurableObject(bucket(b), (_i: Shard, s) => {
      s.storage.sql.exec("DELETE FROM _ember_dir_shards WHERE key = ?", name.slice(name.indexOf(":") + 1));
    });
    dirTest.gen = JSON.stringify({ all: [1, 600] });
    await runInDurableObject(byName(name), (i: Shard) => inner(i).setMeta("dir_rereg_at", String(clock)));
    // At 800/s: a first registration would still be admitted (950); the shard's re-registration is shed and counted.
    await reads(b, ADMISSION_LIMITS.rereg);
    await runInDurableObject(byName(name), (i: Shard) => inner(i).registerInCatalog(false));
    expect(await meta(name, "dir_gen", "dir_rereg_at")).toEqual({ dir_gen: "0", dir_rereg_at: String(clock + 1000) });
    expect((await shedOf(b)).filter((r) => r.gen === 1)).toEqual([{ gen: 1, n: 1, lastAt: clock, watch: "running", watchAt: clock, startedAt: clock }]);
    expect(await bucket(b).dirGet({ b, shard: name })).toMatchObject({ ok: true, row: null });
    // The retry a second later is admitted: the row is back at generation 1.
    clock += 1000;
    await runInDurableObject(byName(name), (i: Shard) => inner(i).registerInCatalog(false));
    expect(await meta(name, "dir_gen", "dir_rereg_at")).toEqual({ dir_gen: "1", dir_rereg_at: null });
    expect(await bucket(b).dirGet({ b, shard: name })).toMatchObject({ ok: true, row: { gen: 1 } });
  });

  it("a legacy shard (catalog_registered, no dir_registered) re-registers once at now + hash(name) mod 24 h", async () => {
    const b = 9;
    const name = nameIn(b);
    expect(await bucket(b).dirImport({ ...L, b, rows: [{ shard: name, registeredAt: 5 }] })).toMatchObject({ ok: true, inserted: 1 });
    // Its name's arrival (a boot) finds catalog_registered and no dir_registered: the one-time spread is set.
    await runInDurableObject(byName(name), (i: Shard) => {
      inner(i).setMeta("catalog_registered", "5");
      inner(i).setShardName(name);
    });
    const due = Number((await meta(name, "dir_rereg_at")).dir_rereg_at);
    expect(due - clock).toBe(stableHash(`ember-rereg:${name}`) % 86_400_000);
    clock = due;
    await runInDurableObject(byName(name), (i: Shard) => inner(i).registerInCatalog(false));
    expect(await meta(name, "dir_rereg_at", "dir_registered")).toEqual({ dir_rereg_at: null, dir_registered: String(5) });
    expect(await bucket(b).dirGet({ b, shard: name })).toMatchObject({ ok: true, row: { origin: "shard", registeredAt: 5 } });
    expect(await runInDurableObject(byName(name), (i: Shard) => inner(i).registrationDue())).toBe(false);
  });
});

describe("a bump while a legacy shard still waits in its 24 h spread (#368 m1, F10)", () => {
  /** A legacy shard whose spread has more than the bump's window left, and the bump deployed: its next boot is to come. */
  const waiting = async (b: number) => {
    let name = nameIn(b);
    while (stableHash(`ember-rereg:${name}`) % 86_400_000 < 7_200_000) name = nameIn(b);
    expect(await bucket(b).dirImport({ ...L, b, rows: [{ shard: name, registeredAt: 5 }] })).toMatchObject({ ok: true, inserted: 1 });
    await runInDurableObject(byName(name), (i: Shard) => {
      inner(i).setMeta("catalog_registered", "5");
      inner(i).setShardName(name);
    });
    const legacy = Number((await meta(name, "dir_rereg_at")).dir_rereg_at);
    expect(legacy - clock).toBeGreaterThan(3_600_000);
    dirTest.gen = JSON.stringify({ b: { [b]: [1, 3600] } });
    const due = () => runInDurableObject(byName(name), (i: Shard) => inner(i).registrationDue());
    return { name, legacy, due };
  };

  it("re-registers within the bump's window, once", async () => {
    const w = await waiting(18);
    const at = clock + (stableHash(`ember-rereg:${w.name}`) % 3_600_000);
    expect(await w.due()).toBe(at <= clock); // (an offset of 0 is one of them)
    expect((await meta(w.name, "dir_rereg_at")).dir_rereg_at).toBe(String(at));
    // Its alarm is set for it, and a later check does not move it.
    clock += 1000;
    expect(await w.due()).toBe(at <= clock);
    expect((await meta(w.name, "dir_rereg_at")).dir_rereg_at).toBe(String(at));
    clock = at;
    expect(await w.due()).toBe(true);
    await runInDurableObject(byName(w.name), (i: Shard) => inner(i).registerInCatalog(false));
    expect(await meta(w.name, "dir_gen", "dir_rereg_at")).toEqual({ dir_gen: "1", dir_rereg_at: null });
    // The legacy shard's one re-registration was this one.
    clock = w.legacy;
    expect(await w.due()).toBe(false);
  });

  it("without a bump, or after a failure (its wait is the backoff's), the time stays", async () => {
    const w = await waiting(19);
    const at = async () => (await meta(w.name, "dir_rereg_at")).dir_rereg_at;
    const gen = dirTest.gen;
    delete dirTest.gen;
    clock += 1000;
    expect([await w.due(), await at()]).toEqual([false, String(w.legacy)]);
    dirTest.gen = gen!;
    await runInDurableObject(byName(w.name), (i: Shard) => inner(i).setMeta("dir_rereg_fail", "6"));
    expect([await w.due(), await at()]).toEqual([false, String(w.legacy)]);
  });
});

describe("the availability watch (DD1, EE9, EE10)", () => {
  const W = 600_000;
  const row = (o: Partial<ShedRow>): ShedRow => ({ gen: 1, n: 0, lastAt: 0, watch: "running", watchAt: 0, startedAt: 0, ...o });

  it("the rules: a gap only while running, the gap check before the stop check, restarts only by a new record", () => {
    // A firing within 120 s of the last one persists watch_at; one after a longer gap records it (last_at = now).
    expect(watchFire(row({}), 60_000, W)).toEqual(row({ watchAt: 60_000 }));
    expect(watchFire(row({ watchAt: 60_000 }), 200_000, W)).toEqual(row({ lastAt: 200_000, watchAt: 200_000 }));
    // EE10: a firing that ends a gap longer than the stop window records the gap and does not stop.
    expect(watchFire(row({}), 3 * 3_600_000, W)).toEqual(row({ lastAt: 3 * 3_600_000, watchAt: 3 * 3_600_000 }));
    // It stops once now ≥ last_at + max(2W, 90 min), firing without a gap.
    expect(watchFire(row({ watchAt: 90 * MIN - 60_000 }), 90 * MIN, W)).toEqual(row({ watch: "stopped", watchAt: 90 * MIN }));
    expect(watchFire(row({ watchAt: 90 * MIN - 60_000 }), 90 * MIN - 1, W).watch).toBe("running");
    expect(watchFire(row({ watchAt: 3 * 3_600_000 - 60_000 }), 3 * 3_600_000, 2 * 3_600_000).watch).toBe("running"); // 2W = 4 h
    // Stopped: a boot or call with a stale watch_at writes nothing (DD1, M1); a shed or late record restarts it.
    const stopped = row({ watch: "stopped", n: 3, watchAt: 5 });
    expect(watchTouch(stopped, 10 * 3_600_000)).toBe(stopped);
    expect(watchFire(stopped, 10 * 3_600_000, W)).toBe(stopped);
    expect(shedRecord(stopped, 1, 7)).toEqual(row({ n: 4, lastAt: 7, watchAt: 7, startedAt: 7 }));
    expect(shedRecord(row({ n: 2, startedAt: 1, watchAt: 6 }), 1, 7)).toEqual(row({ n: 3, lastAt: 7, startedAt: 1, watchAt: 6 }));
    expect(watchStart(null, 2, 9)).toEqual(row({ gen: 2, lastAt: 9, watchAt: 9, startedAt: 9 }));
  });

  it("a bucket booting with g starts the watch and arms its alarm; firings keep it running, record a gap, then stop it", async () => {
    const b = 11;
    dirTest.gen = JSON.stringify({ b: { [b]: [3, 600] } });
    // The bucket's first boot carries generation 3: the watch starts (start = end of a gap), its alarm is armed.
    expect(await bucket(b).dirKinds(b)).toMatchObject({ ok: true });
    const t0 = clock;
    expect(await shedOf(b)).toEqual([{ gen: 3, n: 0, lastAt: t0, watch: "running", watchAt: t0, startedAt: t0 }]);
    expect(await runInDurableObject(bucket(b), (_i: Shard, s) => s.storage.getAlarm())).toBe(t0 + MIN);
    // A firing 60 s later persists watch_at (no gap) and re-arms.
    clock += MIN;
    expect(await runAlarm(bucket(b))).toBe(true);
    expect((await shedOf(b))[0]).toMatchObject({ lastAt: t0, watchAt: clock, watch: "running" });
    expect(await runInDurableObject(bucket(b), (_i: Shard, s) => s.storage.getAlarm())).toBe(clock + MIN);
    // The bucket did not run for 10 minutes: the firing that ends the gap records it (last_at = now), and its stop
    // check reads that last_at (EE10).
    clock += 10 * MIN;
    expect(await runAlarm(bucket(b))).toBe(true);
    const gap = clock;
    expect((await shedOf(b))[0]).toMatchObject({ lastAt: gap, watchAt: gap, watch: "running" });
    // Firings every 60 s: still running at last_at + 90 min − 1 min, stopped at last_at + 90 min (max(2W = 20 min, 90 min)).
    for (let k = 1; k <= 89; k++) {
      clock = gap + k * MIN;
      await runAlarm(bucket(b));
    }
    expect((await shedOf(b))[0]).toMatchObject({ lastAt: gap, watch: "running" });
    clock = gap + 90 * MIN;
    expect(await runAlarm(bucket(b))).toBe(true);
    expect(await shedOf(b)).toEqual([{ gen: 3, n: 0, lastAt: gap, watch: "stopped", watchAt: clock, startedAt: t0 }]);
    expect(await runInDurableObject(bucket(b), (_i: Shard, s) => s.storage.getAlarm())).toBeNull();
    // Stopped: a later registration (a stale watch_at) changes nothing, and so does a boot carrying the same generation.
    clock += 5 * 3_600_000;
    expect(await bucket(b).dirRegister({ ...L, b, shard: nameIn(b) })).toMatchObject({ ok: true });
    await runInDurableObject(bucket(b), (i: Shard) => expect(inner(i).dir.bootWatch(3, clock)).toBeNull());
    expect((await shedOf(b))[0]).toMatchObject({ watch: "stopped", lastAt: gap });
    // A boot without g (a rollback), then one with it again: the watch restarts.
    await runInDurableObject(bucket(b), (i: Shard) => {
      expect(inner(i).dir.bootWatch(0, clock)).toBeNull();
      expect(inner(i).dir.bootWatch(3, clock + 1)).toBe(clock + 1 + MIN);
    });
    expect((await shedOf(b))[0]).toEqual({ gen: 3, n: 0, lastAt: clock + 1, watch: "running", watchAt: clock + 1, startedAt: clock + 1 });
  });

  it("GET /shards/buckets starts a scope bucket's watch for an unacknowledged bump, and with t0 restarts one that stopped before it (EE9)", async () => {
    // A bump over bucket 13 (loss 1, registry-allocated): the root lists it unacknowledged.
    expect((await record({ loss: 1, cause: "bump:7", kind: "bump", scope: "13", gen: 7, deployedAt: clock })).status).toBe(200);
    const res = await call("/api/_ember/shards/buckets?from=12&limit=2");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { n: number; next: number | null; buckets: Array<{ b: number; shed: unknown[] }> };
    expect(body).toMatchObject({ ok: true, n: N, next: 14 });
    expect(body.buckets.map((x) => [x.b, x.shed])).toEqual([
      [12, []],
      [13, [{ gen: 7, n: 0, lastAt: clock, watch: "running", watchAt: clock, startedAt: clock }]],
    ]);
    // Bucket 13's watch stops; a read without t0 leaves it; one with a t0 after its start restarts it.
    await runInDurableObject(bucket(13), (_i: Shard, s) => s.storage.sql.exec("UPDATE _ember_dir_shed SET watch = 'stopped' WHERE gen = 7"));
    const started = clock;
    clock += 3 * 3_600_000;
    const read = async (q: string) => ((await (await call(`/api/_ember/shards/buckets?from=13&limit=1${q}`)).json()) as { buckets: Array<{ shed: Array<{ watch: string; startedAt: number }> }> }).buckets[0]!.shed[0]!;
    expect(await read("")).toMatchObject({ watch: "stopped", startedAt: started });
    expect(await read(`&t0=${started}`)).toMatchObject({ watch: "stopped", startedAt: started });
    expect(await read(`&t0=${started + 1}`)).toMatchObject({ watch: "running", startedAt: clock });
    expect((await call("/api/_ember/shards/buckets?limit=0")).status).toBe(400);
    // The counts: rows, rows at or above the generation the bucket's secret carries, legacy rows.
    const b = 14;
    expect(await bucket(b).dirImport({ ...L, b, rows: [{ shard: nameIn(b), registeredAt: 1 }] })).toMatchObject({ ok: true });
    expect(await bucket(b).dirRegister({ ...L, b, shard: nameIn(b), gen: 2 })).toMatchObject({ ok: true });
    dirTest.gen = JSON.stringify({ b: { [b]: [2, 600] } });
    const x = ((await (await call(`/api/_ember/shards/buckets?from=${b}&limit=1`)).json()) as { buckets: Array<Record<string, unknown>> }).buckets[0]!;
    expect(x).toMatchObject({ b, rows: 2, legacy: 1, atGen: { gen: 2, rows: 1 } });
    expect(typeof x.bytes).toBe("number");
  });

  it("capabilities: level 30 lists shards-buckets and reports the generations per bucket (the current level is 52, #222)", async () => {
    dirTest.gen = JSON.stringify({ all: [2, 600], b: { "4": [5, 900] } });
    const c = (await (await call("/api/_ember/capabilities")).json()) as { level: number; features: string[]; directory: Record<string, unknown> };
    expect(c.level).toBe(53);
    expect(c.features).toContain("shards-buckets");
    expect(c.directory).toMatchObject({ layout: "buckets", gen: 5, gens: { all: 2, b: { "4": 5 } } });
  });
});

describe("the occupancy rebuild after a recorded bump loss (§4.5)", () => {
  it("re-inserts the pairs the scope buckets hold and reports rebuilt", async () => {
    const b = 17;
    const name = nameIn(b, "team");
    expect(await bucket(b).dirRegister({ ...L, b, shard: name })).toMatchObject({ ok: true });
    // The root lost the occupancy row (a storage incident): a reader would skip the bucket.
    await runInDurableObject(root(), (_i: Shard, s) => s.storage.sql.exec("DELETE FROM _ember_dir_occupancy WHERE grp = 'team'"));
    const rec = { loss: 2, cause: "bump:8", kind: "bump", scope: `${b},18`, gen: 8 };
    expect((await record(rec)).status).toBe(200);
    // The alarm the record armed runs on the real clock (it may be running already): wait until the rebuild is done.
    const done = () => runInDurableObject(root(), (_i: Shard, s) => s.storage.sql.exec("SELECT done FROM _ember_dir_rebuilds WHERE loss = 2").toArray()[0]?.done);
    for (let k = 0; k < 300 && (await done()) !== 1; k++) {
      await runAlarm(root());
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(await done()).toBe(1);
    const occ = await runInDurableObject(root(), (_i: Shard, s) => s.storage.sql.exec("SELECT bucket FROM _ember_dir_occupancy WHERE grp = 'team'").toArray());
    expect(occ).toEqual([{ bucket: b }]);
    const st = (await (await call("/api/_ember/shards/migration")).json()) as { losses: { rows: Array<{ cause: string; rebuilt?: boolean; deployedAt: number | null }> } };
    expect(st.losses.rows.find((r) => r.cause === "bump:8")).toMatchObject({ rebuilt: true, deployedAt: null });
    // The bump's deployment, re-sent as a record of the same cause, completes the row (reregister step 4).
    expect((await record({ ...rec, deployedAt: 42 })).status).toBe(200);
    const after = (await (await call("/api/_ember/shards/migration")).json()) as typeof st;
    expect(after.losses.rows.find((r) => r.cause === "bump:8")).toMatchObject({ rebuilt: true, deployedAt: 42 });
  });
  it("a loss recorded while a bucket call is in flight keeps the marker: the next invocation runs its rebuild (Gitar r4851941469)", async () => {
    const out = await runInDurableObject(root(), async (i: Shard, state) => {
      const d = (i as unknown as { dir: DirRoot }).dir;
      const owed = () => state.storage.sql.exec("SELECT v FROM _ember_rt_meta WHERE k = 'rebuild_owed'").toArray()[0]?.v ?? null;
      const rows = () => state.storage.sql.exec("SELECT loss, done FROM _ember_dir_rebuilds WHERE loss IN (3, 4) ORDER BY loss").toArray();
      expect(d.losses({ record: { loss: 3, cause: "bump:9", kind: "bump", scope: "19", gen: 9 } }, true)).toMatchObject({ ok: true });
      let queued = false;
      // Bucket 19's dirKinds: while it is in flight, loss 4 (a bump of bucket 20) is recorded.
      const first = await d.rebuildStep(async () => {
        if (!queued) {
          queued = true;
          expect(d.losses({ record: { loss: 4, cause: "bump:10", kind: "bump", scope: "20", gen: 10 } }, true)).toMatchObject({ ok: true });
        }
        return { ok: true, pairs: [] };
      });
      const afterFirst = { next: first, owed: owed(), rows: rows() };
      const second = await d.rebuildStep(async () => ({ ok: true, pairs: [["shards", "late"]] }));
      return { afterFirst, afterSecond: { next: second, owed: owed(), rows: rows() } };
    });
    expect(out.afterFirst).toEqual({ next: expect.any(Number), owed: "1", rows: [{ loss: 3, done: 1 }, { loss: 4, done: 0 }] });
    expect(out.afterSecond).toEqual({ next: null, owed: null, rows: [{ loss: 3, done: 1 }, { loss: 4, done: 1 }] });
    const occ = await runInDurableObject(root(), (_i: Shard, s) => s.storage.sql.exec("SELECT bucket FROM _ember_dir_occupancy WHERE grp = 'late'").toArray());
    expect(occ).toEqual([{ bucket: 20 }]);
  });
});
