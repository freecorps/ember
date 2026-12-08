// Model E, the merge (#218 slice 3a, docs/design/catalog.md §12.1 row E, §6.1, CR4, X-m6): a property test, not a
// state machine. Each case draws a catalog (kinds with prefix pairs such as `k`/`k2`/`kk`, keys shared across kinds,
// keys with `:` and characters on both sides of the surrogate range), spreads it over bucket sources plus a legacy
// source (duplicates with different times, a row in two buckets), then reads one kind or `kinds=all` page by page
// through `mergePage` with small per-source pages (refills), transient failures and a subrequest cap. Each page must be
// the oracle's (every distinct row after the cursor, in order, the earliest time, `next` iff a distinct row follows),
// or fail with `Unavailable`: `directory` exactly when a call failed 3 times in a row, `subrequests` exactly when the
// budget refused a call, with 2 left; every call spends one subrequest. The seeded CR4 bug (a heap ordered by the
// `(kind, key)` tuple under `kinds=all`) must produce a counterexample.

import { describe, expect, test } from "vitest";
import { compareCodePoints, EmberError } from "@freecorps/ember-server";
import { mergePage, orderOf, SUBREQUEST_RESERVE, SubrequestBudget, type CatalogRow, type MergeSource, type MergeTiming } from "../../src/directory-merge.ts";

/** mulberry32: a small seeded generator (each case replays from its seed). */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const KINDS = ["k", "k2", "kk", "k_", "a", "a0"];
const KEY_CHARS = ["a", "b", "z", "0", "2", ":", "_", "～", "", "\u{1F600}", "é"];

interface Case {
  seed: number;
  all: boolean;
  kind: string;
  limit: number;
  /** Per source: its rows (sorted by the source itself on each call). */
  sources: Array<{ legacy: boolean; rows: CatalogRow[] }>;
  /** Per source call: whether the attempt fails (transient). */
  failRate: number;
  cap: number;
  m: number | null;
}

function draw(seed: number): Case {
  const r = rng(seed);
  const pick = <T,>(xs: readonly T[]) => xs[Math.floor(r() * xs.length)]!;
  const keys = Array.from({ length: 1 + Math.floor(r() * 12) }, () => Array.from({ length: 1 + Math.floor(r() * 3) }, () => pick(KEY_CHARS)).join(""));
  const rows = new Map<string, CatalogRow>();
  const n = Math.floor(r() * 40);
  for (let i = 0; i < n; i++) {
    // Keys are drawn from one small pool, so the same key recurs under several kinds.
    const kind = pick(KINDS);
    const key = pick(keys);
    rows.set(`${kind}:${key}`, { shard: `${kind}:${key}`, kind, key, registeredAt: 100 + Math.floor(r() * 50) });
  }
  const k = 1 + Math.floor(r() * 5);
  const withLegacy = r() < 0.7;
  const sources: Case["sources"] = Array.from({ length: k }, () => ({ legacy: false, rows: [] }));
  if (withLegacy) sources.push({ legacy: true, rows: [] });
  for (const row of rows.values()) {
    const home = Math.floor(r() * k);
    const inBucket = !withLegacy || r() < 0.8;
    if (inBucket) sources[home]!.rows.push(row);
    // A duplicate in another bucket (a row in two places at once), with its own time.
    if (k > 1 && r() < 0.1) sources[(home + 1) % k]!.rows.push({ ...row, registeredAt: row.registeredAt + Math.floor(r() * 20) - 10 });
    // The dual read: the legacy copy, sometimes with an earlier (or later) time; a legacy-only row when not in a bucket.
    if (withLegacy && (!inBucket || r() < 0.6)) sources[k]!.rows.push({ ...row, registeredAt: row.registeredAt + Math.floor(r() * 20) - 10 });
  }
  const all = r() < 0.5;
  return {
    seed,
    all,
    kind: pick(KINDS),
    limit: 1 + Math.floor(r() * 8),
    sources,
    failRate: r() < 0.5 ? 0 : r() * 0.5,
    cap: r() < 0.6 ? 1_000_000 : 2 + Math.floor(r() * 40),
    m: r() < 0.7 ? 1 + Math.floor(r() * 3) : null,
  };
}

/** The oracle: every distinct row of the range, in the range's order, with its earliest time. */
function oracle(c: Case): CatalogRow[] {
  const by = new Map<string, CatalogRow>();
  for (const s of c.sources)
    for (const row of s.rows) {
      if (!c.all && row.kind !== c.kind) continue;
      const id = `${row.kind}\u0000${row.key}`;
      const had = by.get(id);
      if (!had || row.registeredAt < had.registeredAt) by.set(id, { ...row });
    }
  return [...by.values()].sort(orderOf(c.all));
}

const cursorOf = (c: Case, row: CatalogRow) => (c.all ? row.shard : row.key);
const after = (c: Case, row: CatalogRow, cur: string | null) => cur === null || compareCodePoints(cursorOf(c, row), cur) > 0;

type Outcome = { failure: string | null; pages: number; calls: number; refills: number; ended: "done" | "directory" | "subrequests" | null };

/**
 * Reads the whole range page by page (a fresh budget per page, as each page is its own invocation), checking every
 * page against the oracle. Returns the first failure found, or null.
 */
async function check(c: Case, bug?: (a: CatalogRow, b: CatalogRow) => number): Promise<Outcome> {
  const r = rng(c.seed ^ 0x9e3779b9);
  const want = oracle(c);
  let calls = 0;
  let refills = 0;
  let cur: string | null = null;
  const end = (failure: string | null, pages: number, ended: Outcome["ended"] = null): Outcome => ({ failure, pages, calls, refills, ended });
  for (let page = 0; page < 200; page++) {
    const streak = new Map<number, number>();
    let failedThrice = false;
    let sourceCalls = 0;
    const sources: MergeSource<CatalogRow>[] = c.sources.map((s, i) => ({
      name: `source ${i}`,
      legacy: s.legacy,
      fetch: async (from, limit) => {
        sourceCalls++;
        if (from !== cur) refills++;
        if (r() < c.failRate) {
          const n = (streak.get(i) ?? 0) + 1;
          streak.set(i, n);
          if (n >= 3) failedThrice = true;
          throw new Error(`source ${i} failed`);
        }
        streak.set(i, 0);
        // The source's own order and cursor: the full name under `kinds=all`, the key within one kind.
        const rows = s.rows.filter((row) => c.all || row.kind === c.kind).sort(orderOf(c.all)).filter((row) => after(c, row, from));
        return { rows: rows.slice(0, limit), more: rows.length > limit };
      },
    }));
    let clock = 0;
    const timing: MergeTiming = { now: () => clock, sleep: async (ms) => void (clock += ms), backoffMs: [50, 200], legacyAttemptMs: 1_000_000, deadline: null };
    const budget = new SubrequestBudget(c.cap);
    const test = { ...(c.m !== null ? { limit: () => c.m! } : {}), ...(bug ? { order: bug } : {}) };
    let got: { rows: CatalogRow[]; next: string | null };
    try {
      got = await mergePage(sources, { limit: c.limit, after: cur, all: c.all, budget, timing, test });
    } catch (e) {
      calls += sourceCalls;
      if (!(e instanceof EmberError) || e.code !== "Unavailable") return end(`page ${page}: threw ${String(e)}`, page);
      const reason = (e.data as { reason?: string }).reason;
      if (sourceCalls !== budget.spent) return end(`page ${page}: ${sourceCalls} calls but ${budget.spent} subrequests spent`, page);
      if (reason === "subrequests") return end(budget.cap - budget.spent !== SUBREQUEST_RESERVE ? `page ${page}: subrequests with ${budget.cap - budget.spent} left` : null, page, "subrequests");
      if (reason === "directory") return end(failedThrice ? null : `page ${page}: directory without a call failing 3 times`, page, "directory");
      return end(`page ${page}: reason ${String(reason)}`, page);
    }
    calls += sourceCalls;
    if (failedThrice) return end(`page ${page}: a call failed 3 times, the page succeeded`, page);
    if (sourceCalls !== budget.spent) return end(`page ${page}: ${sourceCalls} calls but ${budget.spent} subrequests spent`, page);
    if (budget.cap - budget.spent < SUBREQUEST_RESERVE) return end(`page ${page}: fewer than 2 subrequests left`, page);
    const rest = want.filter((row) => after(c, row, cur));
    const expectRows = rest.slice(0, c.limit);
    const expectNext = rest.length > c.limit ? cursorOf(c, expectRows.at(-1)!) : null;
    const same = got.rows.length === expectRows.length && got.rows.every((row, i) => row.kind === expectRows[i]!.kind && row.key === expectRows[i]!.key && row.registeredAt === expectRows[i]!.registeredAt);
    if (!same || got.next !== expectNext) {
      return end(`page ${page} after ${JSON.stringify(cur)}: got ${JSON.stringify(got.rows.map((x) => [x.shard, x.registeredAt]))} next ${JSON.stringify(got.next)}, want ${JSON.stringify(expectRows.map((x) => [x.shard, x.registeredAt]))} next ${JSON.stringify(expectNext)}`, page);
    }
    if (got.next === null) return end(null, page + 1, "done");
    cur = got.next;
  }
  return end("more than 200 pages", 200);
}

const CASES = 4000;
/** The CR4 bug: the heap ordered by the `(kind, key)` tuple whatever the range. */
const tupleOrder = orderOf(false);

describe("model E: the merge (catalog §12.1 row E)", () => {
  test(`${CASES} random cases: every page is the oracle's, or a justified Unavailable`, async () => {
    const stats = { pages: 0, calls: 0, refills: 0, all: 0, done: 0, directory: 0, subrequests: 0 };
    for (let seed = 1; seed <= CASES; seed++) {
      const c = draw(seed);
      const out = await check(c);
      if (out.failure) throw new Error(`seed ${seed}: ${out.failure}\ncase: ${JSON.stringify(c)}`);
      stats.pages += out.pages;
      stats.calls += out.calls;
      stats.refills += out.refills;
      if (c.all) stats.all++;
      stats[out.ended!]++;
    }
    console.log(`model E: ${JSON.stringify(stats)}`);
    // Every outcome is reached many times: whole ranges read, pages failed by a source, pages stopped by the budget.
    expect(stats.pages).toBeGreaterThan(CASES);
    expect(stats.done).toBeGreaterThan(CASES / 2);
    expect(stats.directory).toBeGreaterThan(100);
    expect(stats.subrequests).toBeGreaterThan(100);
    expect(stats.refills).toBeGreaterThan(CASES);
  });

  test("the generator reaches what the property is about: refills, duplicates, kind-prefix pairs across sources, failures, the budget", () => {
    let prefixPairsAcross = 0;
    let dupes = 0;
    let shared = 0;
    for (let seed = 1; seed <= CASES; seed++) {
      const c = draw(seed);
      const where = new Map<string, number>();
      c.sources.forEach((s, i) => s.rows.forEach((row) => where.set(row.shard, i)));
      const ids = new Set<string>();
      for (const s of c.sources) for (const row of s.rows) ids.has(row.shard) ? dupes++ : ids.add(row.shard);
      const names = [...where.keys()];
      for (const a of names)
        for (const b of names) {
          const ka = a.slice(0, a.indexOf(":"));
          const kb = b.slice(0, b.indexOf(":"));
          // `k2:x` < `k:y` by name, `k` < `k2` by tuple: the pair CR4 is about, held by different sources.
          if (kb.startsWith(ka) && kb !== ka && where.get(a) !== where.get(b)) prefixPairsAcross++;
          if (ka !== kb && a.slice(ka.length) === b.slice(kb.length)) shared++;
        }
    }
    expect(prefixPairsAcross).toBeGreaterThan(1000);
    expect(dupes).toBeGreaterThan(1000);
    expect(shared).toBeGreaterThan(1000);
  });

  test("the seeded CR4 bug (a tuple-ordered heap under kinds=all) produces a counterexample", async () => {
    let found: string | null = null;
    for (let seed = 1; seed <= CASES && found === null; seed++) {
      const c = draw(seed);
      if (!c.all) continue;
      const out = await check({ ...c, failRate: 0, cap: 1_000_000 }, tupleOrder);
      if (out.failure) found = `seed ${seed}: ${out.failure}`;
    }
    console.log(`model E seeded CR4 bug: ${found}`);
    expect(found).not.toBeNull();
    // A minimal one, by hand: `k2:z` and `k:a` in different buckets, pages of 1.
    const c: Case = {
      seed: 0,
      all: true,
      kind: "k",
      limit: 1,
      sources: [
        { legacy: false, rows: [{ shard: "k:a", kind: "k", key: "a", registeredAt: 1 }] },
        { legacy: false, rows: [{ shard: "k2:z", kind: "k2", key: "z", registeredAt: 1 }] },
      ],
      failRate: 0,
      cap: 1_000_000,
      m: null,
    };
    expect((await check(c)).failure).toBeNull();
    expect((await check(c, tupleOrder)).failure).toMatch(/page 0/);
  });
});
