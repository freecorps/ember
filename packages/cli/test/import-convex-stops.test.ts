// `ember import convex <snapshot.zip>` stopped at every request it makes, and run again (#813): with the same `route`, with another, and
// with `--fresh`. In memory: the environment keeps rows and nothing else. Between two requests a run writes its state file whole and appends
// to its record, so a stop anywhere else is one at the next request, or one with the end of the record cut off.
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { makeConvexId, seededRandom } from "@freecorps/ember-server";
import { loadProject, type Project } from "../src/config.ts";
import { importConvex, type ConvexImportOptions, type ConvexImportReport, type ImportTarget } from "../src/import-convex.ts";
import { SentRecord } from "../src/import-record.ts";
import { ZipWriter } from "../src/zip.ts";
import { TMP } from "./helpers.ts";

// The project's code is built once per text: these tests run the import some hundreds of times.
vi.mock("../src/build.ts", async (original) => {
  const m = await original<typeof import("../src/build.ts")>();
  const built = new Map<string, ReturnType<typeof m.loadProjectCode>>();
  return {
    ...m,
    loadProjectCode: (p: Project) => {
      const text = ["schema.ts", "import.config.ts"].map((f) => readFileSync(join(p.dir, f), "utf8")).join("\0");
      if (!built.has(text)) built.set(text, m.loadProjectCode(p));
      return built.get(text)!;
    },
  };
});

// (Nothing here cuts the power.)
vi.mock("node:fs", async (original) => ({ ...(await original<typeof import("node:fs")>()), fsyncSync: () => {}, fsync: (_fd: number, done: (e: null) => void) => queueMicrotask(() => done(null)) }));

const root = join(TMP, `import-stops-${process.pid}`);
const zip = join(root, "snapshot.zip");
const dir = join(root, ".ember", "import");
const SCHEMA = `import { defineSchema, defineShard, defineTable, v } from "@freecorps/ember-server";
export default defineSchema({
  shards: { org: defineShard({ key: v.string() }) },
  tables: {
    plans: defineTable({ name: v.string() }).replicated(),
    projects: defineTable({ org: v.string(), name: v.string() }),
    tasks: defineTable({ projectId: v.id("projects"), title: v.string() }),
    teams: defineTable({ org: v.string(), name: v.string() }),
  },
});
`;
/** \`to\`: the prefix of the shards. \`nowhere\`: teams get none. \`half\`: only the projects of globex go elsewhere. */
type Route = { to?: string; nowhere?: boolean; half?: boolean; skip?: string };
let route: Route = {};
const configure = (r: Route = {}) => {
  route = r;
  const org = (o: string) => (r.half ? `(${o} === "globex" ? "org:v2-" : "org:") + ${o}` : `"org:${r.to ?? ""}" + ${o}`);
  writeFileSync(
    join(root, "ember", "import.config.ts"),
    `import { defineImport } from "@freecorps/ember-server";
export default defineImport({
  route: (table, doc) => (table === "plans" ? "global:main" : ${r.nowhere ? `table === "teams" ? null : ` : ""}${org("doc.org")}),
  via: { tasks: "projectId" },
  ${r.skip ? `skip: [${JSON.stringify(r.skip)}],` : ""}
});
`,
  );
};

const rnd = seededRandom(5);
const N = { plans: 10001, projects: 10002, tasks: 10003, teams: 10004 };
type Doc = { _id: string; _creationTime: number; [k: string]: unknown };
const doc = (t: keyof typeof N, i: number, x: object): Doc => ({ _id: makeConvexId(N[t], rnd), _creationTime: 1690000000000 + i, ...x });
const ORGS = ["acme", "globex", "initech"];
const plans = [doc("plans", 0, { name: "free" }), doc("plans", 1, { name: "pro" })];
const projects = Array.from({ length: 5 }, (_, i) => doc("projects", i, { org: ORGS[i % 3]!, name: `p${i}` }));
const tasks = Array.from({ length: 7 }, (_, i) => doc("tasks", i, { projectId: projects[i % 5]!._id, title: `t${i}` }));
const teams = Array.from({ length: 3 }, (_, i) => doc("teams", i, { org: ORGS[i]!, name: `m${i}` }));
const ALL: Record<string, Doc[]> = { plans, projects, tasks, teams };

type Sent = { shard: string; table: string; docs: Doc[]; deletes?: string[]; tables: Array<{ table: string; docs: Doc[] }>; plan: string; number: number; close?: boolean };
/** The runtime has `import/load`. */
let modern = true;
/** An environment. The request `stopAt` is the last one: not done, or done and its answer lost. */
class World {
  rows = new Map<string, Map<string, Doc>>();
  unfinished = new Set<string>();
  requests: string[] = [];
  /** `${shard} ${plan}` → its last request (`import/load`). */
  private readonly loads = new Map<string, { number: number; answer: object }>();
  stopAt: { n: number; done: boolean } | null = null;
  /** Run once, before the next answer. */
  during: (() => Promise<void>) | null = null;
  constructor() {
    rmSync(dir, { recursive: true, force: true });
  }
  copy(): { as: () => World } {
    const files = existsSync(dir) ? readdirSync(dir).map((f) => [f, readFileSync(join(dir, f))] as const) : [];
    return {
      as: () => {
        const w = new World();
        w.rows = new Map([...this.rows].map(([shard, docs]) => [shard, new Map(docs)]));
        w.unfinished = new Set(this.unfinished);
        mkdirSync(dir, { recursive: true });
        for (const [f, bytes] of files) writeFileSync(join(dir, f), bytes);
        return w;
      },
    };
  }
  private readonly target: ImportTarget = {
    url: "http://127.0.0.1:2/",
    adminToken: "t",
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input)).pathname.split("/").at(-1)!;
      const b = (init?.body ? JSON.parse(typeof init.body === "string" ? init.body : new TextDecoder().decode(init.body as Uint8Array)) : {}) as Sent;
      if (b.deletes) throw new Error("a delete");
      const n = this.requests.push(b.close ? "close" : path);
      const { during } = this;
      this.during = null;
      await during?.();
      const stops = this.stopAt?.n === n;
      const value = stops && !this.stopAt!.done ? null : this.answer(path, b);
      return stops ? new Response("stopped", { status: 400 }) : Response.json(path === "capabilities" ? value : { ok: true, value });
    }) as typeof fetch,
  };
  private answer(path: string, b: Sent): object {
    if (path === "capabilities") return { features: modern ? ["import/load"] : [] };
    if (modern ? path === "begin" || path === "batch" : path === "load") throw new Error(`${path}, of this runtime`);
    if (path === "begin") return { converted: [] };
    if (path === "finish") return this.unfinished.delete(b.shard), {};
    if (path === "batch") return this.write(b.shard, b);
    const k = `${b.shard} ${b.plan}`;
    const last = this.loads.get(k);
    if (last && last.number >= b.number) return last.number > b.number ? { state: "late" } : last.answer;
    const answer = b.close ? { state: "closed" } : { state: "applied", tables: b.tables.map((t) => ({ table: t.table, ...this.write(b.shard, t) })) };
    this.loads.set(k, { number: b.number, answer });
    return answer;
  }
  private write(shard: string, b: { table: string; docs: Doc[] }): { written: number; invalid: [] } {
    if (b.table === "plans" && shard !== "global:main") throw new Error("a copy");
    let here = this.rows.get(shard);
    if (!here) this.rows.set(shard, (here = new Map()));
    for (const d of b.docs) here.set(d._id, d);
    this.unfinished.add(shard);
    return { written: b.docs.length, invalid: [] };
  }
  run(o: Partial<ConvexImportOptions> = {}): Promise<ConvexImportReport> {
    this.requests = [];
    return importConvex({ project, target: this.target, zip, batchDocs: 2, ...o });
  }
  /** Where each document is. */
  state(): Record<string, string[]> {
    const out: Record<string, string[]> = {};
    for (const [shard, docs] of this.rows) for (const id of docs.keys()) (out[id] ??= []).push(shard);
    for (const x of Object.values(out)) x.sort();
    return out;
  }
}
/** Where the present `route` has them. */
const want = (): Record<string, string[]> => {
  const org = new Map(projects.map((d) => [d._id, String(d.org)]));
  const at = (o: string) => [route.half ? (o === "globex" ? `org:v2-${o}` : `org:${o}`) : `org:${route.to ?? ""}${o}`];
  return Object.fromEntries([
    ...plans.map((d) => [d._id, ["global:main"]]),
    ...projects.map((d) => [d._id, at(String(d.org))]),
    ...tasks.map((d) => [d._id, at(org.get(String(d.projectId))!)]),
    ...teams.map((d) => [d._id, at(String(d.org))]),
  ]);
};

let project: Project;
beforeAll(async () => {
  rmSync(root, { recursive: true, force: true });
  mkdirSync(join(root, "ember"), { recursive: true });
  writeFileSync(join(root, "ember.json"), JSON.stringify({ project: "stops", compatibilityDate: "2026-10-01", environments: { prod: {} } }));
  writeFileSync(join(root, "ember", "schema.ts"), SCHEMA);
  configure();
  project = loadProject(root);
  const w = new ZipWriter(zip);
  const jsonl = (rows: unknown[]) => rows.map((r) => JSON.stringify(r)).join("\n") + "\n";
  await w.add("_tables/documents.jsonl", jsonl(Object.entries(N).map(([name, n]) => ({ name, id: n }))));
  for (const [t, docs] of Object.entries(ALL)) await w.add(`${t}/documents.jsonl`, jsonl(docs));
  await w.close();
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

const V2 = { to: "v2-" };
type Moved = { table: string; id: string; to: string | null; from: string[] };
const moved = (r: ConvexImportReport) => (r.movedFile ? readFileSync(r.movedFile, "utf8").trim().split("\n").map((l) => JSON.parse(l) as Moved) : []);
/** Every document is where `route` has it, and `r` names every other shard that has it. */
const named = (w: World, r: ConvexImportReport, at?: string) => {
  const from = new Map(moved(r).map((m) => [m.id, m.from]));
  for (const [id, [to]] of Object.entries(want())) {
    const has = w.state()[id] ?? [];
    expect(has, at).toContain(to);
    expect(from.get(id) ?? [], at).toEqual(expect.arrayContaining(has.filter((s) => s !== to)));
    expect(from.get(id) ?? [], at).not.toContain(to);
  }
};
const RUNS: Record<string, { before: (w: World) => Promise<unknown>; route: Route; fresh?: boolean }> = {
  "the first import": { before: async () => undefined, route: {} },
  "--fresh with another route after an import": { before: async (w) => (configure(), await w.run()), route: V2, fresh: true },
};

describe.each(Object.keys(RUNS).flatMap((name) => [[name, "import/load"], [name, "an older runtime"]]))("stopped at each request: %s (%s)", (name, runtime) => {
  const r = RUNS[name!]!;
  beforeEach(() => void (modern = runtime === "import/load"));
  afterEach(() => void (modern = true));
  /** Every stop of the run: with the request done, and not. */
  async function each(next: (w: World, at: string) => Promise<void>): Promise<void> {
    const start = new World();
    await r.before(start);
    const prepared = start.copy();
    configure(r.route);
    const whole = prepared.as();
    await whole.run({ fresh: !!r.fresh });
    const kinds = [...whole.requests];
    expect(new Set(kinds)).toEqual(new Set(["capabilities", ...(modern ? ["load"] : ["begin", "batch"]), "finish"]));
    for (let n = 1; n <= kinds.length; n++) {
      for (const done of [false, true]) {
        configure(r.route);
        const w = prepared.as();
        w.stopAt = { n, done };
        await expect(w.run({ fresh: !!r.fresh })).rejects.toThrow("stopped");
        w.stopAt = null;
        await next(w, `request ${n} (${kinds[n - 1]}), ${done ? "done" : "not done"}`);
      }
    }
  }

  it("the same route goes on, also after the end of the record was cut off, and the copies elsewhere are still named", async () => {
    let n = 0;
    await each(async (w, at) => {
      if (n++ % 2) appendFileSync(join(dir, readdirSync(dir).find((f) => f.includes(".sent"))!), `{"t":"tasks","l":1,"s":[["org:x"`);
      const report = await w.run();
      if (r.fresh) named(w, report, at);
      else expect(w.state(), at).toEqual(want());
      expect([...w.unfinished], at).toEqual([]);
    });
  }, 60_000);

  it("another route stops before it sends anything, and --fresh then names every copy that stays", async () => {
    let early = 0;
    await each(async (w, at) => {
      configure({ to: "v3-" });
      const before = w.state();
      const e = await w.run().then(() => null, (x: Error) => x);
      // (Stopped when nothing was sent, or only the plans, which have one shard whatever the route says.)
      if (!e) return expect(Object.keys(before).filter((id) => !plans.some((d) => d._id === id)), at).toEqual([]), void early++;
      expect(e.message, at).toMatch(/has changed since this import began: \d+ document\(s\) .* have another shard now .*Nothing was sent/);
      // (But a request whose answer was lost is asked about.)
      expect(w.requests.filter((x) => x !== "capabilities" && x !== "close"), at).toEqual([]);
      expect(w.state(), at).toEqual(before);
      named(w, await w.run({ fresh: true }), at);
    });
    // (At the question for the features, and for an older runtime also at the first `begin` after the plans.)
    expect(early).toBe(r.fresh ? 0 : modern ? 2 : 4);
  }, 60_000);

  it("--fresh with a third route, after one that was stopped too, names the copies of both", async () => {
    await each(async (w, at) => {
      configure({ to: "v3-" });
      w.stopAt = { n: 9, done: true };
      await expect(w.run({ fresh: true })).rejects.toThrow("stopped");
      w.stopAt = null;
      configure({ half: true });
      named(w, await w.run({ fresh: true }), at);
    });
  }, 60_000);
});

describe("--fresh with another route", () => {
  const imported = async (r: Route = {}) => {
    configure(r);
    const w = new World();
    await w.run();
    return w;
  };
  const run = async (w: World, o: Partial<ConvexImportOptions> = {}) => {
    const log: string[] = [];
    const sent: number[] = [];
    const r = await w.run({ fresh: true, ...o, log: (l) => (log.push(l), sent.push(w.requests.length)) });
    return { r, log, before: (l: string) => sent[log.indexOf(l)] === 0 };
  };

  it("counts per table and shard before it sends anything, names each in a file, and ends with a warning, as each later run does", async () => {
    const w = await imported();
    configure({ half: true });
    const dry = await run(w, { dryRun: true });
    const files = readdirSync(dir);
    const { r, log, before } = await run(w);
    const lines = log.filter((l) => l.includes("no longer names a shard") || l.includes("--fresh sends"));
    expect(lines).toEqual([
      ...[["projects", 2], ["tasks", 3], ["teams", 1]].map(([t, n]) => `${t}: \`route\` no longer names a shard that earlier runs sent documents to (org:globex: ${n})`),
      "warning: --fresh sends these 6 document(s) to the shards that they have now, and deletes none: the old copies stay. What the app changed or created in the old shards is not in the new ones",
    ]);
    expect(lines.every(before)).toBe(true);
    expect([dry.log.filter((l) => lines.includes(l)), files.some((f) => f.includes("moved"))]).toEqual([lines, false]);
    const globex = [projects[1]!, projects[4]!, tasks[1]!, tasks[4]!, tasks[6]!, teams[1]!];
    expect(moved(r).map((m) => m.id)).toEqual(globex.map((d) => d._id));
    expect(moved(r)[0]).toEqual({ table: "projects", id: projects[1]!._id, to: "org:v2-globex", from: ["org:globex"] });
    named(w, r);
    for (const again of [r, await w.run(), await w.run()]) {
      expect(again.warnings.at(-1)).toContain("earlier runs sent 6 document(s) to 1 shard(s) that `route` no longer names for them (org:globex)");
      expect(again.warnings.at(-1)).toContain(r.movedFile);
    }
  });

  it("the same route has nothing to say", async () => {
    const w = await imported();
    const { r, log } = await run(w);
    expect([r.movedFile, r.warnings, log.filter((l) => l.includes("warning"))]).toEqual([undefined, [], []]);
    expect(w.state()).toEqual(want());
  });

  it("a document that has no shard now is named with none", async () => {
    const w = await imported();
    configure({ nowhere: true });
    const { r } = await run(w);
    expect(moved(r)).toEqual(teams.map((d) => ({ table: "teams", id: d._id, to: null, from: [`org:${d.org}`] })));
  });

  it("a table that is skipped now is said to stay, and is not forgotten", async () => {
    const w = await imported();
    configure({ ...V2, skip: "teams" });
    expect((await run(w)).log).toContainEqual("warning: teams: the table is not imported now, and what earlier runs sent of it (3 line(s) read) stays where it is");
    configure(V2);
    const { r } = await run(w);
    named(w, r);
    expect(moved(r).filter((m) => m.table === "teams").length).toBe(3);
  });
});

it("a second run of the same import at the same time stops before it sends anything, and the first ends as if there had been none (#837)", async () => {
  configure();
  const w = new World();
  const sent: string[] = [];
  const target: ImportTarget = { url: "http://127.0.0.1:2/", adminToken: "t", fetch: (async (u: RequestInfo | URL) => (sent.push(String(u)), Response.json({ ok: true, value: {} }))) as typeof fetch };
  let state = "";
  w.during = async () => {
    const files = () => readdirSync(dir, { withFileTypes: true, recursive: true }).filter((f) => f.isFile() && !f.name.includes(".lock")).map((f) => [f.name, readFileSync(join(f.parentPath, f.name), "utf8")]);
    const before = files();
    for (const o of [{}, { fresh: true }]) await expect(importConvex({ project, target, zip, ...o })).rejects.toThrow(`another run of this import (${zip} into http://127.0.0.1:2/) is going on (process ${process.pid}, since `);
    expect(files()).toEqual(before);
    // One that sends nothing is not held back.
    await importConvex({ project, zip, dryRun: true });
    state = "looked";
  };
  // (One request at a time: nothing else of the first run changes a file meanwhile.)
  await w.run({ concurrency: 1 });
  expect([state, sent]).toEqual(["looked", []]);
  expect(w.state()).toEqual(want());
  // The lock went with the run, and with one that is stopped.
  w.stopAt = { n: 1, done: false };
  await expect(w.run({ fresh: true })).rejects.toThrow("stopped");
  w.stopAt = null;
  await w.run();
  expect(w.state()).toEqual(want());
});

describe("what a run cannot compare with", () => {
  const said = async (w: World, o: Partial<ConvexImportOptions> = {}) => {
    const log: string[] = [];
    await w.run({ ...o, log: (l) => log.push(l) });
    return log.filter((l) => l.startsWith("warning"));
  };
  const file = (what: string) => join(dir, readdirSync(dir).find((f) => f.endsWith(what))!);
  const world = async () => {
    configure();
    const w = new World();
    await w.run();
    return w;
  };

  it("a record without its state is kept, and said", async () => {
    const w = await world();
    const text = readFileSync(file(".sent.jsonl"), "utf8");
    rmSync(readdirSync(dir).filter((f) => /^convex-\w+\.json$/.test(f)).map((f) => join(dir, f))[0]!);
    expect(await said(w)).toEqual([expect.stringMatching(/^warning: the state file of an earlier run of this import is gone.*cannot tell/)]);
    expect(readFileSync(file(".old"), "utf8")).toBe(text);
  });

  it("the same snapshot in another file, into the same environment", async () => {
    const w = await world();
    const other = join(root, "copy.zip");
    writeFileSync(other, readFileSync(zip));
    expect(await said(w, { zip: other })).toEqual([expect.stringMatching(/^warning: .*snapshot\.zip was imported into this environment before .*cannot tell/)]);
  });

  it("a damaged record stops the run, and says what to do", async () => {
    const w = await world();
    writeFileSync(file(".sent.jsonl"), `{"t"\n${readFileSync(file(".sent.jsonl"), "utf8")}`);
    await expect(w.run()).rejects.toThrow(/is damaged: .*Nothing was sent.*move the file away/);
    expect(w.requests).toEqual([]);
  });
});

const cannotTell = expect.stringMatching(/^warning: an earlier run of this import left no whole record/);
it("a run after one that left no record says that it cannot tell", async () => {
  configure();
  const w = new World();
  w.stopAt = { n: 12, done: true };
  await expect(w.run()).rejects.toThrow("stopped");
  w.stopAt = null;
  for (const f of readdirSync(dir)) if (f.includes(".sent")) rmSync(join(dir, f));
  const log: string[] = [];
  await w.run({ log: (l) => log.push(l) });
  expect(log).toContainEqual(cannotTell);
  expect(w.state()).toEqual(want());
});

it("so does every later one, until --fresh sent all of it again", async () => {
  configure();
  const w = new World();
  await w.run();
  for (const f of readdirSync(dir)) if (f.includes(".sent")) rmSync(join(dir, f));
  const run = async (o: Partial<ConvexImportOptions> = {}) => {
    const log: string[] = [];
    await w.run({ ...o, log: (l) => log.push(l) });
    return log;
  };
  expect(await run()).toContainEqual(cannotTell);
  configure(V2);
  expect(await run()).toContainEqual(cannotTell);
  expect(w.requests).toEqual([]);
  expect(await run({ fresh: true })).toContainEqual(cannotTell);
  expect(await run()).not.toContainEqual(cannotTell);
  configure({ to: "v3-" });
  await expect(run()).rejects.toThrow(/another shard now/);
});

describe("the record", () => {
  const path = join(root, "record.jsonl");
  const upTo = (last: number) => ({ last, has: () => true });
  it("gives back the places it was given, across tables and runs, without an entry that was cut short", async () => {
    let r = SentRecord.create(path);
    for (let i = 1; i <= 12_000; i++) r.add("a", i, i % 7 ? [`org:${i % 3}`] : [null]);
    for (let i = 5; i <= 9; i++) r.add("b", i, ["org:1", "org:0"]);
    r.flush();
    r.close();
    const whole = readFileSync(path);
    for (const cut of [1, 10, 25]) {
      writeFileSync(path, whole.subarray(0, whole.length - cut));
      r = await SentRecord.open(path);
      expect([r.end("a"), r.end("b"), r.lacks("a", upTo(12_000))]).toEqual([12_000, 0, false]);
      r.close();
    }
    writeFileSync(path, whole);
    r = await SentRecord.open(path);
    r.add("a", 12_001, ["org:new"]);
    const a = r.reader("a");
    for (const i of [1, 6, 7, 4999, 5000, 5001, 11_999, 12_001]) expect(a(i), String(i)).toEqual(i === 12_001 ? ["org:new"] : i % 7 ? [`org:${i % 3}`] : [null]);
    expect(a(12_002)).toBeUndefined();
    expect([r.end("a"), r.end("b"), r.lacks("b", upTo(9)), r.lacks("b", { last: 9, has: (l) => l > 4 }), r.lacks("b", upTo(10))]).toEqual([12_001, 9, true, false, true]);
    const b = r.reader("b");
    expect([4, 5, 9, 10].map((i) => b(i))).toEqual([undefined, ["org:1", "org:0"], ["org:1", "org:0"], undefined]);
    r.close();
  });
});
