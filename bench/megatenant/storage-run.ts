// Runs the storage benchmark (`storage.ts`, #251) and writes evidence/storage.{json,md}. Its header has the environment.

import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { cpus } from "node:os";
import { join } from "node:path";
import { requireHeavyLock } from "./lock.ts";
import type { spread } from "./stats.ts";
import { FORMATS, OPS, runStorage, summarizeStorage, type Format, type Op, type StorageRun } from "./storage.ts";
import { STORAGE_ROWS, STORAGE_SEED, storageSchema, TABLE } from "./storage-shape.ts";

function fail(msg: string): never {
  console.error(`storage: ${msg}`);
  process.exit(2);
}
function int(k: string, d: number): number {
  const raw = process.env[k];
  if (raw === undefined || raw === "") return d;
  const x = Number(raw);
  if (!Number.isSafeInteger(x) || x < 1) fail(`${k}=${JSON.stringify(raw)} must be an integer >= 1`);
  return x;
}
const rows = int("ROWS", STORAGE_ROWS);
const runs = int("RUNS", 5);
const seed = int("SEED", STORAGE_SEED);
const formats = (process.env.FORMATS || Object.keys(FORMATS).filter(f => f !== "classicToken" && f !== "classicGuard").join(",")).split(",").map((s) => s.trim()) as Format[];
for (const f of formats) if (!Object.hasOwn(FORMATS, f)) fail(`FORMATS: ${JSON.stringify(f)} is not one of ${Object.keys(FORMATS).join(", ")}`);

requireHeavyLock("storage");

// Keep the native-id comparison separate from the full format survey.
const nativePair = formats.length === 2 && formats.includes("classicNative") && formats.includes("compact4");
const tokenComparison = formats.includes("classicToken");
const guardComparison = formats.includes("classicGuard");
if ((tokenComparison || guardComparison) && (!tokenComparison || formats.length !== (guardComparison ? 4 : 3) ||
    !formats.includes("compact4") || !formats.includes("classicNative")))
  fail("Token measurement requires compact4,classicNative,classicToken and optionally classicGuard");
const git = (...a: string[]) => execFileSync("git", a, { cwd: import.meta.dirname, encoding: "utf8" }).trim();
const commit = git("rev-parse", "HEAD");
const root = git("rev-parse", "--show-toplevel");
const changes = () => execFileSync("git", ["status", "--porcelain", "--", "packages", "bench", ":(exclude)bench/megatenant/evidence"], { cwd: root, encoding: "utf8" }).split("\n").filter(Boolean).map((l) => l.slice(3));
if (tokenComparison && changes().length) fail("Commit changes before measuring token storage");
const done: StorageRun[] = [];
for (let i = 0; i < runs; i++)
  for (const f of formats) {
    const r = runStorage(f, { rows, seed });
    done.push(r);
    if (nativePair || tokenComparison) summarizeStorage(done); // Stop on the first inconsistent pair or repeat.
    console.log(`run ${i + 1}/${runs} ${f}: ${r.size.bytesPerDoc} B/doc, insert ${r.insertUs} µs/doc, get p50 ${r.times.get.p50} µs`);
  }
const summary = summarizeStorage(done);
const dirty = changes();
if (tokenComparison && (dirty.length || git("rev-parse", "HEAD") !== commit))
  fail("Checkout changed during token storage measurement");

const n = (x: number) => x.toLocaleString("en-US");
const cell = (s: ReturnType<typeof spread>) => (s ? `${s.median} (${s.min}–${s.max})` : "–");
const line = (name: string, f: (s: (typeof summary)[number]) => string) => `| ${name} | ${summary.map(f).join(" | ")} |`;
const names = summary[0]!.size.indexes.map((i) => i.name);
for (const s of summary) for (const i of s.size.indexes) if (!names.includes(i.name)) names.push(i.name);
const md = [
  `# Storage benchmark (#251): \`${TABLE}\`, ${n(rows)} rows, ${storageSchema.manifest.tables[TABLE]!.indexes.length} indexes`,
  "",
  `Commit \`${commit.slice(0, 10)}\`${dirty.length ? ` (uncommitted changes: ${dirty.join(", ")})` : ""}, ${new Date().toISOString().slice(0, 10)}; ${cpus()[0]?.model ?? "unknown CPU"}, Node ${process.version}, SQLite ${process.versions.sqlite}, in memory, 4 KiB pages. Seed ${seed}. Bytes are the same in every run; times are the median (min–max) of ${runs} runs' medians, in µs.`,
  "",
  `| | ${summary.map((s) => FORMATS[s.format]).join(" | ")} |`,
  `|---|${summary.map(() => "---|").join("")}`,
  line("**bytes per document**", (s) => `**${n(s.size.bytesPerDoc)}**`),
  line("the table's B-tree", (s) => n(s.size.tablePerDoc)),
  line("of that, the rows", (s) => n(s.size.rowPerDoc)),
  line("of the rows, index key columns", (s) => n(s.size.keyColumnsPerDoc)),
  line("of the table, left empty in its pages", (s) => n(s.size.tableUnusedPerDoc)),
  line("the indexes' B-trees", (s) => n(s.size.indexesPerDoc)),
  line("bytes per document without the empty space of pages", (s) => n(s.size.usedPerDoc)),
  line("index bytes (both) ÷ the rest of the row", (s) => `${s.size.indexToDocument}×`),
  line("**documents in 10 GB**", (s) => `**${n(s.size.docsIn10GB)}**`),
  line("insert, per document (batches of 100)", (s) => cell(s.insertUs)),
  ...(Object.keys(OPS) as Op[]).map((op) => line(OPS[op], (s) => cell(s.p50[op]))),
  "",
  ...(guardComparison ? ["The classicGuard control enables range SQL refusal and answer copying on the same physical layout as classicNative. The indexed root engine also enables those checks.", ""] : []),
  tokenComparison
    ? "All layouts use identical supplied native ids and batched inserts. The internal root engine binds the stored integer token for classicToken in the same INSERT. An extra SQLite index covers that column. Every token is checked through the index before and after patches. Routing, child placement, forwarding and other runtime metadata are excluded."
    : nativePair
      ? "Both layouts use identical native ids and batched inserts. The classic layout includes full keys and the id index. This comparison excludes the range token index, routing and other range metadata."
      : "Imported tables are loaded through the importer, which reads each id first, and the others through mutations: compare inserts only within the same loading path. A page of 4 KiB holds whole rows only, so the table's bytes move in steps (rows of 1.4 to 2 KB all cost 2 KB); the line without the empty space does not.",
  "",
  ...summary.flatMap((s) => {
    const u = s.upgrade;
    return u ? [`**The upgrade: ${FORMATS[s.format]}.** ${u.us} µs per document over ${u.steps} steps, the longest ${u.stepMs} ms; ${u.writes} rows written per document; the database took ${u.peak}× its bytes at the most. What \`--dry-run\` said of the bytes: ${u.estimate.before}× the real ones before, ${u.estimate.after}× after.`, ""] : [];
  }),
  ...(guardComparison ? ["The classicGuard control enables range SQL refusal and answer copying on the same physical layout as classicNative. The indexed root engine also enables those checks.", ""] : []),
  tokenComparison
    ? "Bytes per document for each index, as B-tree + duplicated encoded key. The integer token is counted in the table payload. Zero in the second term means there is no separate encoded key."
    : "Bytes per document of each index, as B-tree + column in the row:",
  "",
  `| index | ${summary.map((s) => s.format).join(" | ")} |`,
  `|---|${summary.map(() => "---|").join("")}`,
  ...names.map((name) => line(`\`${name}\``, (s) => { const i = s.size.indexes.find((x) => x.name === name); return i ? `${i.tree} + ${i.column}` : "–"; })),
  "",
].join("\n");
const evidence = join(import.meta.dirname, "evidence");
mkdirSync(evidence, { recursive: true });
const file = guardComparison ? "storage-guard" : tokenComparison ? "storage-roots" : nativePair ? "storage-native" : "storage";
writeFileSync(join(evidence, `${file}.json`), JSON.stringify({ commit, dirty, date: new Date().toISOString(), node: process.version, sqlite: process.versions.sqlite, cpu: cpus()[0]?.model, options: { rows, runs, seed, formats }, summary, runs: done }, null, 2) + "\n");
writeFileSync(join(evidence, `${file}.md`), md);
console.log(md);
