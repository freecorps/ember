/**
 * #407 m-4 (Gitar): `hostnames()` keeps no failed load. Its own file: the loaded parser is module state, and every
 * other SSO test loads it first.
 */
import { expect, it } from "vitest";
import { hostnames } from "../../src/shards/sso-domains.ts";

it("a failed load of tldts-core is not cached: the next call loads it again", async () => {
  await expect(hostnames(() => Promise.reject(new Error("load failed")))).rejects.toThrow("load failed");
  const hn = await hostnames();
  expect(hn("Acme.COM")).toBe("acme.com");
  // Loaded, kept: a later failing loader is never called.
  expect(await hostnames(() => Promise.reject(new Error("not called")))).toBe(hn);
});
