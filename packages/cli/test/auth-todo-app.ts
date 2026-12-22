// The apps of the `todo()` tests (auth-todo.test.ts, auth-todo-worker.test.ts).
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll } from "vitest";
import { loadProject, type Project } from "../src/config.ts";
import { init } from "../src/init.ts";
import { TMP } from "./helpers.ts";

const root = join(TMP, `auth-todo-${process.pid}-${Math.random().toString(36).slice(2, 8)}`);
afterAll(() => rmSync(root, { recursive: true, force: true }));

let n = 0;
/** An app whose auth.config.ts is `text` (after the import of defineAuth and todo). */
export function app(text: string, files: Record<string, string> = {}): Project {
  const dir = join(root, `p${n++}`);
  mkdirSync(dir, { recursive: true });
  init({ dir, project: "chat", auth: true, force: true });
  const project = loadProject(dir);
  for (const [f, t] of Object.entries({ "auth.config.ts": `import { defineAuth, todo } from "@freecorps/ember-auth";\nimport { organization } from "@freecorps/ember-auth/plugins";\n${text}`, ...files })) {
    mkdirSync(join(project.dir, f, ".."), { recursive: true });
    writeFileSync(join(project.dir, f), t);
  }
  return project;
}
const OPTIONS = `{
  emailAndPassword: { enabled: true, disableSignUp: todo("emailAndPassword.disableSignUp (auth.ts:12)") },
  user: { additionalFields: todo("user.additionalFields (auth.ts:15)", "tables") },
  plugins: [organization(), todo("the plugin vault() (auth.ts:20)", "plugin")],
}`;
export const VALUE = `export default defineAuth(${OPTIONS});\n`;
export const FACTORY = `export default defineAuth((env) => {\n  void todo("the options hardening (auth.ts:30)");\n  return ${OPTIONS};\n});\n`;
export const MISSING = ["emailAndPassword.disableSignUp (auth.ts:12)", "user.additionalFields (auth.ts:15)", "the plugin vault() (auth.ts:20)"];
