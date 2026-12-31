// How long an answer asks to wait. Here for the clients that read it: ember-client, ember-react-native and
// `@freecorps/ember-auth/react`, which does not depend on ember-client. An entry of its own (`/retry-after`, internal) and
// with no import, as `/token-end` is.

/** Seconds, or a date; undefined for what is neither. (`Date.parse` finds a year in "try 5": a date has a time.) */
function read(value: string | null): number | undefined {
  if (!value) return undefined;
  if (/^\d+(\.\d+)?$/.test(value)) return Number(value) * 1000;
  const at = value.includes(":") ? Date.parse(value) : NaN;
  return Number.isNaN(at) ? undefined : Math.max(0, at - Date.now());
}

/**
 * The wait of `X-Retry-After` (Better Auth's, seconds), else of `Retry-After` (seconds, or an HTTP date), in ms. Undefined
 * when neither says one, or when the browser hides them (another origin that does not expose them).
 */
export function retryAfterMs(headers: { get(name: string): string | null }): number | undefined {
  return read(headers.get("x-retry-after")) ?? read(headers.get("retry-after"));
}
