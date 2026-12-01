/**
 * A fake DNS-over-HTTPS resolver for the workerd suite, in Node behind miniflare's `outboundService`: the app's
 * `mail.verifyDomain` resolves `_ember-mail.<domain>` TXT at `https://dns.test/dns-query` (`MAIL_DNS_URL` in
 * wrangler.test.jsonc). The test publishes a record with `POST https://dns.test/__txt { name, value }` (its own fetch
 * goes through the same outbound service). Any other outbound fetch is refused: the suite makes none.
 */
export function createDns() {
  const txt = new Map<string, string[]>();
  const handler = async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    if (url.host !== "dns.test") return new Response(`unexpected outbound fetch to ${url.host}`, { status: 599 });
    if (url.pathname === "/__txt" && request.method === "POST") {
      const { name, value } = (await request.json()) as { name: string; value: string };
      txt.set(name, [...(txt.get(name) ?? []), value]);
      return new Response("ok");
    }
    if (url.pathname === "/dns-query") {
      const name = url.searchParams.get("name") ?? "";
      const Answer = (txt.get(name) ?? []).map((v) => ({ name, type: 16, TTL: 60, data: `"${v}"` }));
      return Response.json({ Status: 0, Answer }, { headers: { "content-type": "application/dns-json" } });
    }
    return new Response("not found", { status: 404 });
  };
  return { handler };
}
