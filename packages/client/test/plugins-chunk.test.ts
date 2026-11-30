// The plugins' chunk (plugin-run.ts, loaded with `import()`) failing to load (a deploy replaced it, the network
// dropped): the client bundled as an app's bundler splits it, with that chunk gone. A plugin mutation rejects and
// nothing goes out, in clear or otherwise; a plugin's async `result` needs no chunk, so a subscription still shows
// what it decodes, never the wire value, and never stays loading (N1); nor does a value handed to `hydrate()` where
// nothing subscribes (r4736082106: it is decoded without the chunk, its error shown, never `loading` forever).
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { afterAll, describe, expect, it } from "vitest";
import type * as Index from "../src/index.ts";
import type { FunctionReference } from "../src/index.ts";
import type * as Testing from "../src/testing.ts";

const src = join(import.meta.dirname, "../src");
const dir = mkdtempSync(join(tmpdir(), "ember-chunk-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

async function bundleWithoutPluginChunk(): Promise<{ index: typeof Index; testing: typeof Testing }> {
  await build({
    entryPoints: { index: join(src, "index.ts"), testing: join(src, "testing.ts") },
    bundle: true,
    splitting: true,
    format: "esm",
    platform: "node",
    conditions: ["@freecorps/ember-source"],
    outdir: dir,
    logLevel: "error",
  });
  const chunks = readdirSync(dir).filter((f) => f.startsWith("plugin-run"));
  expect(chunks).toHaveLength(1);
  for (const f of chunks) rmSync(join(dir, f));
  const load = (f: string) => import(/* @vite-ignore */ pathToFileURL(join(dir, f)).href);
  return { index: (await load("index.js")) as typeof Index, testing: (await load("testing.js")) as typeof Testing };
}

describe("plugins: the chunk fails to load", () => {
  it("a mutation rejects, nothing is sent; an async `result` still decodes", async () => {
    const { index, testing } = await bundleWithoutPluginChunk();
    const frames: string[] = [];
    const s = new testing.FakeEmberServer({
      decodeClientMessage: (raw) => (frames.push(raw), JSON.parse(raw) as never),
      mutations: { "notes:post": (db, a) => db.insert("notes", a) },
      queries: { "notes:list": () => ["CIPHERTEXT"] },
    });
    const plugin: Index.ClientPlugin = {
      name: "p",
      mutationArgs: (a) => ({ wireArgs: Promise.resolve({ ...a, body: "SEALED" }) }),
      result: async (v) => (Array.isArray(v) ? ["PLAIN"] : v),
    };
    const api = index.anyApi as unknown as {
      notes: { list: FunctionReference<"query", "public", Record<string, never>, string[]>; post: FunctionReference<"mutation", "public", { body: string }, string> };
    };
    const client = new index.EmberClient({ url: "https://x.test", WebSocket: s.WebSocket, fetch: s.fetch, connectivity: null, defaultShard: "org:acme", heartbeat: false, httpFirst: false, plugins: [plugin] });
    const out = client.mutation(api.notes.post, { body: "plaintext" }).then(
      () => "ok",
      () => "rejected",
    );
    const w = client.watchQuery(api.notes.list, {});
    const shown: unknown[] = [];
    w.subscribe(() => shown.push(w.getSnapshot()));
    const deadline = Date.now() + 2_000;
    while (w.getSnapshot().status === "loading" && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5));
    expect(w.getSnapshot()).toMatchObject({ status: "success", value: ["PLAIN"] });
    expect(JSON.stringify(shown)).not.toContain("CIPHERTEXT");
    expect(await out).toBe("rejected");
    expect(frames.filter((f) => f.includes('"t":"mut"'))).toEqual([]);
    expect(frames.some((f) => f.includes("plaintext"))).toBe(false);
    client.close();
  });

  it("hydrate() without a WebSocket still decodes with `result`, and shows its error, never `loading` forever (r4736082106)", async () => {
    const { index } = await bundleWithoutPluginChunk();
    const plugin: Index.ClientPlugin = {
      name: "p",
      result: async (v) => {
        if (v === "BAD") throw new Error("cannot decode");
        return Array.isArray(v) ? ["PLAIN"] : v;
      },
    };
    const api = index.anyApi as unknown as { notes: { list: FunctionReference<"query", "public", { k: string }, string[]> } };
    const client = new index.EmberClient({ url: "https://x.test", WebSocket: null, connectivity: null, defaultShard: "org:acme", heartbeat: false, httpFirst: false, plugins: [plugin] });
    const entry = (k: string, value: unknown) => ({ fn: "notes:list", args: { k }, shard: "org:acme", value, version: 1, epoch: "e", ik: "" });
    await expect(client.hydrate(entry("ok", ["CIPHERTEXT"]), entry("bad", "BAD"))).resolves.toBeDefined();
    expect(client.watchQuery(api.notes.list, { k: "ok" }).getSnapshot()).toMatchObject({ status: "success", value: ["PLAIN"] });
    expect(client.watchQuery(api.notes.list, { k: "bad" }).getSnapshot()).toMatchObject({ status: "error", error: { message: "cannot decode" } });
    client.close();
  });
});
