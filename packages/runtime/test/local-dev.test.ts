// What the runtime allows only under `ember dev` (local-dev.ts): never in a deployed environment that is named `local`,
// whose Worker has EMBER_ENV=local too (`ember deploy --env local`).
import { env as testEnv, runInDurableObject } from "cloudflare:test";
import { proxyGetSignature } from "@freecorps/ember-server";
import { describe, expect, it } from "vitest";
import { probeColo } from "../src/colo.ts";
import { DEV_STORAGE_SECRET, fileSignerFromEnv, handleStorageRequest } from "../src/files.ts";
import { isLocalDev } from "../src/local-dev.ts";
import { tokenKeysOf } from "../src/tokens.ts";
import { shardStub } from "./helpers.ts";

const DEPLOYED: Record<string, unknown> = { EMBER_ENV: "local", EMBER_PROJECT: "chat" };
const DEV = { ...DEPLOYED, EMBER_LOCAL_DEV: "1" };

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

  it("its shards look up where they run", async () => {
    const trace = (async () => new Response("colo=MIA\n")) as typeof fetch;
    expect([await probeColo(DEPLOYED, trace), await probeColo(DEV, trace)]).toEqual(["MIA", null]);
  });

  it("without EMBER_STORAGE_SECRET no download URL is signed there, and one signed with the published secret is refused (#527)", async () => {
    const bucket = (testEnv as unknown as { EMBER_FILES: R2Bucket }).EMBER_FILES;
    const key = "f/x/local-dev-secret";
    await bucket.put(key, "private");
    const now = Date.now();
    const exp = Math.floor(now / 1000) + 600;
    const download = async (env: object, secret: string): Promise<number> => {
      const url = new URL(`http://ember/api/storage/get?k=${encodeURIComponent(key)}&exp=${exp}&sig=${proxyGetSignature(secret, key, exp, "", "")}`);
      const res = await handleStorageRequest(new Request(url), url, { env, checkShard: () => null, rpc: () => ({}) } as never);
      await res!.arrayBuffer();
      return res!.status;
    };
    for (const missing of [{}, { EMBER_STORAGE_SECRET: "" }]) {
      const deployed = { ...DEPLOYED, ...missing, EMBER_FILES: bucket };
      const signer = fileSignerFromEnv(deployed as never)!;
      expect(() => signer.getUrl(key, { now, expiresIn: 600 })).toThrow(expect.objectContaining({ code: "StorageError", message: expect.stringContaining("EMBER_STORAGE_SECRET is not set") }));
      // Uploads are authorized by their own token: they need no secret.
      expect(signer.putUrl(key, { storageId: "s", token: "t", shard: "a:b", now, expiresIn: 60 }).url).toMatch(/^\/api\/storage\/put\?/);
      expect([await download(deployed, DEV_STORAGE_SECRET), await download(deployed, "")]).toEqual([403, 403]);
    }
    const dev = { ...DEV, EMBER_FILES: bucket };
    expect(fileSignerFromEnv(dev as never)!.getUrl(key, { now, expiresIn: 600 })).toContain(proxyGetSignature(DEV_STORAGE_SECRET, key, exp, "", ""));
    expect(await download(dev, DEV_STORAGE_SECRET)).toBe(200);
    // One that is set is the only one taken, under `ember dev` too.
    expect([await download({ ...dev, EMBER_STORAGE_SECRET: "own" }, DEV_STORAGE_SECRET), await download({ ...dev, EMBER_STORAGE_SECRET: "own" }, "own")]).toEqual([403, 200]);
  });
});
