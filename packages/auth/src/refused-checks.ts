/**
 * The brake of `remoteAuth` on session tokens that the origin refuses (#674): so many a minute per client address, and then none of that
 * address is asked about until the minute is over. Only this Worker knows the client's address: the origin sees a few of Cloudflare's.
 *
 * A brake and no guarantee. It counts in one isolate's memory, and an address may reach several; checks under way when the limit is reached
 * still end; and a client with many addresses has as many counts.
 */
import { isValidIP, normalizeIP } from "./client-address.ts";
import { authUnavailable } from "./verify-core.ts";

export const REFUSED_PER_MINUTE = 120;
const WINDOW_MS = 60_000;
/** A token that the origin took this short a time ago is asked about whatever its address did. */
const KNOWN_MS = 10 * 60_000;
/** Addresses, and tokens, that are remembered at most: past it the oldest goes. */
const KEPT = 10_000;
/** What every request that a Worker of another zone makes has for its address (Cloudflare sets it): nobody's in particular. */
const WORKERS = normalizeIP("2a06:98c0:3600::103");

/** What the count goes by: an IPv4 address, or the /64 of an IPv6 one, which is what one customer has. Null: not known. */
export function countedAddress(ip: string | null | undefined): string | null {
  if (!ip || ip.length > 64 || !isValidIP(ip)) return null;
  const key = normalizeIP(ip);
  return key === WORKERS ? null : key;
}

/** `m` with `k` as its newest entry, and no more than `KEPT`. */
function put<V>(m: Map<string, V>, k: string, v: V): void {
  m.delete(k);
  m.set(k, v);
  if (m.size > KEPT) m.delete(m.keys().next().value!);
}

export class RefusedChecks {
  private readonly addresses = new Map<string, { n: number; until: number }>();
  private readonly known = new Map<string, number>();
  private toldAt = Number.NEGATIVE_INFINITY;

  constructor(
    private readonly limit: number,
    private readonly now: () => number = Date.now,
  ) {}

  /** Throws when the origin is not to be asked about `token` for this address: `status` 429, `retryAfter` in seconds. */
  admit(address: string, token: string): void {
    const now = this.now();
    const c = this.addresses.get(address);
    if (!c || c.until <= now || c.n < this.limit || (this.known.get(token) ?? 0) > now) return;
    const retryAfter = Math.ceil((c.until - now) / 1000);
    if (now - this.toldAt >= WINDOW_MS) {
      this.toldAt = now;
      console.error(`ember: session tokens from an address are not checked for ${retryAfter} s: the origin refused ${c.n} of them within a minute (auth.refusedChecksPerMinute in ember.json)`);
    }
    throw Object.assign(authUnavailable("too many session tokens from this address were refused"), { status: 429, retryAfter });
  }

  refused(address: string, token: string): void {
    this.known.delete(token);
    const now = this.now();
    const c = this.addresses.get(address);
    if (c && c.until > now) c.n++;
    else put(this.addresses, address, { n: 1, until: now + WINDOW_MS });
  }

  valid(token: string): void {
    put(this.known, token, this.now() + KNOWN_MS);
  }

  /** (Tests.) */
  get size(): { addresses: number; known: number } {
    return { addresses: this.addresses.size, known: this.known.size };
  }
}
