// `--unlisted` (#1156): the runtime refuses a shard of a kind that the app does not declare when its catalog does not list it, and the catalog
// can miss one that exists. Each command that names a shard has a way past that, and one over a list from the registry takes it by itself.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { askShard } from "../src/global-indexes.ts";
import { adminCall } from "../src/e2ee.ts";
import { main } from "../src/main.ts";
import { adminRun } from "../src/migrations.ts";
import { TMP } from "./helpers.ts";

const dir = join(TMP, `unlisted-shard-${process.pid}`);
const cwd = process.cwd();
/** Of each request that names the shard: whether it says `unlisted=1`. */
let said: boolean[];

beforeEach(() => {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "ember.json"), JSON.stringify({ project: "chat", compatibilityDate: "2026-10-01", environments: { prod: {} } }));
  process.chdir(dir);
  said = [];
  vi.stubEnv("EMBER_ADMIN_TOKEN", "admin");
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.searchParams.getAll("shard").includes("old:a") || String(init?.body ?? "").includes('"old:a"')) said.push(url.searchParams.get("unlisted") === "1");
    if (url.pathname.endsWith("/capabilities")) return Response.json({ ok: true, level: 54, features: ["shards-kinds-all"] });
    if (url.pathname.endsWith("/_ember/shards")) return Response.json({ ok: true, shards: [{ shard: "org:a" }], next: null });
    // What it says does not matter here: a command may fail on it.
    return Response.json({ ok: false, error: { code: "Stop", message: "stop" } }, { status: 409 });
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});
afterAll(() => {
  process.chdir(cwd);
  rmSync(dir, { recursive: true, force: true });
});

describe("a command that names one shard", () => {
  it.each([
    ["shards inspect", "shards inspect old:a"],
    ["shards accept", "shards accept old:a --by ana --yes"],
    ["restore --list", "restore --shard old:a --list"],
    ["restore --mark", "restore --shard old:a --mark x --env prod"],
    ["export", "export --shard old:a --out x.zip"],
    ["auth events skip", "auth events skip u1 --kind session --app-shard old:a"],
  ])("%s: asks as the catalog says, and with --unlisted past it", async (_, line) => {
    const run = (args: string[]) => main([...args, "--url", "http://127.0.0.1:1"]).catch(() => 1);
    await run(line.split(" "));
    expect([said.length > 0, said.includes(true)]).toEqual([true, false]);
    said = [];
    await run([...line.split(" "), "--unlisted"]);
    expect([said.length > 0, said.includes(false)]).toEqual([true, false]);
  });

  // These look the name up themselves, in the same catalog: what `--force` lets through, the runtime must not stop.
  it.each(["due ls --shard old:a", "due arm --shard old:a", "due retry --shard old:a --index a.b --all", "cold status old:a", "shards upgrade old:a --dry-run"])("%s --force", async (line) => {
    const run = (args: string[]) => main([...args, "--url", "http://127.0.0.1:1"]).catch(() => 1);
    await run(line.split(" "));
    expect(said).toEqual([]);
    await run([...line.split(" "), "--force"]);
    expect([said.length > 0, said.includes(false)]).toEqual([true, false]);
  });
});

it("the functions of `migrations` and `e2ee`, and the walk of an index build: past it for a list, and for one shard when told so", async () => {
  const t = { url: "http://127.0.0.1:1", adminToken: "admin" };
  for (const call of [adminRun, adminCall]) {
    for (const o of [{}, { unlisted: true }, { all: true }]) await call({ ...t, ...o }, "m:f", {}, "old:a").catch(() => undefined);
  }
  expect(said).toEqual([false, true, true, false, true, true]);
  said = [];
  await askShard(t, [], "old:a");
  expect(said).toEqual([true]);
});
