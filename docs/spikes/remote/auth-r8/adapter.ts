// THE ADAPTER: the one place R8 turns N > 1 on (docs/spikes/remote/auth-shards-r8.md, "The N > 1 adapter").
//
// Today (`MECHANISM = "testShards"`, c6d not merged): nothing public enables N Auth shards, so the bench shim passes
// the internal `testShards` flag (`packages/auth/src/shards/flag.ts`) into `emberAuthLazy`'s settings, from the build's
// esbuild `define` (`__EMBER_R8__`), which the orchestrator sets with the shim's alias (`configureBuild`). The
// orchestrator draws K_place itself.
//
// After c6d (`MECHANISM = "ember.shards"`): the app enables N > 1 the way an operator does (D-101): `ember.shards: N`
// and `ember.locationHint` in auth.config.ts (`authConfigEmber`), `ember deploy --place-key-out <file>` (the CLI's
// `deploy()` with `placeKeyOut`, `deployExtras`), which draws K_place, uploads it as the `EMBER_AUTH_PLACE_KEY`
// secret and writes it to the file; the orchestrator reads it back for the load generator (`placeKeyAfterDeploy`).
// The shim then passes the settings through untouched and keeps only its bench routes (and the dry run's probe).
//
// What changes at the switch is listed in the plan, "The N > 1 adapter"; nothing outside this file reads MECHANISM.
// The define and the alias are build options of this process only: no package `src` changes.
// The flag's module is internal (no package entry point): reached by path, as every bench and test does. It imports
// only `routing.ts`, so the shim stays as light as the lazy entry.
import { withTestShards } from "../../../../packages/auth/src/shards/flag.ts";

/** Flip to "ember.shards" in the PR that follows c6d's merge (the plan's switch checklist). */
export const MECHANISM: "testShards" | "ember.shards" = "testShards";

/** What the build tells the shim (esbuild `define`, JSON). `probe`: the local dry run's counting probe. */
export interface R8Define {
  shards: number;
  placeKey?: string;
  locationHint?: string;
  probe?: boolean;
}
declare const __EMBER_R8__: R8Define | undefined;
const defined = (): R8Define | undefined => (typeof __EMBER_R8__ === "undefined" ? undefined : __EMBER_R8__);

// ------------------------------------------------------------------ the Worker side (bundled into the app)

/**
 * The lazy entry's settings with N > 1 turned on, and what the shim's bench routes need. testShards: the flag, as
 * `docs/spikes/local-bench/auth-shards-worker.ts` passes it. ember.shards: unchanged (the config carries N).
 */
export function shardSettings<T extends object>(settings: T): { settings: T; n: number; placeKey?: string; locationHint?: string; probe: boolean } {
  const d = defined();
  const probe = d?.probe === true;
  if (MECHANISM === "ember.shards" || !d) return { settings, n: d?.shards ?? 1, ...(d?.locationHint ? { locationHint: d.locationHint } : {}), probe };
  if (d.shards === 1) return { settings, n: 1, probe };
  return {
    settings: withTestShards(settings, { shards: d.shards, placeKey: d.placeKey!, ...(d.locationHint ? { locationHint: d.locationHint } : {}) }),
    n: d.shards,
    placeKey: d.placeKey!,
    ...(d.locationHint ? { locationHint: d.locationHint } : {}),
    probe,
  };
}

/** N and K_place for the bench routes. ember.shards: K_place is the `EMBER_AUTH_PLACE_KEY` secret the deploy wrote. */
export function benchLayout(env: Record<string, unknown>, s: { n: number; placeKey?: string }): { n: number; placeKey?: string } {
  if (MECHANISM === "ember.shards" && s.n > 1) {
    const k = env.EMBER_AUTH_PLACE_KEY;
    if (typeof k !== "string" || !k) throw new Error("r8: EMBER_AUTH_PLACE_KEY is not set on this Worker");
    return { n: s.n, placeKey: k };
  }
  return s;
}

// ------------------------------------------------------------------ the orchestrator side (scripts/auth-r8.ts)

/**
 * The bundle's options for this process: the shim in place of the package's lazy entry, and the define. testShards:
 * N, K_place and the hint ride in the define. ember.shards: only N (the shim's bench routes read it) and `probe`.
 */
export function configureBuild(buildOptions: Record<string, unknown>, o: { shim: string; n: number; placeKey?: string; locationHint?: string; probe?: boolean }): void {
  const d: R8Define =
    MECHANISM === "testShards"
      ? { shards: o.n, ...(o.n > 1 ? { placeKey: o.placeKey!, ...(o.locationHint ? { locationHint: o.locationHint } : {}) } : {}), ...(o.probe ? { probe: true } : {}) }
      : { shards: o.n, ...(o.locationHint ? { locationHint: o.locationHint } : {}), ...(o.probe ? { probe: true } : {}) };
  buildOptions.alias = { "@freecorps/ember-auth/lazy": o.shim };
  buildOptions.define = { ...((buildOptions.define as Record<string, string>) ?? {}), __EMBER_R8__: JSON.stringify(d) };
}

/** The `ember: { … }` entries the bench's auth.config.ts adds for N (testShards: none, the flag carries them). */
export function authConfigEmber(o: { n: number; locationHint?: string }): string {
  if (MECHANISM === "testShards" || o.n === 1) return "";
  return `shards: ${o.n}, ${o.locationHint ? `locationHint: ${JSON.stringify(o.locationHint)}, ` : ""}`;
}

/** Extra `deploy()` options (ember.shards: `placeKeyOut`, c6d's `--place-key-out`). */
export function deployExtras(o: { n: number; placeKeyOut: string }): Record<string, unknown> {
  return MECHANISM === "ember.shards" && o.n > 1 ? { placeKeyOut: o.placeKeyOut } : {};
}

/**
 * K_place for the orchestrator and the load generator. testShards: the one drawn for the build. ember.shards: the file
 * the deploy wrote (`readFile`, so this module needs no `node:fs`).
 */
export function placeKeyAfterDeploy(o: { n: number; drawn: string; placeKeyOut: string; readFile: (p: string) => string }): string | undefined {
  if (o.n === 1) return undefined;
  if (MECHANISM === "testShards") return o.drawn;
  const k = o.readFile(o.placeKeyOut).trim();
  if (!/^[0-9a-f]{64}$/i.test(k) && !/^[A-Za-z0-9_-]{43}=?$/.test(k)) throw new Error("r8: the deploy's place-key file holds no 32-byte key");
  return k;
}
