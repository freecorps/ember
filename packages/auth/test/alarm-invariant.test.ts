/**
 * #372 in workerd: the alarm invariant of an Auth shard (`test/alarm-invariant.ts`), checked as every alarm run of the
 * 4 `AUTH_SHARDS` shards ends (workerd's own and the test's `runDurableObjectAlarm`), and again from outside once no
 * run of the shard is in flight. docs/design/auth-sharding.md "c2 as built" c2-15 records the result.
 *
 * - **The null read, reproduced.** c2's debug read (`getAlarm()` null with the queue's head failed and due in about
 *   1 s) is a read made while the alarm run that failed the delivery was still running: workerd answers null until the
 *   run re-arms, and the run re-arms at its end. Held at that point, deterministically, for an alarm workerd fires and
 *   for one the test runs: the read finds no alarm with work pending, and the run leaves the invariant true.
 * - **c2's scenario** ("the queue re-sends a confirm D refused once", `test/directory.test.ts`), seeded: which run
 *   meets the refusal, and how the backoff ends (workerd's run, the test's, aged or not).
 * - **Seeded mixes** of the components that arm the alarm: sign-ups whose directory shard is another (reserve,
 *   confirm), a reservation no request follows (D's check), user deletes (release), an organization across shards
 *   (`refAdd`, the membership mirror's flush, the member-user copy's `userRow`), refused deliveries per pair, time
 *   passing per component (backoffs, D's timeout, the retention, the daily audit), and alarm runs, workerd's or the
 *   test's. Each seed draws its own steps; workerd's own runs come in between, and are checked the same way.
 *
 * A read made after workerd took a due alarm and before its handler started finds no alarm either: the guard then waits
 * for a run workerd fires on that shard after the read to end, and reads again (`settled`); a lost alarm fires none,
 * and the test times out naming the shard and the read (`afterEach`).
 *
 * No wall clock: time passing is the rows' times moved back, and every wait is on a run's or a delivery's own event.
 */
import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { importPlaceKey, place } from "../src/routing.ts";
import { uncountedAuthStub } from "../src/stub.ts";
import type { AuthRpc } from "../src/worker.ts";
import { alarmGuard, readAlarm } from "./alarm-invariant.ts";
import { Client, ORIGIN, rnd } from "./helpers.ts";
import { DIRECTORY_DELIVER_HOOK, SHARDS_ALARM_RUN_HOOK, SHARDS_PLACE_KEY } from "./worker.ts";

const N = 4;
const SHARDS = [0, 1, 2, 3];
const PASSWORD = "password-123456";
/** Seeds of the mixed scenarios and of c2's: fixed, so a failing seed replays its steps. */
const MIX_SEEDS = Array.from({ length: 200 }, (_, i) => 3720 + i);
const C2_SEEDS = Array.from({ length: 24 }, (_, i) => 372_000 + i);
const DAY = 86_400_000;

const bindings = env as unknown as Record<string, unknown>;
const stub = (k: number) => uncountedAuthStub<AuthRpc & DurableObjectStub>(bindings, "AUTH_SHARDS", "auth", { shard: k });
const guard = alarmGuard(SHARDS_ALARM_RUN_HOOK, stub);
const hooks = globalThis as unknown as Record<symbol, unknown>;

/** The deliveries refused, per `source→target`: how many more. */
const refuse = new Map<string, number>();
/** A delivery held until the test releases it (the reproduction). */
let hold: { pair: string; reached: () => void; gate: Promise<void> } | null = null;
type Delivery = { source: number; batch: Array<{ msg: { t: string } }> };
const deliverHook = async (m: Delivery, shard?: number) => {
  const pair = `${m.source}→${shard}`;
  const left = refuse.get(pair) ?? 0;
  if (left > 0) {
    refuse.set(pair, left - 1);
    throw new Error(`test: delivery ${pair} refused`);
  }
  if (hold?.pair === pair) {
    const h = hold;
    h.reached();
    await h.gate;
  }
};

beforeAll(() => {
  guard.install();
  hooks[DIRECTORY_DELIVER_HOOK] = deliverHook;
});
afterEach(() => {
  // A test that timed out in `settled` waited for a run no alarm fired.
  expect(guard.waiting()).toEqual([]);
});
afterAll(() => {
  guard.uninstall();
  delete hooks[DIRECTORY_DELIVER_HOOK];
});

const violations = () => guard.violations();

const placeKey = importPlaceKey(SHARDS_PLACE_KEY);
const dirOf = async (email: string) => (await place(await placeKey, `email:${email}`)) % N;
/** An email whose directory shard is `d`. */
async function emailAt(d: number): Promise<string> {
  for (;;) {
    const email = `${rnd()}@alarm.test`;
    if ((await dirOf(email)) === d) return email;
  }
}

/** A request served by Auth shard `k` (its home), as test/directory.test.ts sends them. */
const onShard = (k: number, path: string, body: unknown, token?: string) =>
  stub(k)
    .handle(
      new Request(`${ORIGIN}/api/auth${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: ORIGIN, "x-ember-auth-shard": String(k), ...(token ? { authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify(body),
      }),
    )
    .then(async (r) => ({ status: r.status, json: (await r.json().catch(() => null)) as Record<string, unknown> | null }));
/** A request through the Worker, routed as the app's would be. */
const viaWorker = (path: string, token: string | null, body?: unknown) =>
  new Client().req(`/api/auth${path}`, { headers: { "x-auth": "shards", ...(token ? { authorization: `Bearer ${token}` } : {}) }, ...(body !== undefined ? { body } : {}) });

/** Runs shard `k`'s alarm as the test (if one is set), then reads the invariant from outside once its runs ended. */
async function driven(k: number): Promise<void> {
  await guard.idle(k);
  guard.note(k, "test: runDurableObjectAlarm");
  await runDurableObjectAlarm(stub(k));
  await guard.settled(k);
}
/** Lets workerd fire shard `k`'s alarm now (its time has come), and waits for that run's end. */
async function fired(k: number): Promise<void> {
  const end = guard.nextEnd(k, true);
  await guard.quiet(k, async (state) => {
    guard.note(k, "test: setAlarm(now)", await state.storage.getAlarm());
    await state.storage.setAlarm(Date.now());
  });
  await end.ended();
  await guard.settled(k);
}

type Aged = "queue" | "check" | "retention" | "audit";
/** Time passes on shard `k` for one component: its rows' times moved back past their due time (no run in flight). */
const age = (k: number, what: Aged) =>
  guard.quiet(k, (state) => {
    guard.note(k, `test: age ${what}`);
    const sql = state.storage.sql;
    if (what === "queue") sql.exec(`UPDATE "_ember_auth_queue" SET "next_at" = 0`);
    if (what === "check") sql.exec(`UPDATE "_ember_auth_dir" SET "at" = "at" - 31000 WHERE "state" = 1`);
    if (what === "retention") {
      for (const t of ["_ember_auth_dir_seen", "_ember_auth_req_grants", "_ember_auth_ref_tombs", "_ember_auth_ref_pending", "_ember_auth_ref_inflight"]) sql.exec(`UPDATE "${t}" SET "at" = "at" - 600001`);
      sql.exec(`UPDATE "_ember_auth_refs" SET "at" = "at" - 600001 WHERE "live" = 0`);
    }
    if (what === "audit") sql.exec(`UPDATE "_ember_auth_meta" SET "value" = CAST(CAST("value" AS INTEGER) - ${DAY} AS TEXT) WHERE "key" = 'dir_audit_at'`);
  });

/** A small seeded generator (mulberry32). */
function rng(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return { next, int: (n: number) => Math.floor(next() * n), pick: <T>(xs: readonly T[]) => xs[Math.floor(next() * xs.length)]! };
}

describe("#372: the null read of c2's test is a read inside the running alarm", () => {
  it.each([
    ["an alarm workerd fires", true],
    ["an alarm the test runs (runDurableObjectAlarm)", false],
  ] as const)("%s: held after the refused delivery committed, getAlarm() is null with the head due; the run then re-arms", async (_name, byWorkerd) => {
    const h = 0;
    // Two pairs on h: 0→1 refused once, 0→2 held. The run sends both at once: the refusal commits the head's backoff
    // (attempts 1, due in 1 s) while the other delivery holds the run, as the c2 test's read found it.
    let reached!: () => void;
    const at = new Promise<void>((r) => (reached = r));
    let release!: () => void;
    hold = { pair: `${h}→2`, reached, gate: new Promise<void>((r) => (release = r)) };
    refuse.set(`${h}→1`, 1);
    const end = guard.nextEnd(h, byWorkerd);
    try {
      await guard.quiet(h, async (state) => {
        const now = Date.now();
        for (const t of [1, 2]) state.storage.sql.exec(`INSERT INTO "_ember_auth_queue" ("target", "msg", "at") VALUES (?, ?, ?)`, t, JSON.stringify({ t: "cancel", kind: "email", key: `${rnd()}@held.test`, home: h, r: `r-${rnd()}` }), now);
        // Workerd fires it now, or (the test's run) not before the test runs it.
        await state.storage.setAlarm(byWorkerd ? now : now + DAY);
      });
      const running = byWorkerd ? null : runDurableObjectAlarm(stub(h));
      // Awaited inside shard 2, whose delivery reached the hold.
      await runInDurableObject(stub(2), () => at);
      const mid = await runInDurableObject(stub(h), (_i, state) => readAlarm(state.storage));
      expect(mid.alarm).toBeNull();
      expect(mid.due.find((d) => d.what.startsWith("queue→1"))).toMatchObject({ what: "queue→1 (attempts 1)" });
      expect(mid.due.find((d) => d.what.startsWith("queue→1"))!.at).toBeGreaterThan(mid.now);
      release();
      await running;
      const v = await end.ended();
      expect(v.violation).toBeNull();
      expect(v.reading.alarm).not.toBeNull();
      expect(await guard.settled(h)).toBeNull();
    } finally {
      release?.();
      hold = null;
      refuse.clear();
    }
    expect(violations()).toEqual([]);
  });
});

describe("#372: c2's scenario, seeded (the queue re-sends a confirm D refused once)", () => {
  it.each(C2_SEEDS)("seed %i", async (seed) => {
    const r = rng(seed);
    const h = r.int(N);
    const d = (h + 1 + r.int(N - 1)) % N;
    const email = await emailAt(d);
    const trace: string[] = [`h=${h} d=${d}`];
    refuse.set(`${h}→${d}`, 1);
    try {
      // The sign-up arms h's alarm now; workerd's run (or the test's, first) meets the refusal.
      const first = guard.nextEnd(h);
      const res = await onShard(h, "/sign-up/email", { email, password: PASSWORD, name: "C2" });
      expect(res.status).toBe(200);
      if (r.next() < 0.5) {
        trace.push("driven first");
        await driven(h);
      }
      await first.ended();
      await guard.idle(h);
      // Until the refusal is spent, and then until the confirm is delivered: seeded runs, aged or not.
      for (let i = 0; (refuse.get(`${h}→${d}`) ?? 0) > 0; i++) {
        // From the third step on, time passes: the run sends the pair.
        const step = r.pick(i < 2 ? (["fired", "driven", "aged-fired", "aged-driven"] as const) : (["aged-fired", "aged-driven"] as const));
        trace.push(step);
        if (step.startsWith("aged")) await age(h, "queue");
        await (step.endsWith("fired") ? fired(h) : driven(h));
      }
      const step = r.pick(["fired", "driven"] as const);
      trace.push(`aged-${step}`);
      await age(h, "queue");
      await (step === "fired" ? fired(h) : driven(h));
      const entry = await guard.quiet(d, (state) => state.storage.sql.exec(`SELECT "home", "state" FROM "_ember_auth_dir" WHERE "kind" = 'email' AND "key" = ?`, email).toArray());
      expect(entry, trace.join(" ")).toEqual([{ home: h, state: 2 }]);
      expect(await guard.quiet(h, (state) => state.storage.sql.exec(`SELECT 1 FROM "_ember_auth_queue" WHERE "target" = ? AND "msg" LIKE ?`, d, `%${email}%`).toArray())).toEqual([]);
    } finally {
      refuse.clear();
    }
    expect(violations(), trace.join(" ")).toEqual([]);
  });
});

describe("#372: seeded mixes of every component that arms an Auth shard's alarm", () => {
  it.each(MIX_SEEDS)("seed %i", async (seed) => {
    const r = rng(seed);
    const trace: string[] = [];
    const users: Array<{ home: number; token: string }> = [];
    try {
      const steps = 5 + r.int(5);
      for (let i = 0; i < steps; i++) {
        const x = r.next();
        if (x < 0.22) {
          // A sign-up homed on h whose email's directory shard is d (d = h: co-located, nothing queued).
          const [h, d] = [r.int(N), r.int(N)];
          trace.push(`signUp ${h}/${d}`);
          const res = await onShard(h, "/sign-up/email", { email: await emailAt(d), password: PASSWORD, name: "M" });
          expect(res.status, trace.join(" ")).toBe(200);
          users.push({ home: h, token: String(res.json!.token) });
        } else if (x < 0.32) {
          // A grant at D that no request follows (a home that crashed): D's check asks the home after 30 s.
          const [d, h] = [r.int(N), r.int(N)];
          trace.push(`orphan ${d}←${h}`);
          await stub(d).reserve({ kind: "email", key: await emailAt(d), home: h, r: `r-${rnd()}`, owner: null, sentAt: Date.now() });
        } else if (x < 0.4 && users.length) {
          // A delete: its binding's release goes to the email's directory shard.
          const u = users.splice(r.int(users.length), 1)[0]!;
          trace.push(`delete ${u.home}`);
          expect((await onShard(u.home, "/delete-user", { password: PASSWORD }, u.token)).status, trace.join(" ")).toBe(200);
        } else if (x < 0.46) {
          // An organization on O, a member homed on H: refAdd, the membership mirror's flush, the copy's userRow.
          const [o, hm] = [r.int(N), r.int(N)];
          trace.push(`org ${o}/${hm}`);
          const owner = (await viaWorker("/sign-up/email", null, { email: await emailAt(o), password: PASSWORD, name: "Owner" })).json.token as string;
          const org = await viaWorker("/organization/create", owner, { name: "Alarm", slug: `alarm-${rnd()}` });
          expect(org.status, org.text).toBe(200);
          const email = await emailAt(hm);
          const inv = await viaWorker("/organization/invite-member", owner, { email, role: "member", organizationId: org.json.id });
          expect(inv.status, inv.text).toBe(200);
          const up = await viaWorker("/sign-up/email", null, { email, password: PASSWORD, name: "Member" });
          expect(up.status, up.text).toBe(200);
          expect((await viaWorker("/organization/accept-invitation", up.json.token, { invitationId: inv.json.id })).status).toBe(200);
          if (r.next() < 0.5) expect((await viaWorker("/update-user", up.json.token, { name: "Renamed" })).status).toBe(200);
        } else if (x < 0.56) {
          // A pair's next deliveries refused (D, or a home, unavailable).
          const [s, t] = [r.int(N), r.int(N)];
          const n = 1 + r.int(3);
          trace.push(`refuse ${s}→${t}×${n}`);
          refuse.set(`${s}→${t}`, n);
        } else if (x < 0.68) {
          // Time passes for one component on k, then its alarm runs.
          const k = r.int(N);
          const what = r.pick(["queue", "check", "retention", "audit"] as const);
          const how = r.pick(["fired", "driven"] as const);
          trace.push(`age ${k} ${what} ${how}`);
          await age(k, what);
          await (how === "fired" ? fired(k) : driven(k));
        } else if (x < 0.86) {
          const k = r.int(N);
          trace.push(`driven ${k}`);
          await driven(k);
        } else {
          const k = r.int(N);
          trace.push(`fired ${k}`);
          await fired(k);
        }
      }
    } finally {
      refuse.clear();
    }
    // Every shard's alarm once more, and the invariant from outside.
    for (const k of SHARDS) await driven(k);
    expect(violations(), `seed ${seed}: ${trace.join(", ")}`).toEqual([]);
  });
});

describe("#372: the record", () => {
  // Last in the file (the files run their tests in order): what every run above left, for c2-15's record.
  it("every alarm run above was checked, and none left its work uncovered", () => {
    const v = guard.verdicts;
    const empty = v.filter((x) => x.reading.earliest === null);
    const record =
      `${v.length} alarm runs checked as they ended (${v.filter((x) => x.fired).length} fired by workerd, ${v.filter((x) => !x.fired).length} run by the test); ` +
      `getAlarm() as a run started: ${v.filter((x) => x.startAlarm === null).length} null, ${v.filter((x) => x.startAlarm !== null).length} set; ` +
      `${empty.length} runs left nothing pending (${empty.filter((x) => x.reading.alarm !== null).length} of them with an alarm); ` +
      `${guard.outside.length} outside reads after the runs; ${guard.midRun.length} outside reads met a run in flight (${guard.midRun.filter((x) => x.reading.alarm === null && x.reading.earliest !== null).length} of them: no alarm with work pending) and were read again after it; ` +
      `${guard.preStart.length} outside reads failed the invariant with no run in flight, ${guard.preStart.filter((x) => x.cleared).length} of them cleared once a run workerd fired ended, ${guard.preStart.filter((x) => x.cleared && x.firedBetween! > 0).length} after a run workerd fired started in between`;
    console.log(`#372 alarm invariant: ${record}`);
    expect(v.length).toBeGreaterThan(MIX_SEEDS.length);
    expect(violations(), record).toEqual([]);
    // A read that failed and then cleared met an alarm workerd had taken and whose run had not started yet: that run
    // started in between (`settled` waits for it and asserts it too). Cleared with none would be an alarm come back by itself.
    expect(guard.preStart.filter((x) => x.cleared && !x.firedBetween), record).toEqual([]);
  });
});
