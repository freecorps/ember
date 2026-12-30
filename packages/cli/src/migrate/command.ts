// `ember migrate convex` argument handling (the codemod itself is in index.ts).

import { writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { relative } from "../paths.ts";
import { checkLibraries, libraryLines, migrateConvex, rootsJson } from "./index.ts";
import { behind } from "./report.ts";
import { verifyMigration } from "./verify.ts";

export async function migrateCommand(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      src: { type: "string" },
      out: { type: "string" },
      "in-place": { type: "boolean" },
      "dry-run": { type: "boolean" },
      force: { type: "boolean" },
      report: { type: "string" },
      json: { type: "string" },
      check: { type: "boolean" },
      verify: { type: "boolean" },
      strict: { type: "boolean" },
    },
  });
  if (positionals[0] !== "convex") throw new Error("usage: ember migrate convex [--src convex] [--out ember | --in-place] [--dry-run] [--report file.md] [--json file.json] [--check] [--verify] [--strict]");
  if (values["in-place"] && values.out) throw new Error("--in-place and --out are exclusive");
  if (values.verify && values["dry-run"]) throw new Error("--verify needs the converted files: drop --dry-run");
  // Before converting anything: what the functions import that may not run in an Ember action.
  const libraries = checkLibraries(values.src ?? "convex");
  for (const l of libraryLines(libraries)) console.error(l);
  if (values.strict && libraries.blocking.length) {
    console.error(`migrate convex --strict: ${libraries.blocking.map((f) => f.module).join(", ")} cannot run in the Worker; nothing was converted`);
    return 1;
  }
  const r = migrateConvex({
    libraries,
    leaveOut: true,
    src: values.src ?? "convex",
    out: values.out ?? "ember",
    ...(values["in-place"] ? { inPlace: true } : {}),
    ...(values["dry-run"] ? { dryRun: true } : {}),
    ...(values.force ? { force: true } : {}),
  });
  // The root-cause grouping as JSON (roots.ts), for scripts; the markdown still goes where --report says.
  if (values.json) writeFileSync(values.json, rootsJson(r));
  if (values.report) {
    writeFileSync(values.report, r.report);
    const review = r.findings.filter((f) => f.severity === "review").length;
    console.log(
      `migrate convex: ${r.sync.converted} functions made synchronous, ${r.sync.blocked} stay async; ${r.manual} manual and ${review} review items (${r.roots.rootCauses} root causes) → ${values.report}${values.json ? ` and ${values.json}` : ""}` +
        (values["dry-run"] ? " (dry run)" : ` (${r.written.length} files in ${relative(process.cwd(), r.outDir) || "."}/)`),
    );
  } else process.stdout.write(r.report);
  let code = values.check && r.manual > 0 ? 1 : 0;
  if (values.check && r.manual > 0) console.error(`migrate convex --check: ${r.manual} item(s) need a decision`);
  if (values.check && r.refused.length) console.error(`migrate convex --check: ${r.refused.length} function builder(s) not converted; the ${behind(r.refused)} function(s) built with them refuse every call`);
  // The app cannot run without them, with or without --check.
  for (const f of r.notConverted) console.error(`migrate convex: ${f.file} was not converted, the codemod failed on it: ${f.error}`);
  if (r.notConverted.length) code = 1;
  if (values.verify) {
    const v = await verifyMigration(r.outDir);
    if (v.codegenError) console.error(`codegen failed: ${v.codegenError}`);
    for (const w of v.codegenWarnings) console.warn(`codegen: ${w}`);
    for (const d of v.diagnostics.slice(0, 200)) console.error(`tsc: ${d}`);
    if (v.diagnostics.length > 200) console.error(`tsc: … ${v.diagnostics.length - 200} more`);
    for (const c of v.crashed?.files ?? []) console.error(`TypeScript crashed on ${c.file}: ${c.stack}`);
    const errors = v.diagnostics.length - (v.crashed?.files.length ?? 0);
    const whole = v.crashed ? `; the check is not whole: TypeScript itself crashed, and ${v.crashed.unchecked} file(s) are not checked` : "";
    console.log(`verify: ${v.codegenError ? "codegen failed" : "codegen ok"}, ${errors} type error(s)${errors ? " (typescript-eslint await-thenable finds leftover awaits)" : ""}${whole}`);
    if (v.codegenError || v.diagnostics.length) code = 1;
  }
  return code;
}
