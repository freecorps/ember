/**
 * #299 in workerd: the Auth object moves what Better Auth encrypted under an older auth secret to the newest one on its own
 * alarm (`src/reencrypt.ts`), with one object and on an Auth shard, and its status says what is left. The pass itself:
 * `test/node/secret-generations.test.ts`.
 */
import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { GENERATION_META, SETTLE_MS } from "../src/reencrypt.ts";
import { generationOf, unwrap, wrap } from "../src/refresh/keys.ts";
import type { AuthRpc, DeferredAuthClass } from "../src/worker.ts";
import { auth, ROTATED_SECRET, shardsAuth } from "./worker.ts";

const bindings = env as unknown as Record<string, unknown>;
const secrets = { keys: new Map([[1, ROTATED_SECRET]]), currentVersion: 1, legacySecret: String(bindings.EMBER_AUTH_SECRET) };

type Booted = InstanceType<DeferredAuthClass> & Pick<AuthRpc, "authStatus">;
/** An Auth object over another object's storage, with these secrets besides `EMBER_AUTH_SECRET`; `shard`: shard 1 of 4. */
const boot = async (s: DurableObjectState, shard: boolean, extra: Record<string, string> = {}): Promise<Booted> => {
  const ns = env.AUTH_SHARDS;
  const own = shard ? { AUTH_SHARDS: { idFromName: (n: string) => (n === "auth:1" ? s.id : ns.idFromName(n)), get: (id: DurableObjectId) => ns.get(id) } } : {};
  const o = new ((shard ? shardsAuth : auth).Auth as unknown as DeferredAuthClass)(s, { ...bindings, ...own, ...extra } as never, { deferBoot: true });
  await o.boot();
  return o as Booted;
};

describe.each([["one Auth object", false], ["an Auth shard", true]] as const)("%s", (_name, shard) => {
  it("moves the values a week after the rotation, on its alarm, and says so", async () => {
    await runInDurableObject(env.SQLBOX.get(env.SQLBOX.newUniqueId()), async (_i, s) => {
      const sql = s.storage.sql;
      const before = await boot(s, shard);
      expect((await before.authStatus()).encrypted).toBeUndefined(); // no generation but the first
      const old = await wrap(secrets.legacySecret, "a TOTP secret");
      // The row alone, with no word to the directory: the next boot makes the triggers again.
      for (const t of sql.exec(`SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'user'`).toArray()) sql.exec(`DROP TRIGGER "${t.name}"`);
      sql.exec(`INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt") VALUES ('u', 'U', 'u@x.test', 1, '2026-01-01', '2026-01-01')`);
      sql.exec(`INSERT INTO "twoFactor" ("id", "secret", "backupCodes", "userId") VALUES ('t', ?, ?, 'u')`, old, await wrap(secrets.legacySecret, "[]"));
      const secret = () => String(sql.exec(`SELECT "secret" FROM "twoFactor"`).one().secret);

      const rotated = { EMBER_AUTH_SECRET_R1: ROTATED_SECRET };
      const waiting = await boot(s, shard, rotated);
      const status = (await waiting.authStatus()).encrypted;
      expect(status).toMatchObject({ newest: 1, under: { 0: 2 }, state: "waiting" });
      const alarm = await s.storage.getAlarm();
      expect(alarm).not.toBeNull();
      expect(alarm!).toBeLessThanOrEqual(status!.movesAt!);
      await waiting.alarm!();
      expect(secret()).toBe(old);
      // The alarm that ran was for something else (the outbox's, the directory's): the week's end is still covered.
      expect(await s.storage.getAlarm()).not.toBeNull();

      // A rollback past the first rotation, to a version with `EMBER_AUTH_SECRET` alone: the next one waits a whole week.
      const mark = () => sql.exec(`SELECT json_extract("value", '$.at') AS at FROM "_ember_auth_meta" WHERE "key" = ?`, GENERATION_META).toArray()[0]?.at;
      sql.exec(`UPDATE "_ember_auth_meta" SET "value" = json_set("value", '$.at', 0) WHERE "key" = ?`, GENERATION_META);
      await boot(s, shard);
      expect(mark()).toBeUndefined();
      await boot(s, shard, rotated);
      expect(mark()).toBeGreaterThan(0);

      sql.exec(`UPDATE "_ember_auth_meta" SET "value" = ? WHERE "key" = ?`, JSON.stringify({ gen: 1, at: Date.now() - SETTLE_MS }), GENERATION_META);
      const due = await boot(s, shard, rotated);
      expect(await s.storage.getAlarm()).toBeLessThanOrEqual(Date.now() + 1);
      for (let turn = 0; turn < 10 && (await due.authStatus()).encrypted!.state !== "done"; turn++) {
        await due.alarm!();
        if ((await due.authStatus()).encrypted!.state !== "done") expect(await s.storage.getAlarm()).toBeLessThanOrEqual(Date.now() + 1);
      }
      expect((await due.authStatus()).encrypted).toEqual({ newest: 1, under: {}, state: "done", countedAt: expect.any(Number) });
      expect(generationOf(secret())).toBe(1);
      expect(await unwrap(secrets, secret())).toBe("a TOTP secret");
      await s.storage.deleteAlarm();
    });
  });
});
