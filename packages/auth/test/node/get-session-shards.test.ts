/**
 * #217 Q12 on Auth shards (c1, #361): the Worker's `/get-session` path is the refresh path's, so it exists only at
 * N = 1. Under `testShards` with N > 1, `ember.refresh` mode "worker" (Q12 on included) is refused when the Worker is
 * built, full and lazy, so no isolate can serve a session from a grant another shard's keys signed; per-shard keys and
 * feeds are c4's. At N = 1 the flag installs nothing and Q12 is on as before. Plain Node: `cloudflare:workers` stubbed.
 */
import { describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({ DurableObject: class {}, env: {} }));

const { defineAuth, authStaticSettings } = await import("../../src/index.ts");
const { emberAuth } = await import("../../src/worker.ts");
const { emberAuthLazy } = await import("../../src/lazy.ts");
const { withTestShards } = await import("../../src/shards/flag.ts");

const KEY_HEX = "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff";
const config = defineAuth({ baseURL: "https://app.test", emailAndPassword: { enabled: true }, ember: { refresh: { mode: "worker", getSession: true } } });
const known = authStaticSettings(config)!;

describe("/get-session in the Worker is N = 1 only (#217 Q12 × c1)", () => {
  it("N > 1: the full and the lazy Worker refuse to build with mode \"worker\", whose path serves /get-session", () => {
    expect(known.refresh?.getSession).toEqual({ on: true });
    const sharded = withTestShards({ project: "acme" }, { shards: 4, placeKey: KEY_HEX });
    expect(() => emberAuth(config, sharded)).toThrow(/per-shard keys and feeds \(#217 c4\)/);
    expect(() => emberAuthLazy(async () => ({ default: config }), { ...sharded, static: known })).toThrow(/per-shard keys and feeds \(#217 c4\)/);
  });

  it("N = 1: the flag installs nothing, and the Worker builds with /get-session on", () => {
    const one = withTestShards({ project: "acme" }, { shards: 1 });
    expect(emberAuth(config, one).workerStats().getSessions).toBe(0);
    expect(emberAuthLazy(async () => ({ default: config }), { ...one, static: known }).workerStats().getSessions).toBe(0);
  });
});
