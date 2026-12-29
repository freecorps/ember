// `ember import convex` with --plan, --digest and --partition (docs/design/import-at-scale.md §5), against a target that keeps what it is sent.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { defineImport, defineSchema, defineShard, defineTable, makeConvexId, seededRandom, v } from "@freecorps/ember-server";
import type { Project } from "../src/config.ts";
import { importConvex, type ConvexImportOptions } from "../src/import-convex.ts";
import { isMine, parsePartition, PlanDigest } from "../src/import-partition.ts";
import { ZipWriter } from "../src/zip.ts";
import { TMP } from "./helpers.ts";

let route: (table: string, doc: Record<string, unknown>) => string | null = () => null;
let transform: ((table: string, doc: Record<string, unknown>) => Record<string, unknown>) | undefined;
let code = "";
vi.mock("../src/build.ts", async (original) => ({
  ...(await original<typeof import("../src/build.ts")>()),
  loadProjectCode: async () => ({
    schema: defineSchema({
      shards: { org: defineShard({ key: v.string() }) },
      tables: { notes: defineTable({ org: v.string(), title: v.string(), file: v.optional(v.file()) }), lines: defineTable({ note: v.id("notes") }) },
    }),
    codeHash: code,
    importConfig: defineImport({ route: (t: string, d: unknown) => route(t, d as Record<string, unknown>), via: { lines: "note" }, ...(transform ? { transform: (t: string, d: Record<string, unknown>) => transform!(t, d) } : {}) } as unknown as Parameters<typeof defineImport>[0]),
  }),
}));

const root = join(TMP, `import-partition-${process.pid}`);
const project = { root, dir: root, stateDir: join(root, ".ember") } as unknown as Project;
const files = join(root, ".ember", "import");
const byOrg = (t: string, d: Record<string, unknown>) => (t === "_storage" ? "org:files" : d.org === "nobody" ? null : `org:${String(d.org)}`);
beforeAll(() => {
  rmSync(root, { recursive: true, force: true });
  mkdirSync(root, { recursive: true });
});
beforeEach(() => {
  rmSync(files, { recursive: true, force: true });
  [route, transform, code] = [byOrg, undefined, "one"];
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

const rnd = seededRandom(17);
const ORGS = 30;
let zip = "";
beforeAll(async () => {
  zip = join(root, "snapshot.zip");
  const w = new ZipWriter(zip);
  const numbers: Record<string, number> = { notes: 10001, lines: 10002 };
  await w.add("_tables/documents.jsonl", Object.entries(numbers).map(([name, id]) => `${JSON.stringify({ name, id })}\n`).join(""));
  const file = () => makeConvexId(3, rnd);
  const stored = Array.from({ length: 12 }, () => ({ _id: file(), _creationTime: 1e12, contentType: "text/plain" }));
  const notes = Array.from({ length: 200 }, (_, i) => ({ _id: makeConvexId(10001, rnd), _creationTime: 1e12 + i, org: i % 40 === 7 ? "nobody" : `o${i % ORGS}`, title: `n${i}`, ...(i < 24 ? { file: stored[i % 11]!._id } : {}) }));
  await w.add("notes/documents.jsonl", notes.map((x) => `${JSON.stringify(x)}\n`).join(""));
  await w.add("lines/documents.jsonl", Array.from({ length: 400 }, (_, i) => `${JSON.stringify({ _id: makeConvexId(10002, rnd), _creationTime: 1e12 + i, note: notes[(i * 7) % 200]!._id })}\n`).join(""));
  await w.add("_storage/documents.jsonl", stored.map((x) => `${JSON.stringify(x)}\n`).join(""));
  for (const [i, x] of stored.entries()) await w.add(`_storage/${x._id}.txt`, `bytes of ${i}`);
  await w.close();
});

/** Shards that keep what they are sent, and how often. */
function target() {
  const rows = new Map<string, number>();
  const has = new Set<string>();
  const finished: string[] = [];
  let [calls, breakAt] = [0, Infinity];
  const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const path = url.pathname.split("/").at(-1)!;
    if (path === "capabilities") return Response.json({ features: ["import/load"] });
    if (++calls >= breakAt) return new Response("gone", { status: 500 });
    if (path === "blob") return Response.json({ ok: true, value: {} });
    const b = JSON.parse(typeof init!.body === "string" ? init!.body : new TextDecoder().decode(init!.body as Uint8Array)) as { shard: string; tables: Array<{ table: string; docs: Array<{ _id: string }> }>; rows: Array<{ id: string }>; close?: boolean };
    const add = (k: string) => rows.set(k, (rows.get(k) ?? 0) + 1);
    if (path === "load") {
      if (b.close) return Response.json({ ok: true, value: { state: "closed" } });
      for (const t of b.tables) for (const d of t.docs) add(`${b.shard} ${t.table} ${JSON.stringify(d)}`);
      return Response.json({ ok: true, value: { state: "applied", tables: b.tables.map((t) => ({ table: t.table, written: t.docs.length, invalid: [] })) } });
    }
    // (A block of files that a stop cut goes again: once or twice is the same.)
    if (path === "files") for (const r of b.rows) has.add(`${b.shard} file ${r.id}`);
    if (path === "finish") finished.push(b.shard);
    return Response.json({ ok: true, value: {} });
  }) as typeof globalThis.fetch;
  return {
    finished,
    calls: () => calls,
    /** Every call from the `n`th on from now fails. */
    fail: (n: number) => void (breakAt = calls + n),
    heal: () => void (breakAt = Infinity),
    all: () => [...[...rows].map(([k, n]) => `${n} ${k}`), ...has].sort(),
    shards: () => new Set([...rows.keys(), ...has].map((k) => k.split(" ")[0]!)),
    run: (o: Partial<ConvexImportOptions> = {}) => importConvex({ project, zip, patienceMs: 0, batchDocs: 3, ...o, target: { url: "http://127.0.0.1:3/", adminToken: "t", fetch } }),
  };
}

describe("--partition", () => {
  it("is i/N, of two machines or more", () => {
    expect(parsePartition("2/16")).toEqual({ i: 2, n: 16 });
    for (const x of ["0/2", "3/2", "1/1", "1", "1/2/3", "a/b", "1.5/2", "-1/2", "01/2", ""]) expect(() => parsePartition(x), x).toThrow(/i\/N/);
  });

  it("gives each shard to one machine, and always to the same one", () => {
    const names = Array.from({ length: 2000 }, (_, i) => `org:${i}`);
    for (const n of [2, 3, 7]) {
      const of = Array.from({ length: n }, (_, i) => isMine({ i: i + 1, n }));
      const counts = of.map((mine) => names.filter(mine).length);
      for (const s of names) expect(of.filter((mine) => mine(s))).toHaveLength(1);
      for (const c of counts) expect(Math.abs(c - 2000 / n)).toBeLessThan(200);
    }
    // Machines may have different versions of the CLI: these must never change.
    expect(["org:a", "org:b", "org:acme", "global:main", "org:é", "org:42"].map((s) => [1, 2, 3, 4].find((i) => isMine({ i, n: 4 })(s)))).toEqual([3, 3, 4, 3, 1, 3]);
  });

  it.each([2, 3, 5])("%i machines together send what one run sends, each its own shards, also after a stop", async (n) => {
    const one = target();
    const whole = await one.run();
    rmSync(files, { recursive: true });
    const { digest } = await target().run({ plan: true });
    expect(digest).toBe(whole.digest);
    const all = target();
    const seen: string[] = [];
    for (let i = 1; i <= n; i++) {
      // (Its own folder, as on another machine.)
      rmSync(files, { recursive: true });
      const [before, ended] = [all.shards(), all.finished.length];
      const o = { partition: { i, n }, digest: digest! };
      if (i % 2) {
        all.fail(4);
        await expect(all.run(o)).rejects.toThrow(/500/);
        all.heal();
      }
      const r = await all.run(o);
      const mine = [...all.shards()].filter((s) => !before.has(s)).sort();
      expect(mine).toEqual(r.shards);
      expect([...mine, ...all.finished.slice(ended)].filter((s) => !isMine({ i, n })(s))).toEqual([]);
      for (const x of Object.values(r.tables)) expect(x.read).toBe(x.imported + x.invalid + x.skipped + x.orphans + x.elsewhere!);
      const calls = all.calls();
      await all.run(o);
      expect(all.calls()).toBe(calls);
      seen.push(...mine);
    }
    expect(all.all()).toEqual(one.all());
    expect([...new Set(all.finished)].sort()).toEqual([...new Set(one.finished)].sort());
    expect(seen.sort()).toEqual(whole.shards);
  });

  it("can go on beside each other on one machine", async () => {
    const [one, all] = [target(), target()];
    const { digest } = await one.run();
    rmSync(files, { recursive: true });
    await Promise.all([1, 2, 3].map((i) => all.run({ partition: { i, n: 3 }, digest: digest! })));
    expect(all.all()).toEqual(one.all());
  });

  it("needs --digest, and is not for a dry run", async () => {
    const t = target();
    await expect(t.run({ partition: { i: 1, n: 2 } })).rejects.toThrow(/--partition needs --digest/);
    for (const o of [{ plan: true }, { digest: "1-0" }, { partition: { i: 1, n: 2 }, digest: "1-0" }]) await expect(t.run({ dryRun: true, ...o })).rejects.toThrow(/--dry-run/);
    expect(t.calls()).toBe(0);
  });

  it("stops where another division sent something, and not where one only made a plan", async () => {
    const t = target();
    const { digest } = await t.run({ plan: true });
    const p = { partition: { i: 1, n: 2 }, digest: digest! };
    await t.run({ plan: true, partition: { i: 2, n: 3 } });
    t.fail(2);
    await expect(t.run(p)).rejects.toThrow(/500/);
    t.heal();
    expect(readdirSync(files).filter((f) => /^convex-[0-9a-f]{16}(-2of3)?\.(json|plan)/.test(f))).toEqual([]);
    const calls = t.calls();
    const there = readdirSync(files);
    await expect(t.run()).rejects.toThrow(/as one of 2 machines.*with --partition, each of the 2/);
    await expect(t.run({ fresh: true })).rejects.toThrow(/as one of 2 machines/);
    await expect(t.run({ partition: { i: 1, n: 4 }, digest: digest! })).rejects.toThrow(/as one of 2 machines/);
    expect(t.calls()).toBe(calls);
    // (Said before a pass, which may take an hour: none has left anything.)
    expect(readdirSync(files).filter((f) => !there.includes(f) && !f.endsWith(".lock"))).toEqual([]);
    await t.run(p);
    await expect(t.run()).rejects.toThrow(/as one of 2 machines/);
    await t.run({ ...p, partition: { i: 2, n: 2 } });
    rmSync(files, { recursive: true });
    await t.run();
    await expect(t.run(p)).rejects.toThrow(/without --partition/);
  });

  it("a machine records nothing of the others' documents: one that moves between two of their shards is no matter to it, one that leaves its own is", async () => {
    const t = target();
    const partition = { i: 1, n: 2 };
    const [mine, others] = [true, false].map((x) => Array.from({ length: ORGS }, (_, i) => `org:o${i}`).filter((s) => isMine(partition)(s) === x)) as [string[], string[]];
    const digest = async () => (await t.run({ plan: true, partition })).digest!;
    await t.run({ partition, digest: await digest() });
    await t.run({ partition, digest: await digest(), fresh: true });
    const there = t.all();
    route = (table, d) => (byOrg(table, d) === others[0] ? others[1]! : byOrg(table, d));
    await t.run({ partition, digest: await digest() });
    expect(t.all()).toEqual(there);
    route = (table, d) => (byOrg(table, d) === mine[0] ? others[1]! : byOrg(table, d));
    await expect(digest()).rejects.toThrow(/another shard now/);
  });

  it("a plan of --fresh over what was sent is no division that sent nothing", async () => {
    const t = target();
    t.fail(3);
    await expect(t.run()).rejects.toThrow(/500/);
    t.heal();
    const { digest } = await t.run({ fresh: true, plan: true });
    await expect(t.run({ partition: { i: 1, n: 2 }, digest: digest! })).rejects.toThrow(/without --partition/);
  });

  it("nor is an import of some tables that ended, or a plan of --fresh after it", async () => {
    const t = target();
    const { digest } = await t.run({ only: ["notes"] });
    const p = { partition: { i: 1, n: 2 }, only: ["notes"], digest: digest! };
    await expect(t.run(p)).rejects.toThrow(/without --partition/);
    await t.run({ only: ["notes"], fresh: true, plan: true });
    await expect(t.run(p)).rejects.toThrow(/without --partition/);
  });

  it("nor is a plan of --fresh over one that cannot be read", async () => {
    const t = target();
    t.fail(3);
    await expect(t.run()).rejects.toThrow(/500/);
    t.heal();
    for (const f of readdirSync(files)) if (f.includes(".plan-")) rmSync(join(files, f), { recursive: true });
    const { digest } = await t.run({ fresh: true, plan: true });
    await expect(t.run({ partition: { i: 1, n: 2 }, digest: digest! })).rejects.toThrow(/without --partition/);
  });

  it("waits for another process that looks at the same state at that moment, and not for one that imports", async () => {
    const t = target();
    const { digest } = await t.run({ plan: true });
    const lock = join(files, readdirSync(files).find((f) => /^convex-[0-9a-f]{16}\.lock$/.test(f))!);
    const held = async (then: string) => {
      const child = spawn(process.execPath, ["-e", `const db = new (require("node:sqlite").DatabaseSync)(${JSON.stringify(lock)}); db.exec("BEGIN IMMEDIATE"); console.log("held"); ${then}`], { stdio: ["pipe", "pipe", "ignore"] });
      await once(child.stdout, "data");
      return child;
    };
    const p = { partition: { i: 1, n: 2 }, digest: digest! };
    const child = await held("process.stdin.on('data', () => {})");
    await expect(t.run(p)).rejects.toThrow(/another run of this import \(without --partition\) is going on/);
    child.kill("SIGKILL");
    await once(child, "exit");
    await held("setTimeout(() => process.exit(), 300)");
    await t.run(p);
  }, 20_000);

  it("plans made again and again, with other code and --fresh too, are still no import", async () => {
    const t = target();
    await t.run({ plan: true });
    code = "two";
    await t.run({ plan: true });
    const { digest } = await t.run({ plan: true, fresh: true });
    await Promise.all([1, 2].map((i) => t.run({ partition: { i, n: 2 }, digest: digest! })));
    expect(t.shards().size).toBeGreaterThan(20);
  });
});

describe("--plan and --digest", () => {
  it("--plan sends nothing, and --digest sends that plan without another pass", async () => {
    const [one, t] = [target(), target()];
    await one.run();
    rmSync(files, { recursive: true });
    const p = await t.run({ plan: true });
    expect([t.calls(), p.planned, p.tables.notes!.imported]).toEqual([0, 585, 0]);
    // (Files that no document names ask `route` for their shard.)
    route = (table, d) => { if (table !== "_storage") throw new Error("a pass"); return byOrg(table, d); };
    const r = await t.run({ digest: p.digest! });
    expect([r.digest, r.planned]).toEqual([p.digest, undefined]);
    expect(t.all()).toEqual(one.all());
  });

  it("another digest stops before anything is sent, with a plan that was sent from too", async () => {
    const t = target();
    const { digest } = await t.run({ plan: true });
    const first = zipOrder();
    // (As on another machine, whose config reads a file of its own. Here the plan would be gone on with.)
    rmSync(files, { recursive: true });
    route = (table, d) => (first(d) ? "org:elsewhere" : byOrg(table, d));
    await expect(t.run({ digest: digest! })).rejects.toThrow(/has the digest .*Nothing was sent/s);
    await expect(t.run({ digest: digest!, partition: { i: 1, n: 2 } })).rejects.toThrow(/has the digest/);
    expect(t.calls()).toBe(0);
    expect(readdirSync(files).filter((f) => f.includes(".plan-"))).toEqual([]);
    // The plan of another division stays until this one has its own.
    await t.run({ plan: true });
    const plans = () => readdirSync(files).filter((f) => /^convex-[0-9a-f]{16}\.plan-/.test(f));
    const [plan] = plans();
    await expect(t.run({ digest: "1-0000000000000000", partition: { i: 1, n: 2 } })).rejects.toThrow(/has the digest/);
    expect(plans()).toEqual([plan]);
    await t.run({ plan: true, partition: { i: 1, n: 2 } });
    expect(plans()).toEqual([]);
    rmSync(files, { recursive: true });
    route = byOrg;
    t.fail(3);
    await expect(t.run({ digest: digest! })).rejects.toThrow(/500/);
    t.heal();
    const there = t.all();
    await expect(t.run({ digest: `${digest!.slice(0, -1)}${digest!.endsWith("0") ? 1 : 0}` })).rejects.toThrow(/has the digest/);
    expect(t.all()).toEqual(there);
    await t.run({ digest: digest! });
  });

  it("--only has a digest of its own", async () => {
    const t = target();
    const all = await t.run({ plan: true });
    const notes = await t.run({ plan: true, only: ["notes"] });
    expect(notes.digest).not.toBe(all.digest);
    await expect(t.run({ digest: notes.digest! })).rejects.toThrow(/has the digest/);
  });

  it("a plan of other code is made again: the digest does not say what is in a document", async () => {
    const t = target();
    const { digest } = await t.run({ plan: true });
    [transform, code] = [(_t, d) => (typeof d.title === "string" ? { ...d, title: "new" } : d), "two"];
    await t.run({ digest: digest! });
    expect(t.all().filter((x) => x.includes('"title"') && !x.includes('"title":"new"'))).toEqual([]);
  });

  it("--plan says what is left to send of an import that was stopped, and changes nothing of it", async () => {
    const [one, t] = [target(), target()];
    const { digest } = await one.run();
    rmSync(files, { recursive: true });
    t.fail(6);
    await expect(t.run()).rejects.toThrow(/500/);
    t.heal();
    const p = await t.run({ plan: true });
    expect(p.digest).toBe(digest);
    expect(p.planned).toBeGreaterThan(0);
    expect(p.planned! + p.tables.notes!.imported + p.tables.lines!.imported).toBe(585);
    await t.run();
    expect(t.all()).toEqual(one.all());
    expect((await t.run({ plan: true })).planned).toBe(0);
    expect(existsSync(files)).toBe(true);
  });

  it("PlanDigest: any order gives the same, and another shard, id, table or number does not", () => {
    const docs = Array.from({ length: 500 }, (_, i) => ["t", `id${i}`, `org:${i % 9}`] as const);
    const of = (all: Iterable<readonly [string, string, string]>) => {
      const d = new PlanDigest();
      for (const x of all) d.add(...x);
      return d.toString();
    };
    const whole = of(docs);
    expect(of([...docs].reverse())).toBe(whole);
    const others = [docs.slice(1), [...docs, docs[0]!], ...[0, 1, 2].map((k) => docs.map((x, i) => (i === 77 ? (x.map((y, j) => (j === k ? `${y}x` : y)) as unknown as (typeof docs)[number]) : x)))];
    // Two documents that change places.
    others.push(docs.map((x, i) => (i === 3 ? [x[0], x[1], "org:4"] : i === 4 ? [x[0], x[1], "org:3"] : x) as (typeof docs)[number]));
    expect(new Set([whole, ...others.map(of)]).size).toBe(others.length + 1);
  });
});

/** Whether it is the first document that asks. */
function zipOrder(): (d: Record<string, unknown>) => boolean {
  let id: unknown;
  return (d) => (id ??= d._id) === d._id;
}
