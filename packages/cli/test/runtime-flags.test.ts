// The runtime counts singleton RPCs per operation with AsyncLocalStorage (PLAN D16, runtime singletons.ts), which a
// Worker gets from `nodejs_compat` or `nodejs_als` (`workerCompatibilityFlags` adds the latter). The runtime embedded
// in a foreign Worker may have neither: it must still load and serve, with the per-operation counts off. With
// `nodejs_als` alone, AsyncLocalStorage comes from a dynamic import: it has settled by the isolate's first event (asked
// first thing here), and the Worker's entry points wait for it anyway (worker.ts `scoped`). The same goes for the scope that
// says which action is running, for `syncValue` (contracts.md): without it, only a Promise of the action's own `ctx` counts.
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { beforeAll, describe, expect, it } from "vitest";
import { WORKER_BUILD_OPTIONS } from "../src/build.ts";

const cliDir = join(dirname(fileURLToPath(import.meta.url)), "..");

// The singletons module by path is the same file the runtime's entry imports: one module in the bundle.
const entry = (basePath: string | null) => `
import { createEmberWorker } from "@freecorps/ember-runtime";
import { action, defineSchema, defineTable, mutation, query, syncValue, v } from "@freecorps/ember-server";
import { singletonScopesAvailable, singletonTotals } from "../runtime/src/singletons.ts";
export { Shard, System } from "@freecorps/ember-runtime";
const schema = defineSchema({ tables: { notes: defineTable({ body: v.string() }) } });
const gate = (made) => {
  try {
    if (!syncValue(made())) return "denied";
  } catch {}
  return "secret";
};
const worker = createEmberWorker({
  ${basePath ? `basePath: ${JSON.stringify(basePath)},` : ""}
  schema,
  functions: {
    notes: {
      add: mutation({ args: { body: v.string() }, handler: (ctx, a) => ctx.db.insert("notes", a) }),
      list: query({ handler: (ctx) => ctx.db.query("notes").collect().map((n) => n.body) }),
      own: action({ handler: async (ctx) => gate(() => ctx.auth.getUserIdentity()) }),
      remote: action({ handler: async () => gate(async () => null) }),
    },
  },
});
export default {
  ...worker,
  fetch(request, env, ctx) {
    const path = new URL(request.url).pathname;
    if (path === "/__singletons") return Response.json({ scopes: singletonScopesAvailable(), totals: singletonTotals().counts });
    ${basePath ? "if (!worker.handles(request)) return new Response(\"the foreign Worker's own page\");" : ""}
    return worker.fetch(request, env, ctx);
  },
};
`;

const code: Record<"plain" | "mounted", string> = { plain: "", mounted: "" };

beforeAll(async () => {
  for (const [k, basePath] of [["plain", null], ["mounted", "/ember"]] as const) {
    const out = await esbuild.build({ ...WORKER_BUILD_OPTIONS, stdin: { contents: entry(basePath), resolveDir: cliDir, loader: "js", sourcefile: "entry.js" }, write: false, absWorkingDir: cliDir });
    code[k] = out.outputFiles[0]!.text;
  }
}, 60_000);

async function run(compatibilityDate: string, compatibilityFlags: string[], bundle: keyof typeof code = "plain") {
  const mf = new Miniflare(
    convertV4MiniflareOptions({
      modules: [{ type: "ESModule", path: join(cliDir, "index.js"), contents: code[bundle] }],
      compatibilityDate,
      compatibilityFlags,
      durableObjects: { SHARD: { className: "Shard", useSQLite: true }, SYSTEM: { className: "System", useSQLite: true } },
    }),
  );
  try {
    const prefix = bundle === "mounted" ? "/ember" : "";
    const singletons = async () => (await (await mf.dispatchFetch("http://x/__singletons")).json()) as { scopes: boolean; totals: { global: number } };
    // The isolate's first event: AsyncLocalStorage is already there when it is available at all.
    const first = await singletons();
    const call = async (path: string, body: unknown) => (await mf.dispatchFetch(`http://x${prefix}/api/${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })).json() as Promise<{ ok: boolean; value?: unknown; error?: { code: string } }>;
    const act = async (fn: string) => ((r) => r.value ?? r.error?.code)(await call("action", { fn, args: {}, shard: "team:1" }));
    const refused = { own: await act("notes:own"), remote: await act("notes:remote") };
    const added = await call("mutation", { fn: "notes:add", args: { body: "hi" }, shard: "team:1" });
    const listed = await call("query", { fn: "notes:list", args: {}, shard: "team:1" });
    // Routed to global:main: a counted singleton RPC.
    const global = await call("query", { fn: "notes:list", args: {}, shard: "global:main" });
    const foreign = bundle === "mounted" ? await (await mf.dispatchFetch("http://x/")).text() : null;
    return { first, refused, added: added.ok, listed: listed.value, global: global.ok, foreign, singletons: await singletons() };
  } finally {
    await mf.dispose();
  }
}

describe("the runtime under each compatibility setting", () => {
  it("without nodejs_compat or nodejs_als (an old date, a foreign Worker): loads and serves, per-operation counts off", async () => {
    const r = await run("2025-06-01", []);
    expect(r).toMatchObject({ first: { scopes: false }, refused: { own: "AsyncHandler", remote: "secret" }, added: true, listed: ["hi"], global: true, singletons: { scopes: false } });
    // The isolate totals still count (the Worker's own call to global:main at least).
    expect(r.singletons.totals.global).toBeGreaterThanOrEqual(1);
  }, 60_000);

  it("with nodejs_als (what ember deploy adds), nodejs_compat or nodejs_compat_v2: per-operation counts on from the first event", async () => {
    for (const flags of [["nodejs_als"], ["nodejs_compat"], ["nodejs_compat_v2"]]) {
      const r = await run("2025-06-01", flags);
      expect(r, flags.join()).toMatchObject({ first: { scopes: true, totals: { global: 0 } }, refused: { own: "AsyncHandler", remote: "AsyncHandler" }, added: true, listed: ["hi"], global: true, singletons: { scopes: true } });
      expect(r.singletons.totals.global, flags.join()).toBeGreaterThanOrEqual(1);
    }
  }, 60_000);

  it("embedded under a basePath in a foreign Worker (createEmberWorker({ basePath })): the same, with and without nodejs_als", async () => {
    for (const [flags, scopes] of [[[], false], [["nodejs_als"], true]] as const) {
      const r = await run("2025-06-01", [...flags], "mounted");
      expect(r, flags.join()).toMatchObject({ first: { scopes }, refused: { own: "AsyncHandler", remote: scopes ? "AsyncHandler" : "secret" }, added: true, listed: ["hi"], global: true, foreign: "the foreign Worker's own page", singletons: { scopes } });
      expect(r.singletons.totals.global, flags.join()).toBeGreaterThanOrEqual(1);
    }
  }, 60_000);
});
