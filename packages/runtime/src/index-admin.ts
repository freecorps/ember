// The admin side of global indexes (docs/design/routing.md §3.7, §3.8, #248; level 43): what the CLI asks of a shard (the
// walk of a build), of the index buckets (a page of them at a time), and a lookup for an operator. The CLI knows neither the
// secret nor the layout for sure, so this Worker adds both.

import { DIR_PROTOCOL, EmberError, globalIndexesOf, partitionOf, targetsOf, type ProjectionDefinition, type SchemaManifest } from "@freecorps/ember-server";
import type { GidxArmAnswer } from "./admin-api.ts";
import type { EmberEnv } from "./config.ts";
import { dirLayoutOf, type DirAnswer, type DirRootStatus } from "./directory.ts";
import { RpcBudget, withTimeout } from "./directory-merge.ts";
import { type GidxManageArgs, type GidxOp, type GidxOpAnswer, type IndexBucket, readsOnly } from "./index-bucket.ts";
import { indexReader } from "./index-reader.ts";
import { digestsOf, directorySecretOf } from "./index-sender.ts";
import type { Shard } from "./shard.ts";
import { gidxStub, rootStub, singletonStub } from "./stubs.ts";
import { isValidShardName } from "./shard-name.ts";
import { parse } from "./wire.ts";

export const INDEX_ADMIN_FEATURES = ["directory/arm", "directory/buckets", "directory/lookup"] as const;

/** Buckets per call: each is one Durable Object request of the invocation. */
export const GIDX_BUCKETS_PAGE = 64;
const OPS_MAX = 100;
const BUCKET_TIMEOUT_MS = 10_000;
/** Two questions to the bucket at most, behind one that may be under way. */
const ERASE_TIMEOUT_MS = 30_000;

export interface IndexAdminDeps {
  env: EmberEnv;
  manifest: SchemaManifest;
  /** The app's. */
  projections: readonly ProjectionDefinition[];
  /** The answer to a name that the admin API does not open (admin-shard.ts), or null. */
  refuseShard(shard: string, given?: unknown): Promise<Response | null>;
  arm(shard: string): Promise<GidxArmAnswer>;
  error(status: number, code: string, message: string): Response;
  json(body: unknown, status?: number): Response;
}

/** An operation as the CLI sends it: without the secret's check value (`projection`: there is none, its rows are in clear) and the `version` that this Worker reads, and `ready` names each bucket's own `inc`, in the page's order. */
type PageOp = Exclude<GidxOp, { op: "ready" | "announce" }> | { op: "announce"; index: string; build: number; since: number; projection: boolean } | { op: "ready"; index: string; build: number; incs: string[]; projection: boolean };

/** One bucket of `POST directory/buckets`. `busy`: what was removed or forgotten is still being deleted. */
export type GidxBucketAnswer = { b: number; answers: GidxOpAnswer[]; busy: boolean } | { b: number; error: string };

const isNumber = (x: unknown): x is number => Number.isSafeInteger(x) && (x as number) >= 0;
const isIndex = (x: unknown): x is string => typeof x === "string" && /^[0-9a-f]{16}$/.test(x);

function opOf(x: unknown, buckets: number): PageOp | null {
  const o = (x && typeof x === "object" ? x : {}) as Record<string, unknown>;
  const { op, index, build, since, upTo, shard, incs } = o;
  const projection = o.projection === true;
  // Any name, not only of a kind that this version has: the buckets still know the shards of one that the schema dropped.
  if (op === "forget" || op === "known") return typeof shard === "string" && isValidShardName(shard) ? { op, shard } : null;
  if (!isIndex(index)) return null;
  if (op === "announce") return isNumber(build) && build > 0 && isNumber(since) ? { op, index, build, since, projection } : null;
  if (op === "inspect") return { op, index };
  if (op === "withdraw" || op === "remove") return isNumber(upTo) ? { op, index, upTo } : null;
  if (op === "ready") return isNumber(build) && build > 0 && Array.isArray(incs) && incs.length === buckets && incs.every((i) => typeof i === "string") ? { op, index, build, incs: incs as string[], projection } : null;
  return null;
}

/** Handles `/api/_ember/directory/*`; null: another path. The caller has checked the admin token. */
export async function handleIndexAdmin(request: Request, url: URL, deps: IndexAdminDeps): Promise<Response | null> {
  const feature = url.pathname.slice("/api/_ember/".length) as (typeof INDEX_ADMIN_FEATURES)[number];
  if (!INDEX_ADMIN_FEATURES.includes(feature)) return null;
  if (request.method !== "POST") return deps.error(405, "method_not_allowed", "use POST");
  let body: Record<string, unknown>;
  try {
    body = Object(parse(await request.text())) as Record<string, unknown>;
  } catch {
    return deps.error(400, "bad_request", "body must be a JSON object");
  }
  if (feature === "directory/arm") {
    const shard = typeof body.shard === "string" ? body.shard : "";
    const closed = await deps.refuseShard(shard, body.shard);
    if (closed) return closed;
    return deps.json({ ok: true, shard, ...(await deps.arm(shard)) });
  }
  return feature === "directory/lookup" ? lookup(body, deps) : buckets(body, deps);
}

async function lookup({ index, key, cursor }: Record<string, unknown>, { env, manifest, json, error }: IndexAdminDeps): Promise<Response> {
  if (typeof index !== "string" || !Array.isArray(key) || (cursor !== undefined && cursor !== null && typeof cursor !== "string")) return error(400, "bad_request", "body must be { index: \"<table>.<index>\", key: [...], cursor? }");
  const tables = new Map(Object.keys(manifest.tables).map((t) => [t, t]));
  try {
    const page = await indexReader({ env, manifest, tables, forbidden: null, projections: [], budget: new RpcBudget(100) }).lookup(index as never, key as never, { cursor: cursor ?? null });
    return json({ ok: true, ...page });
  } catch (e) {
    if (!(e instanceof EmberError)) throw e;
    return error(e.code === "Unavailable" ? 503 : e.code === "ValidationError" || e.code === "InvalidCursor" ? 400 : 409, e.code, e.message);
  }
}

/**
 * The same `ops` in buckets `from` to `from + limit - 1`, each bucket's in one transaction. One that cannot be reached has an
 * `error` in its place, and may have done them all the same: every operation can be sent again. `inspect` and `known` alone, and no `ops`, read: `busy`,
 * the version's global indexes and projections, and `check`, which changes with the directory secret (null: there is none).
 */
async function buckets(body: Record<string, unknown>, { env, manifest, projections, json, error }: IndexAdminDeps): Promise<Response> {
  const layout = dirLayoutOf(env);
  if (!layout) return error(409, "not_bucketed", "this environment's shard catalog is not bucketed, or its layout secret (EMBER_DIR_LAYOUT) is missing: global indexes live in its buckets");
  const { from = 0, limit = GIDX_BUCKETS_PAGE } = body;
  if (!isNumber(from) || from >= layout.n || !isNumber(limit) || limit < 1 || limit > GIDX_BUCKETS_PAGE) return error(400, "bad_request", `from is a bucket (0..${layout.n - 1}) and limit 1..${GIDX_BUCKETS_PAGE}`);
  const end = Math.min(layout.n, from + limit);
  const raw = Array.isArray(body.ops) && body.ops.length <= OPS_MAX ? body.ops : [null];
  const ops = raw.map((o) => opOf(o, end - from));
  const secret = directorySecretOf(env);
  const name = raw.find((o, i) => !ops[i] && (o?.op === "forget" || o?.op === "known"));
  if (name) return error(400, "bad_shard", `invalid shard ${JSON.stringify(name.shard)}: a shard's name is <kind>:<key>`);
  if (ops.includes(null)) return error(400, "bad_request", `ops: up to ${OPS_MAX} of announce { index, build, since, projection? }, ready { index, build, incs, projection? }, withdraw { index, upTo }, remove { index, upTo }, forget { shard }, known { shard } and inspect { index }`);
  if (!secret && ops.some((o) => (o!.op === "ready" || o!.op === "announce") && !o!.projection)) return error(409, "no_directory_secret", "EMBER_DIRECTORY_SECRET is not set, and `announce` and `ready` need its check value");
  // An index bucket keeps the first layout it is written under, so none is written before the layout is final (§3.2).
  if (ops.some((o) => !readsOnly(o!))) {
    const refused = await notOpen(env, layout).catch((e: unknown) => `the directory root could not be read (${String((e as Error)?.message ?? e).slice(0, 200)}); retry`);
    if (refused) return error(409, "directory_not_open", refused);
  }
  const check = secret ? (await digestsOf(secret)).check : null;
  const targets = targetsOf(projections).length > 0;
  const toOp = (o: PageOp, i: number): GidxOp => {
    if (o.op === "ready") return { op: "ready", index: o.index, build: o.build, inc: o.incs[i]!, check: o.projection ? "" : check! };
    if (o.op === "announce") return { op: "announce", index: o.index, build: o.build, since: o.since, check: o.projection ? "" : check! };
    const p = o.op === "inspect" && projections.find((x) => x.manifest.id === o.index);
    return p ? { op: "inspect", index: p.manifest.id, version: p.manifest.version } : o;
  };
  const answers = await Promise.all(
    Array.from({ length: end - from }, async (_, i): Promise<GidxBucketAnswer> => {
      const b = from + i;
      const args: GidxManageArgs = {
        b, p: DIR_PROTOCOL, n: layout.n, incarnation: layout.incarnation,
        ops: (ops as PageOp[]).map((o) => toOp(o, i)),
      };
      try {
        const r = await withTimeout((gidxStub(env, b) as unknown as { gidxManage(a: GidxManageArgs): Promise<ReturnType<IndexBucket["manage"]>> }).gidxManage(args), BUCKET_TIMEOUT_MS, `index bucket ${b}`);
        if (!r.ok) return { b, error: `${r.code} (${r.reason}): ${r.message}` };
        // The tables of `global:main` have the row of an erased shard until its bucket was asked about it: only then it counts as forgotten.
        for (const o of targets ? args.ops : []) {
          if (o.op !== "forget" || partitionOf(o.shard, layout.n) !== b) continue;
          const main = await withTimeout((singletonStub(env, "global", manifest) as unknown as Pick<Shard, "projErase">).projErase(o.shard), ERASE_TIMEOUT_MS, "global:main");
          if (!main.ok) return { b, error: `global:main may still have rows of ${o.shard}: ${main.message}` };
        }
        return { b, answers: r.answers, busy: r.busy };
      } catch (e) {
        return { b, error: String((e as Error)?.message ?? e).slice(0, 300) };
      }
    }),
  );
  return json({ ok: true, n: layout.n, incarnation: layout.incarnation, check, indexes: globalIndexesOf(manifest).map(({ id, name }) => ({ id, name })), projections: projections.map(({ manifest: { id, name, shard, version, to, maxRows } }) => ({ id, name, shard, version, ...(to ? { to, maxRows } : {}) })), buckets: answers, next: end < layout.n ? end : null });
}

/** Why no bucket may be written yet, or null: the root says `open` for the record of this Worker's secret. */
async function notOpen(env: EmberEnv, rec: { n: number; incarnation: string; born: boolean }): Promise<string | null> {
  const r = await (rootStub(env) as unknown as { dirRootStatus(): Promise<DirAnswer<DirRootStatus>> }).dirRootStatus();
  if (!r.ok) return `${r.code} (${r.reason}): ${r.message}`;
  // A root nobody called yet takes the record of a born environment's secret with its first call.
  if (r.root === "none" && rec.born) return null;
  if (r.root !== "decided") return "the directory root has not decided its layout yet";
  if (r.record?.n !== rec.n || r.record.incarnation !== rec.incarnation) return "the directory root holds another layout than this Worker's secret";
  return r.state === "open" ? null : `the directory root's layout is ${r.state ?? "unknown"}, not open: a migration is under way`;
}
