/**
 * `#k=` links with a password: wrong password, no password, wrong key, tampered payload and tampered scrypt
 * parameters all fail the same way (no oracle), and the scrypt overrides a link was made with survive parsing.
 *
 * Node only, with a stand-in for the scrypt derivation: the matrix needs a dozen derivations, and at the production
 * floor (64 MiB) each costs seconds inside workerd. The stand-in is test-only (`vi.mock` of this file's imports) and
 * keeps every check of the real one: the parameters are still validated against the floor and the caller's limits
 * (`validateScryptParams`), and the key still depends on the password, the salt and every parameter. The real
 * derivation at the floor is exercised by `test/grants.test.ts` (Node and workerd) and the workerd attack suite.
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("../../src/crypto/scrypt.ts", async (importOriginal) => {
  const real = await importOriginal<typeof import("../../src/crypto/scrypt.ts")>();
  const { hmacSha256 } = await import("../../src/crypto/hkdf.ts");
  const { concat, utf8 } = await import("../../src/crypto/bytes.ts");
  return {
    ...real,
    deriveScryptKey: async (passphrase: string | Uint8Array, params: Parameters<typeof real.deriveScryptKey>[1], options: { limits?: Parameters<typeof real.validateScryptParams>[1] } = {}) => {
      real.validateScryptParams(params, options.limits);
      const pw = typeof passphrase === "string" ? utf8(passphrase) : passphrase;
      const n = new Uint8Array(new Uint32Array([params.N, params.r, params.p, params.dkLen]).buffer);
      return hmacSha256(concat(params.salt, n), pw).subarray(0, params.dkLen);
    },
  };
});

const { randomBytes } = await import("../../src/crypto/index.ts");
const { sealEnvelope, unwrapDek, envelopeContext } = await import("../../src/envelope-crypto.ts");
const { isE2eeError } = await import("../../src/errors.ts");
const { createLinkGrant, openLink, parseGrant } = await import("../../src/grants.ts");
const { deriveScopeKeys, newScopeSecret, scopePublicKey } = await import("../../src/keys.ts");
const { verifyOrgSigchain } = await import("../../src/sigchain.ts");
const { makeOrg, makeUser, memberKey, orgEvent, signer } = await import("../chains.ts");

const SCRYPT = { N: 2 ** 16, r: 8, p: 1 };
const doc = { shard: "org:acme", table: "messages", docId: "msg_01" };
const PASSWORD = "hunter2-correct";

async function setup() {
  const ana = makeUser("ana");
  const org = makeOrg("acme", ana);
  orgEvent(org, ana, memberKey(ana));
  const secret = newScopeSecret();
  const ref = { orgId: "acme", chainGen: 1, scope: "org:acme", epoch: 1 };
  orgEvent(org, ana, { type: "rotate_org_epoch", epoch: 1, publicKey: scopePublicKey(secret, "x25519", ref) });
  const keys = deriveScopeKeys(secret, "x25519", ref);
  const envelope = await sealEnvelope({ doc, scope: "org:acme", epoch: 1, key: { wkm: "scope-aes-gcm", scopeKey: keys.scopeKey }, fields: { subject: "hi", body: "secret plan" } });
  const dek = await unwrapDek(envelopeContext(doc, envelope), envelope, { wkm: "scope-aes-gcm", scopeKey: keys.scopeKey });
  return { ana, envelope, dek, verifiedOrg: verifyOrgSigchain(org.chain, { orgId: "acme" }) };
}

async function failure(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
  } catch (e) {
    return e;
  }
  throw new Error("expected a rejection");
}
const shape = (e: unknown) => JSON.stringify({ code: (e as { code?: string }).code, message: (e as Error).message, data: (e as { data: unknown }).data, cause: (e as { cause?: unknown }).cause, keys: Object.keys(e as object).sort() });

/** The grant with its encoded scrypt parameters replaced (same length), wrap and everything else untouched. */
function withScrypt(grant: { body: Uint8Array; sig: Uint8Array }, from: string, to: string) {
  const a = new TextEncoder().encode(from);
  const b = new TextEncoder().encode(to);
  expect(b.length).toBe(a.length);
  const body = new Uint8Array(grant.body);
  for (let i = 0; i + a.length <= body.length; i++) {
    if (a.every((x, j) => body[i + j] === x)) {
      body.set(b, i);
      return { body, sig: grant.sig };
    }
  }
  throw new Error("scrypt string not found");
}

describe("links with a password: no oracle", () => {
  it("wrong password, no password, wrong key, tampered payload and tampered parameters fail identically", async () => {
    const { ana, envelope, dek, verifiedOrg } = await setup();
    const l = await createLinkGrant({ org: "acme", item: doc, kc: envelope.kc, dek, password: PASSWORD, scrypt: SCRYPT, grantor: { userId: "ana", signer: signer(ana.master) }, now: 1, verifiedOrg });
    const base = { grant: l.grant, doc, envelope, fragmentKey: l.fragmentKey, now: 2 };
    // The success control: the right password opens THIS envelope (the grant wraps its DEK).
    expect((await openLink({ ...base, password: PASSWORD })).fields.body).toBe("secret plan");
    const ct = new Uint8Array(envelope.ct);
    ct[0]! ^= 1;
    const badPayload = await failure(openLink({ ...base, envelope: { ...envelope, ct }, password: PASSWORD }));
    const cases = [
      await failure(openLink({ ...base, password: "hunter3" })),
      await failure(openLink(base)),
      await failure(openLink({ ...base, fragmentKey: randomBytes(32), password: PASSWORD })),
    ];
    // The server swaps only the encoded parameters (another salt, same length): the wrap commits to them.
    const encoded = (parseGrant(l.grant).target as { scrypt: string }).scrypt;
    const otherSalt = (parseGrant((await createLinkGrant({ org: "acme", item: doc, kc: envelope.kc, dek, password: PASSWORD, scrypt: SCRYPT, grantor: { userId: "ana", signer: signer(ana.master) }, now: 1, verifiedOrg })).grant).target as { scrypt: string }).scrypt;
    const swapped = withScrypt(l.grant, encoded, otherSalt);
    expect(parseGrant(swapped).wrap).toEqual(parseGrant(l.grant).wrap);
    cases.push(await failure(openLink({ ...base, grant: swapped, password: PASSWORD })));
    expect((badPayload as { data: unknown }).data).toEqual({ stage: "payload" });
    for (const e of cases) expect(shape(e)).toBe(shape(badPayload));
    for (const e of [cases[0], badPayload]) expect(isE2eeError(JSON.parse(JSON.stringify({ name: "AppError", kind: "app", code: (e as { code: string }).code, message: (e as Error).message, data: (e as { data: unknown }).data })))).toBe(true);
    // The error never carries the password nor the link key.
    for (const e of [...cases, badPayload]) {
      const text = JSON.stringify(e) + String((e as Error).message);
      expect(text).not.toContain(PASSWORD);
      expect(text).not.toContain("hunter3");
    }
  });

  it("a link made with a supported scrypt override (p: 3, maxP: 3) parses; only clients with that override pay for it", async () => {
    const { ana, envelope, dek, verifiedOrg } = await setup();
    const l = await createLinkGrant({ org: "acme", item: doc, kc: envelope.kc, dek, password: PASSWORD, scrypt: { ...SCRYPT, p: 3 }, scryptLimits: { maxP: 3 }, grantor: { userId: "ana", signer: signer(ana.master) }, now: 1, verifiedOrg });
    expect((parseGrant(l.grant).target as { scrypt: string }).scrypt).toContain("p=3");
    const base = { grant: l.grant, doc, envelope, fragmentKey: l.fragmentKey, password: PASSWORD, now: 2 };
    expect(await failure(openLink(base))).toMatchObject({ code: "E2eeDecryptFailed", data: { stage: "payload" } });
    expect((await openLink({ ...base, scryptLimits: { maxP: 3 } })).fields.subject).toBe("hi");
    // Beyond the hard limits nothing parses (p = 5 > 4).
    const tooMuch = withScrypt(l.grant, "p=3", "p=5");
    expect(() => parseGrant(tooMuch)).toThrow(expect.objectContaining({ code: "E2eeGrantInvalid" }));
  });
});
