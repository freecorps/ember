// Alone in this file, without imports: `shards/app-sync.ts` is in every isolate's startup, and `ddl.ts` loads Better Auth.

/**
 * A date (stored as ISO text) as ms since epoch, in integer arithmetic: a `julianday` product is a float, and truncates a
 * millisecond away.
 */
export const dateMsSql = (expr: string): string => `(CAST(strftime('%s', ${expr}) AS INTEGER) * 1000 + CAST(substr(strftime('%f', ${expr}), 4, 3) AS INTEGER))`;
