// The policy of embed blocks' pages (contracts.md "Dashboard", "Embeds") at their own public URL. The dashboard shows a
// copy of the page that it fetches through the admin API and serves with a policy of its own; the route itself is on
// the app's origin, where nothing should run the page, and no other site should frame it.
import { EMBED_PAGE_POLICY, type DashboardManifest } from "@freecorps/ember-server";

/** Whether a GET of `pathname`, matched to a route of the install `scope`, asks for the page of an embed block. */
export function isEmbedPage(dashboards: readonly DashboardManifest[] | undefined, route: { method: string; scope: readonly string[] }, pathname: string): boolean {
  if (route.method !== "GET" || !dashboards?.length) return false;
  const key = route.scope.join("/");
  let path = pathname;
  try {
    path = decodeURIComponent(pathname); // a prefix or `:param` route may serve the page for an escaped spelling too
  } catch {
    // not an escape: as it is
  }
  return dashboards.some((d) => d.key === key && d.tabs.some((t) => t.blocks.some((b) => b.kind === "embed" && (b.path ?? b.route) === path)));
}

/** `res` with `EMBED_PAGE_POLICY` beside any policy it has, unless that one says itself who may frame the page. */
export function withEmbedPolicy(res: Response): Response {
  if (/(?:^|[;,])\s*frame-ancestors(?:\s|;|,|$)/i.test(res.headers.get("content-security-policy") ?? "")) return res;
  const out = new Response(res.body, res);
  out.headers.append("content-security-policy", EMBED_PAGE_POLICY);
  return out;
}
