// The markdown report of `ember migrate convex`: summary, the root causes (roots.ts), the items that need a human
// (manual first), "use node" files, generated errors and triggers, then what changed per file and the next steps.

import { relative } from "../paths.ts";
import type { CronClass, CronReport } from "./crons.ts";
import { librarySection } from "./deps.ts";
import type { MigrateOptions, MigrateResult } from "./index.ts";
import { WORK } from "./records.ts";
import type { WithinCandidate } from "./within.ts";

const esc = (s: string) => s.replace(/\|/g, "\\|");
/** Root causes listed in the markdown (all of them are in `--json`). */
export const TOP_ROOTS = 50;
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** The functions behind the builders that refuse, each once. */
export const behind = (refused: MigrateResult["refused"]): number => new Set(refused.flatMap((b) => b.functions)).size;

/** The "Crons" section: a count per class, then what replaces each cron (crons.ts, docs/design/due-indexes.md §11). */
function cronSection(crons: CronReport[]): string[] {
  if (!crons.length) return [];
  const of = (c: CronClass) => crons.filter((x) => x.class === c);
  const out = ["## Crons", ""];
  out.push("Suggestions: nothing here was applied. Convex runs one deployment, so a cron sees every tenant's rows; in Ember a cron on `global:main` sees that shard's alone. `.due()` runs the handler in each shard when its own rows fall due, and costs an idle shard nothing.", "");
  out.push("| | Crons |", "|---|---|");
  out.push(`| Sweeps an index up to now: \`.due()\` replaces it | ${of("sweep").length} |`);
  out.push(`| Scans up to now: \`.due()\` replaces it once there is an index | ${of("scan").length} |`);
  out.push(`| Runs a function per tenant: a due row per tenant replaces it | ${of("schedule").length} |`);
  out.push(`| Kept on \`global:main\` | ${of("global").length} |`, "");
  for (const c of [...of("sweep"), ...of("scan"), ...of("schedule")]) {
    out.push(`### ${c.name} (\`${c.file}:${c.line}\`, \`${c.fn}\`)`, "", `${c.reason[0]!.toUpperCase()}${c.reason.slice(1)}.`, "");
    if (!c.suggestions.length) out.push(`The suggestion for an earlier cron of \`${c.fn}\` covers it.`, "");
    for (const s of c.suggestions) {
      out.push(`In \`schema.ts\`, ${s.newTable ? "a new table" : `on \`${s.table}\``}:`, "", "```ts", s.schema, "```", "", `In \`${s.module}\`:`, "", "```ts", s.handler, "```", "");
      if (s.notes.length) out.push(...s.notes.map((n) => `- ${n}`), "");
    }
    out.push("Then delete the cron from `crons.ts`.", "");
  }
  const kept = of("global");
  if (kept.length) out.push("### Crons kept on global:main", "", ...kept.map((c) => `- ${c.name} (\`${c.file}:${c.line}\`, \`${c.fn}\`): ${c.reason}`), "");
  return out;
}

/** The "Rows that belong together" section (within.ts, docs/design/within.md). */
function withinSection(within: WithinCandidate[]): string[] {
  if (!within.length) return [];
  return [
    "## Rows that belong together",
    "",
    "Suggestions: nothing here was applied. A mutation inserts the parent and the child together, so the child may belong within it: " +
      "`.within(parent, field)` on its table refuses a child whose parent is not there, can delete the children with their parent (`{ onDelete: \"cascade\" }`), and keeps them in one object if a tenant is ever split over several. " +
      "Ask of each whether the rows would go when the parent is deleted: an id may also just point at something made beside it. The field cannot change afterwards, and a table has one parent. Leave it out where the parent is the tenant itself (an organization and its members): all of the tenant's rows would be one group, which cannot be split.",
    "",
    "| Table | Add | Written together at |",
    "|---|---|---|",
    ...within.map((w) => `| \`${w.table}\` | \`.within("${w.parent}", "${w.field}")\` | ${w.at.map((x) => `\`${x}\``).join(", ")} |`),
    "",
  ];
}

export function renderReport(r: Omit<MigrateResult, "report">, options: MigrateOptions): string {
  const out: string[] = [];
  const to = options.inPlace ? "in place" : `→ ${relative(process.cwd(), r.outDir) || "."}/`;
  const by = (s: string) => r.files.filter((f) => f.status === s).length;
  out.push(`# ember migrate convex`, "");
  out.push(`\`${relative(process.cwd(), r.src) || "."}/\` ${to}${options.dryRun ? " (dry run: nothing written)" : ""}`, "");

  const totals = new Map<string, number>();
  for (const f of r.files) for (const [k, n] of Object.entries(f.changes)) totals.set(k, (totals.get(k) ?? 0) + n);
  const manual = r.findings.filter((f) => f.severity === "manual");
  const review = r.findings.filter((f) => f.severity === "review" && f.code !== "use-node");
  const useNode = r.findings.filter((f) => f.code === "use-node");
  out.push("## Summary", "", "| | |", "|---|---|");
  out.push(`| Files | ${r.files.length}: ${by("converted")} converted, ${by("unchanged")} unchanged, ${by("copied")} copied, ${by("generated")} generated, ${by("skipped")} skipped${r.notConverted.length ? `, **${r.notConverted.length} not converted**` : ""} |`);
  out.push(`| Made synchronous | ${r.sync.converted} functions (${r.sync.handlers} query/mutation handlers, ${r.sync.helpers} helpers) |`);
  out.push(`| Stay async | ${r.sync.blocked} (listed below) |`);
  for (const [k, n] of [...totals].sort((x, y) => y[1] - x[1])) out.push(`| ${esc(k)} | ${n} |`);
  out.push(`| **Needs a decision** | **${manual.length}** manual, ${review.length} to review, ${useNode.length} "use node" files |`);
  if (r.refused.length) out.push(`| **Refuse every call** | ${plural(r.refused.length, "function builder")} not converted, ${plural(behind(r.refused), "function")} built with them |`);
  out.push(`| Root items | ${r.roots.rootItems} (manual items with a root blocker of their own) |`);
  out.push(`| Values followed | ${r.followed} of ${WORK} (past it, what calls a function is unknown) |`);
  out.push(`| Root causes | ${r.roots.rootCauses} |`, "");

  out.push("## Root causes", "");
  if (!r.roots.roots.length) out.push("None: nothing needs a decision.", "");
  else {
    out.push(
      `${plural(r.roots.rootCauses, "root cause")} behind ${plural(manual.length, "manual item")}, by what fixing each one alone unblocks. ` +
        '"Unblocks alone" is an estimate over the blocker graph (resolving a root for real can change other classifications); "blocks" counts every manual item it reaches through functions that stay async.',
      "",
    );
    const top = r.roots.roots.slice(0, TOP_ROOTS);
    const label = (s: string) => s.replace(/`/g, "'");
    for (const [i, x] of top.entries()) {
      out.push(
        `${i + 1}. fix \`${label(x.label)}\` (${x.file}:${x.line}) [${x.kind}]: unblocks ${plural(x.unblocks, "manual item")} (${plural(x.unblocksHandlers, "handler")}); blocks ${x.blastRadius} (${plural(x.blastHandlers, "handler")})`,
      );
    }
    if (r.roots.roots.length > top.length) out.push(`\n… ${r.roots.roots.length - top.length} more (\`--json\` lists every root).`);
    out.push("");
  }

  const item = (f: (typeof r.findings)[number], box: boolean) => `- ${box ? "[ ] " : ""}\`${f.file}:${f.line}\` **${f.code}**: ${f.message}`;
  out.push("## Needs a decision", "");
  out.push(manual.length ? manual.map((f) => item(f, true)).join("\n") : r.hasFunctions ? "Nothing: every query and mutation converted." : `Nothing: no query or mutation was found in \`${relative(process.cwd(), r.src) || "."}/\`. If the app has some, this is not its functions folder (\`--src\`).`, "");
  if (review.length) out.push("## To review", "", review.map((f) => item(f, false)).join("\n"), "");
  if (useNode.length) out.push('## "use node" files (PLAN §22 L13)', "", "| File | Imports |", "|---|---|", ...useNode.map((f) => `| \`${f.file}\` | ${esc(f.message.replace(/^.*imports: /, ""))} |`), "");
  out.push(...cronSection(r.crons));
  out.push(...withinSection(r.within));
  out.push(...librarySection(r.libraries));
  if (r.errors.length) {
    out.push("## Errors (`errors.ts`)", "", "| Code | From | Sites |", "|---|---|---|");
    for (const e of r.errors) out.push(`| \`${e.code}\` | ${e.code === "AppError" ? "no code" : [...e.raw].map((x) => `\`${esc(x)}\``).join(", ")} | ${e.sites.length} |`);
    out.push("");
  }
  if (r.triggers.length) {
    out.push("## Triggers (`triggers.ts`)", "", ...r.triggers.map((t) => `- \`${t.table}\`: \`${t.module}.${t.name}\``), "");
  }

  out.push("## Per file", "");
  for (const f of r.files) {
    const info = r.findings.filter((x) => x.file === (f.from ?? f.file) && x.severity === "info");
    const changes = Object.entries(f.changes);
    if (f.status === "copied" || (f.status === "unchanged" && !info.length)) continue;
    out.push(`### \`${f.file}\` (${f.status}${f.from ? ` from \`${f.from}\`` : ""})`, "");
    if (f.note) out.push(f.note, "");
    if (changes.length) out.push(...changes.map(([k, n]) => `- ${k}: ${n}`));
    const grouped = new Map<string, number[]>();
    for (const x of info) grouped.set(x.message, [...(grouped.get(x.message) ?? []), x.line]);
    for (const [msg, lines] of grouped) out.push(`- line${lines.length > 1 ? "s" : ""} ${lines.join(", ")}: ${msg}`);
    out.push("");
  }
  const copied = r.files.filter((f) => f.status === "copied").map((f) => `\`${f.file}\``);
  if (copied.length) out.push(`Copied as is: ${copied.join(", ")}`, "");

  out.push("## Next steps", "");
  out.push("1. `ember.json` at the project root (`ember init` creates one) with `\"functionsDir\"` pointing at the converted folder.");
  out.push("2. `ember codegen`, then `tsc --noEmit` (or `ember migrate convex --verify`): each remaining error is a place listed above or an API difference.");
  out.push("3. Leftover `await`s on values that are no longer Promises: typescript-eslint `@typescript-eslint/await-thenable` lists them.");
  out.push("4. Data: `ember import convex` (PLAN §22 L4); tests: those in this folder are converted, and `ember migrate convex-client` converts those beside it (`@freecorps/ember-testing/convex-test`, L8).", "");
  return out.join("\n");
}
