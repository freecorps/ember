// `ember deploy` and the public option `ember.shards` (#217 c6d, docs/design/auth-sharding.md §11.1, §14, §15 row 18):
// a new environment starts at any N and gets its EMBER_AUTH_PLACE_KEY once (written to --place-key-out, or printed once
// on a terminal); an existing one never changes N or the hint (#332); a --gradual first N > 1 deploy, a deploy off a
// terminal without --place-key-out, an existing --place-key-out file and a lost key are refused before any write; the
// key appears nowhere else (log, result, errors). `ember auth shards restore-place-key` sets it again only when its
// fingerprint matches Auth shard 0's boot record. `ember dev` keeps its own key in the state directory.
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { placeKeyFingerprint } from "@freecorps/ember-auth";
import { afterAll, describe, expect, it } from "vitest";
import { restorePlaceKey, type AuthShardsStatus } from "../src/auth-shards.ts";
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
function setup(o: { vars?: Record<string, string>; syncShard?: string } = {}) {
  const cf = fakeAccount({ versions: true });
  const dir = join(root, `p${n++}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "ember.json"), JSON.stringify({ project: "app", account: "acc", compatibilityDate: "2026-10-01", environments: { prod: o.vars ? { vars: o.vars } : {} } }, null, 2));
  const project = loadProject(dir);
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    // A local-auth deploy reads the new Worker's JWKS.
    if (new URL(String(input)).pathname === "/api/auth/jwks") return new Response(JSON.stringify({ keys: [{ kid: "k1", kty: "OKP", crv: "Ed25519", x: "AAAA" }] }), { status: 200 });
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
  return { cf, dir, go, lines, printed, writes, uploaded, key: () => cf.secretsOf(WORKER).get("EMBER_AUTH_PLACE_KEY") };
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
    expect((await refusedWith(t.go({ n: 2 }, { placeKeyOut: out })))?.message).toMatch(/^auth: --place-key-out .*taken\.key exists \(a deploy never writes over a file;/);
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

  it("EMBER_AUTH_SHARDS is the deploy's: an ember.json var of that name is refused", async () => {
    const t = setup({ vars: { EMBER_AUTH_SHARDS: "8" } });
    expect((await refusedWith(t.go()))?.message).toBe("ember.json vars: EMBER_AUTH_SHARDS is set by ember deploy from ember.shards (auth.config.ts); remove it");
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
  const status = async (fp?: string): Promise<AuthShardsStatus> => ({ grantKey: "ok", wrappedUnder: 0, shards: [{ shard: 0, ...(fp ? { placeKeyFp: fp } : {}) } as AuthShardsStatus["shards"][number]] });
  const attempt = async (key: string, fp?: string) => {
    const put: string[] = [];
    const e = await refusedWith(restorePlaceKey({ status: () => status(fp), key, fingerprint: placeKeyFingerprint, put: async (k) => void put.push(k) }));
    return { e, put };
  };

  it("sets the key again only when its fingerprint matches shard 0's boot record (hex or base64url, a trailing newline dropped)", async () => {
    const fp = await placeKeyFingerprint(KEY);
    expect(await attempt(`${KEY}\n`, fp)).toEqual({ e: null, put: [KEY] });
    const b64 = Buffer.from(KEY, "hex").toString("base64url");
    expect(await attempt(b64, fp)).toEqual({ e: null, put: [b64] });
  });

  it("a wrong key, a malformed one, or no boot record: refused, nothing written, and no message names the key", async () => {
    const fp = await placeKeyFingerprint(KEY);
    const wrong = "4d".repeat(32);
    const cases = [
      [wrong, fp, "restore-place-key: this is not the key Auth shard 0 first booted with (its fingerprint differs); nothing was written"],
      ["4d".repeat(16), fp, "restore-place-key: the key read is not 32 bytes (64 hex characters, or base64url); nothing was written"],
      [KEY, undefined, "restore-place-key: Auth shard 0 reports no boot record (it did not answer, or its runtime predates #217 c6d); nothing was written"],
    ] as const;
    for (const [key, record, message] of cases) {
      const { e, put } = await attempt(key, record);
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
  });
});
