/**
 * The colo tier of the Worker refresh (docs/design/auth-refresh.md §2.4, §3.4; slice b6): feed pages, the spill filter
 * and grants in `caches.default`, keyed by the static issuer's host (never the request's, so every hostname of the app
 * shares one entry per colo) and the Auth DO instance. An optimisation only (D-b5): every read is checked by its reader
 * (the MAC, the epoch, the age), and a miss, an error or a slow answer is a skipped tier, never a failure.
 */

/** The part of the Cache API the tier uses (`caches.default`; a fake in tests). */
export interface ColoCache {
  match(key: string): Promise<Response | undefined>;
  put(key: string, response: Response): Promise<void>;
  delete(key: string): Promise<boolean>;
}

/** A colo read or write that takes longer than this is skipped (§3.6: 250 ms per tier), unless a test says how long. */
const TIER_MS = 250;

/** `caches.default` when the runtime has the Cache API, else null. */
export function defaultColoCache(): ColoCache | null {
  const c = (globalThis as { caches?: { default?: ColoCache } }).caches?.default;
  return c && typeof c.match === "function" ? c : null;
}

/** Runs `p` within the tier's time, or answers `fallback` (a throw included). */
async function bounded<T>(ms: number, p: () => Promise<T>, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([p(), new Promise<T>((r) => (timer = setTimeout(() => r(fallback), ms)))]);
  } catch {
    return fallback;
  } finally {
    clearTimeout(timer);
  }
}

/** One app's entries: `https://<issuer host>/__ember/auth/{feed,grant}/<instance>/…`. */
export class ColoTier {
  readonly #cache: ColoCache;
  readonly #base: string;
  readonly #ms: number;

  constructor(cache: ColoCache, o: { issuer: string; instance: string; coloMs?: number }) {
    this.#cache = cache;
    this.#ms = o.coloMs ?? TIER_MS;
    this.#base = `https://${new URL(o.issuer).host}/__ember/auth`;
    this.#inst = encodeURIComponent(o.instance);
  }

  readonly #inst: string;

  pageKey = (ep: string, n: number) => `${this.#base}/feed/${this.#inst}/${encodeURIComponent(ep)}/${n}`;
  spillKey = (ep: string, from: number, to: number) => `${this.#base}/feed/${this.#inst}/${encodeURIComponent(ep)}/spill/${from}-${to}`;
  grantKey = (kc: string) => `${this.#base}/grant/${this.#inst}/${kc}`;

  /** The JSON stored under `key`, or null (a miss, a non-JSON body, an error, a slow cache). */
  get(key: string): Promise<unknown> {
    return bounded(this.#ms, async () => {
      const r = await this.#cache.match(key);
      return r ? ((await r.json()) as unknown) : null;
    }, null);
  }

  /** The text stored under `key` (a grant), or null. */
  text(key: string): Promise<string | null> {
    return bounded(this.#ms, async () => (await this.#cache.match(key))?.text() ?? null, null);
  }

  /** Puts `body` under `key` for `maxAgeMs` (whole seconds, at least 1); a failure is ignored. */
  put(key: string, body: string, maxAgeMs: number): Promise<void> {
    const maxAge = Math.max(1, Math.floor(maxAgeMs / 1000));
    return bounded(this.#ms, () => this.#cache.put(key, new Response(body, { headers: { "content-type": "application/json", "cache-control": `public, max-age=${maxAge}` } })), undefined);
  }

  /** Deletes `key`; false when the cache threw or did not answer within the bound (the entry may remain). */
  delete(key: string): Promise<boolean> {
    return bounded(this.#ms, async () => (await this.#cache.delete(key), true), false);
  }
}
