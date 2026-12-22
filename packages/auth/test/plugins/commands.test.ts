/**
 * Auth commands end to end (#235 slice 1, docs/design/auth-commands.md §4–§6): a mutation on `global:main` writes
 * commands, the Shard's alarm sends them to the real Auth DO (Better Auth with the plugins' config), and the results
 * come back through `onComplete`. Each crash boundary of §5.4 that exists at one Auth DO is a real one: the object is
 * aborted at that point (`ctx.abort()`), its storage kept. Synthetic data only.
 */
import { env, evictDurableObject, runInDurableObject, SELF } from "cloudflare:test";
import { APIError } from "better-auth/api";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getCurrentAdapter } from "@better-auth/core/context";
import { COMMAND_CUTOFF_MS, commandsTest, HOOK_FAILED_MS, HOOK_FAILED_TRIES, SEEN_RETENTION_MS, type AuthCommandIn, type AuthCommandOut } from "../../src/commands.ts";
import { currentFetchTimeoutMs } from "../../src/fetch-timeout.ts";
import { AUTH_BUSY } from "../../src/shards/reservations.ts";
import type { AuthRpc } from "../../src/worker.ts";
import { ember, ORIGIN } from "./auth.config.ts";
import { profilesUntil, query, rnd, sendCommandsTo, signedUp, sleep } from "./helpers.ts";
import { privateState, stateful } from "./shapes.ts";
import { commandGate, COMMANDS, SHARD, shardsCommands, type CommandCall } from "./worker.ts";

type Row = Record<string, SqlStorageValue>;
type Command = { model: string; op: string; where?: unknown[]; data?: Record<string, unknown>; key?: string; silent?: boolean };
type Result = { id: string; ok: boolean; result?: Record<string, unknown>; error?: { code: string; message: string } };

afterEach(() => {
  commandGate.on = undefined;
  delete commandsTest.afterPrepare;
  delete commandsTest.deadlineMs;
  ember.userHook = null;
  vi.restoreAllMocks();
});

const shard = () => env.SHARD.get(env.SHARD.idFromName(SHARD));
const authDO = () => env.AUTH.get(env.AUTH.idFromName("auth"));
const authRpc = () => authDO() as unknown as AuthRpc;
const sqlOn = (stub: DurableObjectStub) => (q: string, ...args: SqlStorageValue[]) => runInDurableObject(stub, (_i, state) => state.storage.sql.exec(q, ...args).toArray() as Row[]);
const onShard = (q: string, ...args: SqlStorageValue[]) => sqlOn(shard())(q, ...args);
const onAuth = (q: string, ...args: SqlStorageValue[]) => sqlOn(authDO())(q, ...args);

async function issue(commands: Command[], o: { fail?: boolean } = {}): Promise<{ id: string; rowId: string }[]> {
  const res = await SELF.fetch(`${ORIGIN}/api/mutation`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ fn: "app:issue", args: { commands, ...o }, shard: SHARD }) });
  const body = (await res.json()) as { ok: boolean; value: { id: string; rowId: string }[] };
  if (!o.fail) expect(body.ok, JSON.stringify(body)).toBe(true);
  return body.value;
}
/** Every `onComplete` run per command, in the order of `ids`. */
const resultsOf = async (ids: string[]) => (await query("app:commandResults", { ids })).body.value as Result[][];
/** Waits until each command has a result, then a while more: a second `onComplete` would show. */
async function settled(ids: string[]): Promise<Result[]> {
  await vi.waitFor(async () => expect((await resultsOf(ids)).every((r) => r.length > 0)).toBe(true), { timeout: 10_000, interval: 25 });
  await sleep(COMMANDS.backoffMaxMs * 2);
  const all = await resultsOf(ids);
  expect(all.map((r) => r.length)).toEqual(ids.map(() => 1));
  return all.map((r) => r[0]!);
}
const newUser = (o: Record<string, unknown> = {}) => ({ name: "Synthetic", email: `cmd-${rnd()}@example.test`, emailVerified: false, ...o });
const createUser = (o?: Record<string, unknown>): Command => ({ model: "user", op: "create", data: newUser(o) });
const usersByEmail = (email: unknown) => onAuth(`SELECT * FROM "user" WHERE "email" = ?`, String(email));
const seenOf = (id: string) => onAuth(`SELECT * FROM "_ember_auth_cmd_seen" WHERE "id" = ?`, id);
const byId = (id: string) => [{ field: "id", value: id }];
/** A command as the shard sends it, for a direct `applyCommands` call. */
const wire = (c: Command, o: Partial<AuthCommandIn> = {}): AuthCommandIn => ({ id: crypto.randomUUID().replaceAll("-", ""), model: c.model, op: c.op, where: c.where ?? [], data: c.data ?? {}, createdAt: Date.now(), ...o });
const apply = async (batch: AuthCommandIn[], source = SHARD) => (await authRpc().applyCommands(source, batch)) as AuthCommandOut[];
const codeOf = (a: AuthCommandOut | undefined) => (a && "error" in a ? a.error.code : a);

describe("commands apply through Better Auth", () => {
  it("create, update, delete and deleteMany, in order, each with its result", async () => {
    const [user] = await issue([createUser({ email: `CMD-${rnd()}@Example.Test` })]);
    const [created] = await settled([user!.id]);
    expect(created).toMatchObject({ ok: true, result: { id: user!.rowId, name: "Synthetic", role: "user" } });
    const [row] = await onAuth(`SELECT * FROM "user" WHERE "id" = ?`, user!.rowId);
    // Stored as Better Auth stores and looks up an email.
    expect(row!.email).toMatch(/^cmd-.*@example\.test$/);
    expect(typeof created!.result!.createdAt).toBe("number");

    const org = { name: "Synthetic org", slug: `cmd-${rnd()}`, createdAt: Date.now() };
    const [o] = await issue([{ model: "organization", op: "create", data: org }]);
    const ids = await issue([
      { model: "member", op: "create", data: { organizationId: o!.rowId, userId: user!.rowId, role: "member", createdAt: Date.now() } },
      { model: "user", op: "update", where: byId(user!.rowId), data: { name: "Renamed" } },
      { model: "member", op: "deleteMany", where: [{ field: "organizationId", value: o!.rowId }] },
      { model: "organization", op: "delete", where: byId(o!.rowId) },
      { model: "user", op: "update", where: byId("no-such-user"), data: { name: "x" } },
    ]);
    const [member, renamed, removed, gone, missing] = await settled(ids.map((c) => c.id));
    expect(member).toMatchObject({ ok: true, result: { organizationId: o!.rowId, userId: user!.rowId } });
    expect(renamed).toMatchObject({ ok: true, result: { id: user!.rowId, name: "Renamed" } });
    expect(removed).toMatchObject({ ok: true, result: { count: 1 } });
    expect(gone).toEqual({ id: ids[3]!.id, ok: true });
    expect(missing).toMatchObject({ ok: false, error: { code: "NotFound" } });
    expect(await onAuth(`SELECT 1 FROM "organization" WHERE "id" = ?`, o!.rowId)).toEqual([]);
    expect(await onShard(`SELECT * FROM "_ember_auth_commands"`)).toEqual([]);
    expect(await onShard(`SELECT * FROM "_ember_auth_cmd_pairs"`)).toEqual([]);
  });

  it("a user a command created and renamed reaches the app's profile sync on its own", async () => {
    const [c] = await issue([createUser({ name: "Synced" })]);
    await issue([{ model: "user", op: "update", where: byId(c!.rowId), data: { name: "Renamed" } }]);
    await profilesUntil(c!.rowId, (p) => p.at(-1)?.user.name === "Renamed");
  });

  it("a mutation that fails leaves no command", async () => {
    const c = createUser();
    await issue([c], { fail: true });
    await sleep(100);
    expect(await onShard(`SELECT 1 FROM sqlite_master WHERE name = '_ember_auth_commands'`).then((t) => (t.length ? onShard(`SELECT * FROM "_ember_auth_commands"`) : []))).toEqual([]);
    expect(await usersByEmail(c.data!.email)).toEqual([]);
  });

  it("runs the plugins' database hooks and the app's (the admin plugin's role, a refusal, an APIError)", async () => {
    const contexts: unknown[] = [];
    ember.userHook = async (_op, _user, ctx) => void contexts.push(ctx);
    const [ok] = await settled((await issue([createUser()])).map((c) => c.id));
    // `role` has no default in the schema: the admin plugin's `user.create.before` (from its `init`) sets it.
    expect(ok).toMatchObject({ ok: true, result: { role: "user" } });
    // As for any write outside a request, a hook gets no endpoint context (the stripe plugin then makes no customer).
    expect(contexts).toEqual([undefined]);

    const refused = createUser();
    const conflict = createUser();
    ember.userHook = async (_op, user) => {
      if (user.email === refused.data!.email) return false;
      if (user.email === conflict.data!.email) throw new APIError("BAD_REQUEST", { code: "SYNTHETIC_POLICY", message: "no" });
    };
    const [a, b] = await settled((await issue([refused, conflict])).map((c) => c.id));
    expect(a).toMatchObject({ ok: false, error: { code: "CommandRefused" } });
    expect(b).toMatchObject({ ok: false, error: { code: "SYNTHETIC_POLICY", message: "no" } });
    expect([...(await usersByEmail(refused.data!.email)), ...(await usersByEmail(conflict.data!.email))]).toEqual([]);

    // A hook that cancels an update or a delete is a refusal, not a missing row nor a success.
    ember.userHook = async () => false;
    const id = String(ok!.result!.id);
    const [u, d, m] = await settled((await issue([{ model: "user", op: "update", where: byId(id), data: { name: "x" } }, { model: "user", op: "delete", where: byId(id) }, { model: "user", op: "deleteMany", where: byId(id) }])).map((c) => c.id));
    expect([u, d, m].map((r) => r!.error?.code)).toEqual(["CommandRefused", "CommandRefused", "CommandRefused"]);
    expect(await onAuth(`SELECT "name" FROM "user" WHERE "id" = ?`, id)).toEqual([{ name: "Synthetic" }]);
  });

  it("an app shard that boots while another's commands go to 4 Auth shards keeps its own Auth DO", async () => {
    const other = `org:other-${rnd()}`;
    await sendCommandsTo(other, shardsCommands);
    try {
      await evictDurableObject(shard());
      // `deleteMany` of users has no Auth shard to go to at N = 4: the mutation would be refused (CommandNotRoutable).
      const [mine] = await settled((await issue([{ model: "user", op: "deleteMany", where: byId("no-such-user") }])).map((c) => c.id));
      expect(mine).toMatchObject({ ok: true, result: { count: 0 } });
      const res = await SELF.fetch(`${ORIGIN}/api/mutation`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ fn: "app:issue", args: { commands: [{ model: "user", op: "deleteMany", where: byId("no-such-user") }] }, shard: other }) });
      expect(await res.json()).toMatchObject({ ok: false, error: { code: "CommandNotRoutable" } });
    } finally {
      await sendCommandsTo(other);
    }
    // Later boots included: nothing of it is left.
    await evictDurableObject(shard());
    await settled((await issue([{ model: "user", op: "deleteMany", where: byId("no-such-user") }])).map((c) => c.id));
  });

  it("a conflict, an unknown field and a value a field cannot hold are results; the batch goes on", async () => {
    const first = createUser();
    const ids = await issue([
      first,
      { model: "user", op: "create", data: { ...first.data!, name: "Again" } },
      { model: "user", op: "create", data: newUser({ nope: 1 }) },
      { model: "user", op: "create", data: newUser({ createdAt: "not a date" }) },
      { model: "user", op: "create", data: newUser({ emailVerified: "yes" }) },
      { model: "nope", op: "delete", where: byId("x") },
      createUser(),
    ]);
    const r = await settled(ids.map((c) => c.id));
    expect(r.map((x) => x.error?.code ?? "ok")).toEqual(["ok", "USER_ALREADY_EXISTS", "ValidationError", "ValidationError", "ValidationError", "CommandRefused", "ok"]);
  });

  it("no result carries a secret: a session's token stays in the Auth DO", async () => {
    const { user } = await signedUp("cmd-secret");
    const [s] = await onAuth(`SELECT "id", "token" FROM "session" WHERE "userId" = ?`, user.id);
    const [a] = await apply([wire({ model: "session", op: "update", where: byId(String(s!.id)), data: { activeOrganizationId: null } })]);
    expect(a).toMatchObject({ ok: true, result: { id: s!.id, userId: user.id, activeOrganizationId: null } });
    expect(JSON.stringify(a)).not.toContain(String(s!.token));
    expect(JSON.stringify(await seenOf(a!.id))).not.toContain(String(s!.token));
  });

  it("a failure without onComplete is logged and counted", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const failed = async () => (await runInDurableObject(shard(), (i) => (i as unknown as { status(): { authCommands?: { failed: number } } }).status())).authCommands?.failed ?? 0;
    const before = await failed();
    await issue([{ model: "user", op: "delete", where: byId("no-such-user"), silent: true }]);
    await vi.waitFor(async () => expect(await failed()).toBe(before + 1), { timeout: 5000 });
    expect(warn.mock.calls.flat().join("\n")).toContain("AuthCommandFailed: NotFound");
  });
});

describe("exactly once across crashes (§5.4)", () => {
  /** Runs `on` for the first call only; later calls run as they are. */
  const firstCall = (on: (call: CommandCall) => Promise<AuthCommandOut[]>) => {
    const seen: string[][] = [];
    commandGate.on = (call) => {
      seen.push(call.batch.map((c) => c.id));
      return seen.length === 1 ? on(call) : call.run();
    };
    return seen;
  };
  /** Three users created by one mutation: each exactly once, with one `onComplete` each. */
  const threeOnce = async (arm: () => string[][]) => {
    const commands = [createUser(), createUser(), createUser()];
    const calls = arm();
    const ids = (await issue(commands)).map((c) => c.id);
    const r = await settled(ids);
    expect(r.map((x) => x.ok), JSON.stringify(r)).toEqual([true, true, true]);
    for (const c of commands) expect(await usersByEmail(c.data!.email)).toHaveLength(1);
    expect(await onShard(`SELECT * FROM "_ember_auth_commands"`)).toEqual([]);
    return { calls, ids };
  };

  it("the app shard crashes after the commit, before the send", async () => {
    let sends = 0;
    const commands = [createUser(), createUser()];
    // The call never leaves (the gate never answers and applies nothing), and the shard is aborted under it.
    commandGate.on = () => (sends++, new Promise(() => {}));
    const ids = (await issue(commands)).map((c) => c.id);
    await vi.waitFor(() => expect(sends).toBeGreaterThan(0));
    await runInDurableObject(shard(), (_i, state) => state.abort("test: the app shard crashes")).catch(() => {});
    commandGate.on = undefined;
    expect(await onShard(`SELECT "id" FROM "_ember_auth_commands" ORDER BY "seq"`)).toEqual(ids.map((id) => ({ id })));
    for (const c of commands) expect(await usersByEmail(c.data!.email)).toEqual([]);
    expect((await settled(ids)).every((r) => r.ok)).toBe(true);
    for (const c of commands) expect(await usersByEmail(c.data!.email)).toHaveLength(1);
  });

  it("the app shard crashes after the Auth side applied, before it records the answer", async () => {
    const commands = [createUser(), createUser()];
    let applied = false;
    commandGate.on = async (call) => {
      await call.run();
      applied = true;
      return new Promise(() => {});
    };
    const ids = (await issue(commands)).map((c) => c.id);
    await vi.waitFor(() => expect(applied).toBe(true));
    await runInDurableObject(shard(), (_i, state) => state.abort("test: the app shard crashes")).catch(() => {});
    commandGate.on = undefined;
    expect((await settled(ids)).every((r) => r.ok)).toBe(true);
    for (const c of commands) expect(await usersByEmail(c.data!.email)).toHaveLength(1);
  });

  it("the Auth DO crashes mid-batch, between two commands", async () => {
    let n = 0;
    const { calls, ids } = await threeOnce(() =>
      firstCall((call) => {
        commandsTest.afterPrepare = async () => {
          if (++n === 2) {
            call.abort();
            await new Promise(() => {});
          }
        };
        return call.run();
      }),
    );
    // The first command was applied by the first call; the whole batch was sent again.
    expect(n).toBeGreaterThanOrEqual(3);
    expect(calls.slice(0, 2)).toEqual([ids, ids]);
  });

  it("the Auth DO crashes inside a command's commit: all or nothing of that command", async () => {
    let hooks = 0;
    await threeOnce(() =>
      firstCall((call) => {
        ember.userHook = async () => {
          if (++hooks === 2) {
            call.abort();
            await new Promise(() => {});
          }
        };
        return call.run();
      }),
    );
    // 1 (applied), 2 (crashed), then 2 and 3 again: the first command's effect did not run twice.
    expect(hooks).toBe(4);
  });

  it("the Auth DO crashes after the commits, before the answer", async () => {
    let hooks = 0;
    ember.userHook = async () => void hooks++;
    const { calls, ids } = await threeOnce(() =>
      firstCall(async (call) => {
        await call.run();
        call.abort();
        return new Promise(() => {});
      }),
    );
    expect(hooks).toBe(3);
    expect(calls.slice(0, 2)).toEqual([ids, ids]);
  });

  it("an answer lost in transit; the re-send of a create answers ok, never a conflict with its own row", async () => {
    let hooks = 0;
    ember.userHook = async () => void hooks++;
    await threeOnce(() =>
      firstCall(async (call) => {
        await call.run();
        throw new Error("test: the answer is lost");
      }),
    );
    expect(hooks).toBe(3);
  });

  it("an answer the shard cannot match with its rows records nothing: the rows go again", async () => {
    await threeOnce(() => firstCall(async (call) => (await call.run()).reverse()));
  });

  it("a timeout's duplicate call: the late one, already past its prepare, finds `seen` in its commit", async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let first: Promise<AuthCommandOut[]> | undefined;
    let hooks = 0;
    ember.userHook = async () => void hooks++;
    const { calls, ids } = await threeOnce(() => {
      let prepared = 0;
      commandsTest.afterPrepare = async () => {
        if (++prepared === 1) await held;
      };
      return firstCall((call) => (first = call.run()));
    });
    expect(calls.slice(0, 2)).toEqual([ids, ids]);
    release();
    // The late call's answer (which the shard dropped at the timeout) is the stored results, not a conflict.
    expect((await first!).map((a) => ("ok" in a ? a.ok : a))).toEqual([true, true, true]);
    expect(hooks).toBe(3);
    await settled(ids);
  });

  it("a permanent failure is stored once: a re-send whose own command committed meanwhile answers that result", async () => {
    const c = wire(createUser());
    // The second call passed its prepare; the first commits the effect; the second's failure then answers `seen`.
    let inner: AuthCommandOut[] | undefined;
    commandsTest.afterPrepare = async () => {
      delete commandsTest.afterPrepare;
      inner = await apply([c]);
    };
    const [outer] = await apply([c]);
    expect(outer).toEqual(inner![0]);
    expect(outer).toMatchObject({ ok: true });

    // A stored failure stays the command's result, though the same write would now work.
    const missing = wire({ model: "user", op: "update", where: [{ field: "email", value: `late-${rnd()}@example.test` }], data: { name: "x" } });
    expect(codeOf((await apply([missing]))[0])).toBe("NotFound");
    await apply([wire({ model: "user", op: "create", data: newUser({ email: (missing.where[0] as { value: string }).value }) })]);
    expect(codeOf((await apply([missing]))[0])).toBe("NotFound");
  });

  it("a transient failure stops the batch, keeps the order, and is retried", async () => {
    const commands = [createUser(), createUser(), createUser()];
    const order: unknown[] = [];
    let failures = 0;
    ember.userHook = async (_op, user) => {
      if (user.email === commands[1]!.data!.email && failures < 2) {
        failures++;
        throw new Error("test: a remote is down");
      }
      order.push(user.email);
    };
    const ids = (await issue(commands)).map((c) => c.id);
    expect((await settled(ids)).every((r) => r.ok)).toBe(true);
    expect(failures).toBe(2);
    expect(order).toEqual(commands.map((c) => c.data!.email));
  });

  it("opts.key: the same command issued twice is one effect with the first result", async () => {
    const c = { ...createUser(), key: `k-${rnd()}` };
    const [a] = await issue([c]);
    await settled([a!.id]);
    const [b] = await issue([c]);
    expect(b).toEqual(a);
    await vi.waitFor(async () => expect((await resultsOf([a!.id]))[0]).toHaveLength(2), { timeout: 5000 });
    const [runs] = await resultsOf([a!.id]);
    expect(runs![1]).toEqual(runs![0]);
    expect(await usersByEmail(c.data!.email)).toHaveLength(1);
  });

  it("opts.key given to another command: that one fails, and the first keeps its result; the same with new dates gets it (§6.3)", async () => {
    const key = `k-${rnd()}`;
    const c = { ...createUser({ createdAt: Date.now() }), key };
    const [a] = await issue([c]);
    const [first] = await settled([a!.id]);
    const results = async (n: number) => (await vi.waitFor(async () => {
      const [r] = await resultsOf([a!.id]);
      expect(r).toHaveLength(n);
      return r!;
    }, { timeout: 5000 })).at(-1);
    const { email } = c.data as { email: string };
    await issue([{ model: "user", op: "delete", where: [{ field: "email", value: email }], key }]);
    expect(await results(2)).toMatchObject({ ok: false, error: { code: "CommandKeyReused", message: expect.stringMatching(/a key of its own/) } });
    await issue([{ ...c, data: { ...c.data, name: "Another" } }]);
    expect(await results(3)).toMatchObject({ ok: false, error: { code: "CommandKeyReused" } });
    await issue([{ ...c, data: { ...c.data, createdAt: Date.now() + 5_000 } }]);
    expect(await results(4)).toEqual(first);
    expect(await usersByEmail(email)).toMatchObject([{ name: c.data!.name }]);
  });

  it("a result kept by a version that stored no content is read as it is; what is kept now never shows in an answer", async () => {
    const c = wire(createUser());
    const [first] = await apply([c]);
    expect(Object.keys(first!).sort()).toEqual(["id", "ok", "result"]);
    expect(await apply([c])).toEqual([first]);
    const kept = JSON.parse(String((await seenOf(c.id))[0]!.result)) as Record<string, unknown>;
    expect(kept.print).toHaveLength(2);
    const failed = { id: `old-${rnd()}`, ok: false, error: { code: "NotFound", message: "synthetic" } };
    for (const old of [first!, failed]) {
      await onAuth(`INSERT OR REPLACE INTO "_ember_auth_cmd_seen" ("source", "id", "result", "rr", "at") VALUES (?, ?, ?, 0, ?)`, SHARD, old.id, JSON.stringify(old), Date.now());
      expect(await apply([{ ...wire(createUser()), id: old.id }])).toEqual([old]);
    }
  });

  it("the same content (§6.3): not the row id a create drew, but whether a date is set or cleared", async () => {
    const c = wire(createUser());
    const [first] = await apply([{ ...c, data: { ...c.data, id: `drawn-${rnd()}` } }]);
    expect(first).toMatchObject({ ok: true });
    expect(await apply([{ ...c, data: { ...c.data, id: `another-${rnd()}` } }])).toEqual([first]);
    const { id } = (first as { result: { id: string } }).result;
    const u = wire({ model: "user", op: "update", where: byId(id), data: { updatedAt: Date.now() } });
    const [set] = await apply([u]);
    expect(await apply([{ ...u, data: { updatedAt: Date.now() + 5_000 } }])).toEqual([set]);
    expect(codeOf((await apply([{ ...u, data: { updatedAt: null } }]))[0])).toBe("CommandKeyReused");
  });

  it("a command sent again gets its result though a field of its data became a date, or no longer is one", async () => {
    const c = wire(createUser({ createdAt: Date.now() }));
    const [first] = await apply([c]);
    const kept = JSON.parse(String((await seenOf(c.id))[0]!.result)) as { print: string[] };
    await onAuth(`UPDATE "_ember_auth_cmd_seen" SET "result" = ? WHERE "id" = ?`, JSON.stringify({ ...first, print: [kept.print[0], "of another schema"] }), c.id);
    expect(await apply([c])).toEqual([first]);
  });
});

/** M2 on PR #477: Better Auth runs with the app's own plugin objects, never copies of them. */
it("plugins that keep state on `this` in `init`, or in a #private field, serve requests and run their hooks for a command", async () => {
  const one = env.AUTH_SHAPES.get(env.AUTH_SHAPES.idFromName("auth"));
  const two = env.AUTH_SHAPES.get(env.AUTH_SHAPES.idFromName("another"));
  // Two Auth objects of one isolate start at once, over the same plugin objects.
  for (const res of await Promise.all([one, two].map((s) => s.fetch(`${ORIGIN}/api/auth/ok`)))) expect(res.status, await res.text()).toBe(200);
  for (const s of [one, two]) {
    const [a] = (await (s as unknown as AuthRpc).applyCommands(SHARD, [wire(createUser())])) as AuthCommandOut[];
    expect(a).toMatchObject({ ok: true, result: { name: "private stateful Synthetic" } });
  }
  // The objects are as the app made them: `init` is the prototype's again.
  expect(Object.hasOwn(privateState, "init")).toBe(false);
  expect(stateful.init.toString()).toContain("this.ready = true");
});

describe("a database hook that hangs or always throws (§4.4)", () => {
  const failsOf = (id: string) => onAuth(`SELECT * FROM "_ember_auth_cmd_hook_fails" WHERE "id" = ?`, id);

  it("a hook past the command's deadline: rolled back and retried, and what it was left doing writes nothing", async () => {
    commandsTest.deadlineMs = 200;
    const c = wire(createUser());
    const ghost = newUser();
    let bound = 0;
    let late: unknown;
    let done = () => {};
    const left = new Promise<void>((r) => (done = r));
    ember.userHook = async (_op, user) => {
      if (user.email !== c.data.email) return;
      bound = currentFetchTimeoutMs();
      const db = await getCurrentAdapter(null as never);
      await sleep(600);
      late = await db.create({ model: "user", data: ghost }).then(() => "written", (e: unknown) => e);
      done();
    };
    const [a] = await apply([c]);
    expect(a).toEqual({ id: c.id, retry: expect.stringContaining("deadline") });
    // The hook's own fetches are bounded as in any entry point.
    expect(bound).toBeGreaterThan(0);
    // The DO goes on while the hook left behind still runs.
    expect((await apply([wire(createUser())]))[0]).toMatchObject({ ok: true });
    await left;
    expect(String(late)).toContain("deadline");
    expect(await usersByEmail(ghost.email)).toEqual([]);
    expect(await usersByEmail(c.data.email)).toEqual([]);
    // A failure of the hook, counted as one it threw; the command still applies once the hook is well.
    expect(await failsOf(c.id)).toMatchObject([{ n: 1 }]);
    ember.userHook = null;
    expect((await apply([c]))[0]).toMatchObject({ ok: true });
    expect(await failsOf(c.id)).toEqual([]);
  });

  it("a hook that always hangs: HookFailed with nothing applied, and the next command is applied", async () => {
    commandsTest.deadlineMs = 30;
    const [bad, good] = [createUser(), createUser()];
    ember.userHook = async (_op, user) => {
      if (user.email === bad.data!.email) await new Promise(() => {});
    };
    const ids = (await issue([bad, good])).map((c) => c.id);
    await vi.waitFor(async () => expect(Number((await failsOf(ids[0]!))[0]?.n)).toBeGreaterThan(HOOK_FAILED_TRIES), { timeout: 10_000 });
    expect(await resultsOf(ids)).toEqual([[], []]);
    await onAuth(`UPDATE "_ember_auth_cmd_hook_fails" SET "since" = "since" - ? WHERE "id" = ?`, HOOK_FAILED_MS, ids[0]!);
    const [failed, ok] = await settled(ids);
    expect(failed).toMatchObject({ ok: false, error: { code: "HookFailed", message: expect.stringMatching(/failed \d+ times over 10 minutes: .*deadline/) } });
    expect(ok).toMatchObject({ ok: true });
    expect(await usersByEmail(bad.data!.email)).toEqual([]);
    expect(await usersByEmail(good.data!.email)).toHaveLength(1);
  });

  it("the app shard's call timing out never counts, however slow the hook, while the command applies", async () => {
    const slow = createUser();
    // Past the sender's timeout, within the command's deadline.
    ember.userHook = async (_op, user) => {
      if (user.email === slow.data!.email) await sleep(COMMANDS.timeoutMs + 200);
    };
    const counted: number[] = [];
    let calls = 0;
    commandGate.on = async (call) => {
      calls++;
      const out = await call.run();
      counted.push((await failsOf(call.batch[0]!.id)).length);
      return out;
    };
    const [c] = await issue([slow]);
    const [r] = await settled([c!.id]);
    expect(r).toMatchObject({ ok: true });
    expect(calls).toBeGreaterThan(1);
    expect(counted.every((n) => n === 0)).toBe(true);
    expect(await usersByEmail(slow.data!.email)).toHaveLength(1);
  });

  it("an after hook past the deadline delays the answer no longer; the command is applied", async () => {
    commandsTest.deadlineMs = 200;
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const revoke = ember.revoke;
    const { user } = await signedUp("cmd-after");
    const [s] = await onAuth(`SELECT "id" FROM "session" WHERE "userId" = ?`, user.id);
    ember.revoke = () => new Promise(() => {});
    try {
      const c = wire({ model: "session", op: "delete", where: byId(String(s!.id)) });
      expect(await apply([c])).toMatchObject([{ ok: true }]);
      // Its effect is committed: nothing is counted against it.
      expect(await failsOf(c.id)).toEqual([]);
      expect(await seenOf(c.id)).toHaveLength(1);
    } finally {
      ember.revoke = revoke;
    }
    expect(logged.mock.calls.flat().join(" ")).toContain("an after hook failed");
  });

  it("a hook that always throws: HookFailed after 10 tries and 10 minutes, then the pair moves on", async () => {
    const [bad, good] = [createUser(), createUser()];
    ember.userHook = async (_op, user) => {
      if (user.email === bad.data!.email) throw new Error("synthetic hook bug");
    };
    const ids = (await issue([bad, good])).map((c) => c.id);
    // Often enough, not for long enough: still transient, and the pair waits.
    await vi.waitFor(async () => expect(Number((await failsOf(ids[0]!))[0]?.n)).toBeGreaterThan(HOOK_FAILED_TRIES), { timeout: 10_000 });
    expect(await resultsOf(ids)).toEqual([[], []]);
    await onAuth(`UPDATE "_ember_auth_cmd_hook_fails" SET "since" = "since" - ? WHERE "id" = ?`, HOOK_FAILED_MS, ids[0]!);
    const [failed, ok] = await settled(ids);
    expect(failed).toMatchObject({ ok: false, error: { code: "HookFailed", message: expect.stringMatching(/user create\.before database hook of the app failed \d+ times over 10 minutes: synthetic hook bug/) } });
    expect(ok).toMatchObject({ ok: true });
    expect(await usersByEmail(bad.data!.email)).toEqual([]);
    expect(await seenOf(ids[0]!)).toHaveLength(1);
    expect(await failsOf(ids[0]!)).toEqual([]);
  });

  it("10 minutes but fewer than 10 tries is transient; the stored HookFailed answers a re-send even once the hook is fixed", async () => {
    const c = wire(createUser());
    ember.userHook = async () => Promise.reject(new Error("synthetic hook bug"));
    expect((await apply([c]))[0]).toMatchObject({ retry: expect.stringContaining("synthetic hook bug") });
    await onAuth(`UPDATE "_ember_auth_cmd_hook_fails" SET "since" = "since" - ?, "n" = ? WHERE "id" = ?`, HOOK_FAILED_MS, HOOK_FAILED_TRIES - 2, c.id);
    expect((await apply([c]))[0]).toHaveProperty("retry");
    const [failed] = await apply([c]);
    expect(codeOf(failed)).toBe("HookFailed");
    ember.userHook = null;
    expect((await apply([c]))[0]).toEqual(failed);
    expect(await usersByEmail(c.data.email)).toEqual([]);
  });

  it("a storage error or AUTH_BUSY passed on by a hook never counts; its own fetch's timeout and a constraint its own write broke do", async () => {
    const taken = newUser();
    await apply([wire({ model: "user", op: "create", data: taken })]);
    const db = () => getCurrentAdapter(null as never);
    const outcome = async (hook: () => Promise<unknown>) => {
      const c = wire(createUser());
      ember.userHook = async () => void (await hook());
      const [a] = await apply([c]);
      expect(a).toHaveProperty("retry");
      return (await failsOf(c.id)).length;
    };
    await onAuth(`ALTER TABLE "passkey" RENAME TO "passkey_away"`);
    try {
      expect(await outcome(async () => (await db()).findMany({ model: "passkey" })), "storage").toBe(0);
    } finally {
      await onAuth(`ALTER TABLE "passkey_away" RENAME TO "passkey"`);
    }
    expect(await outcome(async () => Promise.reject(new DOMException("synthetic", "TimeoutError"))), "timeout").toBe(1);
    expect(await outcome(async () => Promise.reject(new APIError("SERVICE_UNAVAILABLE", { code: AUTH_BUSY, message: "busy" }))), "busy").toBe(0);
    expect(await outcome(async () => (await db()).create({ model: "user", data: taken })), "constraint").toBe(1);
    expect(await outcome(async () => Promise.reject(new APIError("BAD_GATEWAY", { message: "5xx" }))), "5xx").toBe(1);
  });
});

/**
 * §5.5: the app shard restored to a point in time. Local workerd has no PITR, so the platform's part is played here as in
 * packages/runtime/test/restore.test.ts: the restore is scheduled on a fake, the database is put back to what it held at
 * the bookmark, the object restarts, and the real `restoreFinish` runs. The Auth DO is not restored.
 */
it("an app shard restored to an earlier point sends its commands again: one effect, the first result, one onComplete", async () => {
  type RestoreRpc = { bookmarkNow(shard: string, reason: string): Promise<{ bookmark: string }>; restorePrepare(shard: string, bookmark: string, label: string): Promise<{ undo: string; rows: unknown[]; nonce: string; instance: string }>; restoreFinish(shard: string, info: unknown): Promise<unknown> };
  const rpc = () => shard() as unknown as RestoreRpc;
  // The bookmark: the command written, not sent.
  let hold = true;
  commandGate.on = (call) => (hold ? Promise.reject(new Error("test: held")) : call.run());
  const [before, after] = [createUser(), createUser()];
  const [a] = await issue([before]);
  const { bookmark } = await rpc().bookmarkNow(SHARD, "manual:test");
  const pending = await onShard(`SELECT * FROM "_ember_auth_commands"`);
  expect(pending.map((r) => r.id)).toEqual([a!.id]);
  // After it: the command applied and recorded, and another one issued, applied and recorded.
  hold = false;
  const [first] = await settled([a!.id]);
  expect(first).toMatchObject({ ok: true, result: { id: a!.rowId } });
  const [b] = await issue([after]);
  await settled([b!.id]);

  await runInDurableObject(shard(), (_i, state) => {
    (state.storage as unknown as { onNextSessionRestoreBookmark(b: string): Promise<string> }).onNextSessionRestoreBookmark = async () => bookmark;
  });
  const prepared = await rpc().restorePrepare(SHARD, bookmark, "test");
  await runInDurableObject(shard(), (_i, state) =>
    state.storage.transactionSync(() => {
      const { sql } = state.storage;
      sql.exec(`DELETE FROM _ember_rt_meta WHERE k = 'restore_pending'`);
      sql.exec(`DELETE FROM "commandResults"`);
      for (const r of pending) sql.exec(`INSERT INTO "_ember_auth_commands" (${Object.keys(r).map((k) => `"${k}"`).join(", ")}) VALUES (${Object.keys(r).map(() => "?").join(", ")})`, ...Object.values(r));
    }),
  );
  await evictDurableObject(shard());
  const sent: string[] = [];
  commandGate.on = (call) => (sent.push(...call.batch.map((c) => c.id)), call.run());
  await rpc().restoreFinish(SHARD, { ...prepared, bookmark, label: "test" });

  expect(await settled([a!.id])).toEqual([first]);
  expect(sent).toEqual([a!.id]);
  expect(await usersByEmail(before.data!.email)).toHaveLength(1);
  // The command issued after the bookmark: unknown to the restored shard, its effect stays (the Auth DO was not restored).
  expect(await resultsOf([b!.id])).toEqual([[]]);
  expect(await usersByEmail(after.data!.email)).toHaveLength(1);
});

describe("retention and the cutoff (§5.2)", () => {
  it("a command past the cutoff that has no `seen` entry is CommandExpired and never applied", async () => {
    commandGate.on = () => Promise.reject(new Error("test: the Auth DO is down"));
    const old = createUser();
    const [c] = await issue([old]);
    await onShard(`UPDATE "_ember_auth_commands" SET "created_at" = ? WHERE "id" = ?`, Date.now() - COMMAND_CUTOFF_MS - 1000, c!.id);
    commandGate.on = undefined;
    const [r] = await settled([c!.id]);
    expect(r).toMatchObject({ ok: false, error: { code: "CommandExpired" } });
    expect(await usersByEmail(old.data!.email)).toEqual([]);
    expect(await seenOf(c!.id)).toHaveLength(1);
  });

  it("an old command that was applied still answers its stored result; one inside the cutoff applies", async () => {
    const c = wire(createUser(), { createdAt: Date.now() - COMMAND_CUTOFF_MS + 60_000 });
    const [first] = await apply([c]);
    expect(first).toMatchObject({ ok: true });
    expect(await apply([{ ...c, createdAt: Date.now() - COMMAND_CUTOFF_MS - 60_000 }])).toEqual([first]);
  });

  it("`seen` entries are pruned past the retention, not before", async () => {
    const [kept, gone] = [wire(createUser()), wire(createUser())];
    await apply([kept, gone]);
    await onAuth(`UPDATE "_ember_auth_cmd_seen" SET "at" = ? WHERE "id" = ?`, Date.now() - SEEN_RETENTION_MS + 60_000, kept.id);
    await onAuth(`UPDATE "_ember_auth_cmd_seen" SET "at" = ? WHERE "id" = ?`, Date.now() - SEEN_RETENTION_MS - 1000, gone.id);
    await apply([]);
    expect([(await seenOf(kept.id)).length, (await seenOf(gone.id)).length]).toEqual([1, 0]);
  });
});

it("stuckAuthCommands: a pair failing for 10 minutes is reported, never parked", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  type Status = { authCommands?: { pending: number; stuckAuthCommands: { target: number; since: number; head: string; error: string | null }[] } };
  const status = async () => (await runInDurableObject(shard(), (i) => (i as unknown as { status(): Status }).status())).authCommands!;
  let down = true;
  commandGate.on = (call) => (down ? Promise.reject(new Error("test: the Auth DO is down")) : call.run());
  const ids = (await issue([createUser(), createUser()])).map((c) => c.id);
  await vi.waitFor(async () => expect(await onShard(`SELECT "attempts" FROM "_ember_auth_cmd_pairs" WHERE "attempts" > 0`)).toHaveLength(1));
  expect(await status()).toMatchObject({ pending: 2, stuckAuthCommands: [] });
  const since = Date.now() - 11 * 60_000;
  await onShard(`UPDATE "_ember_auth_cmd_pairs" SET "failing_since" = ?`, since);
  expect(await status()).toMatchObject({ pending: 2, stuckAuthCommands: [{ target: 0, since, head: ids[0], error: expect.stringContaining("the Auth DO is down") }] });
  await vi.waitFor(() => expect(warn.mock.calls.flat().join("\n")).toContain("stuckAuthCommands: the commands to Auth shard 0"), { timeout: 5000 });
  down = false;
  expect((await settled(ids)).every((r) => r.ok)).toBe(true);
  expect(await status()).toMatchObject({ pending: 0, stuckAuthCommands: [] });
});

describe("what no source may do, checked in the Auth DO itself (whose rows a source may write: commands-tenant.test.ts)", () => {
  it.each(["org:acme", "user:u1", "global:main2", "global", "GLOBAL:MAIN", "system"])("a user's create from %s, with no ember.commands", async (source) => {
    const c = wire(createUser());
    const [a] = await apply([c], source);
    expect(codeOf(a)).toBe("CommandRefused");
    expect(await usersByEmail(c.data.email)).toEqual([]);
    // The refusal is that source's: the same id from `global:main` is another command (`seen` is by source and id).
    expect((await apply([c]))[0]).toMatchObject({ ok: true });
  });

  it("a mutation on another shard gets the refusal through onComplete", async () => {
    const c = createUser();
    const res = await SELF.fetch(`${ORIGIN}/api/mutation`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ fn: "app:issue", args: { commands: [c] }, shard: "org:acme" }) });
    const { value } = (await res.json()) as { value: { id: string }[] };
    const rows = () => sqlOn(env.SHARD.get(env.SHARD.idFromName("org:acme")))(`SELECT * FROM "commandResults"`);
    await vi.waitFor(async () => expect(JSON.stringify(await rows())).toContain("CommandRefused"), { timeout: 5000 });
    expect(JSON.stringify(await rows())).toContain(value[0]!.id);
    expect(await usersByEmail(c.data!.email)).toEqual([]);
  });

  // An allowlist: a plugin's credential table is refused without being named anywhere.
  it.each(["account", "verification", "twoFactor", "jwks", "passkey", "apikey", "deviceCode", "oauthAccessToken", "constructor", "nope"])("%s rows, whatever the operation", async (model) => {
    const out = await apply([
      wire({ model, op: "create", data: { id: "x" } }),
      wire({ model, op: "update", where: byId("x"), data: { value: "x" } }),
      wire({ model, op: "delete", where: byId("x") }),
      wire({ model, op: "deleteMany", where: [{ field: "userId", value: "x" }] }),
    ]);
    expect(out.map(codeOf)).toEqual(["CommandRefused", "CommandRefused", "CommandRefused", "CommandRefused"]);
  });

  it("a session create; its active org or team set where the user is no member; its token or user changed. Clearing and deleting work", async () => {
    const { user } = await signedUp("cmd-session");
    const [s] = await onAuth(`SELECT * FROM "session" WHERE "userId" = ?`, user.id);
    const where = byId(String(s!.id));
    const set = (data: Record<string, unknown>) => wire({ model: "session", op: "update", where, data });
    const out = await apply([
      wire({ model: "session", op: "create", data: { id: "s1", userId: user.id, token: "t", expiresAt: Date.now() + 60_000 } }),
      set({ activeOrganizationId: "some-org" }),
      set({ activeTeamId: "some-team" }),
      set({ activeOrganizationId: null, activeTeamId: "some-team" }),
      set({ token: "t" }),
      set({ userId: "other" }),
    ]);
    // Teams are off in this config, so `activeTeamId` is no field (with teams: commands-tenant.test.ts).
    expect(out.map(codeOf)).toEqual(["CommandRefused", "CommandRefused", "ValidationError", "ValidationError", "CommandRefused", "CommandRefused"]);
    expect(await onAuth(`SELECT * FROM "session" WHERE "userId" = ?`, user.id)).toEqual([s]);
    expect(await apply([set({ activeOrganizationId: null }), wire({ model: "session", op: "delete", where })])).toMatchObject([{ ok: true }, { ok: true }]);
    expect(await onAuth(`SELECT * FROM "session" WHERE "userId" = ?`, user.id)).toEqual([]);
  });

  it("an id change", async () => {
    expect(codeOf((await apply([wire({ model: "user", op: "update", where: byId("x"), data: { id: "y" } })]))[0])).toBe("ValidationError");
  });

  it("a malformed batch is a failed call, not a result", async () => {
    await expect(apply([{ ...wire(createUser()), op: "upsert" }])).rejects.toThrow("malformed");
    await expect(apply([wire(createUser())], "")).rejects.toThrow("no source");
  });
});
