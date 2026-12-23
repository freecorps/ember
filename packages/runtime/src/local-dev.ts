/**
 * Whether this is the Worker that `ember dev` runs: only it binds `EMBER_LOCAL_DEV=1`, and `ember deploy` refuses that
 * name everywhere. Never decide this by `EMBER_ENV`: `ember deploy --env local` sets it to `local` too.
 */
export const isLocalDev = (env: object): boolean => (env as { EMBER_LOCAL_DEV?: unknown }).EMBER_LOCAL_DEV === "1";
