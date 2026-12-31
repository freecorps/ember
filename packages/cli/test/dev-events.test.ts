// The events of `ember dev`'s watchers, handed over by the test: late, twice, for a write from before the watcher began (what
// macOS does now and then), or none at all. An event makes the session look, and only files that differ from those it read make it
// reload. test/dev.test.ts has the system's own watchers.
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { Miniflare } from "miniflare";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { loadProject, type Project } from "../src/config.ts";
import { TakenUp, type ChangeKind } from "../src/dev-changes.ts";
import { DevIndexes } from "../src/dev-indexes.ts";
import { dev, type DevSession } from "../src/dev.ts";
import { init } from "../src/init.ts";
import { TMP } from "./helpers.ts";

const { watchers, hooks } = vi.hoisted(() => ({
  watchers: new Map<string, (event: string, file: string) => void>(),
  hooks: {
    /** Runs once, when the next reload has noted the files of ember/ and has not read them. */
    beforeRead: undefined as (() => void) | undefined,
    /** Times that a file system does not keep, or that have not moved on since the last write. */
    still: new Set<"mtimeNs" | "ctimeNs">(),
  },
}));
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof import("node:fs")>();
  return {
    ...fs,
    watch: (dir: string, ...rest: unknown[]) => {
      watchers.set(dir, rest.at(-1) as (event: string, file: string) => void);
      return { close: () => {} };
    },
    statSync: (...args: Parameters<typeof fs.statSync>) => {
      const s = fs.statSync(...args);
      if (s && args[1]?.bigint) for (const t of hooks.still) Object.defineProperty(s, t, { value: 0n });
      return s;
    },
  };
});
vi.mock("../src/codegen/index.ts", async (original) => {
  const m = await original<typeof import("../src/codegen/index.ts")>();
  return {
    ...m,
    codegen: (...args: Parameters<typeof m.codegen>) => {
      const f = hooks.beforeRead;
      hooks.beforeRead = undefined;
      f?.();
      return m.codegen(...args);
    },
  };
});

const dir = join(TMP, `dev-events-${process.pid}`);
const at = (file: string) => join(dir, file);
const HELLO = (text: string) => `import { v } from "@freecorps/ember-server";
import { shared } from "../shared/value";
import { action } from "./_generated/server";
export const say = action({ args: {}, returns: v.string(), handler: async (ctx) => \`${text} \${shared} \${String(ctx.env.GREETING)}\` });
`;

let session: DevSession;
let lines: string[] = [];
/** Runs once, in the middle of the next reload: the files are read, and the new version does not run yet. */
let duringBuild: (() => void) | undefined;
const log = (l: string) => {
  lines.push(l);
  if (!l.startsWith("built in")) return;
  const f = duringBuild;
  duringBuild = undefined;
  f?.();
};

/** Hands over an event for each of `files` (relative to the project), to the watcher of its directory. */
const events = (...files: string[]) => {
  for (const f of files) {
    const base = f.includes("/") ? at(f.split("/")[0]!) : dir;
    watchers.get(base)!("rename", relative(base, at(f)));
  }
};
/** What the session did for `files`' events: its builds, and what it said but for the build's time. */
const answer = async (...files: string[]) => {
  const [builds, from] = [session.stats.builds, lines.length];
  events(...files);
  await session.idle();
  return { builds: session.stats.builds - builds, said: lines.slice(from).filter((l) => !l.startsWith("built in")) };
};
const NOTHING = { builds: 0, said: [] };
const RELOADED = { builds: 1, said: ["reloaded"] };
const say = async (fn = "hello:say") => {
  const res = await fetch(new URL("/api/action", session.url), { method: "POST", headers: { "content-type": "application/json", origin: session.url.origin }, body: JSON.stringify({ fn, args: {}, shard: "global:main" }) });
  return ((await res.json()) as { value?: unknown }).value;
};

beforeAll(async () => {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(at("shared"), { recursive: true });
  init({ dir, project: "devevents" });
  writeFileSync(at("shared/value.ts"), `export const shared = "s1";\n`);
  writeFileSync(at("ember/hello.ts"), HELLO("h1"));
  writeFileSync(at(".dev.vars"), "GREETING=g1\n");
  session = await dev(loadProject(dir), { port: 0, persist: false, log });
  await session.idle();
});
afterAll(async () => {
  await session?.close();
  rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => session.idle());

describe("ember dev and its watchers' events", () => {
  it("early: events for files written before the watcher began reload nothing", async () => {
    // As FSEvents gave them to a session that started 1.2 s after `ember init`.
    expect(await answer("ember/ember", "ember/schema.ts", "ember/messages.ts", "ember/hello.ts", "ember/_generated/api.js", "ember.json", "ember", ".gitignore", ".ember", ".dev.vars")).toEqual(NOTHING);
    expect(session.stats.builds).toBe(1);
    expect(await say()).toBe("h1 s1 g1");
  });

  it("a save is built once, however often and late its event comes", async () => {
    writeFileSync(at("ember/hello.ts"), HELLO("h2"));
    expect(await answer("ember/hello.ts", "ember/hello.ts")).toEqual(RELOADED);
    expect(await say()).toBe("h2 s1 g1");
    expect(await answer("ember/hello.ts")).toEqual(NOTHING);
    // Its event comes only after another reload has read it.
    writeFileSync(at("ember/hello.ts"), HELLO("h3"));
    await session.reload("code");
    expect(await answer("ember/hello.ts")).toEqual(NOTHING);
    expect(await say()).toBe("h3 s1 g1");
    // Its event is there, and another reload reads it before its turn.
    writeFileSync(at("ember/hello.ts"), HELLO("h3b"));
    const { builds } = session.stats;
    events("ember/hello.ts");
    await session.reload("code");
    await session.idle();
    expect(session.stats.builds).toBe(builds + 1);
    expect(await say()).toBe("h3b s1 g1");
  });

  it("idle() waits for a reload that is still in the watcher's debounce (#673)", async () => {
    const { builds } = session.stats;
    writeFileSync(at("ember/saved-just-now.ts"), "export const saved = 1;\n");
    events("ember/saved-just-now.ts");
    expect(session.stats.builds).toBe(builds);
    await session.idle();
    expect(session.stats.builds).toBe(builds + 1);
  });

  it("a save during a build is built after it, and so is a save of .dev.vars", async () => {
    writeFileSync(at("ember/hello.ts"), HELLO("h4"));
    duringBuild = () => {
      writeFileSync(at("ember/hello.ts"), HELLO("h5"));
      events("ember/hello.ts");
    };
    expect(await answer("ember/hello.ts")).toEqual({ builds: 2, said: ["reloaded", "reloaded"] });
    expect(await say()).toBe("h5 s1 g1");
    // The build reads .dev.vars at its end, so the event of this one finds it applied.
    writeFileSync(at("ember/hello.ts"), HELLO("h6"));
    duringBuild = () => {
      writeFileSync(at(".dev.vars"), "GREETING=g2\n");
      events(".dev.vars");
    };
    expect(await answer("ember/hello.ts")).toEqual(RELOADED);
    expect(await say()).toBe("h6 s1 g2");
  });

  it("a file replaced by a rename, a new one and a deleted one are built", async () => {
    writeFileSync(at("ember/hello.ts.tmp"), HELLO("h7"));
    renameSync(at("ember/hello.ts.tmp"), at("ember/hello.ts"));
    expect(await answer("ember/hello.ts.tmp", "ember/hello.ts")).toEqual(RELOADED);
    expect(await say()).toBe("h7 s1 g2");
    writeFileSync(at("ember/more.ts"), "export const more = 1;\n");
    expect(await answer("ember/more.ts")).toEqual(RELOADED);
    rmSync(at("ember/more.ts"));
    expect(await answer("ember/more.ts")).toEqual(RELOADED);
    expect(await answer("ember/more.ts")).toEqual(NOTHING);
  });

  it("a change outside ember/ is built with the next save there, also one that changes nothing", async () => {
    writeFileSync(at("shared/value.ts"), `export const shared = "s2";\n`);
    writeFileSync(at("ember/hello.ts"), readFileSync(at("ember/hello.ts"), "utf8"));
    expect(await answer("ember/hello.ts")).toEqual(RELOADED);
    expect(await say()).toBe("h7 s2 g2");
    // What is in a node_modules of ember/ is not compared: its events always count.
    expect(await answer("ember/node_modules/dep/index.js")).toEqual(RELOADED);
  });

  it(".dev.vars and ember.json: a change reloads once, a wrong one is said for each event and tried by nothing else", async () => {
    writeFileSync(at(".dev.vars"), "GREETING=g3\n");
    expect(await answer(".dev.vars")).toEqual({ builds: 0, said: [".dev.vars: reloaded (1 value(s))"] });
    expect(await say()).toBe("h7 s2 g3");
    expect(await answer(".dev.vars")).toEqual(NOTHING);
    const cfg = readFileSync(at("ember.json"), "utf8");
    writeFileSync(at("ember.json"), "{ not json");
    expect(await answer("ember.json")).toEqual({ builds: 0, said: [expect.stringMatching(/^error: .*invalid JSON/)] });
    expect(await answer("ember.json", "ember.json")).toEqual({ builds: 0, said: [expect.stringMatching(/^error: .*invalid JSON/)] });
    writeFileSync(at("ember.json"), cfg);
    expect(await answer("ember.json")).toEqual({ builds: 1, said: ["ember.json: reloaded"] });
    // (`code`: the build of ember.json has read ember/ too.)
    expect(await answer("ember.json", "ember/hello.ts", ".dev.vars")).toEqual(NOTHING);
  });

  it("a functionsDir that fails to build keeps the running config; its directory is watched and builds once fixed", async () => {
    const cfg = readFileSync(at("ember.json"), "utf8");
    cpSync(at("ember"), at("backend"), { recursive: true, filter: (src) => !src.includes("_generated") });
    writeFileSync(at("backend/hello.ts"), "export const broken = ;\n");
    writeFileSync(at("ember.json"), JSON.stringify({ ...JSON.parse(cfg), functionsDir: "backend" }));
    expect((await answer("ember.json")).said).toEqual([expect.stringMatching(/^error: /)]);
    // Still the last build and its config: a vars reload applies them.
    writeFileSync(at(".dev.vars"), "GREETING=g4\n");
    expect(await answer(".dev.vars")).toEqual({ builds: 0, said: [".dev.vars: reloaded (1 value(s))"] });
    expect(await say()).toBe("h7 s2 g4");
    // A save in the new directory (watched now) builds the pending config, and later saves there keep reloading.
    writeFileSync(at("backend/hello.ts"), HELLO("b1"));
    expect(await answer("backend/hello.ts")).toEqual(RELOADED);
    expect(await say()).toBe("b1 s2 g4");
    writeFileSync(at("backend/hello.ts"), HELLO("b2"));
    expect(await answer("backend/hello.ts")).toEqual(RELOADED);
    expect(await say()).toBe("b2 s2 g4");
    // Back to ember/ for the tests below.
    writeFileSync(at("ember.json"), cfg);
    expect(await answer("ember.json")).toEqual({ builds: 1, said: ["ember.json: reloaded"] });
    expect(await say()).toBe("h7 s2 g4");
    writeFileSync(at(".dev.vars"), "GREETING=g3\n");
    await answer(".dev.vars");
  });

  it("code that never builds is tried once for each burst of events, and by nothing else", async () => {
    const good = readFileSync(at("ember/hello.ts"), "utf8");
    writeFileSync(at("ember/hello.ts"), "export const broken = ;\n");
    const failed = { builds: 0, said: [expect.stringMatching(/^error: Build failed/)] };
    expect(await answer("ember/hello.ts", "ember/hello.ts")).toEqual(failed);
    // Its codegen's own writes, late events for what it did not read, and then one for what it read.
    expect(await answer("ember/_generated/api.js", "ember/_generated", "ember.json", ".dev.vars")).toEqual(NOTHING);
    expect(await answer("ember/hello.ts")).toEqual(failed);
    writeFileSync(at("ember/hello.ts"), good);
    expect(await answer("ember/hello.ts")).toEqual(RELOADED);
  });

  it.skipIf(process.platform === "win32").each(["mv", "cp -p"])("a file that was another one while a build read it, and is back as it was (%s), is built", async (how) => {
    const [file, kept] = [at("ember/hello.ts"), at("hello.kept")];
    if (how === "cp -p") execFileSync("cp", ["-p", file, kept]);
    hooks.beforeRead = () => {
      if (how === "mv") renameSync(file, kept);
      writeFileSync(file, HELLO("EDITED"));
    };
    duringBuild = () => {
      if (how === "mv") renameSync(kept, file);
      else execFileSync("cp", ["-p", kept, file]);
      events("ember/hello.ts");
    };
    writeFileSync(at("ember/other.ts"), `export const other = "${how}";\n`);
    expect(await answer("ember/other.ts")).toEqual({ builds: 2, said: ["reloaded", "reloaded"] });
    expect(await say()).toBe("h7 s2 g3");
  });

  it("a folder that was away while a build read ember/ is built when it is back", async () => {
    mkdirSync(at("ember/deep/er"), { recursive: true });
    writeFileSync(at("ember/deep/er/hello.ts"), HELLO("deep").replace("../shared", "../../../shared").replace("./_generated", "../../_generated"));
    expect(await answer("ember/deep/er/hello.ts")).toEqual(RELOADED);
    expect(await say("deep/er/hello:say")).toBe("deep s2 g3");
    hooks.beforeRead = () => renameSync(at("ember/deep"), at("away"));
    duringBuild = () => {
      renameSync(at("away"), at("ember/deep"));
      events("ember/deep");
    };
    writeFileSync(at("ember/other.ts"), "export const other = 2;\n");
    expect(await answer("ember/other.ts")).toEqual({ builds: 2, said: ["reloaded", "reloaded"] });
    expect(await say("deep/er/hello:say")).toBe("deep s2 g3");
  });

  it("a file that was away while its build read it, which failed, is built when it is back", async () => {
    // Whatever the file system says of the times: a build that failed has taken nothing up.
    hooks.still = new Set(["ctimeNs"]);
    try {
      writeFileSync(at("ember/dep.ts"), `export const dep = "d1";\n`);
      writeFileSync(at("ember/hello.ts"), `import { dep } from "./dep";\n${HELLO("h7${dep}")}`);
      hooks.beforeRead = () => renameSync(at("ember/dep.ts"), at("dep.away"));
      expect((await answer("ember/hello.ts", "ember/dep.ts")).said).toEqual([expect.stringMatching(/^error: .*\n.*Could not resolve ".\/dep"/)]);
      renameSync(at("dep.away"), at("ember/dep.ts"));
      expect(await answer("ember/dep.ts")).toEqual(RELOADED);
      expect(await say()).toBe("h7d1 s2 g3");
    } finally {
      hooks.still = new Set();
    }
    writeFileSync(at("ember/hello.ts"), HELLO("h7"));
    await answer("ember/hello.ts");
  });

  it(".dev.vars saved with code that is refused after it was read reaches the version that runs", async () => {
    const plan = vi.spyOn(DevIndexes.prototype, "plan").mockImplementationOnce(() => {
      throw new Error("the local state is in the global layout");
    });
    try {
      writeFileSync(at("ember/other.ts"), "export const other = 3;\n");
      writeFileSync(at(".dev.vars"), "GREETING=g5\n");
      expect(await answer("ember/other.ts", ".dev.vars")).toEqual({ builds: 1, said: ["error: the local state is in the global layout", ".dev.vars: reloaded (1 value(s))"] });
    } finally {
      plan.mockRestore();
    }
    expect(await say()).toBe("h7 s2 g5");
    writeFileSync(at(".dev.vars"), "GREETING=g3\n");
    await answer("ember/other.ts", ".dev.vars");
  });

  it("a restart for an index takes up no .dev.vars: a save before it goes through its own reload", async () => {
    const settle = vi.spyOn(DevIndexes.prototype, "settle").mockImplementationOnce(async (_target, restart) => {
      writeFileSync(at(".dev.vars"), "GREETING=g6\n");
      events(".dev.vars");
      await restart();
      expect(await say()).toBe("h7 s2 g3");
    });
    try {
      writeFileSync(at("ember/other.ts"), "export const other = 4;\n");
      expect(await answer("ember/other.ts")).toEqual({ builds: 1, said: ["reloaded", ".dev.vars: reloaded (1 value(s))"] });
    } finally {
      settle.mockRestore();
    }
    expect(await say()).toBe("h7 s2 g6");
    writeFileSync(at(".dev.vars"), "GREETING=g3\n");
    await answer(".dev.vars");
  });

  it("a restart for an index that fails: the next event tries again", async () => {
    const start = vi.spyOn(Miniflare.prototype, "setOptions");
    const settle = vi.spyOn(DevIndexes.prototype, "settle").mockImplementationOnce(async (_target, restart) => {
      start.mockRejectedValueOnce(new Error("no workerd"));
      await restart().catch(() => {}); // (As `settle` does: it never throws.)
    });
    try {
      writeFileSync(at("ember/other.ts"), "export const other = 5;\n");
      expect(await answer("ember/other.ts")).toEqual(RELOADED);
      expect(await answer("ember/other.ts")).toEqual(RELOADED);
      expect(await answer("ember/other.ts")).toEqual(NOTHING);
    } finally {
      start.mockRestore();
      settle.mockRestore();
    }
  });

  it("a version that did not start is tried again by the next event, without a new save", async () => {
    const start = vi.spyOn(Miniflare.prototype, "setOptions").mockRejectedValueOnce(new Error("no workerd"));
    try {
      writeFileSync(at("ember/hello.ts"), HELLO("h8"));
      expect(await answer("ember/hello.ts")).toEqual({ builds: 1, said: ["error: no workerd"] });
      expect(await answer("ember/hello.ts")).toEqual(RELOADED);
    } finally {
      start.mockRestore();
    }
    expect(await say()).toBe("h8 s2 g3");
  });

  it("a save between the first build and the watcher is taken up without an event", async () => {
    await session.close();
    duringBuild = () => {
      writeFileSync(at("ember/hello.ts"), HELLO("h9"));
    };
    session = await dev(loadProject(dir), { port: 0, persist: false, log });
    await session.idle();
    expect(session.stats.builds).toBe(2);
    expect(await say()).toBe("h9 s2 g3");
  });
});

describe("what is a change", () => {
  const root = at("states");
  const FILES: Record<ChangeKind, string> = { code: "ember/a.ts", config: "ember.json", vars: ".dev.vars" };
  let project: Project;
  const taken = new TakenUp();
  beforeEach(() => {
    rmSync(root, { recursive: true, force: true });
    mkdirSync(join(root, "ember/deep"), { recursive: true });
    writeFileSync(join(root, "ember.json"), `{ "project": "states", "compatibilityDate": "2026-10-01", "environments": { "dev": {} } }`);
    writeFileSync(join(root, ".dev.vars"), "A=1\n");
    writeFileSync(join(root, "ember/a.ts"), "1");
    writeFileSync(join(root, "ember/deep/b.ts"), "1");
    project = loadProject(root);
    for (const kind of ["code", "config", "vars"] as const) taken.take(kind, project);
    expect(changed()).toEqual([]);
  });
  const changed = () => (["code", "config", "vars"] as const).filter((k) => taken.changed(k, project));

  afterEach(() => void (hooks.still = new Set()));

  it("each kind sees its own files, by either of their times and by their content", () => {
    for (const kind of ["code", "config", "vars"] as const) {
      const file = join(root, FILES[kind]);
      const { atime, mtime } = statSync(file);
      const text = readFileSync(file, "utf8");
      const seen = (what: string, still: Array<"mtimeNs" | "ctimeNs">, change: () => void) => {
        hooks.still = new Set(still);
        for (const k of ["code", "config", "vars"] as const) taken.take(k, project);
        expect(changed(), `${kind}, before: ${what}`).toEqual([]);
        change();
        expect(changed(), `${kind}: ${what}`).toEqual([kind]);
        hooks.still = new Set();
        for (const k of ["code", "config", "vars"] as const) taken.take(k, project);
      };
      seen("a later write", ["ctimeNs"], () => utimesSync(file, atime, new Date(mtime.getTime() + 1000)));
      seen("moved away and back", ["mtimeNs"], () => {
        renameSync(file, `${file}~`);
        renameSync(`${file}~`, file);
      });
      seen("a second save within a tick of the clock", ["mtimeNs", "ctimeNs"], () => writeFileSync(file, text.replace("1", "2")));
      seen("gone", [], () => rmSync(file));
      expect(changed(), `${kind}: still gone`).toEqual([]);
      seen("forgotten", [], () => taken.forget(kind));
    }
    taken.forget();
    expect(changed()).toEqual(["code", "config", "vars"]);
    // A reload that fails forgets what it read, and not what one before it did.
    taken.take("config", project);
    taken.begin();
    taken.take("code", project);
    taken.take("vars", project);
    expect(changed()).toEqual([]);
    taken.failed();
    expect(changed()).toEqual(["code", "vars"]);
  });

  it("code: a file of a folder, a new, moved or deleted one, and another directory; not what the CLI writes", () => {
    mkdirSync(join(root, "ember/_generated"));
    writeFileSync(join(root, "ember/_generated/api.js"), "1");
    writeFileSync(join(root, "ember/.a.ts.swp"), "1");
    expect(changed()).toEqual([]);
    for (const [what, change] of [
      ["new", () => writeFileSync(join(root, "ember/deep/c.ts"), "1")],
      ["changed", () => writeFileSync(join(root, "ember/deep/c.ts"), "2")],
      ["moved", () => renameSync(join(root, "ember/deep/c.ts"), join(root, "ember/c.ts"))],
      ["deleted", () => rmSync(join(root, "ember/c.ts"))],
      ["functionsDir", () => void (project = { ...project, dir: join(root, "ember/deep") })],
    ] as const) {
      change();
      expect(changed(), what).toEqual(["code"]);
      taken.take("code", project);
      expect(changed(), what).toEqual([]);
    }
  });
});
