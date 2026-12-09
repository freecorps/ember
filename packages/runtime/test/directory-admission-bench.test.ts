// V16 (#218 slice 6a′, docs/design/catalog.md §2 "Admission control"): what one bucket sustains on local workerd, per
// call class, with admission control lifted, so that `ADMISSION_LIMITS` sits below it with the classes in their fixed
// order. Callers keep `CONCURRENCY` RPCs in flight for `SECONDS`; the rate is completed calls over wall time. A bench,
// never a threshold: its numbers are recorded in contracts.md "Shard catalog: recovery (slice 6a′)".
// Opt-in: RUN_LONG=1 bunx vitest run --project catalog --reporter=json --outputFile=v16.json test/directory-admission-bench.test.ts
// (the rates are in the test's `meta.v16`)
import { env } from "cloudflare:test";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bucketOf, DIR_PROTOCOL, type DirLayoutRecord } from "@freecorps/ember-server";
import { dirTest } from "../src/directory.ts";
import { ADMISSION_LIMITS } from "../src/directory-recovery.ts";

const N = 32;
const B = 7;
const REC: DirLayoutRecord = { layout: "buckets", n: N, incarnation: "inc-admission" };
const L = { p: DIR_PROTOCOL, n: N, incarnation: REC.incarnation, b: B };
const SECONDS = 5;
const CONCURRENCY = 64;

const byName = (name: string) => env.SHARD.get(env.SHARD.idFromName(name));
const bucket = () => byName(`_dir:${B}`);
let seq = 0;
function nameIn(): string {
  for (;;) {
    const s = `org:adm${(seq++).toString(36)}`;
    if (bucketOf(s, N) === B) return s;
  }
}

/** Completed calls per second with `CONCURRENCY` in flight for `SECONDS`. */
async function rate(call: () => Promise<{ ok: boolean }>): Promise<number> {
  const end = Date.now() + SECONDS * 1000;
  let done = 0;
  const worker = async () => {
    while (Date.now() < end) {
      expect((await call()).ok).toBe(true);
      done++;
    }
  };
  const t = Date.now();
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  return Math.round(done / ((Date.now() - t) / 1000));
}

describe.skipIf(env.RUN_LONG !== "1")("V16: one bucket's sustained rate per call class on local workerd", () => {
  const saved = { ...ADMISSION_LIMITS };
  beforeAll(async () => {
    for (const k of Object.keys(ADMISSION_LIMITS) as Array<keyof typeof ADMISSION_LIMITS>) (ADMISSION_LIMITS as Record<string, number>)[k] = Infinity;
    expect(await byName("_dir:root").adopt({ record: REC })).toMatchObject({ ok: true });
    dirTest.layout = `buckets:${N}:${REC.incarnation}`;
  });
  afterAll(() => {
    Object.assign(ADMISSION_LIMITS, saved);
    delete dirTest.layout;
  });

  it("first registrations, re-registrations carrying g, imports, reads", { timeout: 120_000 }, async ({ task }) => {
    const names: string[] = [];
    const first = await rate(async () => {
      const shard = nameIn();
      names.push(shard);
      return bucket().dirRegister({ ...L, shard });
    });
    let i = 0;
    const rereg = await rate(() => bucket().dirRegister({ ...L, shard: names[i++ % names.length]!, gen: 1 }));
    const imp = await rate(() => bucket().dirImport({ ...L, rows: [{ shard: nameIn(), registeredAt: 1 }] }));
    let j = 0;
    const read = await rate(() => bucket().dirGet({ b: B, shard: names[j++ % names.length]! }));
    // Also in the JSON reporter's `meta` (`--reporter=json`): a passing test's console output may not reach the terminal.
    Object.assign(task.meta, { v16: { first, rereg, import: imp, read } });
    console.warn(`V16 local workerd, one bucket, ${CONCURRENCY} in flight for ${SECONDS} s: first registrations ${first}/s, re-registrations ${rereg}/s, imports (1 row) ${imp}/s, reads ${read}/s; limits ${JSON.stringify(saved)}`);
  });
});
