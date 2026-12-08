// The R18 probe's Worker entry (docs/spikes/remote/catalog-r18.md, script docs/spikes/remote/scripts/catalog-r18.ts).
// Spike only, never shipped: the script points the CLI's bundle at this file instead of
// `@freecorps/ember-runtime/worker-entry` (an esbuild plugin), and compiles the catalog's test flag in
// (`__EMBER_DIR_TEST__`), which no deployed Worker carries: without it the runtime ignores `EMBER_DIR_LAYOUT` and
// never reads the buckets, so a real exhausted budget at N = 32 cannot be shown on any other build.
//
// It is the runtime's own entry plus a few admin-token routes under `/r18/`:
//   POST /r18/adopt          the root adopts the layout record (as the catalog tests' `beforeAll` does)
//   POST /r18/import         one bucket's synthetic rows (`dirImport`, as the tests' `inBuckets` does)
//   GET  /r18/occupancy      the root's occupied buckets of a kind
//   GET  /r18/rpc?n&mode&par n Durable Object RPCs (par at once): how many the subrequest limit lets through
//   GET  /r18/fetch?n        n external fetches in a row: the baseline that the limit is enforced at all
//   GET  /r18/mixed?n&rpcs   `rpcs` RPCs, then fetches: whether RPCs move the fetch counter
//   GET  /r18/page?kind&limit  one catalog page through the runtime's own reader (`readCatalogPage`)
//   GET  /r18/noop           the CPU baseline
import { bucketOf, DIR_PROTOCOL, type DirLayoutRecord } from "../../../../packages/server/src/index.ts";
import { dirLayoutOf } from "../../../../packages/runtime/src/directory.ts";
import { SubrequestBudget } from "../../../../packages/runtime/src/directory-merge.ts";
import { readCatalogPage, type LegacyReader } from "../../../../packages/runtime/src/directory-reader.ts";
import { createEmberWorker as create, authOutbox, lazyActions, Shard, System } from "../../../../packages/runtime/src/worker-entry.ts";

export { authOutbox, lazyActions, Shard, System };

type Env = { SHARD: DurableObjectNamespace; EMBER_ADMIN_TOKEN?: string; EMBER_DIR_LAYOUT?: string };
type Stub = Record<string, (...a: unknown[]) => Promise<unknown>>;

const json = (x: unknown, status = 200) => new Response(JSON.stringify(x), { status, headers: { "content-type": "application/json" } });
const stub = (env: Env, name: string) => env.SHARD.get(env.SHARD.idFromName(name)) as unknown as Stub;
const err = (e: unknown) => ({ name: (e as Error)?.name ?? null, message: String((e as Error)?.message ?? e).slice(0, 500) });

async function r18(req: Request, env: Env, url: URL): Promise<Response> {
  if (!env.EMBER_ADMIN_TOKEN || req.headers.get("authorization") !== `Bearer ${env.EMBER_ADMIN_TOKEN}`) return json({ ok: false }, 401);
  const layout = dirLayoutOf(env);
  const p = url.pathname.slice("/r18/".length);
  if (p === "noop") return json({ ok: true });
  if (p === "layout") return json({ ok: true, layout });
  if (!layout) return json({ ok: false, error: "no layout (EMBER_DIR_LAYOUT unset, or the test flag is not compiled in)" }, 409);
  const record: DirLayoutRecord = { layout: "buckets", n: layout.n, incarnation: layout.incarnation };
  if (p === "adopt") return json({ ok: true, answer: await stub(env, "_dir:root").adopt!({ record, fence: 1 }) });
  if (p === "import") {
    const body = (await req.json()) as { b: number; rows: Array<{ shard: string; registeredAt: number }> };
    for (const r of body.rows) if (bucketOf(r.shard, layout.n) !== body.b) return json({ ok: false, error: `${r.shard} is not in bucket ${body.b}` }, 400);
    return json({ ok: true, answer: await stub(env, `_dir:${body.b}`).dirImport!({ p: DIR_PROTOCOL, n: layout.n, incarnation: layout.incarnation, b: body.b, rows: body.rows }) });
  }
  if (p === "occupancy") {
    return json({ ok: true, answer: await stub(env, "_dir:root").dirOccupancy!({ p: DIR_PROTOCOL, record, ns: "shards", grp: url.searchParams.get("kind") ?? "" }) });
  }
  if (p === "rpc" || p === "fetch" || p === "mixed") {
    // n calls in a row, then one more call of each kind after the first failure: the subrequest limit's behaviour.
    const n = Math.min(20_000, Number(url.searchParams.get("n") ?? 60));
    // `par`: calls in flight at once (1: one after the other).
    const par = Math.max(1, Math.min(64, Number(url.searchParams.get("par") ?? 1)));
    const mode = url.searchParams.get("mode") ?? "distinct";
    const one = stub(env, "_dir:root");
    // `same`: one stub; `fresh`: a new stub of the root per call; `distinct`: the 32 buckets in turn (a bucket answers a
    // root call with a refusal, which is a returned value: the RPC itself succeeded).
    const rpc = (i: number) => (mode === "same" ? one : stub(env, mode === "fresh" ? "_dir:root" : `_dir:${i % layout.n}`)).dirOccupancy!({ p: DIR_PROTOCOL, record, ns: "shards", grp: "t" });
    const ext = () => fetch("https://cloudflare.com/cdn-cgi/trace").then((r) => r.text());
    // `mixed`: `rpcs` RPCs first, then fetches: whether the RPCs move the fetch counter.
    const rpcs = Number(url.searchParams.get("rpcs") ?? 45);
    const call = p === "rpc" ? rpc : p === "fetch" ? ext : (i: number) => (i < rpcs ? rpc(i) : ext());
    let ok = 0;
    let first: { at: number; error: ReturnType<typeof err> } | null = null;
    const t0 = Date.now();
    let next = 0;
    await Promise.all(
      Array.from({ length: par }, async () => {
        for (let i = next++; i < n && !first; i = next++) {
          try {
            await call(i);
            if (!first) ok++;
          } catch (e) {
            if (!first) first = { at: i + 1, error: err(e) };
          }
        }
      }),
    );
    const after = async (f: () => Promise<unknown>) => {
      try {
        await f();
        return "ok";
      } catch (e) {
        return err(e);
      }
    };
    const afterRpc = first ? await after(() => rpc(n + 1)) : null;
    const afterFetch = first ? await after(ext) : null;
    return json({ ok: true, kind: p, mode: p === "fetch" ? null : mode, rpcs: p === "mixed" ? rpcs : null, n, par, succeeded: ok, firstFailure: first, afterRpc, afterFetch, ms: Date.now() - t0 });
  }
  if (p === "page") {
    const kind = url.searchParams.get("kind") ?? "t";
    const limit = Number(url.searchParams.get("limit") ?? 1000);
    const budget = new SubrequestBudget(Number(url.searchParams.get("cap") ?? 50));
    const gm = stub(env, "global:main") as unknown as LegacyReader;
    try {
      const page = await readCatalogPage(env as never, layout, gm, { kind }, { after: url.searchParams.get("after"), limit, budget });
      return json({ ok: true, rows: page.shards.length, next: page.next, spent: budget.spent });
    } catch (e) {
      return json({ ok: false, error: err(e), data: (e as { data?: unknown }).data ?? null, spent: budget.spent }, 503);
    }
  }
  return json({ ok: false, error: "unknown route" }, 404);
}

/** The runtime's Worker with the `/r18/` routes in front of its own `fetch`. */
export function createEmberWorker(input: Parameters<typeof create>[0]): ReturnType<typeof create> {
  const w = create(input) as unknown as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(w)) out[k] = typeof w[k] === "function" ? (w[k] as (...a: unknown[]) => unknown).bind(w) : w[k];
  const inner = out.fetch as (req: Request, env: Env, ctx: unknown) => Promise<Response>;
  out.fetch = (req: Request, env: Env, ctx: unknown) => {
    const url = new URL(req.url);
    return url.pathname.startsWith("/r18/") ? r18(req, env, url) : inner(req, env, ctx);
  };
  return out as unknown as ReturnType<typeof create>;
}
