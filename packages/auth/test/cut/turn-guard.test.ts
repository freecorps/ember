// The Auth object's own transactions have the guard against half-saved ones (docs/design/partial-writes.md §3, #493): its
// boot, its keys, the directory of an Auth shard, and the commands, each stopped at every one of its
// writes as a kill by the memory limit would. The same sweep without the guard must fail. (Better Auth's own writes run in
// `storage.transaction`, which needs no guard; the objects of the runtime: packages/runtime/test/turn-guard-objects.test.ts.)
import { env, evictDurableObject, runInDurableObject } from "cloudflare:test";
import { GUARD_OPEN } from "@freecorps/ember-server/turn-guard";
import { afterAll, describe, expect, it, vi } from "vitest";
import { cutObject, freshOf, rowsWrittenBy, sweepObject, type OwnTurn } from "../../../runtime/test/cut-objects.ts";
import type { DeferredAuthClass } from "../../src/worker.ts";
import { importPlaceKey, place } from "../../src/routing.ts";
import { mergeStatus, type AuthShardStatus } from "../../src/shards/admin.ts";
import { GENERATION_META } from "../../src/reencrypt.ts";
import { wrap } from "../../src/refresh/keys.ts";
import { auth, refreshAuth, ROTATED_SECRET, shardsAuth, shardsOffAuth, SHARDS_PLACE_KEY } from "../worker.ts";

const box = () => freshOf(env.SQLBOX as never);
const bindings = env as unknown as Record<string, unknown>;
/** An Auth object over another object's storage, which arms no alarm of its own. */
const authOn = (a: { Auth: unknown }, s: DurableObjectState, e: Record<string, unknown> = bindings) => new (a.Auth as DeferredAuthClass)(s, e as never, { deferBoot: true });
const ROTATED = { ...bindings, EMBER_AUTH_SECRET_R1: ROTATED_SECRET };
/** Auth shard `k` of 4: the namespace says that this object is. */
const shardOn = (s: DurableObjectState, k = 1) => {
  const ns = env.AUTH_SHARDS;
  const name = k ? `auth:${k}` : "auth";
  return authOn(shardsAuth, s, { ...bindings, AUTH_SHARDS: { idFromName: (n: string) => (n === name ? s.id : ns.idFromName(n)), get: (id: DurableObjectId) => ns.get(id) } });
};
const booted = async <A extends { boot(): Promise<void> }>(a: A): Promise<A> => (await a.boot(), a);
/** An email whose directory shard is 1. */
const emailAt1 = async () => {
  const key = await importPlaceKey(SHARDS_PLACE_KEY);
  for (let i = 0; ; i++) if ((await place(key, `email:${i}@cut.test`)) % 4 === 1) return `${i}@cut.test`;
};

const GUARDS = ["_ember_one_member_ins", "_ember_one_member_upd", "_ember_team_stays"];
const guards = (s: DurableObjectState) => s.storage.sql.exec("SELECT name FROM sqlite_master WHERE type = 'trigger' ORDER BY name").toArray().map((r) => String(r.name)).filter((t) => GUARDS.includes(t));
const dropGuards = (s: DurableObjectState) => guards(s).forEach((t) => s.storage.sql.exec(`DROP TRIGGER "${t}"`));

const turns: Record<string, OwnTurn> = {
  "the first boot": { units: ["schema", "_ember_auth_meta schema", "_ember_auth_meta", "schema"], stub: box, run: (_i, s) => booted(authOn(auth, s)) },
  "the first boot, with the feed": { units: ["schema", "_ember_auth_meta schema", "_ember_auth_meta", "_ember_auth_meta schema", "_ember_auth_meta", "_ember_auth_meta"], stub: box, run: (_i, s) => booted(authOn(refreshAuth, s)) },
  "an Auth shard's first boot": { units: ["schema", "_ember_auth_meta", "_ember_auth_meta schema", "_ember_auth_meta", "_ember_auth_ref_v schema", "_ember_auth_meta", "alarm"], stub: box, run: (_i, s) => booted(shardOn(s)) },
  "a boot over tables older than their guards": {
    units: ["schema"],
    stub: box,
    setup: async (_i, s) => (await booted(authOn(auth, s)), dropGuards(s)),
    run: (_i, s) => booted(authOn(auth, s)),
  },
  "a key rotation": {
    units: ["_ember_auth_invalidations _ember_auth_meta jwks sqlite_sequence", "jwks"],
    stub: box,
    setup: async (_i, s) => void (await (await booted(authOn(refreshAuth, s))).rotateJwks()),
    run: async (_i, s) => void (await (await booted(authOn(refreshAuth, s))).rotateJwks({ emergency: true })),
  },
  "values encrypted again under the newest secret (#299)": {
    units: ["_ember_auth_meta", "alarm", "twoFactor", "alarm", "twoFactor", "alarm", "alarm", "alarm", "_ember_auth_meta"], // each column (two of `account` have nothing), the alarm for the next turn, and what each whole look found
    stub: box,
    setup: async (_i, s) => {
      await booted(authOn(auth, s, ROTATED));
      const { sql } = s.storage;
      sql.exec(`INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt") VALUES ('u', 'U', 'u@cut.test', 1, '2026-01-01', '2026-01-01')`);
      for (const id of ["a", "b"]) sql.exec(`INSERT INTO "twoFactor" ("id", "secret", "backupCodes", "userId") VALUES (?, ?, ?, 'u')`, id, await wrap(String(bindings.EMBER_AUTH_SECRET), id), await wrap(String(bindings.EMBER_AUTH_SECRET), "[]"));
      sql.exec(`UPDATE "_ember_auth_meta" SET "value" = json_set(json_remove("value", '$.look'), '$.at', 0) WHERE "key" = ?`, GENERATION_META);
    },
    run: async (_i, s) => {
      const a = await booted(authOn(auth, s, ROTATED));
      for (let turn = 0; turn < 5; turn++) await a.alarm!();
      expect((await a.authStatus()).encrypted!.state).toBe("done");
    },
  },
  "a directory reservation": {
    units: ["_ember_auth_dir _ember_auth_dir_seen"],
    stub: box,
    setup: (_i, s) => booted(shardOn(s)),
    run: async (_i, s) => expect(await (await booted(shardOn(s))).reserve({ kind: "email", key: await emailAt1(), home: 2, r: "r1", owner: null, sentAt: Date.now() })).toBe("grant"),
  },
  "a command that can never run": {
    units: ["schema", "schema", "schema", "schema", "_ember_auth_cmd_seen"],
    stub: box,
    setup: (_i, s) => booted(authOn(auth, s)),
    run: async (_i, s) => expect(await (await booted(authOn(auth, s))).applyCommands("org:a", [{ id: "c1", model: "nope", op: "create", where: [], data: {}, createdAt: Date.now() }])).toMatchObject([{ ok: false }]),
  },
};

it("a boot stopped at any of its writes leaves no `member` or `team` table without its triggers, and the next one completes an older table's (#611)", async () => {
  const boot = (_i: unknown, s: DurableObjectState) => booted(shardOn(s)); // its app has teams
  for (const older of [false, true]) {
    let [cuts, without] = [0, 0];
    for (let at = 0; ; at++) {
      const stub = box();
      if (older) await runInDurableObject(stub(), async (i, s) => (await boot(i, s), dropGuards(s)));
      if (!(await cutObject(stub, boot, at)).cut) break;
      cuts++;
      await runInDurableObject(stub(), async (i, s) => {
        const table = s.storage.sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name IN ('member', 'team')").toArray().length > 0;
        if (table && guards(s).length < GUARDS.length) without++;
        await boot(i, s); // before any request
        expect(guards(s)).toEqual(GUARDS);
      });
    }
    expect(cuts).toBeGreaterThan(3);
    if (older) expect(without).toBeGreaterThan(0);
    else expect(without).toBe(0);
  }
});

// `src/active-org.ts`: its trigger is on `member`, or at N > 1 on the mirror's rows, and comes with that table.
it.each([
  ["at N = 1", "member", (s: DurableObjectState) => booted(authOn(shardsOffAuth, s))],
  ["on an Auth shard", "_ember_auth_memberships", (s: DurableObjectState) => booted(shardOn(s))],
] as const)("the trigger that clears the active organization, %s: a boot stopped at any write leaves no new table without it, the next one makes it, and the one after writes nothing", async (_n, table, boot) => {
  const TRIGGER = "_ember_active_org";
  // With what it writes down, and the two triggers that keep that: all of them or none.
  const PARTS = [["TRIGGER", `${TRIGGER}_u`], ["TRIGGER", `${TRIGGER}_d`], ["TABLE", `${TRIGGER}_ended`]] as const;
  const on = (s: DurableObjectState) => {
    const has = (name: string) => s.storage.sql.exec("SELECT tbl_name AS t FROM sqlite_master WHERE name = ?", name).toArray().map((r) => r.t);
    const parts = PARTS.filter(([, name]) => has(name).length).length;
    return parts === (has(TRIGGER).length ? PARTS.length : 0) ? has(TRIGGER) : ["torn"];
  };
  for (const older of [false, true]) {
    let cuts = 0;
    for (let at = 0; ; at++) {
      const stub = box();
      // As a version before it left the object.
      if (older) await runInDurableObject(stub(), async (_i, s) => {
        await boot(s);
        for (const [kind, name] of [["TRIGGER", TRIGGER], ...PARTS]) s.storage.sql.exec(`DROP ${kind} "${name}"`);
      });
      const { cut } = await cutObject(stub, (_i, s) => boot(s), at);
      await runInDurableObject(stub(), async (_i, s) => {
        const there = s.storage.sql.exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?", table).toArray().length > 0;
        if (!older || !cut) expect(on(s), `stopped at write ${at}`).toEqual(there ? [table] : []);
        await boot(s); // before any request
        expect(on(s)).toEqual([table]);
        expect(await rowsWrittenBy(s.storage, () => boot(s))).toBe(0);
      });
      if (!cut) break;
      cuts++;
    }
    expect(cuts).toBeGreaterThan(3);
  }
});

it("a transaction of the Auth object saved halfway: it goes on, and its status says so from then on (#493)", async () => {
  const quiet = vi.spyOn(console, "error").mockImplementation(() => undefined);
  const stub = box();
  const run = <T>(fn: (s: DurableObjectState) => T | Promise<T>) => runInDurableObject(stub(), (_i, s) => fn(s));
  const from = Date.now();
  await run(async (s) => {
    expect(await (await booted(authOn(auth, s))).authStatus()).not.toHaveProperty("savedHalfway");
    s.storage.sql.exec(GUARD_OPEN);
    s.storage.sql.exec("PRAGMA defer_foreign_keys = OFF"); // forgets the violation, as nothing should
  });
  let first: unknown;
  for (let i = 0; i < 2; i++) {
    await evictDurableObject(stub());
    await run(async (s) => {
      const a = await booted(authOn(auth, s));
      const { savedHalfway } = await a.authStatus();
      expect(savedHalfway).toMatchObject({ times: 1 });
      expect(savedHalfway!.first).toBeGreaterThanOrEqual(from);
      expect(savedHalfway).toEqual((first ??= savedHalfway));
      await a.rotateJwks(); // a guarded transaction, which clears the mark
    });
  }
  expect(quiet.mock.calls.filter((c) => /a transaction of the Auth object was saved halfway/.test(String(c[0])))).toHaveLength(2);
  quiet.mockRestore();
});

it("an Auth shard that serves nothing (its boot was refused) says too that a transaction was saved halfway (#493)", async () => {
  const quiet = vi.spyOn(console, "error").mockImplementation(() => undefined);
  const stub = box();
  const run = <T>(fn: (s: DurableObjectState) => T | Promise<T>) => runInDurableObject(stub(), (_i, s) => fn(s));
  await run(async (s) => {
    await booted(shardOn(s));
    s.storage.sql.exec(`UPDATE "_ember_auth_meta" SET "value" = json_set("value", '$.n', 8) WHERE "key" = 'shards'`); // first booted with another N
    expect(await (await booted(shardOn(s))).authStatus()).not.toHaveProperty("savedHalfway");
    s.storage.sql.exec(GUARD_OPEN);
    s.storage.sql.exec("PRAGMA defer_foreign_keys = OFF");
  });
  await evictDurableObject(stub());
  const status = await run(async (s) => (await booted(shardOn(s))).authStatus());
  expect(status).toMatchObject({ shardsChanged: expect.stringContaining("shard 1 of 8"), savedHalfway: { times: 1 } });
  expect(mergeStatus([{ shard: 1, ok: true, value: status as AuthShardStatus }]).missingShards).toEqual([expect.objectContaining({ shard: 1, savedHalfway: status.savedHalfway })]);
  quiet.mockRestore();
});

it("an Auth shard's alarm with nothing to prune writes nothing; one that prunes pays for its guard", async () => {
  await runInDurableObject(box()(), async (_i, s) => {
    const a = await booted(shardOn(s));
    await a.alarm!(); // the daily audit's mark
    expect(await rowsWrittenBy(s.storage, () => a.alarm!())).toBe(0);
    s.storage.sql.exec(`INSERT INTO "_ember_auth_req_grants" ("req", "kind", "key", "state", "at") VALUES ('old', 'email', 'k', 'g', 1)`);
    expect(await rowsWrittenBy(s.storage, () => a.alarm!())).toBeGreaterThan(2);
    expect(s.storage.sql.exec(`SELECT COUNT(*) AS n FROM "_ember_auth_req_grants"`).one().n).toBe(0);
    // A user tombstone nobody stamped yet, and one past its 30 days.
    s.storage.sql.exec(`INSERT INTO "_ember_auth_user_meta" ("userId", "uver", "deleted", "deletedAt") VALUES ('u1', 1, 1, NULL), ('u2', 1, 1, 1)`);
    await a.alarm!();
    expect(s.storage.sql.exec(`SELECT "userId" FROM "_ember_auth_user_meta" WHERE "deletedAt" IS NOT NULL`).toArray()).toEqual([{ userId: "u1" }]);
    expect(await rowsWrittenBy(s.storage, () => a.alarm!())).toBe(0);
  });
});

describe("a turn of the Auth object, stopped at every one of its writes", () => {
  const quiet = [vi.spyOn(console, "error"), vi.spyOn(console, "warn")].map((m) => m.mockImplementation(() => undefined));
  afterAll(() => quiet.forEach((m) => m.mockRestore()));
  for (const [name, t] of Object.entries(turns)) {
    it(name, async () => {
      const guarded = await sweepObject(t);
      expect(guarded).toMatchObject({ torn: [], apart: [] });
      expect(guarded.units, "what it saves one after the other").toEqual(t.units);
      expect(guarded.inside, "it has a transaction of several writes").toBeGreaterThan(0);
      const without = await sweepObject(t, true);
      expect(without.torn.length, "the sweep sees a half-saved transaction").toBeGreaterThan(0);
    });
  }
});
