// `ember deploy` and Auth shards (#217 c6d, docs/design/auth-sharding.md §11.1, §14): `ember.shards` is sticky. A new
// environment starts at any N; on an existing one a change of N or of `ember.locationHint` is refused, in either
// direction and with no data (1 → N is #332). The Worker carries its record as the var `EMBER_AUTH_SHARDS` ("<n>" or
// "<n>@<hint>", only at N > 1; the Auth DOs refuse to serve without it, B-1 on #420) next to the `EMBER_AUTH_PLACE_KEY`
// secret, which the first N > 1 deploy generates and never rotates. The key is written once to `--place-key-out` (0600,
// created before anything else, never over a file) or printed once on a terminal; it is never logged, and no error
// names it. A version without the var but with the key (deployed without `ember deploy`) is settled by the Auth shards'
// boot records, read through the admin status.
import { randomBytes } from "node:crypto";
import { closeSync, openSync, writeSync } from "node:fs";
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
  /** `--place-key-out`, created (empty, 0600) when the key was decided; `handOverPlaceKey` writes it. */
  placeKeyFd?: number;
}

/** What the deploy reads of the Auth shards' boot records (`ember auth shards status`'s answer). */
export interface ShardRecords {
  shards: Array<{ shard: number; bootShards?: number; placeKeyFp?: string }>;
  missingShards?: Array<{ shard: number; error: string; bootShards?: number; placeKeyFp?: string }>;
}

/** The N every boot record names, or why the records do not settle it (m-1 on #420). */
function recordedN(s: ShardRecords): number | string {
  const all = [...s.shards, ...(s.missingShards ?? [])];
  const silent = (s.missingShards ?? []).filter((m) => !m.error.startsWith("AuthShardsChanged: "));
  if (silent.length) return `Auth shard ${silent.map((m) => `${m.shard} did not answer (${m.error})`).join("; shard ")}`;
  const ns = [...new Set(all.flatMap((l) => (l.bootShards === undefined ? [] : [l.bootShards])))];
  const fps = new Set(all.flatMap((l) => (l.placeKeyFp === undefined ? [] : [l.placeKeyFp])));
  if (ns.length !== 1) return ns.length ? `the boot records name ${ns.join(" and ")} Auth shards` : "no Auth shard has a boot record";
  if (fps.size !== 1) return "the boot records name different place keys";
  return ns[0]!;
}

/**
 * What the deploy does about Auth shards, decided before anything is created or uploaded; throws a refusal. `live`:
 * the active versions' records, read only on an existing Worker at N > 1 or with the key (N = 1 without it reads none).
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
  /** The Auth shards' boot records (with an admin token), read only for a version without the var. */
  records?: () => Promise<ShardRecords>;
}): Promise<AuthShardsDecision> {
  const want = recordOf(o.want);
  const hasKey = o.secrets.includes(PLACE_KEY_SECRET);
  const refuse = (why: string) => new Error(`auth: ${why}; nothing was uploaded`);
  if (o.exists && (o.want || hasKey)) {
    const live = await o.live();
    let recovered: string | undefined;
    const fromRecords = async () => {
      if (!o.records) throw refuse(`${o.env}'s active version has ${PLACE_KEY_SECRET} but no ${AUTH_SHARDS_VAR} (deployed without \`ember deploy\`): with an admin token (EMBER_ADMIN_TOKEN or --admin-token) the deploy reads ember.shards from the Auth shards' boot records and writes it back`);
      const n = recordedN(await o.records());
      if (typeof n === "string") throw refuse(`${o.env}'s active version has ${PLACE_KEY_SECRET} but no ${AUTH_SHARDS_VAR}, and the Auth shards' boot records do not settle ember.shards (${n})`);
      // The hint is no part of a boot record: N settles it, and the hint asked is written (c6d-7).
      return n === o.want?.n ? want : String(n);
    };
    for (const r of live) {
      const was = r ?? (hasKey ? (recovered ??= await fromRecords()) : "1");
      if (was !== want) throw refuse(`ember.shards cannot change on an existing environment (${named(was)} deployed, ${named(want)} asked): moving an environment from 1 to N Auth shards is #332, and no other change is supported (docs/design/auth-sharding.md §11.4)`);
    }
    if (!hasKey) throw refuse(`${o.env} runs ${named(want)} but has no ${PLACE_KEY_SECRET}: set the one it was deployed with again (\`ember auth shards restore-place-key --env ${o.env}\`); a new key would misplace every user`);
  }
  if (!o.want) return { vars: {} };
  const vars = { [AUTH_SHARDS_VAR]: want };
  if (hasKey) return { vars };
  if (o.gradual) throw refuse(`a --gradual deploy cannot turn ${named(want)} on: deploy it at 100% (a first deploy is never split)`);
  if (o.placeKeyOut === undefined && !o.interactive) throw refuse(`the first deploy at ${named(want)} generates ${PLACE_KEY_SECRET}, which only it shows: pass --place-key-out <file> (not on a terminal)`);
  // Created now, before anything is created or uploaded (m-3 on #420): a path that cannot be written refuses here.
  let placeKeyFd: number | undefined;
  if (o.placeKeyOut !== undefined) {
    try {
      placeKeyFd = openSync(o.placeKeyOut, "wx", 0o600);
    } catch (e) {
      const code = (e as { code?: string }).code;
      throw refuse(code === "EEXIST" ? `--place-key-out ${o.placeKeyOut} exists (a deploy never writes over a file; one that failed before its upload leaves its file, empty: delete it if no deploy used it)` : `--place-key-out ${o.placeKeyOut} cannot be created (${code ?? "error"})`);
    }
  }
  return { vars, placeKey: randomBytes(32).toString("hex"), ...(placeKeyFd === undefined ? {} : { placeKeyFd }) };
}

/** Writes or prints the generated key once, before its upload: `--place-key-out` (the file the decision created), else the terminal. */
export function handOverPlaceKey(key: string, o: { placeKeyOut?: string; placeKeyFd?: number; print: (line: string) => void; log: (line: string) => void }): void {
  if (o.placeKeyOut !== undefined && o.placeKeyFd !== undefined) {
    writeSync(o.placeKeyFd, `${key}\n`);
    closeSync(o.placeKeyFd);
    o.log(`  auth: ${PLACE_KEY_SECRET} generated and written to ${o.placeKeyOut} (keep it: it is never rotated, and \`ember auth shards restore-place-key\` needs it if the secret is lost)`);
    return;
  }
  o.print(`${PLACE_KEY_SECRET} (shown once; keep it: it is never rotated, and \`ember auth shards restore-place-key\` needs it if the secret is lost): ${key}`);
}
