// The one URL that Microsoft Graph calls for every organization.
import { httpRouter, readLimitedText, sha256Hex } from "@freecorps/ember-server";
import { httpAction } from "./_generated/server";
import { deliverAll, type Notice } from "./graph";

const http = httpRouter();
/**
 * Anybody can call this URL, and nothing is known of a request until a shard confirms its secret. So what one request may
 * cost is limited here: its size, and the subscriptions it names (each is at least one Durable Object call).
 */
const MAX_BYTES = 256 * 1024;
const MAX_NOTICES = 50;

/** The distinct notices of a body, or null for one that is no notification. Many changes of one mailbox are one notice. */
function noticesOf(body: string): Notice[] | null {
  let value: unknown;
  try {
    value = (JSON.parse(body) as { value?: unknown } | null)?.value;
  } catch {
    return null;
  }
  if (!Array.isArray(value)) return null;
  const out = new Map<string, Notice>();
  for (const x of value as Array<{ subscriptionId?: unknown; clientState?: unknown } | null>) {
    // Without the secret nobody could confirm it.
    if (typeof x?.subscriptionId !== "string" || typeof x.clientState !== "string") continue;
    const notice = { subscriptionId: x.subscriptionId, secretHash: sha256Hex(x.clientState) };
    out.set(`${notice.secretHash} ${notice.subscriptionId}`, notice);
  }
  return [...out.values()];
}

http.route({
  path: "/webhooks/graph",
  method: "POST",
  handler: httpAction(async (ctx, request) => {
    // Microsoft asks once, while it makes a subscription, whether this URL wants it.
    const hello = new URL(request.url).searchParams.get("validationToken");
    if (hello !== null) return new Response(hello, { headers: { "content-type": "text/plain; charset=utf-8", "x-content-type-options": "nosniff" } });

    const body = await readLimitedText(request, MAX_BYTES);
    const notices = body === null ? null : noticesOf(body);
    if (body === null || (notices && notices.length > MAX_NOTICES)) return new Response(null, { status: 413 });
    if (!notices) return new Response(null, { status: 400 });
    // One answer for an unknown subscription, somebody else's and a wrong secret: a stranger learns nothing. 503 only when a
    // candidate may be missing. Microsoft then sends it again for up to 4 hours.
    return (await deliverAll(ctx, notices)) ? new Response(null, { status: 202 }) : new Response(null, { status: 503, headers: { "retry-after": "30" } });
  }),
});

export default http;
