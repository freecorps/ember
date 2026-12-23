// E2EE and error tracking (docs/design/e2ee.md §2.2.2 and §9.2 `sentry`, PR 8): a BEST-EFFORT scrubber of what an
// E2EE app keeps secret, over the notations listed here, whatever an SDK or an app attaches to an event (extra,
// contexts, breadcrumbs, request data, tags). Text it does not recognise (a key the app reformats, splits or encodes
// otherwise, a blind index value written away from its name like `_bi_x = ? -- [v]`) passes: never put secrets in
// events on purpose. It recognises:
// - an `E2eeEnvelope` (an object with a `__e2ee` key, whatever its value) and any `_e2ee` value (keys compared without
//   case): "[e2ee]"; an envelope written inside a string (JSON, escaped JSON, or `util.inspect`/Python-style with
//   unquoted or single-quoted keys): that object replaced by "[e2ee]" (the text around it stays), or the whole string
//   when the object cannot be delimited (cut short: fail closed);
// - a blind index: a `_bi_*` key's value, and `_bi_x=…` / `"_bi_x":"…"` / `'_bi_x': '…'` / `_bi_x: …` / `_bi_x => …`
//   inside a string, a name of any length: "[Filtered]" (it leaks equality);
// - a link key in a URL fragment, first or not (`#k=…`, `#x=1&k=…`, `#x=1;k=…`, `# k=…`), in values AND property
//   names: "k=[Filtered]" (invariant §2.2.4: link keys never reach the server);
// - a routable token (`ctx.tokens`, `et1_…`, docs/design/routing.md §2): "et1_[Filtered]". Not E2EE, but the same rule:
//   whoever reads it can use the link, and it travels in URLs, which SDKs attach to every event;
// - all of these also percent-encoded (once or more: `%23k%3D…`, `%2523k%253D…`, `%5Fbi_…`, URL-encoded JSON), as
//   HTML entities (`&#35;`, `&amp;`, `&num;`…) or as `\u00XX` escapes: such a string comes back DECODED (ASCII
//   escapes only, at most 3 rounds) with the secret filtered, the original only when its decoded form holds nothing.
//   The escapes may fall anywhere, the marker included (`_bi%5Femail`, `#&#107;=`, `%23%6B%3D`, an envelope encoded
//   whole): the pre-check also looks at the decoded form of a string, and of the event, that holds `%`, `&` or `\`.
// The E2EE package's own errors already carry no secret (fixed messages, closed labels); this covers what the APP
// puts in events. Pure: no Cloudflare or Node APIs; the pre-check is substring tests over the serialized event (and its
// decoded form), and every pattern runs in linear time. The result is the event's JSON shape (what an SDK sends): class instances become
// plain objects, as JSON.stringify makes them.

export const E2EE_REDACTED = "[e2ee]";
export const FILTERED = "[Filtered]";
/** A subtree deeper than the scrubber walks (never passed through unscrubbed). */
export const TRUNCATED = "[Truncated]";
const MAX_DEPTH = 64;

// Every pattern here runs in linear time on attacker-sized input (an event is up to 1 MiB): no unbounded repetition
// that can backtrack over another one.
/** A URL fragment (from `#` or `%23`, a few spaces or tabs allowed after it, to a quote, a space or the next fragment). */
const FRAGMENT = /(?:#|%23)[ \t]{0,8}[^\s"'<>#]*/gi;
/** A `k` parameter of a fragment: first (right after `#`/`%23`) or after `&`/`%26`/`;`; its value up to the next one. */
const FRAGMENT_KEY = /(^(?:#|%23)[ \t]{0,8}|&|%26|;)k(?:=|%3D)(?:[^&%;\s"'<>#]|%(?!26)[0-9A-Fa-f]{2}|%(?![0-9A-Fa-f]{2}))*/gi;
/**
 * A blind index written into text: JSON (`"_bi_x":"v"`, escaped or not), single-quoted (`'_bi_x': 'v'`), logfmt
 * (`_bi_x=v`), YAML-ish (`_bi_x: v`), Ruby/PHP-ish (`_bi_x => v`).
 */
// `(?=(x*))\N`: an atomic group in JS (taken whole, never backtracked into), so any amount of whitespace or of escaping
// is accepted. The name is any run of word characters, and a match starts only where no word character precedes
// `_bi_` (`(?<!\w)`): one start per run, so each run is scanned once (`_bi_` repeated a million times stays linear).
const BLIND_INDEX = /((?<!\w)_bi_(?=(\w+))\2(?=(\\*))\3["']?(?=(\s*))\4(?:=>|[:=])(?=(\s*))\5(?=(\\*))\6["']?)[^\s"'\\,;&}\]]+/gi;
/**
 * An envelope's marker as a key: JSON, plain or escaped (`\"__e2ee\":`, `\\\"__e2ee\\\":`), single-quoted or bare
 * (`util.inspect`, Python), with whitespace before the colon.
 */
const ENVELOPE_JSON = /(?<![\w$])__e2ee(?=(\\*))\1["']?(?=(\s*))\2:/i;

/**
 * A routable token: 98 characters or more. From 60 on, so that one cut short is filtered too: what is missing from a
 * shorter piece cannot be guessed, and an ordinary name such as `asset1_url` stays.
 */
const TOKEN = /et1_[A-Za-z0-9_-]{60,}/g;

/**
 * Whether an event (as its JSON) may hold something to scrub: substring checks only (linear; case-insensitive; a false
 * positive only costs a walk).
 */
export function mayHoldE2ee(json: string): boolean {
  const j = json.toLowerCase();
  if (j.includes("e2ee") || j.includes("bi_") || j.includes("et1_")) return true;
  // A fragment's `k=` in any of the notations `normalize` decodes (`%23`/`%2523`, `&#35;`, `&num;`, `\u0023`…).
  const hash = ["#", "%23", "%2523", "&#35;", "&num;", "u0023", "x23"].some((m) => j.includes(m));
  return hash && ["k=", "k%3d", "k%253d", "k&#61;", "k&#x3d;", "k&equals;", "u003d", "x3d"].some((m) => j.includes(m));
}

const HTML_ENTITIES: Record<string, string> = { amp: "&", num: "#", lowbar: "_", quot: '"', apos: "'", colon: ":", equals: "=", semi: ";", lt: "<", gt: ">", lbrace: "{", rbrace: "}" };
/** One round of decoding of ASCII escapes only: `%XX`, HTML entities (named, `&#N;`, `&#xN;`), `\u00XX` and `\xXX`. */
function decodeRound(s: string): string {
  const ascii = (code: number, m: string) => (code > 0 && code < 0x80 ? String.fromCharCode(code) : m);
  return s
    .replace(/%([0-7][0-9a-f])/gi, (m, h: string) => ascii(parseInt(h, 16), m))
    .replace(/&(?:#(\d{1,3})|#x([0-9a-f]{1,2})|([a-z]{2,6}));/gi, (m, d: string | undefined, h: string | undefined, name: string | undefined) =>
      d !== undefined ? ascii(Number(d), m) : h !== undefined ? ascii(parseInt(h, 16), m) : (HTML_ENTITIES[name!.toLowerCase()] ?? m),
    )
    .replace(/\\(?:u00([0-7][0-9a-f])|x([0-7][0-9a-f]))/gi, (m, u: string | undefined, x: string | undefined) => ascii(parseInt((u ?? x)!, 16), m));
}
/**
 * The gate of one string: `mayHoldE2ee` of it, and when it holds an escape character (`%`, `&`, `\`) of its decoded
 * form too (`normalize`, linear): a marker that only shows once decoded (`_bi%5Femail`, `#&#107;=`, `%23%6B%3D`, a
 * fully percent-encoded or HTML-entity envelope) used to skip the decoded scrub (PR 8 re-check S2).
 */
const ESCAPES = /[%&\\]/;
const mayHold = (s: string): boolean => mayHoldE2ee(s) || (ESCAPES.test(s) && mayHoldE2ee(normalize(s)));

/** `s` decoded until stable, at most 3 rounds (`%2523` is 2): what `scrubString` also looks at. */
function normalize(s: string): string {
  let n = s;
  for (let i = 0; i < 3; i++) {
    const next = decodeRound(n);
    if (next === n) break;
    n = next;
  }
  return n;
}

/**
 * The end (exclusive) of the object that starts at `s[from] === "{"`, or -1 when it does not close. Strings in double
 * or single quotes (JSON, `util.inspect`, Python): an apostrophe in prose can only make the object look longer or
 * unclosed, so more is redacted (fail closed).
 */
function objectEnd(s: string, from: number): number {
  let depth = 0;
  let quote = "";
  for (let i = from; i < s.length; i++) {
    const ch = s[i];
    if (quote) {
      if (ch === "\\") i++;
      else if (ch === quote) quote = "";
    } else if (ch === '"' || ch === "'") quote = ch;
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
  const s = scrubPlain(x);
  if (!mayHold(s)) return s;
  // The same text with its ASCII escapes decoded: what only shows there comes back decoded and filtered.
  const n = normalize(s);
  if (n === s) return s;
  const r = scrubPlain(n);
  return r === n ? s : r;
}

function scrubPlain(x: string): string {
  let s = x;
  if (ENVELOPE_JSON.test(s)) {
    const r = redactEnvelopes(s);
    if (r === null || ENVELOPE_JSON.test(r)) return E2EE_REDACTED;
    s = r;
  }
  if (/_bi_/i.test(s)) s = s.replace(BLIND_INDEX, `$1${FILTERED}`);
  if (s.includes("et1_")) s = s.replace(TOKEN, `et1_${FILTERED}`);
  if (/#|%23/i.test(s)) s = s.replace(FRAGMENT, (frag) => frag.replace(FRAGMENT_KEY, `$1k=${FILTERED}`));
  return s;
}

/** A key's name for the checks: lower case, its ASCII escapes decoded when it has any (`normalize`). */
const keyName = (k: string): string => (ESCAPES.test(k) ? normalize(k) : k).toLowerCase();

function scrubValue(x: unknown, depth: number): unknown {
  if (typeof x === "string") return scrubString(x);
  if (typeof x !== "object" || x === null) return x;
  if (depth > MAX_DEPTH) return TRUNCATED;
  if (Array.isArray(x)) return x.map((y) => scrubValue(y, depth + 1));
  // `toJSON` (a Date, a URL…): what the event's JSON holds.
  const json = (x as { toJSON?: unknown }).toJSON;
  if (typeof json === "function") return scrubValue((json as () => unknown).call(x), depth + 1);
  const keys = Object.keys(x);
  // Keys are classified by their decoded name too (`_bi%5Femail`, `\u005fe2ee`, `&#95;bi_`): what a reader that
  // decodes the key would see (CodeRabbit r4733881543).
  const names = keys.map(keyName);
  if (names.some((k) => k === "__e2ee")) return E2EE_REDACTED;
  const out: Record<string, unknown> = {};
  keys.forEach((k, i) => {
    const v = (x as Record<string, unknown>)[k];
    const name = names[i]!;
    out[scrubString(k)] = name === "_e2ee" ? E2EE_REDACTED : name.startsWith("_bi_") ? FILTERED : scrubValue(v, depth + 1);
  });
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
  if (!json || !mayHoldEvent(json)) return event;
  return scrubValue(event, 0) as T;
}

/**
 * The whole event's gate, as the per-string one (`mayHold`) over its JSON, and over that JSON with its own escaping of
 * backslashes undone: `JSON.stringify` writes a string's `\u005f` as `\\u005f`, which decodes to `\_`, not `_`.
 * Linear (two `normalize` passes at most); a false positive only costs a walk.
 */
function mayHoldEvent(json: string): boolean {
  if (mayHoldE2ee(json)) return true;
  if (!ESCAPES.test(json)) return false;
  return mayHoldE2ee(normalize(json)) || (json.includes("\\\\") && mayHoldE2ee(normalize(json.replace(/\\\\/g, "\\"))));
}
