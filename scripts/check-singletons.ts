// `bun run lint:singletons` (PLAN D16, #221): every stub of a singleton Durable Object (`global:main`, System, Auth)
// in packages/*/src is made by the helpers that count its RPCs: `singletonStub` / `shardStub` in
// packages/runtime/src/stubs.ts, and `authStub` in packages/auth/src/stub.ts (through the runtime's hook). It fails on
//   - a Durable Object id by name (`idFromName`) anywhere else: `idFromName("system")`, `idFromName("auth")`,
//     `idFromName(instance)` (another DO namespace by name would get its own reviewed entry in NAMED_ID_FILES);
//   - `shardStub(…, REPLICATED_SOURCE)` or `shardStub(…, "global:main")` outside stubs.ts (use `singletonStub(env,
//     "global", manifest)`);
//   - a direct `SYSTEM` / `AUTH` namespace `.get(…)` outside the helpers;
// and checks that `SHARD_ENTRY_POINTS` (packages/runtime/src/shard.ts) lists exactly the Shard's public async
// methods, so each one runs in a counting scope.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

export interface Violation {
  file: string;
  line: number;
  message: string;
}

/** Files allowed to make Durable Object ids by name: the counting helpers. */
export const NAMED_ID_FILES: Record<string, string> = {
  "packages/runtime/src/stubs.ts": "shardStub / singletonStub: the runtime's counting helpers",
  "packages/auth/src/stub.ts": "authStub: the Auth DO's stub, through the runtime's counting hook",
};
const STUBS_FILE = "packages/runtime/src/stubs.ts";
export const SHARD_FILE = "packages/runtime/src/shard.ts";

/** The text with comments blanked (strings kept: the rules read their literals). Newlines are kept for line numbers. */
export function stripComments(text: string): string {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const c = text[i]!;
    const n = text[i + 1];
    if (c === "/" && n === "/") {
      while (i < text.length && text[i] !== "\n") i++;
    } else if (c === "/" && n === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) out += text[i++] === "\n" ? "\n" : "";
      i += 2;
    } else if (c === '"' || c === "'" || c === "`") {
      const start = i++;
      while (i < text.length && text[i] !== c) i += text[i] === "\\" ? 2 : 1;
      out += text.slice(start, ++i);
    } else {
      out += c;
      i++;
    }
  }
  return out;
}

const lineOf = (text: string, index: number) => text.slice(0, index).split("\n").length;

/** The argument text of the call whose `(` is at `open` (balanced parentheses). */
function callArgs(text: string, open: number): string {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === "(") depth++;
    else if (text[i] === ")" && --depth === 0) return text.slice(open + 1, i);
  }
  return text.slice(open + 1);
}

/** Violations of the stub rules in one file (`path` relative to the repo root). */
export function checkFile(path: string, text: string): Violation[] {
  const code = stripComments(text);
  const out: Violation[] = [];
  const add = (index: number, message: string) => out.push({ file: path, line: lineOf(code, index), message });
  if (!(path in NAMED_ID_FILES)) {
    for (const m of code.matchAll(/\bidFromName\s*\(/g)) {
      add(m.index, `a Durable Object id by name, idFromName(${callArgs(code, m.index + m[0].length - 1).trim()}): singletons go through singletonStub (packages/runtime/src/stubs.ts) or authStub (packages/auth/src/stub.ts)`);
    }
    for (const m of code.matchAll(/\b(SYSTEM|AUTH)\s*(\]|\))?\s*\.\s*get\s*\(/g)) {
      add(m.index, `a direct ${m[1]} Durable Object stub: use singletonStub(env, "${m[1] === "SYSTEM" ? "system" : "auth"}")`);
    }
  }
  if (path !== STUBS_FILE) {
    for (const m of code.matchAll(/\bshardStub\s*\(/g)) {
      const args = callArgs(code, m.index + m[0].length - 1);
      if (/\bREPLICATED_SOURCE\b|["'`]global:main["'`]/.test(args)) add(m.index, `shardStub(${args.trim()}) makes a global:main stub outside stubs.ts: use singletonStub(env, "global", manifest)`);
    }
  }
  return out;
}

/** The Shard's public async methods (not `private`), from shard.ts. */
export function publicAsyncMethods(shardSource: string): string[] {
  const code = stripComments(shardSource);
  const start = code.search(/export class Shard\b/);
  if (start < 0) return [];
  return [...code.slice(start).matchAll(/^ {2}(?:override )?async ([A-Za-z_$][\w$]*)\s*\(/gm)].map((m) => m[1]!);
}

/** The names in `SHARD_ENTRY_POINTS = [...]`, from shard.ts. */
export function listedEntryPoints(shardSource: string): string[] | null {
  const m = /export const SHARD_ENTRY_POINTS = \[([\s\S]*?)\]/.exec(stripComments(shardSource));
  return m ? [...m[1]!.matchAll(/["']([^"']+)["']/g)].map((x) => x[1]!) : null;
}

/** `SHARD_ENTRY_POINTS` against the Shard's public async methods. */
export function checkEntryPoints(shardSource: string): Violation[] {
  const listed = listedEntryPoints(shardSource);
  if (!listed) return [{ file: SHARD_FILE, line: 1, message: "SHARD_ENTRY_POINTS not found: every Shard entry point must run in a singleton-counting scope" }];
  const methods = publicAsyncMethods(shardSource);
  const out: Violation[] = [];
  for (const m of methods) if (!listed.includes(m)) out.push({ file: SHARD_FILE, line: 1, message: `Shard.${m} is a public async method missing from SHARD_ENTRY_POINTS (its calls would not be counted per operation)` });
  for (const l of listed) if (!methods.includes(l)) out.push({ file: SHARD_FILE, line: 1, message: `SHARD_ENTRY_POINTS lists ${l}, which is not a public async method of Shard` });
  return out;
}

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...sourceFiles(p));
    else if (/\.(ts|tsx|mts|js|mjs)$/.test(name) && !name.endsWith(".d.ts")) out.push(p);
  }
  return out;
}

/** Every violation in packages/*\/src of the repo at `root`. */
export function checkRepo(root: string): Violation[] {
  const out: Violation[] = [];
  for (const pkg of readdirSync(join(root, "packages"))) {
    const src = join(root, "packages", pkg, "src");
    try {
      if (!statSync(src).isDirectory()) continue;
    } catch {
      continue;
    }
    for (const f of sourceFiles(src)) out.push(...checkFile(relative(root, f).split("\\").join("/"), readFileSync(f, "utf8")));
  }
  out.push(...checkEntryPoints(readFileSync(join(root, SHARD_FILE), "utf8")));
  return out;
}

if (import.meta.main) {
  const violations = checkRepo(join(import.meta.dir, ".."));
  if (violations.length) {
    for (const v of violations) console.error(`${v.file}:${v.line}: ${v.message}`);
    console.error(`\nlint:singletons: ${violations.length} problem(s). Singleton stubs go through the counting helpers (PLAN D16, scripts/check-singletons.ts).`);
    process.exit(1);
  }
  console.log("lint:singletons: every singleton stub goes through the counting helpers.");
}
