// `ember import convex` into a deployment, inside the bench envelope (issue #223; write-up in docs/spikes/remote/import-scale.md, numbers in
// evidence/import-scale.json). What a request of 500 documents takes there, and how many rows a document writes: the two unknowns of the
// plan for 100M documents in #283.
//
//   bun --conditions=@freecorps/ember-source run docs/spikes/remote/scripts/import-scale.ts local                 the same loads into Miniflare, smaller
//   bun --conditions=@freecorps/ember-source run docs/spikes/remote/scripts/import-scale.ts deploy load files destroy
//   bun --conditions=@freecorps/ember-source run docs/spikes/remote/scripts/import-scale.ts analytics <state>     some hours later; `deploy` prints the file
//
// Only resources named `ember-bench-*` are made (the Worker, its Durable Objects, its bucket and the bucket's queue; no registry D1).
// Teardown runs in a `finally`, whatever happens, and lists what is left. A load does not begin when the rows it is expected to write pass
// the envelope's million. The admin token is random and never printed.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { makeConvexId, seededRandom } from "../../../../packages/server/src/index.ts";
import { snapshot } from "../../../../bench/megatenant/import-snapshot.ts";
import { buildWorker } from "../../../../packages/cli/src/build.ts";
import { loadProject } from "../../../../packages/cli/src/config.ts";
import { CfClient, resolveToken } from "../../../../packages/cli/src/deploy/cf.ts";
import { deploy } from "../../../../packages/cli/src/deploy/index.ts";
import { destroy } from "../../../../packages/cli/src/destroy.ts";
import { importConvex, verifyConvex, type ImportTarget } from "../../../../packages/cli/src/import-convex.ts";
import { init } from "../../../../packages/cli/src/init.ts";
import { startLocal } from "../../../../packages/cli/src/local.ts";
import { ZipWriter } from "../../../../packages/cli/src/zip.ts";

// (A name of its own for each run: Cloudflare takes a while to forget a bucket that was deleted.)
const [PROJECT, ENV] = ["bench-import", `s${randomBytes(3).toString("hex")}`];
const WORKER = `ember-${PROJECT}-${ENV}`;
const REGISTRY = "ember-bench-import-registry"; // never created: `destroy` only looks it up
const TMP = join(import.meta.dir, "../../../../packages/cli/.tmp");
const ROOT = join(TMP, `ember-bench-import-${ENV}`);
const STATE = process.argv[2] === "analytics" ? process.argv[3]! : join(TMP, `ember-bench-import-${ENV}-state.json`); // not committed: namespace ids and the window, for `analytics`
const EV_FILE = join(import.meta.dir, "../evidence/import-scale.json");
const MAX_ROWS = 1_000_000;

/** `each`: documents a shard gets, about. */
type Load = { name: string; documents: number; shards: number; concurrency: number };
const LOADS: Load[] = [
  { name: "warm", documents: 5_000, shards: 10, concurrency: 16 },
  { name: "c16", documents: 32_000, shards: 16, concurrency: 16 },
  { name: "c64", documents: 64_000, shards: 64, concurrency: 64 },
  { name: "many", documents: 27_000, shards: 900, concurrency: 64 },
];
const FILE_SHARDS = 10;
if (LOADS.reduce((n, x) => n + x.shards, FILE_SHARDS) > 1000) throw new Error("outside the envelope");

const phases = process.argv.slice(2);
const local = phases[0] === "local";
const adminToken = randomBytes(24).toString("base64url");
const ev: Record<string, any> = !local && existsSync(EV_FILE) ? JSON.parse(readFileSync(EV_FILE, "utf8")) : {};
let hidden: Array<[string, string]> = [[adminToken, "<admin>"], [ROOT, "<project>"]];
const redact = (s: string) => hidden.reduce((x, [a, b]) => (a ? x.split(a).join(b) : x), s).replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, "<email>").replace(/\/Users\/[^\s"']+/g, "<path>");
const say = (...xs: unknown[]) => console.log(redact(xs.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(" ")));
const flush = () => void (local || writeFileSync(EV_FILE, `${redact(JSON.stringify(ev, null, 2))}\n`));
const round = (x: number, d = 1) => +x.toFixed(d);

// ------------------------------------------------------------------ the project

const CONFIG = `import { defineImport } from "@freecorps/ember-server";

// Each load has organizations of its own, so its shards are new.
export default defineImport({
  transform: (_table, doc) => ({ ...doc, orgId: \`\${process.env.BENCH_LOAD}-\${String(doc.orgId)}\` }),
  route: (_table, doc) => (doc.orgId === undefined ? null : \`org:\${String(doc.orgId)}\`),
});
`;

function writeProject(account?: string) {
  rmSync(ROOT, { recursive: true, force: true });
  mkdirSync(ROOT, { recursive: true });
  init({ dir: ROOT, project: PROJECT });
  for (const f of ["ember/messages.ts", "ember/crons.ts"]) rmSync(join(ROOT, f), { force: true });
  const path = join(ROOT, "ember.json");
  writeFileSync(path, `${JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), ...(account ? { account } : {}), resources: { files: local || phases.includes("files") }, environments: { dev: {}, [ENV]: {} } }, null, 2)}\n`);
  // The scale harness's tables, in eastern North America as the other benches, and one with files.
  const schema = readFileSync(join(import.meta.dir, "../../../../bench/megatenant/ember/schema.ts"), "utf8");
  const more = schema
    .replace("org: defineShard({ key: v.string() })", 'org: defineShard({ key: v.string(), locationHint: "enam" })')
    .replace(/ {2}\},\n\}\);\s*$/, '    attachments: defineTable({ orgId, name: v.string(), file: v.file() }).shard("org", "orgId"),\n  },\n});\n');
  if (!more.includes("attachments") || !more.includes("enam")) throw new Error("bench/megatenant/ember/schema.ts is not as this script knows it");
  writeFileSync(join(ROOT, "ember/schema.ts"), more);
  writeFileSync(join(ROOT, "ember/import.config.ts"), CONFIG);
}

// ------------------------------------------------------------------ a load, and what it took

type Call = { path: string; status: number; ms: number; bytes: number; at: number };
const quantile = (sorted: number[], q: number) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] ?? 0;

function counting(url: string): { target: ImportTarget; calls: Call[] } {
  const calls: Call[] = [];
  const target: ImportTarget = {
    url,
    adminToken,
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const at = performance.now();
      const done = (status: number) => void calls.push({ path: new URL(String(input)).pathname.replace("/api/_ember/", ""), status, ms: performance.now() - at, bytes: (init?.body as Uint8Array | undefined)?.length ?? 0, at });
      try {
        const res = await fetch(input, init);
        // (With its body: a request is over when the shard has written.)
        const body = await res.arrayBuffer();
        done(res.status);
        return new Response(res.status === 204 ? null : body, { status: res.status, headers: res.headers });
      } catch (e) {
        done(0);
        throw e;
      }
    }) as typeof fetch,
  };
  return { target, calls };
}

const summary = (calls: Call[]) =>
  Object.fromEntries(
    [...new Set(calls.map((c) => c.path))].map((path) => {
      const of = calls.filter((c) => c.path === path);
      const ms = of.map((c) => c.ms).sort((a, b) => a - b);
      const bad = of.filter((c) => c.status !== 200);
      return [path, { requests: of.length, p50: round(quantile(ms, 0.5)), p95: round(quantile(ms, 0.95)), max: round(ms.at(-1)!), megabytes: round(of.reduce((n, c) => n + c.bytes, 0) / 1e6, 2), ...(bad.length ? { notOk: Object.fromEntries([...new Set(bad.map((c) => c.status))].map((s) => [s, bad.filter((c) => c.status === s).length])) } : {}) }];
    }),
  );

async function pool<T>(items: T[], n: number, f: (x: T) => Promise<void>) {
  const left = [...items];
  await Promise.all(Array.from({ length: n }, async () => { for (let x = left.pop(); x !== undefined; x = left.pop()) await f(x); }));
}

/** Rows that the shards say they wrote, as Cloudflare counts them (`cursor.rowsWritten`). */
async function rowsOf(url: string, shards: string[]) {
  let [written, read] = [0, 0];
  await pool(shards, 32, async (shard) => {
    const r = await fetch(`${url}/api/_ember/inspect?shard=${encodeURIComponent(shard)}`, { headers: { authorization: `Bearer ${adminToken}` } });
    const b = (await r.json()) as any;
    if (!b.ok) throw new Error(`inspect ${shard}: ${r.status}`);
    written += b.shard.rows.written;
    read += b.shard.rows.read;
  });
  return { written, read };
}

let total = 0;
/** Of a document, and of a new shard: what `local` gives (3.4 to 3.5 with 1,000 documents or more a shard, and 440 a shard), and some room. */
const [PER_DOCUMENT, PER_SHARD] = [3.8, 480];

async function load(url: string, x: { name: string; concurrency: number; shards: number }, zip: string, documents: number) {
  const expected = documents * PER_DOCUMENT + x.shards * PER_SHARD;
  if (total + expected > MAX_ROWS) throw new Error(`${x.name} would pass the envelope: ${total} rows written, and about ${Math.round(expected)} more`);
  process.env.BENCH_LOAD = x.name;
  const { target, calls } = counting(url);
  const started = performance.now();
  const r = await importConvex({ project: loadProject(ROOT), zip, target, concurrency: x.concurrency, log: (l) => say(`   ${l}`) });
  const seconds = (performance.now() - started) / 1000;
  const loads = calls.filter((c) => c.path === "import/load");
  const span = (all: Call[]) => (all.length ? (Math.max(...all.map((c) => c.at + c.ms)) - Math.min(...all.map((c) => c.at))) / 1000 : 0);
  const imported = Object.values(r.tables).reduce((n, t) => n + t.imported, 0);
  const rows = await rowsOf(url, r.shards);
  total += rows.written;
  const v = counting(url);
  const from = performance.now();
  const found = await verifyConvex({ project: loadProject(ROOT), zip, target: v.target, concurrency: x.concurrency, log: () => {} });
  const out = {
    ...x, documents: imported, shards: r.shards.length, seconds: round(seconds), loadSeconds: round(span(loads), 2), documentsPerSecond: Math.round(imported / span(loads)), documentsPerRequest: round(imported / loads.length),
    calls: summary(calls), files: r.files, rows, rowsPerDocument: round(rows.written / imported, 2), missing: r.missing ?? [], warnings: r.warnings,
    verify: { seconds: round((performance.now() - from) / 1000), ok: found.ok, compared: found.compared, mismatches: found.mismatches.length, calls: summary(v.calls) },
  };
  if (!found.ok || imported !== documents) throw new Error(`${x.name}: ${imported} of ${documents} documents, ${found.mismatches.length} difference(s)`);
  say(x.name, out);
  return out;
}

/** A new workers.dev address answers 404 now and then for a while after its first answer: until 200 in a row are the Worker's. */
async function settled(url: string) {
  const until = Date.now() + 300_000;
  let [good, bad] = [0, 0];
  while (good < 200) {
    if (Date.now() > until) throw new Error("the address does not settle");
    const all = await Promise.all(Array.from({ length: 20 }, () => fetch(`${url}/api/_ember/capabilities`, { headers: { authorization: `Bearer ${adminToken}`, connection: "close" } }).then(async (r) => (await r.text(), r.ok), () => false)));
    if (all.every(Boolean)) good += 20;
    else [good, bad] = [0, bad + all.filter((x) => !x).length];
    await new Promise((f) => setTimeout(f, 1000));
  }
  say(`the address has settled, after ${bad} answers that were not the Worker's`);
}

async function loads(url: string, scale = 1) {
  const rtt: number[] = [];
  for (let i = 0; i < 40; i++) {
    const at = performance.now();
    await (await fetch(`${url}/api/_ember/capabilities`, { headers: { authorization: `Bearer ${adminToken}` } })).arrayBuffer();
    rtt.push(performance.now() - at);
  }
  rtt.sort((a, b) => a - b);
  // (A request that ends in the Worker, which is near the laptop. The shards are farther.)
  ev.worker = { p50: round(quantile(rtt, 0.5)), p95: round(quantile(rtt, 0.95)) };
  ev.loads = [];
  for (const x of LOADS) {
    const zip = join(ROOT, `${x.name}.zip`);
    const n = await snapshot(zip, Math.round(x.documents * scale), Math.max(2, Math.round(x.shards * scale)));
    const out = await load(url, { ...x, shards: Math.max(2, Math.round(x.shards * scale)) }, zip, n);
    ev.loads.push(out);
    if (out.rows.written > 1.3 * (n * PER_DOCUMENT + out.shards * PER_SHARD)) throw new Error(`${x.name} wrote ${out.rows.written} rows, far more than expected`);
    flush();
  }
}

/** Large files side by side, and files with the same bytes (one object for each shard). */
async function files(url: string, scale = 1) {
  const [large, same] = [8, 30];
  const zip = join(ROOT, "files.zip");
  const random = seededRandom(9);
  const id = (n: number) => makeConvexId(n, random);
  const all = [...Array.from({ length: large }, () => ({ _id: id(3), bytes: randomBytes(Math.round(15e6 * scale)) })), ...Array.from({ length: same }, () => ({ _id: id(3), bytes: Buffer.alloc(Math.round(1e6 * scale), 7) }))];
  const w = new ZipWriter(zip);
  await w.add("_tables/documents.jsonl", `${JSON.stringify({ name: "attachments", id: 10_001 })}\n`);
  await w.add("attachments/documents.jsonl", all.map((f, i) => `${JSON.stringify({ _id: id(10_001), _creationTime: 1.7e12 + i, orgId: `f${i % FILE_SHARDS}`, name: `file ${i}`, file: f._id })}\n`).join(""));
  await w.add("_storage/documents.jsonl", all.map((f) => `${JSON.stringify({ _id: f._id, _creationTime: 1.7e12, contentType: "application/octet-stream" })}\n`).join(""));
  for (const f of all) await w.add(`_storage/${f._id}`, f.bytes);
  await w.close();
  ev.files = { large: `${large} of 15 MB`, same: `${same} of 1 MB with the same bytes`, ...(await load(url, { name: "files", concurrency: 64, shards: FILE_SHARDS }, zip, all.length)) };
  flush();
}

// ------------------------------------------------------------------ here

if (local) {
  writeProject();
  const runtime = await startLocal(loadProject(ROOT), await buildWorker(loadProject(ROOT)), { vars: { EMBER_ADMIN_TOKEN: adminToken } });
  try {
    const url = runtime.url.href.replace(/\/$/, "");
    await loads(url, 0.1);
    await files(url, 0.05);
    say("rows written in all", total);
  } finally {
    await runtime.mf.dispose();
    rmSync(ROOT, { recursive: true, force: true });
  }
  process.exit(0);
}

// ------------------------------------------------------------------ there

let token = resolveToken();
const accounts = (await (await fetch("https://api.cloudflare.com/client/v4/accounts", { headers: { authorization: `Bearer ${token}` } })).json()) as any;
const { id: account, name: accountName } = (accounts.result as Array<{ id: string; name: string }>).find((a) => /freecorps/i.test(a.name)) ?? (() => { throw new Error("no FreeCorps account"); })();
let cf = new CfClient({ accountId: account, token });
const subdomain = (await cf.request<{ subdomain?: string }>("GET", "/workers/subdomain")).result?.subdomain ?? "";
hidden = [...hidden, [token, "<token>"], [account, "<ACCOUNT_ID>"], [subdomain, "<subdomain>"]];
const url = `https://${WORKER}.${subdomain}.workers.dev`;
const refresh = () => {
  // (A run may outlive the token of `wrangler login`. One from the environment stays.)
  try {
    token = resolveToken();
  } catch {
    // The one at hand may still be good.
  }
  hidden.push([token, "<token>"]);
  cf = new CfClient({ accountId: account, token });
};

async function inventory() {
  const queues = ((await cf.request<any[]>("GET", "/queues?per_page=500")).result ?? []).map((q) => q.queue_name as string);
  const workers = (await cf.call<Array<{ id: string }>>("GET", "/workers/scripts")).map((s) => s.id);
  const buckets = ((await cf.request<any>("GET", "/r2/buckets?per_page=1000")).result?.buckets ?? []).map((b: any) => b.name as string);
  const d1 = (await cf.call<Array<{ name: string }>>("GET", "/d1/database?per_page=100")).map((d) => d.name);
  const ns = (await cf.call<Array<{ name: string; script?: string }>>("GET", "/workers/durable_objects/namespaces?per_page=1000")).map((n) => n.script ?? n.name);
  const all = { workers, queues, buckets, d1, namespaces: ns };
  return Object.fromEntries(Object.entries(all).map(([k, x]) => [k, { all: x.length, bench: x.filter((n: string) => n.startsWith("ember-bench-")) }]));
}

/** What the Worker and its objects log as an error, or throw. */
async function tail() {
  const seen: string[] = [];
  const t = await cf.call<{ id: string; url: string }>("POST", `/workers/scripts/${WORKER}/tails`, {});
  const ws = new WebSocket(t.url, ["trace-v1"]);
  ws.binaryType = "arraybuffer";
  await new Promise((f, no) => ((ws.onopen = f), (ws.onerror = no)));
  let events = 0;
  ws.onmessage = (m) => {
    events++;
    const e = JSON.parse(typeof m.data === "string" ? m.data : new TextDecoder().decode(m.data as ArrayBuffer)) as any;
    const errors = [...(e.exceptions ?? []).map((x: any) => `${x.name}: ${x.message} ${x.stack ?? ""}`), ...(e.logs ?? []).filter((l: any) => l.level === "error").map((l: any) => JSON.stringify(l.message)), ...(["ok", "canceled"].includes(e.outcome) ? [] : [`outcome ${e.outcome} of ${e.entrypoint ?? "the Worker"}`])];
    for (const x of errors) if (seen.length < 50) (seen.push(redact(x).slice(0, 1500)), say("  TAIL", x.slice(0, 1500)));
  };
  // (It takes some seconds to hear anything.)
  for (const until = Date.now() + 60_000; !events && Date.now() < until; ) {
    await fetch(`${url}/api/_ember/capabilities`).then((r) => r.text(), () => "");
    await new Promise((f) => setTimeout(f, 250));
  }
  return async () => {
    await new Promise((f) => setTimeout(f, 5000));
    ws.close();
    ev.errors = seen;
  };
}

async function teardown() {
  refresh();
  const log: string[] = [];
  // (`ember destroy` keeps a bucket that has something in it. This one has the bench's own files.)
  const of = `/r2/buckets/${WORKER}/objects`;
  const empty = async () => {
    for (const o of (await cf.request<Array<{ key: string }>>("GET", `${of}?per_page=1000`)).result ?? []) await cf.request("DELETE", `${of}/${o.key.split("/").map(encodeURIComponent).join("/")}`);
  };
  await empty().catch((e: Error) => say(`the bucket was not emptied: ${e.message}`));
  await destroy(loadProject(ROOT), { env: ENV, yes: true, token, registryName: REGISTRY, log: (l) => (log.push(redact(l)), say(`  destroy ${l}`)) });
  const after = await inventory();
  const mine = Object.values(after).flatMap((x) => x.bench).filter((n) => n.startsWith("ember-bench-import"));
  ev.teardown = { log, after, at: new Date().toISOString(), left: mine };
  say(mine.length ? `TEARDOWN INCOMPLETE: ${mine.join(", ")}` : "teardown verified: nothing of this bench is left", after);
  flush();
  if (mine.length) throw new Error("teardown incomplete");
  rmSync(ROOT, { recursive: true, force: true });
}

async function analytics() {
  const st = JSON.parse(readFileSync(STATE, "utf8")) as { start: number; end: number; namespaces: Record<string, string> };
  const gql = async (query: string) => {
    const iso = (t: number) => `${new Date(t).toISOString().slice(0, 16)}:00Z`;
    const r = await fetch("https://api.cloudflare.com/client/v4/graphql", { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ query, variables: { a: account, s: iso(st.start), e: iso(st.end + 120_000), n: Object.values(st.namespaces) } }) });
    const j = (await r.json()) as any;
    return j.errors?.length ? { error: JSON.stringify(j.errors).slice(0, 300) } : j.data.viewer.accounts[0];
  };
  const names = Object.fromEntries(Object.entries(st.namespaces).map(([k, v]) => [v, k]));
  const named = (x: any) => JSON.parse(Object.entries(names).reduce((s, [id, n]) => s.split(id).join(n), JSON.stringify(x)));
  const head = "query($a:String!,$s:Time!,$e:Time!,$n:[String!]){viewer{accounts(filter:{accountTag:$a}){";
  ev.analytics = {
    objects: named(await gql(`${head}durableObjectsPeriodicGroups(limit:1000,filter:{datetimeMinute_geq:$s,datetimeMinute_leq:$e,namespaceId_in:$n}){sum{rowsRead rowsWritten cpuTime} dimensions{namespaceId datetimeMinute}}}}}`)),
    calls: named(await gql(`${head}durableObjectsInvocationsAdaptiveGroups(limit:1000,filter:{datetime_geq:$s,datetime_leq:$e,namespaceId_in:$n}){sum{requests errors} quantiles{wallTimeP50 wallTimeP99} dimensions{namespaceId datetimeMinute}}}}}`)),
  };
  say(ev.analytics);
  flush();
}

say(`import scale: ${phases.join(" ")} on "${accountName}", Worker ${WORKER}`);
let failure: unknown;
const start = Date.now();
let ending: Promise<void> | undefined;
// (Work that a signal finds under way can put something there after the first teardown: it is done again until the listing is empty.)
const end = () =>
  (ending ??= (async () => {
    for (let i = 1; ; i++) {
      try {
        return await teardown();
      } catch (e) {
        if (i === 4) throw e;
        say(`teardown ${i}: ${(e as Error).message}: again in 10 s`);
        await new Promise((f) => setTimeout(f, 10_000));
      }
    }
  })());
for (const signal of ["SIGINT", "SIGTERM"] as const) process.on(signal, () => (say(`${signal}: tearing down`), void (phases.includes("deploy") ? end() : Promise.resolve()).then(() => process.exit(130), (e: Error) => (say(`TEARDOWN FAILED: ${e.stack}`), process.exit(1)))));
try {
  if (phases.includes("deploy")) {
    writeProject(account);
    for (const k of Object.keys(ev)) delete ev[k];
    ev.at = new Date().toISOString();
    await deploy(loadProject(ROOT), { env: ENV, adminToken, registry: false, token, wait: { timeoutMs: 180_000 }, message: "import at scale (#223)", log: (l) => say(`  deploy ${l}`) });
    await settled(url);
    const quiet = await tail();
    try {
      if (phases.includes("probe")) LOADS.splice(1);
      if (phases.includes("load") || phases.includes("probe")) await loads(url);
      if (phases.includes("files")) await files(url);
    } finally {
      await quiet();
    }
    ev.rowsWritten = total;
  } else if (phases.includes("analytics")) await analytics();
} catch (e) {
  failure = e;
  ev.failure = redact(String((e as Error).message));
  say(`FAILED: ${(e as Error).stack}`);
} finally {
  if (phases.includes("deploy")) {
    const ns = await cf.call<Array<{ id: string; name: string; script?: string; class?: string }>>("GET", "/workers/durable_objects/namespaces?per_page=1000").catch(() => []);
    writeFileSync(STATE, JSON.stringify({ start, end: Date.now(), namespaces: Object.fromEntries(ns.filter((n) => n.script === WORKER).map((n) => [n.class ?? n.name, n.id])) }));
    say(`for analytics: ${STATE.slice(TMP.length + 1)} in packages/cli/.tmp`);
    await end().catch((e: Error) => ((failure ??= e), say(`TEARDOWN FAILED: ${e.stack}`)));
  }
  flush();
}
process.exit(failure ? 1 : 0);
