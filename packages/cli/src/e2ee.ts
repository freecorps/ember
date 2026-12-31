// `ember e2ee migrate|status|pause|resume|cancel`: the encryption data migrations of `@freecorps/ember-e2ee`
// (docs/design/e2ee.md §7.2, PR 7; contracts.md "E2EE: migrations") across shards, the patterns of
// `ember migrations run|status|cancel` (migrations.ts): every call goes through the admin function runner
// (`POST /api/_ember/run`, EMBER_ADMIN_TOKEN, tagged JSON) to the app's `E2eeMigrations.functions()` module.
//
// - `--direction encrypt` of a table whose `wkms` list an `hpke-*` mode runs on the SERVER (zero-access: the
//   scope's public key only): the CLI starts the job on each shard and, with --wait, polls it.
// - every other direction (and `encrypt` with --key-file: a `scope-aes-gcm` table) runs HERE, on the operator's
//   machine, with the keys of --key-file: `runClientMigration` of `@freecorps/ember-e2ee/migrations` (loaded from the
//   project, it is the app's dependency, not the CLI's), shard after shard, acting `--as` the chain admin whose
//   Master Identity Key the file holds (it signs the `legacy_import`s and the rekeyed grants).
//
// The key file (JSON, mode 0600, keep it offline; it is every key the run needs, nothing is sent to the server):
//   { "version": 1, "orgId": "acme", "chainGen": 1, "userId": "ana",
//     "scopes": [{ "scope": "org:acme", "epoch": 1, "kem": "x25519", "secret": "<base64url, 32 bytes>" }, ...],
//     "signer": { "suite": "classic" | "pq-hybrid", "secretKey": "<base64url>" },
//     "pin": <pinToJSON(...) of the org chain> }
// The org chain the run acts on is verified against that pin (or --pin-file), or with Key Transparency against
// --witness; a chain the server serves with neither is refused (it would pick the members the grants go to).
// Neither says the view is current: a server can serve exactly the pinned prefix, and stop mapping links into its
// KT log at the same point (the witness then covers everything served). So rekey, upgrade-pq and decrypt need
// --min-head <chainGen>:<seq> in every mode, the head the operator knows (e.g. after the remove_member +
// rotate_org_epoch they must honor); with --witness the run also waits until the witness covers every link served.
// The user chains have the same gap: a server can withhold a revoke_device from both the user KT log and the links
// it serves, so a revoked device's grants are dropped with --revoke (user:<id> or their gids), not left to the check.
// A device-signed grant is kept only when its grantor's user chain verifies with Key Transparency (--witness, and
// the app's `userKtProof`); otherwise the run stops on it (or drops it: --drop-unreachable-grants <table>).

import { readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createInterface } from "node:readline/promises";
import { e2eeClientManifest } from "@freecorps/ember-server";
import { decodeJson, encodeJson } from "@freecorps/ember-values";
import type { EmberManifest } from "./codegen/index.ts";
import type { Project } from "./config.ts";
import { CatalogLossyError, directoryShards, LOSSES_FEATURE } from "./deploy/preflight.ts";
import { LossError, scrubRefusals, type LossFacts, type OccupancyFinding } from "./directory-losses.ts";
import { KINDS_ALL_FEATURE, runtimeFeatures } from "./catalog.ts";
import { manifestOf, pool } from "./migrations.ts";
import { apiUrl, checkCredentialUrl } from "./secure-url.ts";
import { directFetch } from "./direct-fetch.ts";

/** The deadline of one `deleteFile` request (the runner's own wait is bounded by `CLEANUP_TIMEOUT_MS`, the same). */
const CLEANUP_DEADLINE_MS = 15_000;

export const E2EE_DIRECTIONS = ["encrypt", "decrypt", "rekey", "upgrade-pq", "reshape-fields", "reseal-scope"] as const;
export type E2eeDirection = (typeof E2EE_DIRECTIONS)[number];

/** A job as the app's `status` / `list` give it (`E2eeMigrationStatus` of @freecorps/ember-e2ee/migrations). */
export type E2eeJob = {
  name: string;
  direction: E2eeDirection;
  table: string;
  side: "server" | "client";
  state: "running" | "paused" | "canceled" | "done" | "failed";
  run: number;
  cursor: string | null;
  batchSize: number;
  processed: number;
  changed: number;
  conflicts: number;
  batches: number;
  /** Bodies of `v.blob()` fields that no document used any more once the job wrote others, and those another document held then. */
  bodiesReplaced?: number;
  bodiesHeld?: number;
  /** Files that the job replaced and deleted; those whose bytes another file has still, and some of their ids. */
  filesReplaced?: number;
  filesHeld?: number;
  heldFiles?: string[];
  finishedAt?: number;
  lastError?: string;
};

/**
 * When the old bodies of a job that is done are really gone (docs/design/blob-fields.md §10.8.2), as ISO dates; all of them null when
 * the shard did not say it (`unknown`: why). `deletedFrom`: the shard's grace after the last one was replaced, or after its last restore.
 * `restorableUntil`: a point-in-time restore of the shard can bring them back until then. `urlsUntil`: a URL signed before works at
 * most until then. A restore of the shard moves the first two.
 */
export type E2eeOldBodies = { replaced: number; held: number; deletedFrom: string | null; restorableUntil: string | null; urlsUntil: string | null; unknown?: string };

export type E2eeShardOutcome = { shard: string; job: E2eeJob | null; error?: string; oldBodies?: E2eeOldBodies };

export interface E2eeCliOptions {
  url: string;
  adminToken: string;
  project: Project;
  fetch?: typeof fetch;
  shard?: string;
  /** `--unlisted`: it exists, whatever the runtime's catalog says. (The shards of `all` do: the registry lists them.) */
  unlisted?: boolean;
  all?: boolean;
  kind?: string;
  /** The ember/ module exporting `E2eeMigrations.functions()` (default: the only one in the manifest). */
  module?: string;
  concurrency?: number;
  json?: boolean;
  catalog?: () => Promise<string[]>;
  log?: (line: string) => void;
  /** The user the calls act as (`as`): the chain admin of the key file. */
  as?: string;
}

export interface E2eeMigrateOptions extends E2eeCliOptions {
  table: string;
  direction: E2eeDirection;
  batchSize?: number;
  restart?: boolean;
  wait?: boolean;
  waitTimeoutMs?: number;
  pollMs?: number;
  /** Client-side runs: the key file (see the module comment). */
  keyFile?: string;
  /**
   * Client-side runs: the Key Transparency witness (`httpWitness`): the org chain is verified with it
   * (`verifyOrgWithKt`) and each `legacy_import` waits for it; or `noKt` (an install without a KT log: refused by the
   * runner when the org has one).
   */
  witness?: string;
  noKt?: boolean;
  /** Client-side runs: the org chain's pin (`pinToJSON`, a JSON file) when the key file carries none. */
  pinFile?: string;
  /**
   * Client-side runs: the operator confirmed this signed policy change (`<chainGen>:<seq>:<hash base64url>`, as the
   * run prints it): the pinned policy otherwise stays in force (e.g. a `decrypt` after a `set_policy`).
   */
  acceptPolicyChange?: string;
  /** Client-side `decrypt`: the app's policy module of the table (`e2eeClient({ moduleOf })`), default the table name. */
  policyModule?: string;
  /** `rekey`: every document, also those already under the current epoch (retroactive revocation, blind indexes). */
  allDocuments?: boolean;
  /**
   * Client-side runs: the org head the operator knows the chain reached (`<chainGen>:<seq>`): a verified view short of
   * it is refused. Required for rekey / upgrade-pq / decrypt, with or without --witness.
   */
  minHead?: string;
  /** Client-side runs: grants the operator revoked (gid, or target `user:<id>` / `scope:<scope>:<epoch>`): always dropped. */
  revoke?: string[];
  /**
   * Client-side runs: drop the grants the run cannot carry over (an unreachable recipient, a device grant whose
   * grantor chain cannot be verified) instead of stopping. The typed confirmation: the table name.
   */
  dropUnreachableGrants?: string;
  /**
   * Client-side re-seals (rekey, upgrade-pq, reshape-fields, reseal-scope): grants to drop by gid (the signed body's),
   * without `--all-documents`: the surgical way out when one grant stops the run (#203, N3).
   */
  dropGrant?: string[];
  /**
   * `encrypt`: once the job is done on a shard, purge the table's plaintext history from the app's audit log
   * (`E2eeMigrations({ audit })`, `purgeAudit`): `redact` its encrypted fields, blind indexes and envelopes, or
   * `delete` its rows, in each shard, then the R2 archives once. The server side needs `--wait`.
   */
  purgeAudit?: "redact" | "delete";
  /**
   * The bucketed catalog's facts the archive scrub refuses on (#218 slice 5a′, catalog §4.4 layer 1: `scrubFacts`): any
   * recorded loss, a pending one, a registry quarantine, an `unchecked` name, and (slice 6b′) the occupancy
   * cross-check's finding. Absent: no registry for the target (the scrub, which needs `--all` and so `--env`, always
   * has it).
   */
  directoryFacts?: () => Promise<{ layout: "global" | "buckets"; losses: LossFacts; quarantined: number; occupancy?: OccupancyFinding }>;
  /** `--accept-directory-loss`: scrub the archives despite those refusals (the operator accepts that a lost shard keeps plaintext in its own audit log; an audit component that marks the table holds it back from R2, #261). */
  acceptDirectoryLoss?: boolean;
  /** Client-side runs of a `scope: "user"` table: the document field holding its user (`user:<doc[field]>`). */
  userField?: string;
  /** Client-side throttling: documents transformed at once, pause between batches (ms). */
  clientConcurrency?: number;
  delayMs?: number;
  /** The typed confirmation, given (`--yes`). Without it, a terminal asks for the table name. */
  yes?: boolean;
  confirm?: (question: string) => Promise<string>;
  /** Injected for tests: the e2ee package (default: imported from the project's dependencies). */
  e2ee?: E2eeModules;
}

/** The parts of `@freecorps/ember-e2ee` the client side uses (structural: loaded at run time from the project). */
export type E2eeModules = {
  runClientMigration(o: Record<string, unknown>): Promise<E2eeJob>;
  E2eeKeyring: new () => { addScope(ref: { orgId: string; chainGen: number; scope: string; epoch: number }, secret: Uint8Array, kem: string): void; clear(): void };
  collectSigchainPages(chain: "org" | "user", fetchPage: (fromSeq: number) => Promise<unknown>): Promise<{ links: unknown[] } | null>;
  verifyOrgSigchain(links: unknown[], o: Record<string, unknown>): unknown;
  pinFromJSON(x: unknown): unknown;
  verifyOrgWithKt?(links: unknown[], o: Record<string, unknown>, kt: Record<string, unknown>): Promise<unknown>;
  verifyUserWithKt?(links: unknown[], o: Record<string, unknown>, kt: Record<string, unknown>): Promise<{ state: unknown; pendingLinks: number; ktStatus: string }>;
  httpWitness?(url: string): unknown;
};

/**
 * `@freecorps/ember-e2ee` as the APP installs it (the CLI does not depend on it): its entry points resolved from the
 * project's own `node_modules` (an `npx` / global CLI resolves bare imports from itself), through the package's
 * `exports`; else (a monorepo where the CLI and the app share them) the CLI's own resolution.
 */
async function loadE2ee(projectDir: string): Promise<E2eeModules> {
  const entries = ["@freecorps/ember-e2ee/migrations", "@freecorps/ember-e2ee/keys", "@freecorps/ember-e2ee/sigchain", "@freecorps/ember-e2ee/kt"];
  const load = async (specs: string[]) => {
    const [m, k, s, kt] = (await Promise.all(specs.map((e) => import(e)))) as Array<Record<string, unknown>>;
    return { ...m, ...k, ...s, ...kt } as unknown as E2eeModules;
  };
  try {
    const req = createRequire(join(projectDir, "package.json"));
    return await load(entries.map((e) => pathToFileURL(req.resolve(e)).href));
  } catch {
    try {
      return await load(entries);
    } catch {
      throw new Error("ember e2ee migrate (client side) needs @freecorps/ember-e2ee installed in the project (npm i @freecorps/ember-e2ee)");
    }
  }
}

/** The app module that exports `E2eeMigrations.functions()`: `--module`, else the only one with its functions. */
export function e2eeModule(manifest: EmberManifest, module?: string): string {
  const has = (m: string, fn: string) => manifest.functions.some((f) => !f.component && f.name === `${m}:${fn}`);
  const marks = ["start", "step", "commit", "batch", "apply", "applyOne"];
  if (module) {
    if (!marks.every((fn) => has(module, fn))) throw new Error(`ember/${module}.ts does not export E2eeMigrations.functions() (start, step, commit, batch, apply, applyOne): run \`ember codegen\``);
    return module;
  }
  const mods = [...new Set(manifest.functions.filter((f) => !f.component && f.name.endsWith(":applyOne")).map((f) => f.name.slice(0, -":applyOne".length)))].filter((m) => marks.every((fn) => has(m, fn)));
  if (mods.length === 1) return mods[0]!;
  if (!mods.length) throw new Error("No E2eeMigrations module: export `new E2eeMigrations(components.e2ee, { module: \"e2eeMigrate\", ... }).functions()` from ember/e2eeMigrate.ts and run `ember codegen`");
  throw new Error(`More than one E2eeMigrations module (${mods.join(", ")}): pass --module <name>`);
}

/** Tagged-JSON admin call (bytes and int64 survive, unlike `ember run`'s plain JSON). */
export async function adminCall<T>(o: Pick<E2eeCliOptions, "url" | "adminToken" | "fetch" | "as" | "all" | "unlisted">, fn: string, args: Record<string, unknown>, shard: string, signal?: AbortSignal): Promise<T> {
  const res = await directFetch(o.fetch)(apiUrl(checkCredentialUrl(o.url), "/api/_ember/run", o.unlisted || o.all), {
    method: "POST",
    headers: { authorization: `Bearer ${o.adminToken}`, "content-type": "application/json" },
    body: encodeJson({ fn, args, shard, ...(o.as ? { as: { subject: o.as } } : {}) }),
    // Also bounds the body read (`res.text()` below): an aborted fetch fails its stream.
    ...(signal ? { signal } : {}),
  });
  const text = await res.text();
  let body: { ok?: boolean; value?: unknown; error?: { code: string; message: string; data?: unknown } };
  try {
    body = decodeJson(text) as typeof body;
  } catch {
    throw new Error(`HTTP ${res.status}: ${text.slice(0, 200)}`);
  }
  if (res.status === 403 || res.status === 401) throw new Error(`the admin endpoint refused the token (${body.error?.message ?? res.status}): set EMBER_ADMIN_TOKEN (or pass --admin-token)`);
  if (!res.ok || body.ok === false) throw Object.assign(new Error(`${body.error?.code ?? res.status}: ${body.error?.message ?? text.slice(0, 200)}`), body.error ?? {});
  return body.value as T;
}

async function shardsOf(o: E2eeCliOptions): Promise<string[]> {
  if (o.all && o.shard) throw new Error("pass --shard <kind:key> or --all, not both");
  if (o.kind && !o.all) throw new Error("--kind needs --all");
  if (!o.all) return [o.shard ?? "global:main"];
  if (!o.catalog) throw new Error("--all needs the account registry (the shard catalog); pass --shard for one shard");
  const all = await o.catalog();
  const shards = o.kind ? all.filter((s) => s.startsWith(`${o.kind}:`)) : all;
  if (!shards.length) throw new Error(`the registry catalog lists no ${o.kind ? `${o.kind}: ` : ""}shards for this environment`);
  return shards;
}

const DAY_MS = 24 * 3_600_000;
/** How long a shard can be restored to a point in time (the runtime's `PITR_RETENTION_MS`). */
const RESTORE_MS = 30 * DAY_MS;
/** The longest a file's URL can be signed for. */
const URL_MS = 7 * DAY_MS;

/** What `GET /api/_ember/blobs` says that the dates need. */
type BlobDates = { tables: { table: string; goneBodies: number; goneAt: number | null; goneHere: boolean }[]; atLeast: boolean; graceMs: number; restoredAt: number | null };

/** The dates of `E2eeOldBodies` from what the shard says. `finishedAt`: when the job ended. */
export function oldBodyDates(table: string, finishedAt: number, b: BlobDates): Pick<E2eeOldBodies, "deletedFrom" | "restorableUntil" | "urlsUntil"> {
  const t = b.tables.find((x) => x.table === table);
  // The last body that the job replaced went before its end; what a later edit replaces is not the job's.
  const gone = Math.min(finishedAt, (!b.atLeast && t?.goneAt) || Infinity);
  const deleted = Math.max(gone, b.restoredAt ?? 0) + b.graceMs;
  // A body whose bytes stay in the shard is in its history until it is deleted; the others left it when they were copied to R2.
  // (When not every row was read, one of the first may be there.)
  const here = t?.goneHere || b.atLeast;
  const iso = (ms: number) => new Date(ms).toISOString();
  return { deletedFrom: iso(deleted), restorableUntil: iso(here ? deleted + RESTORE_MS : Math.max(deleted, gone + RESTORE_MS)), urlsUntil: iso(gone + URL_MS) };
}

/** `outs` with the dates of the old bodies, asked of each shard whose job is done and replaced some. */
async function withOldBodies(o: E2eeCliOptions, outs: E2eeShardOutcome[]): Promise<E2eeShardOutcome[]> {
  return pool(outs, o.concurrency ?? 8, async (x) => {
    const { job } = x;
    const [replaced, held] = [job?.bodiesReplaced ?? 0, job?.bodiesHeld ?? 0];
    if (x.error || job?.state !== "done" || !(replaced + held)) return x;
    try {
      const url = apiUrl(checkCredentialUrl(o.url), "/api/_ember/blobs", o.unlisted || o.all);
      url.searchParams.set("shard", x.shard);
      const res = await directFetch(o.fetch)(url.href, { headers: { authorization: `Bearer ${o.adminToken}` }, signal: AbortSignal.timeout(30_000) });
      const b = (await res.json().catch(() => null)) as (BlobDates & { error?: { message?: string } }) | null;
      if (!res.ok || !Array.isArray(b?.tables)) throw new Error(b?.error?.message ?? `HTTP ${res.status}`);
      if (typeof b.graceMs !== "number") throw new Error("the deployed runtime does not say them: deploy again");
      // (Some of them, or all, may be deleted by now: a job's number is also that of the jobs before it.)
      const there = b.atLeast ? replaced : Math.min(replaced, b.tables.find((t) => t.table === job.table)?.goneBodies ?? 0);
      return { ...x, oldBodies: { replaced: there, held, ...oldBodyDates(job.table, job.finishedAt ?? Date.now(), b) } };
    } catch (e) {
      return { ...x, oldBodies: { replaced, held, deletedFrom: null, restorableUntil: null, urlsUntil: null, unknown: (e as Error).message } };
    }
  });
}

/** (A day later than the moment itself: what the line says of a day is true for all of it.) */
const day = (iso: string) => new Date(Date.parse(iso) + DAY_MS - 1).toISOString().slice(0, 10);

/** What the command says of them below the shard's line. */
function oldBodyLines(x: E2eeShardOutcome): string[] {
  const { oldBodies: b, job } = x;
  if (!b || !job) return [];
  const n = (k: number) => k.toLocaleString("en-US");
  const what = job.direction === "encrypt" ? "clear bodies" : "old bodies";
  const held = b.held ? [`${n(b.held)} more were still in another document when they were replaced: they stay until that one is migrated as well, or deleted.`] : [];
  if (!b.replaced) return held;
  if (!b.deletedFrom || !b.restorableUntil || !b.urlsUntil)
    return [`${n(b.replaced)} ${what} are no longer used, but they may not be gone yet: it is not known until when they stay (${b.unknown}).`, ...held];
  return [
    `${n(b.replaced)} ${what} are no longer used. They are deleted from ${day(b.deletedFrom)} on, and can come back in a point-in-time restore until ${day(b.restorableUntil)}.`,
    "Later if this shard is restored before then.",
    `A URL signed before now works until it ends, ${day(b.urlsUntil)} at the latest.`,
    ...held,
  ];
}

/** What the command says of the files that a job replaced. */
export function oldFileLines(job: E2eeJob | null): string[] {
  if (!job?.filesReplaced && !job?.filesHeld) return [];
  const n = (k: number) => k.toLocaleString("en-US");
  const [replaced, held] = [job.filesReplaced ?? 0, job.filesHeld ?? 0];
  const what = job.direction === "encrypt" ? "clear files" : "old files";
  const ids = job.heldFiles ?? [];
  return [
    ...(replaced ? [`${n(replaced)} ${what} were replaced${job.state === "done" ? (held ? "" : ", and their bytes are deleted from the storage") : ": the job is done once their bytes are deleted from the storage"}.`] : []),
    ...(held ? [`${n(held)} of the ${what} are still in the storage, as another file, or another document, has the same bytes: they stay until that one is deleted, or migrated as well (${ids.join(", ")}${ids.length < held ? ", ..." : ""}).`] : []),
  ];
}

const line = (x: E2eeShardOutcome, width: number) => {
  if (x.error) return `  ${x.shard.padEnd(width)}  FAILED: ${x.error}`;
  const j = x.job;
  if (!j) return `  ${x.shard.padEnd(width)}  never ran here`;
  return `  ${x.shard.padEnd(width)}  ${j.table} ${j.direction} (${j.side})  ${j.state.padEnd(8)}  read ${j.processed}, written ${j.changed}, CAS retries ${j.conflicts}, batches ${j.batches}${j.lastError ? `  ${j.state === "running" ? "note" : "error"}: ${j.lastError}` : ""}`;
};

function print(o: E2eeCliOptions, outs: E2eeShardOutcome[]) {
  const log = o.log ?? ((l: string) => console.log(l));
  if (o.json) return log(JSON.stringify(outs, null, 2));
  const width = Math.max(1, ...outs.map((x) => x.shard.length));
  for (const x of outs) for (const l of [line(x, width), ...[...oldBodyLines(x), ...oldFileLines(x.job)].map((t) => `      ${t}`)]) log(l);
}

/** The table as the codegen manifest knows it (`.e2ee()` with its accepted modes). */
function e2eeTable(manifest: EmberManifest, table: string): { mode: string; wkms: string[] } {
  const t = (manifest.schema.tables as Record<string, { e2ee?: { mode: string; wkms: string[] } }>)[table];
  if (!t) throw new Error(`No table "${table}" in the schema (run \`ember codegen\`)`);
  if (!t.e2ee) throw new Error(`Table "${table}" has no .e2ee()`);
  return t.e2ee;
}

/** Which side runs `direction` for `table`: the server only for `encrypt` into an `hpke-*` mode, without a key file. */
export function e2eeSide(t: { wkms: string[] }, direction: E2eeDirection, keyFile?: string): "server" | "client" {
  if (direction === "encrypt" && !keyFile && t.wkms.some((w) => w.startsWith("hpke-"))) return "server";
  return "client";
}

type KeyFile = { version: 1; orgId: string; chainGen: number; userId: string; scopes: Array<{ scope: string; epoch: number; kem: string; secret: string; chainGen?: number }>; signer: { suite: string; secretKey: string }; pin?: unknown };

const fromB64url = (s: string): Uint8Array => new Uint8Array(Buffer.from(s.replace(/-/g, "+").replace(/_/g, "/"), "base64"));

/**
 * Refuses a key file other users can read (POSIX: any group or other permission bit): it holds every scope secret
 * and the admin's signing key. Windows has no such mode bits: not checked there.
 */
export function checkKeyFileMode(path: string, platform: NodeJS.Platform = process.platform): void {
  if (platform === "win32") return;
  let mode: number;
  try {
    mode = statSync(path).mode;
  } catch {
    throw new Error(`--key-file ${path}: not a readable file`);
  }
  if (mode & 0o077) throw new Error(`--key-file ${path} is readable by other users (mode ${(mode & 0o777).toString(8).padStart(4, "0")}): it holds every scope secret and the admin's signing key; chmod 600 ${path}`);
}

/** Reads and checks the key file (shape only: the keys prove themselves against the verified chain). */
export function readKeyFile(path: string): KeyFile {
  checkKeyFileMode(path);
  let k: KeyFile;
  try {
    k = JSON.parse(readFileSync(path, "utf8")) as KeyFile;
  } catch {
    throw new Error(`--key-file ${path}: not a readable JSON file`);
  }
  const str = (x: unknown) => typeof x === "string" && x.length > 0;
  if (k?.version !== 1 || !str(k.orgId) || !str(k.userId) || !Number.isSafeInteger(k.chainGen) || k.chainGen < 1) throw new Error(`--key-file ${path}: expected { version: 1, orgId, chainGen, userId, scopes, signer }`);
  if (
    !Array.isArray(k.scopes) ||
    !k.scopes.length ||
    !k.scopes.every((s) => str(s?.scope) && Number.isSafeInteger(s.epoch) && (s.kem === "x25519" || s.kem === "x-wing") && fromB64url(String(s.secret)).length === 32 && (s.chainGen === undefined || (Number.isSafeInteger(s.chainGen) && s.chainGen >= 1 && s.chainGen <= k.chainGen)))
  )
    throw new Error(`--key-file ${path}: scopes must be [{ scope, epoch, kem: "x25519" | "x-wing", secret: <32 bytes base64url>, chainGen?: <an older generation, for documents sealed before a reset> }]`);
  if (!k.signer || (k.signer.suite !== "classic" && k.signer.suite !== "pq-hybrid") || !str(k.signer.secretKey)) throw new Error(`--key-file ${path}: signer must be { suite: "classic" | "pq-hybrid", secretKey }`);
  return k;
}

async function confirmed(o: E2eeMigrateOptions): Promise<void> {
  if (o.yes) return;
  const ask =
    o.confirm ??
    (process.stdin.isTTY
      ? async (q: string) => {
          const rl = createInterface({ input: process.stdin, output: process.stdout });
          try {
            return await rl.question(q);
          } finally {
            rl.close();
          }
        }
      : null);
  if (!ask) throw new Error(`--direction ${o.direction} rewrites every document of ${o.table} with the keys of --key-file: confirm with --yes (no terminal to ask)`);
  const typed = await ask(`--direction ${o.direction} rewrites every document of ${o.table} on the chosen shards. Type the table name to go on: `);
  if (typed.trim() !== o.table) throw new Error("not confirmed: nothing was changed");
}

/** `ember e2ee migrate --table T --direction D`: starts the server-side job, or runs the client side here. */
export async function e2eeMigrate(o: E2eeMigrateOptions): Promise<E2eeShardOutcome[]> {
  const log = o.log ?? ((l: string) => console.log(l));
  if (!(E2EE_DIRECTIONS as readonly string[]).includes(o.direction)) throw new Error(`--direction must be one of ${E2EE_DIRECTIONS.join(", ")}`);
  if (o.batchSize !== undefined && (!Number.isInteger(o.batchSize) || o.batchSize < 1 || o.batchSize > 256)) throw new Error("--batch-size must be an integer 1–256");
  if (o.waitTimeoutMs !== undefined && (!Number.isFinite(o.waitTimeoutMs) || o.waitTimeoutMs <= 0)) throw new Error("--wait-timeout must be a positive number of seconds");
  const manifest = manifestOf(o.project);
  const mod = e2eeModule(manifest, o.module);
  const t = e2eeTable(manifest, o.table);
  if (o.direction === "decrypt" && t.mode === "required") throw new Error(`--direction decrypt: ${o.table} is .e2ee({ mode: "required" }): deploy it as "optional" first (--allow-e2ee-downgrade)`);
  // Before the server / client split: an invalid flag never starts a job.
  if (o.allDocuments && o.direction !== "rekey") throw new Error("--all-documents is for --direction rekey");
  const minHead = o.minHead !== undefined ? parseMinHead(o.minHead) : undefined;
  if (o.dropUnreachableGrants !== undefined && o.dropUnreachableGrants !== o.table) throw new Error(`--drop-unreachable-grants takes the table name as its confirmation (--drop-unreachable-grants ${o.table}): those grants' recipients lose access to the items (re-share)`);
  // Each operand (repeated, or comma-separated): every selector non-empty, so `--revoke=,` never reads as "none".
  const revoke = o.revoke?.flatMap((r) => (typeof r === "string" ? r.split(",") : [""]).map((x) => x.trim()));
  if (revoke?.some((r) => !r.length) || (o.revoke && !revoke?.length)) throw new Error("--revoke takes a grant id or a target (user:<id>, scope:<scope>:<epoch>), comma-separated, none empty");
  // A revocation acts on every document: only a forced rekey re-seals each one (a new DEK everywhere).
  if (revoke?.length && (o.direction !== "rekey" || !o.allDocuments)) throw new Error("--revoke needs --direction rekey --all-documents: every document is re-sealed with a new DEK, so the revoked grants unwrap nothing current (without it, a document already at the current epoch would keep them)");
  const dropGrant = o.dropGrant?.flatMap((r) => (typeof r === "string" ? r.split(",") : [""]).map((x) => x.trim()));
  if (dropGrant?.some((r) => !r.length) || (o.dropGrant && !dropGrant?.length)) throw new Error("--drop-grant takes grant ids, comma-separated, none empty");
  if (dropGrant?.length && !["rekey", "upgrade-pq", "reshape-fields", "reseal-scope"].includes(o.direction)) throw new Error("--drop-grant is for a client-side re-seal (rekey, upgrade-pq, reshape-fields, reseal-scope): the documents it re-seals get a new DEK without those grants");
  if (o.purgeAudit !== undefined) {
    if (o.purgeAudit !== "redact" && o.purgeAudit !== "delete") throw new Error("--purge-audit must be redact or delete");
    if (o.direction !== "encrypt") throw new Error("--purge-audit is for --direction encrypt: once the table is encrypted, its plaintext history leaves the audit log");
    if (!manifest.functions.some((f) => !f.component && f.name === `${mod}:purgeAudit`)) throw new Error(`--purge-audit: ${mod} exports no purgeAudit (give E2eeMigrations the app's audit log: new E2eeMigrations(..., { audit: components.audit.lib }), and export purgeAudit from functions())`);
  }
  if (o.keyFile !== undefined && (typeof o.keyFile !== "string" || !o.keyFile.trim())) throw new Error("--key-file needs a path (omit the flag to run encrypt on the server)");
  const side = e2eeSide(t, o.direction, o.keyFile);
  if (dropGrant?.length && side !== "client") throw new Error("--drop-grant is for a client-side run (--key-file)");
  if (o.purgeAudit !== undefined && side === "server" && !o.wait) throw new Error("--purge-audit on the server side needs --wait: the audit log is purged once the job is done");
  if (o.direction === "encrypt" && side === "client" && !t.wkms.includes("scope-aes-gcm"))
    throw new Error(t.wkms.some((w) => w.startsWith("hpke-")) ? `${o.table} accepts no scope-aes-gcm: encrypt it on the server (without --key-file)` : `${o.table} accepts neither scope-aes-gcm nor an hpke-* mode: add one to .e2ee({ wkms }) first`);
  const shards = await shardsOf(o);
  const fn = (name: string) => `${mod}:${name}`;
  const hasFn = (name: string) => manifest.functions.some((f) => !f.component && f.name === fn(name));
  const clientManifest = e2eeClientManifest(manifest.schema.tables as never, []);
  // (Before anything runs: a job would stop at its first document with a body.)
  if (side === "client" && clientManifest.tables[o.table]?.bodies && !hasFn("readBody")) throw new Error(`${o.table} has an encrypted v.blob(), and ${mod} does not export readBody: add it to what ember/${mod}.ts exports from functions(), then deploy`);
  const args = { table: o.table, direction: o.direction, ...(o.batchSize !== undefined ? { batchSize: o.batchSize } : {}), ...(o.restart ? { restart: true } : {}) };

  if (side === "server") {
    if (!o.json) log(`encrypt ${o.table} on the server (zero-access: the scope's public key), ${shards.length} shard(s)`);
    let outs = await pool(shards, o.concurrency ?? 8, async (shard): Promise<E2eeShardOutcome> => {
      try {
        return { shard, job: await adminCall<E2eeJob>(o, fn("start"), { ...args, side: "server" }, shard) };
      } catch (e) {
        return { shard, job: null, error: (e as Error).message };
      }
    });
    if (o.wait) outs = await waitFor(o, mod, outs);
    if (o.purgeAudit) await purgeAuditOf(o, mod, outs, log);
    outs = await withOldBodies(o, outs);
    print(o, outs);
    return outs;
  }

  // The client side: keys from the key file, the run here.
  if (!o.keyFile) throw new Error(`--direction ${o.direction} of ${o.table} runs here with the keys: pass --key-file <file> (see \`ember e2ee --help\`)`);
  if (!o.witness && !o.noKt) throw new Error("the client side publishes signed legacy_import events and waits for the Key Transparency witness to cover them: pass --witness <url>, or --no-kt for an install without a KT log (refused when the org has one)");
  if (o.witness && o.noKt) throw new Error("pass --witness <url> or --no-kt, not both");
  const schemaTable = (manifest.schema.tables as Record<string, { e2ee?: { scope?: unknown; blindIndexes?: Record<string, { field: string; normalize?: string }> } }>)[o.table]!;
  if (schemaTable.e2ee?.scope === "user" && !o.userField) throw new Error(`${o.table} is .e2ee({ scope: "user" }): pass --user-field <field>, the document field holding its user (each document is sealed under user:<doc[field]>)`);
  const keys = readKeyFile(o.keyFile);
  const as = o.as ?? keys.userId;
  if (as !== keys.userId) throw new Error(`--as ${as}: the key file's signer is ${keys.userId}'s`);
  const pinJson = keys.pin ?? (o.pinFile ? readPinFile(o.pinFile) : undefined);
  // Fail closed: with neither a pin nor a witness, the chain would be whatever the server serves (TOFU).
  if (pinJson === undefined && !o.witness) throw new Error("the org chain needs a trust anchor: a pin (\"pin\" in the key file, or --pin-file <file>) or a Key Transparency witness (--witness <url>)");
  // A pin says the chain is the org's, not that it is current: a server can serve exactly the pinned prefix (before a
  // remove_member / rotate_org_epoch, or a set_policy that encrypts the table again). A witness does not either: the
  // server can stop mapping links into its log at that same prefix, and the witness then covers all it was served.
  if (!minHead && (o.direction === "rekey" || o.direction === "upgrade-pq" || o.direction === "decrypt"))
    throw new Error(`--direction ${o.direction} acts on whatever prefix of the org chain the server serves (and maps into its Key Transparency log): pass --min-head <chainGen>:<seq>, the org head you know it reached (e.g. after the removal and rotation it must honor), also with --witness`);
  if (o.dropUnreachableGrants !== undefined && !o.witness)
    (o.json ? (l: string) => console.error(l) : log)(`warning: --drop-unreachable-grants without --witness drops EVERY grant a device signed (no user chain can be verified with Key Transparency): their recipients lose access (re-share)`);
  await confirmed(o);
  const e2ee = o.e2ee ?? (await loadE2ee(o.project.dir));
  if (o.witness && (!e2ee.httpWitness || !e2ee.verifyOrgWithKt)) throw new Error("--witness: the installed @freecorps/ember-e2ee does not export httpWitness / verifyOrgWithKt (upgrade it)");
  // The directory: `sharded` when the app declares the `e2ee_dir` shard kind (a user's chain lives in e2ee_dir:<userId>).
  const sharded = Object.hasOwn((manifest.schema.shards ?? {}) as Record<string, unknown>, "e2ee_dir");
  const keyring = new e2ee.E2eeKeyring();
  const secrets: Uint8Array[] = [];
  const signer = { suite: keys.signer.suite, secretKey: fromB64url(keys.signer.secretKey) };
  let outs: E2eeShardOutcome[] = [];
  try {
    for (const s of keys.scopes) {
      const secret = fromB64url(s.secret);
      secrets.push(secret);
      keyring.addScope({ orgId: keys.orgId, chainGen: s.chainGen ?? keys.chainGen, scope: s.scope, epoch: s.epoch }, secret, s.kem);
    }
    const pin = pinJson !== undefined ? e2ee.pinFromJSON(pinJson) : undefined;
    const witness = o.witness ? e2ee.httpWitness!(o.witness) : undefined;
    const userScope = o.userField ? (doc: Readonly<Record<string, unknown>>) => `user:${String(doc[o.userField!] ?? "")}` : undefined;
    const blindIndexes = schemaTable.e2ee?.blindIndexes;
    const accept = o.acceptPolicyChange ? parsePolicyAcceptance(o.acceptPolicyChange) : undefined;
    for (const shard of shards) {
      const call = <T>(name: string, a: Record<string, unknown>) => adminCall<T>({ ...o, as }, name, a, shard);
      // A file cleanup (`deleteFile`, best effort) gets a deadline: the runner stops waiting for it after its own
      // bound, and a request that never settles must not keep the CLI alive either.
      const action = <T>(name: string, a: Record<string, unknown>) => adminCall<T>({ ...o, as }, name, a, shard, name === fn("deleteFile") ? AbortSignal.timeout(CLEANUP_DEADLINE_MS) : undefined);
      const transport = { query: call, mutation: call, action };
      try {
        const links = async () => (await e2ee.collectSigchainPages("org", (fromSeq) => call(fn("orgLinks"), { fromSeq })))?.links ?? [];
        const opts = { orgId: keys.orgId, ...(pin ? { pin } : {}), ...(accept ? { acceptPolicyChange: accept } : {}) };
        // With a witness, every decision is taken on the witness-verified head, in `strict` mode (an unreachable witness
        // fails the run: never `unverified-offline` on an older head the server chose); the runner refuses a result
        // that is neither pinned nor witness-verified.
        const verified = witness
          ? async () => {
              const all = await links();
              const v = (await e2ee.verifyOrgWithKt!(all, opts, { bundle: await call(fn("ktProof"), {}), logId: `org:${keys.orgId}`, witness, verificationMode: "strict" })) as { state: { legacyImports?: unknown[] } };
              // The witnessed state stops at the witnessed head; the `legacy_import`s served beyond it (verified
              // against the pin, or the first contact the witness vouched for) only ever make content "legacy".
              const served = e2ee.verifyOrgSigchain(all, opts) as { state?: { legacyImports?: Array<{ seq: number }> } };
              const seen = new Set((v.state.legacyImports as Array<{ seq: number }> | undefined)?.map((i) => i.seq));
              const extra = (served.state?.legacyImports ?? []).filter((i) => !seen.has(i.seq));
              return extra.length ? { ...v, state: { ...v.state, legacyImports: [...(v.state.legacyImports ?? []), ...extra] } } : v;
            }
          : async () => e2ee.verifyOrgSigchain(await links(), opts);
        let told = false;
        const verify = async () => {
          const v = (await verified()) as { status?: string; policyChange?: { chainGen: number; seq: number; hash: Uint8Array; weakening?: boolean } };
          // A signed weakening policy change waits for the operator (the pinned policy stays in force until then).
          if (v.status === "policyChanged" && v.policyChange && !told && !o.json) {
            told = true;
            const c = v.policyChange;
            log(`  ${shard}: the org signed a policy change (link ${c.chainGen}:${c.seq}) the pin does not accept yet; check it, then pass --accept-policy-change ${c.chainGen}:${c.seq}:${Buffer.from(c.hash).toString("base64url")}`);
          }
          return v;
        };
        if (!o.json) log(`${o.direction} ${o.table} here (keys of ${o.keyFile}) on ${shard}`);
        const job = await e2ee.runClientMigration({
          transport,
          module: mod,
          manifest: clientManifest,
          table: o.table,
          direction: o.direction,
          shard,
          keyring,
          org: await verify(),
          refreshOrg: verify,
          ...(o.batchSize !== undefined ? { batchSize: o.batchSize } : {}),
          ...(o.restart ? { restart: true } : {}),
          ...(o.clientConcurrency !== undefined ? { concurrency: o.clientConcurrency } : {}),
          ...(o.delayMs !== undefined ? { delayMs: o.delayMs } : {}),
          ...(userScope ? { userScope } : {}),
          ...(blindIndexes ? { blindIndexes } : {}),
          ...(o.policyModule ? { policyModule: o.policyModule } : {}),
          ...(o.allDocuments ? { all: true } : {}),
          ...(minHead ? { minHead } : {}),
          grants: {
            grantor: { userId: keys.userId, signer },
            ...(revoke?.length ? { revoke } : {}),
            ...(dropGrant?.length ? { drop: dropGrant } : {}),
            ...(o.dropUnreachableGrants !== undefined ? { dropUnreachable: true } : {}),
            // A device-signed grant is checked against its grantor's user chain, verified with Key Transparency
            // against the witness (`verifyGrant` then binds it to the Master Identity Key the verified org chain
            // signed): the server's copy alone could stop before a `revoke_device`. Without a witness (or without the
            // directory's log) there is no hook: the runner stops on such a grant (or drops it, opted in).
            ...(witness && e2ee.verifyUserWithKt && hasFn("userKtProof")
              ? {
                  grantorChain: async (userId: string) => {
                    const dirShard = sharded ? `e2ee_dir:${userId}` : shard;
                    const logShard = sharded ? `e2ee_dir:${userId}` : "global:main";
                    const at = <T>(where: string, name: string, a: Record<string, unknown>) => adminCall<T>({ ...o, as }, name, a, where);
                    const got = await e2ee.collectSigchainPages("user", (fromSeq) => at(dirShard, fn("userLinks"), { userId, fromSeq }));
                    const bundle = await at<unknown>(logShard, fn("userKtProof"), { userId });
                    if (!got || bundle === null || bundle === undefined) return null;
                    const v = await e2ee.verifyUserWithKt!(got.links, { userId, verificationMode: "strict" }, { bundle, logId: sharded ? `users:${userId}` : "users", witness, verificationMode: "strict" });
                    // Links the witness does not cover yet may hold a `revoke_device`: never acted on.
                    if (v.ktStatus !== "verified" || v.pendingLinks !== 0) throw new Error(`${userId}'s user chain has links the Key Transparency witness does not cover yet (a device grant of theirs cannot be checked): run again once the log has mapped them`);
                    return v.state;
                  },
                }
              : {}),
          },
          legacy: witness ? { signer, verifyKt: verify } : { signer, kt: false },
          onBatch: (s: E2eeJob & { written: number; retried: number; droppedGrants?: number; waits?: string }) =>
            !o.json && log(s.waits ? `  ${shard}: waiting: ${s.waits}` : `  ${shard}: batch ${s.batches}: ${s.written} written, ${s.retried} read again (${s.processed} read in all)${s.droppedGrants ? `, ${s.droppedGrants} grant(s) dropped (revoked, expired, a #k= link, or proving nothing: re-share)` : ""}`),
        });
        outs.push({ shard, job });
      } catch (e) {
        // The job's own reason when the run recorded one (e.g. the grant and document that stopped it).
        const job = await call<E2eeJob | null>(fn("status"), { table: o.table, direction: o.direction }).catch(() => null);
        const why = job?.state === "failed" && job.lastError ? ` (${job.lastError})` : "";
        // A forced job bound to a --revoke list, resumed without it (nothing ran): how to go on.
        const hint =
          (e as { data?: { reason?: unknown } }).data?.reason === "revoke"
            ? " (this --all-documents job runs with another --revoke list, or none was passed: pass the same list again to resume it, or --restart to start over with this one; a different list replaces the job's for the documents it has not reached yet, so pass both lists together to keep its revocations)"
            : "";
        outs.push({ shard, job: null, error: `${(e as Error).message}${why}${hint}` });
      }
    }
  } finally {
    // The secrets leave memory whatever happened (the keyring's copies, the decoded ones, the signing key).
    keyring.clear();
    for (const x of secrets) x.fill(0);
    signer.secretKey.fill(0);
  }
  if (o.purgeAudit) await purgeAuditOf({ ...o, as }, mod, outs, log);
  outs = await withOldBodies(o, outs);
  print(o, outs);
  return outs;
}

/**
 * `--purge-audit`: on every shard whose job is `done`, the table's history in the audit log (`purgeAudit` batches
 * until done), then the install's R2 archives once (from the first such shard). A shard that fails gets the error on
 * its outcome; a shard whose job is not done is left alone (named in its outcome); one with no job is left alone too,
 * not failed. The archives hold every shard's history under one prefix: they are scrubbed only by a run over every
 * shard of the registry (`--all` without `--kind` nor `--shard`) in which every shard's audit log was purged (#207),
 * and only when `global:main`'s own shard catalog (`GET /api/_ember/shards`) names no shard the run did not cover: a
 * shard the registry misses (its rows never checked nor purged) would otherwise lose, by table name, archived rows
 * it may later archive again in clear. A catalog that cannot be read skips the archives too (fail closed).
 */
async function purgeAuditOf(o: E2eeMigrateOptions, mod: string, outs: E2eeShardOutcome[], log: (l: string) => void): Promise<void> {
  const mode = o.purgeAudit!;
  const fn = `${mod}:purgeAudit`;
  const done = outs.filter((x) => x.job?.state === "done" && !x.error);
  // A shard whose job did not finish fails its outcome; a shard with no job (nothing ran there) is only named.
  for (const x of outs) {
    if (done.includes(x) || x.error) continue;
    if (x.job) x.error = `audit not purged: the job is ${x.job.state} (run again once it is done)`;
    else if (!o.json) log(`  ${x.shard}: no job, audit log left alone`);
  }
  let unreconciled = 0;
  /** Whether the scrub marked the table (#261): an audit component from before the marks does not say so. */
  let marked = false;
  const loop = async (shard: string, archives: boolean) => {
    let cursor: string | null = null;
    let n = 0;
    let stalled = 0;
    do {
      const r: { done: boolean; cursor: string | null; processed?: number; rows?: number; unreconciled?: number; marked?: boolean } = await adminCall(o, fn, { table: o.table, mode, ...(archives ? { archives: true } : {}), cursor }, shard);
      n += (archives ? r.rows : r.processed) ?? 0;
      unreconciled += r.unreconciled ?? 0;
      marked ||= r.marked === true;
      // A page that is not done must say where to go on (as `Audit.purgeTable`): never read as a finished purge.
      if (!r.done && (typeof r.cursor !== "string" || !r.cursor)) throw new Error(`${archives ? "the archive scrub" : "the purge"} of ${o.table} is not done but returned no cursor: run again`);
      // Nor loop forever on a cursor that does not move (an archive's scrub lease held by another purge): a few tries.
      if (!r.done && r.cursor === cursor && ++stalled > 5) throw new Error(`${archives ? "the archive scrub" : "the purge"} of ${o.table} did not advance past ${JSON.stringify(cursor)} (another purge holds it?): run again`);
      if (r.cursor !== cursor) stalled = 0;
      cursor = r.done ? null : r.cursor;
    } while (cursor !== null);
    return n;
  };
  for (const x of done) {
    try {
      const n = await loop(x.shard, false);
      if (!o.json) log(`  ${x.shard}: audit log: ${n} row(s) of ${o.table} ${mode === "delete" ? "deleted" : "redacted where they held plaintext"}`);
    } catch (e) {
      x.error = `audit purge: ${(e as Error).message}`;
    }
  }
  if (outs.some((x) => x.error)) {
    if (!o.json) log("  audit archives (R2): skipped because one or more shards failed (re-run once every shard succeeds)");
    return;
  }
  const skip = (why: string) => {
    if (!o.json) log(`  audit archives (R2): not scrubbed: ${why}`);
  };
  /**
   * An install-wide run (`--all`, no filter) that cannot scrub the archives did not finish its purge (#207): its first
   * purged shard's outcome says so (in `--json` too), so the exit code is not 0 while archived plaintext remains.
   */
  const incomplete = (why: string) => {
    skip(why);
    const at = done[0] ?? outs[0];
    if (at && !at.error) at.error = `audit archives (R2) not scrubbed: ${why}`;
  };
  if (!o.all || o.kind || o.shard) return skip(`they hold every shard's history; run with --all (no --kind) once every shard's encrypt is done, or call ${fn} with { archives: true } once every shard is purged`);
  // A shard with no job was left alone: its audit log still holds the table's rows (in clear).
  const notPurged = outs.filter((x) => !done.includes(x)).map((x) => x.shard);
  if (notPurged.length) return incomplete(`${notPurged.join(", ")} not purged (no job); run again once every shard's encrypt is done`);
  let catalog: string[];
  const t = { url: o.url, adminToken: o.adminToken, ...(o.fetch ? { fetch: o.fetch } : {}) };
  let features: string[];
  try {
    features = await runtimeFeatures(t);
  } catch (e) {
    return incomplete(`the runtime's capabilities could not be read (${(e as Error).message}): the run cannot show it covered every shard`);
  }
  // The catalog read fails closed while a loss is unacknowledged (503 `directory_lossy`, §4.4). `--accept-directory-loss`
  // is the operator's explicit acceptance: under it alone the list is read with `lossy=ok` and the run says so loudly
  // (catalog "Slice 5a′ as built" 5a-10).
  let lossyList = false;
  const acceptLossy = o.acceptDirectoryLoss === true && features.includes(LOSSES_FEATURE);
  try {
    catalog = await directoryShards({ ...t, kindsAll: features.includes(KINDS_ALL_FEATURE), ...(acceptLossy ? { onLossy: () => (lossyList = true) } : {}) });
  } catch (e) {
    if (e instanceof CatalogLossyError) return incomplete("the bucketed shard catalog has an unacknowledged loss, so its list may miss shards: acknowledge it once recovered (`ember shards directory status`, then `ember shards directory ack-loss <L>`), or pass --accept-directory-loss to scrub against a list marked lossy");
    return incomplete(`global:main's shard catalog could not be read (${(e as Error).message}): the run cannot show it covered every shard`);
  }
  if (lossyList && !o.json) log("  WARNING: --accept-directory-loss: the shard catalog has an UNACKNOWLEDGED loss; the list was read with lossy=ok and may miss shards, which keep the table's plaintext in their own audit log");
  // The bucketed catalog's refusals (§4.4, I8): a loss, even acknowledged, may hide a shard whose archives would keep
  // the table's plaintext while the run reports them scrubbed.
  if (o.directoryFacts) {
    let refusals: string[];
    try {
      refusals = scrubRefusals({ ...(await o.directoryFacts()), catalog });
    } catch (e) {
      if (e instanceof LossError) return incomplete(e.message);
      return incomplete(`the shard directory's losses could not be read (${(e as Error).message}): the run cannot show it covered every shard`);
    }
    if (refusals.length && !o.acceptDirectoryLoss) return incomplete(`${refusals.join("; ")}. --accept-directory-loss scrubs anyway (a shard missing from the catalog keeps the table's plaintext in its own audit log)`);
    if (refusals.length && !o.json) log(`  warning: --accept-directory-loss: ${refusals.join("; ")}`);
  }
  const covered = new Set(outs.map((x) => x.shard));
  const missing = catalog.filter((x) => !covered.has(x));
  if (missing.length) return incomplete(`global:main's shard catalog lists ${missing.length} shard(s) the registry did not (${missing.slice(0, 5).join(", ")}${missing.length > 5 ? ", ..." : ""}): run again once the registry lists them`);
  const first = done.find((x) => !x.error);
  if (!first) return;
  try {
    const n = await loop(first.shard, true);
    if (!o.json) log(`  audit archives (R2): ${n} row(s) of ${o.table} ${mode === "delete" ? "deleted" : "redacted"}`);
    if (o.acceptDirectoryLoss && !marked) (o.json ? (l: string) => console.error(l) : log)("warning: --accept-directory-loss: the app's @freecorps/ember-audit is of a release that marks no table: a shard missing from the list still writes the table's plaintext to R2. Deploy this release, then run this again");
    else if (o.acceptDirectoryLoss && !o.json) log(`  a shard missing from the list keeps the rows of ${o.table} that hold plaintext in its own audit log, out of R2, until it is purged too`);
    // Scrubbed, but their batch rows (the dashboard's archive list) could not be found to update (#207).
    if (unreconciled) (o.json ? (l: string) => console.error(l) : log)(`warning: ${unreconciled} archive(s) from before this release name no shard and their batch is in none of the audit cron's shards (config.shardKinds): scrubbed, but their dashboard rows keep the old count`);
  } catch (e) {
    first.error = `audit archives: ${(e as Error).message}`;
  }
}

/** `--min-head <chainGen>:<seq>`: the org head the operator knows the chain reached. */
function parseMinHead(text: string): { chainGen: number; seq: number } {
  const m = /^([1-9]\d{0,14}):([1-9]\d{0,14})$/.exec(text.trim());
  if (!m) throw new Error("--min-head must be <chainGen>:<seq> (the org chain head you know it reached, e.g. 1:42)");
  return { chainGen: Number(m[1]), seq: Number(m[2]) };
}

/** `--accept-policy-change <chainGen>:<seq>:<hash base64url>`: the one signed policy link the operator confirmed. */
function parsePolicyAcceptance(text: string): { chainGen: number; seq: number; hash: Uint8Array } {
  const m = /^(\d{1,15}):(\d{1,15}):([A-Za-z0-9_-]{43})$/.exec(text.trim());
  if (!m) throw new Error("--accept-policy-change must be <chainGen>:<seq>:<hash> as the run printed it");
  const hash = fromB64url(m[3]!);
  if (hash.length !== 32) throw new Error("--accept-policy-change: the hash is 32 bytes (base64url)");
  return { chainGen: Number(m[1]), seq: Number(m[2]), hash };
}

/** A pin file (`pinToJSON` of the org chain, as JSON). */
function readPinFile(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new Error(`--pin-file ${path}: not a readable JSON file`);
  }
}

/**
 * Polls the running shards until none runs, within `--wait-timeout`: the deadline bounds the sleeps AND each status
 * request in flight (its fetch and body read are aborted, and a fetch that ignores the signal is raced). On the
 * deadline it stops polling and throws; the server jobs keep running (`ember e2ee status`).
 */
async function waitFor(o: E2eeMigrateOptions, mod: string, outs: E2eeShardOutcome[]): Promise<E2eeShardOutcome[]> {
  const deadline = Date.now() + (o.waitTimeoutMs ?? 30 * 60_000);
  let cur = outs;
  const timeout = (n: number) => new Error(`${n} shard(s) still running after the wait timeout (see \`ember e2ee status --table ${o.table} --direction ${o.direction}\`)`);
  for (;;) {
    const running = cur.filter((x) => !x.error && x.job?.state === "running");
    if (!running.length) return cur;
    if (Date.now() >= deadline) throw timeout(running.length);
    await new Promise((r) => setTimeout(r, Math.min(o.pollMs ?? 2000, Math.max(0, deadline - Date.now()))));
    const left = deadline - Date.now();
    if (left <= 0) throw timeout(running.length);
    const ctl = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<"expired">((r) => (timer = setTimeout(() => (ctl.abort(), r("expired")), left)));
    try {
      const polled = pool(running, o.concurrency ?? 8, async (x) => {
        try {
          return { shard: x.shard, job: await adminCall<E2eeJob | null>(o, `${mod}:status`, { table: o.table, direction: o.direction }, x.shard, ctl.signal) };
        } catch (e) {
          return { shard: x.shard, job: x.job, error: (e as Error).message };
        }
      });
      const got = await Promise.race([polled, expired]);
      if (got === "expired" || ctl.signal.aborted) throw timeout(running.length);
      const fresh = new Map(got.map((x) => [x.shard, x as E2eeShardOutcome]));
      cur = cur.map((x) => fresh.get(x.shard) ?? x);
    } finally {
      clearTimeout(timer);
    }
  }
}

/** `ember e2ee status [--table T --direction D]`: the job on each shard (every job of the shard without a name). */
export async function e2eeStatus(o: E2eeCliOptions & { table?: string; direction?: E2eeDirection }): Promise<E2eeShardOutcome[]> {
  const mod = e2eeModule(manifestOf(o.project), o.module);
  if (!!o.table !== !!o.direction) throw new Error("--table and --direction go together");
  const shards = await shardsOf(o);
  const jobs = (
    await pool(shards, o.concurrency ?? 8, async (shard): Promise<E2eeShardOutcome[]> => {
      try {
        if (o.table) return [{ shard, job: await adminCall<E2eeJob | null>(o, `${mod}:status`, { table: o.table, direction: o.direction }, shard) }];
        const jobs = await adminCall<E2eeJob[]>(o, `${mod}:list`, {}, shard);
        return jobs.length ? jobs.map((job) => ({ shard, job })) : [{ shard, job: null }];
      } catch (e) {
        return [{ shard, job: null, error: (e as Error).message }];
      }
    })
  ).flat();
  const outs = await withOldBodies(o, jobs);
  print(o, outs);
  return outs;
}

/** `ember e2ee pause|resume|cancel --table T --direction D`: the job's state on each shard (server-side jobs resume by themselves). */
export async function e2eeControl(o: E2eeCliOptions & { table: string; direction: E2eeDirection }, action: "pause" | "resume" | "cancel"): Promise<Array<{ shard: string; ok: boolean; error?: string }>> {
  const log = o.log ?? ((l: string) => console.log(l));
  const mod = e2eeModule(manifestOf(o.project), o.module);
  const shards = await shardsOf(o);
  const outs = await pool(shards, o.concurrency ?? 8, async (shard) => {
    try {
      const r = await adminCall<boolean | E2eeJob | null>(o, `${mod}:${action}`, { table: o.table, direction: o.direction }, shard);
      return { shard, ok: r === true || (typeof r === "object" && r !== null), job: typeof r === "object" ? r : null };
    } catch (e) {
      return { shard, ok: false, job: null, error: (e as Error).message };
    }
  });
  if (o.json) log(JSON.stringify(outs.map(({ shard, ok, error }) => ({ shard, ok, ...(error ? { error } : {}) })), null, 2));
  else
    for (const x of outs) {
      const what = x.error ? `FAILED: ${x.error}` : x.ok ? (action === "resume" ? (x.job?.side === "client" ? "resumed: run `ember e2ee migrate` again with --key-file to continue from the checkpoint" : "resumed") : `${action === "pause" ? "paused" : "canceled"}`) : `not ${action === "resume" ? "paused, failed or canceled" : "running"}`;
      log(`  ${x.shard}  ${what}`);
    }
  return outs.map(({ shard, ok, error }) => ({ shard, ok, ...(error ? { error } : {}) }));
}

/** Exit code: 1 on any error; `migrate` 1 on a failed / canceled job; `wait`/`status` 1 unless done everywhere. */
export function e2eeExitCode(outs: E2eeShardOutcome[], mode: "migrate" | "wait" | "status"): number {
  if (outs.some((x) => x.error)) return 1;
  if (mode === "migrate") return outs.some((x) => x.job && (x.job.state === "failed" || x.job.state === "canceled")) ? 1 : 0;
  return outs.every((x) => x.job?.state === "done") ? 0 : 1;
}
