/**
 * #217 c6d (docs/design/auth-sharding.md §2.1, §8, §11.1, §15 rows 2–4): the public option `ember.shards`.
 *
 * - `defineAuth` checks `ember.shards` and `ember.locationHint`, and refuses at N > 1 what §8 refuses (D-c10), one
 *   test per refusal; at N = 1 every one of them is accepted as before;
 * - the static settings carry N and the hint only at N > 1: at N = 1 they are byte-identical;
 * - `placeKeyFingerprint`: one per key, whatever its encoding, and nothing of the key in it;
 * - the boot record (`checkBootRecord`) over `node:sqlite`: written at a shard's first boot, then any other N, index or
 *   key refused; at N = 1 only read.
 */
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { anonymous, organization } from "better-auth/plugins";
import { describe, expect, it } from "vitest";
import { defineAuth } from "../../src/define.ts";
import { placeKeyFingerprint } from "../../src/routing.ts";
import { authStaticSettings } from "../../src/settings.ts";
import { checkBootRecord, type ShardsBootRecord } from "../../src/shards/boot.ts";
import { placeKeyIn, testShardsOf, withShardsOption, withTestShards } from "../../src/shards/flag.ts";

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
    ["a custom anonymous generateRandomEmail", { plugins: [anonymous({ generateRandomEmail: () => "a@b.test" })] }, 'plugin "anonymous" with a custom generateRandomEmail', "a custom email generator is not audited across Auth shards"],
  ];
  for (const [name, options, what, why] of refused) {
    it(`refuses ${name} at N > 1, and accepts it at N = 1`, () => {
      expect(() => defineAuth(at(2, options))).toThrow(refusal(what, why));
      expect(() => defineAuth(at(1, options))).not.toThrow();
      expect(() => defineAuth(options as never)).not.toThrow();
    });
  }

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
    expect(withShardsOption(testShardsOf({}), { shards: 2, locationHint: "weur" }).layout).toEqual({ n: 2, locationHint: "weur" });
    const flagged = testShardsOf(withTestShards({}, { shards: 4, placeKey: "ab".repeat(32) }));
    expect(withShardsOption(flagged, undefined).layout).toMatchObject({ n: 4, placeKey: "ab".repeat(32) });
    expect(() => withShardsOption(flagged, { shards: 2 })).toThrow("auth: testShards.shards (4) and ember.shards (2) disagree");
    expect(() => withShardsOption(testShardsOf({}), { shards: 3 })).toThrow("auth: ember.shards must be a power of two from 1 to 64 (got 3)");
    expect(placeKeyIn({ n: 2 }, { EMBER_AUTH_PLACE_KEY: "cd".repeat(32) })).toBe("cd".repeat(32));
    expect(() => placeKeyIn({ n: 2 }, {})).toThrow("auth: ember.shards > 1 needs the EMBER_AUTH_PLACE_KEY secret");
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
    expect(hex.includes(fp) || fp.includes("0f0f0f0f")).toBe(false);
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
    const want: ShardsBootRecord = { n: 4, k: 2, fp: await placeKeyFingerprint(K) };
    expect(first).toEqual({ record: want, refused: null, halt: false });
    expect(JSON.parse(rec(db)!)).toEqual(want);
    expect(rec(db)).not.toContain(K);
    expect(await checkBootRecord(sql, { n: 4, k: 2, placeKey: () => K })).toEqual({ record: want, refused: null, halt: false });
  });

  it("another N or another index: refused, and the boot stops before migrate()", async () => {
    const { sql } = sqlite();
    await checkBootRecord(sql, { n: 4, k: 2, placeKey: () => K });
    for (const [n, k] of [[8, 2], [2, 0], [4, 3]] as const) {
      const r = await checkBootRecord(sql, { n, k, placeKey: () => K });
      expect(r.halt).toBe(true);
      expect(r.refused).toBe(`this Auth DO first booted as shard 2 of 4, and is now shard ${k} of ${n} (ember.shards cannot change on an environment; see #332)`);
    }
    // Back at N = 1 (shard 0 of an environment that was N > 1).
    expect(await checkBootRecord(sql, { n: 1, k: undefined, placeKey: () => K })).toMatchObject({ refused: "this Auth DO first booted as shard 2 of 4, and ember.shards is now 1 (it cannot change on an environment)", halt: true });
  });

  it("another key, or none: refused without stopping the boot (the status still reports the record); no message names a key", async () => {
    const { sql } = sqlite();
    const fp = await placeKeyFingerprint(K);
    await checkBootRecord(sql, { n: 2, k: 0, placeKey: () => K });
    const other = await checkBootRecord(sql, { n: 2, k: 0, placeKey: () => K2 });
    expect(other).toEqual({ record: { n: 2, k: 0, fp }, refused: "EMBER_AUTH_PLACE_KEY is not the key this Auth shard first booted with (`ember auth shards restore-place-key` sets that one again)", halt: false });
    const none = await checkBootRecord(sql, {
      n: 2,
      k: 0,
      placeKey: () => {
        throw new Error(`no key (${K2})`);
      },
    });
    expect(none).toEqual({ record: { n: 2, k: 0, fp }, refused: "EMBER_AUTH_PLACE_KEY is not set, or is not 32 bytes", halt: false });
    for (const r of [other, none]) expect(JSON.stringify(r)).not.toMatch(new RegExp(`${K}|${K2}`));
    // A first boot without a key records nothing and stops.
    const fresh = sqlite();
    expect(await checkBootRecord(fresh.sql, { n: 2, k: 1, placeKey: () => "short" })).toEqual({ record: null, refused: "EMBER_AUTH_PLACE_KEY is not set, or is not 32 bytes", halt: true });
  });

  it("an Auth DO holding data from N = 1 is not taken over by N > 1 (#332); at N = 1 nothing is written", async () => {
    const { db, sql } = sqlite();
    expect(await checkBootRecord(sql, { n: 1, k: undefined, placeKey: () => K })).toEqual({ record: null, refused: null, halt: false });
    expect(db.prepare(`SELECT name FROM sqlite_master`).all()).toEqual([]);
    db.exec(`CREATE TABLE "_ember_auth_meta" ("key" TEXT PRIMARY KEY, "value" TEXT NOT NULL); INSERT INTO "_ember_auth_meta" VALUES ('schema', 'fp')`);
    expect(await checkBootRecord(sql, { n: 1, k: undefined, placeKey: () => K })).toEqual({ record: null, refused: null, halt: false });
    expect(await checkBootRecord(sql, { n: 2, k: 0, placeKey: () => K })).toEqual({ record: null, refused: "this Auth DO holds data from before ember.shards 2 (an environment at ember.shards 1: moving it to N Auth shards is #332)", halt: true });
    expect(rec(db)).toBeUndefined();
  });

  it("an object that is none of the N records nothing (every request to it is refused as misrouted)", async () => {
    const { db, sql } = sqlite();
    expect(await checkBootRecord(sql, { n: 2, k: null, placeKey: () => K })).toEqual({ record: null, refused: null, halt: false });
    expect(db.prepare(`SELECT name FROM sqlite_master`).all()).toEqual([]);
  });
});
