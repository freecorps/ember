/**
 * The witness's CPU per submission with incremental verification (docs/design/e2ee.md §10.5, review of PR 9, NB2):
 * K users with L links each (classic, and pq-hybrid), published by the honest batch and relayed submission by
 * submission. Prints the ms per submission, per cost unit (`ktLinkCost`) and the largest submission's cost: what
 * `KT_LIMITS.costPerSubmission` and `ktWitnessTimeoutMs` are calibrated on. Not run in CI (minutes).
 *
 *   bun --conditions=@freecorps/ember-source packages/e2ee/bench/kt-witness.ts [K] [L]
 */
import { generateSigningKeyPair, type SignatureSuite } from "../src/crypto/index.ts";
import { KT_LIMITS, ktLinkCost } from "../src/kt/core.ts";
import { append, pub, signer } from "../test/chains.ts";
import { idpKeys, ktUser, newLog, newWitness, T0 } from "../test/kt-world.ts";

const K = Number(process.argv[2] ?? 9);
const L = Number(process.argv[3] ?? 4096);

async function run(suite: SignatureSuite, k: number, l: number) {
  const log = newLog("users");
  const d = generateSigningKeyPair(suite);
  const t0 = performance.now();
  const ents = [];
  for (let i = 0; i < k; i++) {
    const u = ktUser(`m${i}`, T0);
    if (suite === "pq-hybrid") {
      // An upgrade first, then hybrid links.
      const m = generateSigningKeyPair("pq-hybrid");
      const xk = new Uint8Array(1216);
      append(u.chain, "user", u.id, { type: "upgrade_pq", masterKey: pub(m), userKey: { kem: "x-wing", publicKey: xk }, keyVersion: 2 }, [signer(u.master), signer(m)]);
      u.master = m;
    }
    while (u.chain.length < l) {
      append(u.chain, "user", u.id, { type: "add_device", deviceId: `d${u.chain.length}`, signingKey: pub(d) }, [signer(u.master), signer(d)]);
      if (u.chain.length < l) append(u.chain, "user", u.id, { type: "revoke_device", deviceId: `d${u.chain.length - 1}` }, [signer(u.master)]);
    }
    log.setLinks("user", u.id, 1, u.chain);
    ents.push({ chain: "user" as const, entity: u.id });
  }
  const built = performance.now() - t0;
  let batches = 0;
  let batchMs = 0;
  for (let pending = ents; pending.length > 0; batches++) {
    const t = performance.now();
    const r = log.publish(pending, T0 + batches, { admission: { idpKeys } });
    batchMs = Math.max(batchMs, performance.now() - t);
    if (r.blocked.length) throw new Error(`blocked: ${JSON.stringify(r.blocked[0])}`);
    pending = r.pending;
  }
  const { witness, clock } = newWitness({ idpKeys });
  clock.now = T0 + 10_000;
  let size = 0;
  let subs = 0;
  let worstMs = 0;
  let worstCost = 0;
  let totalMs = 0;
  let totalCost = 0;
  for (;;) {
    const sub = log.submission(size);
    if (!sub) break;
    const cost = sub.epochs.reduce((t, e) => t + e.updates.reduce((n, u) => n + u.links.reduce((m, x) => m + ktLinkCost(x), 0), 0), 0);
    const t = performance.now();
    size = (await witness.submit(sub)).treeSize;
    const ms = performance.now() - t;
    subs++;
    totalMs += ms;
    totalCost += cost;
    worstMs = Math.max(worstMs, ms);
    worstCost = Math.max(worstCost, cost);
  }
  console.log(
    `${suite} K=${k} L=${l}: built ${built.toFixed(0)} ms; ${batches} batches (worst ${batchMs.toFixed(0)} ms); ${subs} submissions, worst ${worstMs.toFixed(0)} ms / ${worstCost} units (limit ${KT_LIMITS.costPerSubmission}); ${(totalMs / totalCost).toFixed(3)} ms per unit; tree ${size}`,
  );
}

await run("classic", K, L);
await run("pq-hybrid", Math.max(1, Math.floor(K / 3)), Math.min(L, 2000));
