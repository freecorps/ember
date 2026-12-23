// What the runtime allows only under `ember dev` (local-dev.ts): never in a deployed environment that is named `local`,
// whose Worker has EMBER_ENV=local too (`ember deploy --env local`).
import { env as testEnv, runInDurableObject } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import { probeColo } from "../src/colo.ts";
import { isLocalDev } from "../src/local-dev.ts";
import { tokenKeysOf } from "../src/tokens.ts";
import { shardStub } from "./helpers.ts";

const DEPLOYED: Record<string, unknown> = { EMBER_ENV: "local", EMBER_PROJECT: "chat" };
const DEV = { ...DEPLOYED, EMBER_LOCAL_DEV: "1" };
afterEach(() => void vi.restoreAllMocks());

describe("a deployed environment named `local` is not `ember dev`", () => {
  it("only EMBER_LOCAL_DEV=1 says so", () => {
    for (const env of [DEPLOYED, {}, { EMBER_LOCAL_DEV: "0" }, { EMBER_LOCAL_DEV: true }]) expect(isLocalDev(env)).toBe(false);
    expect(isLocalDev(DEV)).toBe(true);
  });

  it("ctx.tokens has no secret of its own there", () => {
    expect(() => tokenKeysOf({ ...DEPLOYED })).toThrow(expect.objectContaining({ code: "TokenSecretMissing" }));
    expect(tokenKeysOf({ ...DEV }).newest).toBe(0);
    expect(() => tokenKeysOf({ ...DEV, EMBER_TOKEN_SECRET: "short" })).toThrow(expect.objectContaining({ code: "TokenSecretMissing" }));
  });

  it("the directory root of one with no registry does not take an empty storage for a new environment", async () => {
    const local = (env: object) =>
      runInDurableObject(shardStub(`ldev:${"EMBER_LOCAL_DEV" in env ? "dev" : "deployed"}`), (i) => {
        const shard = i as unknown as { env: object; openDir(role: object, persisted: boolean): { host: { local: boolean } } };
        const own = shard.env;
        shard.env = { ...own, ...env };
        try {
          return shard.openDir({ kind: "root" }, false).host.local;
        } finally {
          shard.env = own;
        }
      });
    expect([await local(DEPLOYED), await local(DEV)]).toEqual([false, true]);
  });

  it("its shards look up where they run, and a missing file secret is warned about", async () => {
    const trace = (async () => new Response("colo=MIA\n")) as typeof fetch;
    expect([await probeColo(DEPLOYED, trace), await probeColo(DEV, trace)]).toEqual(["MIA", null]);
    // A fresh copy of the module: it warns once, and this Worker's shards have no secret either.
    vi.resetModules();
    const { fileSignerFromEnv } = await import("../src/files.ts");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const bucket = (testEnv as { EMBER_FILES?: unknown }).EMBER_FILES;
    fileSignerFromEnv({ ...DEPLOYED, EMBER_FILES: bucket } as never);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("EMBER_STORAGE_SECRET is not set"));
  });
});
