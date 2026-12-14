/**
 * #217 c2, review A-2: on an Auth shard wrapped by `authOutbox`, the alarm the outbox's drain asks for survives the
 * uniqueness directory's alarm, which runs after it in the same handler. With `batch + 1` rows queued, the drain
 * delivers a batch and asks for the alarm now; the directory has nothing due before its next audit (24 h). Before
 * the fix it read any alarm at or before now as the running one and moved it to its own next time.
 */
import { env, evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { expect, it, vi } from "vitest";
import { importPlaceKey, place, shardOf, taggedRandom } from "../../src/routing.ts";
import { uncountedAuthStub } from "../../src/stub.ts";
import type { AuthRpc } from "../../src/worker.ts";
import { profilesUntil } from "./helpers.ts";
import { auth, directoryOutboxAlarms, dropConsistentRead, HOOK_ALARM_GATE, HOOK_PLACE_KEY, hookAlarms, hookEvents, SHARD, shardsOutboxAuth, shardsOutboxLazy } from "./worker.ts";

// #217 c5c: both entry points give the runtime profile sync's calls at N > 1 (the generated Worker's is the lazy one),
// and neither at N = 1.
it("emberAuth and emberAuthLazy both carry appSync at N = 2, neither at N = 1", () => {
  expect(auth.appSync).toBeUndefined();
  expect(shardsOutboxAuth.appSync?.shards).toBe(2);
  expect(shardsOutboxLazy.appSync?.shards).toBe(2);
});

/**
 * #217 c5c review A B1: a write another Auth shard routes to the user's home (`Auth.remote`, the router's remote path)
 * runs the profile hook there through `profileSync.written`. Its row is the hook's own, taken from the consistent read
 * (its `uver`): the app gets the new name under the hook's key. At 28ff7010 that path left the read out, and its N = 1
 * row (no `uver`) held every later row to the app shard. Seeded (the app's hook drops the read): the outbox writes
 * nothing and the change arrives only through the journal's recovery (its `:recovered:` key), which the test refuses.
 */
it.each([
  ["the routed write's hook carries the consistent read", false],
  ["seeded: a hook context without the read (the outbox refuses it; only the recovery sends the change)", true],
] as const)("a write routed to the user's home syncs as the hook's row (review A B1): %s", async (_name, seeded) => {
  const ns = env.AUTH_SHARDS_OUTBOX;
  const home = ns.get(ns.idFromName("auth:1"));
  let bucket = 0;
  while (shardOf(taggedRandom(bucket), 2) !== 1) bucket++;
  const id = taggedRandom(bucket);
  // The user, created on its home through the same routed path (an email whose directory shard is the home: no
  // reservation elsewhere), then applied.
  const key = await importPlaceKey(HOOK_PLACE_KEY);
  let email = "";
  do email = `routed-${crypto.randomUUID()}@example.com`;
  while ((await place(key, `email:${email}`)) % 2 !== 1);
  const now = new Date();
  const created = await (home as unknown as AuthRpc).remote({ op: "create", args: { model: "user", data: { id, name: "R", email, emailVerified: false, createdAt: now, updatedAt: now } } });
  expect(created.ok, JSON.stringify(created)).toBe(true);
  await profilesUntil(id, (p) => p.length === 1);
  dropConsistentRead.on = seeded;
  try {
    const answer = await (home as unknown as AuthRpc).remote({ op: "update", args: { model: "user", where: [{ field: "id", value: id }], update: { name: "Remote" } } });
    expect(answer.ok).toBe(true);
    const profiles = await profilesUntil(id, (p) => p.some((r) => r.user.name === "Remote"));
    const key = profiles.find((r) => r.user.name === "Remote")!.key;
    if (seeded) expect(key).toMatch(new RegExp(`^update:${id}:recovered:`));
    else expect(key).toMatch(new RegExp(`^update:${id}:[0-9a-f-]{36}$`));
  } finally {
    dropConsistentRead.on = false;
  }
});

// Each variant's Auth shards deliver to an app shard of their own: two Auth deployments sharing one app shard would
// share its inbox's mark for source 1 (#217 c5c), and the second's rows would be taken as duplicates.
it.each([
  ["emberAuth", "AUTH_SHARDS_OUTBOX", SHARD],
  ["emberAuthLazy (the generated Worker's)", "AUTH_SHARDS_OUTBOX_LAZY", "global:lazy"],
] as const)("the outbox's alarm now is kept by the directory's alarm after it (review A-2): %s", async (_name, binding, target) => {
  const ns = env[binding];
  const stub = ns.get(ns.idFromName("auth:1"));
  // Three rows (batch 2) in one transaction, then the alarm: the first alarm run sees all three. At N = 2 a row carries
  // its `uver` and commit time (#217 c5c) and goes to the app shard's inbox.
  await runInDurableObject(stub, async (_i, state: DurableObjectState) => {
    const now = Date.now();
    state.storage.transactionSync(() => {
      for (let k = 0; k < 3; k++) {
        const user = { id: `a2-${k}`, email: `a2-${k}@example.com`, name: "A2" };
        const key = `create:${user.id}:${k}`;
        state.storage.sql.exec(
          `INSERT INTO _ember_outbox (key, fn, shard, event, args, next_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
          key, "users:sync", target, "create", JSON.stringify({ event: "create", user, key, uver: 1, at: now }), now, now,
        );
      }
    });
    await state.storage.setAlarm(now);
  });
  directoryOutboxAlarms.length = 0;
  await runDurableObjectAlarm(stub);
  await vi.waitFor(() => expect(directoryOutboxAlarms.length).toBeGreaterThan(0), { timeout: 5000 });
  // The first run delivered two rows and left one: the alarm it leaves is the drain's (now), not the directory's.
  const first = directoryOutboxAlarms[0]!;
  expect(first.at).not.toBeNull();
  expect(first.at!).toBeLessThanOrEqual(first.endedAt + 1000);
  await vi.waitFor(async () => expect(await runInDurableObject(stub, (_i, state: DurableObjectState) => state.storage.sql.exec(`SELECT COUNT(*) AS n FROM _ember_outbox`).one().n)).toBe(0), { timeout: 5000 });
});

/**
 * Gitar r4853775695: a profile hook that sets no alarm, run by a user change while the directory's alarm awaits D's
 * check, must not cost the directory its re-arm at the end of the handler. A guard: in workerd `getAlarm()` answers
 * null as a handler starts (measured), so the running alarm's record is null and the hook's old write to it changed
 * nothing; this passes with or without the fix, which makes the record the alarm's alone.
 */
it("a user change while the directory's alarm awaits keeps its re-arm, when the hook sets no alarm", async () => {
  const stub = (k: number) => uncountedAuthStub<AuthRpc & DurableObjectStub>(env as unknown as Record<string, unknown>, "AUTH_SHARDS_HOOK", "auth", { shard: k });
  const key = await importPlaceKey(HOOK_PLACE_KEY);
  let email = "";
  do email = `hook-${crypto.randomUUID()}@example.com`;
  while ((await place(key, `email:${email}`)) % 2 !== 0);
  // A timed-out pending entry at shard 0 whose home is shard 1: D's check asks shard 1, which the gate holds.
  let release!: () => void;
  const gate = { started: false, wait: new Promise<void>((r) => (release = r)) };
  (globalThis as unknown as Record<symbol, unknown>)[HOOK_ALARM_GATE] = gate;
  try {
    hookAlarms.length = 0;
    hookEvents.length = 0;
    await runInDurableObject(stub(0), async (_i, state: DurableObjectState) => {
      state.storage.sql.exec(`INSERT INTO "_ember_auth_dir" ("kind", "key", "home", "owner", "state", "req", "disputed", "at") VALUES ('email', 'held@example.com', 1, NULL, 1, 'rgate', 0, ?)`, Date.now() - 60_000);
      await state.storage.setAlarm(Date.now());
    });
    // Workerd fires the alarm on its own.
    await vi.waitFor(() => expect(gate.started).toBe(true), { timeout: 5000 });
    // A sign-up on shard 0 (its email's directory shard: no reserve) while the alarm waits: the hook runs.
    const res = await stub(0).handle(
      new Request("http://localhost/api/auth/sign-up/email", {
        method: "POST",
        headers: { "content-type": "application/json", origin: "http://localhost", "x-ember-auth-shard": "0" },
        body: JSON.stringify({ email, password: "password-123456", name: "Hook" }),
      }),
    );
    expect(res.status).toBe(200);
    expect(hookEvents).toEqual(["create"]);
    release();
    await vi.waitFor(() => expect(hookAlarms.length).toBeGreaterThan(0), { timeout: 5000 });
    // The entry was answered (free), and the directory armed its next time (the daily audit). Inside the handler
    // `getAlarm()` still names the running alarm (past) unless something set another: that one workerd clears on return.
    expect(await runInDurableObject(stub(0), (_i, state: DurableObjectState) => state.storage.sql.exec(`SELECT 1 FROM "_ember_auth_dir" WHERE "key" = 'held@example.com'`).toArray())).toEqual([]);
    // The handler the hook ran in (workerd may run another one around it).
    const left = hookAlarms.find((a) => a.hooked)!;
    expect(left, JSON.stringify(hookAlarms)).toBeDefined();
    expect(left.at, "the alarm the handler leaves is a re-arm, not the running one").not.toBeNull();
    expect(left.at!).toBeGreaterThan(left.endedAt + 3_600_000);
  } finally {
    release();
    delete (globalThis as unknown as Record<symbol, unknown>)[HOOK_ALARM_GATE];
  }
});

/**
 * #217 c6d, m-4 on #420: on an Auth shard that serves nothing (`AuthShardsChanged`: here, a boot record from another N),
 * the runtime's `authOutbox` wrap refuses its own calls and its alarm runs nothing; the status answers why. Nothing in
 * the shard's storage changes.
 */
it("a shard that serves nothing: the outbox wrap's calls are refused, its alarm runs nothing, its status says why; its boot writes no table and arms no alarm (review B m-B1)", async () => {
  const ns = env.AUTH_SHARDS_OUTBOX;
  const stub = ns.get(ns.idFromName("auth:1"));
  await (stub as unknown as AuthRpc).authStatus();
  const meta = (r: string) => runInDurableObject(stub, (_i, state) => void state.storage.sql.exec(`INSERT OR REPLACE INTO "_ember_auth_meta" ("key", "value") VALUES ('shards', ?)`, r));
  const own = await runInDurableObject(stub, (_i, state) => String(state.storage.sql.exec(`SELECT "value" FROM "_ember_auth_meta" WHERE "key" = 'shards'`).one().value));
  const contents = () =>
    runInDurableObject(stub, (_i, state) => {
      const sql = state.storage.sql;
      const tables = sql.exec(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '_cf_%' AND name NOT LIKE 'sqlite_%' ORDER BY name`).toArray().map((r) => String(r.name));
      return Object.fromEntries(tables.map((t) => [t, sql.exec(`SELECT * FROM "${t.replaceAll('"', '""')}"`).toArray()]));
    });
  await meta(JSON.stringify({ ...JSON.parse(own), n: 4 }));
  // The wrap's own tables and the alarm gone before the restart: the refused boot must not bring them back.
  await runInDurableObject(stub, async (_i, state) => {
    for (const r of state.storage.sql.exec(`SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE '_ember_outbox%'`).toArray()) state.storage.sql.exec(`DROP TABLE "${String(r.name)}"`);
    await state.storage.deleteAlarm();
  });
  await evictDurableObject(stub);
  try {
    const booted = await runInDurableObject(stub, async (_i, state) => ({
      outbox: state.storage.sql.exec(`SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE '_ember_outbox%'`).toArray(),
      alarm: await state.storage.getAlarm(),
    }));
    expect(booted).toEqual({ outbox: [], alarm: null });
    const before = await contents();
    const why = "this Auth DO first booted as shard 1 of 4, and is now shard 1 of 2 (ember.shards cannot change on an environment; see #332)";
    const wrapped = stub as unknown as { outbox(): Promise<unknown>; replicaStatus(): Promise<unknown>; appSyncRow(id: string): Promise<unknown>; appSyncTargets(id: string): Promise<unknown>; authStatus(): Promise<{ shardsChanged?: string }> };
    for (const call of [() => wrapped.outbox(), () => wrapped.replicaStatus(), () => wrapped.appSyncRow("u"), () => wrapped.appSyncTargets("u")]) {
      let error: Error | null = null;
      try {
        await call();
      } catch (e) {
        error = e as Error;
      }
      expect(error?.message).toBe(`AuthShardsChanged: ${why}`);
    }
    await runInDurableObject(stub, (instance) => (instance as unknown as { alarm(): Promise<void> }).alarm());
    expect((await wrapped.authStatus()).shardsChanged).toBe(why);
    expect(await contents()).toEqual(before);
  } finally {
    await meta(own);
    await evictDurableObject(stub);
  }
});
