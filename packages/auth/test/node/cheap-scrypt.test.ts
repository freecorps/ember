/** `cheap-scrypt.ts`: Better Auth's own functions, over the hash of this suite. */
import * as crypto from "node:crypto";
import { hashPassword, verifyPassword } from "better-auth/crypto";
import { describe, expect, inject, it } from "vitest";
import { defaultHasher } from "../../src/password.ts";
import { asked } from "./cheap-scrypt.ts";

const cheap = inject("cheapScrypt");

describe("the Node suite's password hash", () => {
  it.each([["Better Auth", hashPassword], ["the Worker's own hasher", defaultHasher.hash]] as const)("%s asks for the cost that production has", async (_, hashOf) => {
    asked.length = 0;
    const hash = await hashOf("correct horse battery staple");
    if (cheap) expect(asked).toEqual([{ length: 64, N: 16384, r: 16, p: 1, maxmem: 128 * 16384 * 16 * 2 }]);
    const [salt, key] = hash.split(":") as [string, string];
    expect(salt).toMatch(/^[0-9a-f]{32}$/);
    // With EMBER_TESTS_FULL=1 the hash is made at that cost, else with N = 16 and nothing else changed.
    expect(cheap).toBe(process.env["EMBER_TESTS_FULL"] !== "1");
    expect(key).toBe(crypto.scryptSync("correct horse battery staple", salt, 64, { N: cheap ? 16 : 16384, r: 16, p: 1, maxmem: 128 * 16384 * 16 * 2 }).toString("hex"));
  });

  it("a hash verifies its own password and no other, and two of one password differ", async () => {
    const [a, b] = await Promise.all([defaultHasher.hash("one"), defaultHasher.hash("one")]);
    expect(a).not.toBe(b);
    for (const hash of [a, b]) {
      expect(await verifyPassword({ hash, password: "one" })).toBe(true);
      expect(await verifyPassword({ hash, password: "two" })).toBe(false);
      expect(await defaultHasher.verify({ hash, password: "one" })).toBe(true);
      expect(await defaultHasher.verify({ hash, password: "two" })).toBe(false);
    }
  });

  it("scrypt with any other parameter is Node's", async () => {
    const at = { N: 16384, r: 16, p: 1, maxmem: 128 * 16384 * 16 * 2 };
    for (const [length, o] of [[32, at], [64, { ...at, N: 8192 }], [64, { ...at, r: 8 }], [64, { ...at, p: 2 }]] as const) {
      const key = await new Promise((resolve, reject) => crypto.scrypt("p", "salt", length, o, (e, k) => (e ? reject(e) : resolve(k))));
      expect(key).toEqual(crypto.scryptSync("p", "salt", length, o));
    }
  });
});
