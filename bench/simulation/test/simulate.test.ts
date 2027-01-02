// The simulation itself, on few seeds: CI's own row runs ten thousand, and looks for the planted bugs (`--faults`).
import { afterAll, beforeAll, expect, test } from "vitest";
import { buildCode } from "../src/build.ts";
import { FAULTS } from "../src/faults.ts";
import { programsOf, simulate, unhandled, type Outcome, type Programs } from "../src/scenario.ts";

let programs: Programs;
let earlyAck: Programs;
beforeAll(async () => {
  process.on("unhandledRejection", unhandled);
  programs = programsOf(await buildCode());
  // Keep the counterexample live. A change of scenario can otherwise turn the same seed into a passing but unrelated run.
  earlyAck = programsOf(await buildCode([{
    file: "client/src/client.ts",
    was: "conn.ack && !outstanding ? conn.gen : undefined",
    is: "conn.ack && !p.restored ? conn.gen : undefined",
  }]));
});

afterAll(() => { process.off("unhandledRejection", unhandled); });

test("a seed gives the same run each time, event by event", async () => {
  for (const seed of [1, 2, 3]) {
    const runs: Outcome[] = [];
    // (From one line: an error's stack is in the log.)
    while (runs.length < 2) runs.push(await simulate(seed, programs, true));
    const [a, b] = runs as [Outcome, Outcome];
    expect(a.log.length).toBeGreaterThan(20);
    expect(b.log).toEqual(a.log);
    expect(b.digest).toBe(a.digest);
  }
});

test("the interrupted nightly seed 12991422 completes and replays (#1285)", async () => {
  const first = await simulate(12991422, programs);
  expect(first.violation).toBeNull();
  expect(first.counts["range stale"]).toBe(1);
  expect(await simulate(12991422, programs)).toEqual(first);
});

test("seeds differ, and find nothing", async () => {
  const digests = new Set<number>();
  for (let seed = 0; seed < 100; seed++) {
    const o = await simulate(seed, programs);
    expect(o.violation, `seed ${seed}`).toBeNull();
    expect(o.counts["range sparse cut"], `seed ${seed}`).toBe(1);
    digests.add(o.digest);
  }
  expect(digests.size).toBe(100);
});

test("a planted bug is found", async () => {
  const broken = programsOf(await buildCode(FAULTS["stale-resume"]!.planted));
  let found: string | null = null;
  for (let seed = 0; seed < 100 && !found; seed++) found = (await simulate(seed, broken)).violation;
  expect(found).toMatch(/never came to/);
});

test("a fault that no longer fits the code fails the build", async () => {
  await expect(buildCode([{ file: "runtime/src/shard.ts", was: "no such line", is: "" }])).rejects.toThrow(/0 times, not once/);
});


test("seed 7 detects a missing dedup check inside a single commit", async () => {
  const broken = programsOf(await buildCode(FAULTS["batch-dedup"]!.planted));
  expect((await simulate(7, broken)).violation).toMatch(/ran twice/);
});

test("seed 44 accepts a job published while an earlier read is returning", async () => {
  expect((await simulate(44, programs)).violation).toBeNull();
});

test.each([8277082, 8450547, 8647087, 8713529, 8805349])("seed %i keeps the outcome until old frames arrive (#1210)", async (seed) => {
  const result = await simulate(seed, programs);
  expect(result.counts["frame after its client left"]).toBeGreaterThan(0);
  expect((await simulate(seed, earlyAck)).violation).toMatch(/ran twice/);
  expect(result.violation).toBeNull();
});

test.each([8523338, 8920338])("seed %i drops buffered frames when the object crashes", async (seed) => {
  const result = await simulate(seed, programs);
  expect(result.counts["frame after its client left"] ?? 0).toBe(0);
  expect(result.violation).toBeNull();
});

test.each(["drop-pending", "drop-answer", "reject-valid", "late-job"])("seed 0 catches %s", async (name) => {
  const fault = FAULTS[name]!;
  const broken = programsOf(await buildCode(fault.planted));
  expect((await simulate(0, broken)).violation).toMatch(fault.symptom);
});

test.each([[8182656, 1], [10163354, 1], [10859931, 2]] as const)("seed %i keeps the expected alarm retries across unrelated restarts", async (seed, retries) => {
  const result = await simulate(seed, programs);
  expect(result.counts["alarm again"]).toBe(retries);
  expect(result.violation).toBeNull();
});

test.each([[0, "range boundary change"], [1, "range epoch change"]] as const)("seed %i checks four owners including a stale call", async (seed, change) => {
  const o = await simulate(seed, programs, true);
  expect(o.violation).toBeNull();
  expect(o.counts).toMatchObject({ "range cold": 1, "range warm": 5, "range stale": 1, [change]: 1 });
  expect(o.log.filter((line) => line.includes("range stale "))).toHaveLength(2);
  expect(o.counts["range point read"]).toBe(5);
  expect(o.counts["range argument replay"]).toBe(7);
  expect(o.counts[seed === 0 ? "root placed" : "root budget exhausted"]).toBe(1);
  expect(o.counts["range narrow root"] ?? 0).toBe(seed === 0 ? 1 : 0);
});

test.each([
  [0, 9856, null],
  [112, 9664, { id: "order_01MB78QN003GYY8GF2XZEPJ7HG", token: 9679, draws: 92 }],
] as const)("seed %i checks the first root in a narrow interval or exact exhaustion", async (seed, lo, root) => {
  const o = await simulate(seed, programs, true);
  expect(o.violation).toBeNull();
  expect(o.counts["range narrow root"]).toBe(1);
  const marker = "range narrow root ";
  const result = o.log.find(line => line.includes(marker))?.split(marker)[1];
  expect(result && JSON.parse(result)).toMatchObject({ lo, hi: lo + 64, root, draws: root?.draws ?? 128, budget: 128 });
});

test.each([[0, "ctx.db.sql"], [16, "ctx.sql.exec"], [32, "ctx.sql.transaction"]] as const)("seed %i checks a caught %s", async (seed, op) => {
  const o = await simulate(seed, programs);
  expect(o.violation).toBeNull();
  expect(o.counts[seed % 32 === 0 ? "range nonlocal insert" : "range nonlocal get"]).toBe(1);
  expect(o.counts["range stored root"]).toBe(1);
  expect(o.counts["range stored group"] ?? 0).toBe(seed % 32 === 0 ? 1 : 0);
  expect(o.counts["range static group"] ?? 0).toBe(seed % 32 === 0 ? 1 : 0);
  expect(o.counts["range HTTP client"] ?? 0).toBe(seed % 32 === 0 ? 1 : 0);
  expect(o.counts["range static group RPC"] ?? 0).toBe(seed % 32 === 0 ? 1 : 0);
  expect(o.counts["range deployment inspection"] ?? 0).toBe(seed % 32 === 0 ? 1 : 0);
  expect(o.counts["range fixed preflight"] ?? 0).toBe(seed % 32 === 0 ? 1 : 0);
  expect(o.counts["range SQL " + op]).toBe(1);
});

test.each([[64, 0], [32, 1], [16, 2], [0, 3]])("seed %i loses creation step %i before flush", async (seed, cut) => {
  const outcome = await simulate(seed, programs);
  expect(outcome.violation).toBeNull();
  expect(outcome.counts["range mutation replay"]).toBe(1);
  expect(outcome.counts["range outcome rollover"]).toBe(1);
  expect(outcome.counts["range restart"]).toBe(1);
  expect(outcome.counts["range seal"]).toBe(1);
  expect(outcome.counts["range frozen history"]).toBe(1);
  expect(outcome.counts["range activated replay"]).toBe(1);
  expect(outcome.counts["range invalid replay"]).toBe(1);
  expect(outcome.counts["range private RPC"]).toBe(1);
  expect(outcome.counts["range app admission"]).toBe(1);
  expect(outcome.counts["range shared Worker"]).toBe(1);
  expect(outcome.counts["range derived query"]).toBe(1);
  expect(outcome.counts["range HTTP query"]).toBe(1);
  expect(outcome.counts["range HTTP mutation"]).toBe(1);
  expect(outcome.counts["range placement drift"]).toBe(1);
  expect(outcome.counts["range published child"]).toBe(1);
  expect(outcome.counts["range published query"]).toBe(1);
  expect(outcome.counts["range preflight"]).toBe(1);
  expect(outcome.counts["range published mutation"]).toBe(1);
  expect(outcome.counts[seed % 32 === 0 ? "range principal empty issuer" : "range principal separator"]).toBe(1);
  expect(outcome.counts["range root query"]).toBe(1);
  expect(outcome.counts["range registered patch"]).toBe(1);
  expect(outcome.counts["range fixed RPC"]).toBe(1);
  expect(outcome.counts["range refresh race"]).toBe(1);
  expect(outcome.counts["range patch replay"]).toBe(1);
  expect(outcome.counts["range cold claim"]).toBe(1);
  expect(outcome.counts["range held claim"]).toBe(1);
  expect(outcome.counts[seed < 32 ? "range ordinary fence" : "range ordinary import"]).toBe(1);
  expect(outcome.counts["range catalog identity"]).toBe(1);
  expect(outcome.counts["range enrollment lost " + ["prepared", "pinned", "enabled", "confirmed"][(seed / 16) % 4]]).toBe(1);
  expect(outcome.counts["range issuer replay"]).toBe(1);
  expect(outcome.counts["range enrollment replay"]).toBe(1);
  expect(outcome.counts["range catalog replay"]).toBe(1);
  expect(outcome.counts["range creation cut " + cut]).toBe(1);
  expect(outcome.counts["range provision lost " + ["claim", "stage", "activate"][(seed / 16) % 3]]).toBe(1);
  expect(outcome.counts[seed % 32 === 0 ? "range lost stage" : "range lost activation"]).toBe(1);
});

test.each([0, 32, 64])("seed %i restores an unanswered mutation through a static range", async seed => {
  const clean = await simulate(seed, programs, true);
  expect(clean.violation).toBeNull();
  expect(clean.counts["range socket replay"]).toBe(1);
  expect(await simulate(seed, programs, true)).toEqual(clean);
});

test.each(["range-premature-answer", "range-wrong-answer", "range-rewrite-sealed"])("seed 0 detects %s on reconnect", async name => {
  const fault = FAULTS[name]!;
  const probe = { ...programs, reconnectFault: fault.reconnectFault };
  const witness = await simulate(0, probe, true);
  expect(witness.violation).toMatch(fault.symptom);
  expect(await simulate(0, probe, true)).toEqual(witness);
});

test("a delayed ordinary registration wins a different name", async () => {
  const o = await simulate(112, programs);
  expect(o.violation).toBeNull();
  expect(o.counts["range ordinary register"]).toBe(1);
  expect(o.counts["range enrollment lost confirmed"]).toBe(1);
});

test.each([[0, "range cold pair"], [128, "range cold gap"]] as const)("seed %i checks %s", async (seed, observation) => {
  const o = await simulate(seed, programs);
  expect(o.violation).toBeNull();
  expect(o.counts).toMatchObject({ "range rate history": 1, [observation]: 1 });
});

test.each([
  ["range-replace-sealer", 0], ["range-self-confirm", 0], ["range-trust-restart", 0],
  ["range-drop-resident", 0], ["range-skip-previous", 0], ["range-warm-source", 0],
  ["range-no-freeze", 0], ["range-foreign-source", 0], ["range-skip-ring", 0], ["range-skip-flagged", 0],
  ["range-route-invalid", 0], ["range-run-invalid", 0], ["range-rejection-home", 0],
  ["range-forward-foreign", 0], ["range-accept-foreign", 0],
  ["range-fixed-header", 0], ["range-fixed-directory", 0], ["range-fixed-read", 0],
  ["range-fixed-disk", 0], ["range-fixed-owner", 0], ["range-fixed-cuts", 0],
  ["range-inspection-owner", 0], ["range-inspection-epoch", 0],
  ["range-fixed-preflight-directory", 0], ["range-fixed-preflight-owner", 0],
  ["range-boot-name", 0], ["range-boot-guard", 0],
  ["range-refresh-join", 0], ["range-refresh-late", 0], ["range-refresh-revive", 0],
  ["range-metrics-join", 0], ["range-metrics-refresh", 0], ["range-metrics-owner", 0],
  ["range-client-rollback", 0], ["range-client-loss", 0],
  ["range-client-origin", 0], ["range-client-batch", 0],
  ["range-http-rekey", 0], ["range-http-reuse", 0], ["range-http-lost", 0],
  ["range-http-refusal", 0], ["range-rpc-refusal", 0],
  ["range-http-retry", 0], ["range-http-payload", 0],
  ["range-http-owner", 0], ["range-http-scalar", 0],
  ["range-http-tenant", 0], ["range-http-envelope", 0],
  ["range-query-claim", 0], ["range-query-override", 0],
  ["range-worker-fill", 0], ["range-worker-duplicate", 0], ["range-worker-tenant", 0],
  ["range-preflight-directory", 0], ["range-preflight-placement", 0], ["range-preflight-history", 0],
  ["range-placement-stage", 0], ["range-placement-peer", 0], ["range-placement-disk", 0],
  ["range-child-query", 0], ["range-child-write", 0], ["range-child-home", 0],
  ["range-app-refusal", 0], ["range-app-expiry", 0],
  ["range-rpc-sensitive", 0], ["range-rpc-admission", 0], ["range-rpc-late-expiry", 0],
  ["range-rpc-version", 0], ["range-rpc-expiry", 0], ["range-rpc-map", 0],
  ["range-empty-issuer", 0], ["range-issuer-boundary", 16],
  ["range-mutation-copy", 0], ["range-mutation-claims", 0], ["range-mutation-publication", 0],
  ["range-directory-copy", 0], ["range-query-publication", 0], ["range-owner-copy", 0],
  ["range-query-late", 0], ["range-query-token", 0], ["range-query-identity", 0],
  ["range-late-copy", 0], ["range-trust-token", 0], ["range-other-generation", 0],
  ["range-early-expiry", 0], ["range-stale-outcome", 0], ["range-incomplete-pair", 0],
  ["range-change-answer", 0], ["range-drop-outcome", 0], ["range-ignore-outcome", 0], ["range-forward-first", 0], ["range-ignore-frozen", 0],
  ["issuer-skip-pin", 0], ["issuer-repeat-preparation", 16],
  ["issuer-first-send", 0], ["issuer-old-writers", 0], ["issuer-other-kind", 0],
  ["wrong-first-owner", 0], ["late-stage-reply", 0],
  ["reopen-root", 0], ["ordinary-report", 0], ["ordinary-batch", 0], ["ordinary-marker", 0],
  ["other-claim-root", 0], ["early-claim-check", 0], ["skip-claim-group", 0],
  ["unheld-claim", 0], ["skip-reservation-write", 0], ["skip-catalog-debt", 0],
  ["infer-registration", 0], ["malformed-registration", 0], ["ordinary-half", 0],
  ["skip-bucket-history", 0], ["partial-permit", 0], ["early-permit", 0], ["repin", 0], ["ignore-legacy", 0], ["stale-bucket", 0], ["missing-reservation", 0],
  ["serve-stage", 0], ["reuse-owner", 0],
  ["skip-claim", 0], ["wrong-copy", 0],
  ["early-split", 0], ["early-merge", 0],
  ["range-sparse-sliver", 0], ["range-sparse-side", 0], ["range-sparse-tie", 2],
  ["caught-sql", 0], ["deferred-sql", 48], ["replay-sql", 96],
  ["range-group-replay", 0], ["range-group-bounds", 0],
  ["range-group-query", 0], ["range-group-write", 0], ["range-group-forward", 0],
  ["range-child-miss", 0], ["range-child-caught", 0], ["range-child-proof", 0], ["range-child-remote", 0],
  ["nonlocal-point", 0], ["leave-descendant", 0], ["lost-delete", 0],
  ["root-narrow-token", 112],
  ["stored-token", 0], ["hint-miss", 0], ["argument-order", 0], ["child-token", 0], ["root-outside", 1], ["skip-owner", 0], ["change-retry", 0],
] as const)("seeded routing control %s", async (name, seed) => {
  const fault = FAULTS[name]!;
  const broken = programsOf(await buildCode(fault.planted));
  const witness = await simulate(seed, broken, true);
  expect(witness.violation).toMatch(fault.symptom);
  expect(await simulate(seed, broken, true)).toEqual(witness);
  expect((await simulate(seed, programs)).violation).toBeNull();
});

test("skip-epoch exposes both stale frozen replay and stale handler entry", async () => {
  const fault = FAULTS["skip-epoch"]!;
  const broken = programsOf(await buildCode(fault.planted));
  for (const [seed, symptom] of [
    [0, "routing: stale range replayed a frozen hit"],
    [1, "routing: stale range entered the handler"],
  ] as const) {
    const witness = await simulate(seed, broken, true);
    expect(witness.violation).toBe(symptom);
    expect(witness.violation).toMatch(fault.symptom);
    expect(await simulate(seed, broken, true)).toEqual(witness);
    expect((await simulate(seed, programs)).violation).toBeNull();
  }
});

test.each([
  ["send(rangeOwnerName(first), first, input)", "send(rangeOwnerName(first), { ...first, version: 999 }, input)", /range observation/],
  ["send(rangeOwnerName(retry), retry, input)", "send(rangeOwnerName(retry), { ...retry, version: 1 }, input)", /range observation/],
  ["if (typeof raw", "if (route.version === 1 && !admitsRange(JSON.parse(raw), route)) { try { run(); } catch {} } if (typeof raw", /stale range entered/],
] as const)("the transport records %s independently of the runtime", async (was, is, symptom) => {
  const broken = programsOf(await buildCode([{ file: "runtime/src/ranges.ts", was, is }]));
  expect((await simulate(0, broken)).violation).toMatch(symptom);
});

test("the probe catches an unreported extra random draw after finding a root", async () => {
  const broken = programsOf(await buildCode([{
    file: "server/src/range-ids.ts",
    was: "return { id, token, draws };",
    is: "{ random(); return { id, token, draws }; }",
  }]));
  expect((await simulate(0, broken)).violation).toMatch(/wrong root candidate/);
});
