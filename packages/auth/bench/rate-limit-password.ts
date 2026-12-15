/**
 * #288: per-request time and Worker scrypt work on password paths (allowed vs 429 refused) at N = 1 (`AUTH_RL`) and
 * N = 4 (`AUTH_SHARDS_RL`), in workerd on local Miniflare.
 *
 * Run alone under the heavy lock (not part of `bun run check`):
 *   AUTH_BENCH=bench/rate-limit-password.ts bunx vitest run -c bench/vitest.workerd.config.ts
 *
 * 5 runs per case (each run measures 5 batches: 3 requests/batch for allowed, 10 requests/batch for refused); prints
 * each run's median, overall median, min–max range, and Worker scrypt calls per request.
 */
import { expect, it } from "vitest";
import { rnd } from "../test/helpers.ts";
import { rlAuth, shardsRlAuth } from "../test/worker.ts";

const ORIGIN = "http://localhost:8787";
const PASSWORD = "correct horse battery staple";
const RUNS = 5;
const SAMPLES = 5;
const ALLOWED_BATCH = 3;
const REFUSED_BATCH = 10;

let ipSeq = 1;
const nextIp = () => {
  const n = ipSeq++;
  return `198.51.${100 + Math.floor(n / 250)}.${(n % 250) + 1}`;
};

const med = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length % 2 ? s[s.length >> 1]! : (s[s.length / 2 - 1]! + s[s.length / 2]!) / 2;
};
const fmt = (x: number) => x.toFixed(2);

type Target = { label: string; n: number; auth: typeof rlAuth };
const TARGETS: Target[] = [
  { label: "N = 1", n: 1, auth: rlAuth },
  { label: "N = 4", n: 4, auth: shardsRlAuth },
];

async function post(a: typeof rlAuth, path: string, ip: string, body: unknown): Promise<number> {
  const res = await a.fetch(
    new Request(`${ORIGIN}/api/auth${path}`, {
      method: "POST",
      headers: { origin: ORIGIN, "content-type": "application/json", "cf-connecting-ip": ip },
      body: JSON.stringify(body),
    }),
  );
  await res!.arrayBuffer();
  return res!.status;
}

const scryptCount = (a: typeof rlAuth) => {
  const s = a.workerStats();
  return s.workerHashes + s.workerVerifies;
};

async function measureCase(
  a: typeof rlAuth,
  batch: number,
  setup: () => Promise<() => Promise<number>>,
  expectedStatus: number,
): Promise<{ medians: number[]; scryptPerReq: number }> {
  const medians: number[] = [];
  let totalScrypt = 0;
  let totalReqs = 0;
  for (let r = 0; r < RUNS; r++) {
    const call = await setup();
    // Warm up 1 request per run so DO boot/caches are hot.
    expect(await call()).toBe(expectedStatus);
    const samples: number[] = [];
    for (let s = 0; s < SAMPLES; s++) {
      const w0 = scryptCount(a);
      const t0 = performance.now();
      for (let b = 0; b < batch; b++) expect(await call()).toBe(expectedStatus);
      const dt = performance.now() - t0;
      totalScrypt += scryptCount(a) - w0;
      totalReqs += batch;
      samples.push(dt / batch);
    }
    medians.push(med(samples));
  }
  return { medians, scryptPerReq: totalScrypt / totalReqs };
}

it(`password path rate-limit bench (${RUNS} runs × ${SAMPLES} samples)`, async () => {
  const rows = [
    "| N | endpoint | outcome | run medians (ms) | median (ms) | range (ms) | scrypt/req |",
    "|---|---|---|---|---|---|---|",
  ];
  for (const t of TARGETS) {
    // Seed one user for sign-in benchmarks.
    const email = `bench-rl-${rnd()}@x.test`;
    expect(await post(t.auth, "/sign-up/email", nextIp(), { email, password: PASSWORD, name: "B" })).toBe(200);

    const signInAllowed = await measureCase(
      t.auth,
      ALLOWED_BATCH,
      async () => () => post(t.auth, "/sign-in/email", nextIp(), { email, password: PASSWORD }),
      200,
    );
    const signInRefused = await measureCase(
      t.auth,
      REFUSED_BATCH,
      async () => {
        const ip = nextIp();
        for (let i = 0; i < 3; i++) expect(await post(t.auth, "/sign-in/email", ip, { email, password: PASSWORD })).toBe(200);
        return () => post(t.auth, "/sign-in/email", ip, { email, password: PASSWORD });
      },
      429,
    );
    const signUpAllowed = await measureCase(
      t.auth,
      ALLOWED_BATCH,
      async () => () => post(t.auth, "/sign-up/email", nextIp(), { email: `u-${rnd()}@x.test`, password: PASSWORD, name: "U" }),
      200,
    );
    const signUpRefused = await measureCase(
      t.auth,
      REFUSED_BATCH,
      async () => {
        const ip = nextIp();
        for (let i = 0; i < 3; i++) expect(await post(t.auth, "/sign-up/email", ip, { email: `s-${rnd()}@x.test`, password: PASSWORD, name: "S" })).toBe(200);
        return () => post(t.auth, "/sign-up/email", ip, { email: `r-${rnd()}@x.test`, password: PASSWORD, name: "R" });
      },
      429,
    );

    for (const [ep, out, m] of [
      ["/sign-in/email", "allowed (200)", signInAllowed],
      ["/sign-in/email", "refused (429)", signInRefused],
      ["/sign-up/email", "allowed (200)", signUpAllowed],
      ["/sign-up/email", "refused (429)", signUpRefused],
    ] as const) {
      rows.push(
        `| ${t.n} | ${ep} | ${out} | ${m.medians.map(fmt).join(", ")} | ${fmt(med(m.medians))} | ${fmt(Math.min(...m.medians))}–${fmt(Math.max(...m.medians))} | ${m.scryptPerReq.toFixed(2)} |`,
      );
    }
  }
  console.log("\n" + rows.join("\n") + "\n");
});
