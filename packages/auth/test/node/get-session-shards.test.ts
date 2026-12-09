/**
 * #217 Q12 on Auth shards: the Worker's `/get-session` path is the refresh path's. c1 (#361) refused `ember.refresh`
 * mode "worker" under `testShards` with N > 1 (c1-9), so no isolate could serve a session from a grant another shard's
 * keys signed; c4b gives every shard its own path (keys, feed, snapshot), so both Workers build at N > 1 now, and the
 * per-shard behaviour is `test/refresh-shards.test.ts`'s. At N = 1 the flag installs nothing and Q12 is on as before.
 * Plain Node: `cloudflare:workers` stubbed.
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

describe("/get-session in the Worker on Auth shards (#217 Q12 × c1-9, lifted by c4b)", () => {
  it("N > 1: the full and the lazy Worker build with mode \"worker\", whose per-shard paths serve /get-session", () => {
    expect(known.refresh?.getSession).toEqual({ on: true });
    const sharded = withTestShards({ project: "acme" }, { shards: 4, placeKey: KEY_HEX });
    expect(emberAuth(config, sharded).workerStats()).toMatchObject({ refreshes: 0, getSessions: 0 });
    expect(emberAuthLazy(async () => ({ default: config }), { ...sharded, static: known }).workerStats()).toMatchObject({ refreshes: 0, getSessions: 0 });
  });

  it("N = 1: the flag installs nothing, and the Worker builds with /get-session on", () => {
    const one = withTestShards({ project: "acme" }, { shards: 1 });
    expect(emberAuth(config, one).workerStats().getSessions).toBe(0);
    expect(emberAuthLazy(async () => ({ default: config }), { ...one, static: known }).workerStats().getSessions).toBe(0);
  });
});
