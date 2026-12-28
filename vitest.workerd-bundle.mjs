import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { SourceMap } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { rolldown } from "rolldown";

/*
 * The code under test as one file, for the suites using @cloudflare/vitest-plugin.
 *
 * Each test file has a workerd of its own, and Vitest hands a workerd its modules one at a time: a request over a
 * WebSocket for each of the thousand or so modules of a Worker with Better Auth, about 5 s for each file, whatever it
 * tests. Here the sources of the packages and their npm dependencies are built once for the run into one ES module, which
 * workerd loads by itself. The files under test/ are still loaded by Vitest, as before.
 *
 * What stays the same:
 * - One instance of each module. A module that a test file imports is an entry of the build: a small file that exports it
 *   from the one chunk. An import that is not an entry fails the run; it never becomes a second copy.
 * - What a test file sees of a module. Vitest loads these small files itself, as it loads the test files: of a module that
 *   workerd loads by itself it adds the properties of the default export to the others, and a test would see exports that
 *   are not there. The chunk has no default export.
 * - The order in which modules run, and that a dynamic `import()` runs its module only when it is reached
 *   (`strictExecutionOrder`). Nothing is removed from a module (no tree shaking) and no name changes.
 * - Which file an import means: Vite resolves each one, with the config's own conditions and aliases.
 * - A project's `define`s: the plugin sets them on `globalThis` in workerd, so the build does not see them.
 *
 * What does not, and fails the run instead of passing for nothing: `vi.mock` and `vi.doMock` of what the build has or imports,
 * and `vi.resetModules`, which reach only what Vitest loads (`refuseMocks`); and `vi.spyOn` of a module's namespace, which is
 * frozen. Spy on a prototype or an object, or run the test in a config without this plugin.
 *
 * What differs and changes no result: a namespace has its keys in the order of the alphabet, and not a name that two
 * `export *` both bring, as the ES specification says (Vitest: the order of the source, and the first of the two). Nothing can
 * be added to it. An `error.stack` that the code reads itself has places in the build.
 *
 * Nothing is kept from one run to the next, so nothing can be stale: each run builds into a directory of its own (under
 * a second) and removes it, and those of runs that were killed. There is no build in watch mode, where the sources change
 * under a running Vitest, nor for `vitest related` and `--changed`, which look for the sources among the modules that Vitest loads.
 */

const CHUNK = "ember-code.mjs";
/**
 * What Vitest has workerd load for the chunk: the plugin adds a query to its name, and workerd takes a file with another query
 * for another module. So the query is on this file, which only exports the chunk, and the chunk has the one name that its
 * own `import()`s of the small files lead to.
 */
const LOADER = "ember-code-loader.mjs";

/** For `cloudflareTest({ miniflare: { modulesRules: [bundleRule] } })`: workerd loads the build's one chunk by itself. */
export const bundleRule = { type: "ESModule", include: [`**/${LOADER}`], fallthrough: true };

/** The chunk's first line: whatever leads to it by another name fails the run, and does not get a second copy of every module. */
const ONCE = `{ const once = Symbol.for("ember-code"); if (globalThis[once]) throw new Error("vitest.workerd-bundle.mjs: the build was loaded twice"); globalThis[once] = true; }`;

/** What workerd has, or Vitest has loaded in it. */
const EXTERNAL = /^(?:cloudflare|workerd|node):|^vitest(?:\/|$)|^@vitest\//;
const RUNNER = /\/node_modules\/(?:\.bun\/[^/]+\/node_modules\/)?(?:vitest|@vitest|@cloudflare\/vitest-plugin)\//;
const OURS = { ember: "workerd-bundle" };
/** The directory of a build, with the process that it is of. */
const DIR = /^ember-code-(\d+)-/;

const fileOf = (id) => id.split("?")[0];

/**
 * @param {object} [options]
 * @param {RegExp} [options.inline] Files that Vitest goes on loading one by one, next to those under test/.
 * @param {string[]} [options.also] Files (from the config's directory) that a test imports by a computed path, which the
 *   search for imports cannot see.
 */
export function workerdBundle({ inline, also = [] } = {}) {
  const projects = new Set();
  let built;
  /** The place in the sources of a frame in the build. */
  let at;
  const bundled = (file) => (file.includes("/node_modules/") ? !RUNNER.test(file) : /\/packages\/[^/]+\/src\//.test(file)) && !inline?.test(file);

  return {
    name: "ember-workerd-bundle",
    enforce: "pre",
    configureVitest({ vitest, project }) {
      if (vitest.config.watch || vitest.config.related || vitest.config.changed) return;
      projects.add(project);
      const { onStackTrace } = project.config;
      project.config.onStackTrace = (error, frame) => {
        if (at) Object.assign(frame, at(frame));
        return onStackTrace?.(error, frame);
      };
    },
    resolveId: {
      order: "pre",
      async handler(id, importer, options) {
        if (id === `./${CHUNK}` && importer) return { id: path.join(path.dirname(fileOf(importer)), LOADER) };
        // What Vitest and the plugin import for themselves is theirs.
        if (importer?.includes("/node_modules/")) return;
        if (projects.size === 0 || options.custom?.ember || id.startsWith("\0") || EXTERNAL.test(id)) return;
        const resolved = await this.resolve(id, importer, { ...options, custom: { ...options.custom, ...OURS }, skipSelf: true });
        if (!resolved || resolved.external || resolved.id !== fileOf(resolved.id)) return resolved;
        if (!path.isAbsolute(resolved.id) || !bundled(resolved.id) || (importer && bundled(fileOf(importer)))) return resolved;
        const { dir, entries } = await (built ??= build(this, projects, bundled, also).then((build) => ((at = build.at), build)));
        const name = entries.get(resolved.id);
        if (name === undefined) {
          throw new Error(`vitest.workerd-bundle.mjs: ${importer ?? "a test"} imports ${resolved.id}, which is not in the build, and a second copy of it would have a state of its own. Is the import's path computed? Name the file in \`also\`.`);
        }
        return { id: path.join(dir, `${name}.mjs`) };
      },
    },
  };
}

/** The modules of the build that the test files import, themselves or through files that are not in it. */
async function entriesOf(ctx, projects, bundled, also) {
  const entries = new Set();
  const seen = new Set();
  const search = async (file) => {
    if (seen.has(file)) return;
    seen.add(file);
    // Also finds what looks like an import in a comment or a type: an entry too many costs nothing.
    const source = readFileSync(file, "utf8");
    await refuseMocks(ctx, file, source, bundled);
    const imports = new Set([...source.matchAll(/\b(?:from|import)\s*\(?\s*(["'])([^"'\n]+)\1/g)].map((m) => m[2]));
    await Promise.all(
      [...imports].map(async (id) => {
        if (EXTERNAL.test(id)) return;
        const resolved = await ctx.resolve(id, file, { custom: OURS, skipSelf: true });
        if (!resolved || resolved.external || !path.isAbsolute(resolved.id) || resolved.id !== fileOf(resolved.id)) return;
        if (bundled(resolved.id)) entries.add(resolved.id);
        else if (/\.[cm]?[jt]sx?$/.test(resolved.id) && !RUNNER.test(resolved.id)) await search(resolved.id);
      }),
    );
  };
  const files = await Promise.all([...projects].map(async (project) => [...(await project.globTestFiles()).testFiles, ...project.config.setupFiles, ...also.map((file) => path.resolve(project.config.root, file))]));
  await Promise.all(files.flat().map((file) => search(file)));
  return new Map([...entries].sort().map((file, i) => [file, `${i}-${path.basename(file).replace(/\W/g, "_")}`]));
}

/** A mock that would reach the test's own import of a module, and not the code under test, is an error. (Also in a comment: say it in other words.) */
async function refuseMocks(ctx, file, source, bundled) {
  for (const { 1: call, 3: id, index } of source.matchAll(/\b(?:vi|vitest)\s*\.\s*(mock|doMock|resetModules)\s*(?:<[^;]*?>\s*)?\(\s*(?:import\s*\(\s*)?(?:(["'`])([^"'`\n]+)\2)?/g)) {
    // (A path that is computed may be any module's.)
    const resolved = id === undefined || EXTERNAL.test(id) ? null : await ctx.resolve(id, file, { custom: OURS, skipSelf: true });
    if (resolved && !resolved.external && !bundled(fileOf(resolved.id))) continue;
    const line = source.slice(0, index).split("\n").length;
    throw new Error(
      `vitest.workerd-bundle.mjs: ${file}:${line}: vi.${call}(${id === undefined ? "" : JSON.stringify(id)}) does not reach the code under test, which workerd loads as one file. ` +
        (call === "resetModules" ? "Put what needs new modules in a test file of its own." : "Use vi.spyOn on a prototype or an object, or run the test in a config without workerdBundle()."),
    );
  }
}

/** Removes the builds of runs that were killed: their process is gone, or its number is another's by now. */
function removeLeft() {
  for (const name of readdirSync(tmpdir())) {
    const pid = Number(DIR.exec(name)?.[1]);
    if (!pid) continue;
    const dir = path.join(tmpdir(), name);
    try {
      if (Date.now() - statSync(dir).mtimeMs < 24 * 3_600_000) process.kill(pid, 0);
      else rmSync(dir, { recursive: true, force: true });
    } catch (e) {
      // (EPERM: the process of another user. ENOENT: another run was faster.)
      if (e.code === "ESRCH") rmSync(dir, { recursive: true, force: true });
    }
  }
}

async function build(ctx, projects, bundled, also) {
  const entries = await entriesOf(ctx, projects, bundled, also);
  removeLeft();
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), `ember-code-${process.pid}-`)));
  process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
  const bundle = await rolldown({
    input: Object.fromEntries([...entries].map(([file, name]) => [name, file])),
    platform: "neutral",
    treeshake: false,
    checks: { ineffectiveDynamicImport: false },
    plugins: [
      {
        name: "vite-resolve",
        async resolveId(id, importer, { kind }) {
          if (importer === undefined) return id;
          if (EXTERNAL.test(id)) return { id, external: true };
          const resolved = await ctx.resolve(id, importer, { custom: OURS, skipSelf: true, kind });
          if (!resolved?.external) return resolved && { id: resolved.id };
          return { id: EXTERNAL.test(resolved.id) ? resolved.id : `node:${resolved.id}`, external: true };
        },
      },
    ],
  });
  await bundle.write({
    dir,
    format: "esm",
    entryFileNames: "[name].mjs",
    chunkFileNames: CHUNK,
    codeSplitting: { groups: [{ name: "code", test: () => true }] },
    strictExecutionOrder: true,
    keepNames: true,
    sourcemap: true,
    // A line of its own: Vite's module runner takes 62 columns off a place in the first line of a file, for what old versions
    // of Node put there.
    postBanner: ({ isEntry }) => (isEntry ? "" : `${ONCE}\n`),
    // In a small file that Vitest loads: `vi.spyOn` of a namespace throws, since the code under test would not see the spy.
    postFooter: ({ isEntry }) => (isEntry ? 'if (typeof __vite_ssr_exports__ === "object") Object.freeze(__vite_ssr_exports__);' : ""),
    // Spaces and comments only: half of what each workerd would read.
    comments: false,
    minify: { compress: false, mangle: false, codegen: { removeWhitespace: true } },
  });
  await bundle.close();
  writeFileSync(path.join(dir, LOADER), `export * from "./${CHUNK}";\n`);
  return { dir, entries, at: placeIn(path.join(dir, CHUNK)) };
}

/**
 * What Vitest does by itself, but workerd leaves out the first slash of its own modules' paths, so Vitest looks for the
 * file under the working directory.
 * @returns {(frame: { file: string, line: number, column: number }) => { file: string, line: number, column: number, method?: string } | undefined}
 */
function placeIn(code) {
  let map;
  return ({ file, line, column }) => {
    if (!fileOf(file).endsWith(code)) return;
    map ??= new SourceMap(JSON.parse(readFileSync(`${code}.map`, "utf8")));
    const { originalSource, originalLine, originalColumn } = map.findEntry(line - 1, column - 1);
    if (originalSource === undefined) return;
    return { file: path.resolve(path.dirname(code), originalSource), line: originalLine + 1, column: originalColumn + 1 };
  };
}
