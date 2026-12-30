// Paths on Windows (`src/paths.ts`), on any system: `path.win32` in the place of the one that Node has there.
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix, win32 } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import { resolveToken, wranglerToken } from "../src/deploy/cf.ts";
import { checkRead, FileError } from "../src/migrate/left-out.ts";
import { byPosix, slashed } from "../src/paths.ts";

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));

it("spells a path of Windows as TypeScript does, whatever it was given", () => {
  const p = slashed(win32);
  expect(p.resolve("C:\\app", "convex")).toBe("C:/app/convex");
  expect(p.join("C:/app/convex", "lib\\a.ts")).toBe("C:/app/convex/lib/a.ts");
  expect(p.relative("C:\\app\\convex", "C:/app/convex/lib/a.ts")).toBe("lib/a.ts");
  expect(p.relative("C:/app/convex", "C:/app/shared/a.ts")).toBe("../shared/a.ts");
  expect(p.dirname("C:\\app\\convex\\a.ts")).toBe("C:/app/convex");
  expect([p.isAbsolute("C:/app"), p.isAbsolute("app/a")]).toEqual([true, false]);
});

it("leaves a \\ alone elsewhere: a file may have it in its name", () => {
  expect(slashed(posix).join("/app", "a\\b.ts")).toBe("/app/a\\b.ts");
});

it("sorts files alike on every system: the hash of `ember codegen --check` is over them in this order (#1036)", () => {
  const files = ["lib/authEmail.ts", "lib/auth/x.ts", "lib/Z.ts", "lib.ts"];
  const onWindows = files.map((f) => f.replaceAll("/", "\\"));
  const sorted = [...files].sort(byPosix(posix));
  expect(sorted).toEqual([...files].sort());
  expect([...onWindows].sort(byPosix(win32)).map((f) => f.replaceAll("\\", "/"))).toEqual(sorted);
  // (The order of before, which is what made the hashes differ.)
  expect([...onWindows].sort().map((f) => f.replaceAll("\\", "/"))).not.toEqual(sorted);
});

it("the codemods take their path functions from there, never from Node", () => {
  const src = fileURLToPath(new URL("../src/", import.meta.url));
  const from = ["migrate", "migrate-client"].flatMap((d) => readdirSync(join(src, d)).map((f) => join(d, f)));
  expect(from.length).toBeGreaterThan(50);
  // (`posix` of Node is the same everywhere, and is for paths in the folder.)
  const bad = from.filter((f) => [...readFileSync(join(src, f), "utf8").matchAll(/^import (.*) from "(?:node:)?path(?:\/\w+)?";|\brealpathSync\b/gm)].some((m) => m[1] !== "{ posix }"));
  expect(bad).toEqual([]);
});

it("a file that TypeScript has under another name is not passed over in silence (#1034)", () => {
  const files = new Map([["C:\\app\\convex\\a.ts", "a.ts"], ["C:\\app\\convex\\b.ts", "b.ts"]]);
  expect(() => checkRead("C:\\app\\convex", files, (f) => f.replaceAll("\\", "/"))).toThrow(/read none of the 2 code files in C:\\app\\convex.* is C:\/app\/convex\/a\.ts to TypeScript/);
  let one: unknown;
  try {
    checkRead("/app/convex", new Map([["/app/convex/a.ts", "a.ts"], ["/app/convex/b.ts", "b.ts"]]), (f) => f.replace("b.ts", "B.ts"));
  } catch (e) {
    one = e;
  }
  expect(one).toBeInstanceOf(FileError);
  expect([...(one as FileError).files.keys()]).toEqual(["b.ts"]);
  checkRead("/app/convex", new Map([["/app/convex/a.ts", "a.ts"]]), (f) => f);
  checkRead("/app/convex", new Map(), () => undefined);
});

it("runs npx through a shell on Windows, where it is a .cmd (#1074)", () => {
  expect(wranglerToken("win32")).toMatchObject({ file: "npx.cmd --yes wrangler auth token", args: [], shell: true });
  expect(wranglerToken("linux")).toMatchObject({ file: "npx", args: ["--yes", "wrangler", "auth", "token"], shell: false });
});

it("takes the token of wrangler's login, and says so when npx is not there (#1074)", () => {
  const bin = mkdtempSync(join(tmpdir(), "ember-npx-"));
  dirs.push(bin);
  // (Node says DEP0190 once in a process, at the first such call.)
  const warned = vi.spyOn(process, "emitWarning");
  expect(() => resolveToken({ PATH: bin })).toThrow(process.platform === "win32" ? /`npx wrangler auth token` failed with exit code/ : /npx was not found/);
  // (What wrangler prints before it is no token.)
  if (process.platform === "win32") writeFileSync(join(bin, "npx.cmd"), "@echo off\r\necho a notice\r\necho token-of-%4\r\n");
  else writeFileSync(join(bin, "npx"), '#!/bin/sh\necho a notice\necho "token-of-$4"\n', { mode: 0o755 });
  const env = { ...process.env, PATH: bin, Path: bin, CLOUDFLARE_API_TOKEN: undefined, CF_API_TOKEN: undefined };
  expect(resolveToken(env)).toBe("token-of-token");
  expect(resolveToken({ ...env, CLOUDFLARE_API_TOKEN: "own" })).toBe("own");
  expect(warned).not.toHaveBeenCalled();
  warned.mockRestore();
});
