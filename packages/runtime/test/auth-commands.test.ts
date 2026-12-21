// The Shard alarm's sender of Auth commands (#235, docs/design/auth-commands.md §4.3) over a stand-in for the Auth DO:
// what one call carries, what a pair costs to look up, and what an Auth DO that hangs or a pair that fails holds up.
// The real Auth DO is on the other side in packages/auth/test/plugins/commands.test.ts.
import { env, runInDurableObject } from "cloudflare:test";
import { mutation, v, type MutationCtx } from "@freecorps/ember-server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AUTH_COMMANDS_BATCH_BYTES, AUTH_COMMANDS_STUCK_MS, cmdBatch, cmdNextAt, cmdPairs, cmdStuck, type AuthCommandAnswer, type AuthCommandSend } from "../src/auth-commands.ts";
import { setEmberConfig, type EmberConfig } from "../src/config.ts";
import type { Shard } from "../src/shard.ts";
import { api } from "./helpers.ts";
import { config } from "./worker.ts";

type Driver = { rowsRead: number; exec(sql: string, ...p: unknown[]): { rows: Record<string, unknown>[] } };
const driverOf = (i: Shard) => (i as unknown as { driver: Driver }).driver;
const shardOf = (shard: string) => env.SHARD.get(env.SHARD.idFromName(shard)) as unknown as DurableObjectStub<Shard>;
const inShard = <T>(shard: string, fn: (d: Driver, i: Shard, s: DurableObjectState) => T) => runInDurableObject(shardOf(shard), (i: Shard, s) => fn(driverOf(i), i, s));
let n = 0;
const newShard = () => `cmds:${Date.now()}-${n++}`;

const issue = mutation({
  args: { n: v.number(), pad: v.optional(v.number()) },
  handler: (ctx: MutationCtx, a: { n: number; pad?: number }) => {
    for (let i = 0; i < a.n; i++) ctx.authCommands.user.update([{ field: "id", value: `u${i}` }], { name: "x".repeat(a.pad ?? 1) });
  },
});
type Apply = (target: number, batch: AuthCommandSend[]) => Promise<AuthCommandAnswer[]>;
const ok: Apply = async (_t, batch) => batch.map((c) => ({ id: c.id, ok: true as const }));
/** The test app with `cmds:issue`, its commands answered by `apply`. */
function withAuth(apply: Apply, authCommands: EmberConfig["authCommands"] = {}): void {
  setEmberConfig({ ...config, functions: { ...(config.functions as Record<string, unknown>), cmds: { issue } }, auth: { ...config.auth!, commands: { apply: (_env, target, _source, batch) => apply(target, batch) } }, authCommands: { backoffBaseMs: 20, backoffMaxMs: 100, ...authCommands } });
}
const run = async (shard: string, args: { n: number; pad?: number }) => expect((await api("mutation", { fn: "cmds:issue", args, shard })).body).toMatchObject({ ok: true });
const pending = (shard: string) => inShard(shard, (d) => Number(d.exec(`SELECT COUNT(*) AS n FROM "_ember_auth_commands"`).rows[0]!.n));

afterEach(() => {
  setEmberConfig(config);
  vi.restoreAllMocks();
});

describe("a call's size", () => {
  it("a batch is cut by its bytes as by its count, and every command arrives in order", async () => {
    const calls: AuthCommandSend[][] = [];
    withAuth((t, batch) => (calls.push(batch), ok(t, batch)));
    const shard = newShard();
    await run(shard, { n: 40, pad: 60_000 });
    await expect.poll(() => pending(shard), { timeout: 5000 }).toBe(0);
    expect(calls.flat().map((c) => c.where)).toEqual(Array.from({ length: 40 }, (_, i) => [{ field: "id", value: `u${i}` }]));
    expect(calls.length).toBeGreaterThan(2);
    for (const c of calls) expect(c.reduce((s, x) => s + JSON.stringify(x.where).length + JSON.stringify(x.data).length, 0)).toBeLessThanOrEqual(AUTH_COMMANDS_BATCH_BYTES);
  });

  it("a row over the cap still goes, alone; the bytes are UTF-8's", async () => {
    withAuth(() => new Promise(() => {}), { timeoutMs: 60_000 });
    const shard = newShard();
    await run(shard, { n: 3 });
    const sizes = await inShard(shard, (d) => {
      d.exec(`UPDATE "_ember_auth_commands" SET "data" = '{"name":"' || replace(hex(zeroblob(50)), '0', 'é') || '"}'`);
      return [1, 220, 2 * 260, 10_000].map((max) => cmdBatch(d as never, 0, 32, max).length);
    });
    expect(sizes).toEqual([1, 1, 2, 3]);
  });
});

it("a pair's head is looked up, never scanned: the reads do not grow with the commands waiting", async () => {
  withAuth(() => new Promise(() => {}), { timeoutMs: 60_000 });
  const shard = newShard();
  await run(shard, { n: 1 });
  const got = await inShard(shard, (d) => {
    const copy = (target: number, rows: number) =>
      d.exec(
        `WITH RECURSIVE k(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM k WHERE i < ?) INSERT INTO "_ember_auth_commands" ("id", "target", "model", "op", "where", "data", "created_at", "next_at") SELECT ? || i, ?, 'user', 'update', '[]', '{}', 1, ? + i FROM k`,
        rows, `t${target}-`, target, target * 1000,
      );
    copy(3, 5000);
    copy(7, 5000);
    // A row with no Auth shard yet (§15 row 2) belongs to no pair.
    d.exec(`UPDATE "_ember_auth_commands" SET "target" = NULL WHERE "id" = 't7-1'`);
    d.exec(`INSERT INTO "_ember_auth_cmd_pairs" ("target", "attempts", "next_at") VALUES (3, 1, 9000)`);
    const at = d.rowsRead;
    const pairs = cmdPairs(d as never);
    const read = d.rowsRead - at;
    const next = cmdNextAt(d as never);
    d.exec(`DELETE FROM "_ember_auth_commands"`);
    return { pairs, read, next, empty: cmdPairs(d as never) };
  });
  expect(got.pairs.map((p) => [p.target, p.dueAt > 1e12 ? "now" : p.dueAt, p.head.slice(0, 4)])).toEqual([[0, "now", expect.any(String)], [3, 9000, "t3-1"], [7, 7002, "t7-2"]]);
  expect(got.next).toBe(7002);
  expect(got.empty).toEqual([]);
  expect(got.read).toBeLessThan(60);
});

it("an Auth DO that does not answer delays none of the alarm's other work", async () => {
  let release = () => {};
  const calls: number[] = [];
  withAuth(async (t, batch) => {
    calls.push(batch.length);
    await new Promise<void>((r) => (release = r));
    return ok(t, batch);
  }, { timeoutMs: 5000 });
  const shard = newShard();
  await run(shard, { n: 0 });
  // Maintenance is due in the very turn that sends the command.
  await inShard(shard, (d) => void d.exec("INSERT INTO _ember_rt_meta(k, v) VALUES ('next_maint', '1') ON CONFLICT (k) DO UPDATE SET v = '1'"));
  await run(shard, { n: 1 });
  await expect.poll(() => calls, { timeout: 3000 }).toEqual([1]);
  await expect.poll(() => inShard(shard, (d) => Number(d.exec("SELECT v FROM _ember_rt_meta WHERE k = 'next_maint'").rows[0]?.v ?? 0) > 1), { timeout: 2000 }).toBe(true);
  expect(await pending(shard)).toBe(1);
  await inShard(shard, () => release());
  await expect.poll(() => pending(shard), { timeout: 3000 }).toBe(0);
  expect(calls).toEqual([1]);
});

it("a pair whose answer cannot be recorded backs off, and another pair's stuck warning still comes", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  withAuth((t, batch) => (t === 0 ? ok(t, batch) : Promise.reject(new Error("synthetic: Auth shard 1 is down"))));
  const shard = newShard();
  await run(shard, { n: 0 });
  await inShard(shard, (_d, i) => {
    // Recording shard 0's answer throws (a full database, say): its rows stay.
    const o = i as unknown as { cmdFail?: boolean; sendAuthCommands(t: number): Promise<void> };
    const send = o.sendAuthCommands.bind(i);
    o.cmdFail = true;
    o.sendAuthCommands = async (t) => {
      if (t === 0 && o.cmdFail) throw new Error("synthetic: the answer could not be recorded");
      return send(t);
    };
  });
  await run(shard, { n: 2 });
  await inShard(shard, (d) => {
    d.exec(`UPDATE "_ember_auth_commands" SET "target" = 1 WHERE "seq" = 2`);
    d.exec(`INSERT INTO "_ember_auth_cmd_pairs" ("target", "attempts", "next_at", "failing_since", "error") VALUES (1, 1, 0, ?, 'x')`, Date.now() - AUTH_COMMANDS_STUCK_MS - 1000);
  });
  await expect.poll(() => warn.mock.calls.flat().join("\n"), { timeout: 4000 }).toContain("stuckAuthCommands: the commands to Auth shard 1");
  await expect.poll(() => inShard(shard, (d) => Number(d.exec(`SELECT "attempts" AS n FROM "_ember_auth_cmd_pairs" WHERE "target" = 0`).rows[0]?.n ?? 0)), { timeout: 3000 }).toBeGreaterThan(0);
  expect(error.mock.calls.flat().join("\n")).toContain("could not be sent or recorded");
  expect(await inShard(shard, (d) => cmdStuck(d as never, Date.now()).map((s) => s.target))).toEqual([1]);
  await inShard(shard, (_d, i) => void ((i as unknown as { cmdFail?: boolean }).cmdFail = false));
  await expect.poll(() => inShard(shard, (d) => d.exec(`SELECT "target" FROM "_ember_auth_commands"`).rows.map((r) => Number(r.target))), { timeout: 4000 }).toEqual([1]);
});
