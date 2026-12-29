// Old rows of one large shard on their way to R2 (`.retain()`, #222, docs/design/cold-tier.md), on Miniflare: what the
// shard loses, how long the mover keeps it from answering, and that every document is there after it, in the order it had.
//
//   ROWS=1000000 node --conditions=@freecorps/ember-source --experimental-transform-types --no-warnings cold-run.ts   (under the heavy lock)
//
// ROWS is a multiple of 5: orders with four lines each, closed evenly over two years, of which 30 days stay. The rows are written while the Worker
// has no bucket, so none leaves before all of them are there and were counted; then it starts again with one.
//
// The mover gives the shard back by a timer after each piece of work, and a timer starts a turn: the time from one timer to the next holds every turn
// of the mover between them whole, and whatever else ran or was waited for. So the longest such time is an upper bound for the longest turn. From the
// commit that wakes the mover to its first timer is told apart. What it does after its last timer is not covered: it notes that the last file has no
// more to give, and finds no other row. (The clock of Miniflare goes on inside a turn, and that of Cloudflare does not.)
//
// What an app sees is asked from outside: a query of one row every few ms, at rest and then while rows leave, which waits for the turns before it and
// for the disk, since each turn's rows are confirmed before an answer leaves. No client is subscribed. STATE is a new directory for SQLite and R2;
// one in memory (/dev/shm) leaves the disk out. Writes evidence/cold.{json,md}, or cold-disk.{json,md} without STATE.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { cpus } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { EmberClient, unsafeRef, watchPaginatedQuery } from "@freecorps/ember-client";
import { buildWorker } from "../../packages/cli/src/build.ts";
import { codegen } from "../../packages/cli/src/codegen/index.ts";
import { loadProject, type Project } from "../../packages/cli/src/config.ts";
import { AdminClient, hashTables } from "../../packages/cli/src/import-convex.ts";
import { startLocal } from "../../packages/cli/src/local.ts";
import { cpuMeter, workerdPids } from "./cpu.ts";
import { requireHeavyLock } from "./lock.ts";

const ROWS = Number(process.env.ROWS || 1_000_000);
if (!Number.isSafeInteger(ROWS) || ROWS < 5 || ROWS % 5) throw new Error("ROWS must be a multiple of 5");
requireHeavyLock("cold");

const SHARD = "org:acme";
const PAGE = 500;
const [DAY, DAYS, HOT] = [86_400_000, 730, 30];
const SCHEMA = `import { defineSchema, defineShard, defineTable, v } from "@freecorps/ember-server";
export default defineSchema({
  shards: { org: defineShard({ key: v.string() }) },
  tables: {
    orders: defineTable({ org: v.string(), number: v.number(), customer: v.string(), status: v.string(), closedAt: v.optional(v.number()), total: v.number(), note: v.string() }).shard("org", "org")
      .index("by_status_closed", ["status", "closedAt"]).index("by_customer", ["customer"]).retain({ hot: "${HOT}d", by: "closedAt", where: { status: "closed" } }),
    lines: defineTable({ org: v.string(), order: v.id("orders"), sku: v.string(), title: v.string(), qty: v.number(), price: v.number() }).shard("org", "org").within("orders", "order").index("by_sku", ["sku"]),
    pings: defineTable({ org: v.string() }).shard("org", "org"),
  },
});
`;
const FUNCTIONS = `import { mutationGeneric, queryGeneric, v } from "@freecorps/ember-server";
const WORDS = "steel oak round square small large left right outer inner black white long short heavy light".split(" ");
const words = (n, from) => Array.from({ length: n }, (_, i) => WORDS[(from * 7 + i * 5 + (from >> 4)) % WORDS.length]).join(" ");
export const seed = mutationGeneric({ args: { from: v.number(), count: v.number(), of: v.number(), end: v.number() }, handler: (ctx, { from, count, of, end }) => {
  for (let n = from; n < from + count; n++) {
    const order = ctx.db.insert("orders", { org: "acme", number: n, customer: "customer-" + ((n * 7919) % 5000), status: "open", total: (n * 137) % 100000, note: words(12, n) });
    for (let i = 0; i < 4; i++) ctx.db.insert("lines", { org: "acme", order, sku: "sku-" + ((n * 31 + i * 17) % 20000), title: words(5, n + i), qty: 1 + ((n + i) % 9), price: ((n * 13 + i) % 9000) / 100 });
    // (Nothing can be inserted below an order that is old enough to go.)
    ctx.db.patch(order, { status: "closed", closedAt: end - Math.floor(((of - n) / of) * ${DAYS * DAY}) });
  }
} });
const history = (ctx, o) => ctx.db.query("orders").withIndex("by_status_closed", (q) => q.eq("status", "closed")).order("desc").paginate(o);
export const page = queryGeneric({ args: { cursor: v.union(v.string(), v.null()), size: v.number() }, handler: (ctx, { cursor, size }) => history(ctx, { cursor, numItems: size }) });
export const list = queryGeneric({ args: { paginationOpts: v.any() }, handler: (ctx, { paginationOpts }) => history(ctx, paginationOpts) });
export const lines = queryGeneric({ args: { order: v.id("orders") }, handler: (ctx, { order }) => ctx.db.query("lines").withIndex("by_order", (q) => q.eq("order", order)).collect() });
export const wake = mutationGeneric({ args: {}, handler: (ctx) => {
  began = [[Date.now(), "wake", 0, 0]];
  ctx.db.insert("pings", { org: "acme" });
} });
export const ping = queryGeneric({ args: {}, handler: (ctx) => ctx.db.query("pings").first() });

/** When each timer of 0 ms began its turn, the method and line that waited for it, and since when. */
let began = [];
const timer = globalThis.setTimeout;
globalThis.setTimeout = (f, ms, ...a) => {
  if (ms !== 0) return timer(f, ms, ...a);
  const [, method = "", line = "0"] = /\\.(\\w+) \\(.*:(\\d+):\\d+\\)$/m.exec(new Error().stack.split("\\n").filter((l) => /\\.(collect|pull|move) /.test(l))[0] ?? "") ?? [];
  const asked = Date.now();
  return timer(() => (began.push([Date.now(), method, Number(line), asked]), f(...a)), ms, ...a);
};
export const timers = queryGeneric({ args: {}, handler: () => began });
/** A turn as long as that, between two timers. */
export const burn = mutationGeneric({ args: { times: v.number() }, handler: (_, { times }) => {
  setTimeout(() => {
    began = began.slice(-1);
    for (let i = 0; i < times; i++) globalThis.burnt = Math.sqrt(i + (globalThis.burnt ?? 0));
    setTimeout(() => {}, 0);
  }, 0);
} });
`;

const root = join(import.meta.dirname, ".tmp", `cold-${process.pid}`);
mkdirSync(join(root, "ember"), { recursive: true });
const STATE = process.env.STATE;
if (STATE) {
  mkdirSync(join(root, ".ember"));
  // (Not `recursive`: it is deleted at the end, so it cannot be one that was there.)
  mkdirSync(STATE);
  symlinkSync(STATE, join(root, ".ember", "state"));
}
writeFileSync(join(root, "ember.json"), JSON.stringify({ project: "bench-cold", compatibilityDate: "2026-10-01", environments: { prod: {} }, resources: { files: true } }));
writeFileSync(join(root, "ember", "schema.ts"), SCHEMA);
writeFileSync(join(root, "ember", "t.ts"), FUNCTIONS);
writeFileSync(join(root, "ember", "app.ts"), `import { defineApp } from "@freecorps/ember-server";\nexport default defineApp({ limits: { rowsWritten: 65536 } });\n`);

const project = loadProject(root);
await codegen(project);
const build = await buildWorker(project);
let base = "";
let stop = async () => {};
const start = async (files: boolean) => {
  await stop();
  const { resources: _r, ...config } = project.config;
  const { mf, url } = await startLocal(files ? project : { ...project, config }, build, { vars: { EMBER_ADMIN_TOKEN: "bench" } });
  base = url.href;
  stop = () => mf.dispose();
};
const call = async (kind: "query" | "mutation", fn: string, args: object): Promise<any> => {
  const r = (await (await fetch(new URL(`/api/${kind}`, base), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ fn: `t:${fn}`, args, shard: SHARD }) })).json()) as { ok: boolean; value: unknown; error?: { message: string } };
  if (!r.ok) throw new Error(`${fn}: ${r.error?.message}`);
  return r.value;
};
const admin = async (path: string): Promise<any> => {
  const r = (await (await fetch(new URL(`/api/_ember/${path}shard=${SHARD}`, base), { headers: { authorization: "Bearer bench" } })).json()) as Record<string, any>;
  if (r.ok === false) throw new Error(`${path}: ${r.error?.message}`);
  return r.value ?? r;
};
const stats = async (): Promise<Record<string, number>> => (await admin("inspect?")).shard.stats;
const size = async (): Promise<number> => (await admin("status?")).shards[0].databaseSize;
const round = (x: number, d = 1) => Math.round(x * 10 ** d) / 10 ** d;
const at = (sorted: number[], p: number) => round(sorted[Math.min(sorted.length - 1, Math.ceil(p * sorted.length) - 1)]!);
const timed = async <T>(f: () => Promise<T>): Promise<[T, number]> => {
  const t = performance.now();
  return [await f(), performance.now() - t];
};

/** Asks for one row every `EVERY` ms, whatever became of the others, until `over`. */
const EVERY = 4;
async function probe(over: () => Promise<boolean>) {
  const took: number[] = [];
  let [on, waiting] = [true, 0];
  const timer = setInterval(() => {
    if (!on) return;
    const t = performance.now();
    waiting++;
    void call("query", "ping", {}).then(() => took.push(performance.now() - t)).finally(() => waiting--);
  }, EVERY);
  while (!(await over())) await new Promise((r) => setTimeout(r, 200));
  on = false;
  clearInterval(timer);
  while (waiting) await new Promise((r) => setTimeout(r, 5));
  took.sort((a, b) => a - b);
  return { asked: took.length, p50: at(took, 0.5), p99: at(took, 0.99), p999: at(took, 0.999), max: at(took, 1), over50: took.filter((x) => x > 50).length };
}
/** All orders by the day they were closed, the last one first: a hash of them in that order, and what a page took. */
async function history() {
  const hash = createHash("sha256");
  const took: number[] = [];
  let [orders, cursor] = [0, null as string | null];
  for (;;) {
    const [p, ms] = await timed(() => call("query", "page", { cursor, size: PAGE }));
    hashOf(p.page, hash);
    orders += p.page.length;
    took.push(ms);
    if (p.isDone) break;
    cursor = p.continueCursor;
  }
  const sorted = [...took].sort((a, b) => a - b);
  return { orders, pages: took.length, hash: hash.digest("hex"), p50: at(sorted, 0.5), p99: at(sorted, 0.99), max: at(sorted, 1) };
}
const hashOf = (orders: readonly any[], hash = createHash("sha256")) => {
  for (const d of orders) hash.update(JSON.stringify([d._id, d._creationTime, d.closedAt, d.note]));
  return hash;
};
/** The same through the client, as `usePaginatedQuery` does it: every page is a live query, and stays one. */
async function listed() {
  const client = new EmberClient({ url: base });
  try {
    const pages = watchPaginatedQuery<any>(client, unsafeRef("t:list"), {}, { initialNumItems: PAGE, shard: SHARD });
    return await new Promise<{ orders: number; hash: string }>((ok, no) => {
      const see = () => {
        const { status, results, error } = pages.getSnapshot();
        if (error) no(error);
        else if (status === "CanLoadMore") pages.loadMore(PAGE);
        else if (status === "Exhausted") ok({ orders: results.length, hash: hashOf(results).digest("hex") });
      };
      pages.subscribe(see);
      see();
    });
  } finally {
    client.close();
  }
}
type Began = [at: number, method: string, line: number, asked: number];
const [FILE, SLICE] = [2000, 250];
/** What the mover did from one timer to the next (`collect`, `zipped` and `move` of packages/runtime/src/cold.ts). */
function byWork(began: readonly Began[], rows: number) {
  const [read, last, write, hash, take] = ["read rows", "read the last ones of a file, or pack them", "pack the last ones, write the file to R2, read it back and hash its first rows", "hash the next rows", "take rows out"] as const;
  const moves = [...new Set(began.filter(([, m]) => m === "move").map(([, , line]) => line))].sort((a, b) => a - b);
  const took: Record<string, Array<[ms: number, own: number]>> = {};
  for (const [i, [at, method, line, asked]] of began.slice(1).entries()) {
    const from = began[i]!;
    const work = from[1] === "wake" ? "wake" : method === "collect" ? read : method === "pull" ? last : method !== "move" ? "something else" : line !== moves[0] ? take : from[1] === "pull" ? write : hash;
    (took[work] ??= []).push([at - from[0], asked - from[0]]);
  }
  const { wake, ...works } = took;
  // Each piece of work must be there, or a long one may be missing.
  const [files, rest] = [Math.floor(rows / FILE), rows % FILE];
  const slices = files * (FILE / SLICE) + Math.ceil(rest / SLICE);
  const all = files + (rest ? 1 : 0);
  const due = { [read]: slices - (rest ? 1 : 0) - (wake ? 1 : 0), [last]: all, [write]: all, [hash]: slices - all, [take]: slices };
  const seen = Object.fromEntries(Object.entries(works).map(([w, t]) => [w, t.length]));
  if (Object.entries(due).some(([w, n]) => seen[w] !== n) || Object.keys(seen).length !== 5) throw new Error(`the mover must have done ${JSON.stringify(due)}, and its timers saw ${JSON.stringify(seen)}`);
  const work = Object.fromEntries(Object.entries(works).map(([w, t]) => {
    const ms = t.map(([x]) => x).sort((a, b) => a - b);
    return [w, { n: t.length, p50: at(ms, 0.5), p99: at(ms, 0.99), max: at(ms, 1), over50: t.filter(([x]) => x > 50) }];
  }));
  return { wakeMs: wake![0]![0], work };
}
/** That a long turn is seen between two timers: one that keeps a query waiting for over 100 ms. */
async function checkTimers() {
  for (let times = 1 << 20; ; times *= 2) {
    const [, ms] = await timed(async () => (await call("mutation", "burn", { times }), await call("query", "ping", {})));
    if (ms < 100) continue;
    const [[from], [to]] = (await call("query", "timers", {})) as [Began, Began];
    if (to - from < ms - 30) throw new Error(`a turn that kept a query waiting for ${round(ms)} ms is one of ${to - from} by the timers`);
    return { outsideMs: round(ms), timersMs: to - from };
  }
}
/** The bytes of each table of the shard's file, with its indexes. While the Worker is stopped. */
function tableSizes(): Record<string, number> {
  const dir = join(root, ".ember", "state");
  const files = readdirSync(dir, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".sqlite"));
  for (const f of files) {
    const db = new DatabaseSync(join(dir, f), { readOnly: true });
    try {
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name = '_ember_cold_ids'").get() || !db.prepare("SELECT 1 FROM _ember_cold_ids LIMIT 1").get()) continue;
      return Object.fromEntries(db.prepare("SELECT coalesce(m.tbl_name, d.name) AS t, sum(d.pgsize) AS n FROM dbstat d LEFT JOIN sqlite_master m ON m.name = d.name GROUP BY 1 HAVING n >= 100000 ORDER BY 2 DESC").all().map((r) => [r.t, r.n])) as Record<string, number>;
    } finally {
      db.close();
    }
  }
  throw new Error(`no file of a shard with old rows in ${dir}`);
}
/** `archive`: with what is in R2, for which the mover then waits 10 minutes. */
const hashes = async (archive: boolean) => {
  const h = await hashTables(new AdminClient({ url: base, adminToken: "bench" }), SHARD, ["orders", "lines"], archive);
  return Object.fromEntries([...h].map(([t, { count, sum }]) => [t, { count, sum }]));
};

const out: Record<string, any> = { rows: ROWS };
try {
  await start(false);
  const orders = ROWS / 5;
  const end = Date.now();
  let from = performance.now();
  for (let i = 0; i < orders; i += 400) await call("mutation", "seed", { from: i, count: Math.min(400, orders - i), of: orders, end });
  out.seedS = round((performance.now() - from) / 1000);
  console.log(`${ROWS} rows in ${out.seedS} s`);
  const before = { size: await size(), hashes: await hashes(false), history: await history() };
  const until = performance.now() + 5000;
  const rest = await probe(async () => performance.now() > until);
  const check = await checkTimers();
  console.log(JSON.stringify({ check, size: before.size, rest, page: before.history }));

  await start(true);
  /** At least so many rows are old enough by now. */
  const due = 5 * Array.from({ length: orders }, (_, i) => end - Math.floor(((orders - i) / orders) * DAYS * DAY)).filter((at) => at < Date.now() - HOT * DAY).length;
  const meter = cpuMeter(workerdPids(process.pid));
  from = performance.now();
  // The first commit after a start wakes the mover.
  await call("mutation", "wake", {});
  let status: any;
  let said = "";
  const moving = await probe(async () => {
    status = await admin("cold?");
    if (status.lastError) throw new Error(status.lastError);
    const now = `${Math.floor((10 * (status.tables[0]?.documents ?? 0)) / ROWS) * 10}% of the rows in R2${status.waitsFor === null ? "" : `, waits for ${status.waitsFor}`}`;
    if (now !== said) console.log(`${round((performance.now() - from) / 1000)} s: ${(said = now)}`);
    return (status.tables[0]?.documents ?? 0) >= due && status.waitsFor === null;
  });
  const cpu = meter();
  const moveS = (performance.now() - from) / 1000;
  const began: Began[] = await call("query", "timers", {});
  const { files, documents, bytes } = status.tables[0];
  const turns = { check, ...byWork(began, documents) };
  const after = { size: await size(), hashes: await hashes(true), history: await history(), listed: await listed() };
  if (JSON.stringify(after.hashes) !== JSON.stringify(before.hashes)) throw new Error(`the documents are not those of before: ${JSON.stringify([before.hashes, after.hashes])}`);
  if (after.history.hash !== before.history.hash || after.history.orders !== orders) throw new Error(`the history is not that of before: ${JSON.stringify([before.history, after.history])}`);

  if (after.listed.hash !== before.history.hash) throw new Error(`the client's list is not the history of before: ${JSON.stringify([before.history, after.listed])}`);

  // One page, a year back: from R2, again, and after another start, which has nothing in memory but finds the file in the cache of the data center.
  let cursor: string | null = null;
  for (let left = Math.floor(orders / PAGE / 2); left > 0; left--) cursor = (await call("query", "page", { cursor, size: PAGE })).continueCursor;
  await stop();
  stop = async () => {};
  const tables = tableSizes();
  rmSync(join(root, ".ember", "state", "cache"), { recursive: true });
  await start(true);
  await call("query", "ping", {});
  const gets = [(await stats()).coldGets!];
  const first: number[] = [];
  const again: number[] = [];
  let [page, ms] = await timed(() => call("query", "page", { cursor, size: 50 }));
  first.push(ms);
  gets.push((await stats()).coldGets!);
  for (let i = 0; i < 20; i++) again.push((await timed(() => call("query", "page", { cursor, size: 50 })))[1]);
  gets.push((await stats()).coldGets!);
  const [ofOrder, linesMs] = await timed(() => call("query", "lines", { order: page.page[0]._id }));
  if (ofOrder.length !== 4) throw new Error("an archived order has not its lines");
  gets.push((await stats()).coldGets!);
  await start(true);
  await call("query", "ping", {});
  const fresh = (await stats()).coldGets!;
  const [, cachedMs] = await timed(() => call("query", "page", { cursor, size: 50 }));
  const getsCached = (await stats()).coldGets! - fresh;
  if (gets[1] === gets[0]) throw new Error("the first page did not read R2, so the next ones say nothing");
  Object.assign(out, {
    before: { size: before.size, page: before.history }, after: { size: after.size, tables, page: after.history, listed: after.listed }, hashes: after.hashes,
    archived: { files, documents, bytes, share: round(documents / ROWS, 4) }, move: { seconds: round(moveS), cpuUsPerRow: cpu.cpu === null ? null : round((cpu.cpu * 1e6) / documents), turns, rest, moving },
    page: { getsFirst: gets[1]! - gets[0]!, getsAgain: gets[2]! - gets[1]!, getsLines: gets[3]! - gets[2]!, getsCached, cachedMs: round(cachedMs), firstMs: round(first[0]!), againMs: at(again.sort((a, b) => a - b), 0.5), linesMs: round(linesMs) },
  });
} finally {
  await stop();
  rmSync(root, { recursive: true, force: true });
  if (STATE) rmSync(STATE, { recursive: true, force: true });
}
console.log(JSON.stringify(out, null, 1));

const git = (...a: string[]) => execFileSync("git", a, { cwd: import.meta.dirname, encoding: "utf8" }).trim();
const dirty = git("status", "--porcelain", "--", "../../packages", ".", ":(exclude)evidence").length > 0;
const n = (x: number, d = 0) => x.toLocaleString("en-US", { maximumFractionDigits: d });
const mb = (x: number) => `${n(x / 1e6, 1)} MB`;
const { before, after, archived, move, page } = out;
const md = `# Old rows to R2 (#222): one shard of ${n(ROWS)} rows, \`hot: "${HOT}d"\`

Commit \`${git("rev-parse", "HEAD").slice(0, 10)}\`${dirty ? " (uncommitted changes)" : ""}, ${new Date().toISOString().slice(0, 10)}; ${cpus()[0]?.model ?? "unknown CPU"}, Miniflare with SQLite and R2 ${STATE?.startsWith("/dev/shm") ? "in memory" : "on disk"}. One run. ${n(ROWS / 5)} orders with four lines each, closed evenly over ${DAYS} days.

| | |
|---|---:|
| Rows that left | ${n(archived.documents)} (${n(100 * archived.share, 1)}%), in ${n(archived.files)} files |
| The shard before / after | ${mb(before.size)} / ${mb(after.size)} (${n(Math.abs(100 * (1 - after.size / before.size)), 1)}% ${after.size > before.size ? "more" : "less"}) |
| Of it, by table with its indexes | ${Object.entries(after.tables as Record<string, number>).map(([t, b]) => `\`${t}\` ${mb(b)}`).join(", ")} |
| In R2 | ${mb(archived.bytes)}, ${n(archived.bytes / archived.documents)} bytes a row |
| The move | ${n(move.seconds)} s, ${move.cpuUsPerRow} µs of workerd's CPU a row, with that of the queries below |
| From the commit that wakes the mover to its first timer, with the first read | ${move.turns.wakeMs} ms |
| The mover's work from one timer to the next, and no turn before the last timer is longer: | |
${Object.entries(move.turns.work as ReturnType<typeof byWork>["work"]).map(([work, t]) => `| … to ${work}, p50 / p99 / longest of ${n(t.n)} | ${t.p50} / ${t.p99} / ${t.max} ms${t.over50.length ? `; over 50: ${t.over50.map(([ms, own]) => `${ms} (${own} until it waited for the next timer)`).join(", ")}` : ""} |`).join("\n")}
| (A turn made to keep a query waiting for ${move.turns.check.outsideMs} ms, by the same timers) | ${move.turns.check.timersMs} ms |
| A query of one row meanwhile, p50 / p99 / p99.9 / slowest of ${n(move.moving.asked)} | ${move.moving.p50} / ${move.moving.p99} / ${move.moving.p999} / ${move.moving.max} ms |
| The same at rest, of ${n(move.rest.asked)} | ${move.rest.p50} / ${move.rest.p99} / ${move.rest.p999} / ${move.rest.max} ms |
| \`DocSetHash\` of shard and archive together | as before the move, in both tables |
| All ${n(after.page.orders)} orders by \`paginate\`, ${PAGE} a page | the same, in the same order |
| And by the client's \`watchPaginatedQuery\`, which \`usePaginatedQuery\` is made of, every page live | the same, in the same order |
| Such a page before / after, p50 | ${before.page.p50} / ${after.page.p50} ms |
| Such a page before / after, p99 | ${before.page.p99} / ${after.page.p99} ms |
| A page of 50 orders of a year ago, just started: reads of R2, time | ${page.getsFirst}, ${page.firstMs} ms |
| The same page again: reads of R2, time (p50 of 20) | ${page.getsAgain}, ${page.againMs} ms |
| And once more after another start: reads of R2, time | ${page.getsCached}, ${page.cachedMs} ms |
| The lines of one of its orders: reads of R2, time | ${page.getsLines}, ${page.linesMs} ms |
`;
mkdirSync(join(import.meta.dirname, "evidence"), { recursive: true });
if (!process.env.DRY) for (const [f, text] of [["json", `${JSON.stringify(out, null, 2)}\n`], ["md", md]] as const) writeFileSync(join(import.meta.dirname, "evidence", `cold${STATE ? "" : "-disk"}.${f}`), text);
console.log(md);
