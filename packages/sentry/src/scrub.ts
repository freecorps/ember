// E2EE and error tracking (docs/design/e2ee.md §2.2.2 and §9.2 `sentry`, PR 8): nothing an E2EE app keeps secret may
// reach an event, whatever an SDK or an app attaches to it (extra, contexts, breadcrumbs, request data, tags):
// - an `E2eeEnvelope` (an object with a `__e2ee` key, whatever its value) and any `_e2ee` value (keys compared without
//   case): "[e2ee]"; an envelope's JSON inside a string: that JSON object replaced by "[e2ee]" (the text around it
//   stays), or the whole string when the object cannot be delimited (cut short: fail closed);
// - a blind index: a `_bi_*` key's value, and `_bi_x=…` / `"_bi_x":"…"` / `_bi_x: …` inside a string: "[Filtered]"
//   (it leaks equality);
// - a link key in a URL fragment, plain or percent-encoded, first or not (`#k=…`, `#x=1&k=…`, `%23k%3D…`,
//   `%23x%3D1%26k%3D…`), in values AND property names: "k=[Filtered]" (invariant §2.2.4: link keys never reach the
//   server).
// The E2EE package's own errors already carry no secret (fixed messages, closed labels); this covers what the APP
// puts in events. Pure: no Cloudflare or Node APIs; the pre-check is one regex over the serialized event. The result is
// the event's JSON shape (what an SDK sends): class instances become plain objects, as JSON.stringify makes them.

export const E2EE_REDACTED = "[e2ee]";
export const FILTERED = "[Filtered]";
/** A subtree deeper than the scrubber walks (never passed through unscrubbed). */
export const TRUNCATED = "[Truncated]";
const MAX_DEPTH = 64;

// Every pattern here runs in linear time on attacker-sized input (an event is up to 1 MiB): no unbounded repetition
// that can backtrack over another one.
/** A URL fragment (from `#` or `%23` to a quote, a space or the next fragment). */
const FRAGMENT = /(?:#|%23)[^\s"'<>#]*/gi;
/** A `k` parameter of a fragment: first (right after `#`/`%23`) or after `&`/`%26`; its value up to the next one. */
const FRAGMENT_KEY = /(^(?:#|%23)|&|%26)k(?:=|%3D)(?:[^&%\s"'<>#]|%(?!26)[0-9A-Fa-f]{2}|%(?![0-9A-Fa-f]{2}))*/gi;
/** A blind index written into text: JSON (`"_bi_x":"v"`, escaped or not), logfmt (`_bi_x=v`), YAML-ish (`_bi_x: v`). */
// `(?=(x*))\N`: an atomic group in JS (taken whole, never backtracked into), so any amount of whitespace or of escaping
// is accepted and each `_bi_` costs one forward scan.
const BLIND_INDEX = /(_bi_(?=(\w{1,64}))\2(?=(\\*))\3"?(?=(\s*))\4[:=](?=(\s*))\5(?=(\\*))\6"?)[^\s"\\,;&}\]]+/gi;
/** An envelope's marker as a JSON key, plain or escaped (`\"__e2ee\":`, `\\\"__e2ee\\\":`), with whitespace before the colon. */
const ENVELOPE_JSON = /"__e2ee(?=(\\*))\1"(?=(\s*))\2:/i;

/**
 * Whether an event (as its JSON) may hold something to scrub: substring checks only (linear; case-insensitive; a false
 * positive only costs a walk).
 */
export function mayHoldE2ee(json: string): boolean {
  const j = json.toLowerCase();
  return j.includes("_e2ee") || j.includes("_bi_") || ((j.includes("#") || j.includes("%23")) && (j.includes("k=") || j.includes("k%3d")));
}

/** The end (exclusive) of the JSON object that starts at `s[from] === "{"`, or -1 when it does not close. */
function objectEnd(s: string, from: number): number {
  let depth = 0;
  let inString = false;
  for (let i = from; i < s.length; i++) {
    const ch = s[i];
    if (inString) {
      if (ch === "\\") i++;
      else if (ch === '"') inString = false;
    } else if (ch === '"') inString = true;
    else if (ch === "{") depth++;
    else if (ch === "}" && --depth === 0) return i + 1;
  }
  return -1;
}

/** Each outermost JSON object of `s` that holds an envelope marker becomes "[e2ee]"; null: one could not be delimited. */
function redactEnvelopes(s: string): string | null {
  let out = "";
  let at = 0;
  for (let i = s.indexOf("{"); i !== -1 && i < s.length; i = s.indexOf("{", i)) {
    const end = objectEnd(s, i);
    if (end === -1) return ENVELOPE_JSON.test(s.slice(i)) ? null : out + s.slice(at);
    // Either way past this object: an inner one holds a marker only if the outer one does (linear overall).
    if (ENVELOPE_JSON.test(s.slice(i, end))) out += s.slice(at, i) + E2EE_REDACTED;
    else out += s.slice(at, end);
    at = end;
    i = end;
  }
  return out + s.slice(at);
}

function scrubString(x: string): string {
  let s = x;
  if (ENVELOPE_JSON.test(s)) {
    const r = redactEnvelopes(s);
    if (r === null || ENVELOPE_JSON.test(r)) return E2EE_REDACTED;
    s = r;
  }
  if (/_bi_/i.test(s)) s = s.replace(BLIND_INDEX, `$1${FILTERED}`);
  if (/#|%23/i.test(s)) s = s.replace(FRAGMENT, (frag) => frag.replace(FRAGMENT_KEY, `$1k=${FILTERED}`));
  return s;
}

function scrubValue(x: unknown, depth: number): unknown {
  if (typeof x === "string") return scrubString(x);
  if (typeof x !== "object" || x === null) return x;
  if (depth > MAX_DEPTH) return TRUNCATED;
  if (Array.isArray(x)) return x.map((y) => scrubValue(y, depth + 1));
  // `toJSON` (a Date, a URL…): what the event's JSON holds.
  const json = (x as { toJSON?: unknown }).toJSON;
  if (typeof json === "function") return scrubValue((json as () => unknown).call(x), depth + 1);
  const keys = Object.keys(x);
  if (keys.some((k) => k.toLowerCase() === "__e2ee")) return E2EE_REDACTED;
  const out: Record<string, unknown> = {};
  for (const k of keys) {
    const v = (x as Record<string, unknown>)[k];
    const lower = k.toLowerCase();
    out[scrubString(k)] = lower === "_e2ee" ? E2EE_REDACTED : lower.startsWith("_bi_") ? FILTERED : scrubValue(v, depth + 1);
  }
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
