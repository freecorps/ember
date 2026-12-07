// Shared by the examples' test Workers (no `cloudflare:test` import: it runs as the Worker's own code).

/** RFC 2544's benchmark range, 198.18.0.0/15: 2^17 addresses. */
const RANGE = 0x20000;
/** The next address's offset in the range; drawn at the first request (not at module load, where workerd restricts randomness). */
let next: number | undefined;

/**
 * The request as Cloudflare's edge hands it to a deployed Worker: with `cf-connecting-ip`, the address Better Auth's
 * rate limiter keys on (on by default in a deployed app, #285). A request without one gets a fresh address in
 * 198.18.0.0/15, so each request is its own simulated client: the limiter runs on every auth request, writing its rows
 * as in production, and one test's sign-ups never count against another's. The addresses start at a random point of
 * the range each run, so a run whose Auth DO storage persists does not meet the previous run's buckets. A request that
 * names its address keeps it (a test can act as one client).
 */
export function fromInternet(request: Request): Request {
  if (request.headers.has("cf-connecting-ip")) return request;
  next ??= Math.floor(Math.random() * RANGE);
  const n = next;
  next = (next + 1) % RANGE;
  const headers = new Headers(request.headers);
  headers.set("cf-connecting-ip", `198.${18 + (n >> 16)}.${(n >> 8) & 255}.${n & 255}`);
  return new Request(request, { headers });
}
