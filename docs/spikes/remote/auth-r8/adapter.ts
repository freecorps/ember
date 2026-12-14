// THE ADAPTER: the one place R8 turns N > 1 on (docs/spikes/remote/auth-shards-r8.md, "The N > 1 adapter").
//
// Switched to c6d's public mechanism (`MECHANISM = "ember.shards"`, #420): the app enables N > 1 the way an operator
// does (D-101): `ember.shards: N` and `ember.locationHint` in auth.config.ts (`authConfigEmber`), and
// `ember deploy --place-key-out <file>` (the CLI's `deploy()` with `placeKeyOut`, `deployExtras`), which draws K_place,
// uploads it as the `EMBER_AUTH_PLACE_KEY` secret, writes the `EMBER_AUTH_SHARDS` record and writes the key to the
// file; the orchestrator reads it back for the load generator (`placeKeyAfterDeploy`). Locally (the dry run) the
// CLI's `miniflareOptions` binds the same two from the project's state directory, as `ember dev` does.
// The shim passes the settings through untouched and keeps only its bench routes (and the dry run's probe).
//
// R8 no longer imports the internal `testShards` flag. Nothing outside this file reads MECHANISM; the
// evidence records it.

/** The mechanism R8 measures: c6d's public option (the evidence's `mechanism`). */
export const MECHANISM = "ember.shards" as const;

/** What the build tells the shim (esbuild `define`, JSON). `probe`: the local dry run's counting probe. */
export interface R8Define {
  shards: number;
  locationHint?: string;
  probe?: boolean;
}
declare const __EMBER_R8__: R8Define | undefined;
const defined = (): R8Define | undefined => (typeof __EMBER_R8__ === "undefined" ? undefined : __EMBER_R8__);

// ------------------------------------------------------------------ the Worker side (bundled into the app)

/** The lazy entry's settings (unchanged: the config carries N), and what the shim's bench routes need. */
export function shardSettings<T extends object>(settings: T): { settings: T; n: number; locationHint?: string; probe: boolean } {
  const d = defined();
  return { settings, n: d?.shards ?? 1, ...(d?.locationHint ? { locationHint: d.locationHint } : {}), probe: d?.probe === true };
}

/** N and K_place for the bench routes: K_place is the `EMBER_AUTH_PLACE_KEY` secret the deploy wrote. */
export function benchLayout(env: Record<string, unknown>, s: { n: number }): { n: number; placeKey?: string } {
  if (s.n === 1) return { n: 1 };
  const k = env.EMBER_AUTH_PLACE_KEY;
  if (typeof k !== "string" || !k) throw new Error("r8: EMBER_AUTH_PLACE_KEY is not set on this Worker");
  return { n: s.n, placeKey: k };
}

// ------------------------------------------------------------------ the orchestrator side (scripts/auth-r8.ts)

/** The bundle's options for this process: the shim in place of the package's lazy entry, and the define (N, `probe`). */
export function configureBuild(buildOptions: Record<string, unknown>, o: { shim: string; n: number; locationHint?: string; probe?: boolean }): void {
  const d: R8Define = { shards: o.n, ...(o.n > 1 && o.locationHint ? { locationHint: o.locationHint } : {}), ...(o.probe ? { probe: true } : {}) };
  buildOptions.alias = { "@freecorps/ember-auth/lazy": o.shim };
  buildOptions.define = { ...((buildOptions.define as Record<string, string>) ?? {}), __EMBER_R8__: JSON.stringify(d) };
}

/** The `ember: { … }` entries the bench's auth.config.ts adds for N (none at N = 1). */
export function authConfigEmber(o: { n: number; locationHint?: string }): string {
  if (o.n === 1) return "";
  return `shards: ${o.n}, ${o.locationHint ? `locationHint: ${JSON.stringify(o.locationHint)}, ` : ""}`;
}

/** Extra `deploy()` options: `placeKeyOut` (c6d's `--place-key-out`) at N > 1. */
export function deployExtras(o: { n: number; placeKeyOut: string }): Record<string, unknown> {
  return o.n > 1 ? { placeKeyOut: o.placeKeyOut } : {};
}

/** K_place for the orchestrator and the load generator: the file the deploy wrote (`readFile`: no `node:fs` here). */
export function placeKeyAfterDeploy(o: { n: number; placeKeyOut: string; readFile: (p: string) => string }): string | undefined {
  if (o.n === 1) return undefined;
  const k = o.readFile(o.placeKeyOut).trim();
  if (!/^[0-9a-f]{64}$/i.test(k)) throw new Error("r8: the deploy's place-key file holds no 32-byte key");
  return k;
}
