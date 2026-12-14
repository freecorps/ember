/**
 * The public option `ember.shards` on real Auth DOs (#217 c6d, docs/design/auth-sharding.md §2.1, §11.1): N = 2 from
 * `defineAuth({ ember: { shards: 2 } })` alone (no test flag), `K_place` from the `EMBER_AUTH_PLACE_KEY` var.
 *
 * - both entry points route and tag ids; each shard records `{ n, k, fp, h }` at its first boot, and the status
 *   reports the fingerprint, never the key;
 * - a shard that boots with another N or another key serves nothing (`AuthShardsChanged`) but its status, which says
 *   why (the tier lists it missing, with its record's N and fingerprint), and writes nothing;
 * - a build at another N in a Worker whose `EMBER_AUTH_SHARDS` is not the build's (deployed without `ember deploy`)
 *   serves nothing on any shard, through either entry's routing (B-1, m-B2 on #420); with the var hand-set to the
 *   build's over records of another N, the fresh shards follow shard 0's record and serve nothing either (m-B3);
 * - the lazy entry refuses to load a config that resolves to another N or hint than the build embedded;
 * - N = 1 writes no record.
 *
 * Isolated (vitest.config.ts `ISOLATED_AUTH`): two Auth shards, and each test evicts one.
 */
import { env, evictDurableObject, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { defineAuth } from "../src/define.ts";
import { emberAuthLazy } from "../src/lazy.ts";
import { placeKeyFingerprint } from "../src/routing.ts";
import { authStaticSettings } from "../src/settings.ts";
import type { ShardedAuthStatus } from "../src/shards/admin.ts";
import type { ShardsBootRecord } from "../src/shards/boot.ts";
import { uncountedAuthStub } from "../src/stub.ts";
import type { AuthRpc } from "../src/worker.ts";
import { ORIGIN, rnd } from "./helpers.ts";
import { auth, optionAuth, optionConfig, optionLazy, skewAuth, skewLazy, skewRecord } from "./worker.ts";

const bindings = env as unknown as Record<string, unknown>;
const e = env as never;
const KEY = env.EMBER_AUTH_PLACE_KEY;
type Stub = AuthRpc & DurableObjectStub;
const stub = (k: number) => uncountedAuthStub<Stub>(bindings, "AUTH_OPTION", "auth", { shard: k, locationHint: "weur" });
const recordOf = (s: Stub) => runInDurableObject(s, (_i, state) => state.storage.sql.exec(`SELECT "value" FROM "_ember_auth_meta" WHERE "key" = 'shards'`).toArray()[0]?.value as string | undefined);
/** Rewrites shard k's boot record (as a deploy with another N or key would have left it), then restarts the object. */
async function rewrite(k: number, r: ShardsBootRecord) {
  await runInDurableObject(stub(k), (_i, state) => void state.storage.sql.exec(`INSERT OR REPLACE INTO "_ember_auth_meta" ("key", "value") VALUES ('shards', ?)`, JSON.stringify(r)));
  await evictDurableObject(stub(k));
}
const signUp = (a: typeof optionAuth | typeof optionLazy) =>
  a.fetch(new Request(`${ORIGIN}/api/auth/sign-up/email`, { method: "POST", headers: { "content-type": "application/json", origin: ORIGIN }, body: JSON.stringify({ email: `${rnd()}@option.test`, password: "password-123456", name: "O" }) }), e);

/** Every table's rows (the `_cf_` ones aside): what a refused shard must leave as it was. */
const contents = (s: Stub) =>
  runInDurableObject(s, (_i, state) => {
    const sql = state.storage.sql;
    const tables = sql.exec(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '_cf_%' AND name NOT LIKE 'sqlite_%' ORDER BY name`).toArray().map((r) => String(r.name));
    return Object.fromEntries(tables.map((t) => [t, sql.exec(`SELECT * FROM "${t.replaceAll('"', '""')}"`).toArray()]));
  });

/** The error an RPC rejects with (null: it answered), read in one `try` (an RPC promise is not handed to `expect`). */
async function refusal(call: () => Promise<unknown>): Promise<Error | null> {
  try {
    await call();
    return null;
  } catch (err) {
    return err as Error;
  }
}

let restore: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const r of restore) await r();
  restore = [];
});

describe("ember.shards: 2, the public option (§2.1, §11.1)", () => {
  it("both entry points route and tag ids; each shard records { n, k, fp } once, and the status reports the fingerprint, never the key", async () => {
    for (const a of [optionAuth, optionLazy]) {
      const res = (await signUp(a))!;
      expect(res.status).toBe(200);
      expect(((await res.json()) as { user: { id: string } }).user.id).toHaveLength(33);
    }
    const fp = await placeKeyFingerprint(KEY);
    const s = (await optionAuth.status(e)) as ShardedAuthStatus;
    expect(s.missingShards).toBeUndefined();
    expect(s.shards.map((l) => [l.shard, l.placeKeyFp, l.shardsChanged]).sort((a, b) => Number(a[0]) - Number(b[0]))).toEqual([0, 1].map((k) => [k, fp, undefined]));
    for (const k of [0, 1]) expect(JSON.parse((await recordOf(stub(k)))!)).toEqual({ n: 2, k, fp, h: "weur" });
    expect(s.shards.every((l) => l.bootShards === 2 && l.bootHint === "weur")).toBe(true);
    expect(JSON.stringify(s)).not.toContain(KEY);
  });

  it("a shard that boots with another N serves nothing (AuthShardsChanged) but its status, which names why; it writes nothing, its alarm included", async () => {
    await optionAuth.status(e);
    const fp = await placeKeyFingerprint(KEY);
    await rewrite(1, { n: 4, k: 1, fp, h: "weur" });
    restore.push(() => rewrite(1, { n: 2, k: 1, fp, h: "weur" }));
    const before = await contents(stub(1));
    const why = "this Auth DO first booted as shard 1 of 4, and is now shard 1 of 2 (ember.shards cannot change on an environment; see #332)";
    expect((await refusal(() => stub(1).lookupSession({ token: "x".repeat(33) })))?.message).toBe(`AuthShardsChanged: ${why}`);
    expect((await refusal(() => stub(1).handle(new Request(`${ORIGIN}/api/auth/ok`, { headers: { "x-ember-auth-shard": "1" } }))))?.message).toBe(`AuthShardsChanged: ${why}`);
    // m-4 on #420: the alarm resolves without running anything.
    await runInDurableObject(stub(1), (instance) => (instance as unknown as { alarm(): Promise<void> }).alarm());
    const s = (await optionAuth.status(e)) as ShardedAuthStatus;
    expect(s.missingShards).toEqual([{ shard: 1, error: `AuthShardsChanged: ${why}`, bootShards: 4, bootHint: "weur", placeKeyFp: fp }]);
    expect(s.shards.map((l) => l.shard)).toEqual([0]);
    expect(await contents(stub(1))).toEqual(before);
  });

  it("a shard that boots with another place key serves nothing but its status, which says why; no answer names a key", async () => {
    await optionAuth.status(e);
    const other = "77".repeat(32);
    const fp = await placeKeyFingerprint(other);
    await rewrite(0, { n: 2, k: 0, fp, h: "weur" });
    restore.push(async () => rewrite(0, { n: 2, k: 0, fp: await placeKeyFingerprint(KEY), h: "weur" }));
    const refused = await refusal(() => stub(0).handle(new Request(`${ORIGIN}/api/auth/ok`, { headers: { "x-ember-auth-shard": "0" } })));
    expect(refused?.message).toBe("AuthShardsChanged: EMBER_AUTH_PLACE_KEY is not the key this Auth shard first booted with (`ember auth shards restore-place-key` sets that one again)");
    const s = (await optionAuth.status(e)) as ShardedAuthStatus;
    expect(s.missingShards).toEqual([{ shard: 0, error: "AuthShardsChanged: EMBER_AUTH_PLACE_KEY is not the key this Auth shard first booted with (`ember auth shards restore-place-key` sets that one again)", bootShards: 2, bootHint: "weur", placeKeyFp: fp }]);
    expect(s.shards.map((l) => l.shard)).toEqual([1]);
    for (const text of [refused?.message, refused?.stack, JSON.stringify(s)]) expect(text).not.toContain(KEY);
  });

  it("the lazy entry refuses a config that resolves to another N or hint than the build embedded", async () => {
    const built = authStaticSettings(optionConfig)!;
    const other = emberAuthLazy(async () => ({ default: optionConfig }), { project: "acme", binding: "AUTH_OPTION", static: { ...built, shards: 4 } });
    await expect(other.load()).rejects.toThrow("auth: ember.shards resolved to 2 (weur) at runtime, but the build embedded 4 (weur): set ember.shards in defineAuth({ ... })'s object form, not from the env, and redeploy");
    // The hint alone (review A n-1, Mira on #420): another hint, or none.
    const hinted = emberAuthLazy(async () => ({ default: optionConfig }), { project: "acme", binding: "AUTH_OPTION", static: { ...built, locationHint: "apac" } });
    await expect(hinted.load()).rejects.toThrow("auth: ember.shards resolved to 2 (weur) at runtime, but the build embedded 2 (apac):");
    const { locationHint: _, ...unhinted } = built;
    await expect(emberAuthLazy(async () => ({ default: optionConfig }), { project: "acme", binding: "AUTH_OPTION", static: unhinted }).load()).rejects.toThrow("auth: ember.shards resolved to 2 (weur) at runtime, but the build embedded 2:");
    // The function form: the build embeds no static settings (null), so N = 1 there.
    const factory = defineAuth(() => ({ emailAndPassword: { enabled: true }, ember: { shards: 2 } }));
    const fromEnv = emberAuthLazy(async () => ({ default: factory }), { project: "acme", binding: "AUTH_OPTION", static: null as never });
    await expect(fromEnv.load()).rejects.toThrow("auth: ember.shards resolved to 2 at runtime, but the build embedded 1");
  });

  it("B-1 on #420: a build at ember.shards 4 in a Worker whose EMBER_AUTH_SHARDS is 2 (or none) serves nothing on any shard, through either entry; the new shards 2 and 3 record nothing, also when the var is hand-set to 4 (m-B3)", async () => {
    const skewStub = (k: number) => uncountedAuthStub<Stub>(bindings, "AUTH_SKEW", "auth", { shard: k, locationHint: "weur" });
    // Shards 0 and 1 as an environment at 2 left them.
    const fp = await placeKeyFingerprint(KEY);
    for (const k of [0, 1]) {
      await runInDurableObject(skewStub(k), (_i, state) => {
        state.storage.sql.exec(`CREATE TABLE IF NOT EXISTS "_ember_auth_meta" ("key" TEXT PRIMARY KEY, "value" TEXT NOT NULL)`);
        state.storage.sql.exec(`INSERT OR REPLACE INTO "_ember_auth_meta" ("key", "value") VALUES ('shards', ?)`, JSON.stringify({ n: 2, k, fp, h: "weur" }));
      });
    }
    restore.push(async () => void (skewRecord.value = "2@weur"));
    for (const record of ["2@weur", undefined]) {
      skewRecord.value = record;
      // Restarted with the record under test (shards 2 and 3 have not run before the first pass).
      for (const k of record === "2@weur" ? [0, 1] : [0, 1, 2, 3]) await evictDurableObject(skewStub(k));
      const why = `this Worker runs ember.shards 4@weur, but its EMBER_AUTH_SHARDS ${record ? `is ${record}` : "is not set"}: deploy it with \`ember deploy\`, which records ember.shards and refuses to change it (see #332)`;
      // The Worker's routing refuses too: a sign-up is placed by the key, which this Worker may not use.
      for (const a of [skewAuth, skewLazy]) {
        const signUpSkew = () => a.fetch(new Request(`${ORIGIN}/api/auth/sign-up/email`, { method: "POST", headers: { "content-type": "application/json", origin: ORIGIN }, body: JSON.stringify({ email: `${rnd()}@skew.test`, password: "password-123456", name: "S" }) }), e);
        expect((await refusal(signUpSkew))?.message).toBe(`AuthShardsChanged: ${why}`);
      }
      for (const k of [0, 1, 2, 3]) expect((await refusal(() => skewStub(k).lookupSession({ token: "x".repeat(33) })))?.message).toBe(`AuthShardsChanged: ${why}`);
      // Every shard answers why; none serves (the tier's status has no line, and its grant key is unreadable).
      const st = (await skewAuth.status(e)) as ShardedAuthStatus;
      expect(st.shards).toEqual([]);
      expect(st.grantKey).toBe("unreadable");
      expect(st.missingShards).toEqual([0, 1, 2, 3].map((k) => ({ shard: k, error: `AuthShardsChanged: ${why}`, ...(k < 2 ? { bootShards: 2, bootHint: "weur", placeKeyFp: fp } : {}) })));
      for (const k of [2, 3]) expect(await runInDurableObject(skewStub(k), (_i, state) => state.storage.sql.exec(`SELECT name FROM sqlite_master WHERE name = '_ember_auth_meta'`).toArray())).toEqual([]);
    }
    // m-B3: the var hand-set to the build's (4@weur) over records at 2. Shards 0 and 1 refuse by their records; the fresh
    // shards 2 and 3 ask shard 0's record at their first boot and refuse too, recording nothing.
    skewRecord.value = "4@weur";
    for (const k of [0, 1, 2, 3]) await evictDurableObject(skewStub(k));
    const was = (k: number) => `this Auth DO first booted as shard ${k} of 2, and is now shard ${k} of 4 (ember.shards cannot change on an environment; see #332)`;
    const follows = `Auth shard 0 serves nothing (${was(0)}), and a shard's first boot follows shard 0's record`;
    for (const k of [0, 1, 2, 3]) expect((await refusal(() => skewStub(k).lookupSession({ token: "x".repeat(33) })))?.message).toBe(`AuthShardsChanged: ${k < 2 ? was(k) : follows}`);
    const st = (await skewAuth.status(e)) as ShardedAuthStatus;
    expect(st.shards).toEqual([]);
    expect(st.missingShards).toEqual([0, 1, 2, 3].map((k) => ({ shard: k, error: `AuthShardsChanged: ${k < 2 ? was(k) : follows}`, ...(k < 2 ? { bootShards: 2, bootHint: "weur", placeKeyFp: fp } : {}) })));
    for (const k of [2, 3]) expect(await runInDurableObject(skewStub(k), (_i, state) => state.storage.sql.exec(`SELECT name FROM sqlite_master WHERE name = '_ember_auth_meta'`).toArray())).toEqual([]);
  });

  it("N = 1 writes no boot record", async () => {
    const res = await auth.fetch(new Request(`${ORIGIN}/api/auth/ok`), e);
    expect(res?.status).toBe(200);
    const s = uncountedAuthStub<Stub>(bindings, "AUTH", "auth");
    expect(await recordOf(s)).toBeUndefined();
  });
});
