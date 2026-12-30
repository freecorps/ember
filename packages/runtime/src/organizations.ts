// `organizationExists` of `defineApp({ admitShard })` (contracts.md "Admitting a shard"): whether Better Auth has an organization, for
// callers who are anonymous and name one (a shop's page). The Auth object is asked once for each organization and Cloudflare location a
// day, not once a request (PLAN D16): a yes is kept in this isolate and in the location's cache. A no is not kept: the organization may
// be made the next moment, and whoever makes it goes on to its shard at once.
import { EmberError, type ShardAdmission } from "@freecorps/ember-server";
import { AUTH_ADMIN_DEADLINE_MS, authAdminHost } from "./auth-admin.ts";
import type { EmberAuthHook, EmberEnv } from "./config.ts";

/** How many an isolate remembers. */
export const ORGANIZATIONS_KEPT = 10_000;
/** How long a location's cache has a yes. */
const EDGE_TTL_S = 86_400;
/** No id of Better Auth's is as long, and a longer one is not worth a question. */
const ID_MAX = 255;

/** The app's `limit` said no: 429, and nothing for `onError`. */
export class AdmissionLimited extends Error {}

interface Asker {
  env: EmberEnv;
  origin: string;
  ctx: ExecutionContext;
}

export function organizations(hook: EmberAuthHook["commands"]): (by: Asker) => ShardAdmission["organizationExists"] {
  const known = new Set<string>();
  const asking = new Map<string, Promise<boolean>>();
  const keep = (id: string) => {
    if (known.size >= ORGANIZATIONS_KEPT) known.clear();
    known.add(id);
  };

  /** The Auth object's answer, for all who ask for it now. It goes on when the request that began it ends. */
  const ask = ({ env, ctx }: Asker, id: string, edge: Cache | undefined, copy: Request): Promise<boolean> => {
    const p = (async () => {
      const row = (await authAdminHost({ env, hook, source: "global:main", spend: () => {} }).read("organization", "findOne", [{ field: "id", value: id }], { select: ["id"] })) as { id?: unknown } | null;
      // (With integer ids the database finds 5 for "05" too, which would be another shard's name.)
      if (String(row?.id) !== id) return false;
      keep(id);
      if (edge) ctx.waitUntil(edge.put(copy, new Response("1", { headers: { "cache-control": `public, max-age=${EDGE_TTL_S}` } })).catch(() => undefined));
      return true;
    })().finally(() => void (asking.get(id) === p && asking.delete(id)));
    asking.set(id, p);
    ctx.waitUntil(p.catch(() => undefined));
    return p;
  };

  return (by) => async (id, opts) => {
    if (typeof id !== "string" || !id || id.length > ID_MAX) return false;
    if (known.has(id)) return true;
    const edge = (globalThis as { caches?: { default?: Cache } }).caches?.default;
    const copy = new Request(`${by.origin}/__ember/organization/${encodeURIComponent(id)}`);
    if (!asking.has(id) && (await edge?.match(copy).catch(() => undefined))) {
      keep(id);
      return true;
    }
    // Only who makes the Auth object work is counted: not who asks what somebody else has just asked.
    if (!asking.has(id) && opts?.limit && (await opts.limit()) !== true) throw new AdmissionLimited("too many organizations were asked about");
    const other = asking.get(id);
    if (!other) return await ask(by, id, edge, copy);
    // Another request's question. Should that request be gone with its timers, this one does not wait for ever, nor do the next ones.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const lost = new Promise<never>((_, no) => {
      timer = setTimeout(() => {
        if (asking.get(id) === other) asking.delete(id);
        no(new EmberError("Unavailable", "organizationExists: the Auth object did not answer in time"));
      }, AUTH_ADMIN_DEADLINE_MS + 500);
    });
    try {
      return await Promise.race([other, lost]);
    } finally {
      clearTimeout(timer);
    }
  };
}
