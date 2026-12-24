// Every request that carries a token or arguments goes out with `redirect: "manual"`: followed, a redirect would take
// them to another address, whose answer would come back as Ember's (#731).

const originOf = (url: string, base?: string): string | null => {
  try {
    const { origin } = new URL(url, base);
    return origin === "null" ? null : origin;
  } catch {
    return null;
  }
};

/**
 * What an error says of `res`, the answer to a request to `url`, when it is a redirect and no answer of Ember's
 * (undefined: it is none). React Native's own `fetch` knows no `redirect` and has followed it by now: there the address
 * that answered tells (`ownFetch`: it is the platform's `fetch`; an app's may have an address of its own).
 *
 * On a server it names the origin that the redirect goes to, never the path or the query: they may hold a token.
 * @internal
 */
export function redirected(res: Response, url: string, ownFetch: boolean): string | undefined {
  const { status } = res;
  const elsewhere = ownFetch && !!res.url && originOf(res.url) !== originOf(url);
  if (![301, 302, 303, 307, 308].includes(status) && res.type !== "opaqueredirect" && !res.redirected && !elsewhere) return undefined;
  const location = typeof window === "undefined" ? res.headers.get("location") : null;
  const to = location && originOf(location, url);
  void res.body?.cancel().catch(() => undefined);
  return `${status ? `HTTP ${status}: ` : ""}a redirect${to ? ` to ${to}` : ""}, not an answer of Ember's`;
}
