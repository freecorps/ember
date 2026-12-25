// The Shard alarm's sender of Auth commands (#235, docs/design/auth-commands.md §4.3) over a stand-in for the Auth DO:
// what one call carries, what a pair costs to look up, and what an Auth DO that hangs or a pair that fails holds up.
// The real Auth DO is on the other side in packages/auth/test/plugins/commands.test.ts.
import { env, runInDurableObject } from "cloudflare:test";
import { authIdBucket, internalMutation, mutation, v, type MutationCtx } from "@freecorps/ember-server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AUTH_COMMANDS_BATCH_BYTES, AUTH_COMMANDS_STUCK_MS, CMD_KEYS_PAIR, cmdBatch, cmdNextAt, cmdPairs, cmdStuck, type AuthCommandAnswer, type AuthCommandSend } from "../src/auth-commands.ts";
import { setEmberConfig, type EmberConfig } from "../src/config.ts";
import type { Shard } from "../src/shard.ts";
import { api, turns } from "./helpers.ts";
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
/** Commands by a directory key (`email`) or an id, one per entry, in one mutation. */
const byKey = mutation({
  args: { users: v.array(v.string()) },
  handler: (ctx: MutationCtx, { users }) => users.map((u: string) => ctx.authCommands.user.update([{ field: u.includes("@") ? "email" : "id", value: u }], { name: "x" }).id),
});
/** One command per id, and a job due soon, in one mutation. */
const ticks: number[] = [];
const tick = internalMutation({ args: {}, handler: () => void ticks.push(Date.now()) });
const withJob = mutation({
  args: { users: v.array(v.string()), jobInMs: v.number() },
  handler: (ctx: MutationCtx, { users, jobInMs }) => {
    for (const u of users) ctx.authCommands.user.update([{ field: "id", value: u }], { name: "x" });
    ctx.scheduler.runAfter(jobInMs, "cmds:tick");
  },
});
/** A user, and a member naming it in an organization of the next Auth shard (of 4), in one mutation. */
const join = mutation({
  args: {},
  handler: (ctx: MutationCtx) => {
    const user = ctx.authCommands.user.create({ name: "x" });
    const home = authIdBucket(user.rowId) % 4;
    const org = `e00${(home + 1) % 4}${"0".repeat(29)}`;
    return { user: user.id, userId: user.rowId, home, member: ctx.authCommands.member.create({ organizationId: org, userId: user.rowId, role: "member" }).id };
  },
});
type Apply = (target: number, batch: AuthCommandSend[]) => Promise<AuthCommandAnswer[]>;
const ok: Apply = async (_t, batch) => batch.map((c) => ({ id: c.id, ok: true as const }));
/** The test app with `cmds:issue`, its commands answered by `apply`. */
function withAuth(apply: Apply, authCommands: EmberConfig["authCommands"] = {}, more: Partial<NonNullable<NonNullable<EmberConfig["auth"]>["commands"]>> = {}): void {
  setEmberConfig({ ...config, functions: { ...(config.functions as Record<string, unknown>), cmds: { issue, byKey, tick, withJob, join } }, auth: { ...config.auth!, commands: { ...more, apply: (_env, target, _source, batch) => apply(target, batch) } }, authCommands: { backoffBaseMs: 20, backoffMaxMs: 100, ...authCommands } });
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
    d.exec(`INSERT INTO "_ember_auth_cmd_pairs" ("target", "attempts", "next_at") VALUES (3, 1, 9000)`);
    const at = d.rowsRead;
    const pairs = cmdPairs(d as never);
    const read = d.rowsRead - at;
    const next = cmdNextAt(d as never);
    d.exec(`DELETE FROM "_ember_auth_commands"`);
    return { pairs, read, next, empty: cmdPairs(d as never) };
  });
  expect(got.pairs.map((p) => [p.target, p.dueAt > 1e12 ? "now" : p.dueAt, p.head.slice(0, 4)])).toEqual([[0, "now", expect.any(String)], [3, 9000, "t3-1"], [7, 7001, "t7-1"]]);
  expect(got.next).toBe(7001);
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

/** N > 1 (§4.2–§4.3): D(key) resolved by the alarm, and the row that follows its key between pairs. */
describe("commands by a directory key at N > 1", () => {
  const N = 4;
  const BID = "12345678901234567890123456789012";
  const tagged = (bucket: number) => `e${bucket.toString(36).padStart(3, "0")}${"0".repeat(29)}`;
  type Row = Record<string, unknown>;
  const rowsOf = (shard: string) => inShard(shard, (d) => d.exec(`SELECT * FROM "_ember_auth_commands" ORDER BY "seq"`).rows as Row[]);
  const issueByKey = async (shard: string, users: string[]) => {
    const { body } = await api("mutation", { fn: "cmds:byKey", args: { users }, shard });
    expect(body).toMatchObject({ ok: true });
    return (body as unknown as { value: string[] }).value;
  };
  /** Every key's directory shard is 1. */
  const sharded = (apply: Apply, o: { resolve?: (kind: string, key: string) => Promise<number>; sender?: EmberConfig["authCommands"] } = {}) =>
    withAuth(apply, o.sender, { shards: N, resolve: (_env, kind, key) => (o.resolve ?? (async () => 1))(kind, key) });
  const status = (shard: string) => inShard(shard, (_d, i) => (i as unknown as { status(): Promise<{ authCommands?: { stuckAuthCommands: { target: number; error: string }[] } }> }).status());

  it("resolves D(key) before it sends anything: the pair's order is the mutation's", async () => {
    const calls: [number, string[]][] = [];
    const resolved: string[] = [];
    sharded(async (t, batch) => (calls.push([t, batch.map((c) => c.id)]), ok(t, batch)), {
      resolve: async (kind, key) => {
        await new Promise((r) => setTimeout(r, 50));
        resolved.push(`${kind}:${key}`);
        return 1;
      },
    });
    const shard = newShard();
    // The keyed commands are first and third in shard 1's pair; the fourth is another pair's.
    const ids = await issueByKey(shard, ["A@example.test", tagged(1), "b@example.test", tagged(2)]);
    await expect.poll(() => pending(shard), { timeout: 5000 }).toBe(0);
    expect(resolved).toEqual(["email:a@example.test", "email:b@example.test"]);
    expect(calls.sort(([a], [b]) => a - b)).toEqual([[1, ids.slice(0, 3)], [2, ids.slice(3)]]);
  });

  it("a command written while a key is being resolved waits for its own key: nothing overtakes it", async () => {
    const sent: string[] = [];
    let second: string[] = [];
    const shard = newShard();
    sharded(async (t, batch) => (sent.push(...batch.map((c) => c.id)), ok(t, batch)), {
      resolve: async (_kind, key) => {
        if (key === "first@example.test") second = await issueByKey(shard, ["second@example.test", tagged(1)]);
        return 1;
      },
    });
    const first = await issueByKey(shard, ["first@example.test"]);
    await expect.poll(() => pending(shard), { timeout: 5000 }).toBe(0);
    expect(sent).toEqual([...first, ...second]);
  });

  it("a command written just after the last key was resolved, before the batches are read, is resolved first", async () => {
    const sent: string[] = [];
    sharded(async (t, batch) => (sent.push(...batch.map((c) => c.id)), ok(t, batch)));
    const shard = newShard();
    await inShard(shard, (d) => {
      const exec = d.exec.bind(d);
      let seen = false;
      d.exec = (sql, ...p) => {
        const r = exec(sql, ...p);
        // The alarm's last look for such rows, after it resolved one: it finds none, and goes on to the pairs.
        if (!sql.startsWith(`SELECT "seq", "key_kind", "key"`)) return r;
        if (r.rows.length) seen = true;
        else if (seen) {
          d.exec = exec;
          queueMicrotask(() => {
            for (const [id, target, key] of [["late-keyed", null, "late@example.test"], ["late-tagged", 1, null]] as const) {
              exec(`INSERT INTO "_ember_auth_commands" ("id", "target", "key_kind", "key", "model", "op", "where", "data", "created_at", "attempts", "next_at") VALUES (?, ?, ?, ?, 'user', 'update', '[]', '{}', ?, 0, 0)`, id, target, key && "email", key, Date.now());
            }
          });
        }
        return r;
      };
    });
    const [first] = await issueByKey(shard, ["first@example.test"]);
    await expect.poll(() => sent.length, { timeout: 5000 }).toBe(3);
    expect(sent).toEqual([first, "late-keyed", "late-tagged"]);
  });

  it("two Auth shards that hang hold the alarm for one timeout, not one each: the next job runs after it", async () => {
    const TIMEOUT = 1500;
    const calls: [number, number][] = [];
    ticks.length = 0;
    const clock = turns();
    sharded(async (t, batch) => (calls.push([t, clock.n]), t === 3 ? ok(t, batch) : new Promise(() => {})), { sender: { timeoutMs: TIMEOUT, backoffBaseMs: 60_000, backoffMaxMs: 60_000 } });
    const shard = newShard();
    const { body } = await api("mutation", { fn: "cmds:withJob", args: { users: [tagged(1), tagged(2), tagged(3)], jobInMs: 300 }, shard });
    expect(body).toMatchObject({ ok: true });
    await expect.poll(() => ticks.length, { timeout: 10_000 }).toBe(1);
    clock.stop();
    expect(calls.map(([t]) => t).sort()).toEqual([1, 2, 3]);
    const start = Math.min(...calls.map(([, at]) => at));
    // Side by side: the last call started before the first could time out, and one timeout later the job ran.
    // One timeout is 30 turns, and two are 60.
    expect(Math.max(...calls.map(([, at]) => at)) - start).toBeLessThan(TIMEOUT / 2 / 50);
    expect(clock.n - start).toBeLessThan((1.5 * TIMEOUT) / 50);
    // Both failed calls are their own pair's, each backed off; the answered pair is empty.
    const pairs = await inShard(shard, (d) => d.exec(`SELECT "target", "attempts" FROM "_ember_auth_cmd_pairs" WHERE "attempts" > 0 ORDER BY "target"`).rows);
    expect(pairs).toEqual([{ target: 1, attempts: 1 }, { target: 2, attempts: 1 }]);
    expect(await pending(shard)).toBe(2);
  });

  it("a key that cannot be resolved: nothing is sent, the wait backs off and is reported; it goes on once it can", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    let down = true;
    const sent: string[] = [];
    sharded(async (t, batch) => (sent.push(...batch.map((c) => c.id)), ok(t, batch)), { resolve: async () => (down ? Promise.reject(new Error("synthetic: no K_place")) : 1) });
    const shard = newShard();
    const ids = await issueByKey(shard, ["a@example.test", tagged(1)]);
    const attempts = () => inShard(shard, (d) => Number(d.exec(`SELECT "attempts" AS n FROM "_ember_auth_cmd_pairs" WHERE "target" = ?`, CMD_KEYS_PAIR).rows[0]?.n ?? 0));
    await expect.poll(attempts, { timeout: 5000 }).toBeGreaterThan(2);
    expect(sent).toEqual([]);
    await inShard(shard, (d) => d.exec(`UPDATE "_ember_auth_cmd_pairs" SET "failing_since" = 1`));
    expect((await status(shard)).authCommands!.stuckAuthCommands).toMatchObject([{ target: CMD_KEYS_PAIR, head: ids[0], error: "synthetic: no K_place" }]);
    down = false;
    await expect.poll(() => pending(shard), { timeout: 5000 }).toBe(0);
    expect(sent).toEqual(ids);
    expect(await attempts()).toBe(0);
  });

  it("a redirect moves the row behind the holder's rows with its bid; a notHeld back to D, one attempt more; the bid is text", async () => {
    let hold = true;
    const calls: [number, AuthCommandSend[]][] = [];
    const shard = newShard();
    sharded(async (t, batch) => {
      if (t === 2 && hold) throw new Error("synthetic: shard 2 is down");
      calls.push([t, batch]);
      return batch.map((c): AuthCommandAnswer => {
        if (!c.key) return { id: c.id, ok: true };
        if (t === 2) return { id: c.id, notHeld: c.bid! };
        return c.notHeld === undefined ? { id: c.id, redirect: { holder: 2, bid: BID } } : { id: c.id, ok: true };
      });
    });
    const [keyed, tagged2, after] = await issueByKey(shard, ["a@example.test", tagged(2), tagged(1)]);
    await expect.poll(async () => (await rowsOf(shard)).map((r) => r.id), { timeout: 5000 }).toEqual([tagged2, keyed]);
    const [, moved] = await rowsOf(shard);
    // No attempt, no new issuance time; 32 digits read back as written, not as a REAL.
    expect(moved).toMatchObject({ target: 2, bid: BID, not_held: null, attempts: 0, key_kind: "email", key: "a@example.test", retry_since: null });
    const created = moved!.created_at;
    // The redirect did not stop its batch.
    expect(calls).toEqual([[1, [expect.objectContaining({ id: keyed }), expect.objectContaining({ id: after })]]]);
    calls.length = 0;
    hold = false;
    await expect.poll(() => pending(shard), { timeout: 5000 }).toBe(0);
    const key = { kind: "email", key: "a@example.test" };
    expect(calls).toEqual([
      [2, [expect.objectContaining({ id: tagged2 }), expect.objectContaining({ id: keyed, key, bid: BID, createdAt: created })]],
      [1, [expect.objectContaining({ id: keyed, key, notHeld: BID, createdAt: created })]],
    ]);
    expect(calls[1]![1][0]).not.toHaveProperty("bid");
    expect(calls[0]![1][1]).not.toHaveProperty("notHeld");
  });

  it("the backoff is the command's: it grows across the pairs it goes through, and holds the head there", async () => {
    const at: number[] = [];
    sharded(async (t, batch) => batch.map((c): AuthCommandAnswer => {
      if (t === 2) return { id: c.id, notHeld: c.bid! };
      at.push(Date.now());
      return at.length > 4 ? { id: c.id, ok: true } : { id: c.id, redirect: { holder: 2, bid: BID.slice(0, -1) + at.length } };
    }), { sender: { backoffBaseMs: 40, backoffMaxMs: 10_000 } });
    const shard = newShard();
    await issueByKey(shard, ["a@example.test"]);
    await expect.poll(() => pending(shard), { timeout: 8000 }).toBe(0);
    const waits = at.slice(1).map((t, i) => t - at[i]!);
    for (const [i, w] of waits.entries()) expect(w, `hop ${i + 1} of ${JSON.stringify(waits)}`).toBeGreaterThanOrEqual(40 * 2 ** i);
  });

  it("the wait for a user no home knows starts at that answer, once this shard's own create of the user is answered (§4.2)", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    let member: "busy" | "unknown" | "ok" = "busy";
    let create: "down" | "failed" = "down";
    let userId = "";
    const sent: AuthCommandSend[] = [];
    sharded(async (_t, batch) => batch.map((c): AuthCommandAnswer => {
      if (c.model === "user") {
        if (create === "down") throw new Error("synthetic: the user's home is down");
        return { id: c.id, ok: false, error: { code: "USER_ALREADY_EXISTS", message: "x" } };
      }
      sent.push(c);
      return member === "ok" ? { id: c.id, ok: true } : { id: c.id, retry: member, ...(member === "unknown" ? { unknownUser: userId } : {}) };
    }));
    const shard = newShard();
    const tries = async (k: number) => expect.poll(() => sent.length, { timeout: 5000 }).toBeGreaterThan(k);
    const since = async () => (await rowsOf(shard)).find((r) => r.model === "member")!.retry_since;
    const { body } = await api("mutation", { fn: "cmds:join", args: {}, shard });
    expect(body).toMatchObject({ ok: true });
    userId = (body as unknown as { value: { userId: string } }).value.userId;
    // The home is down for O too: any number of failed tries start no wait.
    await tries(3);
    expect(await since()).toBeNull();
    // It is back, and does not know the user: the create is still waiting here.
    member = "unknown";
    await tries(sent.length + 3);
    expect(await since()).toBeNull();
    // The create is answered, and made no user: the wait starts at the next such answer.
    create = "failed";
    await expect.poll(async () => (await rowsOf(shard)).length, { timeout: 5000 }).toBe(1);
    const answered = Date.now();
    await expect.poll(since, { timeout: 5000 }).not.toBeNull();
    const start = Number(await since());
    expect(Math.abs(start - answered)).toBeLessThan(3000);
    // It goes on from there through other failures, and every later try carries it.
    member = "busy";
    await tries(sent.length + 2);
    member = "unknown";
    await tries(sent.length + 2);
    expect(await since()).toBe(start);
    expect(sent.at(-1)!.retrySince).toBe(start);
    expect(sent[0]).not.toHaveProperty("retrySince");
    member = "ok";
    await expect.poll(() => pending(shard), { timeout: 5000 }).toBe(0);
  });

  it("an answer that moves a row nowhere valid is refused whole: the rows go again", async () => {
    const bad: ((c: AuthCommandSend) => AuthCommandAnswer)[] = [
      (c) => ({ id: c.id, redirect: { holder: 1, bid: BID } }), // D itself
      (c) => ({ id: c.id, redirect: { holder: N, bid: BID } }),
      (c) => ({ id: c.id, redirect: { holder: 2, bid: 12 as never } }),
      (c) => ({ id: c.id, notHeld: BID }), // no bid was sent
    ];
    const attempts: unknown[] = [];
    const shard = newShard();
    sharded(async (_t, batch) => {
      const f = bad[attempts.length];
      attempts.push(await rowsOf(shard));
      return batch.map((c) => (f ? f(c) : { id: c.id, ok: true as const }));
    });
    await issueByKey(shard, ["a@example.test"]);
    await expect.poll(() => pending(shard), { timeout: 5000 }).toBe(0);
    expect(attempts).toHaveLength(bad.length + 1);
    for (const rows of attempts) expect(rows).toEqual(attempts[0]);
  });

  it("the app shard crashes around a redirect: sent to D again, or on to the holder, one result", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const crash = (shard: string) => runInDurableObject(shardOf(shard), (_i, s) => s.abort("test: the app shard crashes")).catch(() => {});
    for (const boundary of ["the redirect's answer lost", "recorded, before the send to the holder"]) {
      let crashed = false;
      const calls: [number, string | undefined][] = [];
      let there = false;
      sharded(async (t, batch) => {
        const c = batch[0]!;
        calls.push([t, c.bid]);
        if (!crashed && t === (boundary.startsWith("recorded") ? 2 : 1)) {
          there = true;
          return new Promise(() => {});
        }
        return t === 2 ? ok(t, batch) : [{ id: c.id, redirect: { holder: 2, bid: BID } }];
      }, { sender: { timeoutMs: 60_000 } });
      const shard = newShard();
      const [id] = await issueByKey(shard, ["a@example.test"]);
      await expect.poll(() => there, { timeout: 5000 }).toBe(true);
      crashed = true;
      await crash(shard);
      expect((await rowsOf(shard)).map((r) => [r.id, r.target, r.bid]), boundary).toEqual([[id, boundary.startsWith("recorded") ? 2 : 1, boundary.startsWith("recorded") ? BID : null]]);
      await expect.poll(() => pending(shard), { timeout: 5000 }).toBe(0);
      expect(calls, boundary).toEqual(boundary.startsWith("recorded") ? [[1, undefined], [2, BID], [2, BID]] : [[1, undefined], [1, undefined], [2, BID]]);
    }
  });
});

it("a shard that holds another shard's name sends nothing: Auth takes a command's tenant from it (#235 §7.1)", async () => {
  const sources: string[] = [];
  let down = true;
  setEmberConfig({
    ...config,
    functions: { ...(config.functions as Record<string, unknown>), cmds: { issue } },
    auth: { ...config.auth!, commands: { apply: async (_env, target, source, batch) => {
      if (down) throw new Error("synthetic: down");
      sources.push(source);
      return ok(target, batch);
    } } },
    authCommands: { backoffBaseMs: 20, backoffMaxMs: 40 },
  });
  const shard = newShard();
  await run(shard, { n: 1 });
  const failure = () => inShard(shard, (d) => JSON.stringify(d.exec(`SELECT * FROM "_ember_auth_cmd_pairs"`).rows));
  await expect.poll(failure, { timeout: 5000 }).toContain("synthetic: down");
  // Its name is what callers told it. Told another's, it keeps the command and says why.
  const hold = (name: string) => inShard(shard, (_d, i) => void ((i as unknown as { shardName: string }).shardName = name));
  await hold("org:other");
  down = false;
  await expect.poll(failure, { timeout: 5000 }).toContain("this shard is not org:other");
  expect([sources, await pending(shard)]).toEqual([[], 1]);
  await hold(shard);
  await expect.poll(() => pending(shard), { timeout: 5000 }).toBe(0);
  expect(sources).toEqual([shard]);
});
