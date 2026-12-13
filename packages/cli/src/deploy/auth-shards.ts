// `ember deploy` and Auth shards (#217 c6d, docs/design/auth-sharding.md §11.1, §14): `ember.shards` is sticky. A new
// environment starts at any N; on an existing one a change of N or of `ember.locationHint` is refused, in either
// direction and with no data (1 → N is #332). The Worker carries its record as the var `EMBER_AUTH_SHARDS` ("<n>" or
// "<n>@<hint>", only at N > 1; the Auth DOs refuse to serve without it, B-1 on #420) next to the `EMBER_AUTH_PLACE_KEY`
// secret, which the first N > 1 deploy generates and never rotates. The key is written once to `--place-key-out` (0600,
// created before anything else, never over a file) or printed once on a terminal; it is never logged, and no error
// names it. A version without the var but with the key (deployed without `ember deploy`, or a var that is not a record)
// is settled by the Auth shards' boot records (N and hint), read through the admin status of this environment.
import { randomBytes } from "node:crypto";
import { closeSync, fstatSync, lstatSync, openSync, unlinkSync, writeSync } from "node:fs";
import { LOCATION_HINTS } from "@freecorps/ember-server";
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
  /** `--place-key-out`, created (empty, 0600) when the key was decided; `handOverPlaceKey` writes it, else `releasePlaceKeyOut` removes it. */
  placeKeyFile?: PlaceKeyFile;
}

/** The file this run created (`fd` -1 once closed), and its identity, to remove it only if it is still that empty file. */
export interface PlaceKeyFile {
  path: string;
  fd: number;
  dev: number;
  ino: number;
}

/**
 * A record `ember deploy` writes (`"<n>"` or `"<n>@<hint>"`, the hint one of `LOCATION_HINTS`, the list
 * `ember.locationHint` is checked against: a test holds `defineAuth`'s equal to it); any other value is no record (n-B1,
 * M-C1 on #420).
 */
function isShardsRecord(raw: string): boolean {
  const m = /^[1-9][0-9]*(?:@(.+))?$/.exec(raw);
  return m !== null && (m[1] === undefined || (LOCATION_HINTS as readonly string[]).includes(m[1]));
}

/** What the deploy reads of the Auth shards' boot records (`ember auth shards status`'s answer). */
export interface ShardRecords {
  shards: Array<{ shard: number; bootShards?: number; bootHint?: string; placeKeyFp?: string }>;
  missingShards?: Array<{ shard: number; error: string; bootShards?: number; bootHint?: string; placeKeyFp?: string }>;
}

/** The record (N and hint) every boot record names, or why the records do not settle it (m-1, B-B1 on #420). */
function recorded(s: ShardRecords): { record: string } | { why: string } {
  const all = [...s.shards, ...(s.missingShards ?? [])];
  const silent = (s.missingShards ?? []).filter((m) => !m.error.startsWith("AuthShardsChanged: "));
  if (silent.length) return { why: `Auth shard ${silent.map((m) => `${m.shard} did not answer (${m.error})`).join("; shard ")}` };
  const rs = [...new Set(all.flatMap((l) => (l.bootShards === undefined ? [] : [recordOf({ n: l.bootShards, ...(l.bootHint ? { locationHint: l.bootHint } : {}) })])))];
  const fps = new Set(all.flatMap((l) => (l.placeKeyFp === undefined ? [] : [l.placeKeyFp])));
  if (rs.length !== 1) return { why: rs.length ? `the boot records name ${rs.map(named).join(" and ")}` : "no Auth shard has a boot record" };
  if (fps.size !== 1) return { why: "the boot records name different place keys" };
  return { record: rs[0]! };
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
      const unsettled = (why: string) => refuse(`${o.env}'s active version has ${PLACE_KEY_SECRET} but no ${AUTH_SHARDS_VAR}, and the Auth shards' boot records do not settle ember.shards (${why})`);
      const read = await o.records().catch((e: unknown) => Promise.reject(unsettled(`they could not be read: ${(e as Error).message}`)));
      const r = recorded(read);
      if ("why" in r) throw unsettled(r.why);
      return r.record;
    };
    for (const raw of live) {
      const r = raw !== null && isShardsRecord(raw) ? raw : null;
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
  let placeKeyFile: PlaceKeyFile | undefined;
  if (o.placeKeyOut !== undefined) {
    try {
      const fd = openSync(o.placeKeyOut, "wx", 0o600);
      const st = fstatSync(fd);
      placeKeyFile = { path: o.placeKeyOut, fd, dev: st.dev, ino: st.ino };
    } catch (e) {
      const code = (e as { code?: string }).code;
      throw refuse(code === "EEXIST" ? `--place-key-out ${o.placeKeyOut} exists (a deploy never writes over a file, and one that fails before writing the key removes the empty file it created: keep a file holding a key if that deploy's upload completed (\`ember auth shards status\` shows its fingerprint), and delete an empty one no deploy used)` : `--place-key-out ${o.placeKeyOut} cannot be created (${code ?? "error"})`);
    }
  }
  return { vars, placeKey: randomBytes(32).toString("hex"), ...(placeKeyFile === undefined ? {} : { placeKeyFile }) };
}

/**
 * A deploy that ends before `handOverPlaceKey` (a refusal or a throw after the decision, Mira on #420): closes the file
 * and removes it while it is still the empty file this run created (same device and inode), so the next deploy may use
 * the path. Never throws.
 */
export function releasePlaceKeyOut(f: PlaceKeyFile | undefined): void {
  if (!f || f.fd < 0) return;
  try {
    closeSync(f.fd);
    f.fd = -1;
    const st = lstatSync(f.path);
    if (st.dev === f.dev && st.ino === f.ino && st.size === 0) unlinkSync(f.path);
  } catch {
    // Already gone, or replaced: left as it is.
  }
}

/** Writes or prints the generated key once, before its upload: `--place-key-out` (the file the decision created), else the terminal. */
export function handOverPlaceKey(key: string, o: { placeKeyFile?: PlaceKeyFile; print: (line: string) => void; log: (line: string) => void }): void {
  const f = o.placeKeyFile;
  if (f) {
    const fd = f.fd;
    f.fd = -1;
    try {
      writeSync(fd, `${key}\n`);
    } finally {
      closeSync(fd);
    }
    o.log(`  auth: ${PLACE_KEY_SECRET} generated and written to ${f.path} (keep it: it is never rotated, and \`ember auth shards restore-place-key\` needs it if the secret is lost)`);
    return;
  }
  o.print(`${PLACE_KEY_SECRET} (shown once; keep it: it is never rotated, and \`ember auth shards restore-place-key\` needs it if the secret is lost): ${key}`);
}
