// The agent skills in `skills/` (`npx skills add freecorps/ember`) say what the packages do. This keeps what can be checked true:
// the frontmatter that the installer reads, the relative links, and the samples. Every `ts`/`tsx` block is a whole file and
// begins with its path (`// ember/tasks.ts`); the blocks of a skill are one app, or of several after `<!-- app: name -->` (until the
// next one, or the end of the file). Each app goes through `ember codegen`, and all through one type check, against the
// packages' sources.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import path from "node:path";

const ROOT = path.resolve(import.meta.dir, "..");
const SKILLS = path.join(ROOT, "skills");
/** What the samples may import besides Ember's own packages, and the workspace whose version of it they are checked with. */
const THIRD_PARTY = {
  "better-auth": "examples/files-auth-jobs",
  react: "examples/files-auth-jobs",
  "react-dom": "examples/files-auth-jobs",
  vite: "examples/files-auth-jobs",
  "@vitejs/plugin-react": "examples/files-auth-jobs",
  "@types/react": "examples/files-auth-jobs",
  "@types/react-dom": "examples/files-auth-jobs",
  "@tanstack/react-query": "packages/react-query",
  "@tanstack/react-start": "examples/tanstack-start",
  "@tanstack/react-router": "examples/tanstack-start",
  vitest: ".",
  "@types/node": ".",
};

const skills = readdirSync(SKILLS).sort();
const pages = skills.flatMap((skill) =>
  readdirSync(path.join(SKILLS, skill), { recursive: true, encoding: "utf8" })
    .filter((f) => f.endsWith(".md"))
    .sort()
    .map((f) => ({ skill, file: `skills/${skill}/${f}`, text: readFileSync(path.join(SKILLS, skill, f), "utf8") })),
);

interface Sample {
  app: string;
  /** Its path in the app, or "" when the block does not begin with one. */
  path: string;
  code: string;
  /** Where its first line stands. */
  page: string;
  line: number;
}

function samplesOf({ skill, file, text }: (typeof pages)[number]): Sample[] {
  const out: Sample[] = [];
  let app = skill;
  let open: { lang: string; line: number; code: string[] } | null = null;
  text.split("\n").forEach((line, i) => {
    const fence = /^```(\w*)/.exec(line);
    if (open) {
      if (!fence) return void open.code.push(line);
      if (/^tsx?$/.test(open.lang)) out.push({ app, path: /^\/\/ ([\w.-]+(?:\/[\w.-]+)*\.tsx?)$/.exec(open.code[0] ?? "")?.[1] ?? "", code: open.code.join("\n"), page: file, line: open.line });
      open = null;
    } else if (fence) open = { lang: fence[1]!, line: i + 2, code: [] };
    else app = /^<!-- app: ([\w-]+) -->$/.exec(line)?.[1] ?? app;
  });
  return out;
}

const samples = pages.flatMap(samplesOf);
const apps = [...new Set(samples.map((s) => s.app))];

describe("the text", () => {
  test.each(skills)("%s: the installer finds it by its name, and an agent by its description", (skill) => {
    const front = /^---\n([\s\S]*?)\n---\n/.exec(readFileSync(path.join(SKILLS, skill, "SKILL.md"), "utf8"))?.[1] ?? "";
    // As YAML: a `: ` in a description without quotes makes the installer skip the skill without a word.
    const { name, description } = Bun.YAML.parse(front) as { name?: unknown; description?: unknown };
    expect(name).toBe(skill);
    expect(skill).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/);
    expect(typeof description).toBe("string");
    // The limit of agentskills.io.
    expect((description as string).length).toBeLessThanOrEqual(1024);
  });

  test("every relative link leads to a file of the same skill, which may be installed alone", () => {
    const broken = pages.flatMap(({ skill, file, text }) =>
      [...text.matchAll(/\]\((?!https?:)([^)#\s]+)(?:#[^)]*)?\)/g)].flatMap(([, link]) => {
        const target = path.resolve(ROOT, path.dirname(file), link!);
        return existsSync(target) && target.startsWith(path.join(SKILLS, skill) + path.sep) ? [] : [`${file}: ${link}`];
      }),
    );
    expect(broken).toEqual([]);
  });

  test("the error codes and the commands exist", () => {
    const sources = (pkg: string) =>
      readdirSync(path.join(ROOT, "packages", pkg, "src"), { recursive: true, encoding: "utf8" })
        .filter((f) => f.endsWith(".ts"))
        .map((f) => readFileSync(path.join(ROOT, "packages", pkg, "src", f), "utf8"))
        .join("\n");
    const code = ["server", "runtime", "client"].map(sources).join("\n");
    // The first cell of each row of the table of errors: `WrongShard: ...`, `TooManyReads`, `no_shard: ...`.
    const codes = pages.filter((p) => p.file.endsWith("/errors.md")).flatMap((p) => [...p.text.matchAll(/^\| (`.*?`) \|/gm)].flatMap(([, cell]) => [...cell!.matchAll(/`([A-Z][a-z]+[A-Z]\w+|[a-z]+_[a-z]+)(?=[:`])/g)].map((m) => m[1]!)));
    expect(codes.filter((c) => !code.includes(`"${c}"`))).toEqual([]);
    const main = readFileSync(path.join(ROOT, "packages/cli/src/main.ts"), "utf8");
    const commands = pages.flatMap((p) => [...p.text.matchAll(/(?:`|^|&& )(?:npx )?ember ([a-z]+)/gm)].map((m) => ({ page: p.file, command: m[1]! })));
    expect(commands).not.toHaveLength(0);
    expect(commands.filter((c) => !main.includes(`case "${c.command}"`) && c.command !== "help")).toEqual([]);
  });

  test("SKILL.md names each of its reference files, or no agent opens it", () => {
    const lost = pages.filter(({ skill, file }) => !file.endsWith("/SKILL.md") && !readFileSync(path.join(SKILLS, skill, "SKILL.md"), "utf8").includes(`](${file.slice(`skills/${skill}/`.length)}`));
    expect(lost.map((p) => p.file)).toEqual([]);
  });

  test("every TypeScript block is a whole file that begins with its path", () => {
    expect(samples.filter((s) => !s.path).map((s) => `${s.page}:${s.line}`)).toEqual([]);
    const seen = new Map<string, Sample>();
    const twice: string[] = [];
    for (const s of samples) {
      const key = `${s.app}/${s.path}`;
      const first = seen.get(key);
      if (first) twice.push(`${s.page}:${s.line} and ${first.page}:${first.line}: ${key} (begin another app with <!-- app: name -->)`);
      seen.set(key, s);
    }
    expect(twice).toEqual([]);
  });
});

describe("the samples", () => {
  let dir = "";
  beforeAll(() => {
    dir = realpathSync(mkdtempSync(path.join(tmpdir(), "ember-skills-")));
    const link = (name: string, target: string) => {
      const at = path.join(dir, "node_modules", name);
      mkdirSync(path.dirname(at), { recursive: true });
      symlinkSync(target, at);
    };
    for (const pkg of readdirSync(path.join(ROOT, "packages"))) {
      const manifest = path.join(ROOT, "packages", pkg, "package.json");
      if (existsSync(manifest)) link((JSON.parse(readFileSync(manifest, "utf8")) as { name: string }).name, path.dirname(manifest));
    }
    for (const [name, workspace] of Object.entries(THIRD_PARTY)) link(name, realpathSync(path.join(ROOT, workspace, "node_modules", name)));
    const write = (file: string, text: string) => {
      mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      writeFileSync(path.join(dir, file), text);
    };
    write("package.json", `{ "type": "module" }`);
    write("vitest.config.ts", `export { sourceResolve as default } from ${JSON.stringify(path.join(ROOT, "vitest.shared.mjs"))};\n`);
    for (const app of apps) write(`${app}/ember.json`, JSON.stringify({ project: app, compatibilityDate: "2026-10-01", environments: { prod: {}, dev: {} }, resources: { files: true } }));
    for (const s of samples) if (s.path) write(`${s.app}/${s.path}`, s.code);
    write(
      "tsconfig.json",
      JSON.stringify({
        // What `ember init` writes (packages/cli/src/init.ts), and what the pages need.
        compilerOptions: { target: "ES2022", module: "ESNext", moduleResolution: "Bundler", strict: true, skipLibCheck: true, noEmit: true, allowImportingTsExtensions: true, noUncheckedIndexedAccess: true, lib: ["ES2023", "DOM", "DOM.Iterable"], jsx: "react-jsx", types: ["node", "vite/client"], customConditions: ["@freecorps/ember-source"] },
        include: apps,
      }),
    );
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  /** Runs a command there; its output, where a file of an app is the page and the line that it comes from. */
  async function run(cwd: string, command: string[]) {
    const p = Bun.spawn(command, { cwd: path.join(dir, cwd), stdout: "pipe", stderr: "pipe", env: { ...process.env, NO_COLOR: "1" } });
    const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    const text = (out + err).replace(/([\w./-]+\.tsx?)\((\d+),/g, (all, file: string, line: string) => {
      const s = samples.find((s) => `${s.app}/${s.path}` === file);
      return s ? `${s.page}:${s.line + Number(line) - 1} (${file}, ` : all;
    });
    return { code, text };
  }

  // Four processes for all: each has loaded the CLI and TypeScript once, which is most of what the command does for a small app.
  test("ember codegen takes every app, without a warning, and the types agree", async () => {
    const withFunctions = apps.filter((app) => existsSync(path.join(dir, app, "ember/schema.ts")));
    const script = `
      import { codegen, loadProject } from ${JSON.stringify(path.join(ROOT, "packages/cli/src/index.ts"))};
      for (const app of process.argv.slice(1)) {
        try {
          for (const w of (await codegen(loadProject(app))).warnings) console.log(app + ": " + w);
        } catch (e) {
          console.log(app + ": " + e.message);
        }
      }`;
    const processes = Math.min(4, availableParallelism());
    const node = ["node", "--experimental-transform-types", "--no-warnings", "--conditions=@freecorps/ember-source", "--input-type=module", "-e", script, "--"];
    const made = await Promise.all(Array.from({ length: processes }, (_, i) => run(".", [...node, ...withFunctions.filter((_, k) => k % processes === i)])));
    expect(made.map((m) => m.text).join("")).toBe("");
    expect(made.map((m) => m.code)).toEqual(made.map(() => 0));
    const [types, tested] = await Promise.all([
      run(".", [path.join(ROOT, "node_modules/.bin/tsgo"), "-p", "."]),
      // The samples' own tests (`<app>/test/*.test.ts`), run as an app runs them.
      run(".", ["node", path.join(ROOT, "node_modules/vitest/vitest.mjs"), "run", "--root", dir, "--reporter=dot", "--passWithNoTests"]),
    ]);
    expect(types).toEqual({ code: 0, text: "" });
    expect(tested.code === 0 ? "" : tested.text).toBe("");
  }, 120_000);
});
