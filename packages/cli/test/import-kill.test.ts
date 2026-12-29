// `ember import convex <snapshot.zip>` as its own process against a real runtime, killed with SIGKILL at random requests and run again
// (#223): in the end every document is in one shard, once, as the snapshot has it, but for what the app wrote in between. The seed is in
// the name of the test (`SEED=n` runs another). What a stop at any write leaves is in import-model.test.ts.
import { spawn } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import type { Miniflare } from "miniflare";
import { makeConvexId, seededRandom } from "@freecorps/ember-server";
import { buildWorker } from "../src/build.ts";
import { codegen } from "../src/codegen/index.ts";
import { loadProject, type Project } from "../src/config.ts";
import { verifyConvex, type ImportTarget } from "../src/import-convex.ts";
import { startLocal } from "../src/local.ts";
import { ZipWriter } from "../src/zip.ts";
import { TMP } from "./helpers.ts";

const SEED = Number(process.env.SEED ?? 7);
const KILLS = 6;
const rnd = seededRandom(SEED);
const root = join(TMP, `import-kill-${process.pid}`);
const zip = join(root, "snapshot.zip");
const SCHEMA = `import { defineSchema, defineShard, defineTable, v } from "@freecorps/ember-server";
export default defineSchema({
  shards: { org: defineShard({ key: v.string() }) },
  tables: {
    projects: defineTable({ org: v.string(), name: v.string() }),
    tasks: defineTable({ projectId: v.id("projects"), title: v.string(), body: v.optional(v.blob()), file: v.optional(v.file()) }).index("by_project", ["projectId"]),
  },
});
`;
const CONFIG = `import { defineImport } from "@freecorps/ember-server";
export default defineImport({ route: (table, doc) => (table === "projects" ? "org:" + doc.org : null), via: { tasks: "projectId" } });
`;
const FUNCTIONS = `import { mutationGeneric, queryGeneric, v } from "@freecorps/ember-server";
export const ids = queryGeneric({ args: {}, handler: (ctx) => [...ctx.db.query("projects").collect(), ...ctx.db.query("tasks").collect()].map((d) => d._id) });
export const rename = mutationGeneric({ args: { id: v.id("projects") }, handler: (ctx, { id }) => ctx.db.patch(id, { name: "renamed by the app" }) });
export const name = queryGeneric({ args: { id: v.id("projects") }, handler: (ctx, { id }) => ctx.db.get(id)?.name });
`;
const ORGS = Array.from({ length: 12 }, (_, i) => `o${i}`);
const files = Array.from({ length: 5 }, () => makeConvexId(28, rnd));
const projects = Array.from({ length: 60 }, (_, i) => ({ _id: makeConvexId(10001, rnd), _creationTime: 1700000000000 + rnd() * 1e6, org: ORGS[i % ORGS.length]!, name: `p${i}` }));
const tasks = Array.from({ length: 700 }, (_, i) => ({ _id: makeConvexId(10002, rnd), _creationTime: 1700000000000 + rnd() * 1e6, projectId: projects[Math.floor(rnd() * 60)]!._id, title: `t${i}`, ...(i % 20 ? {} : { body: `body ${i}` }), ...(i % 45 ? {} : { file: files[(i / 45) % 5]! }) }));

let project: Project;
let mf: Miniflare;
let server: Server;
/** Of the process that runs: its requests, and when it dies. */
let [requests, dies, kill] = [0, Infinity, () => {}];

beforeAll(async () => {
  rmSync(root, { recursive: true, force: true });
  mkdirSync(join(root, "ember"), { recursive: true });
  writeFileSync(join(root, "ember.json"), JSON.stringify({ project: "kill", compatibilityDate: "2026-10-01", environments: { prod: {} }, resources: { files: true } }));
  for (const [f, text] of Object.entries({ "schema.ts": SCHEMA, "import.config.ts": CONFIG, "data.ts": FUNCTIONS })) writeFileSync(join(root, "ember", f), text);
  const w = new ZipWriter(zip);
  const jsonl = (rows: object[]) => rows.map((r) => `${JSON.stringify(r)}\n`).join("");
  await w.add("_tables/documents.jsonl", jsonl([{ name: "projects", id: 10001 }, { name: "tasks", id: 10002 }]));
  await w.add("projects/documents.jsonl", jsonl(projects));
  await w.add("tasks/documents.jsonl", jsonl(tasks));
  await w.add("_storage/documents.jsonl", jsonl(files.map((_id) => ({ _id, _creationTime: 1 }))));
  for (const f of files) await w.add(`_storage/${f}`, `bytes of ${f}`);
  await w.close();
  project = loadProject(root);
  await codegen(project);
  ({ mf } = await startLocal(project, await buildWorker(project), { persist: false, vars: { EMBER_ADMIN_TOKEN: "local-admin" } }));
  await mf.ready;
  // In front of the runtime: it counts, and the process is killed as a request arrives, or before it gets the answer.
  server = createServer(async (req, res) => {
    const n = ++requests;
    if (n === dies) kill();
    const chunks: Buffer[] = [];
    try {
      for await (const c of req) chunks.push(c as Buffer);
    } catch {
      return;
    }
    const body = Buffer.concat(chunks);
    const { host: _h, connection: _c, "transfer-encoding": _t, ...headers } = req.headers;
    const r = await mf.dispatchFetch(`http://localhost${req.url}`, { method: req.method!, headers: headers as Record<string, string>, ...(body.length ? { body } : {}) } as never);
    const bytes = Buffer.from(await r.arrayBuffer());
    res.writeHead(r.status, { "content-type": r.headers.get("content-type") ?? "" }).end(bytes);
  });
  await new Promise<void>((f) => server.listen(0, "127.0.0.1", f));
}, 120_000);
afterAll(async () => {
  server?.close();
  await mf?.dispose();
  rmSync(root, { recursive: true, force: true });
});

const url = () => `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
/** The command until it ends, or is killed at request `at`. */
async function run(at = Infinity): Promise<{ code: number | null; signal: string | null; said: string }> {
  // (A group: in the repository the launcher starts another process.)
  const child = spawn(process.execPath, [join(import.meta.dirname, "../bin/ember.js"), "import", "convex", zip, "--url", url(), "--concurrency", "4"], { cwd: root, detached: true, env: { ...process.env, EMBER_ADMIN_TOKEN: "local-admin" } });
  [requests, dies, kill] = [0, at, () => void process.kill(-child.pid!, "SIGKILL")];
  let said = "";
  for (const s of [child.stdout, child.stderr]) s.on("data", (b: Buffer) => (said += b.toString()));
  return new Promise((f) => child.on("close", (code, signal) => f({ code, signal, said })));
}
async function call<T>(shard: string, kind: "query" | "mutation", fn: string, args: object = {}): Promise<T> {
  const res = await mf.dispatchFetch(`http://localhost/api/${kind}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ fn: `data:${fn}`, args, shard: `org:${shard}` }) });
  const body = (await res.json()) as { ok: boolean; value: T; error?: { message: string } };
  if (!body.ok) throw new Error(body.error?.message);
  return body.value;
}

it(`killed ${KILLS} times at random, it ends whole, and leaves what the app wrote (SEED=${SEED})`, async () => {
  const renamed = new Set<string>();
  let kills = 0;
  for (let i = 0; i < KILLS; i++) {
    const r = await run(2 + Math.floor(rnd() * 18));
    if (r.signal !== "SIGKILL") {
      expect(r.code, r.said).toBe(0);
      break;
    }
    kills++;
    // The app renames a project that an answered request brought.
    const dir = join(root, ".ember", "import");
    const plan = readdirSync(dir).find((f) => f.includes(".plan-"));
    const log = plan === undefined ? [] : readFileSync(join(dir, plan, "log.jsonl"), "utf8").split("\n").slice(0, -1).map((l) => JSON.parse(l) as { s?: string; n: number; d: Array<[string, number, number]>; a?: string; r?: unknown });
    const answered = log.filter((e) => e.r && log.some((q) => q.s === e.a && q.n === e.n && q.d.some(([t]) => t === "projects")));
    const done = projects.filter((p) => !renamed.has(p._id) && answered.some((e) => e.a === `org:${p.org}`));
    const one = done[Math.floor(rnd() * done.length)];
    if (!one) continue;
    await call(one.org, "mutation", "rename", { id: one._id });
    renamed.add(one._id);
  }
  expect(kills).toBeGreaterThan(2);
  expect(renamed.size).toBeGreaterThan(0);
  const last = await run();
  expect(last.code, last.said).toBe(0);
  // Each document is in one shard of all, once.
  const all = (await Promise.all(ORGS.map((o) => call<string[]>(o, "query", "ids")))).flat();
  expect(all.sort()).toEqual([...projects, ...tasks].map((d) => d._id).sort());
  for (const p of projects) if (renamed.has(p._id)) expect(await call(p.org, "query", "name", { id: p._id })).toBe("renamed by the app");
  // And is what the snapshot has, bodies and files too, but for those.
  const target: ImportTarget = { url: url(), adminToken: "local-admin" };
  const v = await verifyConvex({ project, zip, target });
  expect(v.mismatches.map((m) => [m.table, m.shard, m.expected.count - m.actual.count]).sort()).toEqual([...new Set(projects.filter((p) => renamed.has(p._id)).map((p) => `org:${p.org}`))].sort().map((s) => ["projects", s, 0]));
  // Then there is nothing left to send.
  expect((await run()).code).toBe(0);
  expect(requests).toBe(0);
}, 120_000);
