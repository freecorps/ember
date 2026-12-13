// `ember deploy` and Auth shards (#217 c6d, docs/design/auth-sharding.md §11.1, §14): `ember.shards` is sticky. A new
// environment starts at any N; on an existing one a change of N or of `ember.locationHint` is refused, in either
// direction and with no data (1 → N is #332). The Worker carries its record as the var `EMBER_AUTH_SHARDS` ("<n>" or
// "<n>@<hint>", only at N > 1) next to the `EMBER_AUTH_PLACE_KEY` secret, which the first N > 1 deploy generates and
// never rotates. The key is written once to `--place-key-out` (0600, never over a file) or printed once on a terminal;
// it is never logged, and no error names it.
import { randomBytes } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";
import type { CfClient } from "./cf.ts";

export const PLACE_KEY_SECRET = "EMBER_AUTH_PLACE_KEY";
export const AUTH_SHARDS_VAR = "EMBER_AUTH_SHARDS";

/** The record of `want` (absent: N = 1). */
const recordOf = (want: { n: number; locationHint?: string } | undefined) => (want ? `${want.n}${want.locationHint ? `@${want.locationHint}` : ""}` : "1");
const named = (r: string) => (r === "1" ? "ember.shards 1" : `ember.shards ${r.replace("@", " with ember.locationHint ")}`);

/** Each active version's `EMBER_AUTH_SHARDS` (null: the version has none). */
export async function liveAuthShards(client: CfClient, worker: string, versionIds: string[]): Promise<Array<string | null>> {
  return Promise.all(
    versionIds.map(async (id) => {
      const v = await client.call<{ resources?: { bindings?: Array<{ name?: string; text?: string }> } }>("GET", `/workers/scripts/${worker}/versions/${id}`);
      const b = v?.resources?.bindings;
      if (!Array.isArray(b)) throw new Error(`version ${id} of ${worker}: no bindings in the answer`);
      return b.find((x) => x.name === AUTH_SHARDS_VAR)?.text ?? null;
    }),
  );
}

export interface AuthShardsDecision {
  /** The var this deploy sends (N > 1 only). */
  vars: Record<string, string>;
  /** A place key generated now (the first N > 1 deploy), to upload, write or print once. */
  placeKey?: string;
}

/**
 * What the deploy does about Auth shards, decided before anything is created or uploaded; throws a refusal. `live`:
 * the active versions' records, read only at N > 1 on an existing Worker (N = 1 reads none: the key's presence says).
 */
export async function decideAuthShards(o: {
  want: { n: number; locationHint?: string } | undefined;
  exists: boolean;
  secrets: string[];
  live: () => Promise<Array<string | null>>;
  gradual: boolean;
  placeKeyOut?: string;
  interactive: boolean;
  env: string;
}): Promise<AuthShardsDecision> {
  const want = recordOf(o.want);
  const hasKey = o.secrets.includes(PLACE_KEY_SECRET);
  const refuse = (why: string) => new Error(`auth: ${why}; nothing was uploaded`);
  if (o.exists && (o.want || hasKey)) {
    const live = o.want ? await o.live() : [null];
    for (const r of live) {
      const was = r ?? (hasKey ? "unknown (N > 1, with no EMBER_AUTH_SHARDS record)" : "1");
      if (was !== want) throw refuse(`ember.shards cannot change on an existing environment (${named(was)} deployed, ${named(want)} asked): moving an environment from 1 to N Auth shards is #332, and no other change is supported (docs/design/auth-sharding.md §11.4)`);
    }
    if (!hasKey) throw refuse(`${o.env} runs ${named(want)} but has no ${PLACE_KEY_SECRET}: set the one it was deployed with again (\`ember auth shards restore-place-key --env ${o.env}\`); a new key would misplace every user`);
  }
  if (!o.want) return { vars: {} };
  const vars = { [AUTH_SHARDS_VAR]: want };
  if (hasKey) return { vars };
  if (o.gradual) throw refuse(`a --gradual deploy cannot turn ${named(want)} on: deploy it at 100% (a first deploy is never split)`);
  if (o.placeKeyOut !== undefined && existsSync(o.placeKeyOut)) throw refuse(`--place-key-out ${o.placeKeyOut} exists (a deploy never writes over a file; one that failed before its upload leaves its file: delete it if no deploy used it)`);
  if (o.placeKeyOut === undefined && !o.interactive) throw refuse(`the first deploy at ${named(want)} generates ${PLACE_KEY_SECRET}, which only it shows: pass --place-key-out <file> (not on a terminal)`);
  return { vars, placeKey: randomBytes(32).toString("hex") };
}

/** Writes or prints the generated key once, before its upload: `--place-key-out` (mode 0600, never over a file), else the terminal. */
export function handOverPlaceKey(key: string, o: { placeKeyOut?: string; print: (line: string) => void; log: (line: string) => void }): void {
  if (o.placeKeyOut !== undefined) {
    writeFileSync(o.placeKeyOut, `${key}\n`, { mode: 0o600, flag: "wx" });
    o.log(`  auth: ${PLACE_KEY_SECRET} generated and written to ${o.placeKeyOut} (keep it: it is never rotated, and \`ember auth shards restore-place-key\` needs it if the secret is lost)`);
    return;
  }
  o.print(`${PLACE_KEY_SECRET} (shown once; keep it: it is never rotated, and \`ember auth shards restore-place-key\` needs it if the secret is lost): ${key}`);
}
