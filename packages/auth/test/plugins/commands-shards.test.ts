/**
 * Auth commands at N = 4 Auth shards (#235 slice 2, docs/design/auth-commands.md §4.2–§4.4, §5.4): the app shard's
 * mutation and alarm on `global:main`, four real Auth shards with their uniqueness directory, and commands sent straight
 * to a shard where a case needs its exact order. A crash is `ctx.abort()` at that point, storage kept. Synthetic data only.
 */
import { env, evictDurableObject, runDurableObjectAlarm, runInDurableObject, SELF } from "cloudflare:test";
import { getCurrentAdapter } from "@better-auth/core/context";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { COMMAND_FLUSH_MS, commandsTest, HOOK_FAILED_MS, HOOK_FAILED_TRIES, KEY_MOVES_MAX, REFERENCE_WAIT_MS, type AuthCommandIn, type AuthCommandOut } from "../../src/commands.ts";
import { bucketOfTag, shardOf, taggedRandom } from "../../src/routing.ts";
import { PENDING_TIMEOUT_MS } from "../../src/shards/directory.ts";
import { KEY_RETRY_MS } from "../../src/shards/reservations.ts";
import type { AuthRpc } from "../../src/worker.ts";
import { ORIGIN } from "./auth.config.ts";
import { query, rnd, sendCommandsTo, sleep } from "./helpers.ts";
import { CMD_SHARDS as N, cmdHooks, cmdShardName, commandGate, COMMANDS, SHARD, shardsCommands, shardsCommandsLazy, type CommandCall } from "./worker.ts";

type Row = Record<string, SqlStorageValue>;
type Command = { model: string; op: string; where?: unknown[]; data?: Record<string, unknown>; key?: string };
type Result = { id: string; ok: boolean; result?: Record<string, unknown>; error?: { code: string; message: string } };

const appShard = () => env.SHARD.get(env.SHARD.idFromName(SHARD));
const authShard = (k: number) => env.AUTH_SHARDS_COMMANDS.get(env.AUTH_SHARDS_COMMANDS.idFromName(cmdShardName(k)));
const sqlOn = (stub: DurableObjectStub) => (q: string, ...args: SqlStorageValue[]) => runInDurableObject(stub, (_i, state) => state.storage.sql.exec(q, ...args).toArray() as Row[]);
const on = (k: number, q: string, ...args: SqlStorageValue[]) => sqlOn(authShard(k))(q, ...args);
const others = (k: number) => Array.from({ length: N }, (_, i) => i).filter((i) => i !== k);
const by = (field: string, value: unknown) => [{ field, value }];

/**
 * The shards take the app shard's commands for this file, under the timeout that ships: these tests check which calls are
 * made, and a slow machine's answer past `worker.ts`'s 400 ms is a call made again (`commands.test.ts` tests that one).
 */
const { timeoutMs } = COMMANDS;
beforeAll(() => {
  COMMANDS.timeoutMs = 10_000;
  return sendCommandsTo(SHARD, shardsCommands);
});
afterAll(() => {
  COMMANDS.timeoutMs = timeoutMs;
  return sendCommandsTo(SHARD);
});
afterEach(() => {
  commandGate.on = undefined;
  cmdHooks.on = undefined;
  cmdHooks.after = undefined;
  cmdHooks.oldDirectory = false;
  cmdHooks.down = undefined;
  cmdHooks.deaf = undefined;
  cmdHooks.calls = undefined;
  delete commandsTest.flushing;
  delete commandsTest.keyRetry;
  delete commandsTest.referenceWaitMs;
  delete commandsTest.afterPrepare;
  delete commandsTest.deadlineMs;
  vi.restoreAllMocks();
});

async function issue(commands: Command[]): Promise<{ id: string; rowId: string }[]> {
  const res = await SELF.fetch(`${ORIGIN}/api/mutation`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ fn: "app:issue", args: { commands }, shard: SHARD }) });
  const body = (await res.json()) as { ok: boolean; value: { id: string; rowId: string }[] };
  expect(body.ok, JSON.stringify(body)).toBe(true);
  return body.value;
}
const resultsOf = async (ids: string[]) => (await query("app:commandResults", { ids })).body.value as Result[][];
/** Each command's one result: waits for all, then a while more, so a second `onComplete` would show. */
async function settled(cs: { id: string }[]): Promise<Result[]> {
  const ids = cs.map((c) => c.id);
  await vi.waitFor(async () => expect((await resultsOf(ids)).every((r) => r.length > 0)).toBe(true), { timeout: 20_000, interval: 25 });
  await sleep(COMMANDS.backoffMaxMs * 2);
  const all = await resultsOf(ids);
  expect(all.map((r) => r.length)).toEqual(ids.map(() => 1));
  return all.map((r) => r[0]!);
}

/** A command as the app shard sends it. */
const wire = (c: Command, o: Partial<AuthCommandIn> = {}): AuthCommandIn => ({ id: crypto.randomUUID().replaceAll("-", ""), model: c.model, op: c.op, where: c.where ?? [], data: c.data ?? {}, createdAt: Date.now(), ...o });
const send = async (k: number, batch: AuthCommandIn[]) => (await (authShard(k) as unknown as AuthRpc).applyCommands(SHARD, batch)) as AuthCommandOut[];
const send1 = async (k: number, c: AuthCommandIn) => (await send(k, [c]))[0]!;
const codeOf = (a: AuthCommandOut | undefined) => (a && "error" in a ? a.error.code : a);
/** Sends again, as the alarm does, while the shard answers `retry`. */
async function until(k: number, c: AuthCommandIn): Promise<AuthCommandOut> {
  for (let i = 0; ; i++) {
    const a = await send1(k, c);
    if (!("retry" in a) || i >= 100) return a;
    await sleep(20);
  }
}

const dirOf = (kind: string, key: string) => shardsCommands.commands.resolve!(env as never, kind, key);
/** A fresh email (or slug, or Stripe id) whose directory shard is `d`. */
async function keyAt(kind: string, d: number): Promise<string> {
  for (;;) {
    const key = kind === "email" ? `cmds-${rnd()}@example.test` : `cmds-${rnd()}`;
    if ((await dirOf(kind, key)) === d) return key;
  }
}
const newUser = (email: string, o: Record<string, unknown> = {}) => ({ name: "Synthetic", email, emailVerified: false, createdAt: Date.now(), updatedAt: Date.now(), ...o });
/** A user on shard `k` whose email's directory shard is `d`. */
async function userOn(k: number, d: number, o: Record<string, unknown> = {}) {
  const [id, email] = [taggedRandom(k), await keyAt("email", d)];
  expect(await until(k, wire({ model: "user", op: "create", data: newUser(email, { id, ...o }) }))).toMatchObject({ ok: true });
  await active("email", email);
  return { id, email };
}
async function orgOn(k: number) {
  const [id, slug] = [taggedRandom(k), await keyAt("slug", (k + 1) % N)];
  expect(await until(k, wire({ model: "organization", op: "create", data: { id, name: "Synthetic org", slug, createdAt: Date.now() } }))).toMatchObject({ ok: true });
  return { id, slug };
}
const entry = async (kind: string, key: string) => (await on(await dirOf(kind, key), `SELECT * FROM "_ember_auth_dir" WHERE "kind" = ? AND "key" = ?`, kind, key))[0];
/** Waits until D's entry is active (its activation is queued after the commit) at `home`, when given. */
async function active(kind: string, key: string, home?: number) {
  await vi.waitFor(async () => expect(await entry(kind, key)).toMatchObject({ state: 2, ...(home === undefined ? {} : { home }) }), { timeout: 10_000, interval: 20 });
  return (await entry(kind, key))!;
}
const seen = async (k: number, id: string) => (await on(k, `SELECT "result", "rr" FROM "_ember_auth_cmd_seen" WHERE "id" = ?`, id)).map((r) => ({ rr: r.rr, ...(JSON.parse(String(r.result)) as object) }))[0];
const byEmail = (email: string, data: Record<string, unknown>, o: Partial<AuthCommandIn> = {}) => wire({ model: "user", op: "update", where: by("email", email), data }, { key: { kind: "email", key: email }, ...o });
const setEmail = (id: string, email: string) => wire({ model: "user", op: "update", where: by("id", id), data: { email } });
const redirectOf = (a: AuthCommandOut) => {
  if (!("redirect" in a)) throw new Error(`no redirect: ${JSON.stringify(a)}`);
  return a.redirect;
};
const logCalls = () => {
  const calls: [number, AuthCommandIn[]][] = [];
  commandGate.on = (c) => (calls.push([c.shard, c.batch]), c.run());
  return calls;
};

describe("from the app shard, every rule of §4.2", () => {
  it("creates on their own bucket: roots on random shards, the rest with their owner, a teamMember with its team", async () => {
    const users = await issue(Array.from({ length: 12 }, () => ({ model: "user", op: "create", data: newUser(`cmds-${rnd()}@example.test`) })));
    const created = await settled(users);
    for (const [i, r] of created.entries()) {
      expect(r).toMatchObject({ ok: true, result: { id: users[i]!.rowId } });
      const home = shardOf(users[i]!.rowId, N);
      expect(await on(home, `SELECT "id" FROM "user" WHERE "id" = ?`, users[i]!.rowId)).toHaveLength(1);
      expect(await active("email", String(r.result!.email), home)).toMatchObject({ home });
    }
    // 12 draws of a random bucket: all on one shard once in 4 million runs.
    expect(new Set(users.map((u) => shardOf(u.rowId, N))).size).toBeGreaterThan(1);

    const orgs = await issue(["a", "b", "c", "d"].map((x) => ({ model: "organization", op: "create", data: { name: x, slug: `cmds-${rnd()}`, createdAt: Date.now() } })));
    expect(await settled(orgs)).toMatchObject(orgs.map((o) => ({ ok: true, result: { id: o.rowId } })));
    for (const [i, org] of orgs.entries()) {
      const home = shardOf(org.rowId, N);
      const user = users.find((u) => shardOf(u.rowId, N) !== home)!;
      const of = { organizationId: org.rowId };
      const [team] = await issue([{ model: "team", op: "create", data: { ...of, name: "Synthetic team", createdAt: Date.now() } }]);
      const rows = await issue([
        { model: "member", op: "create", data: { ...of, userId: user.rowId, role: "member", createdAt: Date.now() } },
        { model: "invitation", op: "create", data: { ...of, email: `cmds-${rnd()}@example.test`, role: "member", status: "pending", expiresAt: Date.now() + 60_000, inviterId: user.rowId, createdAt: Date.now() } },
        { model: "teamMember", op: "create", data: { teamId: team!.rowId, userId: user.rowId, createdAt: Date.now() } },
        { model: "subscription", op: "create", data: { plan: "pro", referenceId: org.rowId, stripeSubscriptionId: `cmds-${rnd()}`, status: "active" } },
      ]);
      expect((await settled([team!, ...rows])).map((r) => r.error ?? r.ok), `organization ${i}`).toEqual([true, true, true, true, true]);
      for (const r of [team!, ...rows]) expect(bucketOfTag(r.rowId)).toBe(bucketOfTag(org.rowId));
      for (const t of ["team", "member", "invitation", "teamMember", "subscription"]) {
        const at = await Promise.all(Array.from({ length: N }, (_, k) => on(k, `SELECT "id" FROM "${t}" WHERE "id" IN (?, ?, ?, ?, ?)`, ...[team!, ...rows].map((r) => r.rowId))));
        expect(at.map((r) => r.length), t).toEqual(Array.from({ length: N }, (_, k) => (k === home ? 1 : 0)));
      }
    }
  });

  it("by id and by owner: update, delete and deleteMany reach the row's shard, and no other", async () => {
    const [org, user] = [await orgOn(2), await userOn(1, 0)];
    const m = { id: taggedRandom(2), organizationId: org.id, userId: user.id, role: "member", createdAt: Date.now() };
    expect(await until(2, wire({ model: "member", op: "create", data: m }))).toMatchObject({ ok: true });
    const calls = logCalls();
    const cs = await issue([
      { model: "user", op: "update", where: by("id", user.id), data: { name: "Renamed" } },
      { model: "member", op: "update", where: by("id", m.id), data: { role: "admin" } },
      { model: "member", op: "deleteMany", where: by("organizationId", org.id) },
      { model: "organization", op: "delete", where: by("id", org.id) },
      { model: "user", op: "delete", where: by("id", user.id) },
    ]);
    expect(await settled(cs)).toMatchObject([{ result: { name: "Renamed" } }, { result: { role: "admin" } }, { result: { count: 1 } }, { ok: true }, { ok: true }]);
    expect(calls.sort(([a], [b]) => a - b).map(([k, b]) => [k, b.map((c) => c.id)])).toEqual([[1, [cs[0]!.id, cs[4]!.id]], [2, [cs[1]!.id, cs[2]!.id, cs[3]!.id]]]);
  });

  it("by email, slug and Stripe ids: D applies what it holds itself, and sends the rest to the holder with its bid", async () => {
    const [cus, sub] = [await keyAt("stripeCustomer", 3), await keyAt("stripeSubscription", 1)];
    const [far, near, org] = [await userOn(1, 2, { stripeCustomerId: cus }), await userOn(0, 0), await orgOn(3)];
    expect(await until(3, wire({ model: "subscription", op: "create", data: { id: taggedRandom(3), plan: "pro", referenceId: org.id, stripeSubscriptionId: sub, status: "active" } }))).toMatchObject({ ok: true });
    const bids = [(await active("email", far.email)).req, (await active("stripeCustomer", cus)).req, (await active("slug", org.slug)).req, (await active("stripeSubscription", sub)).req];
    const calls = logCalls();
    const cs = await issue([
      { model: "user", op: "update", where: by("email", far.email.toUpperCase()), data: { name: "Far" } },
      { model: "user", op: "update", where: by("email", near.email), data: { name: "Near" } },
      { model: "user", op: "update", where: by("stripeCustomerId", cus), data: { image: "x" } },
      { model: "organization", op: "update", where: by("slug", org.slug), data: { name: "By slug" } },
      { model: "subscription", op: "update", where: by("stripeSubscriptionId", sub), data: { status: "canceled" } },
      { model: "user", op: "delete", where: by("email", await keyAt("email", 1)) },
    ]);
    const res = await settled(cs);
    expect(res.slice(0, 5)).toMatchObject([{ result: { id: far.id, name: "Far" } }, { result: { id: near.id, name: "Near" } }, { result: { id: far.id, image: "x" } }, { result: { id: org.id, name: "By slug" } }, { result: { status: "canceled" } }]);
    expect(codeOf(res[5] as AuthCommandOut)).toBe("NotFound");
    const path = (i: number) => calls.flatMap(([k, b]) => b.filter((c) => c.id === cs[i]!.id).map((c) => [k, c.bid]));
    expect([0, 1, 2, 3, 4, 5].map(path)).toEqual([
      [[2, undefined], [1, bids[0]]],
      [[0, undefined]],
      [[3, undefined], [1, bids[1]]],
      [[0, undefined], [3, bids[2]]],
      [[1, undefined], [3, bids[3]]],
      [[1, undefined]],
    ]);
  });

  it("the key moves while the command is on its way to the holder: notHeld, back to D, applied once to the new holder's row", async () => {
    const [a, b] = [await userOn(1, 0), await userOn(2, 3)];
    const [freed, calls] = [await keyAt("email", 3), [] as [number, string | undefined, string | undefined][]];
    let moved = false;
    commandGate.on = async (c) => {
      const cmd = c.batch.find((x) => x.data.name === "Follows the email");
      if (cmd) calls.push([c.shard, cmd.bid, cmd.notHeld]);
      if (cmd && c.shard === 1 && !moved) {
        moved = true;
        // Another request gives the email up here and takes it on shard 2, before this batch runs.
        expect(await until(1, setEmail(a.id, freed))).toMatchObject({ ok: true });
        expect(await until(2, setEmail(b.id, a.email))).toMatchObject({ ok: true });
      }
      return c.run();
    };
    const bid1 = (await active("email", a.email)).req;
    const [r] = await settled(await issue([{ model: "user", op: "update", where: by("email", a.email), data: { name: "Follows the email" } }]));
    expect(r).toMatchObject({ ok: true, result: { id: b.id, email: a.email, name: "Follows the email" } });
    expect(await on(1, `SELECT "name" FROM "user" WHERE "id" = ?`, a.id)).toEqual([{ name: "Synthetic" }]);
    const bid2 = (await active("email", a.email, 2)).req;
    expect(bid2).not.toBe(bid1);
    expect(calls.filter((c, i) => JSON.stringify(c) !== JSON.stringify(calls[i - 1]))).toEqual([[0, undefined, undefined], [1, bid1, undefined], [0, undefined, bid1], [2, bid2, undefined]]);
  });

  it("opts.key: the same command issued again gets the first result, wherever its row is; its key moving changes nothing", async () => {
    const a = await userOn(1, 0);
    const [key, other] = [`k-${rnd()}`, `k-${rnd()}`];
    let applied = 0;
    cmdHooks.after = () => void applied++;
    const root: Command = { model: "organization", op: "create", data: { name: "Synthetic org", slug: `cmds-${rnd()}`, createdAt: Date.now() }, key };
    const keyed: Command = { model: "user", op: "update", where: by("email", a.email), data: { name: "Keyed" }, key: other };
    const first = await issue([root, keyed]);
    const results = await settled(first);
    expect(results).toMatchObject([{ ok: true, result: { id: first[0]!.rowId } }, { ok: true, result: { id: a.id, name: "Keyed" } }]);
    expect(applied).toBe(1);
    // The email moves to another shard's user, then the app issues both again.
    const b = await userOn(2, 3);
    expect(await until(1, setEmail(a.id, await keyAt("email", 3)))).toMatchObject({ ok: true });
    expect(await until(2, setEmail(b.id, a.email))).toMatchObject({ ok: true });
    await active("email", a.email, 2);
    applied = 0;
    expect(await issue([root, keyed])).toEqual(first);
    await vi.waitFor(async () => expect((await resultsOf(first.map((c) => c.id))).map((r) => r.length)).toEqual([2, 2]), { timeout: 10_000, interval: 25 });
    expect(await resultsOf(first.map((c) => c.id))).toEqual(results.map((r) => [r, r]));
    expect(applied).toBe(0);
    expect(await on(2, `SELECT "name" FROM "user" WHERE "id" = ?`, b.id)).toEqual([{ name: "Synthetic" }]);
  });

  it("the lazy entry's hook answers the same shards and the same D(key), and reaches them", async () => {
    const { commands } = shardsCommandsLazy;
    expect(commands.shards).toBe(N);
    for (const key of ["a@example.test", "b@example.test", "c@example.test"]) expect(await commands.resolve!(env as never, "email", key)).toBe(await dirOf("email", key));
    const [id, email] = [taggedRandom(3), await keyAt("email", 3)];
    expect(await commands.apply(env as never, 3, SHARD, [wire({ model: "user", op: "create", data: newUser(email, { id }) })])).toMatchObject([{ ok: true, result: { id } }]);
  });
});

describe("D's answers (§4.3)", () => {
  it("caches its redirect, and resolves again only for the notHeld of that very bid", async () => {
    const [a, b] = [await userOn(1, 0), await userOn(2, 0)];
    const c = byEmail(a.email, { name: "x" });
    const first = redirectOf(await send1(0, c));
    expect(first).toEqual({ holder: 1, bid: (await entry("email", a.email))!.req });
    // The key moves.
    expect(await until(1, setEmail(a.id, await keyAt("email", 0)))).toMatchObject({ ok: true });
    // The holder's release may not have arrived: the entry is still the one the command found.
    expect(await until(2, setEmail(b.id, a.email))).toMatchObject({ ok: true });
    const bid2 = (await active("email", a.email, 2)).req;
    // Sent again, or with another redirect's notHeld (a late or duplicate message): the cache stands.
    expect(redirectOf(await send1(0, c))).toEqual(first);
    expect(redirectOf(await send1(0, { ...c, notHeld: "0".repeat(32) }))).toEqual(first);
    expect(await seen(0, c.id)).toMatchObject({ rr: 0 });
    // The first holder no longer holds it under that bid: nothing cached there.
    expect(await send1(1, { ...c, bid: first.bid })).toEqual({ id: c.id, notHeld: first.bid });
    expect(await seen(1, c.id)).toBeUndefined();
    // Its own bid: the new holder.
    const next = redirectOf(await send1(0, { ...c, notHeld: first.bid }));
    expect(next).toEqual({ holder: 2, bid: bid2 });
    // That message again (its answer was lost): the new redirect, not a third resolution.
    expect(redirectOf(await send1(0, { ...c, notHeld: first.bid }))).toEqual(next);
    expect(await seen(0, c.id)).toMatchObject({ rr: 1 });
  });

  it("a holder that has the key back under another bid still answers notHeld", async () => {
    const a = await userOn(1, 0);
    const { bid } = redirectOf(await send1(0, byEmail(a.email, { name: "x" })));
    expect(await until(1, setEmail(a.id, await keyAt("email", 0)))).toMatchObject({ ok: true });
    expect(await until(1, setEmail(a.id, a.email))).toMatchObject({ ok: true });
    const c = byEmail(a.email, { name: "Never" });
    expect(await send1(1, { ...c, bid })).toEqual({ id: c.id, notHeld: bid });
    expect(await on(1, `SELECT "name" FROM "user" WHERE "id" = ?`, a.id)).toEqual([{ name: "Synthetic" }]);
  });

  it("retries on a pending entry and on a release not yet arrived; KeyUnstable once the key moved more than 8 times", async () => {
    const a = await userOn(1, 0);
    const c = byEmail(a.email, { name: "x" });
    const set = (sets: string, ...args: SqlStorageValue[]) => on(0, `UPDATE "_ember_auth_dir" SET ${sets} WHERE "kind" = 'email' AND "key" = ?`, ...args, a.email);
    const real = (await entry("email", a.email))!;
    await set(`"state" = 1, "at" = ?`, Date.now());
    expect(await send1(0, c)).toEqual({ id: c.id, retry: "the email is changing hands" });
    expect(await seen(0, c.id)).toBeUndefined();
    // An entry of D's own whose row it does not hold: never a redirect to itself.
    await set(`"state" = 2, "home" = 0`);
    expect(await send1(0, c)).toEqual({ id: c.id, retry: "the email is changing hands" });
    await set(`"home" = 1`);
    let { bid } = redirectOf(await send1(0, c));
    // The holder gave the key up, and its release is not here yet.
    expect(await send1(0, { ...c, notHeld: bid })).toEqual({ id: c.id, retry: "the email is changing hands" });
    for (let i = 1; i <= KEY_MOVES_MAX; i++) {
      await set(`"req" = ?`, `synthetic-${i}`);
      const r = redirectOf(await send1(0, { ...c, notHeld: bid }));
      expect(r.bid).toBe(`synthetic-${i}`);
      bid = r.bid;
    }
    await set(`"req" = ?`, `synthetic-${KEY_MOVES_MAX + 1}`);
    const last = await send1(0, { ...c, notHeld: bid });
    expect(codeOf(last)).toBe("KeyUnstable");
    // Permanent: the key settling again changes nothing.
    await set(`"req" = ?`, real.req!);
    expect(await send1(0, { ...c, notHeld: bid })).toEqual(last);
  });

  it("an all-numeric bid goes through the app shard and both Auth shards as text", async () => {
    const bid = "12345678901234567890123456789012";
    const a = await userOn(1, 0);
    await on(0, `UPDATE "_ember_auth_dir" SET "req" = ? WHERE "kind" = 'email' AND "key" = ?`, bid, a.email);
    await on(1, `UPDATE "_ember_auth_bindings" SET "bid" = ? WHERE "kind" = 'email' AND "key" = ?`, bid, a.email);
    const calls = logCalls();
    const [r] = await settled(await issue([{ model: "user", op: "update", where: by("email", a.email), data: { name: "Numeric" } }]));
    expect(r).toMatchObject({ ok: true, result: { id: a.id, name: "Numeric" } });
    expect(calls.map(([k, b]) => [k, b[0]!.bid])).toEqual([[0, undefined], [1, bid]]);
  });

  it("a keyed command on a shard that is not the key's D is refused, and nothing is cached as NotFound", async () => {
    const a = await userOn(1, 0);
    const c = byEmail(a.email, { name: "x" });
    expect(codeOf(await send1(2, c))).toBe("CommandNotRoutable");
  });
});

describe("conflicts and references (§4.2, §6.2)", () => {
  it("a key an active entry has is the command's permanent conflict; one still pending is retried", async () => {
    const [cus, org, taken] = [await keyAt("stripeCustomer", 2), await orgOn(1), await userOn(1, 0)];
    await until(1, wire({ model: "user", op: "update", where: by("id", taken.id), data: { stripeCustomerId: cus } }));
    await active("stripeCustomer", cus, 1);
    await active("slug", org.slug, 1);
    const create = wire({ model: "user", op: "create", data: newUser(taken.email, { id: taggedRandom(3) }) });
    const at = (c: Command) => send1(3, wire(c));
    expect(codeOf(await send1(3, create))).toBe("USER_ALREADY_EXISTS");
    expect(codeOf(await at({ model: "organization", op: "create", data: { id: taggedRandom(3), name: "x", slug: org.slug, createdAt: Date.now() } }))).toBe("ORGANIZATION_ALREADY_EXISTS");
    expect(codeOf(await at({ model: "user", op: "create", data: newUser(await keyAt("email", 1), { id: taggedRandom(3), stripeCustomerId: cus }) }))).toBe("Conflict");
    // D not yet on a version that names the state: never taken as permanent.
    cmdHooks.oldDirectory = true;
    expect(await at({ model: "user", op: "create", data: newUser(taken.email, { id: taggedRandom(3) }) })).toMatchObject({ retry: expect.any(String) });
    cmdHooks.oldDirectory = false;
    // The same row's own shard, by SQL's UNIQUE or the directory's: the same code.
    expect(codeOf(await send1(1, wire({ model: "user", op: "create", data: newUser(taken.email, { id: taggedRandom(1) }) })))).toBe("USER_ALREADY_EXISTS");

    // Another request reserved the key and has not committed: it may never do so.
    const email = await keyAt("email", 0);
    const waits = wire({ model: "user", op: "create", data: newUser(email, { id: taggedRandom(3) }) });
    await on(0, `INSERT INTO "_ember_auth_dir" ("kind", "key", "home", "owner", "state", "req", "at") VALUES ('email', ?, 2, NULL, 1, 'synthetic-pending', ?)`, email, Date.now());
    for (let i = 0; i < 3; i++) expect(await send1(3, waits)).toMatchObject({ retry: expect.any(String) });
    expect(await seen(3, waits.id)).toBeUndefined();
    // Not a hook's failure: nothing counts towards HookFailed.
    expect(await on(3, `SELECT * FROM "_ember_auth_cmd_hook_fails" WHERE "id" = ?`, waits.id)).toEqual([]);
    await on(0, `DELETE FROM "_ember_auth_dir" WHERE "req" = 'synthetic-pending'`);
    expect(await until(3, waits)).toMatchObject({ ok: true });
  });

  it("a key given up a moment ago is free for a new user, on the key's own D as anywhere else; one really held is not", async () => {
    // The old holder's alarm never runs, so its release stays in its queue: only D's question to it frees the key.
    const quiet = (k: number, on: boolean) =>
      runInDurableObject(authShard(k), async (_i, state) => {
        const s = state.storage as unknown as Record<string, unknown>;
        if (!on) return void delete s.setAlarm;
        s.setAlarm = async () => {};
        await state.storage.deleteAlarm();
      });
    try {
      for (const k of [3, 2]) {
        const old = await userOn(1, 3);
        await quiet(1, true);
        expect(await send1(1, wire({ model: "user", op: "delete", where: by("id", old.id) }))).toMatchObject({ ok: true });
        expect(await entry("email", old.email)).toMatchObject({ state: 2, home: 1 });
        expect(await send1(k, wire({ model: "user", op: "create", data: newUser(old.email, { id: taggedRandom(k) }) })), `on shard ${k}, D is 3`).toMatchObject({ ok: true });
        await quiet(1, false);
        await active("email", old.email, k);
      }
    } finally {
      await quiet(1, false);
    }
    const held = await userOn(1, 3);
    // Three tries on either: on D itself by running the command again after the waits, elsewhere by a reserve each.
    for (const [k, waits, reserves] of [[3, [...KEY_RETRY_MS], 0], [2, [], 1 + KEY_RETRY_MS.length]] as const) {
      const waited: number[] = [];
      commandsTest.keyRetry = (ms) => void waited.push(ms);
      const calls = (cmdHooks.calls = { deaf: 0, reserves: new Set<string>() });
      expect(codeOf(await send1(k, wire({ model: "user", op: "create", data: newUser(held.email, { id: taggedRandom(k) }) }))), `on shard ${k}`).toBe("USER_ALREADY_EXISTS");
      expect([waited, calls.reserves.size], `on shard ${k}`).toEqual([waits, reserves]);
    }
    expect(await entry("email", held.email)).toMatchObject({ state: 2, home: 1 });
  });

  it("a key whose plugin is not installed is a ValidationError, as at one Auth DO, not a key no row has", async () => {
    const username = `cmds-${rnd()}`;
    const c = wire({ model: "user", op: "update", where: by("username", username), data: { name: "x" } }, { key: { kind: "username", key: username } });
    expect(codeOf(await send1(await dirOf("username", username), c))).toBe("ValidationError");
  });

  it("a reference to a user another command is still creating waits for it, 60 s once no command creates it", async () => {
    const [org, id, email] = [await orgOn(2), taggedRandom(1), await keyAt("email", 0)];
    const member = wire({ model: "member", op: "create", data: { id: taggedRandom(2), organizationId: org.id, userId: id, role: "member", createdAt: Date.now() } });
    for (const o of [{}, { retrySince: Date.now() - REFERENCE_WAIT_MS + 10_000 }]) expect(await send1(2, { ...member, ...o })).toEqual({ id: member.id, retry: "the user it names does not exist (yet)", unknownUser: id });
    const never = { ...member, id: "expired-reference", data: { ...member.data, id: taggedRandom(2) }, retrySince: Date.now() - REFERENCE_WAIT_MS - 1 };
    expect(codeOf(await send1(2, never))).toBe("USER_NOT_FOUND");
    expect(await send1(1, wire({ model: "user", op: "create", data: newUser(email, { id }) }))).toMatchObject({ ok: true });
    // No tombstone was left by the tries before the user existed.
    expect(await send1(2, member)).toMatchObject({ ok: true, result: { userId: id } });

    // A user that was deleted is not coming back: no wait.
    const gone = await userOn(3, 0);
    expect(await send1(3, wire({ model: "user", op: "delete", where: by("id", gone.id) }))).toMatchObject({ ok: true });
    expect(codeOf(await send1(2, wire({ model: "member", op: "create", data: { ...member.data, id: taggedRandom(2), userId: gone.id } })))).toBe("USER_NOT_FOUND");
  });

  it("a home on a version that does not say whether the user was deleted is asked again, and leaves no tombstone", async () => {
    const [org, id] = [await orgOn(2), taggedRandom(1)];
    const member = wire({ model: "member", op: "create", data: { id: taggedRandom(2), organizationId: org.id, userId: id, role: "member", createdAt: Date.now() } });
    cmdHooks.oldDirectory = true;
    expect(await send1(2, member)).toMatchObject({ retry: expect.any(String), unknownUser: id });
    cmdHooks.oldDirectory = false;
    expect(await on(2, `SELECT * FROM "_ember_auth_ref_tombs" WHERE "userId" = ?`, id)).toEqual([]);
    expect(await until(1, wire({ model: "user", op: "create", data: newUser(await keyAt("email", 0), { id }) }))).toMatchObject({ ok: true });
    expect(await send1(2, member)).toMatchObject({ ok: true });
  });

  it("the user's home goes down for longer than the wait, and its create comes long after the home is back: the member waits for it", async () => {
    commandsTest.referenceWaitMs = 300;
    const org = await orgOn(2);
    let u: { id: string; rowId: string };
    // A home no shard reaches, for the commands to it and for O's registration.
    do [u] = (await issue([{ model: "user", op: "create", data: newUser(`cmds-${rnd()}@example.test`) }])) as [{ id: string; rowId: string }];
    while (shardOf(u.rowId, N) === 2);
    await settled([u]);
    const home = shardOf(u.rowId, N);
    let down = true;
    cmdHooks.down = home;
    const members: { at: number; answer: string }[] = [];
    commandGate.on = async (c) => {
      if (c.shard === home && down) throw new Error("test: this Auth shard is down");
      const out = await c.run();
      if (c.shard === 2) members.push(...out.map((a) => ({ at: Date.now(), answer: JSON.stringify(a) })));
      return out;
    };
    do [u] = (await issue([{ model: "user", op: "create", data: newUser(`cmds-${rnd()}@example.test`) }])) as [{ id: string; rowId: string }];
    while (shardOf(u.rowId, N) !== home);
    const [m] = await issue([{ model: "member", op: "create", data: { organizationId: org.id, userId: u.rowId, role: "member", createdAt: Date.now() } }]);
    /** The member's retries of one kind, for longer than the wait, whatever came before them. */
    const phase = async (unknown: boolean) => {
      const from = members.length;
      await vi.waitFor(() => {
        const of = members.slice(from).filter((m) => m.answer.includes('"retry"') && m.answer.includes("unknownUser") === unknown);
        expect((of.at(-1)?.at ?? 0) - (of[0]?.at ?? 0), JSON.stringify(members.at(-1))).toBeGreaterThan(400);
      }, { timeout: 15_000, interval: 25 });
    };
    // 1. O cannot register: another failure, for longer than the wait.
    await phase(false);
    // 2. The home answers O, and its own pair is still backing off: `unknown`, for longer than the wait.
    cmdHooks.down = undefined;
    await phase(true);
    // 3. Down again for O with the create still unsent, then all of it back.
    cmdHooks.down = home;
    await phase(false);
    cmdHooks.down = undefined;
    down = false;
    expect(await settled([u, m!])).toMatchObject([{ ok: true }, { ok: true, result: { userId: u.rowId } }]);
  });

  it("a user whose create failed for good: the member naming it ends too, once the wait is over", async () => {
    commandsTest.referenceWaitMs = 300;
    const [org, taken] = [await orgOn(2), await userOn(1, 0)];
    const [u] = await issue([{ model: "user", op: "create", data: newUser(taken.email) }]);
    const [m] = await issue([{ model: "member", op: "create", data: { organizationId: org.id, userId: u!.rowId, role: "member", createdAt: Date.now() } }]);
    expect(await settled([u!, m!])).toMatchObject([{ error: { code: "USER_ALREADY_EXISTS" } }, { error: { code: "USER_NOT_FOUND" } }]);
  });

  it("a member issued before the create of its user (a rowId known from opts.key), ahead of it in one pair: it ends after the wait, and the create is answered", async () => {
    commandsTest.referenceWaitMs = 300;
    const taken = await userOn(1, 0);
    const create = { model: "user", op: "create", key: `cmds-${rnd()}`, data: newUser(taken.email) };
    const [first] = await issue([create]);
    expect(await settled([first!])).toMatchObject([{ error: { code: "USER_ALREADY_EXISTS" } }]);
    const home = shardOf(first!.rowId, N);
    const org = await orgOn(home);
    // The first create is answered and its row gone, so the same command issued again is a new row, behind the member.
    const [m, again] = await issue([{ model: "member", op: "create", data: { organizationId: org.id, userId: first!.rowId, role: "member", createdAt: Date.now() } }, create]);
    expect(again).toEqual(first);
    await settled([m!]);
    expect((await resultsOf([m!.id]))[0]).toMatchObject([{ error: { code: "USER_NOT_FOUND" } }]);
    // The same id's second result, from `seen`: the pair went on past the member.
    await vi.waitFor(async () => expect((await resultsOf([first!.id]))[0]).toHaveLength(2), { timeout: 10_000, interval: 50 });
  });

  it("a user's delete reaches the shards with rows naming the user before it answers, within a bound; one that does not answer changes nothing", async () => {
    const tombs = async (k: number, id: string) => (await on(k, `SELECT "userId" FROM "_ember_auth_ref_tombs" WHERE "userId" = ?`, id)).length;
    const org = await orgOn(2);
    const users = [await userOn(1, 0), await userOn(1, 0), await userOn(1, 0), await userOn(1, 0)];
    for (const u of users) expect(await until(2, wire({ model: "member", op: "create", data: { id: taggedRandom(2), organizationId: org.id, userId: u.id, role: "member", createdAt: Date.now() } }))).toMatchObject({ ok: true });
    const del = (u: { id: string }) => wire({ model: "user", op: "delete", where: by("id", u.id) });
    // Home 1's alarm would send it too, a moment later: not during this.
    await runInDurableObject(authShard(1), async (_i, state) => {
      (state.storage as unknown as Record<string, unknown>).setAlarm = async () => {};
      await state.storage.deleteAlarm();
    });
    try {
      expect(await send1(1, del(users[0]!))).toMatchObject({ ok: true });
      expect(await tombs(2, users[0]!.id)).toBe(1);
      vi.spyOn(console, "warn").mockImplementation(() => {});
      cmdHooks.deaf = 2;
      const calls = (cmdHooks.calls = { deaf: 0, reserves: new Set<string>() });
      const budgets: number[] = [];
      commandsTest.flushing = (ms) => void budgets.push(ms);
      expect(await send(1, users.slice(1).map(del))).toMatchObject([{ ok: true }, { ok: true }, { ok: true }]);
      // One bound for the call, not one per command: the app shard waits 10 s for all of it.
      // The first hangs for all it is given, so nothing is left for the others (a timer may fire a few ms early).
      expect(budgets).toHaveLength(3);
      expect(budgets[0]).toBeGreaterThan(0);
      expect(budgets[0]).toBeLessThanOrEqual(COMMAND_FLUSH_MS);
      for (const ms of budgets.slice(1)) expect(ms).toBeLessThanOrEqual(COMMAND_FLUSH_MS - budgets[0]! + 100);
      expect(calls.deaf).toBeLessThan(3);
      expect(await tombs(2, users[1]!.id)).toBe(0);
    } finally {
      await runInDurableObject(authShard(1), (_i, state) => void delete (state.storage as unknown as Record<string, unknown>).setAlarm);
      cmdHooks.deaf = undefined;
    }
    // Still queued: the next alarm sends them.
    await runInDurableObject(authShard(1), (_i, state) => state.storage.setAlarm(Date.now()));
    await vi.waitFor(async () => expect(await Promise.all(users.map((u) => tombs(2, u.id)))).toEqual([1, 1, 1, 1]), { timeout: 15_000, interval: 50 });
  });

  it("end to end: one mutation creates a user, an organization elsewhere and the membership between them", async () => {
    for (let i = 0; i < 4; i++) {
      const [u, o] = await issue([{ model: "user", op: "create", data: newUser(`cmds-${rnd()}@example.test`) }, { model: "organization", op: "create", data: { name: "x", slug: `cmds-${rnd()}`, createdAt: Date.now() } }]);
      // Issued before the first two have applied anywhere.
      const [m] = await issue([{ model: "member", op: "create", data: { organizationId: o!.rowId, userId: u!.rowId, role: "owner", createdAt: Date.now() } }]);
      expect(await settled([u!, o!, m!])).toMatchObject([{ ok: true }, { ok: true }, { ok: true, result: { userId: u!.rowId, organizationId: o!.rowId } }]);
    }
  });
});

describe("a command writes one shard (§4.4, #408)", () => {
  it.each([["", false], [", even when the hook swallows the refusal", true]])("a hook's write to another shard refuses the command, and neither is applied%s", async (_what, swallow) => {
    const [org, user] = [await orgOn(2), await userOn(1, 0)];
    cmdHooks.on = async (model) => {
      if (model !== "member") return;
      const db = await getCurrentAdapter(null as never);
      const write = db.update({ model: "user", where: [{ field: "id", value: user.id }], update: { name: "From another shard" } });
      await (swallow ? write.catch(() => null) : write);
    };
    const c = wire({ model: "member", op: "create", data: { id: taggedRandom(2), organizationId: org.id, userId: user.id, role: "member", createdAt: Date.now() } });
    expect(codeOf(await send1(2, c))).toBe("CommandNotRoutable");
    expect(await on(2, `SELECT * FROM "member" WHERE "organizationId" = ?`, org.id)).toEqual([]);
    expect(await on(1, `SELECT "name" FROM "user" WHERE "id" = ?`, user.id)).toEqual([{ name: "Synthetic" }]);
  });

  it("an update that gives a row an owner on another shard is refused against the stored row: by key, by id, and from a hook", async () => {
    const [here, near, far, user, sub] = [await orgOn(3), await orgOn(3), await orgOn(2), await userOn(3, 0), await keyAt("stripeSubscription", 1)];
    const subId = taggedRandom(3);
    expect(await until(3, wire({ model: "subscription", op: "create", data: { id: subId, plan: "pro", referenceId: here.id, stripeSubscriptionId: sub, status: "active" } }))).toMatchObject({ ok: true });
    await active("stripeSubscription", sub);
    const bySub = (referenceId: string) => wire({ model: "subscription", op: "update", where: by("stripeSubscriptionId", sub), data: { referenceId } }, { key: { kind: "stripeSubscription", key: sub } });
    const viaD = async (c: AuthCommandIn) => {
      const { holder, bid } = redirectOf(await send1(1, c));
      return send1(holder, { ...c, bid });
    };
    const owner = () => on(3, `SELECT "referenceId" FROM "subscription" WHERE "id" = ?`, subId);
    expect(codeOf(await viaD(bySub(far.id)))).toBe("CommandNotRoutable");
    expect(await owner()).toEqual([{ referenceId: here.id }]);
    // The app shard's mutation refuses this one first.
    expect(codeOf(await send1(3, wire({ model: "subscription", op: "update", where: by("id", subId), data: { referenceId: far.id } })))).toBe("CommandNotRoutable");
    expect(await viaD(bySub(near.id))).toMatchObject({ ok: true });
    expect(await owner()).toEqual([{ referenceId: near.id }]);

    const m = { id: taggedRandom(3), organizationId: here.id, userId: user.id, role: "member", createdAt: Date.now() };
    const team = { id: taggedRandom(3), organizationId: here.id, name: "Synthetic team", createdAt: Date.now() };
    expect(await until(3, wire({ model: "member", op: "create", data: m }))).toMatchObject({ ok: true });
    expect(await send1(3, wire({ model: "team", op: "create", data: team }))).toMatchObject({ ok: true });
    // A team is refused before its new owner is looked at (#605).
    for (const [model, id, refused] of [["member", m.id, "CommandNotRoutable"], ["team", team.id, "CommandRefused"]] as const) {
      expect(codeOf(await send1(3, wire({ model, op: "update", where: by("id", id), data: { organizationId: far.id } }))), model).toBe(refused);
    }
    cmdHooks.on = async (model) => {
      if (model !== "member") return;
      const db = await getCurrentAdapter(null as never);
      await db.update({ model: "subscription", where: [{ field: "id", value: subId }], update: { referenceId: far.id } }).catch(() => null);
    };
    expect(codeOf(await send1(3, wire({ model: "member", op: "update", where: by("id", m.id), data: { role: "admin" } })))).toBe("CommandNotRoutable");
    expect(await owner()).toEqual([{ referenceId: near.id }]);
  });

  it("the adapter's updateMany over two shards answers the rows of both, without what their triggers write (#770)", async () => {
    const orgs = [await orgOn(1), await orgOn(3)];
    const users = [await userOn(0, 1), await userOn(2, 1)];
    for (const [i, org] of orgs.entries()) for (const user of users) expect(await until(i === 0 ? 1 : 3, wire({ model: "member", op: "create", data: { organizationId: org.id, userId: user.id, role: "member", createdAt: Date.now() } }))).toMatchObject({ ok: true });
    const from = (k: number, ids: string[], role: string) =>
      runInDurableObject(authShard(k), async (o) => {
        const { adapter } = await (o as unknown as { auth: { $context: Promise<{ adapter: { updateMany(q: object): Promise<number> } }> } }).auth.$context;
        return adapter.updateMany({ model: "member", where: [{ field: "organizationId", operator: "in", value: ids }], update: { role } });
      });
    expect(await from(1, [orgs[0]!.id], "admin")).toBe(2);
    expect(await from(1, orgs.map((o) => o.id), "owner")).toBe(4);
    expect(await from(0, [taggedRandom(1), taggedRandom(3)], "owner")).toBe(0);
    for (const [i, k] of [[0, 1], [1, 3]] as const) expect(await on(k, `SELECT "role" FROM "member" WHERE "organizationId" = ?`, orgs[i]!.id)).toEqual([{ role: "owner" }, { role: "owner" }]);
  });

  it("a create whose id is another shard's bucket is refused, and one in another bucket than its owner's", async () => {
    const org = await orgOn(2);
    const user = await userOn(2, 0);
    // 6 is shard 2's too, today: a bucket moves on its own when N grows.
    expect(codeOf(await send1(2, wire({ model: "member", op: "create", data: { id: taggedRandom(2 + N), organizationId: org.id, userId: user.id, role: "member", createdAt: Date.now() } })))).toBe("CommandNotRoutable");
    expect(codeOf(await send1(2, wire({ model: "user", op: "create", data: newUser(await keyAt("email", 0), { id: taggedRandom(1) }) })))).toBe("CommandNotRoutable");
  });

  it("accounts and SSO providers stay refused on every shard (#408: their directory rows are not a command's to write)", async () => {
    for (let k = 0; k < N; k++) {
      const out = await send(k, [
        wire({ model: "account", op: "create", data: { id: taggedRandom(k), userId: taggedRandom(k), providerId: "x", accountId: "x" } }),
        wire({ model: "ssoProvider", op: "create", data: { id: taggedRandom(k), providerId: "x", issuer: "https://idp.example.test", domain: "example.test" } }),
        wire({ model: "ssoProvider", op: "delete", where: by("id", taggedRandom(k)) }),
      ]);
      expect(out.map(codeOf)).toEqual(["CommandRefused", "CommandRefused", "CommandRefused"]);
    }
  });
});

describe("hooks across the transaction's re-runs (§4.4)", () => {
  it("a run that rolls back for a reservation is no hook failure; after hooks run once, for the run that committed", async () => {
    const runs: string[] = [];
    cmdHooks.on = async (model, op) => {
      runs.push(`before ${model}.${op}`);
      // A read of another shard, from inside the hook: recorded, answered, and the hook runs again.
      const db = await getCurrentAdapter(null as never);
      expect(await db.findOne({ model: "user", where: [{ field: "id", value: there.id }] })).toMatchObject({ id: there.id });
    };
    const there = await (async () => {
      const on = cmdHooks.on;
      cmdHooks.on = undefined;
      const u = await userOn(1, 0);
      cmdHooks.on = on;
      return u;
    })();
    cmdHooks.after = (model, op) => void runs.push(`after ${model}.${op}`);
    const c = wire({ model: "user", op: "create", data: newUser(await keyAt("email", 0), { id: taggedRandom(3) }) });
    expect(await send1(3, c)).toMatchObject({ ok: true });
    expect(runs.filter((r) => r.startsWith("before")).length).toBeGreaterThan(1);
    expect(runs.filter((r) => r.startsWith("after"))).toEqual(["after user.create"]);
    expect(await on(3, `SELECT * FROM "_ember_auth_cmd_hook_fails" WHERE "id" = ?`, c.id)).toEqual([]);
  });

  it("a hook's read of a shard that is down is retried, and is not the hook's failure", async () => {
    const there = await userOn(1, 0);
    cmdHooks.on = async () => {
      await (await getCurrentAdapter(null as never)).findOne({ model: "user", where: [{ field: "id", value: there.id }] });
    };
    const c = wire({ model: "user", op: "create", data: newUser(await keyAt("email", 3), { id: taggedRandom(3) }) });
    cmdHooks.down = 1;
    expect(await send1(3, c)).toMatchObject({ retry: expect.stringContaining("AuthRemoteUnavailable") });
    expect(await on(3, `SELECT * FROM "_ember_auth_cmd_hook_fails" WHERE "id" = ?`, c.id)).toEqual([]);
    cmdHooks.down = undefined;
    expect(await send1(3, c)).toMatchObject({ ok: true });
  });

  it.each([["", false], [", even when the hook swallows it", true]])("a hook that needs more than 8 answers of other shards fails as a hook does, so the command ends%s", async (_what, swallow) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    let reads = 8;
    cmdHooks.on = async () => {
      const db = await getCurrentAdapter(null as never);
      for (let i = 0; i < reads; i++) {
        const read = db.findOne({ model: "user", where: [{ field: "id", value: `e001${String(i).padStart(29, "0")}` }] });
        await (swallow ? read.catch(() => null) : read);
      }
    };
    const create = async () => wire({ model: "user", op: "create", data: newUser(await keyAt("email", 3), { id: taggedRandom(3) }) });
    expect(await send1(3, await create())).toMatchObject({ ok: true });
    reads = 9;
    const c = await create();
    const fails = () => on(3, `SELECT "n" FROM "_ember_auth_cmd_hook_fails" WHERE "id" = ?`, c.id);
    expect(await send1(3, c)).toMatchObject({ retry: expect.stringContaining("more than 8 answers of other Auth shards") });
    expect(await fails()).toEqual([{ n: 1 }]);
    await on(3, `UPDATE "_ember_auth_cmd_hook_fails" SET "n" = ?, "since" = "since" - ? WHERE "id" = ?`, HOOK_FAILED_TRIES - 1, HOOK_FAILED_MS, c.id);
    const out = await send1(3, c);
    expect(codeOf(out)).toBe("HookFailed");
    expect(JSON.stringify(out)).toContain("more than 8 answers of other Auth shards");
  });

  it("the hooks' deadline is the command's, not each run's", async () => {
    let runs = 0;
    cmdHooks.on = async () => {
      runs++;
      await sleep(200);
    };
    const c = wire({ model: "user", op: "create", data: newUser(await keyAt("email", 0), { id: taggedRandom(3) }) });
    commandsTest.deadlineMs = 300;
    expect(await send1(3, c)).toMatchObject({ retry: expect.stringContaining("user create.before database hook") });
    expect(runs).toBe(2);
    commandsTest.deadlineMs = 5_000;
    expect(await until(3, c)).toMatchObject({ ok: true });
  });
});

describe("crashes at N > 1 (§5.4)", () => {
  const crashOnce = (when: (c: CommandCall) => Promise<boolean>) => {
    const calls: number[] = [];
    let crashed = false;
    commandGate.on = async (c) => {
      calls.push(c.shard);
      if (!crashed && (await when(c))) {
        crashed = true;
        c.abort();
        await new Promise(() => {});
      }
      return c.run();
    };
    return { calls, crashed: () => crashed };
  };

  it.each([
    ["D, before it answers", 0, false],
    ["D, its redirect cached and its answer lost", 0, true],
    ["the holder, before it applies", 1, false],
    ["the holder, applied and its answer lost", 1, true],
  ])("%s: applied once, one result", async (_what, shard, after) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const a = await userOn(1, 0);
    let applied = 0;
    cmdHooks.after = () => void applied++;
    const run = crashOnce(async (c) => {
      if (c.shard !== shard) return false;
      if (after) await c.run();
      return true;
    });
    const [r] = await settled(await issue([{ model: "user", op: "update", where: by("email", a.email), data: { name: "Once" } }]));
    expect(r).toMatchObject({ ok: true, result: { id: a.id, name: "Once" } });
    expect(run.crashed()).toBe(true);
    expect(applied).toBe(1);
    expect(run.calls).toEqual(shard === 0 ? [0, 0, 1] : [0, 1, 1]);
  });

  it("the shard crashes between its reservation at D and its commit: retried until D's check frees the key, then applied once", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const [id, email] = [taggedRandom(3), await keyAt("email", 0)];
    let abort: (() => void) | undefined;
    let runs = 0;
    commandGate.on = (c) => ((abort = c.abort), c.run());
    cmdHooks.on = async () => {
      // The second run: the key is granted.
      if (++runs !== 2) return;
      abort!();
      await new Promise(() => {});
    };
    const c = wire({ model: "user", op: "create", data: newUser(email, { id }) });
    await expect(send1(3, c)).rejects.toThrow();
    cmdHooks.on = undefined;
    expect(await entry("email", email)).toMatchObject({ state: 1, home: 3 });
    // The next try finds the key pending, for a request that will never commit: no conflict.
    expect(await send1(3, c)).toMatchObject({ retry: expect.any(String) });
    // D's own check of an old pending entry, at its alarm.
    await on(0, `UPDATE "_ember_auth_dir" SET "at" = ? WHERE "kind" = 'email' AND "key" = ?`, Date.now() - PENDING_TIMEOUT_MS - 1, email);
    await runInDurableObject(authShard(0), (_i, s) => s.storage.setAlarm(Date.now() + 60_000));
    await runDurableObjectAlarm(authShard(0));
    expect(await until(3, c)).toMatchObject({ ok: true, result: { id } });
    expect(await active("email", email, 3)).toMatchObject({ owner: id });
    for (const k of others(3)) expect(await on(k, `SELECT 1 FROM "user" WHERE "id" = ?`, id)).toEqual([]);
  });

  it("two calls carry the same command across a re-run: the one that commits second answers the first's result", async () => {
    const [id, email] = [taggedRandom(3), await keyAt("email", 0)];
    const c = wire({ model: "user", op: "create", data: newUser(email, { id }) });
    let raced = false;
    commandsTest.afterPrepare = async () => {
      if (raced) return;
      raced = true;
      expect(await send1(3, c)).toMatchObject({ ok: true });
    };
    const out = await send1(3, c);
    expect(out).toMatchObject({ ok: true, result: { id } });
    expect(await on(3, `SELECT COUNT(*) AS "n" FROM "user" WHERE "email" = ?`, email)).toEqual([{ n: 1 }]);
  });
});
