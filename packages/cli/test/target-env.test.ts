// With more than one environment, a command that writes, deletes, downloads data or reveals a secret needs `--env` (#1053), and each
// environment may have an admin token of its own (#1076).
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { adminTokenOf, adminTokenVar, loadProject, targetEnv } from "../src/config.ts";
import { main } from "../src/main.ts";

let dir: string;
const APP = "https://app.example.com";
const cwd = process.cwd();
const asked: string[] = [];
/** The credentials that went to the app's own address. */
const sent = new Set<string | null>();
const environments = (...names: string[]) => writeFileSync(join(dir, "ember.json"), JSON.stringify({ project: "shop", compatibilityDate: "2026-10-01", environments: Object.fromEntries(names.map((n) => [n, {}])) }));

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "ember-target-env-")));
  mkdirSync(join(dir, "ember"));
  process.chdir(dir);
  asked.length = 0;
  sent.clear();
  vi.stubEnv("EMBER_ADMIN_TOKEN", "admin");
  vi.stubEnv("CLOUDFLARE_ACCOUNT_ID", "acct");
  vi.stubEnv("CLOUDFLARE_API_TOKEN", "token");
  vi.stubGlobal("fetch", async (u: URL | string | Request, init?: RequestInit) => {
    asked.push(String(u instanceof Request ? u.url : u));
    if (asked.at(-1)!.startsWith(APP)) sent.add(new Headers(init?.headers).get("authorization"));
    return Response.json({ success: false, errors: [{ code: 10000, message: "stop here" }], result: null }, { status: 403 });
  });
  for (const m of ["log", "warn", "error"] as const) vi.spyOn(console, m).mockImplementation(() => {});
});
afterEach(() => {
  process.chdir(cwd);
  rmSync(dir, { recursive: true, force: true });
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const NEEDS = {
  "deploy": ["deploy"],
  "deploy --dry-run": ["deploy", "--dry-run"],
  "deploy --preflight": ["deploy", "--preflight"],
  "destroy": ["destroy", "--yes"],
  "domains add": ["domains", "add", "shop.example"],
  "restore": ["restore", "--shard", "org:a", "--to=-2h", "--yes"],
  "export --all": ["export", "--all", "--out", "x.zip"],
  "env set": ["env", "set", "KEY", "v", "--var"],
  "env rm": ["env", "rm", "KEY"],
  "env get --reveal": ["env", "get", "KEY", "--reveal"],
  "keys rotate": ["keys", "rotate", "--tokens"],
};
for (const [name, argv] of Object.entries(NEEDS)) it(`${name}: stops without --env, before it asks anything`, async () => {
  environments("prod", "staging");
  await expect(main(argv)).rejects.toThrow(/needs --env: ember\.json has more than one environment \(prod, staging\)/);
  expect(asked).toEqual([]);
});

/** What stopped the command: past the check it goes on to something that this test does not have. */
const stopped = (argv: string[]) => main(argv).then(() => "", (e: unknown) => String((e as Error).message));

it("one environment needs no --env, and neither does a command that is told", async () => {
  environments("prod");
  expect(targetEnv(loadProject(), undefined, "deploy").name).toBe("prod");
  expect(await stopped(["env", "set", "KEY", "v", "--var"])).not.toMatch(/needs --env/);
  environments("prod", "staging");
  expect(targetEnv(loadProject(), "staging", "deploy").name).toBe("staging");
  expect(() => targetEnv(loadProject(), "live", "deploy")).toThrow(/Unknown environment "live"/);
  expect(await stopped(["env", "rm", "KEY", "--env", "staging"])).not.toMatch(/needs --env/);
  expect(asked.length).toBeGreaterThan(0);
});

it("one that only reads takes prod, as before", async () => {
  environments("staging", "prod");
  for (const argv of [["env", "list"], ["env", "get", "KEY"], ["keys", "status"], ["restore", "--shard", "org:a", "--list"], ["shards", "ls"], ["metrics"]]) expect(await stopped(argv), argv.join(" ")).not.toMatch(/needs --env/);
  expect(asked.join("\n")).toContain("ember-shop-prod");
  expect(asked.join("\n")).not.toContain("staging");
});

it("--url alone is enough for deploy --preflight: it asks that address and no registry", async () => {
  environments("prod", "staging");
  expect(await stopped(["deploy", "--preflight", "--url", "http://127.0.0.1:1"])).not.toMatch(/needs --env/);
});

const ASKS_THE_APP = [
  ["shards", "directory", "status"],
  ["shards", "inspect", "org:a"],
  ["shards", "upgrade", "org:a", "--dry-run"],
  ["auth", "shards", "status"],
  ["auth", "events", "skip", "u1", "--kind", "profile"],
  ["cold", "status", "org:a"],
  ["due", "parked", "--shard", "org:a"],
  ["index", "lookup", "t.i", "[1]"],
  ["files", "orphans"],
  ["restore", "--shard", "org:a", "--list"],
  ["export", "--shard", "org:a", "--out", "x.zip"],
  ["keys", "status"],
];
it("the variable with the environment's name wins over EMBER_ADMIN_TOKEN, in every command", async () => {
  environments("prod", "eu-west");
  vi.stubEnv("EMBER_ADMIN_TOKEN__EU_WEST", "eu");
  const tokens = async (argv: string[]) => {
    sent.clear();
    const why = await stopped(argv);
    return [...sent, ...(sent.size ? [] : [`nothing sent: ${why}`])];
  };
  for (const argv of ASKS_THE_APP) {
    const said = argv.join(" ");
    expect(await tokens([...argv, "--env", "eu-west", "--url", APP]), said).toEqual(["Bearer eu"]);
    expect(await tokens([...argv, "--env", "eu-west", "--url", APP, "--admin-token", "given"]), said).toEqual(["Bearer given"]);
    expect(await tokens([...argv, "--env", "prod", "--url", APP]), said).toEqual(["Bearer admin"]);
  }
  // An address alone names no environment. One that is taken because none was named does.
  expect(await tokens(["shards", "inspect", "org:a", "--url", APP])).toEqual(["Bearer admin"]);
  vi.stubEnv("EMBER_ADMIN_TOKEN__PROD", "live");
  expect(await tokens(["keys", "status", "--url", APP])).toEqual(["Bearer live"]);
});

it("an environment's token: its variable, and an empty one is an error, never another's token", () => {
  expect(["prod", "eu-west", "preview-feat-x-1"].map(adminTokenVar)).toEqual(["EMBER_ADMIN_TOKEN__PROD", "EMBER_ADMIN_TOKEN__EU_WEST", "EMBER_ADMIN_TOKEN__PREVIEW_FEAT_X_1"]);
  expect([adminTokenOf("prod"), adminTokenOf(undefined), adminTokenOf(null)]).toEqual(["admin", "admin", "admin"]);
  vi.stubEnv("EMBER_ADMIN_TOKEN__PROD", "");
  expect(() => adminTokenOf("prod")).toThrow('EMBER_ADMIN_TOKEN__PROD is set and empty: give it the admin token of "prod"');
  expect([adminTokenOf("prod", "given"), adminTokenOf("staging")]).toEqual(["given", "admin"]);
});

it("nothing else in the CLI reads EMBER_ADMIN_TOKEN from the shell, but what has no environment", () => {
  const src = join(import.meta.dirname, "../src");
  const reads = readdirSync(src, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".ts") && /process\.env(\.|\[")EMBER_ADMIN_TOKEN\b/.test(readFileSync(join(src, f), "utf8")));
  // `ember dev`, and the dashboard's token for the projects that gave it none.
  expect(reads.sort()).toEqual(["config.ts", "dashboard.ts", "local.ts"]);
});
