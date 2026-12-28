import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect } from "vitest";
import { loadProject, type Project } from "../src/config.ts";
import { init } from "../src/init.ts";

/**
 * Scratch projects live under packages/cli/.tmp so `@freecorps/ember-*` resolve through the CLI's node_modules. Each test file has a
 * folder of its own there: those that share a process (vitest.config.ts) have its pid in common, and Node and Vite never load a path anew.
 */
export const TMP = join(fileURLToPath(new URL("../.tmp/", import.meta.url)), basename(expect.getState().testPath ?? "", ".test.ts"), "/");

export function sampleProject(name: string): Project {
  const dir = join(TMP, `${name}-${process.pid}`);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  init({ dir, project: "chat" });
  return loadProject(dir);
}

export function cleanup(project: Project) {
  rmSync(project.root, { recursive: true, force: true });
}

/**
 * The project's `.ember` in memory where the system has a folder for that (Linux), through a link: an import's state file waits for
 * the disk at each commit (fsync), which is not what the tests look at. Returns what removes it.
 */
export function stateInMemory(root: string): () => void {
  if (!existsSync("/dev/shm")) return () => {};
  const dir = mkdtempSync("/dev/shm/ember-state-");
  symlinkSync(dir, join(root, ".ember"));
  return () => rmSync(dir, { recursive: true, force: true });
}
