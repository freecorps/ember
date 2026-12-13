/**
 * The status writes nothing (#217 c6a, review A m-6 on #415; contracts.md "Auth shards: the status"): at N = 4, two
 * calls through each entry point leave every shard's SQLite as it was (workerd's own `rowsWritten` over every
 * `sql.exec` of the object, index entries and triggers included, is 0; `sqlite_master` unchanged) and its alarm where it
 * was, read with #414's guard (`alarmGuard`: inside the shard, once no alarm run of it is in flight).
 *
 * Its own file (vitest.config.ts `ISOLATED_AUTH`): new shards, no delivery or alarm of another test in flight. Before
 * the window, one call boots the shards and each shard's due alarm is run (the guard checks the invariant as it ends):
 * nothing of the boot falls in the window, and none of this file's reads decides anything from the alarm.
 */
import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { uncountedAuthStub } from "../src/stub.ts";
import type { AuthRpc } from "../src/worker.ts";
import { alarmGuard } from "./alarm-invariant.ts";
import { shardsAuth, shardsLazy, SHARDS_ALARM_RUN_HOOK } from "./worker.ts";

const bindings = env as unknown as Record<string, unknown>;
const e = env as never;
const stub = (k: number) => uncountedAuthStub<AuthRpc & DurableObjectStub>(bindings, "AUTH_SHARDS", "auth", { shard: k });
const guard = alarmGuard(SHARDS_ALARM_RUN_HOOK, stub);

beforeAll(() => guard.install());
afterAll(() => guard.uninstall());

/** Shard `k`'s statements while `run` runs: every `sql.exec` of the object, wrapped inside it and restored after. */
async function statementsDuring(k: number, run: () => Promise<unknown>) {
  const cursors: Array<{ rowsWritten: number }> = [];
  const restore = await runInDurableObject(stub(k), (_i, state) => {
    const sql = state.storage.sql;
    const exec = sql.exec;
    sql.exec = function (this: SqlStorage, ...a: Parameters<SqlStorage["exec"]>) {
      const c = exec.apply(this, a);
      cursors.push(c);
      return c;
    } as SqlStorage["exec"];
    return () => runInDurableObject(stub(k), () => void (sql.exec = exec));
  });
  try {
    await run();
  } finally {
    await restore();
  }
  return { statements: cursors.length, rowsWritten: cursors.reduce((t, c) => t + c.rowsWritten, 0) };
}

const look = (k: number) => guard.quiet(k, async (state) => ({ schema: state.storage.sql.exec(`SELECT type, name, sql FROM sqlite_master ORDER BY name`).toArray(), alarm: await state.storage.getAlarm() }));

describe("EmberAuth.status at N = 4 writes nothing (§9)", () => {
  it("on every shard: no row, no table, the alarm where it was", async () => {
    await shardsAuth.status(e);
    for (let k = 0; k < 4; k++) await runDurableObjectAlarm(stub(k));
    for (let k = 0; k < 4; k++) expect(await guard.settled(k)).toBeNull();
    for (let k = 0; k < 4; k++) {
      const before = await look(k);
      const w = await statementsDuring(k, async () => {
        for (const auth of [shardsAuth, shardsLazy]) for (let i = 0; i < 2; i++) await auth.status(e);
      });
      expect(w.statements, `shard ${k} read its tables`).toBeGreaterThan(0);
      expect(w.rowsWritten, `shard ${k}`).toBe(0);
      expect(await look(k)).toEqual(before);
      expect(await guard.settled(k)).toBeNull();
    }
    expect(guard.violations()).toEqual([]);
  });
});
