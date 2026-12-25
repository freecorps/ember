/**
 * #217 c6d (docs/design/auth-sharding.md §2.1, §8, §11.1, §15 rows 2–4): the public option `ember.shards`.
 *
 * - `defineAuth` checks `ember.shards` and `ember.locationHint`, and refuses at N > 1 what §8 refuses (D-c10), one
 *   test per refusal; at N = 1 every one of them is accepted as before;
 * - the static settings carry N and the hint only at N > 1: at N = 1 they are byte-identical;
 * - `placeKeyFingerprint`: one per key, whatever its encoding, and nothing of the key in it;
 * - the boot record (`checkBootRecord`) over `node:sqlite`: written at a shard's first boot (after shard 0's, from a shard
 *   k > 0 at `ember.shards`), then any other N, index, hint or key refused; at N = 1 only read.
 */
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { anonymous, organization } from "better-auth/plugins";
import { LOCATION_HINTS } from "@freecorps/ember-server";
import { describe, expect, it } from "vitest";
import { defineAuth } from "../../src/define.ts";
import { placeKeyFingerprint } from "../../src/routing.ts";
import { authStaticSettings } from "../../src/settings.ts";
import { checkBootRecord, type ShardsBootRecord, type ShardZero } from "../../src/shards/boot.ts";
import { deployedMismatch, placeKeyIn, testShardsOf, withShardsOption, withTestShards } from "../../src/shards/flag.ts";

const plugin = (id: string) => ({ id }) as never;
const at = (n: number, o: Record<string, unknown> = {}) => ({ emailAndPassword: { enabled: true }, ...o, ember: { shards: n } }) as never;
const refusal = (what: string, why: string) => `defineAuth: ${what} is not supported with ember.shards > 1 (${why}); see docs/design/auth-sharding.md §8`;

describe("defineAuth with ember.shards (§2.1, §8, D-c10)", () => {
  it("N is a power of two from 1 to 64; the hint is a Cloudflare location hint, and only with N > 1", () => {
    for (const n of [1, 2, 4, 64]) expect(() => defineAuth({ ember: { shards: n } })).not.toThrow();
    for (const n of [0, 3, 128, 2.5, "2"]) expect(() => defineAuth({ ember: { shards: n as number } })).toThrow(`defineAuth: ember.shards must be a power of two from 1 to 64 (got ${String(n)})`);
    expect(() => defineAuth({ ember: { shards: 4, locationHint: "weur" } })).not.toThrow();
    expect(() => defineAuth({ ember: { shards: 4, locationHint: "mars" } })).toThrow("defineAuth: ember.locationHint must be one of wnam, enam, sam, weur");
    expect(() => defineAuth({ ember: { locationHint: "weur" } })).toThrow("defineAuth: ember.locationHint applies only with ember.shards > 1");
  });

  it("the hints are @freecorps/ember-server's LOCATION_HINTS, the list ember deploy reads a record's hint against (M-C1 on #420)", () => {
    for (const h of LOCATION_HINTS) expect(() => defineAuth({ ember: { shards: 2, locationHint: h } })).not.toThrow();
    // The whole message, not a part of it: a hint in defineAuth's list alone fails too (re-check D m-D1).
    let message: string | undefined;
    try {
      defineAuth({ ember: { shards: 2, locationHint: "mars" } });
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toBe(`defineAuth: ember.locationHint must be one of ${LOCATION_HINTS.join(", ")}`);
  });

  const refused: Array<[string, Record<string, unknown>, string, string]> = [
    ["scim", { plugins: [plugin("scim")] }, 'plugin "scim"', "a group change spans users on many Auth shards in one transaction"],
    ["oauthProvider", { plugins: [plugin("oauth-provider")] }, 'plugin "oauth-provider"', "its authorization codes carry no shard tag"],
    ["oidcProvider", { plugins: [plugin("oidc")] }, 'plugin "oidc"', "its authorization codes carry no shard tag"],
    ["mcp", { plugins: [plugin("mcp")] }, 'plugin "mcp"', "its authorization codes carry no shard tag"],
    ["deviceAuthorization", { plugins: [plugin("device-authorization")] }, 'plugin "device-authorization"', "a device code and its approving user need one owner"],
    ["oauthProxy", { plugins: [plugin("oauth-proxy")] }, 'plugin "oauth-proxy"', "it forwards OAuth state Ember has not audited"],
    ["oauthPopup", { plugins: [plugin("oauth-popup")] }, 'plugin "oauth-popup"', "it forwards OAuth state Ember has not audited"],
    ["an unaudited plugin id", { plugins: [plugin("my-plugin")] }, 'plugin "my-plugin"', "not audited for Auth shards"],
    ["advanced.database.generateId", { advanced: { database: { generateId: () => "x" } } }, "advanced.database.generateId", "ids carry their Auth shard's tag"],
    ["advanced.database.useNumberId", { advanced: { database: { useNumberId: true } } }, "advanced.database.useNumberId", "ids carry their Auth shard's tag"],
    ["a custom anonymous generateRandomEmail", { plugins: [anonymous({ generateRandomEmail: () => "a@b.test" })] }, 'plugin "anonymous" with a custom generateRandomEmail', "a custom email generator is not audited across Auth shards"],
  ];
  for (const [name, options, what, why] of refused) {
    it(`refuses ${name} at N > 1, and accepts it at N = 1`, () => {
      expect(() => defineAuth(at(2, options))).toThrow(refusal(what, why));
      expect(() => defineAuth(at(1, options))).not.toThrow();
      expect(() => defineAuth(options as never)).not.toThrow();
    });
  }

  it("refuses any defined advanced.database.generateId at N > 1, null and false included (Mira on #420, define.ts:229)", () => {
    for (const generateId of [null, false, "uuid", 0]) expect(() => defineAuth(at(2, { advanced: { database: { generateId } } }))).toThrow(refusal("advanced.database.generateId", "ids carry their Auth shard's tag"));
    expect(() => defineAuth(at(2, { advanced: { database: {} } }))).not.toThrow();
  });

  it("accepts the audited plugins at N > 1 (an anonymous plugin without its own generateRandomEmail too)", () => {
    expect(() => defineAuth(at(4, { plugins: [organization(), anonymous()] }))).not.toThrow();
  });
});

describe("the static settings (§2.1)", () => {
  it("carry N and the hint only at N > 1: at N = 1 they are byte-identical to a config without the option", () => {
    const base = { emailAndPassword: { enabled: true } };
    expect(JSON.stringify(authStaticSettings(defineAuth({ ...base, ember: { shards: 1 } })))).toBe(JSON.stringify(authStaticSettings(defineAuth(base))));
    expect(authStaticSettings(defineAuth({ ...base, ember: { shards: 4, locationHint: "weur" } }))).toMatchObject({ shards: 4, locationHint: "weur" });
    expect(authStaticSettings(defineAuth({ ...base, ember: { shards: 4 } }))).not.toHaveProperty("locationHint");
  });

  it("the layout comes from the option, the test flag's N wins only when it agrees, and K_place is the secret", () => {
    expect(withShardsOption(testShardsOf({}), { shards: 1 }).layout).toBeNull();
    expect(withShardsOption(testShardsOf({}), { shards: 2, locationHint: "weur" }).layout).toEqual({ n: 2, locationHint: "weur", record: "2@weur" });
    expect(withShardsOption(testShardsOf({}), { shards: 8 }).layout).toEqual({ n: 8, record: "8" });
    const flagged = testShardsOf(withTestShards({}, { shards: 4, placeKey: "ab".repeat(32) }));
    expect(withShardsOption(flagged, undefined).layout).toMatchObject({ n: 4, placeKey: "ab".repeat(32) });
    expect(withShardsOption(flagged, undefined).layout).not.toHaveProperty("record");
    expect(withShardsOption(flagged, {}).layout).toMatchObject({ n: 4 });
    // An explicit option that disagrees with the flag, on N (1 included: Mira on #420, flag.ts) or on the hint.
    expect(() => withShardsOption(flagged, { shards: 2 })).toThrow("auth: testShards (4) and ember.shards (2) disagree");
    expect(() => withShardsOption(flagged, { shards: 1 })).toThrow("auth: testShards (4) and ember.shards (1) disagree");
    expect(() => withShardsOption(flagged, { shards: 4, locationHint: "weur" })).toThrow("auth: testShards (4) and ember.shards (4 weur) disagree");
    expect(withShardsOption(flagged, { shards: 4 }).layout).toMatchObject({ n: 4 });
    expect(() => withShardsOption(testShardsOf({}), { shards: 3 })).toThrow("auth: ember.shards must be a power of two from 1 to 64 (got 3)");
    expect(placeKeyIn({ n: 2 }, { EMBER_AUTH_PLACE_KEY: "cd".repeat(32) })).toBe("cd".repeat(32));
    expect(() => placeKeyIn({ n: 2 }, {})).toThrow("auth: ember.shards > 1 needs the EMBER_AUTH_PLACE_KEY secret");
  });

  it("B-1 on #420: a layout from ember.shards runs only in a Worker whose EMBER_AUTH_SHARDS is the build's (the routing's key is refused otherwise); the flag's needs none", () => {
    const layout = withShardsOption(testShardsOf({}), { shards: 4, locationHint: "weur" }).layout!;
    const key = { EMBER_AUTH_PLACE_KEY: "cd".repeat(32) };
    expect(deployedMismatch(layout, { ...key, EMBER_AUTH_SHARDS: "4@weur" })).toBeNull();
    expect(placeKeyIn(layout, { ...key, EMBER_AUTH_SHARDS: "4@weur" })).toBe("cd".repeat(32));
    const want = "this Worker runs ember.shards 4@weur, but its EMBER_AUTH_SHARDS";
    const tail = ": deploy it with `ember deploy`, which records ember.shards and refuses to change it (see #332)";
    expect(deployedMismatch(layout, { ...key, EMBER_AUTH_SHARDS: "2@weur" })).toBe(`${want} is 2@weur${tail}`);
    expect(deployedMismatch(layout, { ...key, EMBER_AUTH_SHARDS: "4" })).toBe(`${want} is 4${tail}`);
    expect(deployedMismatch(layout, key)).toBe(`${want} is not set${tail}`);
    // The operator's value, quoted at most 32 characters long (review B n-B6); a non-string one is named so.
    expect(deployedMismatch(layout, { ...key, EMBER_AUTH_SHARDS: "4@weur".padEnd(40, "x") })).toBe(`${want} is ${"4@weur".padEnd(32, "x")}…${tail}`);
    expect(deployedMismatch(layout, { ...key, EMBER_AUTH_SHARDS: 4 })).toBe(`${want} is not a string${tail}`);
    expect(() => placeKeyIn(layout, { ...key, EMBER_AUTH_SHARDS: "2@weur" })).toThrow(`AuthShardsChanged: ${want} is 2@weur${tail}`);
    // N = 1, and the test flag's layout: no record to match.
    expect(deployedMismatch(null, {})).toBeNull();
    expect(deployedMismatch(withShardsOption(testShardsOf(withTestShards({}, { shards: 4, placeKey: "ab".repeat(32) })), undefined).layout, {})).toBeNull();
  });
});

describe("placeKeyFingerprint (§11.1)", () => {
  it("one fingerprint per key in hex or base64url, another for another key, and no part of the key in it", async () => {
    const hex = "0f".repeat(32);
    const b64 = Buffer.from(hex, "hex").toString("base64url");
    const fp = await placeKeyFingerprint(hex);
    expect(fp).toMatch(/^[0-9a-f]{32}$/);
    expect(await placeKeyFingerprint(b64)).toBe(fp);
    expect(await placeKeyFingerprint("1f".repeat(32))).not.toBe(fp);
    // No 8-character window of the key is in the fingerprint (Mira on #420), for this key and a random one.
    const random = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("hex");
    const fpRandom = await placeKeyFingerprint(random);
    for (const [k, f] of [[hex, fp], [random, fpRandom]] as const) for (let i = 0; i + 8 <= k.length; i++) expect(f.includes(k.slice(i, i + 8))).toBe(false);
    await expect(placeKeyFingerprint("ab".repeat(16))).rejects.toThrow("auth: the placement key K_place is 32 bytes");
  });
});

/** `node:sqlite` as the DO's `sql.exec`: run at once, as the DO's cursor is (`all` executes DDL and writes too). */
function sqlite() {
  const db = new DatabaseSync(":memory:");
  const exec = (q: string, ...b: unknown[]) => {
    const rows = db.prepare(q).all(...(b as SQLInputValue[])) as Array<Record<string, unknown>>;
    return { toArray: () => rows };
  };
  return { db, sql: { exec } };
}
const rec = (db: DatabaseSync) => (db.prepare(`SELECT "value" FROM "_ember_auth_meta" WHERE "key" = 'shards'`).get() as { value: string } | undefined)?.value;

describe("the boot record (§11.1, AuthShardsChanged)", () => {
  const K = "a1".repeat(32);
  const K2 = "b2".repeat(32);

  it("a shard's first boot writes { n, k, fp } (never the key); the same N, index and key boot again", async () => {
    const { db, sql } = sqlite();
    const first = await checkBootRecord(sql, { n: 4, k: 2, placeKey: () => K });
    const want: ShardsBootRecord = { n: 4, k: 2, fp: await placeKeyFingerprint(K), h: null };
    expect(first).toEqual({ record: want, refused: null });
    expect(JSON.parse(rec(db)!)).toEqual(want);
    expect(rec(db)).not.toContain(K);
    expect(await checkBootRecord(sql, { n: 4, k: 2, placeKey: () => K })).toEqual({ record: want, refused: null });
  });

  it("another N or another index: refused, and the boot stops before migrate()", async () => {
    const { sql } = sqlite();
    await checkBootRecord(sql, { n: 4, k: 2, placeKey: () => K });
    for (const [n, k] of [[8, 2], [2, 0], [4, 3]] as const) {
      const r = await checkBootRecord(sql, { n, k, placeKey: () => K });
      expect(r.refused).toBe(`this Auth DO first booted as shard 2 of 4, and is now shard ${k} of ${n} (ember.shards cannot change on an environment; see #332)`);
    }
    // Back at N = 1 (shard 0 of an environment that was N > 1).
    expect(await checkBootRecord(sql, { n: 1, k: undefined, placeKey: () => K })).toMatchObject({ refused: "this Auth DO first booted as shard 2 of 4, and ember.shards is now 1 (it cannot change on an environment)" });
  });

  it("another key, or none: refused (the boot stops; the status still reports the record); no message names a key", async () => {
    const { sql } = sqlite();
    const fp = await placeKeyFingerprint(K);
    await checkBootRecord(sql, { n: 2, k: 0, placeKey: () => K });
    const other = await checkBootRecord(sql, { n: 2, k: 0, placeKey: () => K2 });
    expect(other).toEqual({ record: { n: 2, k: 0, fp, h: null }, refused: "EMBER_AUTH_PLACE_KEY is not the key this Auth shard first booted with (`ember auth shards restore-place-key` sets that one again)" });
    const none = await checkBootRecord(sql, {
      n: 2,
      k: 0,
      placeKey: () => {
        throw new Error(`no key (${K2})`);
      },
    });
    expect(none).toEqual({ record: { n: 2, k: 0, fp, h: null }, refused: "EMBER_AUTH_PLACE_KEY is not set, or is not 32 bytes" });
    for (const r of [other, none]) expect(JSON.stringify(r)).not.toMatch(new RegExp(`${K}|${K2}`));
    // A first boot without a key records nothing and stops; with the key, the next boot records and serves (nothing of
    // the refused boot's is read as data from before ember.shards: Mira on #420, boot.ts:34).
    const fresh = sqlite();
    expect(await checkBootRecord(fresh.sql, { n: 2, k: 1, placeKey: () => "short" })).toEqual({ record: null, refused: "EMBER_AUTH_PLACE_KEY is not set, or is not 32 bytes" });
    expect(fresh.db.prepare(`SELECT name FROM sqlite_master`).all()).toEqual([]);
    expect(await checkBootRecord(fresh.sql, { n: 2, k: 1, placeKey: () => K })).toEqual({ record: { n: 2, k: 1, fp, h: null }, refused: null });
  });

  it("an Auth DO holding data from N = 1 is not taken over by N > 1 (#332); at N = 1 nothing is written", async () => {
    const { db, sql } = sqlite();
    expect(await checkBootRecord(sql, { n: 1, k: undefined, placeKey: () => K })).toEqual({ record: null, refused: null });
    expect(db.prepare(`SELECT name FROM sqlite_master`).all()).toEqual([]);
    db.exec(`CREATE TABLE "_ember_auth_meta" ("key" TEXT PRIMARY KEY, "value" TEXT NOT NULL); INSERT INTO "_ember_auth_meta" VALUES ('schema', 'fp')`);
    expect(await checkBootRecord(sql, { n: 1, k: undefined, placeKey: () => K })).toEqual({ record: null, refused: null });
    expect(await checkBootRecord(sql, { n: 2, k: 0, placeKey: () => K })).toEqual({ record: null, refused: "this Auth DO holds data from before ember.shards 2 (an environment at ember.shards 1: moving it to N Auth shards is #332)" });
    expect(rec(db)).toBeUndefined();
  });

  it("an object that is none of the N records nothing (every request to it is refused as misrouted); over an N > 1 record it is refused (Mira on #420, boot.ts:32)", async () => {
    const { db, sql } = sqlite();
    expect(await checkBootRecord(sql, { n: 2, k: null, placeKey: () => K })).toEqual({ record: null, refused: null });
    expect(db.prepare(`SELECT name FROM sqlite_master`).all()).toEqual([]);
    await checkBootRecord(sql, { n: 8, k: 5, placeKey: () => K });
    expect(await checkBootRecord(sql, { n: 4, k: null, placeKey: () => K })).toMatchObject({ refused: "this Auth DO first booted as shard 5 of 8, and is none of the 4 Auth shards now (ember.shards cannot change on an environment; see #332)" });
  });

  it("B-1 on #420: a Worker whose EMBER_AUTH_SHARDS is not the build's boots no shard, fresh ones included, and writes nothing", async () => {
    const skew = "this Worker runs ember.shards 4, but its EMBER_AUTH_SHARDS is 2: deploy it with `ember deploy`, which records ember.shards and refuses to change it (see #332)";
    const fresh = sqlite();
    expect(await checkBootRecord(fresh.sql, { n: 4, k: 3, placeKey: () => K, deployed: skew })).toEqual({ record: null, refused: skew });
    expect(fresh.db.prepare(`SELECT name FROM sqlite_master`).all()).toEqual([]);
    const old = sqlite();
    await checkBootRecord(old.sql, { n: 2, k: 1, placeKey: () => K });
    expect(await checkBootRecord(old.sql, { n: 4, k: 1, placeKey: () => K, deployed: skew })).toEqual({ record: { n: 2, k: 1, fp: await placeKeyFingerprint(K), h: null }, refused: skew });
  });

  it("B-B1 on #420: the hint is part of the record (h), and another hint, or none, is refused; a record without h reads as no hint", async () => {
    const { db, sql } = sqlite();
    const fp = await placeKeyFingerprint(K);
    expect(await checkBootRecord(sql, { n: 2, k: 1, h: "weur", placeKey: () => K })).toEqual({ record: { n: 2, k: 1, fp, h: "weur" }, refused: null });
    expect(JSON.parse(rec(db)!)).toEqual({ n: 2, k: 1, fp, h: "weur" });
    expect(await checkBootRecord(sql, { n: 2, k: 1, h: "weur", placeKey: () => K })).toMatchObject({ refused: null });
    expect(await checkBootRecord(sql, { n: 2, k: 1, h: "apac", placeKey: () => K })).toMatchObject({ refused: "this Auth DO first booted as shard 1 of 2 with ember.locationHint weur, and runs with ember.locationHint apac now (it cannot change on an environment)" });
    expect(await checkBootRecord(sql, { n: 2, k: 1, placeKey: () => K })).toMatchObject({ refused: "this Auth DO first booted as shard 1 of 2 with ember.locationHint weur, and runs with no ember.locationHint now (it cannot change on an environment)" });
    const plain = sqlite();
    await checkBootRecord(plain.sql, { n: 2, k: 1, placeKey: () => K });
    expect(await checkBootRecord(plain.sql, { n: 2, k: 1, h: "weur", placeKey: () => K })).toMatchObject({ refused: "this Auth DO first booted as shard 1 of 2 with no ember.locationHint, and runs with ember.locationHint weur now (it cannot change on an environment)" });
    // Only this PR's earlier heads wrote a record without h: no hint.
    const early = sqlite();
    early.db.exec(`CREATE TABLE "_ember_auth_meta" ("key" TEXT PRIMARY KEY, "value" TEXT NOT NULL)`);
    early.db.prepare(`INSERT INTO "_ember_auth_meta" VALUES ('shards', ?)`).run(JSON.stringify({ n: 2, k: 1, fp }));
    expect(await checkBootRecord(early.sql, { n: 2, k: 1, placeKey: () => K })).toMatchObject({ refused: null });
  });

  it("m-B3 on #420: a shard k > 0's first boot follows shard 0's record (N, hint, key), asked once; it refuses and records nothing otherwise; shard 0 never asks", async () => {
    const fp = await placeKeyFingerprint(K);
    const zero = (z: ShardZero | Error) => {
      const asked = { n: 0 };
      return { asked, shardZero: async () => (asked.n++, z instanceof Error ? Promise.reject(z) : z) };
    };
    const ok = zero({ bootShards: 4, bootHint: "weur", placeKeyFp: fp });
    const { db, sql } = sqlite();
    expect(await checkBootRecord(sql, { n: 4, k: 2, h: "weur", placeKey: () => K, shardZero: ok.shardZero })).toEqual({ record: { n: 4, k: 2, fp, h: "weur" }, refused: null });
    expect(await checkBootRecord(sql, { n: 4, k: 2, h: "weur", placeKey: () => K, shardZero: ok.shardZero })).toMatchObject({ refused: null });
    expect(ok.asked.n).toBe(1);
    expect(JSON.parse(rec(db)!)).toEqual({ n: 4, k: 2, fp, h: "weur" });
    const mine = "this shard's first boot runs ember.shards 4 with ember.locationHint weur: it records nothing (ember.shards cannot change on an environment; see #332)";
    for (const [z, why] of [
      [{ bootShards: 2, bootHint: "weur", placeKeyFp: fp }, `Auth shard 0 first booted with ember.shards 2 and ember.locationHint weur, and ${mine}`],
      [{ bootShards: 4, placeKeyFp: fp }, `Auth shard 0 first booted with ember.shards 4 and no ember.locationHint, and ${mine}`],
      [{ bootShards: 4, bootHint: "weur", placeKeyFp: "f".repeat(32) }, `Auth shard 0 first booted with ember.shards 4 and ember.locationHint weur (another place key), and ${mine}`],
      [{}, `Auth shard 0 has no boot record, and ${mine}`],
      [{ shardsChanged: "this Auth DO first booted as shard 0 of 2, and is now shard 0 of 4 (…)", bootShards: 2, placeKeyFp: fp }, "Auth shard 0 serves nothing (this Auth DO first booted as shard 0 of 2, and is now shard 0 of 4 (…)), and a shard's first boot follows shard 0's record"],
    ] as const) {
      const fresh = sqlite();
      expect(await checkBootRecord(fresh.sql, { n: 4, k: 3, h: "weur", placeKey: () => K, shardZero: zero(z).shardZero })).toEqual({ record: null, refused: why });
      expect(fresh.db.prepare(`SELECT name FROM sqlite_master`).all()).toEqual([]);
    }
    // Shard 0 unreachable: the boot throws (the object restarts; the next call asks again), nothing written.
    const fresh = sqlite();
    await expect(checkBootRecord(fresh.sql, { n: 4, k: 3, h: "weur", placeKey: () => K, shardZero: zero(new Error("AuthRemoteUnavailable: shard 0")).shardZero })).rejects.toThrow("AuthRemoteUnavailable: shard 0");
    expect(fresh.db.prepare(`SELECT name FROM sqlite_master`).all()).toEqual([]);
    // Shard 0 records its own without asking.
    const z0 = zero(new Error("never asked"));
    expect(await checkBootRecord(sqlite().sql, { n: 4, k: 0, h: "weur", placeKey: () => K, shardZero: z0.shardZero })).toMatchObject({ refused: null });
    expect(z0.asked.n).toBe(0);
  });

  it("Mira on #420 (worker.ts:1106): at N = 1 the key is never read, so a boot without one (layout null) never throws", async () => {
    const { sql } = sqlite();
    const placeKey = () => {
      throw new TypeError("Cannot read properties of null (reading 'placeKey')");
    };
    expect(await checkBootRecord(sql, { n: 1, k: undefined, placeKey })).toEqual({ record: null, refused: null });
    expect(await checkBootRecord(sql, { n: 1, k: undefined, placeKey, deployed: null })).toEqual({ record: null, refused: null });
  });
});
