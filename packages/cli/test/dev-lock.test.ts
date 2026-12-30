// One `ember dev` at a time over a local state (#1038): the second says where the first is and touches nothing; a session that is gone, however
// it ended, holds nothing.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, expect, it } from "vitest";
import { projectFrom, validateConfig, type Project } from "../src/config.ts";
import { dev } from "../src/dev.ts";
import { devLockFile, DevRunningError, lockDev } from "../src/dev-lock.ts";
import { TMP } from "./helpers.ts";

const root = join(TMP, `dev-lock-${process.pid}`);
afterAll(() => rmSync(root, { recursive: true, force: true }));

let k = 0;
function repo(): Project {
  const dir = join(root, `p${k++}`);
  mkdirSync(dir, { recursive: true });
  return projectFrom(dir, validateConfig({ project: "devlock", compatibilityDate: "2026-10-01", environments: { prod: {} } }));
}

it("the second session says where the first one answers, and stops before it touches anything", async () => {
  const p = repo();
  const first = await lockDev(p);
  first.at(new URL("http://127.0.0.1:8787/"));
  const lines: string[] = [];
  const second = await dev(p, { port: 0, log: (l) => lines.push(l) }).catch((e: unknown) => e);
  expect(second).toBeInstanceOf(DevRunningError);
  expect((second as Error).message).toMatch(new RegExp(`is running at http://127\\.0\\.0\\.1:8787/ \\(process ${process.pid}, since .*Z\\)`));
  expect((second as Error).message).not.toMatch(/delete/i);
  expect(lines).toEqual([]);
  expect(existsSync(join(p.stateDir, "state"))).toBe(false);
  expect(existsSync(join(p.dir, "_generated"))).toBe(false);
  first.release();
}, 20_000);

it("a session that failed to start, or that ends, leaves the state to the next one", async () => {
  const p = repo();
  // (No ember/ directory: it does not build.)
  await expect(dev(p, { port: 0, log: () => {} })).rejects.not.toBeInstanceOf(DevRunningError);
  const first = await lockDev(p, 0);
  const next = lockDev(p);
  first.release();
  (await next).release();
  // Each project has its own.
  const [a, b] = [await lockDev(p, 0), await lockDev(repo(), 0)];
  a.release();
  b.release();
}, 20_000);

it("a session that was killed holds nothing, though its file still names it", async () => {
  const p = repo();
  const code = `import { lockDev } from ${JSON.stringify(pathToFileURL(join(import.meta.dirname, "../src/dev-lock.ts")).href)};
await lockDev(${JSON.stringify({ root: p.root, stateDir: p.stateDir })});
console.log("held");
setInterval(() => {}, 1000);`;
  const child = spawn(process.execPath, ["--conditions=@freecorps/ember-source", "--input-type=module", "-e", code], { stdio: ["ignore", "pipe", "inherit"] });
  await once(child.stdout, "data");
  await expect(lockDev(p, 0)).rejects.toThrow(new RegExp(`\\(process ${child.pid}, `));
  child.kill("SIGKILL");
  await once(child, "exit");
  expect(existsSync(`${devLockFile(p)}.json`)).toBe(true);
  (await lockDev(p, 0)).release();
}, 20_000);
