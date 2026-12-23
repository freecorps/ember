// Routable tokens (docs/design/routing.md §2, #248): the format against a second implementation (node:crypto) and pinned
// vectors, and every way a token can be wrong.
import { spawnSync } from "node:child_process";
import { createHash, createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { createEngine, defineSchema, defineTable, mutationGeneric, stableHash, v } from "../src/index.ts";
import { createNodeSqliteDriver } from "../src/testing.ts";
import { actionTokens, equalBytes, equalText, mintToken, tokenHash, tokenKeys, verifyToken, type TokenMintOptions, type TokenVerifyOptions } from "../src/tokens.ts";
import { expectedTokenVectors, keysOf, runTokenVectors, TOKEN_VECTORS } from "./token-vectors.ts";

const NOW = 1_700_000_000_000;
const SECRET = "test-token-secret-of-at-least-32-bytes";
const keys = tokenKeys([[0, SECRET]]);
const isShard = (s: string) => /^[A-Za-z][A-Za-z0-9_]{0,63}:[^\s]{1,190}$/.test(s);
const SHARD = "org:01HF7YAT00ABCDEFGHJKMNPQRS";

const mint = (o: Partial<TokenMintOptions> = {}, at: { shard?: string; component?: string; now?: number } = {}) => mintToken(keys, { shard: SHARD, component: "", now: NOW, ...at }, { purpose: "invite", ttlMs: 60_000, ...o });
const verify = (token: unknown, o: Partial<TokenVerifyOptions> = {}, at: { component?: string; now?: number } = {}) => verifyToken(keys, { component: "", now: NOW, isShard, ...at }, token, { purpose: "invite", kind: "org", ...o });
const INVALID = { ok: false, why: "invalid" };

/**
 * The format written again from routing.md §2.2, over node:crypto. `plain` replaces the padded name (to sign what `mint`
 * never would).
 */
function reference(x: { secret: string; gen: number; exp: number; nonce: Uint8Array; shard: string; component: string; purpose: string; bind?: string; plain?: Buffer }): string {
  const mac = (key: string | Buffer, data: Buffer | string) => createHmac("sha256", key).update(data).digest();
  const int = (n: number) => {
    const b = Buffer.alloc(4);
    b.writeUInt32BE(n);
    return b;
  };
  const name = Buffer.from(x.shard, "utf8");
  const plain = x.plain ?? Buffer.alloc(Math.ceil((name.length + 2) / 32) * 32);
  if (!x.plain) {
    plain.writeUInt16BE(name.length);
    name.copy(plain, 2);
  }
  const head = Buffer.alloc(6);
  head.writeUInt16BE(x.gen);
  head.writeUInt32BE(x.exp, 2);
  const clear = Buffer.concat([head, x.nonce]);
  const kEnc = mac(x.secret, "ember/token/1/enc");
  const body = Buffer.concat(Array.from({ length: plain.length / 32 }, (_, i) => mac(kEnc, Buffer.concat([x.nonce, int(i)])))).map((b, i) => b ^ plain[i]!);
  const field = (b: Buffer | string) => [int(Buffer.byteLength(b)), Buffer.from(b as string)];
  const signed = Buffer.concat([...field("et1"), ...field(x.component), ...field(x.purpose), ...(x.bind === undefined ? [int(0xffffffff)] : field(x.bind)), ...field(clear), ...field(Buffer.from(body))]);
  const tag = mac(mac(x.secret, "ember/token/1/mac"), signed).subarray(0, 16);
  return `et1_${Buffer.concat([clear, body, tag]).toString("base64url")}`;
}
const expOf = (x: { expiresAt: number | null }) => (x.expiresAt === null ? 0xffffffff : x.expiresAt / 1000);

describe("the format", () => {
  it("is pinned, and a second implementation gives the same", () => {
    for (const x of TOKEN_VECTORS) {
      expect(reference({ ...x, ...x.options, exp: expOf(x) })).toBe(x.token);
      expect(createHash("sha256").update(x.token).digest("base64url")).toBe(x.hash);
    }
    expect(runTokenVectors()).toEqual(expectedTokenVectors());
  });

  it("is the same in Bun", () => {
    const r = spawnSync("bun", ["--conditions=@freecorps/ember-source", "run", new URL("./token-vectors-bun.ts", import.meta.url).pathname], { encoding: "utf8" });
    expect(r.stderr).toBe("");
    expect(JSON.parse(r.stdout)).toEqual(expectedTokenVectors());
  });

  it("random tokens agree with the second implementation, both ways", () => {
    for (let i = 0; i < 60; i++) {
      const shard = `org:${"é".repeat(stableHash(`s${i}`) % 100)}${i}`;
      const bind = i % 3 ? `b${i}` : undefined;
      const t = mintToken(keys, { shard, component: i % 2 ? "c/d" : "", now: NOW }, { purpose: `p${i}`, ttlMs: 1 + i * 997, ...(bind ? { bind } : {}) });
      const nonce = Buffer.from(t.token.slice(4), "base64url").subarray(6, 22);
      expect(reference({ secret: SECRET, gen: 0, exp: expOf(t), nonce, shard, component: i % 2 ? "c/d" : "", purpose: `p${i}`, ...(bind ? { bind } : {}) })).toBe(t.token);
      expect(verify(t.token, { purpose: `p${i}`, ...(bind ? { bind } : {}) }, { component: i % 2 ? "c/d" : "" })).toEqual({ ok: true, shard, hash: t.hash, expiresAt: t.expiresAt });
    }
  });

  it("shows neither the shard nor the purpose, only a length in steps of 32", () => {
    expect(mint().token).toHaveLength(98);
    expect(mint({}, { shard: `user:${SHARD.slice(4)}` }).token).toHaveLength(140);
    expect(mint({}, { shard: "org:a" }).token).toHaveLength(98);
    const raw = Buffer.from(mint().token.slice(4), "base64url").toString("latin1");
    expect(raw).not.toContain("org:");
    expect(raw).not.toContain("invite");
    expect(mint().token).not.toBe(mint().token);
  });

  it("takes the longest shard name there is, and nothing longer", () => {
    const shard = `${"k".repeat(64)}:${"€".repeat(190)}`;
    const t = mint({}, { shard }).token;
    expect(isShard(shard)).toBe(true);
    expect(verify(t, { kind: "k".repeat(64) })).toMatchObject({ ok: true, shard });
    expect(() => mint({}, { shard: `${shard}€` })).toThrow(/does not fit/);
    expect(verify(`${t}AAAA`, { kind: "k".repeat(64) })).toEqual(INVALID);
  });
});

describe("mint", () => {
  it("expires in whole seconds, never early, and says when", () => {
    expect(mint({ ttlMs: 1 }).expiresAt).toBe(NOW + 1000);
    expect(mint({ ttlMs: 1500 }).expiresAt).toBe(NOW + 2000);
    expect(mint({ ttlMs: "never" }).expiresAt).toBeNull();
  });

  // `0xffffffff * 1000 - NOW` ends in the very second that means `never`.
  it.each([0, -1, 0.00001, 0.99, NaN, Infinity, -Infinity, 0xffffffff * 1000 - NOW, 0xffffffff * 1000, 2 ** 53, "60000", null, undefined])("refuses ttlMs %s", (ttlMs) => {
    expect(() => mint({ ttlMs: ttlMs as number })).toThrow(/ttlMs must be/);
  });

  it("the last second that fits is not `never`", () => {
    const t = mint({ ttlMs: 0xfffffffe * 1000 - NOW });
    expect(t.expiresAt).toBe(0xfffffffe * 1000);
    expect(verify(t.token)).toMatchObject({ ok: true, expiresAt: 0xfffffffe * 1000 });
  });

  it("takes its nonce from `crypto.getRandomValues`", () => {
    const spy = vi.spyOn(crypto, "getRandomValues").mockImplementation((a) => (new Uint8Array(a!.buffer).fill(7), a));
    try {
      expect(Buffer.from(mint().token.slice(4), "base64url").subarray(6, 22)).toEqual(Buffer.alloc(16, 7));
      expect(spy).toHaveBeenCalledOnce();
    } finally {
      spy.mockRestore();
    }
  });

  it("refuses a bind that is present and not a string (a missing cookie), or too long", () => {
    for (const bind of [undefined, null, 7, "\ud800", "x".repeat(257)]) expect(() => mint({ bind: bind as string })).toThrow(/bind must be a string/);
    expect(verify(mint({ bind: "x".repeat(256) }).token, { bind: "x".repeat(256) }).ok).toBe(true);
  });

  it("refuses a purpose or a shard name that would not come back the same", () => {
    for (const purpose of ["", "\udc00", 3, undefined, "p".repeat(257)]) expect(() => mint({ purpose: purpose as string })).toThrow(/purpose must be/);
    expect(isShard("org:\ud800")).toBe(true);
    expect(() => mint({}, { shard: "org:\ud800" })).toThrow(/does not fit/);
  });
});

describe("verify", () => {
  it("reads the shard, the hash and the expiry", () => {
    const t = mint();
    expect(verify(t.token)).toEqual({ ok: true, shard: SHARD, hash: t.hash, expiresAt: NOW + 60_000 });
    expect(verify(t.token, { kind: ["user", "org"] }).ok).toBe(true);
    expect(tokenHash(t.token)).toBe(t.hash);
    expect(t.hash).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it("refuses every byte changed, and every shorter or longer length", () => {
    const { token } = mint({ ttlMs: "never" });
    const raw = Buffer.from(token.slice(4), "base64url");
    for (let i = 0; i < raw.length; i++) {
      const other = Buffer.from(raw);
      other[i]! ^= 1 << (i % 8);
      expect(verify(`et1_${other.toString("base64url")}`)).toMatchObject({ ok: false });
    }
    for (let n = 0; n < token.length; n++) expect(verify(token.slice(0, n))).toEqual(INVALID);
    for (const more of ["A", "AA", "=", "\n", "A".repeat(43)]) expect(verify(token + more)).toEqual(INVALID);
  });

  it("one token has one spelling", () => {
    // 70 bytes leave 4 spare bits in the last character: the 15 others decode to the same bytes.
    const A = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    const { token } = mint();
    const others = [...A].map((c) => token.slice(0, -1) + c).filter((t) => t !== token && Buffer.from(t.slice(4), "base64url").equals(Buffer.from(token.slice(4), "base64url")));
    expect(others).toHaveLength(15);
    for (const t of [...others, `${token}==`, token.replace("et1_", "ET1_"), ` ${token}`]) {
      expect(verify(t)).toEqual(INVALID);
      expect(tokenHash(t)).toBeNull();
    }
  });

  it("refuses another purpose, component, bind, kind or secret, all in one way", () => {
    const { token } = mint();
    expect(verify(token, { purpose: "share" })).toEqual(INVALID);
    expect(verify(token, {}, { component: "email" })).toEqual(INVALID);
    expect(verify(token, { kind: "user" })).toEqual(INVALID);
    expect(verify(token, { kind: ["orgs", "or"] })).toEqual(INVALID);
    for (const bind of ["", "x", undefined, null]) expect(verify(token, { bind })).toEqual(INVALID);
    const bound = mint({ bind: "a" }).token;
    for (const o of [{}, { bind: "" }, { bind: "b" }, { bind: undefined }, { bind: null }, { bind: "a".repeat(300) }, { bind: ["a"] as unknown as string }]) expect(verify(bound, o)).toEqual(INVALID);
    expect(verify(bound, { bind: "a" }).ok).toBe(true);
    expect(verify(mint({ bind: "" }).token)).toEqual(INVALID);
    // The fields are told apart by their lengths, not by where one ends.
    expect(verify(mint({ purpose: "ab" }, { component: "c" }).token, { purpose: "b" }, { component: "ca" })).toEqual(INVALID);
    expect(verifyToken(tokenKeys([[0, `${SECRET}!`]]), { component: "", now: NOW, isShard }, token, { purpose: "invite", kind: "org" })).toEqual(INVALID);
  });

  it("refuses what a request may hold instead of a token", () => {
    for (const x of [null, undefined, "", 7, {}, [mint().token], "et1_", "et1_!!!!", "x".repeat(100_000), `et1_${"A".repeat(100_000)}`]) expect(verify(x)).toEqual(INVALID);
  });

  it("decodes nothing that is longer than the longest token", () => {
    const spy = vi.spyOn(globalThis, "atob");
    try {
      expect(verify(`et1_${"A".repeat(2000)}`)).toEqual(INVALID);
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it("says `expired` only of a real token, at its second", () => {
    const t = mint();
    expect(verify(t.token, {}, { now: NOW + 59_999 }).ok).toBe(true);
    expect(verify(t.token, {}, { now: NOW + 60_000 })).toEqual({ ok: false, why: "expired" });
    expect(verify(t.token, { purpose: "share" }, { now: NOW + 60_000 })).toEqual(INVALID);
    // The kind is read after the expiry (routing.md §2.3).
    expect(verify(t.token, { kind: "user" }, { now: NOW + 60_000 })).toEqual({ ok: false, why: "expired" });
    expect(verify(mint({ ttlMs: "never" }).token, {}, { now: NOW * 10 }).ok).toBe(true);
  });

  it("refuses a signed name that is no shard's, is badly padded, or is not UTF-8", () => {
    const signed = (plain: Buffer | null, shard = SHARD) => reference({ secret: SECRET, gen: 0, exp: 0xffffffff, nonce: new Uint8Array(16), shard, component: "", purpose: "invite", ...(plain ? { plain } : {}) });
    const padded = (bytes: Buffer, len = bytes.length, size = 32) => {
      const b = Buffer.alloc(size);
      b.writeUInt16BE(len);
      bytes.copy(b, 2);
      return b;
    };
    expect(verify(signed(padded(Buffer.from("org:a"))))).toMatchObject({ ok: true, shard: "org:a" });
    for (const name of ["_dir:0", "_dir:root", "org", "org:", ":a", "org:a b"]) expect(verify(signed(null, name), { kind: ["org", "_dir", "", "or"].filter(Boolean) })).toEqual(INVALID);
    const junk = padded(Buffer.from("org:a"));
    junk[31] = 1;
    for (const plain of [junk, padded(Buffer.from("org:a"), 31), padded(Buffer.from("org:a"), 0xffff), padded(Buffer.from("org:a"), 5, 64), padded(Buffer.from([0x6f, 0x72, 0x67, 0x3a, 0xff]))]) expect(verify(signed(plain))).toEqual(INVALID);
  });

  it("the caller's own mistakes throw", () => {
    const { token } = mint();
    for (const kind of [undefined, "", [], [""], 7]) expect(() => verify(token, { kind: kind as string })).toThrow(/kind must name/);
    expect(() => verify(token, { purpose: "" })).toThrow(/purpose must be/);
  });
});

describe("keys", () => {
  const at = { component: "", now: NOW, isShard };
  const o = { purpose: "invite", kind: "org" };

  it("the newest generation signs, and older ones keep verifying until they are deleted", () => {
    const old = mint().token;
    const rotated = tokenKeys([[2, "second-secret-of-at-least-32-bytes!"], [0, SECRET]]);
    const fresh = mintToken(rotated, { shard: SHARD, component: "", now: NOW }, { purpose: "invite", ttlMs: "never" }).token;
    expect(verifyToken(rotated, at, old, o).ok).toBe(true);
    expect(verifyToken(rotated, at, fresh, o).ok).toBe(true);
    expect(verifyToken(tokenKeys([[2, "second-secret-of-at-least-32-bytes!"]]), at, old, o)).toEqual(INVALID);
    // A Worker that has not seen the rotation yet: told apart in the metrics only.
    expect(verifyToken(keys, at, fresh, o)).toEqual({ ok: false, why: "ahead" });
  });

  it("no secret, or a newest one below 32 bytes, throws; an older one below verifies nothing", () => {
    expect(() => tokenKeys([])).toThrow(expect.objectContaining({ code: "TokenSecretMissing", message: expect.stringContaining("is not set") }));
    expect(() => tokenKeys([[1, "short"], [0, SECRET]])).toThrow(expect.objectContaining({ code: "TokenSecretMissing", message: expect.stringContaining("generation 1") }));
    const short = "x".repeat(31);
    const forged = reference({ secret: short, gen: 0, exp: 0xffffffff, nonce: new Uint8Array(16), shard: SHARD, component: "", purpose: "invite" });
    expect(verifyToken(tokenKeys([[1, SECRET], [0, short]]), at, forged, o)).toEqual(INVALID);
  });

  it("counts the secret's 32 bytes in bytes, and keeps the keys of two secrets of one length apart", () => {
    const at16 = tokenKeys([[0, "é".repeat(16)]]);
    expect(at16.secrets.size).toBe(1);
    expect(() => tokenKeys([[0, "é".repeat(15) + "e"]])).toThrow(/shorter than 32 bytes/);
    const [a, b] = ["a", "b"].map((c) => tokenKeys([[0, c.repeat(32)]])) as [typeof keys, typeof keys];
    const from = (k: typeof keys) => mintToken(k, { shard: SHARD, component: "", now: NOW }, { purpose: "invite", ttlMs: "never" }).token;
    const [ta, tb] = [from(a), from(b)];
    expect([verifyToken(a, at, ta, o).ok, verifyToken(b, at, tb, o).ok]).toEqual([true, true]);
    expect([verifyToken(a, at, tb, o), verifyToken(b, at, ta, o)]).toEqual([INVALID, INVALID]);
  });

  it("refuses a generation that does not fit in a token", () => {
    expect(tokenKeys([[0xffff, SECRET]]).newest).toBe(0xffff);
    for (const gen of [0x10000, -1, 1.5]) expect(() => tokenKeys([[0, SECRET], [gen, SECRET]])).toThrow(expect.objectContaining({ code: "TokenSecretMissing", message: expect.stringContaining(`generation ${gen} `) }));
  });

  it("compares in a time that does not depend on where two values differ", () => {
    expect(equalBytes(Uint8Array.of(1, 2), Uint8Array.of(1, 2))).toBe(true);
    expect(equalBytes(Uint8Array.of(1, 2), Uint8Array.of(1, 3))).toBe(false);
    expect(equalBytes(Uint8Array.of(1), Uint8Array.of(1, 0))).toBe(false);
    expect(equalText("ab", "ab") && !equalText("ab", "aB") && !equalText("", "a")).toBe(true);
  });
});

describe("ctx.tokens", () => {
  const schema = defineSchema({ tables: { invites: defineTable({ tokenHash: v.string() }).index("by_token_hash", ["tokenHash"]) } });
  const invite = mutationGeneric({
    args: {},
    handler: (ctx) => {
      const t = ctx.tokens.mint({ purpose: "invite", ttlMs: 60_000 });
      ctx.db.insert("invites", { tokenHash: t.hash });
      return t;
    },
  });
  const engine = (o: { shard?: string; tokens?: () => ReturnType<typeof tokenKeys>; random?: () => number }) => {
    const e = createEngine({ ...(o.random ? { random: o.random } : {}), schema, functions: { invites: { invite } }, driver: createNodeSqliteDriver(), now: () => NOW, ...(o.tokens ? { tokens: o.tokens } : {}), ...(o.shard ? { shardName: () => o.shard } : {}) });
    e.migrate();
    return e;
  };

  it("a mutation's token names its shard", () => {
    const t = engine({ shard: SHARD, tokens: () => keys }).runMutation("invites:invite", {}).value as ReturnType<typeof mint>;
    expect(verify(t.token)).toEqual({ ok: true, shard: SHARD, hash: t.hash, expiresAt: t.expiresAt });
  });

  it("its nonce never comes from `ctx.random()`: two runs with the same randomness mint two tokens", () => {
    const token = () => (engine({ shard: SHARD, tokens: () => keys, random: () => 0.5 }).runMutation("invites:invite", {}).value as ReturnType<typeof mint>).token;
    expect(token()).not.toBe(token());
  });

  it("without a secret, or in a shard that does not know its name, `mint` throws", () => {
    expect(() => engine({ shard: SHARD }).runMutation("invites:invite", {})).toThrow(expect.objectContaining({ code: "TokenSecretMissing" }));
    expect(() => engine({ tokens: () => keys }).runMutation("invites:invite", {})).toThrow(/name is not known/);
  });

  it("an action tells only `invalid` or `expired`, and its host is told more", async () => {
    const seen: string[] = [];
    const o = () => ({ purpose: "invite", kind: "org" });
    let now = NOW;
    const api = (shard: string | null) => actionTokens({ keys: () => keys, component: "", shard, isShard, now: () => now, onRefused: (why) => seen.push(why) });
    const t = api(SHARD).mint({ purpose: "invite", ttlMs: 1000 });
    expect(await api(null).verify(t.token, o())).toMatchObject({ ok: true, shard: SHARD });
    const ahead = mintToken(tokenKeys([[1, SECRET]]), { shard: SHARD, component: "", now }, { purpose: "invite", ttlMs: "never" }).token;
    expect(await api(null).verify(ahead, o())).toEqual({ ok: false, reason: "invalid" });
    expect(await api(null).verify("x", o())).toEqual({ ok: false, reason: "invalid" });
    now += 1000;
    expect(await api(null).verify(t.token, o())).toEqual({ ok: false, reason: "expired" });
    expect(seen).toEqual(["ahead", "invalid", "expired"]);
    expect(() => api(null).mint({ purpose: "invite", ttlMs: 1 })).toThrow(/HTTP action has no shard/);
  });
});
