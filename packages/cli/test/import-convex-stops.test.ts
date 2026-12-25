// `ember import convex <snapshot.zip>` stopped at every request it makes, and run again (#813): with the same `route`, with another, and
// with `--fresh`. In memory: the environment keeps rows and nothing else. Between two requests a run writes its state file whole and appends
// to its record, so a stop anywhere else is one at the next request, or one with the end of the record cut off.
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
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
vi.mock("node:fs", async (original) => ({ ...(await original<typeof import("node:fs")>()), fsyncSync: () => {} }));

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

/** An environment. The request `stopAt` is the last one: not done, or done and its answer lost. */
class World {
  rows = new Map<string, Map<string, Doc>>();
  unfinished = new Set<string>();
  requests: string[] = [];
  /** `shard table n` of each delete. */
  deletes: string[] = [];
  stopAt: { n: number; done: boolean } | null = null;
  /** The titles and names that no shard takes. */
  refuses: (shard: string, d: Doc) => boolean = () => false;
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
      const b = JSON.parse(typeof init!.body === "string" ? init!.body : new TextDecoder().decode(init!.body as Uint8Array)) as { shard: string; table: string; docs: Doc[]; deletes?: string[] };
      this.requests.push(b.deletes ? "delete" : path);
      const stops = this.stopAt?.n === this.requests.length;
      const value = stops && !this.stopAt!.done ? null : this.answer(path, b);
      return stops ? new Response("stopped", { status: 400 }) : Response.json({ ok: true, value });
    }) as typeof fetch,
  };
  private answer(path: string, b: { shard: string; table: string; docs: Doc[]; deletes?: string[] }): object {
    if (path === "begin") return { converted: [] };
    if (path === "finish") return this.unfinished.delete(b.shard), {};
    if (b.table === "plans" && b.shard !== "global:main") throw new Error("a copy");
    let here = this.rows.get(b.shard);
    if (!here) this.rows.set(b.shard, (here = new Map()));
    const invalid = b.docs.flatMap((d, index) => (this.refuses(b.shard, d) ? [{ index, id: d._id, message: "no" }] : []));
    for (const d of b.docs) if (!this.refuses(b.shard, d)) here.set(d._id, d);
    if (b.deletes) {
      this.deletes.push(`${b.shard} ${b.table} ${b.deletes.length}`);
      // Never the last one there is.
      for (const id of b.deletes) if (![...this.rows].some(([s, docs]) => s !== b.shard && docs.has(id))) throw new Error(`the only ${b.table} ${id}`);
      for (const id of b.deletes) here.delete(id);
    }
    this.unfinished.add(b.shard);
    return { written: b.docs.length - invalid.length, invalid };
  }
  run(o: Partial<ConvexImportOptions> = {}): Promise<ConvexImportReport> {
    this.requests = [];
    return importConvex({ project, target: this.target, zip, batchDocs: 2, checkpointEvery: 4, ...o });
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
const RUNS: Record<string, { before: (w: World) => Promise<unknown>; route: Route; fresh?: boolean }> = {
  "the first import": { before: async () => undefined, route: {} },
  "--fresh with another route after an import": { before: async (w) => (configure(), await w.run()), route: V2, fresh: true },
};

describe.each(Object.keys(RUNS))("stopped at each request: %s", (name) => {
  const r = RUNS[name]!;
  /** Every stop of the run: with the request done, and not. */
  async function each(next: (w: World, at: string) => Promise<void>): Promise<void> {
    const start = new World();
    await r.before(start);
    const prepared = start.copy();
    configure(r.route);
    const whole = prepared.as();
    await whole.run({ fresh: !!r.fresh });
    expect(whole.state()).toEqual(want());
    expect([...whole.unfinished]).toEqual([]);
    const kinds = [...whole.requests];
    expect(new Set(kinds)).toEqual(new Set(["begin", "batch", "finish", ...(r.fresh ? ["delete"] : [])]));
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
  const whole = (w: World, at: string) => {
    expect(w.state(), at).toEqual(want());
    expect([...w.unfinished], at).toEqual([]);
  };

  it("the same route goes on, also after the end of the record was cut off, and every document ends in one shard", async () => {
    let n = 0;
    await each(async (w, at) => {
      if (n++ % 2) appendFileSync(join(dir, readdirSync(dir).find((f) => f.includes(".sent"))!), `{"t":"tasks","l":1,"p":[9`);
      await w.run();
      whole(w, at);
    });
  }, 60_000);

  it("another route stops before it sends anything, and --fresh then leaves each document in its new shard alone", async () => {
    let early = 0;
    await each(async (w, at) => {
      configure({ to: "v3-" });
      const before = w.state();
      const e = await w.run().then(() => null, (x: Error) => x);
      // (Stopped among the plans, which have one shard whatever the route says.)
      if (!e) {
        early++;
        return whole(w, at);
      }
      expect(e?.message, at).toMatch(/has changed since this import began: \d+ document\(s\) .* have another shard now .*Nothing was sent/);
      expect(w.requests, at).toEqual([]);
      expect(w.state(), at).toEqual(before);
      await w.run({ fresh: true });
      whole(w, at);
    });
    expect(early).toBe(r.fresh ? 0 : 4);
  }, 60_000);

  it("--fresh with another route, stopped again, and --fresh with a third", async () => {
    await each(async (w, at) => {
      configure({ to: "v3-" });
      w.stopAt = { n: 9, done: true };
      await expect(w.run({ fresh: true })).rejects.toThrow("stopped");
      w.stopAt = null;
      configure({ half: true });
      await w.run({ fresh: true });
      whole(w, at);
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
  const moves = (r: ConvexImportReport) => readFileSync(r.movedFile!, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { table: string; id: string; to: string | null; from: string[] });

  it("says how many leave which shard before it sends anything, names them in a file, and deletes nothing else", async () => {
    const w = await imported();
    configure({ half: true });
    const log: string[] = [];
    const sent: number[] = [];
    const r = await w.run({ fresh: true, log: (l) => (log.push(l), sent.push(w.requests.length)) });
    const said = (t: string, n: number) => `${t}: ${n} document(s) of earlier runs have another shard now: each is deleted from the old one once it is in the new one (org:globex: ${n})`;
    const lines = log.filter((l) => l.includes("of earlier runs"));
    expect(lines).toEqual([said("projects", 2), said("tasks", 3), said("teams", 1)]);
    for (const l of lines) expect(sent[log.indexOf(l)]).toBe(0);
    const globex = [projects[1]!, projects[4]!, tasks[1]!, tasks[4]!, tasks[6]!, teams[1]!];
    expect(moves(r).map((m) => m.id)).toEqual(globex.map((d) => d._id));
    expect(moves(r)[0]).toMatchObject({ table: "projects", to: "org:v2-globex", from: ["org:globex"] });
    expect(w.deletes).toEqual(["org:globex projects 2", "org:globex tasks 3", "org:globex teams 1"]);
    expect(r.tables.tasks!.moved).toBe(3);
    expect(w.state()).toEqual(want());
    // Nothing is left to delete.
    await w.run();
    await w.run({ fresh: true });
    expect(w.deletes.length).toBe(3);
  });

  it("a document that has no shard now stays and is named; with a shard again, it goes there alone", async () => {
    const w = await imported();
    configure({ ...V2, nowhere: true });
    const log: string[] = [];
    const r = await w.run({ fresh: true, log: (l) => log.push(l) });
    expect(log).toContainEqual("warning: teams: 3 document(s) of earlier runs have no shard now: they stay where they are (org:acme: 1, org:globex: 1, org:initech: 1)");
    expect(moves(r).filter((m) => m.to === null).map((m) => m.id)).toEqual(teams.map((d) => d._id));
    expect(teams.map((d) => w.state()[d._id])).toEqual([["org:acme"], ["org:globex"], ["org:initech"]]);
    configure(V2);
    await expect(w.run()).rejects.toThrow(/3 document\(s\) .*: no shard, now "org:v2-acme"/);
    await w.run({ fresh: true });
    expect(w.state()).toEqual(want());
  });

  it("a document that its new shard refuses stays in the old one, and a later --fresh knows it", async () => {
    const w = await imported();
    configure(V2);
    w.refuses = (shard, d) => shard.startsWith("org:v2-") && d.title === "t3";
    const r = await w.run({ fresh: true });
    const t3 = tasks[3]!._id;
    expect(w.state()).toEqual({ ...want(), [t3]: ["org:acme"] });
    expect(r.warnings).toContainEqual(expect.stringContaining("tasks: 1 document(s) that should have changed shards were refused by the new one, and stay in the old one"));
    w.refuses = () => false;
    await w.run({ fresh: true });
    expect(w.state()).toEqual(want());
  });

  it("--only: what the other tables sent leaves its old shard when they are sent", async () => {
    const w = await imported();
    configure(V2);
    await w.run({ fresh: true, only: ["teams"] });
    expect(w.state()[teams[0]!._id]).toEqual(["org:v2-acme"]);
    expect(w.state()[projects[0]!._id]).toEqual(["org:acme"]);
    await w.run();
    expect(w.state()).toEqual(want());
  });

  it("a table that is skipped now stays where it is, and the run says so", async () => {
    const w = await imported();
    configure({ ...V2, skip: "teams" });
    const log: string[] = [];
    await w.run({ fresh: true, log: (l) => log.push(l) });
    expect(log).toContainEqual("warning: teams: 3 document(s) that an earlier run read stay where they are: the table is not imported now");
    expect(w.state()[teams[0]!._id]).toEqual(["org:acme"]);
    // Not forgotten.
    configure(V2);
    await w.run({ fresh: true });
    expect(w.state()).toEqual(want());
  });
});

it("a run after one that left no record says that it cannot tell", async () => {
  configure();
  const w = new World();
  w.stopAt = { n: 12, done: true };
  await expect(w.run()).rejects.toThrow("stopped");
  w.stopAt = null;
  for (const f of readdirSync(dir)) if (f.includes(".sent")) rmSync(join(dir, f));
  const log: string[] = [];
  await w.run({ log: (l) => log.push(l) });
  expect(log).toContainEqual(expect.stringMatching(/^warning: an earlier run of this import left no record of the shards/));
  expect(w.state()).toEqual(want());
});

describe("the record", () => {
  const path = join(root, "record.jsonl");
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
      expect([r.end("a"), r.end("b"), r.covers("a", 12_000)]).toEqual([12_000, 0, true]);
      r.close();
    }
    writeFileSync(path, whole);
    r = await SentRecord.open(path);
    r.add("a", 12_001, ["org:new"]);
    const a = r.reader("a");
    for (const i of [1, 6, 7, 4999, 5000, 5001, 11_999, 12_001]) expect(a(i), String(i)).toEqual(i === 12_001 ? ["org:new"] : i % 7 ? [`org:${i % 3}`] : [null]);
    expect(a(12_002)).toBeUndefined();
    expect([r.end("a"), r.end("b"), r.covers("b", 9)]).toEqual([12_001, 9, false]);
    r.settle("b", [7]);
    r.close();
    r = await SentRecord.open(path);
    const b = r.reader("b");
    expect([4, 5, 7, 9, 10].map((i) => b(i))).toEqual([undefined, ["org:1"], ["org:1", "org:0"], ["org:1"], undefined]);
    r.close();
  });
  it("one that is damaged elsewhere stops the run", async () => {
    writeFileSync(path, `{"t":"a","l":1,"n":[["org:1"]],"p":[1]}\n{"t"\n{"t":"a","l":2,"p":[1]}\n`);
    await expect(SentRecord.open(path)).rejects.toThrow(/where an earlier run of this import sent each document, cannot be read/);
  });
});
