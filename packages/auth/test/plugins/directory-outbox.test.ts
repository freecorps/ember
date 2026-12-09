/**
 * #217 c2, review A-2: on an Auth shard wrapped by `authOutbox`, the alarm the outbox's drain asks for survives the
 * uniqueness directory's alarm, which runs after it in the same handler. With `batch + 1` rows queued, the drain
 * delivers a batch and asks for the alarm now; the directory has nothing due before its next audit (24 h). Before
 * the fix it read any alarm at or before now as the running one and moved it to its own next time.
 */
import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { expect, it, vi } from "vitest";
import { directoryOutboxAlarms, SHARD } from "./worker.ts";

it.each([
  ["emberAuth", "AUTH_SHARDS_OUTBOX"],
  ["emberAuthLazy (the generated Worker's)", "AUTH_SHARDS_OUTBOX_LAZY"],
] as const)("the outbox's alarm now is kept by the directory's alarm after it (review A-2): %s", async (_name, binding) => {
  const ns = env[binding];
  const stub = ns.get(ns.idFromName("auth:1"));
  // Three rows (batch 2) in one transaction, then the alarm: the first alarm run sees all three.
  await runInDurableObject(stub, async (_i, state: DurableObjectState) => {
    const now = Date.now();
    state.storage.transactionSync(() => {
      for (let k = 0; k < 3; k++) {
        const user = { id: `a2-${k}`, email: `a2-${k}@example.com`, name: "A2" };
        const key = `create:${user.id}:${k}`;
        state.storage.sql.exec(
          `INSERT INTO _ember_outbox (key, fn, shard, event, args, next_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`,
          key, "users:sync", SHARD, "create", JSON.stringify({ event: "create", user, key }), now, now,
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
