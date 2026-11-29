// E2EE and error tracking (docs/design/e2ee.md §2.2.2 and §9.2 `sentry`, PR 8): nothing an E2EE app keeps secret may
// reach an event, whatever an SDK or an app attaches to it (extra, contexts, breadcrumbs, request data, tags):
// - an `E2eeEnvelope` (an object with `__e2ee: 1`, or its JSON inside a string) and any `_e2ee` value: "[e2ee]";
// - a blind index (`_bi_*` key): "[Filtered]" (it leaks equality);
// - a link key in a URL fragment (`#k=…`): "#k=[Filtered]" (invariant §2.2.4: link keys never reach the server).
// The E2EE package's own errors already carry no secret (fixed messages, closed labels); this covers what the APP
// puts in events. Pure: no Cloudflare or Node APIs; the pre-check is one regex over the serialized event.

export const E2EE_REDACTED = "[e2ee]";
export const FILTERED = "[Filtered]";

const MARKERS = /__e2ee|"_e2ee"|"_bi_|#k=/;
const LINK_KEY = /#k=[A-Za-z0-9_\-.~%]+/g;
const ENVELOPE_JSON = /"__e2ee"\s*:\s*1/;

/** Whether an event (as its JSON) may hold something to scrub. */
export const mayHoldE2ee = (json: string): boolean => MARKERS.test(json);

function scrubValue(x: unknown, depth: number): unknown {
  if (typeof x === "string") {
    if (ENVELOPE_JSON.test(x)) return E2EE_REDACTED;
    return x.includes("#k=") ? x.replace(LINK_KEY, `#k=${FILTERED}`) : x;
  }
  if (typeof x !== "object" || x === null) return x;
  if (depth > 64) return FILTERED;
  if (!Array.isArray(x) && (x as { __e2ee?: unknown }).__e2ee === 1) return E2EE_REDACTED;
  if (Array.isArray(x)) return x.map((y) => scrubValue(y, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(x)) out[k] = k === "_e2ee" ? E2EE_REDACTED : k.startsWith("_bi_") ? FILTERED : scrubValue(v, depth + 1);
  return out;
}

/**
 * The event with E2EE material removed (see the module notes); the same object when there is none. Run by the
 * component on every event before it is queued; also usable as (part of) a `beforeSend` of an SDK or of `/client`.
 */
export function scrubE2ee<T>(event: T): T {
  let json: string;
  try {
    json = JSON.stringify(event);
  } catch {
    return event;
  }
  if (!json || !mayHoldE2ee(json)) return event;
  return scrubValue(event, 0) as T;
}
