import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildTestTasks, defaultSlots, OWN_PATH_TASKS, runScheduled, type CheckTask } from "./check.ts";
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

test("the points browser test and the benchmark tests cache separate results", () => {
  const name = "@freecorps/ember-bench-megatenant";
  const tasks = buildTestTasks([name]);
  expect(tasks.map(t => [t.args.at(-1), t.unit])).toEqual(expect.arrayContaining([
    ["test", `test_rest:${name}`], ["test:browser", `test_browser:${name}`],
  ]));
});

test("the codemod's parts, which take four files at a time by themselves, take here as many as they have slots", () => {
  const parts = OWN_PATH_TASKS.filter((t) => t.unit === "test_codemod");
  expect(parts.length).toBe(2);
  for (const t of parts) expect(t.args).toContain(`--maxWorkers=${t.slots}`);
});

test("no more suites run at once than there are slots, nor more of workerd than its share (#330)", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "ember-slots-"));
  try {
    const log = path.join(dir, "log");
    // Each says when it begins and when it ends, and lasts long enough for one too many to begin beside it.
    const suite = (i: number, more: Partial<CheckTask>): CheckTask => {
      const says = (what: string) => `echo "${what} ${more.slots ?? 1} ${more.workerd ? 1 : 0}" >> "$0"`;
      return { label: `suite ${i}`, cmd: "sh", args: ["-c", `${says("+")}; sleep 0.05; ${says("-")}`, log], weight: i, ...more };
    };
    const tasks = Array.from({ length: 16 }, (_, i) => suite(i, { ...(i % 3 === 0 ? { slots: 2 } : {}), ...(i % 4 !== 0 ? { workerd: true } : {}) }));
    const results = await runScheduled(tasks, { maxSlots: 5, maxWorkerd: 2 });
    expect(results.filter((r) => r.ok).length).toBe(tasks.length);
    let slots = 0;
    let workerd = 0;
    const most = { slots: 0, workerd: 0 };
    for (const line of readFileSync(log, "utf8").trim().split("\n")) {
      const [what, cost, isWorkerd] = line.split(" ");
      const by = (what === "+" ? 1 : -1) * Number(cost);
      slots += by;
      if (isWorkerd === "1") workerd += by;
      most.slots = Math.max(most.slots, slots);
      most.workerd = Math.max(most.workerd, workerd);
    }
    expect(most.slots).toBeLessThanOrEqual(5);
    expect(most.workerd).toBeLessThanOrEqual(2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
