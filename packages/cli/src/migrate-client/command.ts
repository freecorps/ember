// `ember migrate convex-client` argument handling (the codemod itself is in index.ts).

import { writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { migrateClient } from "./index.ts";

export function migrateClientCommand(argv: string[]): number {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      src: { type: "string", multiple: true },
      convex: { type: "string" },
      ember: { type: "string" },
      "dry-run": { type: "boolean" },
      check: { type: "boolean" },
      force: { type: "boolean" },
      report: { type: "string" },
      json: { type: "string" },
      native: { type: "boolean" },
    },
  });
  if (positionals.length !== 1) throw new Error("usage: ember migrate convex-client [--src dir]... [--convex convex] [--ember ember] [--dry-run] [--check] [--force] [--report file.md] [--json file.json]");
  if (values.native) throw new Error("--native is not there yet: the imports move to the compat package, and Ember's own names work beside it");
  const r = migrateClient({
    ...(values.src ? { src: values.src } : {}),
    ...(values.convex !== undefined ? { convex: values.convex } : {}),
    ...(values.ember !== undefined ? { ember: values.ember } : {}),
    ...(values.force ? { force: true } : {}),
    // `--check` says whether there is anything left to do. It does none of it.
    dryRun: !!(values["dry-run"] || values.check),
  });
  const { report, written, ...rest } = r;
  if (values.json) writeFileSync(values.json, `${JSON.stringify(rest, null, 2)}\n`);
  const manual = r.findings.filter((f) => f.severity === "manual").length;
  if (values.report) {
    writeFileSync(values.report, report);
    for (const m of r.mixed) console.error(`migrate convex-client: ${m.package} is half moved: ${m.stays.join(", ")} still use Convex`);
    console.log(`migrate convex-client: ${r.files.length} files ${r.dryRun ? "to edit" : "edited"}; ${manual} manual and ${r.findings.length - manual} review items → ${values.report}`);
  } else process.stdout.write(report);
  if (!values.check || (!manual && !r.files.length && !r.packages.length)) return 0;
  console.error(`migrate convex-client --check: ${r.files.length} file(s) to edit, ${manual} item(s) need a decision`);
  return 1;
}
