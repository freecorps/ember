// The runtime counts singleton RPCs per operation with AsyncLocalStorage (PLAN D16, runtime singletons.ts), which a
// Worker gets from `nodejs_compat` or `nodejs_als` (`workerCompatibilityFlags` adds the latter). The runtime embedded
// in a foreign Worker may have neither: it must still load and serve, with the per-operation counts off.
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { beforeAll, describe, expect, it } from "vitest";
import { WORKER_BUILD_OPTIONS } from "../src/build.ts";

const cliDir = join(dirname(fileURLToPath(import.meta.url)), "..");
let code = "";

// The singletons module by path is the same file the runtime's entry imports: one module in the bundle.
const ENTRY = `
import { createEmberWorker } from "@freecorps/ember-runtime";
import { defineSchema, defineTable, mutation, query, v } from "@freecorps/ember-server";
import { singletonScopesAvailable, singletonTotals } from "../runtime/src/singletons.ts";
export { Shard, System } from "@freecorps/ember-runtime";
const schema = defineSchema({ tables: { notes: defineTable({ body: v.string() }) } });
const worker = createEmberWorker({
  schema,
  functions: {
    notes: {
      add: mutation({ args: { body: v.string() }, handler: (ctx, a) => ctx.db.insert("notes", a) }),
      list: query({ handler: (ctx) => ctx.db.query("notes").collect().map((n) => n.body) }),
    },
  },
});
export default {
  ...worker,
  fetch(request, env, ctx) {
    if (new URL(request.url).pathname === "/__singletons") return Response.json({ scopes: singletonScopesAvailable(), totals: singletonTotals().counts });
    return worker.fetch(request, env, ctx);
  },
};
`;

beforeAll(async () => {
  const out = await esbuild.build({ ...WORKER_BUILD_OPTIONS, stdin: { contents: ENTRY, resolveDir: cliDir, loader: "js", sourcefile: "entry.js" }, write: false, absWorkingDir: cliDir });
  code = out.outputFiles[0]!.text;
}, 60_000);

async function run(compatibilityDate: string, compatibilityFlags: string[]) {
  const mf = new Miniflare(
    convertV4MiniflareOptions({
      modules: [{ type: "ESModule", path: join(cliDir, "index.js"), contents: code }],
      compatibilityDate,
      compatibilityFlags,
      durableObjects: { SHARD: { className: "Shard", useSQLite: true }, SYSTEM: { className: "System", useSQLite: true } },
    }),
  );
  try {
    const call = async (path: string, body: unknown) => (await mf.dispatchFetch(`http://x/api/${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })).json() as Promise<{ ok: boolean; value?: unknown }>;
    const added = await call("mutation", { fn: "notes:add", args: { body: "hi" }, shard: "team:1" });
    const listed = await call("query", { fn: "notes:list", args: {}, shard: "team:1" });
    // Routed to global:main: a counted singleton RPC.
    const global = await call("query", { fn: "notes:list", args: {}, shard: "global:main" });
    const singletons = (await (await mf.dispatchFetch("http://x/__singletons")).json()) as { scopes: boolean; totals: { global: number } };
    return { added: added.ok, listed: listed.value, global: global.ok, singletons };
  } finally {
    await mf.dispose();
  }
}

describe("the runtime under each compatibility setting", () => {
  it("without nodejs_compat or nodejs_als (an old date, a foreign Worker): loads and serves, per-operation counts off", async () => {
    const r = await run("2025-06-01", []);
    expect(r).toMatchObject({ added: true, listed: ["hi"], global: true, singletons: { scopes: false } });
    // The isolate totals still count (the Worker's own call to global:main at least).
    expect(r.singletons.totals.global).toBeGreaterThanOrEqual(1);
  }, 60_000);

  it("with nodejs_als (what ember deploy adds) and with nodejs_compat: per-operation counts on", async () => {
    for (const flags of [["nodejs_als"], ["nodejs_compat"]]) {
      const r = await run("2025-06-01", flags);
      expect(r, flags.join()).toMatchObject({ added: true, listed: ["hi"], global: true, singletons: { scopes: true } });
    }
  }, 60_000);
});
