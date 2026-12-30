// With more than one environment, a command that writes, deletes, downloads data or reveals a secret needs `--env` (#1053).
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { loadProject, targetEnv } from "../src/config.ts";
import { main } from "../src/main.ts";

let dir: string;
const cwd = process.cwd();
const asked: string[] = [];
const environments = (...names: string[]) => writeFileSync(join(dir, "ember.json"), JSON.stringify({ project: "shop", compatibilityDate: "2026-10-01", environments: Object.fromEntries(names.map((n) => [n, {}])) }));

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "ember-target-env-")));
  mkdirSync(join(dir, "ember"));
  process.chdir(dir);
  asked.length = 0;
  vi.stubEnv("EMBER_ADMIN_TOKEN", "admin");
  vi.stubEnv("CLOUDFLARE_ACCOUNT_ID", "acct");
  vi.stubEnv("CLOUDFLARE_API_TOKEN", "token");
  vi.stubGlobal("fetch", async (u: URL | string | Request) => {
    asked.push(String(u instanceof Request ? u.url : u));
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
