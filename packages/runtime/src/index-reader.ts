// `ctx.directory` in the runtime (docs/design/routing.md §3.5, #248; projections.md, #249): a request to an index bucket, and what happens
// when it has no answer. Never an empty page: a caller that finds nobody has to be able to believe it. The checks of the
// call are `directoryReader` (server `global-lookup.ts`).

import { DIR_PROTOCOL, directoryReader, EmberError, gidxBucketOf, type DirectoryReader, type AnyDataModel, type ProjectionDefinition, type SchemaManifest, type UnavailableData, type UnavailableReason } from "@freecorps/ember-server";
import type { EmberEnv } from "./config.ts";
import { dirLayoutOf, type DirAnswer, type DirLayoutArgs } from "./directory.ts";
import { withTimeout, type RpcBudget } from "./directory-merge.ts";
import type { IndexBucket, GidxLookupArgs, ProjectionReadArgs } from "./index-bucket.ts";
import { buildsOf, digestsOf, directorySecretOf } from "./index-sender.ts";
import { gidxStub } from "./stubs.ts";

export const INDEX_READER = { attempts: 2, timeoutMs: 5_000, /** How long the isolate leaves a bucket alone that the platform calls overloaded. */ overloadedMs: 1_000 };

/** The buckets that shed a lookup or are overloaded, and until when this isolate answers for them: a flood must not cost them a request each. Exported for the tests. */
export const shedUntil = new Map<string, number>();

const unavailable = (reason: UnavailableReason, message: string, retryAfterMs?: number) =>
  new EmberError("Unavailable", `ctx.directory: ${message}`, { reason, ...(retryAfterMs === undefined ? {} : { retryAfterMs }) } satisfies UnavailableData);
const shed = (b: number, ms: number) => unavailable("directory", `index bucket ${b} has more requests than it can answer; retry in ${ms} ms`, ms);

export type IndexReaderOptions = { env: EmberEnv; manifest: SchemaManifest; tables: ReadonlyMap<string, string>; forbidden: string | null; projections: readonly ProjectionDefinition[]; budget: RpcBudget };
type Bucket = { gidxLookup(a: GidxLookupArgs): Promise<ReturnType<IndexBucket["lookup"]>>; projRead(a: ProjectionReadArgs): Promise<ReturnType<IndexBucket["readRows"]>> };

export function indexReader({ env, manifest, tables, forbidden, projections, budget }: IndexReaderOptions): DirectoryReader<AnyDataModel> {
  const layoutOf = () => {
    const layout = dirLayoutOf(env);
    if (!layout) throw new EmberError("DirectoryLayoutMissing", "ctx.directory: this environment's shard catalog is not bucketed, and global indexes and projections live in its buckets (`ember shards directory migrate`)");
    return layout;
  };
  const builds = () => buildsOf(env);
  /** One request to bucket `b`, asked again once when it had no answer. */
  const ask = async <T extends object>(what: "lookups" | "rows", b: number, call: (bucket: Bucket, a: DirLayoutArgs) => Promise<DirAnswer<T>>): Promise<T> => {
    const layout = layoutOf();
    // Apart, as in the bucket: a list that is shed must not stop the lookups.
    const at = `${layout.incarnation}/${b}${what === "rows" ? "/rows" : ""}`;
    const left = (shedUntil.get(at) ?? 0) - Date.now();
    if (left > 0) throw shed(b, left);
    shedUntil.delete(at);
    let last: unknown;
    for (let i = 0; i < INDEX_READER.attempts; i++) {
      if (!budget.take()) throw unavailable("subrequests", "this invocation has no Durable Object call left for it; go on in another one (`ctx.scheduler.runAfter(0, ...)`), with the cursor");
      let r: DirAnswer<T>;
      try {
        r = await withTimeout(call(gidxStub(env, b) as unknown as Bucket, { b, p: DIR_PROTOCOL, n: layout.n, incarnation: layout.incarnation }), INDEX_READER.timeoutMs, `index bucket ${b}`);
      } catch (e) {
        last = e;
        if ((e as { overloaded?: unknown }).overloaded !== true) continue;
        // The platform's word for a bucket that cannot take more: asking again would add to it.
        shedUntil.set(at, Date.now() + INDEX_READER.overloadedMs);
        throw shed(b, INDEX_READER.overloadedMs);
      }
      if (r.ok) return r;
      if (r.code !== "DirectoryBusy") throw unavailable("protocol", `index bucket ${b} refused it (${r.code}, ${r.reason}): ${r.message}`);
      const ms = r.retryAfterMs ?? 1_000;
      shedUntil.set(at, Date.now() + ms);
      throw shed(b, ms);
    }
    throw unavailable("directory", `index bucket ${b} did not answer (${String((last as Error)?.message ?? last).slice(0, 300)}); retry`);
  };
  return directoryReader({
    manifest,
    tables,
    forbidden,
    digest: async (index, key) => {
      layoutOf();
      const secret = directorySecretOf(env);
      if (!secret) throw new EmberError("DirectorySecretMissing", "ctx.directory: EMBER_DIRECTORY_SECRET is not set; `ember deploy` sets it");
      return (await digestsOf(secret)).of(index.id, key);
    },
    ask: async (index, key, dk, cursor) => {
      const { check } = await digestsOf(directorySecretOf(env)!);
      const { claimants, cursor: next, complete } = await ask("lookups", gidxBucketOf(index.id, key, layoutOf().n), (bucket, a) => bucket.gidxLookup({ ...a, index: index.id, dk, build: builds().get(index.id) ?? 0, check, cursor }));
      return { claimants, cursor: next, complete };
    },
    projections: {
      projections,
      buckets: () => layoutOf().n,
      buildOf: (id) => builds().get(id) ?? 0,
      ask: (b, q) => ask("rows", b, (bucket, a) => bucket.projRead({ ...a, q })),
    },
  });
}
