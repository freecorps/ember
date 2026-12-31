// A chain of functions that is too long to follow (#763): `f1` awaits `f0`, `f2` awaits `f1`, and so on. Each conversion runs in a Node of
// its own with the stack that the CLI has: that of a Vitest worker holds some thousands of them.
import { execFile } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { TMP } from "./helpers.ts";

type Files = Record<string, string>;
interface Converted { manual: Array<{ file: string; message: string }>; notConverted: string[]; plain: string }
const root = join(TMP, `migrate-chains-${process.pid}`);
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** Node's own, in KB. */
const STACK = 984;
async function convert(name: string, apps: Record<string, Files>, stack = STACK): Promise<Record<string, Converted>> {
  mkdirSync(join(root, name), { recursive: true });
  const at = join(root, name, "apps.json");
  writeFileSync(at, JSON.stringify(apps));
  const flags = [`--stack-size=${stack}`, "--experimental-transform-types", "--no-warnings", "--conditions=@freecorps/ember-source"];
  const { stdout } = await promisify(execFile)(process.execPath, [...flags, fileURLToPath(new URL("./fixtures/chains-convert.ts", import.meta.url)), at], { maxBuffer: 1 << 28 });
  return JSON.parse(stdout) as Record<string, Converted>;
}

/** How `f3` calls `f2`. */
const FORMS: Record<string, (i: number) => string> = {
  "with nothing else": (i) => `async function f${i}(x: Box): Promise<string> { return await f${i - 1}(x); }`,
  "in the arguments of a call that is left under way": (i) => `async function f${i}(x: Box): Promise<string> { void note(await f${i - 1}(x)); return x.at; }`,
  "in a loop, a condition and a callback": (i) => `async function f${i}(x: Box): Promise<string> { for (const k of [1, 2]) { if (k > 1) { return (await Promise.all([1].map(async (n) => { if (n) { return await f${i - 1}(x); } return ""; })))[0]!; } } return x.at; }`,
  "as members of an object": (i) => `const k${i} = { go: async (x: Box): Promise<string> => { void note(await k${i - 1}.go(x)); return x.at; } };\nconst f${i} = async (x: Box): Promise<string> => await k${i}.go(x);`,
  "each of two that call each other": (i) => `async function f${i}(x: Box): Promise<string> { void note(x.at ? await f${i - 1}(x) : await g${i}(x)); return x.at; }\nasync function g${i}(x: Box): Promise<string> { return await f${i}(x); }`,
};
const TYPE = "export interface Box { at: string }\nexport const note = async (x: string): Promise<void> => { await null; void x; };\n";
const HASH = 'const encoder = new TextEncoder();\nexport async function hash(text: string): Promise<string> { return [...new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(text)))].join("."); }\n';
const F0 = "async function f0(x: Box): Promise<string> { return x.at; }\nconst k0 = { go: f0 };\n";
const IMPORTS = 'import { note, type Box } from "./box";\n';
const PLAIN = 'import { query } from "./_generated/server";\nexport const list = query({ args: {}, handler: async (ctx) => await ctx.db.query("notes").collect() });\n';
/** (What `s` has is read after a wait: whether what the chain left running may change it is asked.) */
const ask = (n: number, from: string) => `import { action } from "./_generated/server";\nimport { hash } from "./hash";\nimport { f${n} } from "./${from}";\nexport const ask = action({ args: {}, handler: async () => { const s = { at: "a" }; const p = await f${n}(s); const key = await hash("t"); return key + s.at + p; } });\n`;
const REST = { "box.ts": TYPE, "hash.ts": HASH, "plain.ts": PLAIN };
const chain = (n: number, form: (i: number) => string): Files => ({ ...REST, "chain.ts": `${IMPORTS}${F0}${Array.from({ length: n }, (_, i) => form(i + 1)).join("\n")}\nexport { f${n} };\n`, "ask.ts": ask(n, "chain") });
const all = (n: number) => Object.fromEntries(Object.entries(FORMS).map(([name, form]) => [name, chain(n, form)]));
/** 50 functions in each file. */
const inFiles = (n: number): Files => {
  const file = (k: number) => `${IMPORTS}${k ? `import { f${k * 50} } from "./c${k}";\n` : F0}${Array.from({ length: 50 }, (_, i) => FORMS["with nothing else"]!(k * 50 + i + 1)).join("\n")}\nexport { f${k * 50 + 50} };\n`;
  return { ...REST, ...Object.fromEntries(Array.from({ length: n / 50 }, (_, k) => [`c${k + 1}.ts`, file(k)])), "ask.ts": ask(n, `c${n / 50}`) };
};

describe("a chain of functions that is too long to follow", () => {
  let long: Record<string, Converted>, short: Record<string, Converted>, small: Record<string, Converted>, files: Record<string, Converted>;
  beforeAll(async () => {
    const LEFT = "in the arguments of a call that is left under way";
    [long, short, small, files] = await Promise.all([convert("long", all(850)), convert("short", all(50)), convert("small", { left: chain(150, FORMS[LEFT]!) }, STACK / 2), convert("files", { files: inFiles(900) })]);
  }, 120_000);

  const isNamed = (r: Converted) => {
    expect([r.manual.map((f) => f.file), r.notConverted]).toEqual([["chain.ts"], ["chain.ts"]]);
    expect(r.manual[0]!.message).toMatch(/\(a chain of functions that call each other is too long to follow: \w+ \(chain\.ts:\d+\) calls one that calls another, and so on, \d+ deep\).* Make the chain shorter/);
    expect(r.manual[0]!.message).not.toContain("fault of the codemod");
    expect(r.plain).toMatch(/handler: \(ctx\) => \(?ctx\.db/);
  };
  it.each(Object.keys(FORMS))("is an item that names a function, and the rest converts: %s", (name) => isNamed(long[name]!));
  it("is cut where it is shorter than the limits and the stack ran out all the same", () => isNamed(small.left!));
  it.each(Object.keys(FORMS))("converts where the stack holds it: %s", (name) => {
    expect([short[name]!.manual, short[name]!.notConverted]).toEqual([[], []]);
  });
  it("may go through many files: only those where it gets too long are left out", () => {
    expect(files.files!.manual.map((f) => f.file).sort()).toEqual(["c12.ts", "c16.ts", "c4.ts", "c8.ts"]);
    expect(files.files!.plain).toMatch(/handler: \(ctx\) => \(?ctx\.db/);
  });
});
