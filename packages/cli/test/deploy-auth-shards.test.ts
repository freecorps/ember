// `ember deploy` and the public option `ember.shards` (#217 c6d, docs/design/auth-sharding.md §11.1, §14, §15 row 18):
// a new environment starts at any N and gets its EMBER_AUTH_PLACE_KEY once (written to --place-key-out, or printed once
// on a terminal); an existing one never changes N or the hint (#332); a --gradual first N > 1 deploy, a deploy off a
// terminal without --place-key-out, an existing --place-key-out file and a lost key are refused before any write; the
// key appears nowhere else (log, result, errors). `ember auth shards restore-place-key` sets it again only when its
// fingerprint matches Auth shard 0's boot record. `ember dev` keeps its own key in the state directory.
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { placeKeyFingerprint } from "@freecorps/ember-auth";
import { LOCATION_HINTS } from "@freecorps/ember-server";
import { afterAll, describe, expect, it } from "vitest";
import { authShardsExitCode, formatAuthShards, restorePlaceKey, type AuthShardsStatus } from "../src/auth-shards.ts";
import { runtimeAuthShards, type WorkerBuild } from "../src/build.ts";
import { loadProject } from "../src/config.ts";
import { deploy, type DeployOptions } from "../src/deploy/index.ts";
import { miniflareOptions } from "../src/local.ts";
import { fakeAccount } from "./fake-account.ts";
import { TMP } from "./helpers.ts";

const root = join(TMP, `deploy-auth-shards-${process.pid}`);
mkdirSync(root, { recursive: true });
afterAll(() => rmSync(root, { recursive: true, force: true }));
const CODE = "export default {}";
const WORKER = "ember-app-prod";
let n = 0;

/** A project and a fake account; `go` deploys a local-auth build with `shards` (absent: N = 1). */
function setup(o: { vars?: Record<string, string>; syncShard?: string; status?: (env: string | null) => unknown } = {}) {
  const cf = fakeAccount({ versions: true });
  const dir = join(root, `p${n++}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "ember.json"), JSON.stringify({ project: "app", account: "acc", compatibilityDate: "2026-10-01", environments: { prod: o.vars ? { vars: o.vars } : {} } }, null, 2));
  const project = loadProject(dir);
  const asked: string[] = [];
  /** `x-ember-env` of each status read; `noSubdomain`: the account has no workers.dev subdomain (a refusal after the decision). */
  const envs: Array<string | null> = [];
  const flags: { noSubdomain: boolean; onRefusal?: () => void } = { noSubdomain: false };
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const path = new URL(String(input)).pathname;
    if (flags.noSubdomain && path.endsWith("/workers/subdomain")) return flags.onRefusal?.(), new Response(JSON.stringify({ success: false, errors: [{ code: 10007, message: "no subdomain" }], result: null }), { status: 404 });
    // A local-auth deploy reads the new Worker's JWKS.
    if (path === "/api/auth/jwks") return new Response(JSON.stringify({ keys: [{ kid: "k1", kty: "OKP", crv: "Ed25519", x: "AAAA" }] }), { status: 200 });
    // The Auth shards' status (the boot records), with an admin token.
    if (path === "/api/_ember/capabilities" || path === "/api/_ember/auth/status") {
      asked.push(path);
      const h = new Headers(init?.headers).get("x-ember-env");
      if (!path.endsWith("capabilities")) envs.push(h);
      return new Response(JSON.stringify(path.endsWith("capabilities") ? { ok: true, features: ["auth/status-shards"] } : { ok: true, ...(o.status?.(h) as object) }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return cf.fetchImpl(input, init);
  }) as typeof fetch;
  const lines: string[] = [];
  const printed: string[] = [];
  const go = (shards?: WorkerBuild["authShards"], extra: Partial<DeployOptions> = {}) => {
    lines.length = 0;
    const build: WorkerBuild = { code: CODE, entry: "e", outFile: "index.js", bytes: CODE.length, sha256: "f".repeat(64), auth: { kind: "local", project: "app", syncShard: o.syncShard ?? "global:main" }, ...(shards ? { authShards: shards } : {}) };
    return deploy(project, { env: "prod", token: "t", fetch: fetchImpl, prebuilt: { build, hasCrons: false, schemaVersion: "1".repeat(64) }, registry: false, log: (l) => lines.push(l), printSecret: (l) => printed.push(l), interactive: false, sleep: async () => {}, ...extra });
  };
  const writes = () => cf.calls.filter((c) => c.method !== "GET").length;
  const uploaded = () => cf.calls.findLast((c) => c.metadata)!.metadata.bindings as Array<{ type: string; name: string; text?: string }>;
  /** The active versions as a deploy outside `ember deploy` (wrangler, an older CLI) leaves them: no EMBER_AUTH_SHARDS. */
  const dropRecord = (text?: string) => {
    const versions = cf.versionsOf.get(WORKER)!;
    for (const [id, b] of versions) versions.set(id, (b as Array<{ name?: string }>).map((x) => (x.name === "EMBER_AUTH_SHARDS" && text !== undefined ? { ...x, text } : x)).filter((x) => text !== undefined || x.name !== "EMBER_AUTH_SHARDS"));
  };
  return { cf, dir, go, lines, printed, writes, uploaded, asked, envs, flags, dropRecord, key: () => cf.secretsOf(WORKER).get("EMBER_AUTH_PLACE_KEY") };
}
const refusedWith = async (p: Promise<unknown>) => p.then(() => null, (e: unknown) => e as Error);

describe("ember deploy with ember.shards (#217 c6d)", () => {
  it("a new environment at N = 2: the key is generated once, written to --place-key-out (0600) and uploaded; the var records N and the hint; nothing else shows the key", async () => {
    const t = setup();
    const out = join(t.dir, "place.key");
    const r = await t.go({ n: 2, locationHint: "weur" }, { placeKeyOut: out });
    const key = readFileSync(out, "utf8").trim();
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    expect(statSync(out).mode & 0o777).toBe(0o600);
    expect(t.key()).toBe(key);
    expect(t.uploaded()).toContainEqual({ type: "plain_text", name: "EMBER_AUTH_SHARDS", text: "2@weur" });
    expect(t.printed).toEqual([]);
    expect(t.lines).toContain(`  auth: EMBER_AUTH_PLACE_KEY generated and written to ${out} (keep it: it is never rotated, and \`ember auth shards restore-place-key\` needs it if the secret is lost)`);
    for (const text of [t.lines.join("\n"), JSON.stringify(r)]) expect(text).not.toContain(key);
    // The next deploy keeps it: nothing generated, no file needed, off a terminal too.
    const again = await t.go({ n: 2, locationHint: "weur" });
    expect(t.key()).toBe(key);
    expect(t.printed).toEqual([]);
    for (const text of [t.lines.join("\n"), JSON.stringify(again)]) expect(text).not.toContain(key);
  });

  it("on a terminal without --place-key-out the key is printed once, never through the log", async () => {
    const t = setup();
    const r = await t.go({ n: 4 }, { interactive: true });
    const key = t.key()!;
    expect(t.printed).toEqual([`EMBER_AUTH_PLACE_KEY (shown once; keep it: it is never rotated, and \`ember auth shards restore-place-key\` needs it if the secret is lost): ${key}`]);
    for (const text of [t.lines.join("\n"), JSON.stringify(r)]) expect(text).not.toContain(key);
    await t.go({ n: 4 }, { interactive: true });
    expect(t.printed).toHaveLength(1);
  });

  it("N cannot change on an existing environment, in either direction, nor the hint (#332): refused before any write", async () => {
    const t = setup();
    await t.go({ n: 2, locationHint: "weur" }, { placeKeyOut: join(t.dir, "k") });
    const before = t.writes();
    for (const [want, named] of [
      [{ n: 4, locationHint: "weur" }, "ember.shards 4 with ember.locationHint weur asked"],
      [undefined, "ember.shards 1 asked"],
      [{ n: 2 }, "ember.shards 2 asked"],
      [{ n: 2, locationHint: "enam" }, "ember.shards 2 with ember.locationHint enam asked"],
    ] as const) {
      const e = await refusedWith(t.go(want));
      expect(e?.message).toBe(`auth: ember.shards cannot change on an existing environment (ember.shards 2 with ember.locationHint weur deployed, ${named}): moving an environment from 1 to N Auth shards is #332, and no other change is supported (docs/design/auth-sharding.md §11.4); nothing was uploaded`);
    }
    expect(t.writes()).toBe(before);
    // An environment deployed at N = 1 stays there, even with no user (1 → N is #332): no key, no file.
    const one = setup();
    await one.go();
    const at1 = one.writes();
    const out = join(one.dir, "k");
    expect((await refusedWith(one.go({ n: 2 }, { placeKeyOut: out })))?.message).toMatch(/^auth: ember\.shards cannot change on an existing environment \(ember\.shards 1 deployed, ember\.shards 2 asked\): moving an environment from 1 to N Auth shards is #332/);
    expect(one.writes()).toBe(at1);
    expect(one.key()).toBeUndefined();
    expect(existsSync(out)).toBe(false);
  });

  it("the first deploy at N > 1 off a terminal without --place-key-out is refused before any write", async () => {
    const t = setup();
    const e = await refusedWith(t.go({ n: 2 }));
    expect(e?.message).toBe("auth: the first deploy at ember.shards 2 generates EMBER_AUTH_PLACE_KEY, which only it shows: pass --place-key-out <file> (not on a terminal); nothing was uploaded");
    expect(t.writes()).toBe(0);
    expect(t.printed).toEqual([]);
  });

  it("--place-key-out naming an existing file, or a --gradual first N > 1 deploy: refused before any write", async () => {
    const t = setup();
    const out = join(t.dir, "taken.key");
    writeFileSync(out, "mine\n");
    expect((await refusedWith(t.go({ n: 2 }, { placeKeyOut: out })))?.message).toMatch(/^auth: --place-key-out .*taken\.key exists \(a deploy never writes over a file, and one that fails before writing the key removes the empty file it created: keep a file holding a key if that deploy's upload completed \(`ember auth shards status` shows its fingerprint\), and delete an empty one no deploy used\); nothing was uploaded$/);
    expect(readFileSync(out, "utf8")).toBe("mine\n");
    expect((await refusedWith(t.go({ n: 2 }, { placeKeyOut: join(t.dir, "new.key"), gradual: 10 })))?.message).toBe("auth: a --gradual deploy cannot turn ember.shards 2 on: deploy it at 100% (a first deploy is never split); nothing was uploaded");
    expect(existsSync(join(t.dir, "new.key"))).toBe(false);
    expect(t.writes()).toBe(0);
  });

  it("a lost EMBER_AUTH_PLACE_KEY is never generated again: the deploy refuses and names restore-place-key", async () => {
    const t = setup();
    await t.go({ n: 2 }, { placeKeyOut: join(t.dir, "k") });
    t.cf.secretsOf(WORKER).delete("EMBER_AUTH_PLACE_KEY");
    const before = t.writes();
    const e = await refusedWith(t.go({ n: 2 }, { placeKeyOut: join(t.dir, "k2"), interactive: true }));
    expect(e?.message).toBe("auth: prod runs ember.shards 2 but has no EMBER_AUTH_PLACE_KEY: set the one it was deployed with again (`ember auth shards restore-place-key --env prod`); a new key would misplace every user; nothing was uploaded");
    expect(t.writes()).toBe(before);
  });

  it("profile sync left on global:main at N > 1 is warned about (D-c16); not with another sync shard, nor at N = 1", async () => {
    const warning = /^ {2}warning: profile sync delivers every user change to global:main, one mutation each \(≈ 1,000\/s, shared with all it serves\): with 2 Auth shards, sign-ups above that queue there \(D-c16\); set auth\.syncShard in ember\.json to another shard$/;
    const t = setup();
    await t.go({ n: 2 }, { placeKeyOut: join(t.dir, "k") });
    expect(t.lines.filter((l) => warning.test(l))).toHaveLength(1);
    const other = setup({ syncShard: "users:all" });
    await other.go({ n: 2 }, { placeKeyOut: join(other.dir, "k") });
    expect(other.lines.filter((l) => l.includes("profile sync"))).toEqual([]);
    const one = setup();
    await one.go();
    expect(one.lines.filter((l) => l.includes("profile sync"))).toEqual([]);
  });

  it("N = 1: no EMBER_AUTH_SHARDS, no place key and no line about either", async () => {
    const t = setup();
    await t.go();
    await t.go();
    expect(t.uploaded().map((b) => b.name)).not.toContain("EMBER_AUTH_SHARDS");
    expect(t.key()).toBeUndefined();
    expect(t.lines.filter((l) => /EMBER_AUTH_SHARDS|PLACE_KEY|ember\.shards|Auth shard/.test(l))).toEqual([]);
  });

  it("EMBER_AUTH_SHARDS and EMBER_AUTH_PLACE_KEY are the deploy's: an ember.json var of either name is refused (review A n-3)", async () => {
    for (const name of ["EMBER_AUTH_SHARDS", "EMBER_AUTH_PLACE_KEY"]) {
      const t = setup({ vars: { [name]: "8" } });
      expect((await refusedWith(t.go()))?.message).toBe(`ember.json vars: ${name} is set by ember deploy from ember.shards (auth.config.ts); remove it`);
    }
  });

  it("M-1/m-1 on #420: a version with the key but no EMBER_AUTH_SHARDS is settled by the shards' boot records: written back when they name the N asked, else refused with nothing written", async () => {
    const fpA = "a".repeat(32);
    let records: unknown = { grantKey: "ok", wrappedUnder: 0, shards: [{ shard: 0, bootShards: 2, bootHint: "weur", placeKeyFp: fpA }], missingShards: [{ shard: 1, error: "AuthShardsChanged: this Worker runs ember.shards 2@weur, but its EMBER_AUTH_SHARDS is not set: …", bootShards: 2, bootHint: "weur", placeKeyFp: fpA }] };
    const t = setup({ status: () => records });
    await t.go({ n: 2, locationHint: "weur" }, { placeKeyOut: join(t.dir, "k") });
    t.dropRecord();
    const before = t.writes();
    const token = { adminToken: "t0ken", e2eeGuardUrl: "https://app.example.com" };
    // No admin token: refused, naming what would settle it.
    expect((await refusedWith(t.go({ n: 2, locationHint: "weur" })))?.message).toBe("auth: prod's active version has EMBER_AUTH_PLACE_KEY but no EMBER_AUTH_SHARDS (deployed without `ember deploy`): with an admin token (EMBER_ADMIN_TOKEN or --admin-token) the deploy reads ember.shards from the Auth shards' boot records and writes it back; nothing was uploaded");
    // Records naming another N, records that disagree, a shard that did not answer, no record: refused.
    const unsettled = "auth: prod's active version has EMBER_AUTH_PLACE_KEY but no EMBER_AUTH_SHARDS, and the Auth shards' boot records do not settle ember.shards";
    for (const [r, why] of [
      [{ shards: [{ shard: 0, bootShards: 2, bootHint: "weur", placeKeyFp: fpA }, { shard: 1, bootShards: 4, bootHint: "weur", placeKeyFp: fpA }] }, `${unsettled} (the boot records name ember.shards 2 with ember.locationHint weur and ember.shards 4 with ember.locationHint weur); nothing was uploaded`],
      [{ shards: [{ shard: 0, bootShards: 2, bootHint: "weur", placeKeyFp: fpA }, { shard: 1, bootShards: 2, placeKeyFp: fpA }] }, `${unsettled} (the boot records name ember.shards 2 with ember.locationHint weur and ember.shards 2); nothing was uploaded`],
      [{ shards: [{ shard: 0, bootShards: 2, bootHint: "weur", placeKeyFp: fpA }, { shard: 1, bootShards: 2, bootHint: "weur", placeKeyFp: "b".repeat(32) }] }, `${unsettled} (the boot records name different place keys); nothing was uploaded`],
      // B-B1: the records' hint is the deployed one; another hint asked is a change.
      [{ shards: [{ shard: 0, bootShards: 2, bootHint: "apac", placeKeyFp: fpA }, { shard: 1, bootShards: 2, bootHint: "apac", placeKeyFp: fpA }] }, "auth: ember.shards cannot change on an existing environment (ember.shards 2 with ember.locationHint apac deployed, ember.shards 2 with ember.locationHint weur asked): moving an environment from 1 to N Auth shards is #332, and no other change is supported (docs/design/auth-sharding.md §11.4); nothing was uploaded"],
      [{ shards: [{ shard: 0, bootShards: 2, placeKeyFp: fpA }] }, "auth: ember.shards cannot change on an existing environment (ember.shards 2 deployed, ember.shards 2 with ember.locationHint weur asked): moving an environment from 1 to N Auth shards is #332, and no other change is supported (docs/design/auth-sharding.md §11.4); nothing was uploaded"],
      [{ shards: [{ shard: 0, bootShards: 2, bootHint: "weur", placeKeyFp: fpA }], missingShards: [{ shard: 1, error: "timeout" }] }, `${unsettled} (Auth shard 1 did not answer (timeout)); nothing was uploaded`],
      // An environment whose Worker runs N = 1 (a wrangler bundle over it, review B n-B2): its status has no shard lines.
      [{ shards: undefined }, `${unsettled} (they could not be read: this environment has one Auth DO (ember.shards is 1): \`ember keys status\` reports it); nothing was uploaded`],
      [{ shards: [], missingShards: [{ shard: 0, error: "AuthShardsChanged: EMBER_AUTH_PLACE_KEY is not set, or is not 32 bytes" }] }, `${unsettled} (no Auth shard has a boot record); nothing was uploaded`],
      [{ shards: [{ shard: 0, bootShards: 4, placeKeyFp: fpA }] }, "auth: ember.shards cannot change on an existing environment (ember.shards 4 deployed, ember.shards 2 with ember.locationHint weur asked): moving an environment from 1 to N Auth shards is #332, and no other change is supported (docs/design/auth-sharding.md §11.4); nothing was uploaded"],
    ] as const) {
      records = { grantKey: "ok", wrappedUnder: 0, ...r };
      expect((await refusedWith(t.go({ n: 2, locationHint: "weur" }, token)))?.message).toBe(why);
    }
    // The same N at the deployed N > 1 asked at 1: a change.
    records = { grantKey: "ok", wrappedUnder: 0, shards: [{ shard: 0, bootShards: 2, placeKeyFp: fpA }] };
    expect((await refusedWith(t.go(undefined, token)))?.message).toMatch(/^auth: ember\.shards cannot change on an existing environment \(ember\.shards 2 deployed, ember\.shards 1 asked\)/);
    expect(t.writes()).toBe(before);
    // Records naming the N and hint asked: deployed, the var written back; the status was asked of this environment.
    records = { grantKey: "ok", wrappedUnder: 0, shards: [{ shard: 0, bootShards: 2, bootHint: "weur", placeKeyFp: fpA }, { shard: 1, bootShards: 2, bootHint: "weur", placeKeyFp: fpA }] };
    await t.go({ n: 2, locationHint: "weur" }, token);
    expect(t.uploaded()).toContainEqual({ type: "plain_text", name: "EMBER_AUTH_SHARDS", text: "2@weur" });
    expect(t.asked).toContain("/api/_ember/auth/status");
    expect(new Set(t.envs)).toEqual(new Set(["prod"]));
    // A var that is not a record (hand-edited, review B n-B1) reads as none: the records settle it again.
    t.dropRecord("2@weur ");
    await t.go({ n: 2, locationHint: "weur" }, token);
    expect(t.uploaded()).toContainEqual({ type: "plain_text", name: "EMBER_AUTH_SHARDS", text: "2@weur" });
  });

  it("M-B1 on #420: the recovery reads this environment's boot records (x-ember-env), never those of another environment at the same URL", async () => {
    const fpA = "a".repeat(32);
    const line = (n: number, k: number) => ({ shard: k, bootShards: n, bootHint: "weur", placeKeyFp: fpA });
    // The URL answers prod's records (2 shards) only when asked for prod; any other read gets another environment's (4).
    const t = setup({ status: (env) => ({ grantKey: "ok", wrappedUnder: 0, shards: env === "prod" ? [line(2, 0), line(2, 1)] : [0, 1, 2, 3].map((k) => line(4, k)) }) });
    await t.go({ n: 2, locationHint: "weur" }, { placeKeyOut: join(t.dir, "k") });
    t.dropRecord();
    const before = t.writes();
    expect((await refusedWith(t.go({ n: 4, locationHint: "weur" }, { adminToken: "t0ken", e2eeGuardUrl: "https://app.example.com" })))?.message).toBe("auth: ember.shards cannot change on an existing environment (ember.shards 2 with ember.locationHint weur deployed, ember.shards 4 with ember.locationHint weur asked): moving an environment from 1 to N Auth shards is #332, and no other change is supported (docs/design/auth-sharding.md §11.4); nothing was uploaded");
    expect(t.envs).toEqual(["prod"]);
    expect(t.writes()).toBe(before);
  });

  it("Mira on #420: a deploy that ends after the decision removes the empty --place-key-out file it created, so the next deploy may use the path", async () => {
    const t = setup();
    const out = join(t.dir, "place.key");
    t.flags.noSubdomain = true;
    expect((await refusedWith(t.go({ n: 2 }, { placeKeyOut: out })))?.message).toBe("auth: no public URL for ember-app-prod (no workers.dev subdomain): set \"auth\": { \"url\": ... } in ember.json");
    expect(existsSync(out)).toBe(false);
    expect(t.key()).toBeUndefined();
    // A file someone else put at the path meanwhile is never removed.
    const theirs = join(t.dir, "theirs.key");
    writeFileSync(theirs, "");
    expect((await refusedWith(t.go({ n: 2 }, { placeKeyOut: theirs })))?.message).toMatch(/^auth: --place-key-out .*theirs\.key exists/);
    expect(existsSync(theirs)).toBe(true);
    // m-C1: the file this run created, written into by someone else before the deploy ended, is kept; so is one put at
    // the path in its place (another inode), empty as it may be.
    const written = join(t.dir, "written.key");
    t.flags.onRefusal = () => writeFileSync(written, "someone's key\n");
    await refusedWith(t.go({ n: 2 }, { placeKeyOut: written }));
    expect(readFileSync(written, "utf8")).toBe("someone's key\n");
    const replaced = join(t.dir, "replaced.key");
    t.flags.onRefusal = () => {
      rmSync(replaced);
      writeFileSync(replaced, "");
    };
    await refusedWith(t.go({ n: 2 }, { placeKeyOut: replaced }));
    expect(existsSync(replaced)).toBe(true);
    delete t.flags.onRefusal;
    t.flags.noSubdomain = false;
    await t.go({ n: 2 }, { placeKeyOut: out });
    expect(readFileSync(out, "utf8").trim()).toBe(t.key());
  });

  it("M-C1 on #420: a redeploy at every ember.locationHint reads its own EMBER_AUTH_SHARDS as the record (no recovery, no token); a hint outside the list is no record", async () => {
    for (const hint of LOCATION_HINTS) {
      const t = setup();
      await t.go({ n: 2, locationHint: hint }, { placeKeyOut: join(t.dir, "k") });
      expect(t.uploaded()).toContainEqual({ type: "plain_text", name: "EMBER_AUTH_SHARDS", text: `2@${hint}` });
      await t.go({ n: 2, locationHint: hint });
      expect(t.asked).toEqual([]);
    }
    const t = setup();
    await t.go({ n: 2, locationHint: "weur" }, { placeKeyOut: join(t.dir, "k") });
    for (const text of ["2@mars", "2@weur-x", "2@", "02@weur"]) {
      t.dropRecord(text);
      expect((await refusedWith(t.go({ n: 2, locationHint: "weur" })))?.message).toBe("auth: prod's active version has EMBER_AUTH_PLACE_KEY but no EMBER_AUTH_SHARDS (deployed without `ember deploy`): with an admin token (EMBER_ADMIN_TOKEN or --admin-token) the deploy reads ember.shards from the Auth shards' boot records and writes it back; nothing was uploaded");
    }
  });

  it("m-3 on #420: a --place-key-out that cannot be created is refused before anything is created or uploaded", async () => {
    const t = setup();
    const out = join(t.dir, "missing-dir", "k");
    expect((await refusedWith(t.go({ n: 2 }, { placeKeyOut: out })))?.message).toBe(`auth: --place-key-out ${out} cannot be created (ENOENT); nothing was uploaded`);
    expect(t.writes()).toBe(0);
    expect(t.key()).toBeUndefined();
  });

  it("P-1 on #420: a deploy result carries no secret value at any N (EMBER_AUTH_SECRET on a first deploy included); --dry-run says the shards are checked by the real deploy (review A n-2)", async () => {
    const t = setup();
    const r = await t.go();
    const secret = t.cf.secretsOf(WORKER).get("EMBER_AUTH_SECRET");
    expect(secret).toBeTruthy();
    expect(JSON.stringify(r)).not.toContain(secret);
    expect(r.plan.metadata.bindings.filter((b) => b.type === "secret_text").every((b) => (b as { text?: string }).text === "<redacted>")).toBe(true);
    const dry = await t.go({ n: 2, locationHint: "weur" }, { dryRun: true });
    expect(t.lines).toContain("  auth shards: ember.shards 2 (weur) is checked by the real deploy (it reads the Worker; the first deploy at N > 1 generates EMBER_AUTH_PLACE_KEY)");
    expect(dry.plan.metadata.bindings.filter((b) => b.type === "secret_text").every((b) => (b as { text?: string }).text === "<redacted>")).toBe(true);
  });

  it("ember auth shards status names a shard that serves nothing (a missing line with AuthShardsChanged), and exits 1", () => {
    const s: AuthShardsStatus = { grantKey: "unreadable", wrappedUnder: null, shards: [], missingShards: [{ shard: 1, error: "AuthShardsChanged: EMBER_AUTH_PLACE_KEY is not set, or is not 32 bytes" }, { shard: 2, error: "timeout" }] };
    expect(formatAuthShards(s).split("\n").slice(-2)).toEqual(["SERVES NOTHING shard 1 (AuthShardsChanged): EMBER_AUTH_PLACE_KEY is not set, or is not 32 bytes", "MISSING shard 2: timeout"]);
    expect(authShardsExitCode(s)).toBe(1);
  });

  it("the runtime's marker: this repo's runtime runs Auth shards; a runtime without it does not", () => {
    expect(runtimeAuthShards(root)).toBe(true);
    const old = join(root, "old");
    mkdirSync(join(old, "node_modules", "@freecorps", "ember-runtime"), { recursive: true });
    writeFileSync(join(old, "node_modules", "@freecorps", "ember-runtime", "package.json"), JSON.stringify({ name: "@freecorps/ember-runtime", version: "0.10.0", ember: { directoryProtocol: 1 } }));
    expect(runtimeAuthShards(old, old)).toBe(false);
  });
});

describe("ember auth shards restore-place-key (#217 c6d, §11.1)", () => {
  const KEY = "3c".repeat(32);
  type Line = { shard: number; placeKeyFp?: string; error?: string };
  /** A status: a line per serving shard, a missing entry per `error`. */
  const status = (lines: Line[]): AuthShardsStatus => ({
    grantKey: "ok",
    wrappedUnder: 0,
    shards: lines.filter((l) => !l.error).map((l) => ({ shard: l.shard, ...(l.placeKeyFp ? { placeKeyFp: l.placeKeyFp } : {}) }) as AuthShardsStatus["shards"][number]),
    missingShards: lines.filter((l) => l.error).map((l) => ({ shard: l.shard, error: l.error!, ...(l.placeKeyFp ? { placeKeyFp: l.placeKeyFp } : {}) })),
  });
  const attempt = async (key: string, lines: Line[]) => {
    const put: string[] = [];
    const e = await refusedWith(restorePlaceKey({ status: async () => status(lines), key, fingerprint: placeKeyFingerprint, put: async (k) => void put.push(k) }));
    return { e, put };
  };
  const refusedKey = "AuthShardsChanged: EMBER_AUTH_PLACE_KEY is not set, or is not 32 bytes";

  it("sets the key again only when its fingerprint matches every shard's boot record (hex or base64url, a trailing newline dropped); with no record anywhere, any 32-byte key", async () => {
    const fp = await placeKeyFingerprint(KEY);
    // The usual case: the key lost, every shard refusing, each with its record.
    const lost = [{ shard: 0, placeKeyFp: fp, error: refusedKey }, { shard: 1, placeKeyFp: fp, error: refusedKey }];
    expect(await attempt(`${KEY}\n`, lost)).toEqual({ e: null, put: [KEY] });
    const b64 = Buffer.from(KEY, "hex").toString("base64url");
    expect(await attempt(b64, [{ shard: 0, placeKeyFp: fp }, { shard: 1, placeKeyFp: fp }])).toEqual({ e: null, put: [b64] });
    // A shard that never booted with a key holds no user (m-2 on #420: shard 0 need not be the one with the record).
    expect(await attempt(KEY, [{ shard: 0, error: refusedKey }, { shard: 1, placeKeyFp: fp, error: refusedKey }])).toEqual({ e: null, put: [KEY] });
    expect(await attempt(KEY, [{ shard: 0, error: refusedKey }, { shard: 1, error: refusedKey }])).toEqual({ e: null, put: [KEY] });
  });

  it("a wrong key (on any shard), a malformed one, a shard that did not answer, or a serving shard without a record: refused, nothing written, no message names the key", async () => {
    const fp = await placeKeyFingerprint(KEY);
    const wrong = "4d".repeat(32);
    const cases: Array<[string, Line[], string]> = [
      [wrong, [{ shard: 0, placeKeyFp: fp }], "restore-place-key: this is not the key Auth shard 0 first booted with (its fingerprint differs); nothing was written"],
      [KEY, [{ shard: 0, placeKeyFp: fp }, { shard: 1, placeKeyFp: await placeKeyFingerprint(wrong), error: refusedKey }, { shard: 3, placeKeyFp: await placeKeyFingerprint(wrong) }], "restore-place-key: this is not the key Auth shard 1, 3 first booted with (its fingerprint differs); nothing was written"],
      ["4d".repeat(16), [{ shard: 0, placeKeyFp: fp }], "restore-place-key: the key read is not 32 bytes (64 hex characters, or base64url); nothing was written"],
      [KEY, [{ shard: 0, placeKeyFp: fp }, { shard: 1, error: "no answer within 2 s" }], "restore-place-key: every Auth shard's boot record is needed, and shard 1 did not answer (no answer within 2 s); nothing was written"],
      [KEY, [{ shard: 0 }], "restore-place-key: Auth shard 0 reports no boot record while it serves (a runtime before #217 c6d); nothing was written"],
    ];
    for (const [key, lines, message] of cases) {
      const { e, put } = await attempt(key, lines);
      expect(e?.message).toBe(message);
      expect(put).toEqual([]);
      expect(`${e?.message}\n${e?.stack}`).not.toContain(key);
    }
  });
});

describe("ember dev at ember.shards > 1 (#217 c6d)", () => {
  it("binds a place key generated once on this machine, kept in the state directory (0600); none at N = 1", () => {
    const dir = join(root, `dev${n++}`);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "ember.json"), JSON.stringify({ project: "app", account: "acc", compatibilityDate: "2026-10-01", environments: { prod: {} } }, null, 2));
    const project = loadProject(dir);
    const build = (shards?: WorkerBuild["authShards"]): WorkerBuild => ({ code: CODE, entry: "e", outFile: join(dir, "index.js"), bytes: 1, sha256: "f".repeat(64), auth: { kind: "local", project: "app", syncShard: "global:main" }, ...(shards ? { authShards: shards } : {}) });
    const keyOf = (b: WorkerBuild) => (miniflareOptions(project, b, { persist: false }) as unknown as { workers: Array<{ config: { env: Record<string, { value?: string } | undefined> } }> }).workers[0]!.config.env.EMBER_AUTH_PLACE_KEY?.value;
    expect(keyOf(build())).toBeUndefined();
    const key = keyOf(build({ n: 2 }));
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    expect(keyOf(build({ n: 2 }))).toBe(key);
    const file = join(project.stateDir, "auth-place-key");
    expect(readFileSync(file, "utf8").trim()).toBe(key);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    // The record `ember deploy` writes (B-1 on #420), which the Auth DOs check.
    const varOf = (b: WorkerBuild) => (miniflareOptions(project, b, { persist: false }) as unknown as { workers: Array<{ config: { env: Record<string, { value?: string } | undefined> } }> }).workers[0]!.config.env.EMBER_AUTH_SHARDS?.value;
    expect(varOf(build({ n: 2, locationHint: "weur" }))).toBe("2@weur");
    expect(varOf(build({ n: 4 }))).toBe("4");
    expect(varOf(build())).toBeUndefined();
  });
});
