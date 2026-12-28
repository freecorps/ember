// What starting the CLI loads. The published CLI is one file (`buildCli` in scripts/build.ts), so every static import
// of a package runs with every command, `ember --help` too, wherever it is in packages/cli: `await import("./x.ts")`
// puts off x.ts, not the packages x.ts imports. Better Auth is ~300 modules: only codegen loads it, and with import().
import { spawn } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import * as esbuild from "esbuild";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { cliBundle } from "../scripts/bundle.ts";
import { cleanup, sampleProject, TMP } from "./helpers.ts";

const ROOT = resolve(import.meta.dirname, "../../..");

/** Packages outside the repository that `entry` loads at start-up, each with the file that imports it. */
async function loadedAtStart(entry: string): Promise<Map<string, string>> {
  const { metafile } = await esbuild.build({
    entryPoints: [entry],
    absWorkingDir: ROOT,
    bundle: true,
    write: false,
    metafile: true,
    format: "esm",
    platform: "node",
    target: "node22",
    logLevel: "silent",
    conditions: ["@freecorps/ember-source"],
    // Ember's own packages are followed to what they import; the rest is where the walk stops.
    plugins: [{ name: "npm-external", setup: (b) => void b.onResolve({ filter: /^[^./]/ }, (a) => (a.kind === "entry-point" || a.path.startsWith("@freecorps/") ? undefined : { path: a.path, external: true })) }],
  });
  const out = new Map<string, string>();
  const seen = new Set<string>();
  const visit = (file: string): void => {
    if (seen.has(file)) return;
    seen.add(file);
    // The CLI's own files (the dashboard's too) are one file once built; the other packages stay as published.
    const inCli = (f: string) => /^(packages\/cli|apps)\//.test(f);
    for (const i of metafile.inputs[file]!.imports) {
      const own = inCli(file) && !i.external && inCli(i.path);
      if (i.kind !== "import-statement" && !own) continue;
      if (!i.external) visit(i.path);
      else if (!out.has(i.path)) out.set(i.path, file);
    }
  };
  visit(Object.values(metafile.outputs)[0]!.entryPoint!);
  return out;
}

const betterAuth = (loaded: Map<string, string>) => [...loaded].filter(([p]) => /^@?better-auth(\/|$)/.test(p)).map(([p, by]) => `${p} (${by})`);

it("no command of the published CLI loads Better Auth because of an import another one needs", async () => {
  const loaded = await loadedAtStart(resolve(ROOT, "packages/cli/src/index.ts"));
  expect([...loaded.keys()]).toEqual(expect.arrayContaining(["miniflare", "esbuild"])); // the walk reaches packages
  expect(betterAuth(loaded)).toEqual([]);
}, 30_000);

it("the check sees a package's static import in a file that is itself loaded with import()", async () => {
  const dir = join(TMP, `startup-${process.pid}`);
  mkdirSync(dir, { recursive: true });
  try {
    writeFileSync(join(dir, "main.ts"), 'export const run = () => import("./late.ts");\n');
    const from = async (entry: string) => {
      writeFileSync(join(dir, "late.ts"), `import { RESERVED_AUTH_TABLES } from "${entry}";\nexport const names = RESERVED_AUTH_TABLES;\n`);
      return betterAuth(await loadedAtStart(join(dir, "main.ts")));
    };
    expect(await from("@freecorps/ember-auth")).not.toEqual([]);
    expect(await from("@freecorps/ember-auth/reserved-tables")).toEqual([]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);

describe("the CLI as it is published: its launcher and its one file", () => {
  const dir = join(TMP, `published-${process.pid}`);
  const tmp = (name: string) => {
    const d = join(dir, "tmp", name);
    mkdirSync(d, { recursive: true });
    return d;
  };
  beforeAll(async () => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "package.json"), '{ "type": "module" }');
    cpSync(resolve(import.meta.dirname, "../bin"), join(dir, "bin"), { recursive: true });
    await esbuild.build(cliBundle(join(dir, "dist/index.js")));
    // Says at the end which of the packages below the process has loaded.
    writeFileSync(
      join(dir, "loads.mjs"),
      `import { registerHooks } from "node:module";
       const seen = new Set();
       registerHooks({ load(url, context, next) { const m = /node_modules\\/(typescript|esbuild)\\//.exec(url); if (m) seen.add(m[1]); return next(url, context); } });
       process.on("exit", () => console.error("loaded: " + [...seen].sort().join(" ")));`,
    );
  }, 60_000);
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  /** One command, with `temporary` as the system's folder for temporary files. */
  function ember(args: string[], temporary: string, o: { cwd?: string; before?: string[]; env?: Record<string, string> } = {}): Promise<{ code: number | null; out: string; err: string }> {
    // (Ember's packages are not built here: Node reads their sources, as the launcher of a checkout does.)
    const node = ["--experimental-transform-types", "--no-warnings", "--conditions=@freecorps/ember-source", ...(o.before ?? []).flatMap((b) => ["--import", b])];
    const { NODE_COMPILE_CACHE: _a, NODE_DISABLE_COMPILE_CACHE: _b, NODE_OPTIONS: _c, ...env } = process.env;
    const child = spawn(process.execPath, [...node, join(dir, "bin/ember.js"), ...args], { cwd: o.cwd ?? dir, env: { ...env, TMPDIR: temporary, TEMP: temporary, TMP: temporary, ...o.env }, stdio: ["ignore", "pipe", "pipe"] });
    let [out, err] = ["", ""];
    child.stdout.setEncoding("utf8").on("data", (d: string) => (out += d));
    child.stderr.setEncoding("utf8").on("data", (d: string) => (err += d));
    return new Promise((done, failed) => child.on("error", failed).on("close", (code) => done({ code, out, err })));
  }
  const kept = (temporary: string) => {
    const at = join(temporary, "node-compile-cache");
    return existsSync(at) ? readdirSync(at, { recursive: true }).length : 0;
  };

  it("loads TypeScript for codegen, and for no command because another one needs it; codegen writes the same with what Node kept", async () => {
    const before = [pathToFileURL(join(dir, "loads.mjs")).href];
    const help = await ember(["--help"], tmp("help"), { before });
    expect([help.code, help.err]).toEqual([0, "loaded: esbuild\n"]);
    const project = sampleProject("startup-codegen");
    try {
      const run = async () => {
        rmSync(project.generatedDir, { recursive: true, force: true });
        rmSync(project.stateDir, { recursive: true, force: true });
        const r = await ember(["codegen"], tmp("codegen"), { cwd: project.root, before });
        expect([r.code, r.err]).toEqual([0, "loaded: esbuild typescript\n"]);
        return Object.fromEntries(readdirSync(project.generatedDir, { recursive: true, withFileTypes: true }).filter((f) => f.isFile()).map((f) => join(f.parentPath, f.name)).sort().map((f) => [f, readFileSync(f, "utf8")]));
      };
      const first = await run();
      expect(Object.keys(first).length).toBeGreaterThan(5);
      expect(kept(tmp("codegen"))).toBeGreaterThan(1);
      expect(await run()).toEqual(first);
    } finally {
      cleanup(project);
    }
  }, 60_000);

  it("a TypeScript that does not load stops only the commands that use it, which name its file", async () => {
    const at = join(dir, "node_modules/typescript");
    mkdirSync(join(at, "lib"), { recursive: true });
    const project = sampleProject("startup-broken");
    try {
      writeFileSync(join(at, "package.json"), '{ "name": "typescript", "main": "./lib/typescript.js" }');
      writeFileSync(join(at, "lib/typescript.js"), "var ts = {"); // half a file
      expect((await ember(["--help"], tmp("broken-help"))).code).toBe(0);
      const cut = await ember(["codegen"], tmp("broken-codegen"), { cwd: project.root });
      expect([cut.code, cut.err]).toEqual([1, `ember: TypeScript did not load (${join(at, "lib/typescript.js")}): Unexpected end of input\n`]);
      rmSync(join(at, "lib"), { recursive: true });
      const none = await ember(["codegen"], tmp("broken-codegen"), { cwd: project.root });
      expect([none.code, none.err]).toEqual([1, expect.stringContaining("Cannot find package")]); // Node's own words
    } finally {
      rmSync(at, { recursive: true, force: true });
      cleanup(project);
    }
  }, 60_000);

  it("a command works the same whatever becomes of the folder for compiled code", async () => {
    const js = (code: string) => `data:text/javascript,${encodeURIComponent(code)}`;
    const usual = await ember(["--help"], tmp("usual"));
    expect([usual.code, usual.err]).toEqual([0, ""]);
    expect(usual.out).toContain("ember <command>");
    expect(kept(tmp("usual"))).toBeGreaterThan(1);

    const notAFolder = tmp("not-a-folder");
    writeFileSync(join(notAFolder, "node-compile-cache"), "");
    const closed = tmp("closed");
    chmodSync(closed, 0o500);
    // What a disk that filled up leaves, or another program: files with the right names and not the right content.
    const broken = tmp("broken");
    cpSync(join(tmp("usual"), "node-compile-cache"), join(broken, "node-compile-cache"), { recursive: true });
    for (const f of readdirSync(join(broken, "node-compile-cache"), { recursive: true, withFileTypes: true }).filter((x) => x.isFile())) {
      const at = join(f.parentPath, f.name);
      const text = readFileSync(at);
      writeFileSync(at, f.name < "8" ? text.subarray(0, text.length / 2) : Buffer.alloc(text.length, 7));
    }
    const off = tmp("off");
    const same = await Promise.all([
      ember(["--help"], tmp("usual")),
      ember(["--help"], notAFolder),
      ember(["--help"], join(dir, "tmp", "missing", "folder")),
      ember(["--help"], closed),
      ember(["--help"], broken),
      ember(["--help"], off, { env: { NODE_DISABLE_COMPILE_CACHE: "1" } }),
      ember(["--help"], tmp("early"), { before: [js('import m from "node:module"; delete m.enableCompileCache;')] }),
      ember(["--help"], tmp("throws"), { before: [js('import m from "node:module"; m.enableCompileCache = () => { throw new Error("no"); };')] }),
      // Two at once, into the same new folder.
      ember(["--help"], tmp("two")),
      ember(["--help"], tmp("two")),
    ]);
    chmodSync(closed, 0o700);
    for (const r of same) expect(r).toEqual(usual);
    expect([kept(off), kept(tmp("early")), kept(tmp("throws"))]).toEqual([0, 0, 0]);
    expect(kept(tmp("two"))).toBeGreaterThan(1);
  }, 60_000);
});
