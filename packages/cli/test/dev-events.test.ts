// The events of `ember dev`'s watchers, handed over by the test: late, twice, for a write from before the watcher began (what
// macOS does now and then), or none at all. An event makes the session look, and only files that differ from those it read make it
// reload. test/dev.test.ts has the system's own watchers.
import { cpSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { Miniflare } from "miniflare";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { loadProject, type Project } from "../src/config.ts";
import { TakenUp, type ChangeKind } from "../src/dev-changes.ts";
import { dev, type DevSession } from "../src/dev.ts";
import { init } from "../src/init.ts";
import { TMP } from "./helpers.ts";

const watchers = vi.hoisted(() => new Map<string, (event: string, file: string) => void>());
vi.mock("node:fs", async (original) => ({
  ...(await original<typeof import("node:fs")>()),
  watch: (dir: string, ...rest: unknown[]) => {
    watchers.set(dir, rest.at(-1) as (event: string, file: string) => void);
    return { close: () => {} };
  },
}));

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
const say = async () => {
  const res = await fetch(new URL("/api/action", session.url), { method: "POST", headers: { "content-type": "application/json", origin: session.url.origin }, body: JSON.stringify({ fn: "hello:say", args: {}, shard: "global:main" }) });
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

  it(".dev.vars and ember.json: a change reloads once, a wrong one is said once", async () => {
    writeFileSync(at(".dev.vars"), "GREETING=g3\n");
    expect(await answer(".dev.vars")).toEqual({ builds: 0, said: [".dev.vars: reloaded (1 value(s))"] });
    expect(await say()).toBe("h7 s2 g3");
    expect(await answer(".dev.vars")).toEqual(NOTHING);
    const cfg = readFileSync(at("ember.json"), "utf8");
    writeFileSync(at("ember.json"), "{ not json");
    expect(await answer("ember.json")).toEqual({ builds: 0, said: [expect.stringMatching(/^error: .*invalid JSON/)] });
    expect(await answer("ember.json")).toEqual(NOTHING);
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
  });
  const changed = () => (["code", "config", "vars"] as const).filter((k) => taken.changed(k, project));

  it("each kind sees its own files, by their content and by the time of their last write", () => {
    expect(changed()).toEqual([]);
    for (const kind of ["code", "config", "vars"] as const) {
      const file = join(root, FILES[kind]);
      const { atime, mtime } = statSync(file);
      const text = readFileSync(file, "utf8");
      utimesSync(file, atime, mtime);
      taken.take(kind, project);
      // Another file under its name, as long and as old.
      writeFileSync(`${file}~`, text.replace("1", "2"));
      utimesSync(`${file}~`, atime, mtime);
      renameSync(`${file}~`, file);
      expect(changed(), `${kind}: content`).toEqual([kind]);
      taken.take(kind, project);
      utimesSync(file, atime, new Date(mtime.getTime() + 1));
      expect(changed(), `${kind}: time`).toEqual([kind]);
      taken.take(kind, project);
      rmSync(file);
      expect(changed(), `${kind}: gone`).toEqual([kind]);
      taken.take(kind, project);
      expect(changed(), `${kind}: still gone`).toEqual([]);
      taken.forget(kind);
      expect(changed(), `${kind}: forgotten`).toEqual([kind]);
      taken.take(kind, project);
    }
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
