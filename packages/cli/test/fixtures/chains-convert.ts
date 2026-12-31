// Converts each app of the JSON file argv[2] ({ name: { path: text } }) as the CLI does, in a process whose stack is as large as the test
// says (../migrate-chains.test.ts), and prints for each what it reports.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { migrateConvex } from "../../src/migrate/index.ts";

const [, , at] = process.argv;
const apps = JSON.parse(readFileSync(at!, "utf8")) as Record<string, Record<string, string>>;
const out = Object.entries(apps).map(([name, files], i) => {
  const src = join(dirname(at!), String(i), "convex");
  mkdirSync(src, { recursive: true });
  for (const [f, text] of Object.entries(files)) writeFileSync(join(src, f), text);
  const r = migrateConvex({ src, dryRun: true, leaveOut: true });
  return [name, { manual: r.findings.filter((x) => x.severity === "manual").map(({ file, message }) => ({ file, message })), notConverted: r.notConverted.map((x) => x.file), plain: r.outputs["plain.ts"] }];
});
process.stdout.write(JSON.stringify(Object.fromEntries(out)));
