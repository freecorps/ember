/**
 * #217 c2 in workerd (docs/design/auth-sharding.md §5, §18 c2 row): the uniqueness directory on 4 real Auth shards of
 * `AUTH_SHARDS` under the internal `testShards` flag (test/worker.ts).
 *
 * - concurrent sign-ups for one email on every shard: exactly one winner, its entry confirmed with its row as owner;
 * - an abort releases at once: the request's end cancels its grant, and the home's alarm delivers the cancel;
 * - a crash between grant and commit (`ctx.abort()`) leaves a pending entry that D's check clears;
 * - the queue re-sends a confirm D refused once;
 * - the directory's RPCs are counted per operation under `auth` (§12);
 * - at N = 1 (the flag at one shard) there is no directory: its RPCs are refused, no alarm is armed, no table exists.
 */
import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { importPlaceKey, place } from "../src/routing.ts";
import { uncountedAuthStub } from "../src/stub.ts";
import type { AuthRpc } from "../src/worker.ts";
import { alarmGuard } from "./alarm-invariant.ts";
import { ORIGIN, rnd } from "./helpers.ts";
import { DIRECTORY_DELIVER_HOOK, DIRECTORY_USER_HOOK, SHARDS_ALARM_RUN_HOOK, SHARDS_DEADLINE, SHARDS_PLACE_KEY } from "./worker.ts";

const N = 4;
const bindings = env as unknown as Record<string, unknown>;
const stub = (k: number) => uncountedAuthStub<AuthRpc & DurableObjectStub>(bindings, "AUTH_SHARDS", "auth", { shard: k });
const hooks = globalThis as unknown as Record<symbol, unknown>;
const COUNT_HOOK = Symbol.for("ember.singletonStub");
/** #372: every alarm run of these shards leaves its alarm covering their earliest due work (test/alarm-invariant.ts). */
const guard = alarmGuard(SHARDS_ALARM_RUN_HOOK, stub);
beforeAll(() => guard.install());
afterAll(() => guard.uninstall());
afterEach(() => {
  delete hooks[DIRECTORY_USER_HOOK];
  delete hooks[DIRECTORY_DELIVER_HOOK];
  delete hooks[COUNT_HOOK];
  delete SHARDS_DEADLINE.of;
  expect(guard.violations()).toEqual([]);
  // A test that timed out in `settled` waited for a run no alarm fired.
  expect(guard.waiting()).toEqual([]);
});

const dirOf = async (email: string) => (await place(await importPlaceKey(SHARDS_PLACE_KEY), `email:${email}`)) % N;
/** An email whose directory shard is `d`. */
async function emailAt(d: number): Promise<string> {
  for (;;) {
    const email = `${rnd()}@directory.test`;
    if ((await dirOf(email)) === d) return email;
  }
}

const signUp = (k: number, email: string, name = "S") =>
  stub(k).handle(
    new Request(`${ORIGIN}/api/auth/sign-up/email`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN },
      body: JSON.stringify({ email, password: "password-123456", name }),
    }),
  );

const sql = <T = Record<string, unknown>>(k: number, q: string, ...params: unknown[]): Promise<T[]> =>
  runInDurableObject(stub(k), (_i, state) => state.storage.sql.exec(q, ...params).toArray() as T[]);
const entry = async (email: string) => (await sql(await dirOf(email), `SELECT * FROM "_ember_auth_dir" WHERE "kind" = 'email' AND "key" = ?`, email))[0];
/** Runs shard `k`'s alarm now, whatever time it was set for (its own alarms also run in real time). */
const alarm = (k: number) => runDurableObjectAlarm(stub(k));

/** Waits for `check` to pass: the shards' own alarms run the queues and checks in real time (a few seconds at most). */
const eventually = (check: () => Promise<void>) => vi.waitFor(check, { timeout: 5000, interval: 50 });

/** Waits until every shard's queues are empty (an earlier test's messages delivered). */
const drained = () => eventually(async () => expect((await Promise.all([0, 1, 2, 3].map((k) => sql(k, `SELECT 1 FROM "_ember_auth_queue"`)))).flat()).toEqual([]));

describe("the uniqueness directory at N = 4 (§5.2)", () => {
  it("concurrent sign-ups for one email on every shard: exactly one winner", async () => {
    const email = `race-${rnd()}@directory.test`;
    // On a slow machine a loser would get `AUTH_BUSY` (503) after 2 s without the directory's answer, which is right too, but not what this is about.
    SHARDS_DEADLINE.of = () => new Promise(() => {});
    const res = await Promise.all([0, 1, 2, 3].map((k) => signUp(k, email)));
    const statuses = res.map((r) => r.status);
    expect([...statuses].sort()).toEqual([200, 422, 422, 422]);
    const winner = statuses.indexOf(200);
    const { user } = (await res[winner]!.json()) as { user: { id: string } };
    // The winner's confirm (or, co-located, its own transaction) makes the entry active, naming its row.
    await eventually(async () => expect(await entry(email)).toMatchObject({ home: winner, owner: user.id, state: 2, disputed: 0 }));
    const holders = await Promise.all([0, 1, 2, 3].map((k) => sql(k, `SELECT "id" FROM "user" WHERE "email" = ?`, email)));
    expect(holders.map((h) => h.length)).toEqual([0, 1, 2, 3].map((k) => (k === winner ? 1 : 0)));
  });

  it("an abort releases at once: the home fences and cancels its grant, and its alarm delivers the cancel", async () => {
    const d = 1;
    const h = 2;
    const email = await emailAt(d);
    hooks[DIRECTORY_USER_HOOK] = (u: { name?: string }) => {
      if (u.name === "abort") throw new Error("the request aborts after its grant");
    };
    const res = await signUp(h, email, "abort");
    expect(res.status).not.toBe(200);
    expect(await sql(h, `SELECT "state" FROM "_ember_auth_req_grants" WHERE "key" = ?`, email)).toEqual([{ state: "f" }]);
    expect(await sql(d, `SELECT 1 FROM "_ember_auth_dir_seen" WHERE "key" = ?`, email)).toHaveLength(1); // D granted it
    // Within `eventually`'s 5 s: the cancel cleared it, not D's check of a pending entry, which waits 30 s.
    await eventually(async () => expect(await entry(email)).toBeUndefined());
    expect((await signUp(3, email)).status).toBe(200);
  });

  it("a crash between grant and commit (ctx.abort) leaves an entry that D's check clears", async () => {
    const d = 3;
    const h = 0;
    const email = await emailAt(d);
    let reset: ((reason: string) => void) | undefined;
    await runInDurableObject(stub(h), (_i, state) => void (reset = (reason) => state.abort(reason)));
    // The request stops between its grant and its commit, inside Better Auth's create, and the object is reset there
    // (from inside: the input gate stays shut while the transaction is open, D-b7). Nothing after the reset runs.
    hooks[DIRECTORY_USER_HOOK] = (u: { name?: string }) => {
      if (u.name !== "crash") return undefined;
      try {
        reset?.("crash between grant and commit");
      } catch {
        // `abort()` throws to unwind the caller; the object is already reset.
      }
      return new Promise<never>(() => {});
    };
    expect(await signUp(h, email, "crash").then((r) => r.status, (e: unknown) => e)).toBeInstanceOf(Error);
    delete hooks[DIRECTORY_USER_HOOK];
    // The grant was recorded; the request's end never ran (no fence, no cancel); D holds a pending entry.
    expect(await sql(h, `SELECT "state" FROM "_ember_auth_req_grants" WHERE "key" = ?`, email)).toEqual([{ state: "g" }]);
    const pending = (await entry(email))!;
    expect(pending).toMatchObject({ home: h, state: 1 });
    // The grant armed D's check for the entry's timeout: D's alarm is exactly its next due work (the oldest pending
    // entry's timeout, this one's included, or a queue head; no dispute), not earlier.
    // Read once no alarm run of D's is in flight (#372: a read inside one finds no alarm until it re-arms).
    const armed = await guard.quiet(d, (state) => state.storage.getAlarm());
    const [pendingDue] = await sql(d, `SELECT MIN("at") + 30000 AS at FROM "_ember_auth_dir" WHERE "state" = 1`);
    const [queueDue] = await sql(d, `SELECT MIN("next_at") AS at FROM "_ember_auth_queue"`);
    expect(await sql(d, `SELECT 1 FROM "_ember_auth_dir" WHERE "disputed" = 1`)).toEqual([]);
    expect(armed).toBe(Math.min(...[pendingDue?.at, queueDue?.at].filter((x) => x !== null && x !== undefined).map(Number)));
    // Another sign-up meanwhile is refused: a pending entry is not disputed (B14).
    expect((await signUp(1, email)).status).toBe(422);
    // 30 s later D asks the holder (the entry's age and running the alarm now stand in for the wait); the holder fences
    // the grant and answers free.
    await sql(d, `UPDATE "_ember_auth_dir" SET "at" = "at" - 31000 WHERE "key" = ?`, email);
    await alarm(d);
    await eventually(async () => expect(await entry(email)).toBeUndefined());
    expect(await sql(h, `SELECT "state" FROM "_ember_auth_req_grants" WHERE "key" = ?`, email)).toEqual([{ state: "f" }]);
    expect((await signUp(1, email)).status).toBe(200);
  });

  it("the queue re-sends a confirm D refused once", async () => {
    const d = 2;
    const h = 1;
    const email = await emailAt(d);
    let refusals = 0;
    // Only this key's confirm (an earlier test's queue may still be draining on these shards).
    hooks[DIRECTORY_DELIVER_HOOK] = (m: { source: number; batch: Array<{ msg: { t: string; key?: string } }> }) => {
      if (m.source === h && m.batch.some((x) => x.msg.t === "confirm" && x.msg.key === email) && refusals++ === 0) throw new Error("D is unavailable");
    };
    const res = await signUp(h, email);
    expect(res.status).toBe(200);
    const { user } = (await res.json()) as { user: { id: string } };
    // The first delivery is refused: the row stays at the head of the pair, backed off, its alarm re-armed.
    const head = () => sql<{ attempts: number; msg: string }>(h, `SELECT "attempts", "msg" FROM "_ember_auth_queue" WHERE "target" = ?`, d);
    await eventually(async () => expect((await head())[0]?.attempts).toBe(1));
    expect(JSON.parse((await head())[0]!.msg)).toMatchObject({ t: "confirm", kind: "email", key: email, home: h, owner: user.id });
    expect((await entry(email))?.state).toBe(1);
    // Once the run that met the refusal ended, its alarm covers the backed-off head (#372: a read while that run is
    // still in flight finds no alarm, which is what c2's debug read saw).
    expect(await guard.settled(h)).toBeNull();
    // After its backoff (1 s) the alarm re-sends it, and D activates the entry with the owner.
    await eventually(async () => expect(await entry(email)).toMatchObject({ home: h, state: 2, owner: user.id }));
    expect(refusals).toBe(2);
    expect(await head()).toEqual([]);
  });

  it("the directory's RPCs are counted per operation under auth (§12)", async () => {
    await drained();
    const seen: unknown[][] = [];
    Object.defineProperty(hooks, COUNT_HOOK, { value: (...a: unknown[]) => void seen.push(a), configurable: true, writable: true });
    const d = 0;
    const h = 3;
    const email = await emailAt(d);
    expect((await signUp(h, email)).status).toBe(200);
    await eventually(async () => expect((await entry(email))?.state).toBe(2));
    expect(seen).toEqual([["auth", "reserve"], ["auth", "deliver"]]);
  });
});

describe("N = 1: no directory (byte-identical to the flag off)", () => {
  // #217 c5a1/c5a2: nor the org tier's refs, copy, registrations, user meta or their triggers, and no `refAdd`.
  it("refuses the directory's and the org tier's RPCs, arms no alarm and has none of their tables or triggers", async () => {
    const s = uncountedAuthStub<AuthRpc & DurableObjectStub>(bindings, "AUTH_SHARDS_N1", `n1-${rnd()}`);
    const res = await s.handle(
      new Request(`${ORIGIN}/api/auth/sign-up/email`, { method: "POST", headers: { "content-type": "application/json", origin: ORIGIN }, body: JSON.stringify({ email: `${rnd()}@n1.test`, password: "password-123456", name: "S" }) }),
    );
    expect(res.status).toBe(200);
    const state = await runInDurableObject(s, async (i, st) => {
      const a = i as unknown as AuthRpc;
      const refusal = (p: Promise<unknown>) => p.then(() => "answered", (e: unknown) => (e instanceof Error ? e.name : String(e)));
      return {
        refusals: [
          await refusal(a.reserve({ kind: "email", key: "x@n1.test", home: 0, r: "r", owner: null, sentAt: Date.now() })),
          await refusal(a.queryKey({ kind: "email", key: "x@n1.test", r: "r" })),
          await refusal(a.deliver({ source: 1, batch: [] })),
          await refusal(a.refAdd({ userId: "u", o: 1, v: 1 })),
        ],
        alarm: await st.storage.getAlarm(),
        tables: st.storage.sql.exec(`SELECT name FROM sqlite_master WHERE name LIKE '_ember_auth_dir%' OR name LIKE '_ember_auth_queue%' OR name LIKE '_ember_auth_ref%' OR name IN ('_ember_auth_req_grants', '_ember_auth_bindings', '_ember_auth_member_users', '_ember_auth_user_meta', 'sqlite_sequence') OR name LIKE '%__ember_user_cascade'`).toArray(),
      };
    });
    expect(state).toEqual({ refusals: ["AuthNotRoutable", "AuthNotRoutable", "AuthNotRoutable", "AuthNotRoutable"], alarm: null, tables: [] });
  });
});
