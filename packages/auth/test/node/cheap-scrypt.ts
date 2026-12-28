/**
 * The password hash of the Node suite (the setup file of `vitest.node.config.ts`): Node's own scrypt with N = 16 where
 * Better Auth asks for 16,384, since the suite makes about 1,400 hashes at 50 ms of CPU each. A hash still has a random
 * salt, its form and its length, is made off the main thread, and verifies its own password alone. It is not one that
 * production would verify, nor the other way round.
 *
 * - `EMBER_TESTS_FULL=1`: nothing here applies, and every hash has its real cost.
 * - Only Better Auth's exact parameters are answered so. Any other scrypt is Node's, as it was asked for.
 * - `cheap-scrypt.test.ts` holds the parameters that Better Auth asks for. The real cost also runs in the workerd suites
 *   (`test/passwords.test.ts`, `test/flows.test.ts`).
 * - It throws outside the Vitest project whose config provides `cheapScrypt`.
 */
import crypto from "node:crypto";
import { syncBuiltinESMExports } from "node:module";
import { inject } from "vitest";

declare module "vitest" {
  interface ProvidedContext {
    cheapScrypt: boolean;
  }
}

/** Each scrypt that was asked for: the key's length and the options (`cheap-scrypt.test.ts`). */
export const asked: Array<{ length: number } & crypto.ScryptOptions> = [];

const on = inject("cheapScrypt") as boolean | undefined;
if (on === undefined) throw new Error("cheap-scrypt.ts is for the Node suite of ember-auth alone (vitest.node.config.ts)");

if (on) {
  const real = crypto.scrypt as (...a: unknown[]) => void;
  const production = JSON.stringify({ length: 64, N: 16384, r: 16, p: 1, maxmem: 67_108_864 });
  crypto.scrypt = ((password: crypto.BinaryLike, salt: crypto.BinaryLike, length: number, ...rest: unknown[]) => {
    const [options, done] = rest;
    const call = { length, ...(typeof options === "object" ? options : {}) };
    asked.push(call);
    if (JSON.stringify(call) === production) real(password, salt, length, { ...call, N: 16 }, done);
    else real(password, salt, length, ...rest);
  }) as typeof crypto.scrypt;
  syncBuiltinESMExports();
}
