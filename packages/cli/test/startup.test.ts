// What starting the CLI loads. The published CLI is one file (`buildCli` in scripts/build.ts), so every static import
// of a package runs with every command, `ember --help` too, wherever it is in packages/cli: `await import("./x.ts")`
// puts off x.ts, not the packages x.ts imports. Better Auth is ~300 modules: only codegen loads it, and with import().
import { spawn } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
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
  // Homes of users, in the system's temporary folder: who may write to the folders above the repository is not known here.
  const homes = realpathSync(mkdtempSync(join(tmpdir(), "ember-startup-")));
  const tmp = (name: string) => {
    const d = join(homes, name);
    mkdirSync(d, { recursive: true, mode: 0o700 });
    return d;
  };
  beforeAll(async () => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "package.json"), '{ "type": "module" }');
    cpSync(resolve(import.meta.dirname, "../bin"), join(dir, "bin"), { recursive: true });
    const file = join(dir, "dist/index.js");
    await esbuild.build(cliBundle(file));
    // Its one difference from the published file: codegen reads the sources of Ember's packages, which have no dist/ before a build.
    const [before, after, ...more] = readFileSync(file, "utf8").split("FROM_SOURCE ? [SOURCE_CONDITION] : []");
    if (after === undefined || more.length) throw new Error("SOURCE_CONDITIONS (src/source.ts) is not once in the bundle as it is looked for here");
    writeFileSync(file, `${before}[SOURCE_CONDITION]${after}`);
    // Says at the end which of the packages below the process has loaded.
    writeFileSync(
      join(dir, "loads.mjs"),
      `import { registerHooks } from "node:module";
       const seen = new Set();
       registerHooks({ load(url, context, next) { const m = /node_modules\\/(typescript|esbuild)\\//.exec(url); if (m) seen.add(m[1]); return next(url, context); } });
       process.on("exit", () => console.error("loaded: " + [...seen].sort().join(" ")));`,
    );
  }, 60_000);
  afterAll(() => [dir, homes].forEach((d) => rmSync(d, { recursive: true, force: true })));

  /** One command of the user whose home is `home`, not in CI. */
  function ember(args: string[], home: string, o: { cwd?: string; before?: string[]; env?: Record<string, string> } = {}): Promise<{ code: number | null; out: string; err: string }> {
    // (Ember's packages are not built here: Node reads their sources, as the launcher of a checkout does.)
    const node = ["--experimental-transform-types", "--no-warnings", "--conditions=@freecorps/ember-source", ...(o.before ?? []).flatMap((b) => ["--import", b])];
    const { NODE_COMPILE_CACHE: _a, NODE_DISABLE_COMPILE_CACHE: _b, NODE_OPTIONS: _c, CI: _d, XDG_CACHE_HOME: _e, ...env } = process.env;
    const child = spawn(process.execPath, [...node, join(dir, "bin/ember.js"), ...args], { cwd: o.cwd ?? dir, env: { ...env, HOME: home, LOCALAPPDATA: join(home, ".cache"), ...o.env }, stdio: ["ignore", "pipe", "pipe"] });
    let [out, err] = ["", ""];
    child.stdout.setEncoding("utf8").on("data", (d: string) => (out += d));
    child.stderr.setEncoding("utf8").on("data", (d: string) => (err += d));
    return new Promise((done, failed) => child.on("error", failed).on("close", (code) => done({ code, out, err })));
  }
  const OWN = ".cache/freecorps-ember/compile-cache";
  /** How much Node keeps in a folder. */
  const kept = (at: string) => (existsSync(at) ? readdirSync(at, { recursive: true }).length : 0);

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
      expect(kept(join(tmp("codegen"), OWN))).toBeGreaterThan(1);
      expect(await run()).toEqual(first);
    } finally {
      cleanup(project);
    }
  }, 60_000);

  it("only `ember import` needs node:sqlite, which Node has from 22.13 on, and it says so (#978)", async () => {
    const before = [`data:text/javascript,${encodeURIComponent('import { registerHooks } from "node:module"; registerHooks({ resolve(s, c, next) { if (s === "node:sqlite") throw new Error("No such built-in module: node:sqlite"); return next(s, c); } });')}`];
    expect(await ember(["--help"], tmp("no-sqlite"), { before })).toMatchObject({ code: 0, err: "" });
    const project = sampleProject("startup-sqlite");
    try {
      writeFileSync(join(project.dir, "import.config.ts"), 'import { defineImport } from "@freecorps/ember-server";\nexport default defineImport({ route: () => "global:main" });\n');
      expect(await ember(["codegen"], tmp("no-sqlite"), { cwd: project.root, before })).toMatchObject({ code: 0, err: "" });
      const r = await ember(["import", "convex", "--from-deployment", "https://x.convex.cloud", "--url", "http://127.0.0.1:1"], tmp("no-sqlite"), { cwd: project.root, before, env: { EMBER_ADMIN_TOKEN: "t", CONVEX_DEPLOY_KEY: "k" } });
      expect([r.code, r.err]).toEqual([1, expect.stringMatching(/^ember: ember import keeps its state with node:sqlite, which this Node \(v[\d.]+\) does not have: use Node 22\.13 or later/)]);
    } finally {
      cleanup(project);
    }
  }, 60_000);

  it("codegen loads TypeScript before the app's code, which may change what TypeScript looks at when it loads", async () => {
    const project = sampleProject("startup-process");
    try {
      const messages = join(project.dir, "messages.ts");
      writeFileSync(messages, `import "./browser";\n${readFileSync(messages, "utf8")}`);
      writeFileSync(join(project.dir, "browser.ts"), "const { process } = globalThis as unknown as { process: { browser?: boolean; nextTick?: unknown } };\nprocess.browser = true;\ndelete process.nextTick;\n");
      for (const args of [["codegen"], ["codegen", "--check"]]) {
        const r = await ember(args, tmp("process"), { cwd: project.root });
        expect([r.code, r.err], args.join(" ")).toEqual([0, ""]);
      }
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
      expect([project.generatedDir, project.stateDir].map((d) => existsSync(d))).toEqual([false, false]); // and nothing is written
    } finally {
      rmSync(at, { recursive: true, force: true });
      cleanup(project);
    }
  }, 60_000);

  const js = (code: string) => `data:text/javascript,${encodeURIComponent(code)}`;
  /** `ember --help` for a new user, whose home `prepare` made: it says what it always says. Returns the home. */
  async function help(name: string, prepare: (home: string) => void = () => {}, o: Parameters<typeof ember>[2] = {}): Promise<string> {
    const home = tmp(name);
    prepare(home);
    const r = await ember(["--help"], home, o);
    expect([r.code, r.err, r.out.includes("ember <command>")], name).toEqual([0, "", true]);
    return home;
  }

  it("keeps the compiled code in a folder that is the user's alone, or where the user says", async () => {
    const [usual, xdg, relative, theirs, theirsInCi] = await Promise.all([
      help("usual"),
      help("xdg", () => {}, { env: { XDG_CACHE_HOME: join(homes, "xdg", "elsewhere") } }),
      help("relative", () => {}, { env: { XDG_CACHE_HOME: "not/absolute" } }),
      help("theirs", () => {}, { env: { NODE_COMPILE_CACHE: join(homes, "theirs", "mine") } }),
      help("theirs-in-ci", () => {}, { env: { NODE_COMPILE_CACHE: join(homes, "theirs-in-ci", "mine"), CI: "true" } }),
    ]);
    expect(kept(join(usual, OWN))).toBeGreaterThan(1);
    for (const d of [".cache", ".cache/freecorps-ember", OWN]) expect(statSync(join(usual, d)).mode & 0o777).toBe(0o700);
    if (process.platform !== "win32") expect([kept(join(xdg, "elsewhere/freecorps-ember/compile-cache")) > 1, existsSync(join(xdg, ".cache"))]).toEqual([true, false]);
    expect(kept(join(relative, OWN))).toBeGreaterThan(1);
    for (const home of [theirs, theirsInCi]) expect([kept(join(home, "mine")) > 1, existsSync(join(home, ".cache"))], home).toEqual([true, false]);
  }, 60_000);

  it("keeps nothing in CI, when Node's switch says so, or when Node cannot", async () => {
    const made = await Promise.all([
      help("ci", () => {}, { env: { CI: "true" } }),
      help("off", () => {}, { env: { NODE_DISABLE_COMPILE_CACHE: "1" } }),
      help("early", () => {}, { before: [js('import m from "node:module"; delete m.enableCompileCache;')] }),
    ]);
    for (const home of made) expect(existsSync(join(home, ".cache")), home).toBe(false);
    await help("throws", () => {}, { before: [js('import m from "node:module"; m.enableCompileCache = () => { throw new Error("no"); };')] });
  }, 60_000);

  it.skipIf(process.platform === "win32")("keeps nothing where another user can write, or in what is another user's", async () => {
    const mode = (at: string, m: number) => (mkdirSync(at, { recursive: true, mode: 0o700 }), chmodSync(at, m));
    const parts = [".cache", ".cache/freecorps-ember", OWN];
    const open = [0o777, 0o770].flatMap((m) => parts.map((at) => help(`open-${m}-${at.split("/").length}`, (h) => (mode(join(h, OWN), 0o700), mode(join(h, at), m)))));
    // The process says it is another user: the home, and all in it, is then somebody else's.
    const other = js("const me = process.geteuid(); process.geteuid = () => me + 1;");
    const refused = await Promise.all([
      ...open,
      help("listed", (h) => mode(join(h, OWN), 0o755)),
      help("home-open", (h) => mode(h, 0o777)),
      help("through-a-link", (h) => (mode(join(h, "shared"), 0o777), symlinkSync(join(h, "shared"), join(h, ".cache")))),
      help("not-ours", (h) => mode(join(h, OWN), 0o700), { before: [other] }),
      help("not-our-home", () => {}, { before: [other] }),
    ]);
    for (const home of refused) expect([kept(join(home, OWN)), kept(join(home, "shared"))], home).toEqual([0, 0]);
    // As with `sudo` in the home of the user: nothing is left there that the user could not write to.
    expect(existsSync(join(homes, "not-our-home", ".cache"))).toBe(false);
    // And the sticky bit is what makes /tmp different: nobody can take away what another put there.
    expect(kept(join(await help("sticky", (h) => mode(join(h, ".cache"), 0o1777)), OWN))).toBeGreaterThan(1);
  }, 60_000);

  it("a command works the same whatever is in the folder's place", async () => {
    const full = await help("full");
    await Promise.all([
      help("full"),
      help("a-file", (h) => writeFileSync(join(h, ".cache"), "")),
      help("closed", (h) => mkdirSync(join(h, ".cache"), { mode: 0o500 })),
      help("no-home", () => {}, { env: { HOME: join(process.execPath, "none") } }),
      // What a disk that filled up leaves, or another program: files with the right names and not the right content.
      help("broken", (h) => {
        cpSync(join(full, ".cache"), join(h, ".cache"), { recursive: true });
        chmodSync(join(h, OWN), 0o700);
        for (const f of readdirSync(join(h, OWN), { recursive: true, withFileTypes: true }).filter((x) => x.isFile())) {
          const at = join(f.parentPath, f.name);
          const text = readFileSync(at);
          writeFileSync(at, f.name < "8" ? text.subarray(0, text.length / 2) : Buffer.alloc(text.length, 7));
        }
      }),
      // Two at once, into the same new folder.
      help("two"),
      help("two"),
    ]);
    expect(kept(join(homes, "two", OWN))).toBeGreaterThan(1);
  }, 60_000);
});
