// The markdown report of `ember migrate convex-client`: what is half moved first, then what needs a person.

import type { ClientResult } from "./index.ts";

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** Files with mocks that the report names; `--json` has them all. */
const TESTS = 10;

export function renderReport(r: Omit<ClientResult, "report">): string {
  const manual = r.findings.filter((f) => f.severity === "manual");
  const review = r.findings.filter((f) => f.severity === "review");
  const imports = r.files.reduce((n, f) => n + f.imports, 0);
  const out = ["# ember migrate convex-client", "", `\`${r.convexDir}/\` → \`${r.emberDir}/\`${r.dryRun ? " (nothing written)" : ""}`, ""];
  for (const m of r.mixed)
    out.push(`> **\`${m.package}\` is half moved.** Its hooks use Ember now, and this still uses Convex: ${m.stays.map((s) => `\`${s}\``).join(", ")}. The two do not share a provider, a session or a cache. Do not ship it while these do.`, "");
  out.push("| | |", "|---|---|");
  out.push(`| Files read | ${r.read} |`);
  out.push(`| Files ${r.dryRun ? "to edit" : "edited"} | ${r.files.length} (${plural(imports, "import")}) |`);
  if (r.moved) out.push(`| ${r.dryRun ? "To move" : "Moved"} to Ember's own packages (\`--native\`) | ${r.moved.map((n) => `\`${n.name}\` in ${plural(n.files, "file")}`).join(", ") || "nothing"} |`);
  out.push(`| **Needs a decision** | **${manual.length}** manual, ${review.length} to review |`, "");
  for (const p of r.packages) out.push(`\`${p.file}\` ${r.dryRun ? "needs" : "got"} ${p.added.map((n) => `\`${n}\``).join(", ")}. Install ${p.added.length === 1 ? "it" : "them"}.`, "");
  if (r.foreign.length) out.push(`Other functions folders, left as they are: ${r.foreign.map((f) => `\`${f}\``).join(", ")}.`, "");

  // The same thing said in many files is said once.
  const list = (findings: typeof manual, box: string) => {
    const by = new Map<string, string[]>();
    for (const f of findings) {
      const key = `**${f.code}**: ${f.message}`;
      by.set(key, [...(by.get(key) ?? []), `\`${f.file}:${f.line}\``]);
    }
    return [...by].map(([message, at]) => (at.length === 1 ? `- ${box}${at[0]} ${message}` : `- ${box}${message}\n${at.map((a) => `  - ${a}`).join("\n")}`));
  };
  out.push("## Needs a decision", "", ...(manual.length ? list(manual, "[ ] ") : ["Nothing."]), "");
  if (review.length) out.push("## To review", "", ...list(review, ""), "");
  if (r.holds) {
    out.push("## What holds the app on the compat package", "");
    if (!r.holds.length) out.push("Nothing of these files.");
    for (const { reason, names, tests } of r.holds) {
      // (Mocks whose names stay for another reason, or that no file imports.)
      if (tests && !names.length) out.push("- Mocks in the app's tests, of names that nothing imports or that stay anyway:");
      else out.push(`- ${names.map((n) => `${n.name === "*" ? `\`${n.module}\` as a whole` : `\`${n.name}\``} (${plural(n.files, "file")})`).join(", ")}: ${reason}${tests ? ". By the files that each test holds:" : "."}`);
      if (tests) out.push(...tests.slice(0, TESTS).map((t) => `  - \`${t.file}\` (${plural(t.files, "file")})`), ...(tests.length > TESTS ? [`  - and ${tests.length - TESTS} more`] : []));
    }
    out.push("", "How to take the rest one by one: \"Leaving this package\" in the README of `@freecorps/ember-convex-compat`.", "");
  }
  if (r.files.length) out.push("## Files", "", ...r.files.map((f) => `- \`${f.file}\`: ${plural(f.imports, "import")}`), "");
  out.push("## Next steps", "", "1. Install the packages above.", "2. Type-check the clients: a name that did not move, and a function whose caller has to name its shard, are type errors.", "3. Give the clients the address of the Ember app. A page on another origin can call an action only when `defineApp({ origins })` lists it: README of the compat package, \"The address\".", "4. Remove `convex` once nothing imports it.", "");
  return out.join("\n");
}
