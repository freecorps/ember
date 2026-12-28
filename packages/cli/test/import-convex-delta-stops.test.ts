// `ember import convex --from-deployment` stopped at every request it makes, and run again (#456): with the same `route`, with
// another, and with what the deployment changed meanwhile. In memory: the environment keeps rows and nothing else. Between two requests a
// run only writes its state file in transactions, so a stop anywhere else is the same as one at the next request.
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { makeConvexId, seededRandom } from "@freecorps/ember-server";
import { loadProject, type Project } from "../src/config.ts";
import { onlyRun } from "../src/import-files.ts";
import { deltaKept, importConvexDeltas, type ConvexDeltaReport } from "../src/import-convex-delta.ts";
import type { ImportTarget } from "../src/import-convex.ts";
import { stateInMemory, TMP } from "./helpers.ts";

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

const root = join(TMP, `import-delta-stops-${process.pid}`);
const SCHEMA = `import { defineSchema, defineShard, defineTable, v } from "@freecorps/ember-server";
export default defineSchema({
  shards: { org: defineShard({ key: v.string() }) },
  tables: {
    plans: defineTable({ name: v.string() }).replicated(),
    projects: defineTable({ org: v.string(), name: v.string() }),
    tasks: defineTable({ projectId: v.id("projects"), title: v.string() }),
  },
});
`;
/** `v2`: another shard for every organization. */
const configure = (o: { v2?: boolean; skip?: string; nowhere?: string } = {}) =>
  writeFileSync(
    join(root, "ember", "import.config.ts"),
    `import { defineImport } from "@freecorps/ember-server";
export default defineImport({ route: (table, doc) => (table === "${o.nowhere ?? ""}" ? null : table === "plans" ? "global:main" : "org:${o.v2 ? "v2-" : ""}" + doc.org), via: {${o.nowhere ? "" : ` tasks: "projectId" `}}${o.skip ? `, skip: ["${o.skip}"]` : ""} });
`,
  );

type Doc = { _id: string; _creationTime: number; [k: string]: unknown };
const rnd = seededRandom(4561);
let made = 0;
const doc = (n: number, fields: object): Doc => ({ _id: makeConvexId(n, rnd), _creationTime: 1_700_000_000_000 + made++, ...fields });
const plans = ["free", "team"].map((name) => doc(10_061, { name }));
const projects = ["acme", "acme", "globex", "globex", "initech"].map((org, i) => doc(10_062, { org, name: `p${i}` }));
const tasks = [0, 1, 2, 3, 4, 0, 2].map((p, i) => doc(10_063, { projectId: projects[p]!._id, title: `t${i}` }));
const other = doc(10_063, { projectId: projects[4]!._id, title: "other" });
const late = doc(10_062, { org: "umbrella", name: "late" });

/** A deployment, whose pages have two documents. */
class Convex {
  /** A table that is missing from its list. */
  unlisted?: string;
  log: Array<{ ts: number; table: string; id: string; doc: Doc | null }> = [];
  write(table: string, id: string, d: Doc | null) {
    this.log.push({ ts: this.log.length + 1, table, id, doc: d });
  }
  /** The latest of each document written after `after`, at most `to`. */
  since(after: number, to = Infinity) {
    const last = new Map<string, (typeof this.log)[number]>();
    for (const e of this.log) if (e.ts <= to) last.set(e.id, e);
    return [...last.values()].filter((e) => e.ts > after).sort((a, b) => a.ts - b.ts);
  }
  docs = (table: string, at = Infinity) => this.since(0, at).filter((e) => e.table === table && e.doc).map((e) => e.doc!);
  answer(u: URL): object {
    const q = u.searchParams;
    if (u.pathname === "/api/json_schemas") return Object.fromEntries(["plans", "projects", "tasks"].filter((t) => t !== this.unlisted).map((t) => [t, {}]));
    if (u.pathname === "/api/list_snapshot") {
      const snapshot = Number(q.get("snapshot") ?? this.log.length);
      const from = Number(q.get("cursor") ?? 0);
      const all = this.docs(q.get("tableName")!, snapshot);
      return { values: all.slice(from, from + 2).map((d) => ({ ...d, _ts: snapshot })), hasMore: from + 2 < all.length, snapshot, cursor: String(from + 2) };
    }
    const all = this.since(Number(q.get("cursor")));
    return { values: all.slice(0, 2).map((e) => (e.doc ? { ...e.doc, _table: e.table, _ts: e.ts } : { _id: e.id, _table: e.table, _ts: e.ts, _deleted: true })), hasMore: all.length > 2, cursor: all.slice(0, 2).at(-1)?.ts ?? Number(q.get("cursor")) };
  }
}

/** An environment, and the deployment beside it. The request `stopAt` (counted for both) is the last one: not done, or done and its answer lost. */
class World {
  convex = new Convex();
  rows = new Map<string, Map<string, Doc>>();
  unfinished = new Set<string>();
  /** How many tables are imported (0: not looked at). */
  tables = 3;
  requests: string[] = [];
  stopAt: { n: number; done: boolean } | null = null;
  constructor() {
    rmSync(join(root, ".ember", "import"), { recursive: true, force: true });
    for (const [table, docs] of Object.entries({ plans, projects, tasks })) for (const d of docs) this.convex.write(table, d._id, d);
  }
  /** The same again, with its state file: `as` puts it back. */
  copy(): { as: () => World } {
    const dir = join(root, ".ember", "import");
    const files = existsSync(dir) ? readdirSync(dir).map((f) => [f, readFileSync(join(dir, f))] as const) : [];
    return {
      as: () => {
        const w = new World();
        w.convex.log = [...this.convex.log];
        w.rows = new Map([...this.rows].map(([shard, docs]) => [shard, new Map(docs)]));
        w.unfinished = new Set(this.unfinished);
        mkdirSync(dir, { recursive: true });
        for (const [f, bytes] of files) writeFileSync(join(dir, f), bytes);
        return w;
      },
    };
  }
  private step(name: string, act: () => object): Response {
    this.requests.push(name);
    const stops = this.stopAt?.n === this.requests.length;
    const out = stops && !this.stopAt!.done ? null : act();
    return stops ? new Response("stopped", { status: 400 }) : Response.json(out);
  }
  private readonly convexFetch = (async (input: RequestInfo | URL) => {
    const u = new URL(String(input));
    return this.step(u.pathname.split("/").at(-1)!, () => this.convex.answer(u));
  }) as typeof fetch;
  private readonly target: ImportTarget = {
    url: "http://127.0.0.1:2/",
    adminToken: "t",
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input)).pathname.split("/").at(-1)!;
      const b = JSON.parse(typeof init!.body === "string" ? init!.body : new TextDecoder().decode(init!.body as Uint8Array)) as { shard: string; table: string; docs: Doc[]; deletes: string[]; foreignIds: { convex: object } };
      return this.step(path, () => {
        if (path === "begin") {
          // A document that names one of another table is refused without its number.
          if (this.tables && Object.keys(b.foreignIds.convex).length !== this.tables) throw new Error(`table numbers: ${JSON.stringify(b.foreignIds)}`);
          return { ok: true, value: { converted: [] } };
        }
        if (path === "finish") return this.unfinished.delete(b.shard), { ok: true, value: {} };
        if (b.table === "plans" && b.shard !== "global:main") throw new Error("a copy");
        let here = this.rows.get(b.shard);
        if (!here) this.rows.set(b.shard, (here = new Map()));
        for (const d of b.docs) here.set(d._id, d);
        for (const id of b.deletes) here.delete(id);
        this.unfinished.add(b.shard);
        return { ok: true, value: { written: b.docs.length, invalid: [], deleted: b.deletes.length } };
      });
    }) as typeof fetch,
  };
  run(o: { fresh?: boolean | undefined; since?: string; deleteEmptied?: boolean; log?: string[] } = {}): Promise<ConvexDeltaReport> {
    this.requests = [];
    return importConvexDeltas({ project, target: this.target, deployment: "http://127.0.0.1:1", deployKey: "k", convexFetch: this.convexFetch, ...(o.fresh ? { fresh: true } : {}), ...(o.since ? { since: o.since } : {}), ...(o.deleteEmptied ? { deleteEmptied: true } : {}), log: (l) => o.log?.push(l) });
  }
  /** Where each document is, with its content. */
  state(): Record<string, string[]> {
    const out: Record<string, string[]> = {};
    for (const [shard, docs] of this.rows) for (const d of docs.values()) (out[d._id] ??= []).push(`${shard} ${JSON.stringify(d)}`);
    for (const x of Object.values(out)) x.sort();
    return out;
  }
  /** Where they all are when the whole deployment is imported anew. */
  want(v2 = false): Record<string, readonly string[]> {
    const org = new Map(this.convex.docs("projects").map((d) => [d._id, String(d.org)]));
    const at = (shard: string, d: Doc) => [d._id, [`${shard} ${JSON.stringify(d)}`]] as const;
    const of = (o: string) => `org:${v2 ? "v2-" : ""}${o}`;
    return Object.fromEntries([
      ...this.convex.docs("plans").map((d) => at("global:main", d)),
      ...this.convex.docs("projects").map((d) => at(of(String(d.org)), d)),
      ...this.convex.docs("tasks").filter((d) => org.has(String(d.projectId))).map((d) => at(of(org.get(String(d.projectId))!), d)),
    ]);
  }
}

let project: Project;
let forget: () => void;
beforeAll(() => {
  rmSync(root, { recursive: true, force: true });
  mkdirSync(join(root, "ember"), { recursive: true });
  forget = stateInMemory(root);
  writeFileSync(join(root, "ember.json"), JSON.stringify({ project: "stops", compatibilityDate: "2026-10-01", environments: { prod: {} }, resources: { files: true } }));
  writeFileSync(join(root, "ember", "schema.ts"), SCHEMA);
  configure();
  project = loadProject(root);
});
afterAll(() => {
  rmSync(root, { recursive: true, force: true });
  forget();
});

/** Deleted, moved, edited and new documents. (The task of a deleted project goes too, and one whose project moved is written again, as an app does.) */
const change = (c: Convex) => {
  c.write("projects", projects[0]!._id, null);
  for (const t of [tasks[0]!, tasks[5]!]) c.write("tasks", t._id, null);
  c.write("projects", projects[2]!._id, { ...projects[2]!, org: "initech" });
  for (const t of [tasks[2]!, tasks[6]!]) c.write("tasks", t._id, { ...t, title: "moved" });
  c.write("projects", projects[1]!._id, { ...projects[1]!, name: "edited" });
  c.write("projects", late._id, late);
  c.write("plans", plans[0]!._id, null);
};
/** Between the stop and the next run: what had moved moves again, and is gone, and a new one is gone too. */
const later = (c: Convex) => {
  c.write("projects", projects[2]!._id, { ...projects[2]!, org: "umbrella" });
  c.write("tasks", tasks[2]!._id, { ...tasks[2]!, title: "again" });
  c.write("tasks", tasks[6]!._id, null);
  c.write("projects", late._id, null);
};

/** The run that is stopped, from an environment that `before` left. */
const RUNS: Record<string, { before: (w: World) => Promise<unknown>; fresh?: boolean }> = {
  "the first snapshot": { before: async () => undefined },
  "deltas": { before: async (w) => (await w.run(), change(w.convex)) },
  "--fresh after an import, with documents deleted and moved since": { before: async (w) => (await w.run(), change(w.convex)), fresh: true },
};

describe.each(Object.keys(RUNS))("stopped at each request: %s", (name) => {
  const { before, fresh } = RUNS[name]!;
  /** Every stop of the run: with the request done, and not. */
  async function each(next: (w: World, at: string) => Promise<void>): Promise<void> {
    configure();
    const start = new World();
    await before(start);
    const prepared = start.copy();
    const whole = prepared.as();
    await whole.run({ fresh });
    expect(whole.state()).toEqual(whole.want());
    expect([...whole.unfinished]).toEqual([]);
    const kinds = [...whole.requests];
    expect(new Set(kinds)).toEqual(new Set([...(kinds.includes("list_snapshot") ? ["list_snapshot"] : []), "json_schemas", "document_deltas", "begin", "batch", "finish"]));
    for (let n = 1; n <= kinds.length; n++) {
      for (const done of [false, true]) {
        configure();
        const w = prepared.as();
        w.stopAt = { n, done };
        // (`json_schemas` may fail: the run goes on without it.)
        await w.run({ fresh }).then(() => expect(kinds[n - 1]).toBe("json_schemas"), (e: Error) => expect(e.message).toContain("stopped"));
        w.stopAt = null;
        await next(w, `request ${n} (${kinds[n - 1]}), ${done ? "done" : "not done"}`);
      }
    }
  }
  /** Every document in one shard, with its last content; none that is gone; every shard finished. */
  const once = (w: World, at: string) => {
    const content = (s: Record<string, readonly string[]>) => Object.fromEntries(Object.entries(s).map(([id, x]) => [id, x.map((y) => y.slice(y.indexOf(" ")))]));
    expect(content(w.state()), at).toEqual(content(w.want()));
    expect([...w.unfinished], at).toEqual([]);
  };

  it("the next run ends as if none had stopped", async () => {
    await each(async (w, at) => {
      await w.run();
      expect(w.state(), at).toEqual(w.want());
      expect([...w.unfinished], at).toEqual([]);
    });
  }, 60_000);

  it("another route in the next run: each document in one shard; a --fresh then takes them all to the new one", async () => {
    await each(async (w, at) => {
      configure({ v2: true });
      await w.run();
      once(w, at);
      await w.run({ fresh: true });
      expect(w.state(), at).toEqual(w.want(true));
      expect([...w.unfinished], at).toEqual([]);
    });
  }, 60_000);

  it("documents that changed again before the next run: each in one shard, and none that is gone", async () => {
    await each(async (w, at) => {
      later(w.convex);
      await w.run();
      once(w, at);
    });
  }, 60_000);

  it("--fresh as the next run, stopped again, and once more", async () => {
    await each(async (w, at) => {
      configure({ v2: true });
      w.stopAt = { n: 9, done: true };
      await expect(w.run({ fresh: true })).rejects.toThrow("stopped");
      w.stopAt = null;
      await w.run();
      expect(w.state(), at).toEqual(w.want(true));
      expect([...w.unfinished], at).toEqual([]);
    });
  }, 60_000);
});

it("a page with several revisions of a document, there and back: it is where the last one says, and nowhere else", async () => {
  configure();
  for (const orgs of [["globex", "acme"], ["globex", "initech"], ["acme", "globex", "acme", "globex"]]) {
    const w = new World();
    await w.run();
    const page = orgs.map((org, i) => ({ ts: 100 + i, table: "projects", id: projects[0]!._id, doc: { ...projects[0]!, org, name: `r${i}` } }));
    w.convex.answer = ((answer) => (u: URL) => (u.pathname.endsWith("document_deltas") ? { values: page.map((e) => ({ ...e.doc, _table: e.table, _ts: e.ts })), hasMore: false, cursor: 200 } : answer(u)))(w.convex.answer.bind(w.convex));
    await w.run();
    w.convex.log.push(page.at(-1)!);
    expect(w.state()[projects[0]!._id], orgs.join()).toEqual(w.want()[projects[0]!._id]);
  }
});

it("a second run into the same environment at the same time stops before it asks or sends anything (#837)", async () => {
  configure();
  const w = new World();
  const { stateFile } = await w.run();
  const release = onlyRun(stateFile.slice(0, -".sqlite".length), "it");
  await expect(w.run()).rejects.toThrow(`another run of this import (http://127.0.0.1:1 into http://127.0.0.1:2/) is going on (process ${process.pid}, since `);
  expect(w.requests).toEqual([]);
  release();
  await w.run();
  expect(w.state()).toEqual(w.want());
});

describe("--fresh", () => {
  it("counts what it moved and deleted, and says so", async () => {
    configure();
    const w = new World();
    await w.run();
    change(w.convex);
    const log: string[] = [];
    const r = await w.run({ fresh: true, log });
    // Moved: a project and its two tasks. Deleted: a project, its two tasks, a plan.
    expect(r.snapshot).toMatchObject({ done: true, documents: 11, moved: 3, deletes: 4 });
    // Of every table, before the first is deleted.
    const said = (table: string, n: number, of: number, now: number) => `${table}: ${n} of the ${of} document(s) that earlier runs sent were not sent again (not in the new snapshot, or without a shard now); it sent ${now}: deleting them`;
    expect(log.filter((l) => l.includes("earlier runs"))).toEqual([said("plans", 1, 2, 1), said("projects", 1, 5, 5), said("tasks", 2, 7, 5)]);
    expect(r.kept).toBeUndefined();
    expect(w.state()).toEqual(w.want());
  });

  describe("a table that would lose everything", () => {
    const rowsOf = (w: World, table: { _id: string }[]) => table.filter((d) => w.state()[d._id]).length;
    const deletes = (w: World) => w.requests.length;
    it.each([
      ["the deployment has none of its documents any more", (w: World) => tasks.forEach((t) => w.convex.write("tasks", t._id, null)), "tasks: 7 of the 7 document(s) that earlier runs sent were not sent again"],
      ["it has others in their place", (w: World) => (tasks.forEach((t) => w.convex.write("tasks", t._id, null)), w.convex.write("tasks", other._id, other)), "it sent 1: kept"],
      ["its list lacks the table", (w: World) => void (w.convex.unlisted = "tasks"), "tasks: 7 of the 7 document(s) that earlier runs sent are of a table that the deployment does not list: kept"],
      ["the route gives them no shard now", () => configure({ nowhere: "tasks" }), "without a shard now); it sent 0: kept"],
    ])("%s: they stay, the run says so, and so does each later one; with deleteEmptied they go", async (_name, empty, line) => {
      configure();
      const start = new World();
      await start.run();
      empty(start);
      const { as } = start.copy();
      const unlisted = start.convex.unlisted;
      const again = () => {
        const w = as();
        // (A table without a document has no number.)
        w.tables = 0;
        if (unlisted) w.convex.unlisted = unlisted;
        return w;
      };
      const w = again();
      const log: string[] = [];
      const r = await w.run({ fresh: true, log });
      expect(r.kept).toEqual({ tasks: 7 });
      expect(deltaKept(r)).toContain("7 of tasks");
      expect(log).toContainEqual(expect.stringContaining(line));
      expect(rowsOf(w, tasks)).toBe(7);
      expect((await w.run()).kept).toEqual({ tasks: 7 });
      // Another --fresh does not take them either, were there others by now.
      expect((await w.run({ fresh: true })).kept).toEqual({ tasks: 7 });
      expect((await w.run({ fresh: true, since: String(w.convex.log.length) })).kept).toEqual({ tasks: 7 });
      // Later, and at once.
      const said: string[] = [];
      expect((await w.run({ deleteEmptied: true, log: said })).kept).toBeUndefined();
      expect(said).toContainEqual("tasks: 7 document(s) that a --fresh kept: deleting them");
      expect(rowsOf(w, tasks)).toBe(0);
      expect((await w.run()).kept).toBeUndefined();
      const at = again();
      expect((await at.run({ fresh: true, deleteEmptied: true })).kept).toBeUndefined();
      expect(rowsOf(at, tasks)).toBe(0);
      expect(rowsOf(at, [other])).toBe(rowsOf(w, [other]));
      expect([...at.unfinished, ...w.unfinished]).toEqual([]);
    });

    it("all of the tables at once: nothing is deleted; those that come back are no longer counted", async () => {
      configure();
      const w = new World();
      w.tables = 0;
      await w.run();
      const had = w.state();
      const log = w.convex.log;
      w.convex.log = [];
      expect((await w.run({ fresh: true })).kept).toEqual({ plans: 2, projects: 5, tasks: 7 });
      expect(w.state()).toEqual(had);
      w.convex.log = [...log, ...log.filter((e) => e.table === "plans").map((e) => ({ ...e, ts: e.ts + 100 }))];
      expect((await w.run()).kept).toBeUndefined();
      expect(w.state()).toEqual(had);
    });

    it("stopped at each request of the deletion: the next run ends it", async () => {
      configure();
      const start = new World();
      await start.run();
      for (const t of tasks) start.convex.write("tasks", t._id, null);
      start.tables = 0;
      await start.run({ fresh: true });
      const { as: copy } = start.copy();
      const as = () => Object.assign(copy(), { tables: 0 });
      const whole = as();
      await whole.run({ deleteEmptied: true });
      for (let n = 1; n <= deletes(whole); n++) {
        for (const done of [false, true]) {
          const w = as();
          w.stopAt = { n, done };
          await w.run({ deleteEmptied: true }).catch(() => undefined);
          w.stopAt = null;
          expect((await w.run({ deleteEmptied: true })).kept).toBeUndefined();
          expect(w.state(), `request ${n}`).toEqual(w.want());
          expect([...w.unfinished], `request ${n}`).toEqual([]);
        }
      }
    });
  });

  it("an earlier version ends a stopped --fresh: the next run deletes what is left, and --since is not refused", async () => {
    for (const since of [false, true]) {
      configure();
      const w = new World();
      const { stateFile } = await w.run();
      change(w.convex);
      w.stopAt = { n: 9, done: true };
      await expect(w.run({ fresh: true })).rejects.toThrow("stopped");
      w.stopAt = null;
      // What it does: the rest of the snapshot, with the routes alone and no deletion.
      const db = new DatabaseSync(stateFile);
      const org = new Map(w.convex.docs("projects").map((d) => [d._id, String(d.org)]));
      const ends: Array<[string, Doc, string | null]> = [
        ...w.convex.docs("plans").map((d): [string, Doc, string] => ["plans", d, "global:main"]),
        ...w.convex.docs("projects").map((d): [string, Doc, string] => ["projects", d, `org:${d.org}`]),
        ...w.convex.docs("tasks").map((d): [string, Doc, string | null] => ["tasks", d, org.has(String(d.projectId)) ? `org:${org.get(String(d.projectId))}` : null]),
      ];
      for (const [table, d, shard] of ends) {
        db.prepare(`INSERT INTO routes (id, tbl, shard) VALUES (?, ?, ?) ON CONFLICT (id) DO UPDATE SET shard = excluded.shard`).run(d._id, table, shard);
        if (shard) w.rows.set(shard, (w.rows.get(shard) ?? new Map()).set(d._id, d));
      }
      const cursor = String(w.convex.log.length);
      for (const [k, v] of [["phase", "deltas"], ["cursor", cursor]]) db.prepare(`INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value`).run(k!, v!);
      db.close();
      expect(w.state()).not.toEqual(w.want());
      const r = await w.run(since ? { since: cursor } : {});
      expect(r.snapshot.deletes).toBeGreaterThan(0);
      expect(w.state()).toEqual(w.want());
      expect((await w.run()).snapshot.deletes).toBe(0);
    }
  });

  it("the state file of an earlier version, which has the routes alone: nothing stays behind", async () => {
    configure();
    const w = new World();
    const { stateFile } = await w.run();
    const db = new DatabaseSync(stateFile);
    db.exec(`DROP TABLE held; DROP TABLE unfinished; DELETE FROM meta WHERE key = 'gen'`);
    db.close();
    change(w.convex);
    await w.run({ fresh: true });
    expect(w.state()).toEqual(w.want());
  });

  it("a table that is not imported now: its documents stay, and the run says so", async () => {
    configure();
    const w = new World();
    await w.run();
    configure({ skip: "tasks" });
    w.tables = 2;
    const log: string[] = [];
    await w.run({ fresh: true, log });
    expect(w.state()).toEqual(w.want());
    expect(log).toContainEqual(expect.stringContaining("tasks: 7 document(s) that an earlier run sent stay where they are"));
  });

  it("--since skips the snapshot: refused until a stopped --fresh is through; with --fresh it deletes nothing that it cannot place", async () => {
    configure();
    const w = new World();
    const { cursor } = await w.run();
    change(w.convex);
    w.stopAt = { n: 9, done: true };
    await expect(w.run({ fresh: true })).rejects.toThrow("stopped");
    w.stopAt = null;
    await expect(w.run({ since: cursor! })).rejects.toThrow(/--since skips the snapshot.*without --since \(it resumes\)/);
    await expect(w.run({ since: cursor!, fresh: true })).rejects.toThrow("--since skips the snapshot");
    await w.run();
    expect(w.state()).toEqual(w.want());
    // No route is known: a task whose project is not in the deltas is not placed, and stays.
    w.convex.write("tasks", tasks[1]!._id, { ...tasks[1]!, title: "alone" });
    const had = w.state();
    expect((await w.run({ since: String(w.convex.log.length - 1), fresh: true })).deltas).toMatchObject({ orphans: 1, moved: 0 });
    expect(w.state()).toEqual(had);
    // The next whole one knows of them all the same.
    w.convex.write("tasks", tasks[3]!._id, null);
    w.convex.write("projects", projects[3]!._id, null);
    await w.run({ fresh: true });
    expect(w.state()).toEqual(w.want());
  });
});
