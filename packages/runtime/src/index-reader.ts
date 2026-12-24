// `ctx.directory` in the runtime (docs/design/routing.md §3.5, #248): the one request to one index bucket, and what happens
// when it has no answer. Never an empty page: a caller that finds nobody has to be able to believe it. The checks of the
// call are `directoryReader` (server `global-lookup.ts`).

import { DIR_PROTOCOL, directoryReader, EmberError, gidxBucketOf, type DirectoryReader, type AnyDataModel, type SchemaManifest, type UnavailableData, type UnavailableReason } from "@freecorps/ember-server";
import type { EmberEnv } from "./config.ts";
import { dirLayoutOf } from "./directory.ts";
import { withTimeout, type RpcBudget } from "./directory-merge.ts";
import type { IndexBucket, GidxLookupArgs } from "./index-bucket.ts";
import { buildsOf, digestsOf, directorySecretOf } from "./index-sender.ts";
import { gidxStub } from "./stubs.ts";

export const INDEX_READER = { attempts: 2, timeoutMs: 5_000 };

/** The buckets that shed a lookup, and until when this isolate answers for them: a flood must not cost them a request each. */
const shedUntil = new Map<string, number>();

const unavailable = (reason: UnavailableReason, message: string, retryAfterMs?: number) =>
  new EmberError("Unavailable", `ctx.directory.lookup: ${message}`, { reason, ...(retryAfterMs === undefined ? {} : { retryAfterMs }) } satisfies UnavailableData);
const shed = (b: number, ms: number) => unavailable("directory", `index bucket ${b} has more lookups than it can answer; retry in ${ms} ms`, ms);

export type IndexReaderOptions = { env: EmberEnv; manifest: SchemaManifest; tables: ReadonlyMap<string, string>; forbidden: string | null; budget: RpcBudget };

export function indexReader({ env, manifest, tables, forbidden, budget }: IndexReaderOptions): DirectoryReader<AnyDataModel> {
  return directoryReader({
    manifest,
    tables,
    forbidden,
    ask: async (index, key, cursor) => {
      const layout = dirLayoutOf(env);
      if (!layout) throw new EmberError("DirectoryLayoutMissing", "ctx.directory: this environment's shard catalog is not bucketed, and global indexes live in its buckets (`ember shards directory migrate`)");
      const secret = directorySecretOf(env);
      if (!secret) throw new EmberError("DirectorySecretMissing", "ctx.directory: EMBER_DIRECTORY_SECRET is not set; `ember deploy` sets it");
      const digests = await digestsOf(secret);
      const b = gidxBucketOf(index.id, key, layout.n);
      const at = `${layout.incarnation}/${b}`;
      const left = (shedUntil.get(at) ?? 0) - Date.now();
      if (left > 0) throw shed(b, left);
      shedUntil.delete(at);
      const args: GidxLookupArgs = { b, p: DIR_PROTOCOL, n: layout.n, incarnation: layout.incarnation, index: index.id, dk: await digests.of(index.id, key), build: buildsOf(env).get(index.id) ?? 0, check: digests.check, cursor };
      let last: unknown;
      for (let i = 0; i < INDEX_READER.attempts; i++) {
        if (!budget.take()) throw unavailable("subrequests", "this invocation has no Durable Object call left for it; go on in another one (`ctx.scheduler.runAfter(0, ...)`), with the cursor");
        let r: ReturnType<IndexBucket["lookup"]>;
        try {
          r = await withTimeout((gidxStub(env, b) as unknown as { gidxLookup(a: GidxLookupArgs): Promise<ReturnType<IndexBucket["lookup"]>> }).gidxLookup(args), INDEX_READER.timeoutMs, `index bucket ${b}`);
        } catch (e) {
          last = e;
          // The platform's word for a bucket that cannot take more: asking again would add to it.
          if ((e as { overloaded?: unknown }).overloaded === true) break;
          continue;
        }
        if (r.ok) return { claimants: r.claimants, cursor: r.cursor, complete: r.complete };
        if (r.code !== "DirectoryBusy") throw unavailable("protocol", `index bucket ${b} refused it (${r.code}, ${r.reason}): ${r.message}`);
        const ms = r.retryAfterMs ?? 1_000;
        shedUntil.set(at, Date.now() + ms);
        throw shed(b, ms);
      }
      throw unavailable("directory", `index bucket ${b} did not answer (${String((last as Error)?.message ?? last).slice(0, 300)}); retry`);
    },
  });
}
