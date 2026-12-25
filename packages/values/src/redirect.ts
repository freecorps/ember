// Every request that carries a token or arguments goes out with `redirect: "manual"`: followed, a redirect would take
// them to another address, whose answer would come back as Ember's (#731). Here, not in ember-client: ember-e2ee uses it
// too, in an entry that servers load without the client.

/**
 * `https://host[:port]` of an address, or null when it is none of HTTP. Not `URL.origin`: React Native's throws up to
 * 0.79, and from 0.80 it leaves the case and the default port as they were written, which the answer's address does not.
 */
function originOf(address: string, base?: string): string | null {
  try {
    address = new URL(address, base).href;
  } catch {
    // As it is written.
  }
  const [, scheme, host, port] = /^(https?):\/\/(?:[^/?#\\]*@)?(\[[^\]]+\]|[^/?#\\:]+)(?::(\d*))?(?:[/?#\\]|$)/i.exec(address) ?? [];
  if (!host) return null;
  const s = scheme!.toLowerCase();
  return `${s}://${host.toLowerCase()}${port && +port !== (s === "http" ? 80 : 443) ? `:${+port}` : ""}`;
}

/** What is read of a `Response` (its type is not the same in a page and in a Worker). */
type Answer = Pick<Response, "status" | "url" | "redirected"> & { type: string; headers: Pick<Headers, "get">; body: { cancel(): Promise<void> } | null };

/**
 * What an error says of `res`, the answer to a request to `url`, when it is a redirect and no answer of Ember's
 * (undefined: it is none). React Native's own `fetch` knows no `redirect` and has followed it by now: there the address
 * that answered tells (`ownFetch`: it is the platform's `fetch`; an app's may have an address of its own).
 *
 * It gives the status of a redirect of Ember's, never the one that another address answered with. On a server it names
 * the origin that the redirect goes to, never the path or the query: they may hold a token. `of`: whose answer was asked
 * for (the senders of push and email ask others than Ember).
 * @internal
 */
export function redirected(res: Answer, url: string, ownFetch: boolean, of = "Ember's"): string | undefined {
  const { status } = res;
  const mine = ownFetch && res.url ? originOf(url) : null;
  const followed = res.redirected || (mine !== null && originOf(res.url) !== mine);
  const redirect = [301, 302, 303, 307, 308].includes(status);
  if (!redirect && res.type !== "opaqueredirect" && !followed) return undefined;
  const location = redirect && !followed && !("window" in globalThis) ? res.headers.get("location") : null;
  const to = location && originOf(location, url);
  // (Whatever it does: the body of an app's `fetch` may know no `cancel`, and one that is being read refuses it.)
  void (async () => res.body?.cancel())().catch(() => undefined);
  return `${redirect && !followed ? `HTTP ${status}: ` : ""}a redirect${to ? ` to ${to}` : ""}, not an answer of ${of}`;
}
