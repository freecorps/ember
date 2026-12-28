import { expect, test } from "bun:test";
import { buildTestTasks, defaultSlots, OWN_PATH_TASKS } from "./check.ts";
import { readWorkspaces } from "./ci-changes.mjs";

const GiB = 2 ** 30;

test("a machine's slots follow its cpus and its memory, whichever is less", () => {
  expect(defaultSlots(8, 16 * GiB)).toBe(4);
  expect(defaultSlots(16, 32 * GiB)).toBe(8);
  // A machine says a little less than it has.
  expect(defaultSlots(16, 31.2 * GiB)).toBe(8);
  expect(defaultSlots(16, 16 * GiB)).toBe(4);
  expect(defaultSlots(2, 7 * GiB)).toBe(2);
  expect(defaultSlots(64, 256 * GiB)).toBe(12);
});

test("every workspace with tests has a task, and a suite in parts has each part once", () => {
  const workspaces = readWorkspaces();
  const names = workspaces.filter((w: { hasTest: boolean }) => w.hasTest).map((w: { name: string }) => w.name);
  const tasks = buildTestTasks(names, workspaces);
  expect(names.filter((name: string) => !tasks.some((t) => t.label.includes(`(${name}`)))).toEqual([]);
  const parts = new Map<string, string[]>();
  for (const t of tasks) {
    const shard = t.args.find((a) => a.startsWith("--shard="))?.slice(8);
    if (shard) parts.set(t.args[2]!, [...(parts.get(t.args[2]!) ?? []), shard]);
  }
  expect(parts.size).toBeGreaterThan(0);
  for (const shards of parts.values()) expect(shards).toEqual(shards.map((_, i) => `${i + 1}/${shards.length}`));
});

test("the codemod's parts, which take four files at a time by themselves, take here as many as they have slots", () => {
  const parts = OWN_PATH_TASKS.filter((t) => t.unit === "test_codemod");
  expect(parts.length).toBe(2);
  for (const t of parts) expect(t.args).toContain(`--maxWorkers=${t.slots}`);
});
