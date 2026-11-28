import { expect } from "vitest";


/** Asserts `p` rejects with one of this package's errors, `code` (and `data` matching `data`, if given). */
export async function rejectsWith(p: Promise<unknown> | (() => unknown), code: string, data?: Record<string, unknown>): Promise<unknown> {
  let err: unknown;
  try {
    await (typeof p === "function" ? p() : p);
  } catch (e) {
    err = e;
  }
  expect(err, `expected ${code}`).toBeDefined();
  expect((err as { code?: unknown }).code).toBe(code);
  expect((err as { kind?: unknown }).kind).toBe("app");
  if (data) expect((err as { data?: unknown }).data).toMatchObject(data);
  return err;
}

export const flip = (b: Uint8Array, i: number, bit = 1): Uint8Array => {
  const c = new Uint8Array(b);
  c[i]! ^= bit;
  return c;
};
