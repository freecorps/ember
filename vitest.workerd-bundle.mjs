import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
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
 * - The order in which modules run, and that a dynamic `import()` runs its module only when it is reached
 *   (`strictExecutionOrder`). Nothing is removed from a module (no tree shaking) and no name changes.
 * - Which file an import means: Vite resolves each one, with the config's own conditions and aliases.
 * - A project's `define`s: the plugin sets them on `globalThis` in workerd, so the build does not see them.
 *
 * Nothing is kept from one run to the next, so nothing can be stale: each run builds into a directory of its own (under
 * a second) and removes it. In watch mode the sources change under a running Vitest, so there is no build there.
 */

const SUFFIX = ".ember-code.mjs";

/** For `cloudflareTest({ miniflare: { modulesRules: [bundleRule] } })`: workerd loads the build's files by itself. */
export const bundleRule = { type: "ESModule", include: [`**/*${SUFFIX}`], fallthrough: true };

/** What workerd has, or Vitest has loaded in it. */
const EXTERNAL = /^(?:cloudflare|workerd|node):|^vitest(?:\/|$)|^@vitest\//;
const RUNNER = /\/node_modules\/(?:\.bun\/[^/]+\/node_modules\/)?(?:vitest|@vitest|@cloudflare\/vitest-plugin)\//;
const OURS = { ember: "workerd-bundle" };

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
      if (vitest.config.watch) return;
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
        // A module of the build is never asked for here, and what Vitest and the plugin import for themselves is theirs.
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
        return { id: path.join(dir, name + SUFFIX) };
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
    const imports = new Set([...readFileSync(file, "utf8").matchAll(/\b(?:from|import)\s*\(?\s*(["'])([^"'\n]+)\1/g)].map((m) => m[2]));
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

async function build(ctx, projects, bundled, also) {
  const entries = await entriesOf(ctx, projects, bundled, also);
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "ember-code-")));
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
    entryFileNames: `[name]${SUFFIX}`,
    chunkFileNames: "[name].mjs",
    codeSplitting: { groups: [{ name: "code", test: () => true }] },
    strictExecutionOrder: true,
    keepNames: true,
    sourcemap: true,
    // Vite's module runner takes 62 columns off a place in the first line of a file, for what old versions of Node put there.
    postBanner: "// The code starts on the second line.\n",
    // Spaces and comments only: half of what each workerd would read.
    comments: false,
    minify: { compress: false, mangle: false, codegen: { removeWhitespace: true } },
  });
  await bundle.close();
  return { dir, entries, at: placeIn(path.join(dir, "code.mjs")) };
}

/**
 * What Vitest does by itself, but workerd leaves out the first slash of its own modules' paths, so Vitest looks for the
 * file under the working directory.
 * @returns {(frame: { file: string, line: number, column: number }) => { file: string, line: number, column: number, method?: string } | undefined}
 */
function placeIn(code) {
  let map;
  return ({ file, line, column }) => {
    if (!file.endsWith(code)) return;
    map ??= new SourceMap(JSON.parse(readFileSync(`${code}.map`, "utf8")));
    const { originalSource, originalLine, originalColumn } = map.findEntry(line - 1, column - 1);
    if (originalSource === undefined) return;
    return { file: path.resolve(path.dirname(code), originalSource), line: originalLine + 1, column: originalColumn + 1 };
  };
}
