// The files that the runs of one import share (#837): the lock, with a process that is killed while it holds it, and the order in which a
// replaced file reaches the disk. Two runs of the import itself: import-convex-stops.test.ts and import-convex-delta-stops.test.ts.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { onlyRun, replaceFile } from "../src/import-files.ts";
import { TMP } from "./helpers.ts";

/** What was done to the files, in order. */
const steps: string[] = [];
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  const names = new Map<number, string>();
  const base = (p: unknown) => String(p).split(/[\\/]/).at(-1)!;
  return {
    ...fs,
    openSync: (p: string, ...a: [string]) => {
      const fd = fs.openSync(p, ...a);
      names.set(fd, base(p));
      return fd;
    },
    writeFileSync: (p: string | number, ...a: [string]) => {
      if (typeof p === "number") steps.push(`write ${names.get(p)}`);
      fs.writeFileSync(p, ...a);
    },
    fsyncSync: (fd: number) => {
      steps.push(`flush ${names.get(fd)}`);
      fs.fsyncSync(fd);
    },
    renameSync: (a: string, b: string) => {
      steps.push(`rename ${base(a)} ${base(b)}`);
      fs.renameSync(a, b);
    },
  };
});

const dir = join(TMP, `import-files-${process.pid}`, "import");
const path = join(dir, "convex-x");
beforeEach(() => {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
});
afterAll(() => rmSync(join(dir, ".."), { recursive: true, force: true }));

describe("the lock of a run (#837)", () => {
  it("one at a time, by name; the next one after the end of the first", () => {
    const release = onlyRun(path, "the import of a.zip");
    expect(() => onlyRun(path, "the import of a.zip")).toThrow(`another run of the import of a.zip is going on (process ${process.pid}, since `);
    // Another import has its own.
    onlyRun(join(dir, "convex-y"), "another")();
    release();
    onlyRun(path, "the import of a.zip")();
    expect(readdirSync(dir).sort()).toEqual(["convex-x.lock", "convex-y.lock"]);
  });

  it("a process that is killed leaves no lock behind, whatever its files say", async () => {
    const src = fileURLToPath(new URL("../src/import-files.ts", import.meta.url));
    const child = spawn(process.execPath, ["--input-type=module", "-e", `const { onlyRun } = await import(${JSON.stringify(src)}); globalThis.release = onlyRun(${JSON.stringify(path)}, "it"); console.log("held"); setInterval(() => {}, 1000);`], { stdio: ["ignore", "pipe", "inherit"] });
    const gone = new Promise((r) => child.once("exit", r));
    try {
      await new Promise<void>((r, no) => {
        child.stdout.once("data", () => r());
        child.once("exit", () => no(new Error("the holder ended")));
      });
      expect(() => onlyRun(path, "it")).toThrow(`(process ${child.pid}, since `);
    } finally {
      child.kill("SIGKILL");
      await gone;
    }
    expect(existsSync(`${path}.lock.json`)).toBe(true);
    onlyRun(path, "it")();
  });

  it("a lock that cannot be taken for another reason stops the run too, and says so", () => {
    writeFileSync(`${path}.lock`, "not a database, and longer than the header of one would be: ".repeat(20));
    expect(() => onlyRun(path, "it")).toThrow(/cannot be locked, so another run of this import could go on beside this one: .*Nothing was sent/);
  });
});

it("a replaced file is on disk before it takes the old one's name, and the name after it", () => {
  replaceFile(join(dir, "state.json"), "1");
  steps.length = 0;
  replaceFile(join(dir, "state.json"), "2");
  expect(steps.slice(0, 3)).toEqual(["write state.json.tmp", "flush state.json.tmp", "rename state.json.tmp state.json"]);
  if (process.platform !== "win32") expect(steps.slice(3)).toEqual(["flush import"]);
  expect(readFileSync(join(dir, "state.json"), "utf8")).toBe("2");
});
