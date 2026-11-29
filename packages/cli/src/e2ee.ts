// `ember e2ee migrate|status|pause|resume|cancel`: the encryption data migrations of `@freecorps/ember-e2ee`
// (docs/design/e2ee.md §7.2, PR 7; contracts.md "E2EE: migrações") across shards, the patterns of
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
// The key file (JSON, keep it offline; it is every key the run needs, nothing is sent to the server):
//   { "version": 1, "orgId": "acme", "chainGen": 1, "userId": "ana",
//     "scopes": [{ "scope": "org:acme", "epoch": 1, "kem": "x25519", "secret": "<base64url, 32 bytes>" }, ...],
//     "signer": { "suite": "classic" | "pq-hybrid", "secretKey": "<base64url>" },
//     "pin": <pinToJSON(...) of the org chain, optional> }

import { readFileSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { e2eeClientManifest } from "@freecorps/ember-server";
import { decodeJson, encodeJson } from "@freecorps/ember-values";
import type { EmberManifest } from "./codegen/index.ts";
import type { Project } from "./config.ts";
import { manifestOf, pool } from "./migrations.ts";
import { apiUrl, checkCredentialUrl } from "./secure-url.ts";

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
  lastError?: string;
};

export type E2eeShardOutcome = { shard: string; job: E2eeJob | null; error?: string };

export interface E2eeCliOptions {
  url: string;
  adminToken: string;
  project: Project;
  fetch?: typeof fetch;
  shard?: string;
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
  /** Client-side runs: a witness to wait on for each `legacy_import` (`httpWitness`), or `noKt` (no witness). */
  witness?: string;
  noKt?: boolean;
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
  E2eeKeyring: new () => { addScope(ref: { orgId: string; chainGen: number; scope: string; epoch: number }, secret: Uint8Array, kem: string): void };
  collectSigchainPages(chain: "org", fetchPage: (fromSeq: number) => Promise<unknown>): Promise<{ links: unknown[] } | null>;
  verifyOrgSigchain(links: unknown[], o: Record<string, unknown>): unknown;
  pinFromJSON(x: unknown): unknown;
  verifyOrgWithKt?(links: unknown[], o: Record<string, unknown>, kt: Record<string, unknown>): Promise<unknown>;
  httpWitness?(url: string): unknown;
};

async function loadE2ee(): Promise<E2eeModules> {
  // Variable specifiers: resolved at run time from the app's dependencies (the CLI does not depend on the e2ee package).
  const entries = ["@freecorps/ember-e2ee/migrations", "@freecorps/ember-e2ee/keys", "@freecorps/ember-e2ee/sigchain", "@freecorps/ember-e2ee/kt"];
  try {
    const [m, k, s, kt] = (await Promise.all(entries.map((e) => import(e)))) as Array<Record<string, unknown>>;
    return { ...m, ...k, ...s, ...kt } as unknown as E2eeModules;
  } catch {
    throw new Error("ember e2ee migrate (client side) needs @freecorps/ember-e2ee installed in the project (npm i @freecorps/ember-e2ee)");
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
export async function adminCall<T>(o: Pick<E2eeCliOptions, "url" | "adminToken" | "fetch" | "as">, fn: string, args: Record<string, unknown>, shard: string): Promise<T> {
  const res = await (o.fetch ?? fetch)(apiUrl(checkCredentialUrl(o.url), "/api/_ember/run"), {
    method: "POST",
    headers: { authorization: `Bearer ${o.adminToken}`, "content-type": "application/json" },
    body: encodeJson({ fn, args, shard, ...(o.as ? { as: { subject: o.as } } : {}) }),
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

const line = (x: E2eeShardOutcome, width: number) => {
  if (x.error) return `  ${x.shard.padEnd(width)}  FAILED: ${x.error}`;
  const j = x.job;
  if (!j) return `  ${x.shard.padEnd(width)}  never ran here`;
  return `  ${x.shard.padEnd(width)}  ${j.table} ${j.direction} (${j.side})  ${j.state.padEnd(8)}  read ${j.processed}, written ${j.changed}, CAS retries ${j.conflicts}, batches ${j.batches}${j.lastError ? `  error: ${j.lastError}` : ""}`;
};

function print(o: E2eeCliOptions, outs: E2eeShardOutcome[]) {
  const log = o.log ?? ((l: string) => console.log(l));
  if (o.json) return log(JSON.stringify(outs, null, 2));
  const width = Math.max(1, ...outs.map((x) => x.shard.length));
  for (const x of outs) log(line(x, width));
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

type KeyFile = { version: 1; orgId: string; chainGen: number; userId: string; scopes: Array<{ scope: string; epoch: number; kem: string; secret: string }>; signer: { suite: string; secretKey: string }; pin?: unknown };

const fromB64url = (s: string): Uint8Array => new Uint8Array(Buffer.from(s.replace(/-/g, "+").replace(/_/g, "/"), "base64"));

/** Reads and checks the key file (shape only: the keys prove themselves against the verified chain). */
export function readKeyFile(path: string): KeyFile {
  let k: KeyFile;
  try {
    k = JSON.parse(readFileSync(path, "utf8")) as KeyFile;
  } catch {
    throw new Error(`--key-file ${path}: not a readable JSON file`);
  }
  const str = (x: unknown) => typeof x === "string" && x.length > 0;
  if (k?.version !== 1 || !str(k.orgId) || !str(k.userId) || !Number.isSafeInteger(k.chainGen) || k.chainGen < 1) throw new Error(`--key-file ${path}: expected { version: 1, orgId, chainGen, userId, scopes, signer }`);
  if (!Array.isArray(k.scopes) || !k.scopes.length || !k.scopes.every((s) => str(s?.scope) && Number.isSafeInteger(s.epoch) && (s.kem === "x25519" || s.kem === "x-wing") && fromB64url(String(s.secret)).length === 32))
    throw new Error(`--key-file ${path}: scopes must be [{ scope, epoch, kem: "x25519" | "x-wing", secret: <32 bytes base64url> }]`);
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
  const side = e2eeSide(t, o.direction, o.keyFile);
  if (o.direction === "encrypt" && side === "client" && !t.wkms.includes("scope-aes-gcm")) throw new Error(`${o.table} accepts no scope-aes-gcm: encrypt it on the server (without --key-file)`);
  const shards = await shardsOf(o);
  const fn = (name: string) => `${mod}:${name}`;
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
    print(o, outs);
    return outs;
  }

  // The client side: keys from the key file, the run here.
  if (!o.keyFile) throw new Error(`--direction ${o.direction} of ${o.table} runs here with the keys: pass --key-file <file> (see \`ember e2ee --help\`)`);
  if (!o.witness && !o.noKt) throw new Error("the client side publishes signed legacy_import events and waits for the Key Transparency witness to cover them: pass --witness <url>, or --no-kt for an install without a witness");
  const keys = readKeyFile(o.keyFile);
  const as = o.as ?? keys.userId;
  if (as !== keys.userId) throw new Error(`--as ${as}: the key file's signer is ${keys.userId}'s`);
  await confirmed(o);
  const e2ee = o.e2ee ?? (await loadE2ee());
  const keyring = new e2ee.E2eeKeyring();
  for (const s of keys.scopes) keyring.addScope({ orgId: keys.orgId, chainGen: keys.chainGen, scope: s.scope, epoch: s.epoch }, fromB64url(s.secret), s.kem);
  const signer = { suite: keys.signer.suite, secretKey: fromB64url(keys.signer.secretKey) };
  const pin = keys.pin !== undefined ? e2ee.pinFromJSON(keys.pin) : undefined;
  const outs: E2eeShardOutcome[] = [];
  for (const shard of shards) {
    const call = <T>(name: string, a: Record<string, unknown>) => adminCall<T>({ ...o, as }, name, a, shard);
    const transport = { query: call, mutation: call, action: call };
    try {
      const links = async () => (await e2ee.collectSigchainPages("org", (fromSeq) => call(fn("orgLinks"), { fromSeq })))?.links ?? [];
      const verify = async () => e2ee.verifyOrgSigchain(await links(), { orgId: keys.orgId, ...(pin ? { pin } : {}) });
      const witness = o.witness && e2ee.httpWitness ? e2ee.httpWitness(o.witness) : undefined;
      const verifyKt = witness && e2ee.verifyOrgWithKt ? async () => e2ee.verifyOrgWithKt!(await links(), { orgId: keys.orgId, ...(pin ? { pin } : {}) }, { bundle: await call(fn("ktProof"), {}), logId: `org:${keys.orgId}`, witness, verificationMode: "tofu-alert" }) : undefined;
      if (!o.json) log(`${o.direction} ${o.table} here (keys of ${o.keyFile}) on ${shard}`);
      const job = await e2ee.runClientMigration({
        transport,
        module: mod,
        manifest: e2eeClientManifest(manifest.schema.tables as never, []),
        table: o.table,
        direction: o.direction,
        keyring,
        org: await verify(),
        refreshOrg: verify,
        ...(o.batchSize !== undefined ? { batchSize: o.batchSize } : {}),
        ...(o.restart ? { restart: true } : {}),
        ...(o.clientConcurrency !== undefined ? { concurrency: o.clientConcurrency } : {}),
        ...(o.delayMs !== undefined ? { delayMs: o.delayMs } : {}),
        grants: { grantor: { userId: keys.userId, signer } },
        legacy: verifyKt ? { signer, verifyKt } : { signer, kt: false },
        onBatch: (s: E2eeJob & { written: number; retried: number }) => !o.json && log(`  ${shard}: batch ${s.batches}: ${s.written} written, ${s.retried} read again (${s.processed} read in all)`),
      });
      outs.push({ shard, job });
    } catch (e) {
      outs.push({ shard, job: null, error: (e as Error).message });
    }
  }
  signer.secretKey.fill(0);
  print(o, outs);
  return outs;
}

async function waitFor(o: E2eeMigrateOptions, mod: string, outs: E2eeShardOutcome[]): Promise<E2eeShardOutcome[]> {
  const deadline = Date.now() + (o.waitTimeoutMs ?? 30 * 60_000);
  let cur = outs;
  for (;;) {
    const running = cur.filter((x) => !x.error && x.job?.state === "running");
    if (!running.length) return cur;
    if (Date.now() > deadline) throw new Error(`${running.length} shard(s) still running after the wait timeout (see \`ember e2ee status --table ${o.table} --direction ${o.direction}\`)`);
    await new Promise((r) => setTimeout(r, o.pollMs ?? 2000));
    const fresh = new Map(
      (await pool(running, o.concurrency ?? 8, async (x) => {
        try {
          return { shard: x.shard, job: await adminCall<E2eeJob | null>(o, `${mod}:status`, { table: o.table, direction: o.direction }, x.shard) };
        } catch (e) {
          return { shard: x.shard, job: x.job, error: (e as Error).message };
        }
      })).map((x) => [x.shard, x as E2eeShardOutcome]),
    );
    cur = cur.map((x) => fresh.get(x.shard) ?? x);
  }
}

/** `ember e2ee status [--table T --direction D]`: the job on each shard (every job of the shard without a name). */
export async function e2eeStatus(o: E2eeCliOptions & { table?: string; direction?: E2eeDirection }): Promise<E2eeShardOutcome[]> {
  const mod = e2eeModule(manifestOf(o.project), o.module);
  if (!!o.table !== !!o.direction) throw new Error("--table and --direction go together");
  const shards = await shardsOf(o);
  const outs = (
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
  if (o.json) log(JSON.stringify(outs, null, 2));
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
