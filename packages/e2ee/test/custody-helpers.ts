/**
 * Test helpers for PR 4 (custody, pairing, backup): a fast stand-in for scrypt (CI cannot pay 128 MiB per derivation
 * in every case of the matrix; the floor is still enforced on the parameters, and test/node/passphrase.test.ts runs
 * the real one), and a check that no secret surfaces in an error.
 */
import { errorInfo } from "@freecorps/ember-server";
import { bytesToBase64 } from "@freecorps/ember-values";
import { expect } from "vitest";
import type { ScryptRunner } from "../src/custody/passphrase.ts";
import { hex, hkdf } from "../src/crypto/index.ts";

/** A runner that records each job's parameters and derives `HKDF(passphrase, salt, "test-kdf:N,r,p")` (fast, deterministic). */
export function fakeRunner(): ScryptRunner & { calls: { N: number; r: number; p: number }[] } {
  const calls: { N: number; r: number; p: number }[] = [];
  const run: ScryptRunner = async (job) => {
    calls.push({ N: job.params.N, r: job.params.r, p: job.params.p });
    return hkdf(job.passphrase, job.params.salt, new TextEncoder().encode(`test-kdf:${job.params.N},${job.params.r},${job.params.p}`), job.params.dkLen);
  };
  return Object.assign(run, { calls });
}

const enc = new TextEncoder();

/** Every place an error could carry a secret. */
export function surfaces(e: unknown): string {
  const err = e as Error & { data?: unknown; cause?: unknown };
  return [
    String(err?.message),
    String(err),
    String(err?.stack ?? ""),
    JSON.stringify(err),
    JSON.stringify(err?.data ?? null),
    JSON.stringify(errorInfo(err)),
    String(err?.cause ?? ""),
  ].join("\n");
}

/** Asserts none of `secrets` (strings, or bytes in hex / base64 / base64url) is in `e`. */
export function expectNoSecret(e: unknown, secrets: readonly (string | Uint8Array)[]): void {
  const s = surfaces(e);
  for (const x of secrets) {
    const forms = typeof x === "string" ? [x, bytesToBase64(enc.encode(x)), hex(enc.encode(x))] : [hex(x), hex(x.subarray(0, 12)), bytesToBase64(x), bytesToBase64(x, true)];
    for (const f of forms) expect(s.includes(f), `a secret surfaced in ${(e as { code?: string })?.code}`).toBe(false);
  }
}

/** The error a promise rejects with (fails the test when it resolves). */
export async function errorOf(p: Promise<unknown> | (() => unknown)): Promise<{ code?: string; data?: unknown; kind?: string }> {
  try {
    await (typeof p === "function" ? p() : p);
  } catch (e) {
    return e as { code?: string; data?: unknown };
  }
  throw new Error("expected an error");
}

/** A minimal user chain verified for a UMK-derived identity (what `setupEncryptedAccount` builds). */
export const sameError = (a: { code?: string; data?: unknown }, b: { code?: string; data?: unknown }) => {
  expect(a.code).toBe(b.code);
  expect(JSON.stringify(a.data)).toBe(JSON.stringify(b.data));
};
