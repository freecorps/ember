// scripts/convex-corpus.ts (the four fields, and nothing else, even on a private app) and scripts/convex-corpus-ci.ts
// (the ratchet), #246.
import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { compare, installSelf, measure, readBaselines, realThrough, run, summary, updated, type Baselines } from "./convex-corpus-ci.ts";
import { childEnv, formatError, formatMeasure, inside, parseMeasure, REPO, type Measure } from "./convex-corpus.ts";

const SCRIPT = join(REPO, "scripts", "convex-corpus.ts");
const CI = join(REPO, "scripts", "convex-corpus-ci.ts");
const TMP = realpathSync(mkdtempSync(join(tmpdir(), "ember-corpus-test-")));
afterAll(() => rmSync(TMP, { recursive: true, force: true }));

const FIELDS = /^manual=\d+\nroots=\d+\ntsc=(\d+|n\/a)\ncodegen=(ok|failed)\n$/;
const JSON_FIELDS = /^\{"manual":\d+,"roots":\d+,"tsc":(\d+|null),"codegen":"(ok|failed)"\}\n$/;

function corpus(args: string[], env: Record<string, string> = {}) {
  const r = spawnSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8", cwd: TMP, env: { ...process.env, ...env } });
  return { stdout: r.stdout, stderr: r.stderr, status: r.status };
}

// Unique strings in the folder, file and function names, the table and field, string literals and thrown messages.
const tag = Math.random().toString(36).slice(2, 8);
const S = Object.fromEntries(["APP", "DIR", "FILE", "FN", "IOFN", "TABLE", "FIELD", "LIT", "URL", "BOOM", "THROWN", "EXIT", "OUT", "ERR"].map((k) => [k, `Sntl${k}x${tag}`])) as Record<string, string>;

/** A Convex app seeded with the sentinels; `extra` adds modules (a throwing one, an exiting one). */
function sentinelApp(name: string, extra: Record<string, string> = {}): string {
  const app = join(TMP, `${name}_${S.APP}`);
  rmSync(app, { recursive: true, force: true });
  const files: Record<string, string> = {
    "schema.ts": `import { defineSchema, defineTable } from "convex/server";\nimport { v } from "convex/values";\nexport default defineSchema({ ${S.TABLE}: defineTable({ ${S.FIELD}: v.string() }) });\n`,
    [`${S.DIR}/${S.FILE}.ts`]: [
      `import { query, mutation } from "../_generated/server";`,
      `export const ${S.FN} = query({ args: {}, handler: async (ctx) => { const rows = await ctx.db.query("${S.TABLE}").collect(); return rows.length + "${S.LIT}".length; } });`,
      // Stays async (I/O in a mutation): a manual item whose report names the function, the URL and the table.
      `export const ${S.IOFN} = mutation({ args: {}, handler: async (ctx) => { const r = await fetch("https://example.invalid/${S.URL}"); await ctx.db.insert("${S.TABLE}", { ${S.FIELD}: await r.text() }); } });`,
      "",
    ].join("\n"),
    ...extra,
  };
  for (const [f, text] of Object.entries(files)) {
    mkdirSync(join(app, "convex", f, ".."), { recursive: true });
    writeFileSync(join(app, "convex", f), text);
  }
  return app;
}

function expectNoLeak(out: { stdout: string; stderr: string }) {
  const all = out.stdout + out.stderr;
  for (const s of Object.values(S)) expect(all).not.toContain(s);
  expect(all).not.toContain(tag);
  for (const p of [TMP, REPO, homedir(), tmpdir()]) expect(all).not.toContain(p);
  expect(out.stderr).toBe("");
}

/** Nothing the run added stays in the app. */
function expectClean(app: string) {
  expect(readdirSync(app).sort()).toEqual(["convex"]);
}

describe("convex-corpus: the four fields", () => {
  test("format and parse round-trip; `n/a` exactly when codegen failed", () => {
    const ok: Measure = { manual: 3, roots: 2, tsc: 1, codegen: "ok" };
    const failed: Measure = { manual: 18, roots: 17, tsc: null, codegen: "failed" };
    expect(formatMeasure(ok)).toBe("manual=3\nroots=2\ntsc=1\ncodegen=ok\n");
    expect(formatMeasure(failed)).toBe("manual=18\nroots=17\ntsc=n/a\ncodegen=failed\n");
    expect(formatMeasure(failed, true)).toBe('{"manual":18,"roots":17,"tsc":null,"codegen":"failed"}\n');
    for (const m of [ok, failed]) {
      expect(parseMeasure(formatMeasure(m))).toEqual(m);
      expect(parseMeasure(formatMeasure(m, true))).toEqual(m);
    }
    expect(() => parseMeasure(formatError("internal"))).toThrow();
    expect(() => parseMeasure("manual=1\nroots=1\ntsc=n/a\ncodegen=ok\n")).toThrow();
    expect(() => parseMeasure("manual=1\nroots=1\ntsc=2\ncodegen=failed\n")).toThrow();
    expect(() => parseMeasure("manual=1\nroots=1\ntsc=2\ncodegen=ok\nextra=1\n")).toThrow();
  });

  test("a usage error or a missing app prints one fixed reason", () => {
    expect(corpus([])).toEqual({ stdout: "error=usage\n", stderr: "", status: 2 });
    expect(corpus(["--bogus", S.APP])).toEqual({ stdout: "error=usage\n", stderr: "", status: 2 });
    const missing = corpus(["--app", join(TMP, S.APP, S.DIR)]);
    expect(missing).toEqual({ stdout: "error=app\n", stderr: "", status: 2 });
    expect(corpus(["--app", join(TMP, S.APP), "--json"]).stdout).toBe('{"error":"app"}\n');
  });

  test("inside(): only `..` and `../` lead out (a child named `..x` is inside)", () => {
    expect(inside(REPO, REPO)).toBe(true);
    expect(inside(join(REPO, "a", "b"), REPO)).toBe(true);
    expect(inside(join(REPO, "..corpus"), REPO)).toBe(true);
    expect(inside(join(REPO, ".."), REPO)).toBe(false);
    expect(inside(join(REPO, "..", "sibling"), REPO)).toBe(false);
    expect(inside(TMP, REPO)).toBe(false);
  });

  test("an app inside this repository is refused (nothing is ever written into the repo)", () => {
    expect(corpus(["--app", join(REPO, "packages", "cli", "test", "fixtures", "convex-app")])).toEqual({ stdout: "error=app\n", stderr: "", status: 2 });
  });
});

describe("convex-corpus: no leaks (sentinel app)", () => {
  test("success: exactly the four fields, codegen ok, no sentinel nor path, the app left as it was", () => {
    const app = sentinelApp("ok");
    const out = corpus(["--app", app]);
    expect(out.stdout).toMatch(FIELDS);
    const m = parseMeasure(out.stdout);
    expect(m.codegen).toBe("ok");
    expect(m.manual).toBeGreaterThan(0);
    expect(out.status).toBe(0);
    expectNoLeak(out);
    expectClean(app);
    const json = corpus(["--app", app, "--json"]);
    expect(json.stdout).toMatch(JSON_FIELDS);
    expectNoLeak(json);
  }, 60_000);

  test("codegen fails on a module that throws the sentinel at evaluation: the four fields, tsc=n/a, no sentinel", () => {
    const app = sentinelApp("boom", { [`${S.BOOM}.ts`]: `throw new Error("${S.THROWN} at ${join(TMP, S.DIR)}");\nexport {};\n` });
    const out = corpus(["--app", app]);
    expect(out.stdout).toMatch(FIELDS);
    expect(parseMeasure(out.stdout)).toMatchObject({ codegen: "failed", tsc: null });
    expect(out.status).toBe(0);
    expectNoLeak(out);
    expectClean(app);
    // The same run with --report-dir: the sentinel did reach codegen's error, only there.
    const dir = join(TMP, "report-boom");
    const reported = corpus(["--app", app, "--report-dir", dir]);
    expect(reported.stdout).toBe(out.stdout);
    expectNoLeak(reported);
    expect((JSON.parse(readFileSync(join(dir, "verify.json"), "utf8")) as { codegenError: string }).codegenError).toContain(S.THROWN);
  }, 60_000);

  test("a module that prints the sentinel and exits the process: one fixed reason, nothing it printed", () => {
    const app = sentinelApp("exit", {
      [`${S.EXIT}.ts`]: `declare const process: any;\nprocess.stdout.write("${S.OUT}\\n");\nconsole.log("${S.OUT}");\nconsole.error("${S.ERR}");\nprocess.exit(7);\nexport {};\n`,
    });
    const out = corpus(["--app", app]);
    expect(out).toMatchObject({ stdout: "error=internal\n", status: 2 });
    expectNoLeak(out);
    expectClean(app);
    // With --report-dir the child's own output lands in its log, never on this process's stdout or stderr.
    const dir = join(TMP, "report-exit");
    const reported = corpus(["--app", app, "--report-dir", dir]);
    expect(reported).toMatchObject({ stdout: "error=internal\n", status: 2 });
    expectNoLeak(reported);
    const log = readFileSync(join(dir, "child.log"), "utf8");
    expect(log).toContain(S.OUT);
    expect(log).toContain(S.ERR);
  }, 60_000);

  test("a run past --timeout is killed: one fixed reason, the app cleaned up", () => {
    const app = sentinelApp("slow");
    const out = corpus(["--app", app, "--timeout", "0.05"]);
    expect(out).toMatchObject({ stdout: "error=timeout\n", status: 2 });
    expectNoLeak(out);
    expectClean(app);
  }, 60_000);

  test("a .ember-corpus/ already in the app is refused and left alone; an app's own @freecorps link is put back", () => {
    const app = sentinelApp("existing");
    mkdirSync(join(app, ".ember-corpus"));
    writeFileSync(join(app, ".ember-corpus", "keep.txt"), S.LIT);
    const refused = corpus(["--app", app]);
    expect(refused).toMatchObject({ stdout: "error=setup\n", status: 2 });
    expectNoLeak(refused);
    expect(readFileSync(join(app, ".ember-corpus", "keep.txt"), "utf8")).toBe(S.LIT);
    expect(readdirSync(app).sort()).toEqual([".ember-corpus", "convex"]);
    rmSync(join(app, ".ember-corpus"), { recursive: true });

    mkdirSync(join(app, "node_modules", "@freecorps"), { recursive: true });
    symlinkSync(join(TMP, "elsewhere"), join(app, "node_modules", "@freecorps", "ember-server"));
    const out = corpus(["--app", app]);
    expect(out.stdout).toMatch(FIELDS);
    expectNoLeak(out);
    expect(readlinkSync(join(app, "node_modules", "@freecorps", "ember-server"))).toBe(join(TMP, "elsewhere"));
    expect(readdirSync(join(app, "node_modules", "@freecorps"))).toEqual(["ember-server"]);
  }, 60_000);

  test("a setup that fails is undone: one fixed reason, nothing left in the app", () => {
    const app = sentinelApp("setup");
    // node_modules/@freecorps is a file: linking a package into it fails.
    mkdirSync(join(app, "node_modules"));
    writeFileSync(join(app, "node_modules", "@freecorps"), S.LIT);
    const out = corpus(["--app", app]);
    expect(out).toMatchObject({ stdout: "error=setup\n", status: 2 });
    expectNoLeak(out);
    expect(readdirSync(app).sort()).toEqual(["convex", "node_modules"]);
    expect(readdirSync(join(app, "node_modules"))).toEqual(["@freecorps"]);
  }, 60_000);

  test("--report-dir gets the raw report (names included); stdout still only the fields", () => {
    const app = sentinelApp("report");
    const dir = join(TMP, "report-dir");
    const out = corpus(["--app", app, "--report-dir", dir]);
    expect(out.stdout).toMatch(FIELDS);
    expectNoLeak(out);
    expect(readFileSync(join(dir, "report.md"), "utf8")).toContain(S.IOFN);
    for (const f of ["roots.json", "verify.json", "files.json", "measure.txt", "child.log"]) expect(existsSync(join(dir, f)), f).toBe(true);
    expect(readFileSync(join(dir, "measure.txt"), "utf8")).toBe(out.stdout);
    expectClean(app);
  }, 60_000);
});

describe("the environment of what runs an app's code (#466)", () => {
  // What a job could hold one day: nothing here knows these names, so only a list of what goes in keeps them out.
  const held = { GITHUB_TOKEN: "held", ACTIONS_RUNTIME_TOKEN: "held", [`EMBER_${tag}`]: "held" };

  test("a module that codegen evaluates sees no variable outside the list", () => {
    const app = sentinelApp("env", { "env.ts": `declare const process: any;\nthrow new Error("env: " + Object.keys(process.env).join(" ") + " :end");\nexport {};\n` });
    const dir = join(TMP, "report-env");
    expect(corpus(["--app", app, "--report-dir", dir], held).stdout).toMatch(FIELDS);
    const { codegenError } = JSON.parse(readFileSync(join(dir, "verify.json"), "utf8")) as { codegenError: string };
    const seen = /env: (.*) :end/.exec(codegenError)?.[1]?.split(" ") ?? [];
    expect(seen).toContain("PATH");
    for (const name of Object.keys(held)) expect(seen).not.toContain(name);
  }, 60_000);

  test("the script that measures an app of the corpus gets none either", () => {
    const script = join(TMP, "print-env.ts");
    const file = join(TMP, "seen.json");
    writeFileSync(script, `require("node:fs").writeFileSync(${JSON.stringify(file)}, JSON.stringify(Object.keys(process.env)));\nconsole.log("manual=1\\nroots=1\\ntsc=1\\ncodegen=ok");\n`);
    Object.assign(process.env, held);
    try {
      expect(measure({ name: "env", src: "convex" }, TMP, join(TMP, "reports-env"), script)).toEqual({ measure: { manual: 1, roots: 1, tsc: 1, codegen: "ok" } });
    } finally {
      for (const name of Object.keys(held)) delete process.env[name];
    }
    const seen = JSON.parse(readFileSync(file, "utf8")) as string[];
    expect(seen).toContain("PATH");
    for (const name of Object.keys(held)) expect(seen).not.toContain(name);
  }, 30_000);

  test("childEnv() keeps what is on the list and set, by its exact name", () => {
    expect(childEnv({ PATH: "/bin", CI: "true", HOME: undefined, PATH_TOKEN: "x", ...held })).toEqual({ PATH: "/bin", CI: "true" });
  });
});

describe("convex-corpus-ci: an app that imports the package of its own repository (#463)", () => {
  const files = (dir: string, all: Record<string, string>) => {
    for (const [f, text] of Object.entries(all)) {
      mkdirSync(join(dir, f, ".."), { recursive: true });
      writeFileSync(join(dir, f), text);
    }
    return dir;
  };
  const exports = {
    ".": { types: "./dist/index.d.ts", default: "./dist/index.js" },
    "./react": { import: { types: "./dist/react.d.ts", default: "./dist/react.js" } },
    "./parts/*": "./dist/parts/*.js",
    "./gone": "./dist/gone.js",
    "./package.json": "./package.json",
  };

  test("it gets that package from node_modules with its sources as the exports, and nothing is built", () => {
    const dir = files(join(TMP, "self"), {
      "package.json": JSON.stringify({ name: "@acme/self", version: "1.0.0", exports, scripts: { build: "exit 1" } }),
      "src/index.ts": `export const from: string = "source";\n`,
      "src/react.tsx": `export const from: string = "react";\n`,
      "src/parts/a.ts": `export const from: string = "part";\n`,
      "example/main.ts": `import { from as a } from "@acme/self";\nimport { from as b } from "@acme/self/react";\nimport { from as c } from "@acme/self/parts/a";\nconsole.log(a, b, c);\n`,
    });
    // As a workspace's install leaves it: a link to the repository.
    mkdirSync(join(dir, "example", "node_modules", "@acme"), { recursive: true });
    symlinkSync(dir, join(dir, "example", "node_modules", "@acme", "self"), "dir");
    installSelf(dir, join(dir, "example"), { dist: "./dist/", src: "./src/" });

    const installed = join(dir, "example", "node_modules", "@acme", "self");
    expect((JSON.parse(readFileSync(join(installed, "package.json"), "utf8")) as { exports: unknown }).exports).toEqual({
      ".": { types: "./src/index.ts", default: "./src/index.ts" },
      "./react": { import: { types: "./src/react.tsx", default: "./src/react.tsx" } },
      "./parts/*": "./src/parts/*.ts",
      "./gone": "./dist/gone.js", // (no source: left, and an import of it still fails by its name)
      "./package.json": "./package.json",
    });
    expect(existsSync(join(dir, "src", "index.ts"))).toBe(true); // (the link was removed, not what it led to)
    const r = spawnSync(process.execPath, [join(dir, "example", "main.ts")], { encoding: "utf8" });
    expect(r.stdout + r.stderr).toBe("source react part\n");
  });

  test("an app inside the package itself resolves to the copy, not to the repository's own exports", () => {
    const dir = files(join(TMP, "self-root"), {
      "package.json": JSON.stringify({ name: "self-root", exports: { ".": "./dist/index.js" } }),
      "src/index.ts": `export const from: string = "source";\n`,
      "convex/main.ts": `import { from } from "self-root";\nconsole.log(from);\n`,
    });
    installSelf(dir, dir, { dist: "./dist/", src: "./src/" });
    const r = spawnSync(process.execPath, [join(dir, "convex", "main.ts")], { encoding: "utf8" });
    expect(r.stdout + r.stderr).toBe("source\n");
  });

  test("a declaration that no longer fits the package fails instead of measuring it unresolved", () => {
    const dir = files(join(TMP, "self-moved"), { "package.json": JSON.stringify({ name: "moved", exports: { ".": "./lib/index.js" } }), "src/index.ts": "export {};\n" });
    expect(() => installSelf(dir, dir, { dist: "./dist/", src: "./src/" })).toThrow("no export under ./dist/ has a source under ./src/");
  });
});

describe("convex-corpus-ci: the ratchet", () => {
  const ok = (manual: number, roots: number, tsc: number): Measure => ({ manual, roots, tsc, codegen: "ok" });
  const failed = (manual: number, roots: number): Measure => ({ manual, roots, tsc: null, codegen: "failed" });

  test("a number above the baseline fails, an equal one passes, a lower one is an improvement", () => {
    expect(compare("a", ok(3, 2, 1), ok(3, 2, 1))).toMatchObject({ failures: [], improvements: [] });
    expect(compare("a", ok(3, 2, 1), ok(4, 2, 1)).failures).toEqual(["a: manual went up from 3 to 4 (+1)"]);
    expect(compare("a", ok(3, 2, 1), ok(3, 3, 1)).failures).toEqual(["a: roots went up from 2 to 3 (+1)"]);
    expect(compare("a", ok(3, 2, 1), ok(3, 2, 5)).failures).toEqual(["a: tsc went up from 1 to 5 (+4)"]);
    expect(compare("a", ok(3, 2, 1), ok(2, 1, 0))).toMatchObject({ failures: [], improvements: ["a: manual 3 → 2 (-1)", "a: roots 2 → 1 (-1)", "a: tsc 1 → 0 (-1)"] });
    // A regressed app's baseline is kept by --update, so its other numbers are not offered as improvements.
    expect(compare("a", ok(3, 2, 1), ok(4, 1, 0))).toMatchObject({ failures: ["a: manual went up from 3 to 4 (+1)"], improvements: [] });
  });

  test("codegen ok → failed fails; tsc is compared only while both sides have codegen=ok", () => {
    expect(compare("a", ok(3, 2, 1), failed(3, 2)).failures).toEqual(["a: codegen went from ok to failed"]);
    expect(compare("a", failed(3, 2), failed(3, 2))).toMatchObject({ failures: [], improvements: [] });
    // failed → ok: whatever tsc is, it is an improvement (tsc is measured from then on).
    expect(compare("a", failed(3, 2), ok(3, 2, 900))).toMatchObject({ failures: [], improvements: ["a: codegen failed → ok (tsc=900 is measured from now on)"] });
  });

  test("a missing baseline or a failed measurement fails", () => {
    expect(compare("a", null, ok(1, 1, 1)).failures[0]).toContain("no baseline");
    expect(compare("a", ok(1, 1, 1), null, "error=internal").failures).toEqual(["a: the measurement failed (error=internal)"]);
  });

  test("--update keeps regressions out and writes everything else", () => {
    const b: Baselines = { a: ok(3, 2, 1), b: failed(10, 9), c: ok(1, 1, 1) };
    const v = [compare("a", b.a!, ok(2, 2, 1)), compare("b", b.b!, failed(11, 9)), compare("c", b.c!, ok(1, 1, 1)), compare("d", null, failed(5, 5))];
    expect(updated(b, v)).toEqual({ a: ok(2, 2, 1), b: failed(10, 9), c: ok(1, 1, 1), d: failed(5, 5) });
    const table = summary(v);
    expect(table).toContain("| a | 2 (-1) | 2 | 1 | ok | ⬇️ improved |");
    expect(table).toContain("| b | 11 (+1) | 9 | n/a | failed | ❌ |");
    expect(table).toContain("- b: manual went up from 10 to 11 (+1)");
  });

  describe("the command", () => {
    const dir = join(TMP, "ratchet");
    mkdirSync(dir, { recursive: true });
    const manifest = join(dir, "manifest.json");
    writeFileSync(manifest, JSON.stringify({ apps: [{ name: "one", path: "x", src: "convex", license: "MIT", shape: "test" }] }));
    const baselines = join(dir, "baselines.json");
    const results = join(dir, "results.json");
    const run = (m: Measure, ...extra: string[]) => {
      writeFileSync(results, JSON.stringify({ one: m }));
      const r = spawnSync(process.execPath, [CI, "--manifest", manifest, "--baselines", baselines, "--results", results, ...extra], { encoding: "utf8", env: { ...process.env, GITHUB_STEP_SUMMARY: "" } });
      return { status: r.status, out: r.stdout + r.stderr };
    };

    test("regression fails with the message; equal passes; improvement passes, --update rewrites", () => {
      writeFileSync(baselines, `${JSON.stringify({ one: ok(5, 4, 3) })}\n`);
      const up = run(ok(6, 4, 3));
      expect(up.status).toBe(1);
      expect(up.out).toContain("one: manual went up from 5 to 6 (+1)");
      expect(run(ok(6, 4, 3), "--update").status).toBe(1);
      expect(readBaselines(baselines)).toEqual({ one: ok(5, 4, 3) });

      expect(run(ok(5, 4, 3)).status).toBe(0);

      const better = run(ok(4, 4, 3));
      expect(better.status).toBe(0);
      expect(better.out).toContain("one: manual 5 → 4 (-1)");
      expect(readBaselines(baselines)).toEqual({ one: ok(5, 4, 3) });
      expect(run(ok(4, 4, 3), "--update").status).toBe(0);
      expect(readBaselines(baselines)).toEqual({ one: ok(4, 4, 3) });

      expect(run(failed(4, 4)).out).toContain("one: codegen went from ok to failed");
      expect(run(failed(4, 4)).status).toBe(1);
    }, 30_000);

    test("tsc is ignored while codegen fails", () => {
      writeFileSync(baselines, `${JSON.stringify({ one: failed(5, 4) })}\n`);
      expect(run(failed(5, 4)).status).toBe(0);
      expect(run(ok(5, 4, 1000)).status).toBe(0);
    }, 30_000);
  });

  test("--work inside this repository is refused", () => {
    const r = spawnSync(process.execPath, [CI, "--app", "fixture", "--work", join(REPO, ".tmp", "corpus")], { encoding: "utf8" });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("--work must be outside this repository");
  });

  test("--work reaching into this repository through a symlink is refused, and nothing is created there", () => {
    const link = join(TMP, "work-link");
    symlinkSync(REPO, link, "dir");
    try {
      const target = join(link, ".tmp", "corpus-through-link");
      expect(realThrough(target)).toBe(join(realpathSync(REPO), ".tmp", "corpus-through-link"));
      const r = spawnSync(process.execPath, [CI, "--app", "fixture", "--work", target], { encoding: "utf8" });
      expect(r.status).toBe(1);
      expect(r.stderr).toContain("--work must be outside this repository");
      expect(existsSync(join(REPO, ".tmp", "corpus-through-link"))).toBe(false);
    } finally {
      rmSync(link);
    }
  });

  test("the committed baselines cover the manifest and are measures", () => {
    const b = readBaselines();
    const names = (JSON.parse(readFileSync(join(REPO, "packages", "cli", "test", "corpus", "manifest.json"), "utf8")) as { apps: Array<{ name: string; sha?: string; sha256?: string }> }).apps;
    expect(Object.keys(b).sort()).toEqual(names.map((a) => a.name).sort());
    for (const a of names) {
      if (a.sha === undefined) continue;
      expect(a.sha, a.name).toMatch(/^[0-9a-f]{40}$/);
      expect(a.sha256, a.name).toMatch(/^[0-9a-f]{64}$/);
    }
  });
});

describe("convex-corpus-ci fetch steps", () => {
  test("a step that hangs times out, and the processes it started die with it", () => {
    const dir = mkdtempSync(join(tmpdir(), "ember-corpus-run-"));
    const pidFile = join(dir, "grandchild.pid");
    try {
      // The shell starts a grandchild (as npx starts pnpm), records its pid, then waits on it.
      expect(() => run("sh", ["-c", `sleep 30 & echo $! > ${pidFile}; wait`], dir, "hang", 500)).toThrow(/hang: `sh .*` timed out after 0\.5 s/);
      const pid = Number(readFileSync(pidFile, "utf8").trim());
      let alive = true;
      for (let i = 0; i < 50 && alive; i++) {
        try {
          process.kill(pid, 0);
          Bun.sleepSync(20);
        } catch {
          alive = false;
        }
      }
      expect(alive).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a step that cannot start reports why, and a failing one its exit code", () => {
    expect(() => run("ember-no-such-command-246", [], tmpdir(), "missing")).toThrow(/missing: `ember-no-such-command-246` failed: /);
    expect(() => run("sh", ["-c", "exit 3"], tmpdir(), "exit")).toThrow(/exit: `sh -c exit 3` exited with 3/);
  });
});
