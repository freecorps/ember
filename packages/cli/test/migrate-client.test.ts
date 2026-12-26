// `ember migrate convex-client` on small invented apps: one test for each form of an import that it moves, and one for
// each thing it leaves to a person.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, test, vi } from "vitest";
import { migrateClientCommand } from "../src/migrate-client/command.ts";
import { type ClientOptions, migrateClient } from "../src/migrate-client/index.ts";

const root = realpathSync(mkdtempSync(join(tmpdir(), "ember-migrate-client-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const COMPAT = "@freecorps/ember-convex-compat";
let n = 0;
type Files = Record<string, string>;
const put = (dir: string, files: Files) => {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
};
/** What every app here has: both functions folders. */
const BACKEND: Files = {
  "package.json": '{\n  "name": "app",\n  "dependencies": {\n    "convex": "^1.52.0",\n    "react": "19"\n  }\n}\n',
  "tsconfig.json": '{ "compilerOptions": { "paths": { "@/*": ["./src/*"], "~/*": ["./*"] } } }',
  "convex/_generated/api.d.ts": "export declare const api: any;",
  "convex/_generated/server.d.ts": "export declare const query: any;",
  "convex/_generated/dataModel.d.ts": "export type Id<T> = string;",
  "convex/lib/format.ts": "export const format = (x: string) => x;",
  "convex/lib/index.ts": "export const all = 1;",
  "convex/files.ts": 'import { mutation } from "./_generated/server";\nexport const makeUrl = mutation({ handler: (ctx) => ctx.storage.generateUploadUrl() });\n',
  "ember/_generated/api.d.ts": "export declare const api: any;",
  "ember/lib/format.ts": "export const format = (x: string) => x;",
  "ember/lib/index.ts": "export const all = 1;",
};
function app(files: Files, git = false): string {
  const dir = join(root, `app${n++}`);
  put(dir, { ...BACKEND, ...files });
  if (git) commit(dir);
  return dir;
}
function commit(dir: string) {
  const run = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: dir, stdio: "ignore" });
  run("init", "-q");
  run("add", "-A");
  run("commit", "-qm", "x", "--no-gpg-sign");
}
const run = (files: Files, options: ClientOptions = {}) => {
  const cwd = app(files);
  const r = migrateClient({ cwd, force: true, ...options });
  return { ...r, cwd, text: (path: string) => readFileSync(join(cwd, path), "utf8"), items: r.findings.map((f) => `${f.file}:${f.line} ${f.severity} ${f.code}`) };
};
/** One file of the client: what it becomes, and its items. */
const one = (source: string, path = "src/a.tsx") => {
  const r = run({ [path]: source });
  return { out: r.text(path), items: r.findings.map((f) => `${f.line} ${f.severity} ${f.code}`), findings: r.findings, r };
};

describe("moves", () => {
  test.each([
    ["convex/react", `${COMPAT}/react`, "useQuery"],
    ["convex/browser", `${COMPAT}/browser`, "ConvexHttpClient"],
    ["convex/server", `${COMPAT}/server`, "getFunctionName"],
    ["convex/values", `${COMPAT}/values`, "ConvexError"],
    ["@convex-dev/react-query", `${COMPAT}/react-query`, "convexQuery"],
    ["@convex-dev/agent/react", "@freecorps/ember-agent/convex/react", "useUIMessages"],
  ])("%s", (from, to, name) => {
    expect(one(`import { ${name} } from "${from}";\n`)).toMatchObject({ out: `import { ${name} } from "${to}";\n`, items: [] });
  });

  test.each([
    ["types", `import type { Watch, ReactMutation as M } from "convex/react";`],
    ["a type among values", `import { useQuery, type Watch } from 'convex/react';`],
    ["another name for it", `import { useQuery as live } from "convex/react"; live;`],
    ["a namespace", `import * as C from "convex/react"; C.useQuery; type W = C.Watch<1>; const a = <C.Authenticated />;`],
    ["for its effect", `import "convex/react";`],
    ["exports", `export { useQuery, type Watch as W } from "convex/react";`],
    ["import()", `const { useQuery } = await import("convex/react");`],
    ["import() and a member", `const q = (await import("convex/react")).useQuery;`],
    ["import().then", `import("convex/react").then(({ useQuery }) => useQuery); import("convex/react").then((m) => m.useAction);`],
    ["a module held whole", `const C = await import("convex/react"); C.useQuery;`],
    ["require()", `const { useQuery } = require("convex/react"); const q = require("convex/react").useQuery;`],
    ["import = require()", `import C = require("convex/react"); C.useQuery;`],
    ["an import type", `type C = import("convex/react").ConvexReactClient; type M = typeof import("convex/react");`],
    ["a template with nothing in it", "const { useQuery } = await import(`convex/react`);"],
    ["mocks", `vi.mock("convex/react", () => ({ useQuery: vi.fn(), useMutation() {} })); jest.mock("convex/react"); vi.unmock("convex/react");`],
    ["a mock over the real one", `vi.mock("convex/react", async (importOriginal) => { const actual = await importOriginal(); return { ...actual, useQuery: vi.fn() }; });`],
    ["a mock over the real one, in place", `vi.mock("convex/react", async () => ({ ...(await vi.importActual("convex/react")), useQuery: vi.fn() }));`],
    ["a mock with the mark of a module", `vi.mock("convex/react", () => ({ __esModule: true, useQuery: vi.fn() }));`],
    ["a mock with functions that return", `vi.mock("convex/react", () => { const useQuery = () => { return 1; }; return { useQuery }; });`],
    ["import() for its effect", `await import("convex/react"); import("convex/react");`],
    ["a mock named by an import()", `vi.mock(import("convex/react"), () => ({ useQuery: vi.fn() }));`],
  ])("%s", (_, source) => {
    expect(one(source)).toMatchObject({ out: source.replace(/convex\/react/g, `${COMPAT}/react`), items: [] });
  });

  test.each([
    ["src/a.ts", "../convex/_generated/api", "../ember/_generated/api"],
    ["src/a.ts", "../convex/_generated/api.js", "../ember/_generated/api.js"],
    ["src/deep/er/a.ts", "../../../convex/_generated/api", "../../../ember/_generated/api"],
    ["a.ts", "./convex/_generated/api", "./ember/_generated/api"],
    ["src/a.ts", "~/convex/_generated/api", "~/ember/_generated/api"],
    ["src/a.ts", "../convex/lib/format", "../ember/lib/format"],
    ["src/a.ts", "../convex/lib/format.ts", "../ember/lib/format.ts"],
    ["src/a.ts", "../convex/lib", "../ember/lib"],
    ["src/a.ts", "../convex/lib/index", "../ember/lib/index"],
  ])("a module of the functions folder, from %s: %s", (path, from, to) => {
    expect(one(`import * as m from "${from}"; m.api;\n`, path)).toMatchObject({ out: `import * as m from "${to}"; m.api;\n`, items: [] });
  });

  test("the types of `dataModel`, a mock of `api`, and an export of the whole of it", () => {
    const source = `import type { Doc, Id, TableNames } from "../convex/_generated/dataModel";\nvi.mock("../convex/_generated/api", () => ({ api: {} }));\nexport { api } from "../convex/_generated/api";\n`;
    expect(one(source)).toMatchObject({ out: source.replaceAll("../convex/", "../ember/"), items: [] });
  });

  test("an alias that only the Convex folder has: a relative path in the same package, and an item for the alias", () => {
    const r = run({ "tsconfig.json": '{\n  "compilerOptions": {\n    "paths": {\n      "@convex/*": ["./convex/*"]\n    }\n  }\n}', "src/a.ts": 'import { api } from "@convex/_generated/api";\nimport { format } from "@convex/lib/format";\n' });
    expect(r.text("src/a.ts")).toBe('import { api } from "../ember/_generated/api";\nimport { format } from "../ember/lib/format";\n');
    expect(r.items).toEqual(["tsconfig.json:4 review alias"]);
  });

  test("an alias for each folder: the other alias", () => {
    const r = run({ "tsconfig.json": '{ "compilerOptions": { "baseUrl": ".", "paths": { "@convex/*": ["convex/*"], "@ember/*": ["ember/*"] } } }', "src/a.ts": 'import { api } from "@convex/_generated/api";\n' });
    expect(r.text("src/a.ts")).toBe('import { api } from "@ember/_generated/api";\n');
  });

  test("the same name leads elsewhere: not that one", () => {
    const paths = '{ "compilerOptions": { "paths": { "@convex/*": ["./convex/*"], "@ember/*": ["./src/other/*"] } } }';
    const r = run({ "tsconfig.json": paths, "src/other/_generated/api.ts": "export const api = 1;", "src/a.ts": 'import { api } from "@convex/_generated/api";\n' });
    expect(r.text("src/a.ts")).toBe('import { api } from "../ember/_generated/api";\n');
  });

  test("an alias from another package: no relative path out of the package", () => {
    const source = 'import { api } from "@convex/_generated/api";\n';
    const r = run({ "web/package.json": '{ "name": "web" }', "web/tsconfig.json": '{ "compilerOptions": { "paths": { "@convex/*": ["../convex/*"] } } }', "web/a.ts": source });
    expect([r.text("web/a.ts"), r.items]).toEqual([source, ["web/tsconfig.json:1 manual alias"]]);
  });

  describe("what leads to the Convex folder and does not carry its name is said once, where it is", () => {
    const web = (config: Files, files: Files) => run({ "web/package.json": '{ "name": "web" }', ...config, ...files });
    const alias: Files = { "web/tsconfig.json": '{\n  "compilerOptions": {\n    "paths": {\n      "*": ["./types/*"],\n      "@/*": ["./src/*"],\n      "@server/*": ["../convex/*"]\n    }\n  }\n}' };

    test("an alias: with how many imports go through it, and the package is half moved until it is changed", () => {
      const files: Files = {
        "web/a.ts": 'import { api } from "@server/_generated/api";\nimport { format } from "@server/lib/format";\nimport { all } from "@server/lib";\n',
        "web/b.ts": 'import type { Id } from "@server/_generated/dataModel";\nimport { useQuery } from "convex/react";\n',
      };
      const r = web(alias, files);
      expect(r.items).toEqual(["web/tsconfig.json:6 manual alias"]);
      expect(r.findings[0]!.message).toBe("the alias `@server/*` leads to the Convex folder. Point it at the same place in `../ember`, here and in the config of the bundler and of the tests if they have it: 4 imports in 2 files go through it, and need no edit");
      expect([r.text("web/a.ts"), r.files]).toEqual([files["web/a.ts"], [{ file: "web/b.ts", imports: 1 }]]);
      expect(r.mixed).toEqual([{ package: "web", stays: ["@server/*"] }]);
      // Changed as it says, nothing is left.
      put(r.cwd, { "web/tsconfig.json": alias["web/tsconfig.json"]!.replace("../convex/*", "../ember/*") });
      const again = migrateClient({ cwd: r.cwd, force: true });
      expect([again.findings, again.files, again.mixed]).toEqual([[], [], []]);
    });

    test("only its types: nothing of Convex's runs", () => {
      const r = web(alias, { "web/b.ts": 'import type { Id } from "@server/_generated/dataModel";\nimport { useQuery } from "convex/react";\n' });
      expect([r.items, r.mixed]).toEqual([["web/tsconfig.json:6 manual alias"], []]);
    });

    test("the rest of the file is read as if the imports had moved", () => {
      const r = web(alias, {
        "web/a.ts": 'import { api, components } from "@server/_generated/api";\nimport type { DataModel } from "@server/_generated/dataModel";\nimport * as all from "@server/_generated/api"; use(all);\nawait convex.mutation(api.files.makeUrl);\nif (e.name === "ConvexError") show();\n',
        "web/b.ts": 'import { makeUrl } from "@server/files";\n',
        "web/c.ts": 'vi.mock("@server/_generated/api", () => ({ api: {}, components: {} }));\n',
      });
      expect(r.items).toEqual(["web/a.ts:1 manual name", "web/a.ts:2 manual name", "web/a.ts:3 review whole-module", "web/a.ts:4 manual upload", "web/a.ts:5 manual error-text", "web/b.ts:1 manual unresolved", "web/tsconfig.json:6 manual alias"]);
      expect(r.findings[0]!.message).toBe("`components` of `@server/_generated/api` is not in `ember/_generated/api`: the import fails until it is replaced (Ember has it in `_generated/server`)");
      expect(r.findings.at(-1)!.message).toContain("4 imports in 2 files");
    });

    test("the config that says it: one it extends, one it references, over a `baseUrl`; each once", () => {
      const source = 'import { api } from "@server/_generated/api";\n';
      const base = '{\n"compilerOptions": { "baseUrl": "..", "paths": {\n"@server/*": ["convex/*"] } } }';
      const r = web(
        { "web/tsconfig.json": '{ "files": [], "references": [{ "path": "./tsconfig.app.json" }] }', "web/tsconfig.app.json": '{ "extends": "./tsconfig.base.json" }', "web/tsconfig.base.json": base, "app/package.json": '{ "name": "app2" }', "app/tsconfig.json": '{ "compilerOptions": { "paths": { "@server/_generated/api": ["../convex/_generated/api"], "@server/*": ["./nowhere/*"] } } }' },
        { "web/a.ts": source, "app/a.ts": source },
      );
      expect(r.items.sort()).toEqual(["app/tsconfig.json:1 manual alias", "web/tsconfig.base.json:3 manual alias"]);
      expect(r.findings.map((f) => f.message).join()).toContain("`@server/_generated/api` leads");
    });

    test.each([
      ["exports", '{\n  "name": "@acme/db",\n  "exports": { "./*": "./convex/_generated/*.d.ts" }\n}', "@acme/db/api", 3],
      ["main", '{\n  "name": "@acme/db",\n  "main": "./convex/_generated/api"\n}', "@acme/db", 3],
    ])("a package, by its `%s`, and not an alias that takes any name and leads elsewhere", (_, json, specifier, line) => {
      const cwd = app({ "package.json": json, "web/package.json": '{ "name": "web" }', "web/tsconfig.json": '{ "compilerOptions": { "paths": { "*": ["./types/*"] } } }', "web/a.ts": `import { api, components } from "${specifier}";\n`, "web/b.ts": `import { api } from "${specifier}";\n` });
      mkdirSync(join(cwd, "web/node_modules/@acme"), { recursive: true });
      symlinkSync(cwd, join(cwd, "web/node_modules/@acme/db"));
      const r = migrateClient({ cwd, dryRun: true });
      expect(r.findings.map((f) => `${f.file}:${f.line} ${f.severity} ${f.code}`)).toEqual(["web/a.ts:1 manual name", `package.json:${line} manual alias`]);
      expect(r.findings[1]!.message).toBe("`@acme/db` leads to the Convex folder. Make it lead to the same modules in `ember`: 2 imports in 2 files go through it, and need no edit");
    });

    test("the package's own `imports` reach no other package: a relative path", () => {
      const r = run({ "package.json": '{ "name": "app", "imports": { "#db/*": "./convex/_generated/*.d.ts" } }', "src/a.ts": 'import { api } from "#db/api";\n' });
      expect([r.text("src/a.ts"), r.items]).toEqual(['import { api } from "../ember/_generated/api";\n', []]);
    });
  });

  test("the paths of a config that `tsconfig.json` references, and of one it extends", () => {
    const files = { "tsconfig.json": '{ "files": [], "references": [{ "path": "./tsconfig.app.json" }] }', "tsconfig.app.json": '{ "extends": "./tsconfig.base.json" }', "tsconfig.base.json": '{ // aliases\n "compilerOptions": { "paths": { "#/*": ["./*"] } } }' };
    expect(run({ ...files, "src/a.ts": 'import { api } from "#/convex/_generated/api";\n' }).text("src/a.ts")).toBe('import { api } from "#/ember/_generated/api";\n');
  });

  test("`baseUrl`: `convex/react` may be the app's own file, and `convex/_generated/api` is one", () => {
    const r = run({ "tsconfig.json": '{ "compilerOptions": { "baseUrl": "." } }', "convex/react.ts": "export const mine = 1;", "ember/react.ts": "export const mine = 1;", "src/a.ts": 'import { mine } from "convex/react";\nimport { api } from "convex/_generated/api";\n' });
    expect(r.text("src/a.ts")).toBe('import { mine } from "ember/react";\nimport { api } from "ember/_generated/api";\n');
  });

  test("a folder of the app's own called `convex`, by an alias, is no package of Convex's", () => {
    const source = 'import { mine } from "convex/react";\n';
    const r = run({ "tsconfig.json": '{ "compilerOptions": { "paths": { "convex/*": ["./src/cx/*"] } } }', "src/cx/react.ts": "export const mine = 1;", "src/a.ts": source });
    expect([r.text("src/a.ts"), r.items]).toEqual([source, []]);
  });

  test("only the names of modules change, whatever else is in the file", () => {
    const source = `// import { useQuery } from "convex/react";\r\nimport {useQuery} from 'convex/react' // é\r\nconst s = "convex/react", o = { from: "convex/react" };\r\n`;
    expect(one(source).out).toBe(source.replace("from 'convex/react' //", `from '${COMPAT}/react' //`));
  });

  test("both folders are one (`migrate convex --in-place`): only the packages move", () => {
    const r = run({ "tsconfig.json": '{ "compilerOptions": { "paths": { "@convex/*": ["./convex/*"] } } }', "src/a.ts": 'import { api } from "../convex/_generated/api";\nimport { useQuery } from "convex/react";\n' }, { ember: "convex" });
    expect(r.items).toEqual([]);
    expect(r.text("src/a.ts")).toBe(`import { api } from "../convex/_generated/api";\nimport { useQuery } from "${COMPAT}/react";\n`);
  });

  test("the Convex folder is gone already", () => {
    const cwd = app({ "src/a.ts": 'import { api } from "../convex/_generated/api";\nimport { format } from "../convex/lib/format";\n' });
    rmSync(join(cwd, "convex"), { recursive: true });
    expect(migrateClient({ cwd, force: true }).findings).toEqual([]);
    expect(readFileSync(join(cwd, "src/a.ts"), "utf8")).toBe('import { api } from "../ember/_generated/api";\nimport { format } from "../ember/lib/format";\n');
  });

  test("a second run changes nothing", () => {
    const r = run({ "src/a.tsx": 'import { useQuery } from "convex/react";\nimport { api } from "../convex/_generated/api";\nconst c = new ConvexReactClient(import.meta.env.VITE_CONVEX_URL);\n' });
    const again = migrateClient({ cwd: r.cwd });
    expect([again.files, again.packages, again.written, again.findings]).toEqual([[], [], [], r.findings]);
  });
});

describe("leaves to a person", () => {
  test.each([
    ["a name that Ember does not have: the import moves, and fails until it is replaced", `import { useQuery, usePaginatedQuery_experimental } from "convex/react";`, "1 manual name", true],
    ["one of a namespace", `import * as C from "convex/browser"; new C.ConvexClient("x");`, "1 manual name", true],
    ["a default import", `import convex from "convex/react";`, "1 manual name", true],
    ["a namespace that goes somewhere as a whole", `import * as C from "convex/react"; use(C);`, "1 review whole-module", true],
    ["`export *`", `export * from "convex/react";`, "1 review whole-module", true],
    ["import() that goes somewhere as a whole", `const p = import("convex/react");`, "1 review whole-module", true],
    ["import() with the rest of it", `const { useQuery, ...rest } = await import("convex/react");`, "1 review whole-module", true],
    ["a mock that gives one thing or another", `vi.mock("convex/react", () => { if (on) return { useQuery: 1 }; return { useSubscription: 1 }; });`, "1 manual mock", false],
    ["a mock that gives a name Ember does not have", `vi.mock("convex/react", () => ({ useSubscription: 1 }));`, "1 manual mock", false],
    ["a mock that cannot be read", `vi.mock("convex/react", () => fakes);`, "1 manual mock", false],
    ["a mock with something spread into it", `vi.mock("convex/react", () => ({ ...fakes, useQuery: 1 }));`, "1 manual mock", false],
    ["types declared into the module", `declare module "convex/react" { interface X {} }`, "1 manual declare", false],
    ["a reference to its types", `/// <reference types="convex/react" />`, "1 manual module", false],
    ["convex/nextjs", `import { fetchQuery } from "convex/nextjs";`, "1 manual module", false],
    ["convex/react-clerk", `import { ConvexProviderWithClerk } from "convex/react-clerk";`, "1 manual module", false],
    ["convex/react-auth0", `import { ConvexProviderWithAuth0 } from "convex/react-auth0";`, "1 manual module", false],
    ["convex-helpers", `import { useQuery } from "convex-helpers/react/cache";`, "1 manual module", false],
    ["Better Auth's part for Next.js", `import { convexBetterAuthNextJs } from "@convex-dev/better-auth/nextjs";`, "1 manual module", false],
    ["its plugin for another domain", `import { crossDomainClient } from "@convex-dev/better-auth/client/plugins";`, "1 manual name", true],
    ["its TanStack Start part, in an app that keeps no token out of the caches", `import { convexBetterAuthReactStart } from "@convex-dev/better-auth/react-start";`, "1 manual start", true],
    ["another component", `import { useThing } from "@convex-dev/thing/react";`, "1 manual module", false],
    ["a name put together at run time", "const m = await import(`convex/${name}`);", "1 manual computed", false],
    ["an address", `const url = "https://happy-animal-123.convex.cloud";`, "1 manual address", false],
    ["an address in a template", "fetch(`https://${name}.convex.site/hook`);", "1 manual address", false],
    ["an address in a pattern", String.raw`const own = /\.convex\.cloud$/;`, "1 manual address", false],
    ["an environment variable", `const url = import.meta.env.VITE_CONVEX_URL;`, "1 review env", false],
    ["an environment variable taken apart", `const { VITE_CONVEX_URL: url } = import.meta.env;`, "1 review env", false],
    ["an address from the server's data", `const url = data.ENV.CONVEX_URL;`, "1 review env", false],
    ["another setting of Convex's", `const key = process.env.CONVEX_DEPLOY_KEY;`, "1 review env", false],
    ["an id by its pattern", `const noteId = z.string().regex(/^[a-z0-9]{32}$/);`, "1 review id-pattern", false],
    ["an id by its length", `if (params.noteId.length !== 32) notFound();`, "1 review id-pattern", false],
    ["an id by a pattern that takes too long to try", String.raw`const isValidId = (s) => /^\w+([\.-]?\w+)*@\w+([\.-]?\w+)*(\.\w{2,3})+$/.test(s);`, "1 review id-pattern", false],
    ["an error by its name", `if (e.name === "ConvexError") show(e.data);`, "1 manual error-text", false],
    ["an error by its text", `const m = e.message.replace(/^\\[CONVEX .*\\] /, "");`, "1 manual error-text", false],
    ["an upload", `const url = await convex.mutation(api.files.makeUrl);`, "1 manual upload", false],
    ["`_generated/server`, in a client", `import "convex/react"; import { query } from "../convex/_generated/server";`, "1 manual backend", true],
    ["a name that `api` does not have", `import { components } from "../convex/_generated/api";`, "1 manual name", true],
    ["a file that is in no Ember folder", `import { makeUrl } from "../convex/files";`, "1 manual unresolved", false],
    ["an alias that nothing here knows", `import { api } from "@acme/backend/_generated/api";`, "1 manual unresolved", false],
  ])("%s", (_, source, item, moves) => {
    const x = one(source);
    expect(x.items).toEqual([item]);
    expect(x.out !== source).toBe(moves);
  });

  test("the address given to a client", () => {
    const x = one(`import { ConvexReactClient } from "convex/react";\nnew ConvexReactClient(url);\nnew ConvexReactClient("http://127.0.0.1:3210");\nnew ConvexReactClient(process.env.NEXT_PUBLIC_CONVEX_URL!);\n`);
    expect(x.items).toEqual(["2 review address", "3 review address", "4 review env"]);
    // By a name of the app's own: nothing else says it.
    expect(one(`import { ConvexReactClient } from "convex/react";\nnew ConvexReactClient(CONVEX_URL);\n`).items).toEqual(["2 review address"]);
  });

  test("a pattern of something else than an id is not tried on one: it could take minutes", () => {
    const email = String.raw`/^\w+([\.-]?\w+)*@\w+([\.-]?\w+)*(\.\w{2,3})+$/`;
    const from = performance.now();
    expect(one(`const EMAIL = ${email};\nexport const emailSchema = z.string().regex(${email});\nexport const ok = (s) => EMAIL.test(s);`).items).toEqual([]);
    expect(performance.now() - from).toBeLessThan(10_000);
  });

  test("a constant with Convex in its name is no setting", () => {
    expect(one("if (state === State.SETTING_UP_CONVEX_PROJECT) show();").items).toEqual([]);
    const { findings } = one("const id = process.env.CONVEX_CLIENT_ID;");
    expect(findings[0]!.message).toBe("`CONVEX_CLIENT_ID` is a setting of Convex's: see what reads it");
  });

  test("backend code outside the functions folder: the file stays whole", () => {
    const source = `import { v } from "convex/values";\nimport { defineTable } from "convex/server";\n`;
    expect(one(source)).toMatchObject({ out: source, items: ["2 review backend"] });
  });

  test("another functions folder: its files are not read, and an import of it is an item", () => {
    const r = run({ "other/convex/_generated/server.js": "", "other/convex/_generated/api.d.ts": "export declare const api: any;", "other/convex/a.ts": 'import { v } from "convex/values";', "src/a.ts": 'import { api } from "../other/convex/_generated/api";' });
    expect([r.foreign, r.items, r.files]).toEqual([["other/convex"], ["src/a.ts:1 manual other-app"], []]);
  });

  const other = { "other/package.json": '{ "name": "other", "dependencies": { "convex": "1" } }', "other/tsconfig.json": '{ "compilerOptions": { "paths": { "@c/*": ["./convex/*"] } } }', "other/vite.config.ts": 'export default { include: ["convex/react"] };', "other/A.vue": 'import { x } from "convex/react";' };
  const hooks = 'import { useQuery } from "convex/react";\n';
  test.each([
    ["with its `_generated`", { "other/convex/_generated/server.js": "", "other/convex/_generated/api.d.ts": "export declare const api: any;" }],
    ["whose `_generated` is in no commit", { "other/convex/a.ts": 'import { v } from "convex/values";', "other/convex/lib/b.ts": 'import { query } from "../_generated/server";' }],
  ])("another app of the repository, %s: left whole, and said once", (_, functions) => {
    const r = run({ ...other, ...functions, "other/src/a.ts": hooks, "other/src/b.ts": 'import { api } from "../convex/_generated/api";', "src/a.ts": hooks });
    expect([r.foreign, r.items, r.files, r.mixed]).toEqual([["other/convex"], ["other/package.json:1 review other-app"], [{ file: "src/a.ts", imports: 1 }], []]);
    expect(r.packages.map((p) => p.file)).toEqual(["package.json"]);
  });

  test("a text that shows an import of `_generated/server` makes no functions folder", () => {
    const r = run({ "other/package.json": '{ "name": "other", "dependencies": { "convex": "1" } }', "other/src/prompt.ts": 'export const prompt = `\nimport { query } from "./_generated/server";\n`;', "other/src/a.ts": hooks });
    expect([r.foreign, r.items, r.files.map((f) => f.file)]).toEqual([[], [], ["other/src/a.ts"]]);
  });

  test("a package with functions of its own that uses ours too is a client of ours", () => {
    const r = run({ "other/package.json": '{ "name": "other", "dependencies": { "convex": "1" } }', "other/convex/_generated/server.js": "", "other/src/a.ts": hooks, "other/src/b.ts": 'import { api } from "../../convex/_generated/api";' });
    expect([r.items, r.files.map((f) => f.file)]).toEqual([[], ["other/src/a.ts", "other/src/b.ts"]]);
  });

  test("a config: what leads to the functions folder or names a package of Convex's, and nothing that is only called so", () => {
    const of = (body: string, file = "vitest.config.ts", more: Files = {}) => {
      const r = run({ [file]: `import { resolve } from "node:path";\nexport default { ${body} };\n`, "tests/convex/setup.ts": "export {};\n", ...more });
      return r.findings.filter((f) => f.file === file).map((f) => /^`([^`]*)`/.exec(f.message)?.[1]);
    };
    for (const own of [
      'test: { name: "convex" }',
      'test: { projects: [{ test: { name: { label: "convex", color: "red" } } }] }',
      'test: { include: ["tests/convex/**/*.test.ts", "./tests/convex", "**/tests/convex/**", "**/*.test.ts", "!tests/convex/setup.ts", "*/x.ts"] }',
      'test: { setupFiles: ["tests/convex/setup.ts", resolve(__dirname, "tests/convex/setup.ts"), resolve("tests", "convex")] }',
      'title: "how convex/ works", other: ["src/convex.ts", "convexity", "@convex/x", "src/convex/a.ts"]',
    ]) expect(of(own), own).toEqual([]);
    expect(of('test: { include: ["convex/**/*.test.ts"] }', "tests/vitest.config.ts", { "tests/convex/a.ts": "" })).toEqual([]);
    for (const [body, ...texts] of [
      ['test: { include: ["convex/**/*.test.ts"] }', "convex/**/*.test.ts"],
      ['test: { include: ["./convex/a.test.ts"] }', "./convex/a.test.ts"],
      ['test: { exclude: ["!**/convex/**"] }', "!**/convex/**"],
      ['test: { include: ["{src,convex}/**/*.ts"] }', "{src,convex}/**/*.ts"],
      ['test: { dir: resolve(__dirname, "convex/lib") }', 'resolve(__dirname, "convex/lib")'],
      ['test: { setupFiles: ["~/convex/lib/format"] }', "~/convex/lib/format"],
      ['optimizeDeps: { include: ["convex/react"] }', "convex/react"],
      ['optimizeDeps: { include: ["convex"] }', "convex"],
      ['ssr: { noExternal: ["@convex-dev/agent"] }', "@convex-dev/agent"],
      ['alias: { "convex/react": "./src/fake.ts" }', "convex/react"],
      ['x: resolve(root, "convex")', "convex"],
    ] as const) expect(of(body), body).toEqual(texts);
    // A config of another folder names it from there, and from the root of the project.
    expect(of('test: { include: ["../convex/**", "convex/**"] }', "app/vitest.config.ts")).toEqual(["../convex/**"]);
    expect(of('test: { include: ["convex/**"] }', "app/vitest.config.ts")).toEqual(["convex/**"]);
    // The folder may have another name, and then `convex/` is nothing.
    expect(of('test: { include: ["convex/**"], exclude: ["backend/**"] }', "vitest.config.ts", { "convex.json": '{ "functions": "backend/" }', "backend/_generated/api.d.ts": "" })).toEqual(["backend/**"]);
  });

  test("a config whose module resolution knows no `exports`: once, and not where nothing moves", () => {
    const old = '{ "extends": "./base.json" }';
    const files = { "tsconfig.json": old, "base.json": '{ "compilerOptions": { "moduleResolution": "node" } }', "src/a.ts": hooks, "src/b.ts": hooks };
    expect(run(files).items).toEqual(["tsconfig.json:1 manual config"]);
    expect(run({ ...files, "src/a.ts": "export {};", "src/b.ts": 'import { api } from "../convex/_generated/api";' }).items).toEqual([]);
    expect(run({ ...files, "base.json": '{ "compilerOptions": { "moduleResolution": "Bundler" } }' }).items).toEqual([]);
    // (Vite's: the root has none of its own, the app's says bundler.)
    expect(run({ ...files, "tsconfig.json": '{ "files": [], "references": [{ "path": "./app.json" }] }', "app.json": '{ "compilerOptions": { "moduleResolution": "bundler" } }' }).items).toEqual([]);
    expect(run({ ...files, "tsconfig.json": '{ "files": [], "references": [{ "path": "./app.json" }, { "path": "./base.json" }] }', "app.json": '{ "compilerOptions": { "moduleResolution": "bundler" } }' }).items).toEqual([]);
  });

  describe("the tests of the functions", () => {
    const uses = 'import { api, components } from "../../convex/_generated/api";\nimport type { DataModel } from "../../convex/_generated/dataModel";\nimport { ConvexError } from "convex/values";\n';

    test("converted as those in the functions folder are, and so are the helpers that only they use", () => {
      const files: Files = {
        "tests/convex/a.test.ts": `import { convexTest } from "convex-test";\n${uses}const modules = import.meta.glob("../../convex/**/*.ts");\nawait t.mutation(api.files.makeUrl);\nconst site = "https://a.convex.site";\nvoid [components, ConvexError];\nexport type M = DataModel;\n`,
        // By a module over it, and by one of the functions folder.
        "tests/convex/setup.ts": 'import { convexTest } from "convex-test";\nexport const setup = () => convexTest();\n',
        "tests/convex/b.test.ts": 'import { setup } from "./setup";\nimport { format } from "../../convex/lib/format";\nsetup(format);\n',
        "convex/test.setup.ts": 'import { convexTest } from "convex-test";\nexport const t = convexTest();\n',
        "ember/test.setup.ts": 'export const t = 1;\n',
        "convex/test.more.ts": 'export { t } from "./test.setup";\n',
        "ember/test.more.ts": 'export { t } from "./test.setup";\n',
        "tests/convex/c.test.ts": 'import { t } from "../../convex/test.more";\nvi.mock("../../convex/lib/format");\nconst all = await import("../../convex/lib");\nvoid [t, all];\n',
        // Helpers.
        "tests/convex/lib/seed.ts": 'import { plain } from "./plain";\nimport type { DataModel } from "../../../convex/_generated/dataModel";\nexport const seed = (x: DataModel) => plain;\n',
        "tests/convex/lib/plain.ts": "export const plain = 1;\n",
        "tests/convex/d.test.ts": 'import { convexTest } from "convex-test";\nimport { seed } from "./lib/seed";\nseed(convexTest);\n',
      };
      const r = run(files);
      expect(r.items).toEqual(["tests/convex/a.test.ts:1 review convex-test", "tests/convex/d.test.ts:1 review convex-test", "tests/convex/setup.ts:1 review convex-test"]);
      expect(r.files.map((f) => f.file)).toEqual(["a.test.ts", "b.test.ts", "c.test.ts", "d.test.ts", "lib/seed.ts", "setup.ts"].map((f) => `tests/convex/${f}`));
      expect([r.packages, r.mixed]).toEqual([[{ file: "package.json", added: ["@freecorps/ember-server", "@freecorps/ember-testing"] }], []]);
      expect(r.text("tests/convex/a.test.ts")).toBe(
        'import { convexTest } from "@freecorps/ember-testing/convex-test";\nimport { api } from "../../ember/_generated/api";\nimport { components } from "../../ember/_generated/server";\nimport type { DataModel } from "../../ember/_generated/server";\nimport { AppError as ConvexError } from "@freecorps/ember-server";\nconst modules = import.meta.glob("../../ember/**/*.ts");\nawait t.mutation(api.files.makeUrl);\nconst site = "https://a.convex.site";\nvoid [components, ConvexError];\nexport type M = DataModel;\n',
      );
      expect(r.text("tests/convex/b.test.ts")).toBe('import { setup } from "./setup";\nimport { format } from "../../ember/lib/format";\nsetup(format);\n');
      expect(r.text("tests/convex/c.test.ts")).toBe('import { t } from "../../ember/test.more";\nvi.mock("../../ember/lib/format");\nconst all = await import("../../ember/lib");\nvoid [t, all];\n');
      expect(r.text("tests/convex/lib/seed.ts")).toContain('import type { DataModel } from "../../../ember/_generated/server";');
    });

    test("their globs: of the functions folder, of more than it, of something else", () => {
      const glob = (pattern: string) => `export const m = import.meta.glob(${pattern});\n`;
      const patterns = ['"../convex/**/*.ts"', "['../convex/**/*.ts', '!../convex/**/*.test.ts']", '"/convex/**/*.ts"', '"./../convex/lib/*.ts"', '"./data/*.json"', '"../**/*.ts"', '"@/../convex/*.ts"'];
      const r = run({ "tests/a.test.ts": `import "convex-test";\n${patterns.map(glob).join("")}` });
      const now = ['"../ember/**/*.ts"', "['../ember/**/*.ts', '!../ember/**/*.test.ts']", '"/ember/**/*.ts"', '"../ember/lib/*.ts"', ...patterns.slice(4)];
      expect(r.text("tests/a.test.ts")).toBe(`import "@freecorps/ember-testing/convex-test";\n${now.map(glob).join("")}`);
      expect(r.items).toEqual(["tests/a.test.ts:1 review convex-test", "tests/a.test.ts:7 manual glob", "tests/a.test.ts:8 manual glob"]);
    });

    test("Better Auth's component is installed by `register`, also when the Convex folder is gone, and `components` has its type", () => {
      const test = 'import { convexTest } from "convex-test";\nimport { components } from "../convex/_generated/api";\nimport authSchema from "../convex/betterAuth/schema";\nconst t = convexTest();\nt.registerComponent("betterAuth", authSchema, import.meta.glob("../convex/betterAuth/**/*.ts"));\nt.run((ctx) => ctx.runMutation(components.betterAuth.adapter.create, {}));\n';
      const cwd = app({
        "tests/a.test.ts": test,
        "ember/auth.config.ts": "export default {};\n",
        "convex/betterAuth/convex.config.ts": 'import { defineComponent } from "convex/server";\nexport default defineComponent("betterAuth");\n',
        "convex/betterAuth/adapter.ts": 'import { createApi } from "@convex-dev/better-auth";\n',
        "convex/betterAuth/schema.ts": "export default {};\n",
      });
      const now = 'import { convexTest } from "@freecorps/ember-testing/convex-test";\nimport { components } from "../ember/test.components";\nimport { register as registerAuth } from "@freecorps/ember-auth/test";\nconst t = convexTest();\nregisterAuth(t);\nt.run((ctx) => ctx.runMutation(components.betterAuth.adapter.create, {}));\n';
      for (const gone of [false, true]) {
        if (gone) {
          rmSync(join(cwd, "convex"), { recursive: true });
          rmSync(join(cwd, "ember/test.components.ts"));
          writeFileSync(join(cwd, "tests/a.test.ts"), test);
        }
        const r = migrateClient({ cwd, force: true });
        expect(r.findings.filter((f) => f.severity === "manual")).toEqual([]);
        expect(readFileSync(join(cwd, "tests/a.test.ts"), "utf8")).toBe(now);
        expect(readFileSync(join(cwd, "ember/test.components.ts"), "utf8")).toContain("{ betterAuth: BetterAuthTestApi<any> }");
      }
    });

    describe("an alias that only the config of the tests, or of the bundler, has", () => {
      const NODE = 'import { join, resolve } from "node:path";\nimport { fileURLToPath } from "node:url";\n';
      const source = 'import { convexTest } from "convex-test";\nimport { api } from "@functions/_generated/api";\nimport { format } from "@functions/lib/format";\nvi.mock("@functions/lib");\n';
      const now = 'import { convexTest } from "@freecorps/ember-testing/convex-test";\nimport { api } from "../ember/_generated/api";\nimport { format } from "../ember/lib/format";\nvi.mock("../ember/lib");\n';
      const convert = (config: string, file = "vitest.config.ts", more: Files = {}) => {
        const r = run({ "tests/a.test.ts": source, [file]: NODE + config, ...more });
        return { out: r.text("tests/a.test.ts"), items: r.items.filter((i) => i.startsWith("tests/a.")) };
      };
      const known = (config: string, file?: string, more?: Files) => expect(convert(config, file, more), config).toEqual({ out: now, items: ["tests/a.test.ts:1 review convex-test"] });
      const alias = (value: string) => `export default { resolve: { alias: { "@functions": ${value} } } };\n`;

      test("in each form that is read", () => {
        for (const value of [
          'fileURLToPath(new URL("./convex", import.meta.url))',
          'fileURLToPath(new URL("./convex/", import.meta.url))',
          'new URL("./convex", import.meta.url).pathname',
          'resolve(__dirname, "convex")',
          'resolve(__dirname, "./convex")',
          'join(import.meta.dirname, "convex")',
          'resolve("convex")',
          "`${__dirname}/convex`",
          '__dirname + "/convex"',
        ]) known(alias(value));
        known('const root = fileURLToPath(new URL(".", import.meta.url));\nconst at = (path: string) => join(root, path);\nexport default { resolve: { alias: { "@functions": at("convex") } } };\n');
        known('function at(path: string) { return resolve(__dirname, path); }\nconst alias = { "@functions": at("convex") };\nexport default { test: { alias } };\n');
        known('const shared = { "@functions": resolve(__dirname, "convex") };\nexport default { test: { projects: [{ resolve: { alias: { ...shared, x: "y" } } }] } };\n');
        known('export default { resolve: { alias: [{ find: /^x$/, replacement: "y" }, { find: "@functions", replacement: resolve(__dirname, "convex") }] } };\n');
        known('export default { resolve: { alias: { "@functions/": resolve(__dirname, "convex") + "/" } } };\n');
        known(alias('resolve(__dirname, "convex")'), "vite.config.mts");
        known(alias('resolve(__dirname, "../convex")'), "tests/vitest.config.ts");
      });

      test("Vitest's own comes before Vite's, the nearest first, and a tsconfig before both", () => {
        known(alias('resolve(__dirname, "convex")'), "vitest.config.ts", { "vite.config.ts": NODE + alias('resolve(__dirname, "convex/lib")') });
        known(alias('resolve(__dirname, "../convex")'), "tests/vitest.config.ts", { "vitest.config.ts": NODE + alias('resolve(__dirname, "convex/lib")') });
        known(alias('resolve(__dirname, "convex/lib")'), "vitest.config.ts", { "tsconfig.json": '{ "compilerOptions": { "paths": { "@functions/*": ["./convex/*"] } } }' });
      });

      test("one that is not read: what it leads to of `_generated` has an item, also in a test of the functions", () => {
        for (const value of ["process.env.BACKEND", 'where("convex")', '"./convex"', 'resolve(root, "convex")'])
          expect(convert(alias(value)), value).toEqual({ out: source.replace('"convex-test"', '"@freecorps/ember-testing/convex-test"'), items: ["tests/a.test.ts:1 review convex-test", "tests/a.test.ts:2 manual unresolved"] });
      });

      test("it leads to Ember's folder then, in each form, and a second run has nothing to do", () => {
        for (const [value, now] of [
          ['fileURLToPath(new URL("./convex", import.meta.url))', 'fileURLToPath(new URL("./ember", import.meta.url))'],
          ["fileURLToPath(new URL('./convex/', import.meta.url))", "fileURLToPath(new URL('./ember/', import.meta.url))"],
          ['resolve(__dirname, "convex")', 'resolve(__dirname, "ember")'],
          ['resolve(__dirname, "convex/lib")', 'resolve(__dirname, "ember/lib")'],
          ['__dirname + "/convex"', '__dirname + "/ember"'],
        ] as const) {
          const config = `${NODE}const at = (p: string) => resolve(__dirname, p);\nexport default { resolve: { alias: { "@functions": ${value}, "@own": at("src") } } };\n`;
          const r = run({ "tests/a.test.ts": 'import "convex-test";\n', "vitest.config.ts": config });
          expect([r.text("vitest.config.ts"), r.items], value).toEqual([config.replace(value, now), ["tests/a.test.ts:1 review convex-test"]]);
          expect(migrateClient({ cwd: r.cwd, force: true })).toMatchObject({ files: [], findings: [] });
        }
        // The text is an argument of a function, the config of another folder, and Ember's folder has another name.
        const config = `${NODE}const at = (p: string) => resolve(__dirname, p);\nexport default { resolve: { alias: [{ find: "@functions", replacement: at("../convex") }] } };\n`;
        const r = run({ "tests/vite.config.ts": config, "ember.json": '{ "functionsDir": "server/ember" }', "server/ember/_generated/api.d.ts": "" });
        expect([r.text("tests/vite.config.ts"), r.items]).toEqual([config.replace("../convex", "../server/ember"), []]);
      });

      test("not while an import by it needs the old folder, which the item names, nor when its text is not there", () => {
        const config = `${NODE}export default { resolve: { alias: { "@functions": resolve(__dirname, "convex") } } };\n`;
        for (const [path, text] of [["src/a.ts", 'import { gone } from "@functions/gone";\n'], ["src/A.vue", '<script setup>\nimport { gone } from "@functions/gone";\n</script>']] as const) {
          const r = run({ [path]: text, "convex/gone.ts": "export const gone = 1;\n", "vite.config.ts": config });
          expect(r.text("vite.config.ts")).toBe(config);
          expect(r.findings.filter((f) => f.file === "vite.config.ts")).toEqual([expect.objectContaining({ line: 3, severity: "manual", message: `the alias \`@functions\` leads to the Convex folder, and an import by it still needs that folder: \`@functions/gone\` (${path}:${path.endsWith("vue") ? 2 : 1}) is not in \`ember\`. Port it, then point the alias at \`ember\`` })]);
        }
        const shared = `${NODE}const functions = resolve(__dirname, "convex");\nexport default { resolve: { alias: { "@functions": functions } } };\n`;
        const r = run({ "vite.config.ts": shared });
        expect([r.text("vite.config.ts"), r.items]).toEqual([shared, ["vite.config.ts:3 manual config", "vite.config.ts:4 manual config"]]);
        expect(r.findings[1]!.message).toBe("the alias `@functions` leads to the Convex folder: point it at `ember`, or remove it");
      });

      test("a helper that a test knows by it makes a test of the functions of that one too", () => {
        const r = run({
          "vitest.config.ts": `${NODE}export default { resolve: { alias: { "@helpers": resolve(__dirname, "tests/helpers") } } };\n`,
          "tests/helpers/app.ts": 'import { convexTest } from "convex-test";\nexport const open = () => convexTest();\n',
          "tests/a.test.ts": 'import { ConvexError } from "convex/values";\nimport { open } from "@helpers/app";\nvoid [open, ConvexError];\n',
        });
        expect(r.text("tests/a.test.ts")).toBe('import { AppError as ConvexError } from "@freecorps/ember-server";\nimport { open } from "@helpers/app";\nvoid [open, ConvexError];\n');
        expect(r.packages).toEqual([{ file: "package.json", added: ["@freecorps/ember-server", "@freecorps/ember-testing"] }]);
      });

      test("a stand-in of the tests for a package of Convex's is not the package: the client moves", () => {
        const r = run({ "src/a.tsx": 'import { useQuery } from "convex/react";\n', "tests/fake.ts": "export const useQuery = 1;\n", "vitest.config.ts": `${NODE}export default { test: { alias: { "convex/react": resolve(__dirname, "tests/fake.ts") } } };\n` });
        expect(r.text("src/a.tsx")).toBe(`import { useQuery } from "${COMPAT}/react";\n`);
      });
    });

    test("a name that the converted module does not export", () => {
      const r = run({ "tests/a.test.ts": 'import "convex-test";\nimport { format, gone } from "../convex/lib/format";\nimport x from "../convex/away";\n', "convex/away.ts": "export default 1;\n" });
      expect(r.items).toEqual(["tests/a.test.ts:1 review convex-test", "tests/a.test.ts:2 manual test-import", "tests/a.test.ts:3 manual unresolved"]);
    });

    test("a file that the app uses too is the app's, and so is one with hooks, or away from the tests", () => {
      const values = 'import { ConvexError } from "convex/values";\n';
      const r = run({
        "src/a.test.ts": 'import { convexTest } from "convex-test";\nimport "./shared";\nimport "./Board";\nimport "../lib/away";\n',
        "src/shared.ts": `import "./deep";\n${values}`,
        "src/deep.ts": values,
        "src/main.ts": 'import "./shared";\n',
        "src/Board.tsx": hooks,
        "lib/away.ts": values,
      });
      expect(r.items).toEqual(["src/a.test.ts:1 review convex-test"]);
      expect(r.files.map((f) => f.file)).toEqual(["lib/away.ts", "src/Board.tsx", "src/a.test.ts", "src/deep.ts", "src/shared.ts"]);
    });

    test("a helper in another folder of `tests/` is one, also of a helper, and not what the app or a client's test uses too", () => {
      const values = 'import { ConvexError } from "convex/values";\n';
      const r = run({
        "tests/functions/a.test.ts": 'import { convexTest } from "convex-test";\nimport "../helpers/rows";\nimport "../helpers/both";\n',
        "tests/helpers/rows.ts": `import "../shared/more";\nimport { components } from "../../convex/_generated/api";\n${values}`,
        "tests/shared/more.ts": values,
        "tests/helpers/both.ts": values,
        "tests/ui/b.test.tsx": 'import "../helpers/both";\n',
      });
      const server = 'import { AppError as ConvexError } from "@freecorps/ember-server";\n';
      expect(r.text("tests/helpers/rows.ts")).toBe(`import "../shared/more";\nimport { components } from "../../ember/_generated/server";\n${server}`);
      expect(r.text("tests/shared/more.ts")).toBe(server);
      expect(r.text("tests/helpers/both.ts")).toBe(`import { ConvexError } from "${COMPAT}/values";\n`);
      expect(r.items).toEqual(["tests/functions/a.test.ts:1 review convex-test"]);
    });

    test("also when the test comes to it before the file that makes it the app's", () => {
      const values = 'import { ConvexError } from "convex/values";\n';
      const r = run({
        "src/a.test.ts": 'import { convexTest } from "convex-test";\nimport "./deep";\nimport "./shared";\n',
        "src/deep.ts": values,
        "src/shared.ts": `import "./deep";\n${values}`,
        "src/main.ts": 'import "./shared";\n',
      });
      expect(r.files.map((f) => f.file)).toEqual(["src/a.test.ts", "src/deep.ts", "src/shared.ts"]);
      expect(r.text("src/deep.ts")).toContain(COMPAT);
    });

    test("one that runs on Ember's `convex-test` already is a file like any other", () => {
      const r = run({ "tests/a.test.ts": 'import { convexTest } from "@freecorps/ember-testing/convex-test";\nimport { api } from "../convex/_generated/api";\n' });
      expect([r.items, r.files]).toEqual([[], [{ file: "tests/a.test.ts", imports: 1 }]]);
    });

    test("an alias that they use is to be pointed at Ember's folder", () => {
      const r = run({ "web/package.json": '{ "name": "web" }', "web/tsconfig.json": '{ "compilerOptions": { "paths": { "@s/*": ["../convex/*"] } } }', "web/a.test.ts": 'import "convex-test";\nimport { api } from "@s/_generated/api";\n' });
      expect(r.items).toEqual(["web/a.test.ts:1 review convex-test", "web/tsconfig.json:1 manual alias"]);
    });
  });

  describe("Better Auth in TanStack Start", () => {
    const SERVER = { "src/auth-server.ts": 'import { convexBetterAuthReactStart } from "@convex-dev/better-auth/react-start";\nexport const { getToken } = convexBetterAuthReactStart(urls);\n' };
    const GUARD = 'import { keepTokenPrivate } from "@freecorps/ember-auth/react-start";\n';
    const USE = "createStart(() => ({ requestMiddleware: [createMiddleware().server(keepTokenPrivate)] }));\n";
    const START = { "src/start.ts": GUARD + USE };

    test("the three entries move, with the packages they need", () => {
      const r = run({
        ...SERVER,
        ...START,
        "src/auth-client.ts": 'import { convexClient } from "@convex-dev/better-auth/client/plugins";\n',
        "src/root.tsx": 'import { AuthBoundary, ConvexBetterAuthProvider, type AuthClient } from "@convex-dev/better-auth/react";\n',
      });
      expect(["src/auth-server.ts", "src/auth-client.ts", "src/root.tsx"].map((f) => /from "(.*)"/.exec(r.text(f))![1])).toEqual(["react-start", "client/plugins", "react"].map((e) => `${COMPAT}/better-auth/${e}`));
      expect([r.items, r.mixed]).toEqual([[], []]);
      expect(r.packages).toEqual([{ file: "package.json", added: ["@freecorps/ember-auth", COMPAT] }]);
    });

    test("the missing middleware is said until it is there, after the move too", () => {
      const r = run(SERVER);
      expect(r.items).toEqual(["src/auth-server.ts:1 manual start"]);
      const again = () => migrateClient({ cwd: r.cwd, force: true });
      expect(again()).toMatchObject({ files: [], findings: [{ code: "start", line: 1 }] });
      put(r.cwd, { "src/start.test.ts": 'vi.mock("@freecorps/ember-auth/react-start", () => ({ keepTokenPrivate: 1 }));' });
      expect(again().findings).toHaveLength(1);
      put(r.cwd, START);
      expect(again()).toMatchObject({ files: [], findings: [] });
    });

    test("a module taken whole is read by what is used of it, and may be either when that is not known", () => {
      const has = (server: string, start?: string) => run({ "src/auth-server.ts": server, ...(start !== undefined && { "src/start.ts": start }) }).findings.some((f) => f.code === "start");
      const theirs = 'import * as start from "@convex-dev/better-auth/react-start";\n';
      expect(has(`${theirs}export const { getToken } = start.convexBetterAuthReactStart(urls);\n`)).toBe(true);
      expect(has(`${theirs}export const made = make(start);\n`)).toBe(true);
      expect(has('export * from "@convex-dev/better-auth/react-start";\n')).toBe(true);
      expect(has(`import * as start from "${COMPAT}/better-auth/react-start";\nexport const made = make(start);\n`)).toBe(true);
      const server = SERVER["src/auth-server.ts"];
      const ours = 'import * as auth from "@freecorps/ember-auth/react-start";\n';
      expect(has(server, `${ours}export const guard = createMiddleware().server(auth.keepTokenPrivate);\n`)).toBe(false);
      expect(has(server, `${ours}export const guard = guardOf(auth);\n`)).toBe(false);
      // What it uses is known, and is not the guard.
      expect(has(server, `${ours}export const { handler } = auth.emberAuthReactStart(urls);\n`)).toBe(true);
      // Ember's own entry is no use of Convex's: no item for it.
      expect(has(`${ours}export const made = make(auth);\n`)).toBe(false);
    });

    test("only a use of the middleware counts, in the app's own code", () => {
      const said = (files: Files) => run({ ...SERVER, ...files }).findings.some((f) => f.code === "start");
      const from = '"@freecorps/ember-auth/react-start"';
      for (const [path, code] of [
        ["src/start.ts", GUARD],
        ["src/start.ts", `export * from ${from};\n`],
        ["src/start.ts", `export { keepTokenPrivate } from ${from};\n`],
        ["src/start.ts", `${GUARD}export { keepTokenPrivate };\n`],
        ["src/start.ts", `import type { keepTokenPrivate } from ${from};\nlet x: typeof keepTokenPrivate;\n`],
        ["src/start.ts", `import { type keepTokenPrivate } from ${from};\nlet x: typeof keepTokenPrivate;\n`],
        ["src/start.ts", `${GUARD}let x: typeof keepTokenPrivate;\nx.keepTokenPrivate = { keepTokenPrivate: 1 };\n`],
        ["src/start.test.ts", GUARD + USE],
        ["src/__tests__/start.ts", GUARD + USE],
      ] as const)
        expect(said({ [path]: code }), `${path}: ${code}`).toBe(true);
      expect(said(START)).toBe(false);
      expect(said({ "src/start.ts": `import { keepTokenPrivate as guard } from ${from};\ncreateMiddleware().server(guard);\n` })).toBe(false);
      // Handed on by a module of the app's.
      expect(said({ "src/guard.ts": `export { keepTokenPrivate } from ${from};\n`, "src/start.ts": `import { keepTokenPrivate } from "./guard";\n${USE}` })).toBe(false);
    });

    test("each package of a workspace has its own: one that is guarded says nothing of the other", () => {
      const web = (name: string, start: Files) => Object.fromEntries(Object.entries({ "package.json": `{ "name": "${name}" }`, ...SERVER, ...start }).map(([f, text]) => [`apps/${name}/${f}`, text]));
      const said = (a: Files, b: Files) => run({ ...web("a", a), ...web("b", b) }).findings.flatMap((f) => (f.code === "start" ? [f.file] : []));
      expect(said(START, {})).toEqual(["apps/b/src/auth-server.ts"]);
      expect(said(START, START)).toEqual([]);
    });

    test("a shared package is guarded when every Start app that depends on it is", () => {
      const pkg = (dir: string, needs: string[], files: Files = {}, kind = "dependencies") => Object.fromEntries(Object.entries({ "package.json": JSON.stringify({ name: `@a/${dir}`, [kind]: Object.fromEntries(needs.map((n) => [n, "*"])) }), "src/x.ts": "export {};", ...files }).map(([f, text]) => [`${dir}/${f}`, text]));
      const said = (...apps: Files[]) => run(Object.assign(pkg("shared", ["@tanstack/react-start"], SERVER, "peerDependencies"), ...apps) as Files).findings.flatMap((f) => (f.code === "start" ? [f.file] : []));
      const item = ["shared/src/auth-server.ts"];
      const web = pkg("web", ["@tanstack/react-start", "@a/shared"], START);
      expect(said(web)).toEqual([]);
      expect(said()).toEqual(item);
      expect(said(web, pkg("admin", ["@tanstack/react-start", "@a/shared"]))).toEqual(item);
      expect(said(web, pkg("admin", ["@tanstack/react-start", "@a/shared"], START))).toEqual([]);
      // It does not depend on it.
      expect(said(pkg("web", ["@tanstack/react-start"], START))).toEqual(item);
      // An app without Start has nothing to guard, and guards nothing.
      expect(said(web, pkg("mobile", ["@a/shared"]))).toEqual([]);
      expect(said(pkg("mobile", ["@a/shared"]))).toEqual(item);
      // Through another package, which is no app; and two that depend on each other.
      const between = pkg("ui", ["@a/shared", "@tanstack/react-start"], {}, "peerDependencies");
      expect(said(between, pkg("web", ["@tanstack/react-start", "@a/ui"], START))).toEqual([]);
      expect(said(between, pkg("web", ["@tanstack/react-start", "@a/ui"]))).toEqual(item);
      expect(said(pkg("ui", ["@a/shared", "@a/web"]), pkg("web", ["@tanstack/react-start", "@a/ui"], START))).toEqual(item);
    });

    test("another app's middleware does not count", () => {
      const other = { "other/package.json": '{ "name": "other" }', "other/convex/a.ts": 'import { query } from "./_generated/server";', "other/convex/_generated/api.d.ts": "", "other/src/start.ts": START["src/start.ts"] };
      expect(run({ ...SERVER, ...other }).findings.map((f) => f.code).sort()).toEqual(["other-app", "start"]);
    });
  });

  test("half moved: only for what holds a client", () => {
    const stays = (source: string, path = "src/b.ts") => run({ "src/a.ts": hooks, [path]: source }).mixed.flatMap((m) => m.stays);
    expect(stays('import "@convex-dev/design/shared.css";')).toEqual([]);
    expect(stays('import type { Thing } from "@convex-dev/thing/react";\nimport { type Other } from "@convex-dev/thing";\nexport type { X } from "@convex-dev/thing";\ntype Y = import("@convex-dev/thing").Y;')).toEqual([]);
    expect(stays('import plugin from "@convex-dev/eslint-plugin";', "eslint.config.js")).toEqual([]);
    expect(stays('import { useThing, type Thing } from "@convex-dev/thing/react";')).toEqual(["@convex-dev/thing/react"]);
    expect(stays('import thing, { type Thing } from "@convex-dev/thing";')).toEqual(["@convex-dev/thing"]);
    expect(stays('import "@convex-dev/thing";')).toEqual(["@convex-dev/thing"]);
  });

  test("the code that a page shows is not the page's own", () => {
    const shown = "# Use\n\n```ts\nimport { useQuery } from \"convex/react\";\n```\n";
    expect(run({ "docs/a.mdx": shown }).items).toEqual([]);
    expect(run({ "docs/a.mdx": `${shown}\nimport { Board } from "../convex/board";\n` }).items).toEqual(["docs/a.mdx:7 manual not-edited"]);
  });

  test("a package that works with Convex's client: once in each package of the app", () => {
    const r = run({ ".gitignore": "node_modules", "node_modules/kit/package.json": '{ "name": "kit", "peerDependencies": { "convex": "*" } }', "node_modules/plain/package.json": '{ "name": "plain" }', "src/a.ts": 'import "plain";\nimport { x } from "kit/react";\nimport { y } from "kit";', "src/b.ts": 'import { useQuery } from "convex/react";\nimport { x } from "kit";' });
    expect(r.items).toEqual(["src/a.ts:2 manual wrapper"]);
    expect(r.mixed).toEqual([{ package: ".", stays: ["kit"] }]);
  });

  test("a package of the workspace is the app's own code, whatever it depends on", () => {
    const cwd = app({ "ui/package.json": '{ "name": "ui", "dependencies": { "convex": "1" } }', "ui/index.ts": "export const x = 1;", "src/a.ts": 'import { x } from "ui";' });
    mkdirSync(join(cwd, "node_modules"));
    symlinkSync(join(cwd, "ui"), join(cwd, "node_modules/ui"));
    expect(migrateClient({ cwd, dryRun: true }).findings).toEqual([]);
  });

  test("half moved is said of a client, not of values and types", () => {
    const stays = 'import { useThing } from "@convex-dev/thing/react";\n';
    expect(run({ "src/a.ts": `${stays}import { v } from "convex/values";\nimport { getFunctionName } from "convex/server";` }).mixed).toEqual([]);
    expect(run({ "src/a.ts": `${stays}import { ConvexHttpClient } from "convex/browser";` }).mixed).toHaveLength(1);
  });

  test("files with code inside, and configs", () => {
    const r = run({
      "src/A.vue": '<script setup>\nimport { api } from "../convex/_generated/api";\n</script>',
      "src/B.svelte": '<script>\nimport { x } from "./x";\n</script>',
      "vite.config.ts": 'import { x } from "x";\nexport default { optimizeDeps: { include: ["convex/react"] } };',
      "babel.config.json": '{\n "alias": { "db": "./convex" } }',
      "eslint.config.js": 'export default [{ ignores: ["convex/_generated"] }];',
    });
    expect(r.items.sort()).toEqual(["babel.config.json:2 manual config", "eslint.config.js:1 review config", "src/A.vue:2 manual not-edited", "vite.config.ts:2 manual config"]);
  });
});

describe("the run", () => {
  const files = { "src/a.tsx": 'import { useQuery } from "convex/react";\nimport { convexQuery } from "@convex-dev/react-query";\n' };

  test("the packages an app needs go into the `package.json` that has `convex`, in its order and formatting", () => {
    const r = run({ ...files, "package.json": '{\n\t"name": "app",\n\t"files": ["a", "b"],\n\t"devDependencies": {\n\t\t"@types/react": "19",\n\t\t"convex": "1"\n\t},\n\t"dependencies": {}\n}\n' });
    const version = (JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version: string }).version;
    expect(r.text("package.json")).toBe(`{\n\t"name": "app",\n\t"files": ["a", "b"],\n\t"devDependencies": {\n\t\t"${COMPAT}": "^${version}",\n\t\t"@freecorps/ember-react-query": "^${version}",\n\t\t"@types/react": "19",\n\t\t"convex": "1"\n\t},\n\t"dependencies": {}\n}\n`);
    expect(r.packages).toEqual([{ file: "package.json", added: [COMPAT, "@freecorps/ember-react-query"] }]);
  });

  test.each([
    ["empty dependencies", '{ "dependencies": {} }'],
    ["none at all", '{ "name": "a" }'],
    ["no `convex`: not among those of development", '{ "devDependencies": { "x": "1" }, "dependencies": { "y": "1" } }'],
    ["after the last one", '{ "dependencies": { "@aa/a": "1" } }'],
    ["one of Ember's there already", `{ "dependencies": { "@freecorps/ember-react-query": "0.9.1", "convex": "1", "zod": "1" } }`],
  ])("`package.json`: %s", (_, text) => {
    const r = run({ ...files, "package.json": text });
    const now = JSON.parse(r.text("package.json")) as { dependencies: Record<string, string> };
    expect(Object.keys(now.dependencies)).toEqual(expect.arrayContaining([COMPAT, "@freecorps/ember-react-query"]));
    if (text.includes("0.9.1")) expect(now.dependencies[COMPAT]).toBe("0.9.1");
  });

  test("a workspace: each client's own `package.json`, `--src` for some of them, and the half-moved ones first in the report", () => {
    const r = {
      "backend/convex/_generated/server.d.ts": "",
      "backend/convex/_generated/api.d.ts": "export declare const api: any;",
      "backend/ember/_generated/api.d.ts": "export declare const api: any;",
      "backend/package.json": '{ "name": "@acme/backend" }',
      "web/package.json": '{ "dependencies": { "convex": "1" } }',
      "web/a.tsx": 'import { useQuery } from "convex/react";\nimport { ConvexProviderWithClerk } from "convex/react-clerk";\nimport { api } from "../backend/convex/_generated/api";\n',
      "mobile/package.json": '{ "dependencies": { "convex": "1" } }',
      "mobile/a.tsx": 'import { useQuery } from "convex/react";\n',
    };
    const all = run(r, { convex: "backend/convex" });
    expect(all.files.map((f) => f.file)).toEqual(["mobile/a.tsx", "web/a.tsx"]);
    expect(all.packages.map((p) => p.file)).toEqual(["mobile/package.json", "web/package.json"]);
    expect(all.text("web/a.tsx")).toContain('from "../backend/ember/_generated/api"');
    expect(all.mixed).toEqual([{ package: "web", stays: ["convex/react-clerk"] }]);
    expect(all.report.indexOf("half moved")).toBeLessThan(all.report.indexOf("Needs a decision"));
    expect(run(r, { convex: "backend/convex", src: ["mobile"] }).files.map((f) => f.file)).toEqual(["mobile/a.tsx"]);
  });

  test("`convex.json` and `ember.json` say where the functions are", () => {
    const r = run({ "convex.json": '{ "functions": "server/db/" }', "ember.json": '{ "functionsDir": "server/fn" }', "server/db/_generated/server.js": "", "server/db/x.ts": "export const x = 1;", "server/fn/x.ts": "export const x = 1;", "server/fn/_generated/api.js": "", "src/a.ts": 'import { api } from "../server/db/_generated/api";\nimport { x } from "../server/db/x";\n' });
    expect(r.text("src/a.ts")).toBe('import { api } from "../server/fn/_generated/api";\nimport { x } from "../server/fn/x";\n');
  });

  test("files with uncommitted changes: refused, only if they would be edited, and before anything is written", () => {
    const cwd = app({ ...files, "src/b.ts": 'import { useQuery } from "convex/react";\n', "src/c.ts": "let a;\n", ".gitignore": "node_modules" }, true);
    put(cwd, { "src/c.ts": "let b;\n" });
    put(cwd, { "src/b.ts": 'import { useAction } from "convex/react";\n' });
    expect(() => migrateClient({ cwd })).toThrow(/1 of the files to edit has uncommitted changes[^]*src\/b\.ts/);
    expect(readFileSync(join(cwd, "src/a.tsx"), "utf8")).toBe(files["src/a.tsx"]);
    expect(migrateClient({ cwd, dryRun: true })).toMatchObject({ written: [], files: [{ file: "src/a.tsx", imports: 2 }, { file: "src/b.ts", imports: 1 }] });
    put(cwd, { "src/b.ts": 'import { useQuery } from "convex/react";\n' });
    expect(migrateClient({ cwd }).written).toHaveLength(3);
    // One that git has never seen has no way back either.
    put(cwd, { "src/d.ts": 'import { useQuery } from "convex/react";\n' });
    expect(() => migrateClient({ cwd })).toThrow("src/d.ts");
    expect(migrateClient({ cwd, force: true }).written).toHaveLength(1);
    // By its own name, in a folder that is new too, and when git is told not to look at it.
    put(cwd, { "src/new/e.ts": 'import { useQuery } from "convex/react";\n', "node_modules/f.ts": "", "gen/g.ts": 'import { useQuery } from "convex/react";\n', "gen/.gitignore": "*" });
    expect(() => migrateClient({ cwd })).toThrow("src/new/e.ts");
    expect(() => migrateClient({ cwd, src: ["gen/g.ts"] })).toThrow("gen/g.ts");
  });

  test("no git: refused without --force. What git ignores is not read", () => {
    const cwd = app(files);
    expect(() => migrateClient({ cwd })).toThrow("no git repository");
    const ignored = app({ ".gitignore": "gen", "gen/a.ts": 'import { useQuery } from "convex/react";\n' }, true);
    expect(migrateClient({ cwd: ignored }).files).toEqual([]);
  });

  test("before the backend was converted: refused, and a dry run goes on", () => {
    const cwd = app({ "src/a.ts": 'import { api } from "../convex/_generated/api";\nimport { format } from "../convex/lib/format";\n' }, true);
    rmSync(join(cwd, "ember"), { recursive: true });
    expect(() => migrateClient({ cwd })).toThrow("run `ember migrate convex` and `ember codegen` first");
    expect(migrateClient({ cwd, dryRun: true })).toMatchObject({ findings: [], files: [{ file: "src/a.ts", imports: 2 }] });
    rmSync(join(cwd, "convex"), { recursive: true });
    expect(() => migrateClient({ cwd, dryRun: true })).toThrow("no functions folder");
  });

  test("the command: --check writes nothing and fails while anything is left, --json and --report", () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const cwd = app(files, true);
    const at = vi.spyOn(process, "cwd").mockReturnValue(cwd);
    const report = join(cwd, "r.md");
    const args = ["convex-client", "--report", report];
    try {
      expect(migrateClientCommand([...args, "--check"])).toBe(1);
      expect(readFileSync(join(cwd, "src/a.tsx"), "utf8")).toBe(files["src/a.tsx"]);
      expect(migrateClientCommand([...args, "--json", join(cwd, "r.json")])).toBe(0);
      expect(JSON.parse(readFileSync(join(cwd, "r.json"), "utf8"))).toMatchObject({ files: [{ file: "src/a.tsx", imports: 2 }], findings: [] });
      expect(readFileSync(report, "utf8")).toContain("`package.json` got `@freecorps/ember-convex-compat`");
      expect(migrateClientCommand([...args, "--check"])).toBe(0);
      commit(cwd);
      expect(migrateClientCommand([...args, "--native", "--json", join(cwd, "r.json")])).toBe(0);
      expect(JSON.parse(readFileSync(join(cwd, "r.json"), "utf8"))).toHaveProperty("holds");
      expect(() => migrateClientCommand(["convex-client", "src"])).toThrow("usage");
    } finally {
      for (const m of [log, error, at]) m.mockRestore();
    }
  });
});
