/**
 * An integer id (`generateId: "serial"`) is never given twice, on the real Auth object: by each way to delete, after a
 * restart, on an object from before the floors, and after a restore. Synthetic data only.
 */
import { env, evictDurableObject, runInDurableObject } from "cloudflare:test";
import type { AuthCommandIn, AuthCommandOut } from "../../src/commands.ts";
import { GAP, GAP_MANY, ID_FLOOR_TABLE, idFloorDDL, LEAST_MS, RATE, RATE_MANY } from "../../src/id-floor.ts";
import type { AuthRpc, DeferredAuthClass } from "../../src/worker.ts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { bootIdFloorsBefore1145 } from "../node/id-floor-before-1145.ts";
import { ORIGIN, password, rnd } from "./helpers.ts";
import { generations, serialInit, tenantOne, tenantSerial } from "./worker.ts";

type Row = Record<string, unknown>;
const NAME = "auth";
/** One step up, less than a minute after the last (#1145). */
const SHORT = (LEAST_MS / 1_000) * RATE;
const stub = () => env.AUTH_TENANT_SERIAL.get(env.AUTH_TENANT_SERIAL.idFromName(NAME));
const sql = (q: string, ...args: SqlStorageValue[]) => runInDurableObject(stub(), (_i, s) => s.storage.sql.exec(q, ...args).toArray() as Row[]);
/** The object starts again; `boot`: its boot is over. */
const restart = async () => {
  await evictDurableObject(stub());
  await sql("SELECT 1");
};
/** What a restore does: the rows of `at` are back, and the platform moves the bookmark's first field. */
const rowsOf = async (...tables: string[]) => Object.fromEntries(await Promise.all(tables.map(async (t) => [t, await sql(`SELECT * FROM "${t}"`)] as const)));
async function restore(at: Record<string, Row[]>, generation: string) {
  await runInDurableObject(stub(), (_i, s) => {
    const { sql } = s.storage;
    const triggers = sql.exec(`SELECT name, sql FROM sqlite_master WHERE type = 'trigger'`).toArray();
    for (const t of triggers) sql.exec(`DROP TRIGGER "${t.name}"`);
    for (const t of Object.keys(at).reverse()) sql.exec(`DELETE FROM "${t}"`);
    for (const [t, rows] of Object.entries(at)) for (const r of rows) sql.exec(`INSERT INTO "${t}" (${Object.keys(r).map((k) => `"${k}"`).join(", ")}) VALUES (${Object.keys(r).map(() => "?").join(", ")})`, ...(Object.values(r) as SqlStorageValue[]));
    for (const t of triggers) sql.exec(String(t.sql));
  });
  generations.set(NAME, generation);
  await restart();
}

let calls = 0;
async function call(path: string, token: string | null, body: unknown): Promise<any> {
  const res = (await tenantSerial.fetch(new Request(`${ORIGIN}/api/auth${path}`, { method: "POST", headers: { "content-type": "application/json", origin: ORIGIN, "cf-connecting-ip": `203.0.113.${++calls % 250}`, ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) }), env as never))!;
  const text = await res.text();
  expect(res.status, `${path}: ${text}`).toBe(200);
  return JSON.parse(text);
}
async function person() {
  const { user, token } = await call("/sign-up/email", null, { email: `floor-${rnd()}@example.test`, password, name: "Synthetic" });
  return { id: Number(user.id), token: token as string };
}
const organization = async (token: string) => Number((await call("/organization/create", token, { name: "Synthetic", slug: `floor-${rnd()}` })).id);
const top = async (table: string) => Number((await sql(`SELECT MAX("id") AS id FROM "${table}"`))[0]!.id ?? 0);
const command = async (model: string, id: number) => {
  const c = { id: crypto.randomUUID().replaceAll("-", ""), model, op: "delete", where: [{ field: "id", value: String(id) }], data: {}, createdAt: Date.now() } as AuthCommandIn;
  const [a] = (await (stub() as unknown as AuthRpc).applyCommands("global:main", [c])) as AuthCommandOut[];
  expect(a).toMatchObject({ ok: expect.anything() });
};
const adapter = (run: (a: { deleteMany(o: object): Promise<number> }) => Promise<unknown>) =>
  runInDurableObject(stub(), async (i) => run((await (i as unknown as { auth: { $context: Promise<{ adapter: never }> } }).auth.$context).adapter));

afterEach(() => {
  vi.restoreAllMocks();
  delete serialInit.run;
});

/** Each deletes the row it is given, the newest of its table. */
const WAYS: Array<[string, (table: "user" | "organization", id: number, token: string) => Promise<unknown>]> = [
  ["the API", (table, id, token) => (table === "organization" ? call("/organization/delete", token, { organizationId: String(id) }) : adapter(async (a) => (a as unknown as { delete(o: object): Promise<void> }).delete({ model: "user", where: [{ field: "id", value: String(id) }] })))],
  ["deleteMany", (table, id) => adapter((a) => a.deleteMany({ model: table, where: [{ field: "id", value: [String(id)], operator: "in" }] }))],
  ["raw SQL", (table, id) => sql(`DELETE FROM "${table}" WHERE "id" = ?`, id)],
  ["a command", (table, id) => command(table, id)],
];
describe.each(WAYS)("the newest row deleted by %s", (_, del) => {
  it.each([false, true])("its id is not the next one's (a restart between: %s)", async (again) => {
    const owner = await person();
    const org = await organization(owner.token);
    await del("organization", org, owner.token);
    if (again) await restart();
    const next = await organization(owner.token);
    expect(next).toBe(org + 1);
    const user = await person();
    await del("user", user.id, user.token);
    if (again) await restart();
    expect((await person()).id).toBe(user.id + 1);
  });
});

it("a cascade: the rows that go with their user or their organization", async () => {
  const owner = await person();
  await organization(owner.token);
  const was = { member: await top("member"), session: await top("session"), account: await top("account") };
  await sql(`DELETE FROM "user" WHERE "id" = ?`, owner.id);
  expect([await top("member") < was.member, await top("session") < was.session, await top("account") < was.account]).toEqual([true, true, true]);
  const next = await person();
  await organization(next.token);
  expect({ member: await top("member"), session: await top("session"), account: await top("account") }).toEqual({ member: was.member + 1, session: was.session + 1, account: was.account + 1 });
});

it("a signing key's kid is not the next one's, whatever deletes its row", async () => {
  type A = { create(o: object): Promise<{ id: string }>; delete(o: object): Promise<void>; deleteMany(o: object): Promise<number> };
  const add = () => adapter((a) => (a as unknown as A).create({ model: "jwks", data: { publicKey: "{}", privateKey: "x", createdAt: new Date(0), expiresAt: new Date(0) } })) as Promise<{ id: string }>;
  const where = (id: string) => ({ model: "jwks", where: [{ field: "id", value: id }] });
  let { id } = await add();
  for (const del of [
    () => sql(`DELETE FROM "jwks" WHERE "id" = ?`, Number(id)),
    () => adapter((a) => (a as unknown as A).delete(where(id))),
    () => adapter((a) => a.deleteMany(where(id))),
  ]) {
    await del();
    const next = (await add()).id;
    expect(Number(next)).toBe(Number(id) + 1);
    id = next;
  }
  // A recovery moves rows out with no delete, and keeps the highest kid here.
  await sql(`INSERT OR REPLACE INTO "_ember_auth_meta" ("key", "value") VALUES ('jwks_id_floor', ?)`, String(Number(id) + 5));
  const after = (await add()).id;
  expect(Number(after)).toBe(Number(id) + 6);
  await sql(`DELETE FROM "jwks" WHERE "id" IN (?, ?)`, Number(id), Number(after));
});

it("a delete writes one row more, and only for the newest of the table", async () => {
  const people = [await person(), await person(), await person()];
  const written = (q: string, ...args: SqlStorageValue[]) => runInDurableObject(stub(), (_i, s) => {
    const c = s.storage.sql.exec(q, ...args);
    c.toArray();
    return c.rowsWritten;
  });
  const [older, newest] = [people[1]!, people[2]!].map((p) => p.id) as [number, number];
  const sessionOf = async (user: number) => Number((await sql(`SELECT "id" FROM "session" WHERE "userId" = ?`, user))[0]!.id);
  const [a, b] = [await sessionOf(older), await sessionOf(newest)];
  const one = await written(`DELETE FROM "session" WHERE "id" = ?`, a);
  expect(await written(`DELETE FROM "session" WHERE "id" = ?`, b)).toBe(one + 1);
  // All of them at once: one row, not one each.
  const last = await top("session");
  await sql(`UPDATE "${ID_FLOOR_TABLE}" SET "id" = 0 WHERE "model" = 'session'`);
  await sql(`DELETE FROM "session"`);
  expect(await sql(`SELECT "id" FROM "${ID_FLOOR_TABLE}" WHERE "model" = 'session'`)).toEqual([{ id: last }]);
});

it("an object from before the floors: its first boot takes the highest id that anything still shows", async () => {
  const [owner, gone] = [await person(), await person()];
  const org = await organization(owner.token);
  await sql(`UPDATE "session" SET "activeOrganizationId" = ? WHERE "userId" = ?`, String(org + 7), owner.id);
  await sql(`DELETE FROM "user" WHERE "id" = ?`, gone.id);
  await runInDurableObject(stub(), (_i, s) => {
    const { sql } = s.storage;
    for (const t of sql.exec(`SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE '${ID_FLOOR_TABLE}%'`).toArray()) sql.exec(`DROP TRIGGER "${t.name}"`);
    sql.exec(`DROP TABLE "${ID_FLOOR_TABLE}"`);
    sql.exec(`DELETE FROM "_ember_auth_meta" WHERE "key" = 'id_floor'`);
  });
  await restart();
  // The session's active organization was deleted with an earlier release; the user deleted last left no trace.
  expect(await organization(owner.token)).toBe(org + 8);
  expect((await person()).id).toBe(gone.id);
});

it("a restore: the ids given since are not given again, and a start without one skips none", async () => {
  const warned = vi.spyOn(console, "warn");
  const owner = await person();
  const org = await organization(owner.token);
  const at = await rowsOf("user", "account", "session", "organization", "member", ID_FLOOR_TABLE, "_ember_auth_meta");
  // What the restore takes back.
  const [lost, lostUser] = [await organization(owner.token), (await person()).id];
  const session = await top("session");
  await restore(at, "00000002");
  expect(await top("organization")).toBe(org);
  expect(warned.mock.calls.filter(([m]) => /may have been restored/.test(String(m)))).toHaveLength(1);
  const [next, nextUser] = [await organization(owner.token), await person()];
  expect([next, nextUser.id]).toEqual([lost + 2 * GAP, lostUser + 2 * GAP]); // From 0 to 2.
  expect(await top("session")).toBeGreaterThanOrEqual(session + GAP_MANY - 2);
  await restart();
  await restart();
  expect([await organization(owner.token), (await person()).id]).toEqual([next + 1, nextUser.id + 1]);
  // The same time again: not the ids given since the first restore either.
  await restore(at, "00000003");
  expect([await organization(owner.token), (await person()).id]).toEqual([next + GAP, nextUser.id + GAP]);
  // It cannot be read, where it could: once. Read again, and still the same: none. One step up from there: by the time.
  for (const [g, skipped] of [[null, GAP], [null, 0], ["00000003", 0], ["00000004", SHORT]] as const) {
    const before = (await person()).id;
    generations.set(NAME, g);
    await restart();
    expect([g, (await person()).id - before - 1]).toEqual([g, skipped]);
  }
});

describe("imported rows, which bring ids of their own", () => {
  const load = (user: Row[], account: Row[] = []) => (stub() as unknown as AuthRpc).importAuthTables({ tables: { user, account } });
  const old = (id: number, more: Row = {}) => ({ id, name: "Imported", email: `old-${id}-${rnd()}@example.test`, emailVerified: true, createdAt: "2020-01-01T00:00:00.000Z", updatedAt: "2020-01-01T00:00:00.000Z", ...more });
  /** Each restore is one step up from the time it goes back to. */
  const [BEFORE, AFTER] = ["00000100", "00000101"];
  const again = (at: Record<string, Row[]>) => restore(at, AFTER);
  const TABLES = ["user", "account", "session", ID_FLOOR_TABLE, "_ember_auth_meta"];

  it("a restore to before an import whose ids are further than the gap goes on among them; once a row above them is there again, above it", async () => {
    await person(); // it runs
    generations.set(NAME, BEFORE);
    await restart();
    const last = (await person()).id;
    const at = await rowsOf(...TABLES);
    // The gap ends in the middle of these two: the distance counts, not how many rows there are.
    const users = [old(last + SHORT - 20), old(last + 2 * SHORT)];
    const highest = users[1]!.id;
    expect(await load(users)).toMatchObject({ ok: true, imported: { user: 2 } });
    const since = (await person()).id;
    expect(since).toBe(highest + 1);

    // What stays open: the object cannot know of rows that no row, floor or record shows any more.
    await again(at);
    const next = (await person()).id;
    expect([next > users[0]!.id, next < highest]).toEqual([true, true]);

    // The remedy, by the import again or by one row alone.
    await again(at);
    expect(await load(users)).toMatchObject({ ok: true, imported: { user: 2 } });
    expect((await person()).id).toBeGreaterThan(highest);
    await again(at);
    expect(await load([old(since + 1)])).toMatchObject({ ok: true });
    expect((await person()).id).toBe(since + 2);
    // Also once that row is gone.
    await sql(`DELETE FROM "user" WHERE "id" > ?`, since);
    expect((await person()).id).toBe(since + 3);
  });

  it("an import that meets an id with another person under it skips that row, and its answer and the log name the id", async () => {
    const warned = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const taken = (await person()).id;
    const mine = old(taken + 11);
    expect(await load([mine])).toEqual({ ok: true, imported: { user: 1 }, skipped: 0 });
    expect(await load([old(taken), mine, old(taken + 12)])).toEqual({ ok: true, imported: { user: 1 }, skipped: 2, maybeTaken: { user: [String(taken)] } });
    expect(warned.mock.calls.map(([m]) => String(m)).filter((m) => /an import skipped/.test(m))).toEqual([expect.stringMatching(new RegExp(`: user "${taken}"\\. Each may be the same one`))]);
    expect(await (stub() as unknown as AuthRpc).importUsers({ users: [old(taken)] })).toEqual({ ok: true, users: 0, accounts: 0, skipped: 1, maybeTaken: { user: [String(taken)] } });
    // The accounts of that user that this call wrote are named too: they are the other person's now.
    const account = (id: number, userId: number) => ({ id, userId, accountId: String(userId), providerId: "credential", createdAt: "2020-01-01T00:00:00.000Z", updatedAt: "2020-01-01T00:00:00.000Z" });
    const rows = { users: [old(taken), mine], accounts: [account(taken + 500, taken), account(taken + 501, mine.id)] };
    expect(await (stub() as unknown as AuthRpc).importUsers(rows)).toEqual({ ok: true, users: 0, accounts: 2, skipped: 2, maybeTaken: { user: [String(taken)] }, dependents: { account: [String(taken + 500)] } });
    expect(warned.mock.calls.map(([m]) => String(m)).at(-1)).toMatch(new RegExp(`theirs now: account "${taken + 500}"$`));
  });
});

it("a start a step up skips what the object can have made since the last one; a rollback takes whole gaps, as this version does after it", async () => {
  const floors = async () => Object.fromEntries((await sql(`SELECT "model", "id", "at", "skipped" FROM "${ID_FLOOR_TABLE}" WHERE "model" IN ('user', 'session')`)).map((r) => [r.model, r])) as Record<string, Row>;
  const kept = async () => JSON.parse(String((await sql(`SELECT "value" FROM "_ember_auth_meta" WHERE "key" = 'id_floor'`))[0]!.value)) as { field: string; steps: number; time?: number };
  const field = (n: number) => n.toString(16).padStart(8, "0");
  const { steps, field: was, time } = await kept();
  const from = Number.parseInt(was, 16);
  const before = await floors();
  // An hour asleep.
  await sql(`UPDATE "_ember_auth_meta" SET "value" = json_set("value", '$.time', ?) WHERE "key" = 'id_floor'`, time! - 3_600_000);
  generations.set(NAME, field(from + 1));
  await restart();
  const after = await floors();
  for (const [model, rate] of [["user", RATE], ["session", RATE_MANY]] as const) {
    const skipped = Number(after[model]!.skipped) - Number(before[model]!.skipped);
    // By the object's own clock: an hour, and the time that this test has taken.
    expect([model, skipped >= 3_600 * rate, skipped < 3_900 * rate, after[model]!.at]).toEqual([model, true, true, steps + 1]);
  }
  // The version before, on this object's own SQL, as its boot: a step, and the trigger takes it to the line.
  await runInDurableObject(stub(), async (i, s) => {
    const { options } = i as unknown as { options: Parameters<typeof idFloorDDL>[0] };
    s.storage.transactionSync(() => bootIdFloorsBefore1145(s.storage.sql, options, true, field(from + 2)));
  });
  const line = (n: number) => ({ user: n * GAP, session: n * GAP_MANY });
  const skippedNow = async () => Object.fromEntries(Object.entries(await floors()).map(([m, r]) => [m, r!.skipped]));
  expect([await skippedNow(), await kept()]).toEqual([line(steps + 2), { field: field(from + 2), steps: steps + 2 }]);
  const rolledBack = Number((await floors()).user!.id);
  expect(rolledBack).toBeGreaterThanOrEqual(Number(after.user!.id) + GAP);
  // This one again, a step up: it has no time to go by.
  generations.set(NAME, field(from + 3));
  await restart();
  expect(await skippedNow()).toEqual(line(steps + 3));
  expect((await person()).id).toBeGreaterThan(rolledBack + GAP);
});

describe("what a plugin creates and deletes in its `init`, which runs before the boot is over", () => {
  /** An object of its own; `made`: the ids that the last start's `init` gave, one alone and one in a transaction. */
  const object = (name: string) => {
    const s = () => env.AUTH_TENANT_SERIAL.get(env.AUTH_TENANT_SERIAL.idFromName(name));
    const user = () => ({ model: "user", data: { name: "Synthetic", email: `init-${rnd()}@example.test`, emailVerified: false, createdAt: new Date(), updatedAt: new Date() } });
    type A = { create(o: object): Promise<{ id: string }>; delete(o: object): Promise<void>; deleteMany(o: object): Promise<number>; consumeOne(o: object): Promise<unknown>; transaction<R>(fn: (a: A) => Promise<R>): Promise<R> };
    let made: number[] = [];
    return {
      run: <R>(fn: (sql: SqlStorage) => R) => runInDurableObject(s(), (_i, state) => fn(state.storage.sql)),
      /** `del`: how its `init` deletes the user of this id first. */
      async start(init = true, del?: readonly ["delete" | "deleteMany" | "consumeOne", number], first: "alone" | "together" = "alone"): Promise<number[]> {
        await evictDurableObject(s()).catch(() => undefined);
        made = [];
        if (init) serialInit.run = async ({ adapter }) => {
          const a = adapter as A;
          if (del) await a[del[0]]({ model: "user", where: [{ field: "id", value: String(del[1]) }] });
          const alone = async () => made.push(Number((await a.create(user())).id));
          const together = async () => made.push(Number((await a.transaction((tx) => tx.create(user()))).id));
          for (const make of first === "alone" ? [alone, together] : [together, alone]) await make();
        };
        await runInDurableObject(s(), async (i) => void (await (i as unknown as { auth: { $context: Promise<unknown> } }).auth.$context));
        delete serialInit.run;
        return made;
      },
    };
  };

  it.each(["alone", "together"] as const)("on a new object, on one from before the floors, and after a restore: above every id given (first %s)", async (first) => {
    const o = object(`init-floor-${first}`);
    const start = () => o.start(true, undefined, first);
    generations.set(`init-floor-${first}`, "00000000");
    expect(await start()).toEqual([1, 2]);
    await o.run((sql) => {
      for (const t of sql.exec(`SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE '${ID_FLOOR_TABLE}%'`).toArray()) sql.exec(`DROP TRIGGER "${t.name}"`);
      sql.exec(`DROP TABLE "${ID_FLOOR_TABLE}"`);
      sql.exec(`DELETE FROM "_ember_auth_meta" WHERE "key" = 'id_floor'`);
      sql.exec(`INSERT INTO "verification" ("id", "identifier", "value", "expiresAt", "createdAt", "updatedAt") VALUES (1, 'x', '6', '', '', '')`);
    });
    expect(await start()).toEqual([7, 8]);
    await o.run((sql) => sql.exec(`DELETE FROM "user" WHERE "id" = 8`));
    expect(await start()).toEqual([9, 10]);
    generations.set(`init-floor-${first}`, "00000001");
    expect(await start()).toEqual([11 + SHORT, 12 + SHORT]);
    expect(await o.start(false)).toEqual([]);
  });

  it("a transaction of its own takes nothing of the start back when it fails, and holds none up (an object that starts as `lazy.ts` starts it)", async () => {
    generations.set("init-lazy", "00000000");
    const o = object("init-lazy");
    await o.start(false);
    generations.set("init-lazy", "00000003");
    const seen: unknown[] = [];
    serialInit.run = async ({ adapter }) => {
      const a = adapter as { create(o: object): Promise<{ id: string }>; transaction(fn: (tx: { create(o: object): Promise<{ id: string }> }) => Promise<never>): Promise<never> };
      const data = { name: "Synthetic", email: `init-${rnd()}@example.test`, emailVerified: false, createdAt: new Date(), updatedAt: new Date() };
      await a.transaction(async (tx) => {
        seen.push(Number((await tx.create({ model: "user", data })).id));
        throw new Error("test: the plugin's own");
      }).catch((e: Error) => seen.push(e.message));
    };
    const s = env.AUTH_TENANT_SERIAL.get(env.AUTH_TENANT_SERIAL.idFromName("init-lazy"));
    await runInDurableObject(s, (_i, state) => state.blockConcurrencyWhile(async () => {
      const inner = new (tenantSerial.Auth as unknown as DeferredAuthClass)(state, env as never, { deferBoot: true });
      await inner.boot();
    }));
    await vi.waitFor(() => expect(seen).toEqual([3 * GAP + 1, "test: the plugin's own"]));
    expect(await o.run((sql) => sql.exec(`SELECT "id", "at" FROM "${ID_FLOOR_TABLE}" WHERE "model" = 'user'`).toArray())).toEqual([{ id: 3 * GAP, at: 3 }]);
  });

  it.each(["delete", "deleteMany", "consumeOne"] as const)("%s of the newest row, at the first start with the floors: its id is not given again", async (how) => {
    const o = object(`init-${how}`);
    generations.set(`init-${how}`, "00000000");
    expect(await o.start()).toEqual([1, 2]);
    await o.run((sql) => {
      for (const t of sql.exec(`SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE '${ID_FLOOR_TABLE}%'`).toArray()) sql.exec(`DROP TRIGGER "${t.name}"`);
      sql.exec(`DROP TABLE "${ID_FLOOR_TABLE}"`);
      sql.exec(`DELETE FROM "_ember_auth_meta" WHERE "key" = 'id_floor'`);
    });
    expect(await o.start(true, [how, 2])).toEqual([3, 4]);
  });
});

it("text ids: no table, no trigger", async () => {
  const text = env.AUTH_TENANT_ONE.get(env.AUTH_TENANT_ONE.idFromName(NAME));
  await tenantOne.api("signUpEmail", { body: { email: `floor-${rnd()}@example.test`, password, name: "Synthetic" } }, env as never).catch(() => undefined);
  expect(await runInDurableObject(text, (_i, s) => s.storage.sql.exec(`SELECT name FROM sqlite_master WHERE name LIKE '${ID_FLOOR_TABLE}%' UNION ALL SELECT "key" FROM "_ember_auth_meta" WHERE "key" LIKE 'id_floor%'`).toArray())).toEqual([]);
});
