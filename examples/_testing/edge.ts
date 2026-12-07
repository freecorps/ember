// Shared by the examples' test Workers (no `cloudflare:test` import: it runs as the Worker's own code).

let clients = 0;

/**
 * The request as Cloudflare's edge hands it to a deployed Worker: with `cf-connecting-ip`, the address Better Auth's
 * rate limiter keys on (on by default in a deployed app, #285). A request without one gets a fresh address (RFC 2544's
 * benchmark range), so each request is its own simulated client: the limiter runs on every auth request, writing its
 * rows as in production, and one test's sign-ups never count against another's. A request that names its address
 * keeps it (a test can act as one client).
 */
export function fromInternet(request: Request): Request {
  if (request.headers.has("cf-connecting-ip")) return request;
  const n = clients++;
  const headers = new Headers(request.headers);
  headers.set("cf-connecting-ip", `198.18.${(n >> 8) & 255}.${n & 255}`);
  return new Request(request, { headers });
}
