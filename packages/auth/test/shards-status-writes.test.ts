/**
 * The status writes nothing (#217 c6a, review A m-6 on #415; contracts.md "Auth shards: the status"): at N = 4, two
 * calls through each entry point leave every shard's SQLite as it was (workerd's own `rowsWritten` over every
 * `sql.exec` of the object, index entries and triggers included, is 0; `sqlite_master` unchanged), call none of the
 * storage's KV or alarm writes (`put`, `delete`, `deleteAll`, `setAlarm`, `deleteAlarm`; re-check B m-B1) and leave
 * its alarm where it was. Two namespaces: `AUTH_SHARDS`, its alarm read with #414's guard (`alarmGuard`: inside the shard, once no alarm
 * run of it is in flight); `AUTH_SHARDS_REFRESH`, Worker refresh on (the live count, the feed's pages, the key status's
 * reads), which the guard's hook does not cover, its alarm read inside the object.
 *
 * The user list (#217 c6b) is held to the same: every page through each entry point, with `partial` and without (D-105),
 * and a search per shard.
 *
 * Its own file (vitest.config.ts `ISOLATED_AUTH`): new shards in both namespaces, no delivery or alarm of another test
 * in flight, and no count kept (5 minutes) by another test's status. Before each window, one call boots the shards (with
 * refresh, a boot's first key read records the claims version once, as at N = 1) and each shard's due alarm is run:
 * nothing of the boot falls in the window, and none of this file's reads decides anything from the alarm.
 */
import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { TierUsers } from "../src/shards/admin.ts";
import { uncountedAuthStub } from "../src/stub.ts";
import type { AuthRpc } from "../src/worker.ts";
import { alarmGuard } from "./alarm-invariant.ts";
import { ORIGIN, rnd } from "./helpers.ts";
import { shardsAuth, shardsLazy, shardsRefreshAuth, shardsRefreshLazy, SHARDS_ALARM_RUN_HOOK } from "./worker.ts";

const bindings = env as unknown as Record<string, unknown>;
const e = env as never;
const stubIn = (binding: string, k: number) => uncountedAuthStub<AuthRpc & DurableObjectStub>(bindings, binding, "auth", { shard: k });
const stub = (k: number) => stubIn("AUTH_SHARDS", k);
const guard = alarmGuard(SHARDS_ALARM_RUN_HOOK, stub);

beforeAll(() => guard.install());
afterAll(() => guard.uninstall());

/** The storage calls that write outside SQL (KV and the alarm; re-check B m-B1): any one of them in the window is a write. */
const WRITES = ["put", "delete", "deleteAll", "setAlarm", "deleteAlarm"] as const;

/**
 * Shard `k`'s storage while `run` runs: every `sql.exec` of the object (its cursors) and every call of {@link WRITES}
 * (named), wrapped inside it and restored after.
 */
async function statementsDuring(binding: string, k: number, run: () => Promise<unknown>) {
  const cursors: Array<{ rowsWritten: number }> = [];
  const calls: string[] = [];
  const restore = await runInDurableObject(stubIn(binding, k), (_i, state) => {
    const storage = state.storage as unknown as Record<string, unknown>;
    const sql = state.storage.sql;
    const exec = sql.exec;
    sql.exec = function (this: SqlStorage, ...a: Parameters<SqlStorage["exec"]>) {
      const c = exec.apply(this, a);
      cursors.push(c);
      return c;
    } as SqlStorage["exec"];
    const kept = WRITES.map((m) => [m, storage[m]] as const);
    for (const [m, f] of kept) {
      storage[m] = function (this: unknown, ...a: unknown[]) {
        calls.push(m);
        return (f as (...x: unknown[]) => unknown).apply(this, a);
      };
    }
    return () =>
      runInDurableObject(stubIn(binding, k), () => {
        sql.exec = exec;
        for (const [m, f] of kept) storage[m] = f;
      });
  });
  try {
    await run();
  } finally {
    await restore();
  }
  return { statements: cursors.length, rowsWritten: cursors.reduce((t, c) => t + c.rowsWritten, 0), calls };
}

const reading = async (state: DurableObjectState) => ({ schema: state.storage.sql.exec(`SELECT type, name, sql FROM sqlite_master ORDER BY name`).toArray(), alarm: await state.storage.getAlarm() });
const look = (k: number) => guard.quiet(k, reading);

describe("EmberAuth.status at N = 4 writes nothing (§9)", () => {
  it("on every shard: no row, no table, the alarm where it was (AUTH_SHARDS, with #414's guard)", async () => {
    await shardsAuth.status(e);
    for (let k = 0; k < 4; k++) await runDurableObjectAlarm(stub(k));
    for (let k = 0; k < 4; k++) expect(await guard.settled(k)).toBeNull();
    for (let k = 0; k < 4; k++) {
      const before = await look(k);
      const w = await statementsDuring("AUTH_SHARDS", k, async () => {
        for (const auth of [shardsAuth, shardsLazy]) for (let i = 0; i < 2; i++) await auth.status(e);
      });
      expect(w.statements, `shard ${k} read its tables`).toBeGreaterThan(0);
      expect(w.rowsWritten, `shard ${k}`).toBe(0);
      expect(w.calls, `shard ${k}`).toEqual([]);
      expect(await look(k)).toEqual(before);
      expect(await guard.settled(k)).toBeNull();
    }
    expect(guard.violations()).toEqual([]);
  });

  it("with Worker refresh on (AUTH_SHARDS_REFRESH: the feed, the live count): no row, no table, the alarm where it was", async () => {
    await shardsRefreshAuth.status(e);
    for (let k = 0; k < 4; k++) await runDurableObjectAlarm(stubIn("AUTH_SHARDS_REFRESH", k));
    for (let k = 0; k < 4; k++) {
      const before = await runInDurableObject(stubIn("AUTH_SHARDS_REFRESH", k), (_i, state) => reading(state));
      const w = await statementsDuring("AUTH_SHARDS_REFRESH", k, async () => {
        for (const auth of [shardsRefreshAuth, shardsRefreshLazy]) for (let i = 0; i < 2; i++) await auth.status(e);
      });
      expect(w.statements, `shard ${k} read its tables`).toBeGreaterThan(0);
      expect(w.rowsWritten, `shard ${k}`).toBe(0);
      expect(w.calls, `shard ${k}`).toEqual([]);
      expect(await runInDurableObject(stubIn("AUTH_SHARDS_REFRESH", k), (_i, state) => reading(state))).toEqual(before);
    }
  });

  it("the user list at N = 4 (#217 c6b, every page through each entry point): no row, no table, no storage write, the alarm where it was", async () => {
    // One user per shard first (a sign-up writes): the window then reads rows, not empty tables.
    for (let k = 0; k < 4; k++) {
      const res = await stub(k).handle(
        new Request(`${ORIGIN}/api/auth/sign-up/email`, { method: "POST", headers: { "content-type": "application/json", origin: ORIGIN, "x-ember-auth-shard": String(k) }, body: JSON.stringify({ email: `${rnd()}@list.test`, password: "password-123456", name: "L" }) }),
      );
      expect(res.status).toBe(200);
    }
    for (let k = 0; k < 4; k++) await runDurableObjectAlarm(stub(k));
    for (let k = 0; k < 4; k++) expect(await guard.settled(k)).toBeNull();
    for (let k = 0; k < 4; k++) {
      const before = await look(k);
      const w = await statementsDuring("AUTH_SHARDS", k, async () => {
        for (const auth of [shardsAuth, shardsLazy]) {
          for (let cursor: string | null = "", i = 0; cursor !== null && i < 10; i++) cursor = ((await auth.admin.users(e, { limit: 1, ...(cursor ? { cursor } : {}), partial: true })) as TierUsers).next;
          await auth.admin.users(e, { q: "list.test", shard: k, partial: true });
          // Without `partial` (D-105): N = 1's offsets over every shard's first rows.
          for (let cursor: number | null = 0, i = 0; cursor !== null && i < 10; i++) cursor = (await auth.admin.users(e, { limit: 1, cursor })).next;
        }
      });
      expect(w.statements, `shard ${k} read its users`).toBeGreaterThan(0);
      expect(w.rowsWritten, `shard ${k}`).toBe(0);
      expect(w.calls, `shard ${k}`).toEqual([]);
      expect(await look(k)).toEqual(before);
      expect(await guard.settled(k)).toBeNull();
    }
    expect(guard.violations()).toEqual([]);
  });
});
