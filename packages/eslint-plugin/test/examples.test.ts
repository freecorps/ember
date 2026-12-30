// The recommended rules over the repo's example apps: real code, no false positives.
import { ESLint } from "eslint";
import tsParser from "@typescript-eslint/parser";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import plugin from "../src/index.ts";

const root = fileURLToPath(new URL("../../../", import.meta.url));

describe("recommended rules on examples/", () => {
  it("report nothing", async () => {
    const eslint = new ESLint({
      cwd: root,
      overrideConfigFile: true,
      overrideConfig: [{ files: ["**/*.ts", "**/*.tsx"], languageOptions: { parser: tsParser, ecmaVersion: 2023, sourceType: "module", parserOptions: { ecmaFeatures: { jsx: true } } } }, plugin.configs.recommended as never],
    });
    const results = await eslint.lintFiles(["examples/*/ember/*.ts", "examples/*/web/src/**/*.{ts,tsx}"]);
    const problems = results.flatMap((r) => r.messages.map((m) => `${r.filePath.slice(root.length)}:${m.line} ${m.ruleId}: ${m.message}`));
    expect(results.length).toBeGreaterThan(10);
    expect(problems).toEqual([]);
  }, 60_000);
});

describe("the README's eslint.config.js", () => {
  it("lints the TypeScript of an app, a page in TSX too, and not what codegen writes", async () => {
    const block = /```js\n([\s\S]*?)```/.exec(readFileSync(new URL("../README.md", import.meta.url), "utf8"))![1]!;
    const config = new Function("ember", "parser", block.replace(/^import .*$/gm, "").replace("export default", "return"))(plugin, tsParser) as never;
    const eslint = new ESLint({ cwd: root, overrideConfigFile: true, overrideConfig: config });
    const rules = async (filePath: string, code: string) => (await eslint.lintText(code, { filePath }))[0]?.messages.map((m) => m.ruleId ?? m.message);
    const query = `import { query } from "./_generated/server";\nexport const list = query({ args: {}, handler: async (ctx: unknown) => ctx });\n`;
    expect(await rules("ember/notes.ts", query)).toEqual(["ember/no-async-query-handler"]);
    expect(await rules("ember/_generated/notes.ts", query)).not.toContain("ember/no-async-query-handler");
    expect(await rules("src/App.tsx", `export const App = (p: { x: 1 }) => <b>{useQuery("notes:list", p)}</b>;\n`)).toEqual(["ember/no-string-function-refs"]);
  });
});
