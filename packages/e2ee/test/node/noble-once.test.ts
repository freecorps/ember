/**
 * `noble-once/`: the library's own answers, each computed once, whatever a caller does with its bytes afterwards; and
 * Node's Ed25519 signatures in the place of the library's, the same bytes.
 */
import { randomBytes as random } from "node:crypto";
import { ed25519 as curve } from "@noble/curves/ed25519.js";
import { ml_dsa65 as dsa } from "@noble/post-quantum/ml-dsa.js";
import { describe, expect, it } from "vitest";
import { ed25519Keygen, ed25519PublicKey, ed25519Sign, ed25519Verify, generateSigningKeyPair, sign, signingPublicKey, verify } from "../../src/crypto/index.ts";
import { mlDsa65Keygen, mlDsa65Sign, mlDsa65Verify } from "../../src/crypto/pq.ts";
import { verifyUserSigchain } from "../../src/sigchain.ts";
import { append, makeUser, pub, signer } from "../chains.ts";
import { ed25519 as library } from "./noble-once/library.ts";
import { once } from "./noble-once/once.ts";

const bytes = (...b: number[]) => Uint8Array.from(b);
const randomBytes = (n: number) => new Uint8Array(random(n));

describe("once", () => {
  const counted = () => {
    const calls: unknown[][] = [];
    const fn = once((...args: unknown[]) => {
      calls.push(args);
      return calls.length % 2 === 1;
    });
    return { calls, fn };
  };

  it("asks once per input, and a byte, a length, a flag or a place that differs is another input", () => {
    const { calls, fn } = counted();
    const inputs = [
      [bytes(1, 2), bytes(3)],
      [bytes(1), bytes(2, 3)],
      [bytes(1, 2), bytes(4)],
      [bytes(3), bytes(1, 2)],
      [bytes(1, 2), bytes(3), undefined],
      [bytes(1, 2), bytes(3), { zip215: false }],
      [bytes(1, 2), bytes(3), { zip215: true }],
      [bytes(1, 2), bytes(3), { context: bytes(1) }],
      [bytes(1, 2), bytes(3), { context: bytes(2) }],
      [bytes(1, 2), bytes(3), {}],
      [bytes(1, 2)],
      [],
    ];
    const first = inputs.map((i) => fn(...i));
    expect(calls).toHaveLength(inputs.length);
    expect(inputs.map((i) => fn(...i))).toEqual(first);
    expect(calls).toHaveLength(inputs.length);
  });

  it("goes by the bytes at the time of the call, not by the array", () => {
    const { calls, fn } = counted();
    const b = bytes(1, 2);
    fn(b);
    b[0] = 9;
    fn(b);
    fn(bytes(1, 2));
    expect(calls).toHaveLength(2);
  });

  it("asks each time for an argument of another kind, and keeps no error", () => {
    const { calls, fn } = counted();
    for (const odd of ["text", 1, null, [bytes(1)], { deep: { a: 1 } }]) for (let i = 0; i < 2; i++) fn(bytes(1), odd);
    expect(calls).toHaveLength(10);
    let n = 0;
    const throws = once((_: Uint8Array): boolean => {
      throw new Error(`refused ${++n}`);
    });
    expect(() => throws(bytes(1))).toThrow("refused 1");
    expect(() => throws(bytes(1))).toThrow("refused 2");
  });

  it("gives a copy each time: wiping one leaves the next whole", () => {
    const pair = once((seed: Uint8Array) => ({ secretKey: seed.slice(), publicKey: bytes(7) }));
    for (let i = 0; i < 3; i++) {
      const p = pair(bytes(5, 6));
      expect(p).toEqual({ secretKey: bytes(5, 6), publicKey: bytes(7) });
      p.secretKey.fill(0);
      p.publicKey.fill(0);
    }
  });
});

describe("the package's signatures over it", () => {
  it("the Node suite's library is the one that answers once, or with EMBER_TESTS_FULL=1 the library itself", () => {
    const full = process.env["EMBER_TESTS_FULL"] === "1";
    const { secretKey } = ed25519Keygen();
    const key = ed25519PublicKey(secretKey);
    expect(key).toEqual(curve.getPublicKey(secretKey));
    // The library's own object, with the functions that answer once in the place of its own.
    for (const fn of [curve.getPublicKey, curve.verify, dsa.verify]) expect(fn.toString().includes("answers.get(key)")).toBe(!full);
    expect(curve.sign === library.sign).toBe(full);
  });

  // RFC 8032's own vectors are in `vectors.test.ts`, which runs over the same substitute.
  it("a signature is the library's, byte for byte, and the library takes it", () => {
    const messages = [new Uint8Array(0), bytes(0), new Uint8Array(200_000).fill(7), ...Array.from({ length: 30 }, (_, i) => randomBytes(1 + 7 * i))];
    const secrets = [new Uint8Array(32), new Uint8Array(32).fill(0xff), ...messages.map(() => randomBytes(32))];
    for (const [i, secret] of secrets.entries()) {
      const m = messages[i % messages.length]!;
      const [key, before] = [secret.slice(), m.slice()];
      const s = curve.sign(m, secret);
      expect(s).toEqual(library.sign(m, secret));
      expect(library.verify(s, m, library.getPublicKey(secret), { zip215: false })).toBe(true);
      // Neither argument is written, and the answer is the caller's own.
      expect([secret, m]).toEqual([key, before]);
      s.fill(0);
      expect(curve.sign(m, secret)).toEqual(library.sign(m, secret));
    }
    // Parts of a larger array, as the halves of the hybrid suite's secret key are.
    const both = randomBytes(64);
    expect(curve.sign(both.subarray(8, 20), both.subarray(32))).toEqual(library.sign(both.slice(8, 20), both.slice(32)));
  });

  it("what the library refuses to sign, it refuses", () => {
    const answer = (sign: typeof curve.sign, args: unknown[]) => {
      try {
        return (sign as (...args: unknown[]) => Uint8Array)(...args);
      } catch (e) {
        return String(e);
      }
    };
    const secret = randomBytes(32);
    for (const args of [[bytes(1), randomBytes(31)], [bytes(1), randomBytes(33)], [bytes(1), randomBytes(64)], [bytes(1), "secret"], ["text", secret], [undefined, secret], [bytes(1), secret, { context: bytes(1) }], [bytes(1), secret, {}]]) {
      expect(answer(curve.sign, args)).toEqual(answer(library.sign, args));
    }
  });

  it("a check that failed fails again, a good one after it is good, and each again", () => {
    const { publicKey, secretKey } = ed25519Keygen();
    const m = bytes(1, 2, 3);
    const s = ed25519Sign(secretKey, m);
    const bad = s.slice();
    bad[3]! ^= 1;
    for (let i = 0; i < 2; i++) {
      expect(ed25519Verify(publicKey, m, bad)).toBe(false);
      expect(ed25519Verify(publicKey, m, s)).toBe(true);
      expect(ed25519Verify(publicKey, bytes(1, 2, 4), s)).toBe(false);
      expect(ed25519Verify(ed25519Keygen().publicKey, m, s)).toBe(false);
    }
  });

  it("an ML-DSA check under another context is another check", () => {
    const { publicKey, secretKey } = mlDsa65Keygen();
    const s = mlDsa65Sign(secretKey, bytes(1), { context: bytes(7) });
    for (let i = 0; i < 2; i++) {
      expect(mlDsa65Verify(publicKey, bytes(1), s, { context: bytes(7) })).toBe(true);
      expect(mlDsa65Verify(publicKey, bytes(1), s, { context: bytes(8) })).toBe(false);
      expect(mlDsa65Verify(publicKey, bytes(1), s)).toBe(false);
    }
  });

  it("the hybrid suite signs again after its expanded key was wiped", () => {
    const k = generateSigningKeyPair("pq-hybrid");
    for (let i = 0; i < 2; i++) {
      const s = sign("pq-hybrid", k.secretKey, "sigchain:user", bytes(i));
      expect(verify("pq-hybrid", k.publicKey, "sigchain:user", bytes(i), s)).toBe(true);
      expect(verify("pq-hybrid", k.publicKey, "sigchain:org", bytes(i), s)).toBe(false);
      s[s.length - 1]! ^= 1;
      expect(verify("pq-hybrid", k.publicKey, "sigchain:user", bytes(i), s)).toBe(false);
    }
  });

  // Every good one is checked first, and again after: its answer is kept while the tampered one is asked.
  describe.each(["classic", "pq-hybrid"] as const)("what was tampered with never gets the answer of what was not (%s)", (suite) => {
    const flip = (b: Uint8Array, i: number) => {
      const c = b.slice();
      c[i]! ^= 1;
      return c;
    };

    it("a key, a signature, a message, a context", () => {
      const k = generateSigningKeyPair(suite);
      const m = bytes(1, 2, 3);
      const s = sign(suite, k.secretKey, "sigchain:user", m);
      const good = () => expect(verify(suite, k.publicKey, "sigchain:user", m, s)).toBe(true);
      good();
      for (let i = 0; i < 2; i++) {
        // In a hybrid one, each half.
        for (const at of [0, k.publicKey.length - 1]) expect(verify(suite, flip(k.publicKey, at), "sigchain:user", m, s)).toBe(false);
        for (const at of [0, s.length - 1]) expect(verify(suite, k.publicKey, "sigchain:user", m, flip(s, at))).toBe(false);
        expect(verify(suite, k.publicKey, "sigchain:user", flip(m, 0), s)).toBe(false);
        expect(verify(suite, k.publicKey, "sigchain:org", m, s)).toBe(false);
        good();
      }
      expect(signingPublicKey(suite, k.secretKey)).toEqual(k.publicKey);
      for (const at of [0, k.secretKey.length - 1]) expect(signingPublicKey(suite, flip(k.secretKey, at))).not.toEqual(k.publicKey);
    });

    it("a chain: a link's signature, its event, its order", () => {
      const ana = makeUser("ana", suite);
      const chain = (links: typeof ana.chain) => () => verifyUserSigchain(links, { verificationMode: "tofu-alert", userId: "ana" });
      const [init, device] = ana.chain as [(typeof ana.chain)[0], (typeof ana.chain)[0]];
      // Another device in the same place, signed by the same keys.
      const other = append([init], "user", "ana", { type: "add_device", deviceId: "ghost", signingKey: pub(ana.device) }, [signer(ana.master), signer(ana.device)]);
      const reason = (reason: string) => expect.objectContaining({ data: expect.objectContaining({ reason }) as unknown }) as Error;
      expect(chain(ana.chain)).not.toThrow();
      for (let i = 0; i < 2; i++) {
        for (const at of [0, 1]) expect(chain([init, { ...device, sigs: device.sigs.map((s, n) => (n === at ? flip(s, s.length - 1) : s)) }])).toThrow(reason("signature"));
        expect(chain([init, { body: other.body, sigs: device.sigs }])).toThrow(reason("signature"));
        expect(chain([device, init])).toThrow();
        expect(chain([init, other])).not.toThrow();
        expect(chain(ana.chain)).not.toThrow();
      }
    });
  });
});
