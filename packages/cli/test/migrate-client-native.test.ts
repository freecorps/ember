// `ember migrate convex-client --native` on small invented apps: which names leave the compat package, in which forms,
// and what the report says of the others.
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, test } from "vitest";
import { type ClientOptions, migrateClient } from "../src/migrate-client/index.ts";

const root = realpathSync(mkdtempSync(join(tmpdir(), "ember-migrate-native-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const COMPAT = "@freecorps/ember-convex-compat";
let n = 0;
type Files = Record<string, string>;
const BACKEND: Files = {
  "package.json": '{\n  "dependencies": {\n    "convex": "^1.52.0"\n  }\n}\n',
  "convex/_generated/api.d.ts": "export declare const api: any;",
  "ember/_generated/api.d.ts": "export declare const api: any;",
};
function run(files: Files, options: ClientOptions = {}) {
  const cwd = join(root, `app${n++}`);
  for (const [path, text] of Object.entries({ ...BACKEND, ...files })) {
    mkdirSync(dirname(join(cwd, path)), { recursive: true });
    writeFileSync(join(cwd, path), text);
  }
  const go = () => migrateClient({ cwd, force: true, native: true, ...options });
  const r = go();
  const holds = Object.fromEntries((r.holds ?? []).flatMap((h) => h.names.map((x) => [x.name, h.reason])));
  return { ...r, cwd, go, holds, text: (path: string) => readFileSync(join(cwd, path), "utf8") };
}
const API = 'import { api } from "../ember/_generated/api";\n';
/** One file of a client that is on the compat package: what it becomes, and what holds its names. */
function one(source: string) {
  const r = run({ "src/a.tsx": API + source });
  const out = r.text("src/a.tsx");
  // A second run has nothing to do, whatever the first did.
  expect(r.go()).toMatchObject({ files: [], packages: [], holds: r.go().holds });
  expect(out.startsWith(API)).toBe(true);
  return { out: out.slice(API.length), holds: r.holds, r };
}

describe("an import", () => {
  const Q = "useQuery(api.a.b);";
  test.each([
    ["all of it", `import { useQuery } from "${COMPAT}/react"; ${Q}`, `import { useQuery } from "@freecorps/ember-react"; ${Q}`],
    ["the first name", `import { useQuery, useAction } from "${COMPAT}/react"; ${Q}`, `import { useAction } from "${COMPAT}/react";\nimport { useQuery } from "@freecorps/ember-react"; ${Q}`],
    ["the last name", `import { useAction, useQuery } from "${COMPAT}/react";\n${Q}`, `import { useAction } from "${COMPAT}/react";\nimport { useQuery } from "@freecorps/ember-react";\n${Q}`],
    ["one between two", `import { useAction, useQuery, useConvex } from "${COMPAT}/react";\n${Q}`, `import { useAction, useConvex } from "${COMPAT}/react";\nimport { useQuery } from "@freecorps/ember-react";\n${Q}`],
    ["the last two", `import { ConvexError, v, compareValues } from "${COMPAT}/values";\n`, `import { ConvexError } from "${COMPAT}/values";\nimport { v, compareValues } from "@freecorps/ember-values";\n`],
    ["on lines of their own", `import {\n  useAction,\n  useQuery,\n  useConvex,\n} from "${COMPAT}/react";\n${Q}`, `import {\n  useAction,\n  useConvex,\n} from "${COMPAT}/react";\nimport { useQuery } from "@freecorps/ember-react";\n${Q}`],
    ["on lines of their own, the last", `import {\n  useAction,\n  useQuery,\n} from "${COMPAT}/react";\n${Q}`, `import {\n  useAction,\n} from "${COMPAT}/react";\nimport { useQuery } from "@freecorps/ember-react";\n${Q}`],
    ["other quotes, no semicolon", `import { useAction, useQuery } from '${COMPAT}/react'\n${Q}`, `import { useAction } from '${COMPAT}/react'\nimport { useQuery } from '@freecorps/ember-react'\n${Q}`],
    ["a comment after it", `import { useAction, useQuery } from "${COMPAT}/react"; // hooks\n${Q}`, `import { useAction } from "${COMPAT}/react"; // hooks\nimport { useQuery } from "@freecorps/ember-react";\n${Q}`],
    ["lines that end as on Windows", `import { useAction, useQuery } from "${COMPAT}/react";\r\n${Q}`, `import { useAction } from "${COMPAT}/react";\r\nimport { useQuery } from "@freecorps/ember-react";\r\n${Q}`],
    ["another name for it", `import { useAction, useQuery as live } from "${COMPAT}/react";\nlive(api.a.b);`, `import { useAction } from "${COMPAT}/react";\nimport { useQuery as live } from "@freecorps/ember-react";\nlive(api.a.b);`],
    ["types", `import type { Value, Infer } from "${COMPAT}/values";\n`, `import type { Value } from "${COMPAT}/values";\nimport type { Infer } from "@freecorps/ember-values";\n`],
    ["a type among values", `import { ConvexError, type Infer, v } from "${COMPAT}/values";\n`, `import { ConvexError } from "${COMPAT}/values";\nimport { type Infer, v } from "@freecorps/ember-values";\n`],
    ["of `convex/server`", `import { getFunctionName, type FunctionReference, type FunctionArgs } from "${COMPAT}/server";\n`, `import { type FunctionReference } from "${COMPAT}/server";\nimport { getFunctionName, type FunctionArgs } from "@freecorps/ember-client";\n`],
  ])("%s", (_, source, out) => expect(one(source).out).toBe(out));

  test("where a comment stands among its names, it stays whole; if all of them move, it moves", () => {
    const source = `import { useAction, /* live */ useQuery } from "${COMPAT}/react"; ${Q}`;
    expect(one(source)).toMatchObject({ out: source, holds: { useQuery: expect.stringContaining("comment") } });
    expect(one(`import { /* live */ useQuery } from "${COMPAT}/react"; ${Q}`).out).toBe(`import { /* live */ useQuery } from "@freecorps/ember-react"; ${Q}`);
  });

  test("on the compat package already: one import changed, and only the new package is added", () => {
    const { r } = one(`import { useAction, useQuery } from "${COMPAT}/react"; ${Q}`);
    expect([r.files, r.packages]).toEqual([[{ file: "src/a.tsx", imports: 1 }], [{ file: "package.json", added: ["@freecorps/ember-react"] }]]);
  });

  test.each([
    ["export … from", `export { v, useQuery } from "${COMPAT}/values";`],
    ["export *", `export * from "${COMPAT}/values";`],
    ["a namespace", `import * as V from "${COMPAT}/values"; V.v;`],
    ["import()", `const { v } = await import("${COMPAT}/values");`],
    ["an import type", `type A = import("${COMPAT}/values").Infer<1>;`],
    ["an import for its effect", `import "${COMPAT}/values";`],
    ["a default import beside names", `import C, { useQuery } from "${COMPAT}/react"; useQuery(api.a.b);`],
  ])("%s stays", (_, source) => {
    const { out, holds } = one(source);
    expect(out).toBe(source);
    if (!source.startsWith("import \"")) expect(Object.values(holds).some((r) => r.includes("form that is not split"))).toBe(true);
  });
});

describe("`useQuery` and `useMutation`, by how they are used", () => {
  const file = (hook: string, use: string) => `import { ${hook} } from "${COMPAT}/react";\n${use}`;
  const moves = (hook: string, use: string) => one(file(hook, use)).out === file(hook, use).replace(`${COMPAT}/react`, "@freecorps/ember-react");

  test.each([
    ["with arguments", 'useQuery(api.a.b, { x: 1 })'],
    ["with `skip`", 'const rows = useQuery(api.a.b, x ? { x } : "skip") ?? [];'],
    ["none, in a file that only imports it", ""],
    ["a member of the same name", "useQuery(api.a.b); other.useQuery; <A useQuery={1} />; ({ useQuery: 1 });"],
  ])("`useQuery` moves: %s", (_, use) => expect(moves("useQuery", use)).toBe(true));
  test.each([
    ["a reference that is no import's", "const f = (q) => useQuery(q, {});"],
    ["a member of a parameter", "const f = (props) => useQuery(props.query, {});"],
    ["arguments spread", "useQuery(api.a.b, ...args);"],
    ["options", "useQuery(api.a.b, {}, {});"],
    ["type arguments", "useQuery<typeof api.a.b>(api.a.b);"],
    ["handed on", "useQuery(api.a.b); wrap(useQuery);"],
    ["its type", "type Q = typeof useQuery;"],
    ["a function by its text", "useQuery(api['a'], {});"],
  ])("`useQuery` stays: %s", (_, use) => expect(moves("useQuery", use)).toBe(false));
  test("`useQuery` stays under another name too, by the uses of that name", () => {
    expect(moves("useQuery as live", "live(api.a.b, {}, {});")).toBe(false);
    expect(moves("useQuery as live", "live(api.a.b, {});")).toBe(true);
  });

  test.each([
    ["called", "const send = useMutation(api.a.b); send({ x: 1 }); void send(); send({}).catch(() => {});"],
    ["in the list of a hook", "const send = useMutation(api.a.b); useCallback(() => send({}), [x, send]); React.useEffect(() => void send(), [send]);"],
    ["two of one name", "function A() { const send = useMutation(api.a.b); send(); } function B() { const send = useMutation(api.a.c); send(); }"],
    ["beside a member of its name", "const send = useMutation(api.a.b); send(); chat.send(); <A send={1} />;"],
  ])("`useMutation` moves: its result is %s", (_, use) => expect(moves("useMutation", use)).toBe(true));
  test.each([
    ["an optimistic update", "const send = useMutation(api.a.b).withOptimisticUpdate(() => {});"],
    ["an optimistic update, later", "const send = useMutation(api.a.b); const now = send.withOptimisticUpdate(() => {});"],
    ["handed to a component", "const send = useMutation(api.a.b); <A onSend={send} />;"],
    ["handed to a function", "const send = useMutation(api.a.b); wrap(send);"],
    ["in a list that is no hook's", "const send = useMutation(api.a.b); wrap(1, [send]);"],
    ["in the first argument of a hook", "const send = useMutation(api.a.b); useSends([send]);"],
    ["in a list before a hook's last argument", "const send = useMutation(api.a.b); useSends([send], x);"],
    ["in an object", "const send = useMutation(api.a.b); return { send };"],
    ["returned", "const useSend = () => useMutation(api.a.b);"],
    ["called at once", "useMutation(api.a.b)({});"],
    ["called with more", "const send = useMutation(api.a.b); send({}, {});"],
    ["with options", "const send = useMutation(api.a.b, {});"],
    ["of a reference that is no import's", "const f = (ref) => { const send = useMutation(ref); send(); };"],
  ])("`useMutation` stays: %s", (_, use) => {
    const { out, holds } = one(file("useMutation", use));
    expect(out).toBe(file("useMutation", use));
    expect(holds.useMutation).toContain("handed on");
  });
});

describe("mocks", () => {
  const hooks = `${API}import { useMutation, useQuery } from "${COMPAT}/react";\nuseQuery(api.a.b);\nconst send = useMutation(api.a.b); send();`;

  test("a name that a test mocks stays in what the test imports, near or far, and moves elsewhere", () => {
    const r = run({
      "src/a.test.tsx": `import { A } from "./a";\nvi.mock("${COMPAT}/react", () => ({ useQuery: vi.fn() }));`,
      "src/a.tsx": 'export { B as A } from "./b";',
      "src/b.tsx": hooks,
      "src/c.tsx": hooks,
    });
    expect(r.files.map((f) => f.file)).toEqual(["src/b.tsx", "src/c.tsx"]);
    expect(r.text("src/b.tsx")).toContain(`import { useQuery } from "${COMPAT}/react";\nimport { useMutation } from "@freecorps/ember-react";`);
    expect(r.text("src/c.tsx")).toContain('import { useMutation, useQuery } from "@freecorps/ember-react";');
    expect(r.holds.useQuery).toContain("mocked in the app's tests");
  });

  test.each([
    ["with nothing in its place", `vi.mock("${COMPAT}/react");`],
    ["that cannot be read", `vi.mock("${COMPAT}/react", make);`],
  ])("a mock %s holds every name of the module", (_, mock) => {
    const r = run({ "src/a.test.tsx": `import "./b";\n${mock}`, "src/b.tsx": `${hooks}\nimport { v } from "${COMPAT}/values";` });
    expect(r.text("src/b.tsx")).toBe(`${hooks}\nimport { v } from "@freecorps/ember-values";`);
    expect(Object.keys(r.holds)).toEqual(expect.arrayContaining(["useMutation", "useQuery"]));
  });

  test("a setup file, which imports nothing of what it mocks for, holds the name everywhere", () => {
    const r = run({ "test/setup.ts": `vi.mock("convex/react", () => ({ useQuery: vi.fn() }));`, "src/b.tsx": hooks });
    expect(r.text("test/setup.ts")).toContain(`"${COMPAT}/react"`);
    expect(r.text("src/b.tsx")).toContain(`import { useQuery } from "${COMPAT}/react";`);
  });
});

describe("in one step from Convex", () => {
  test("both folders of an import change at once, and the packages are those that are used", () => {
    const r = run({
      "a/package.json": '{ "name": "a", "dependencies": { "convex": "1" } }',
      "a/src/a.tsx": 'import { api } from "../../convex/_generated/api";\nimport { useAction, useQuery } from "convex/react";\nuseQuery(api.a.b);\n',
      "b/package.json": '{ "name": "b", "dependencies": { "convex": "1" } }',
      "b/src/b.ts": 'import { v } from "convex/values";\nimport type { FunctionArgs } from "convex/server";\n',
      "c/package.json": '{ "name": "c", "dependencies": { "convex": "1" } }',
      "c/src/c.ts": 'export { v } from "convex/values";\n',
    });
    expect(r.text("a/src/a.tsx")).toBe(`import { api } from "../../ember/_generated/api";\nimport { useAction } from "${COMPAT}/react";\nimport { useQuery } from "@freecorps/ember-react";\nuseQuery(api.a.b);\n`);
    expect(r.text("b/src/b.ts")).toBe('import { v } from "@freecorps/ember-values";\nimport type { FunctionArgs } from "@freecorps/ember-client";\n');
    expect(r.text("c/src/c.ts")).toBe(`export { v } from "${COMPAT}/values";\n`);
    expect(r.packages).toEqual([
      { file: "a/package.json", added: [COMPAT, "@freecorps/ember-react"] },
      { file: "b/package.json", added: ["@freecorps/ember-client", "@freecorps/ember-values"] },
      { file: "c/package.json", added: [COMPAT] },
    ]);
    expect(r.files).toEqual([{ file: "a/src/a.tsx", imports: 2 }, { file: "b/src/b.ts", imports: 2 }, { file: "c/src/c.ts", imports: 1 }]);
    expect(r.go()).toMatchObject({ files: [], packages: [] });
  });

  test("an import that takes no name, and one for its effect: the compat package, as before", () => {
    const r = run({ "src/a.ts": 'import {} from "convex/react";\nimport "convex/values";\nimport { convexQuery } from "@convex-dev/react-query";\n' });
    expect(r.text("src/a.ts")).toBe(`import {} from "${COMPAT}/react";\nimport "${COMPAT}/values";\nimport { convexQuery } from "${COMPAT}/react-query";\n`);
    expect(r.packages).toEqual([{ file: "package.json", added: [COMPAT, "@freecorps/ember-react-query"] }]);
  });

  test("a client on Convex, and the same one moved to the compat package first, end the same", () => {
    const files = { "src/a.tsx": 'import { api } from "../convex/_generated/api";\nimport { useAction, useQuery, useMutation } from "convex/react";\nimport { v, ConvexError } from "convex/values";\nimport { convexQuery } from "@convex-dev/react-query";\nuseQuery(api.a.b);\nconst send = useMutation(api.a.c); wrap(send);\n' };
    const once = run(files);
    const twice = run(files, { native: false });
    expect(twice.text("src/a.tsx")).not.toBe(once.text("src/a.tsx"));
    migrateClient({ cwd: twice.cwd, force: true, native: true });
    expect(twice.text("src/a.tsx")).toBe(once.text("src/a.tsx"));
  });
});

describe("what is not a client's import of the compat package", () => {
  const Q = 'import { useQuery } from "convex/react";\nuseQuery(api.a.b);\n';

  test("a module of the app's under a name of Convex's stays", () => {
    const r = run({ "tsconfig.json": '{ "compilerOptions": { "paths": { "convex/react": ["./src/shim.ts"] } } }', "src/shim.ts": "export const useQuery = 1;", "src/a.tsx": API + Q });
    expect([r.files, r.moved, r.holds]).toEqual([[], [], {}]);
  });

  test("a test of the functions is converted as one, and not counted; nor is another app", () => {
    const r = run({
      "tests/a.test.ts": `import { convexTest } from "convex-test";\nimport { v } from "convex/values";\nimport { useAction } from "${COMPAT}/react";\n`,
      "other/package.json": "{}",
      "other/convex/_generated/server.d.ts": "",
      "other/src/a.ts": `import { v } from "convex/values";\nimport { useAction } from "${COMPAT}/react";\n`,
    });
    expect([r.foreign, r.files, r.moved, r.holds]).toEqual([["other/convex"], [{ file: "tests/a.test.ts", imports: 2 }], [], {}]);
    expect(r.text("tests/a.test.ts")).toBe(`import { convexTest } from "@freecorps/ember-testing/convex-test";\nimport { v } from "@freecorps/ember-server";\nimport { useAction } from "${COMPAT}/react";\n`);
  });
});

describe("the report", () => {
  test("says by reason what holds the app on the compat package, with how many files", () => {
    const r = run({
      "src/main.tsx": `import { ConvexProvider, ConvexReactClient } from "${COMPAT}/react";`,
      "src/a.tsx": `import { useAction } from "${COMPAT}/react";`,
      "src/b.tsx": `import { useAction, ConvexProvider } from "${COMPAT}/react";\nimport * as V from "${COMPAT}/values"; wrap(V);`,
    });
    expect(r.files).toEqual([]);
    expect(r.report).toContain("## What holds the app on the compat package\n\n- `ConvexProvider` (2 files), `ConvexReactClient` (1 file): the client, its provider");
    expect(r.report).toContain("- `useAction` (2 files): waits for a connection");
    expect(r.report).toContain('"Leaving this package" in the README of `@freecorps/ember-convex-compat`');
    expect(r.report).toContain("- `convex/values` as a whole (1 file): imported in a form");
  });

  test("the mocks are one entry: the names, then the tests by how many files each holds, ten of them", () => {
    const tests = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`src/t${String(i).padStart(2, "0")}.test.tsx`, `import "./a";${i === 7 ? '\nimport "./b";' : ""}\nvi.mock("${COMPAT}/react", () => ({ useQuery: vi.fn() }));`]));
    const hooks = `${API}import { useQuery } from "${COMPAT}/react"; useQuery(api.a.b);`;
    const files = { ...tests, "src/a.tsx": hooks, "src/b.tsx": hooks, "src/c.tsx": `import { useAction, useQueries } from "${COMPAT}/react";`, "src/d.tsx": `import { useAction } from "${COMPAT}/react";`, "src/e.tsx": `import { useAction } from "${COMPAT}/react";` };
    const r = run(files, { dryRun: true });
    const section = r.report.slice(r.report.indexOf("## What holds"), r.report.indexOf("\n\nHow to take")).split("\n");
    expect(section.map((l) => l.replace(/: (waits for|mocked in|Ember's|another).*(?=\. By|\.$)/, ": $1 …"))).toEqual([
      "## What holds the app on the compat package",
      "",
      "- `useAction` (3 files): waits for ….",
      "- `useQuery` (2 files): mocked in …. By the files that each test holds:",
      "  - `src/t07.test.tsx` (2 files)",
      ...["00", "01", "02", "03", "04", "05", "06", "08", "09"].map((i) => `  - \`src/t${i}.test.tsx\` (1 file)`),
      "  - and 2 more",
      expect.stringMatching(/^- `useQueries` \(1 file\): /),
    ]);
    expect(r.report).not.toContain("form that is not split");
    expect(migrateClient({ cwd: r.cwd, native: true, dryRun: true }).holds!.find((h) => h.tests)!.tests).toHaveLength(12);
  });

  test("ten tests are all there is to say", () => {
    const tests = Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`src/t${i}.test.tsx`, `import "./a";\nvi.mock("${COMPAT}/react", () => ({ useQuery: vi.fn() }));`]));
    const { report } = run({ ...tests, "src/a.tsx": `${API}import { useQuery } from "${COMPAT}/react"; useQuery(api.a.b);` }, { dryRun: true });
    expect(report.match(/^  - .*$/gm)).toEqual(Array.from({ length: 10 }, (_, i) => `  - \`src/t${i}.test.tsx\` (1 file)`));
  });

  test("a mock of names that stay for another reason still imports the package", () => {
    const r = run({ "src/a.test.tsx": `import "./a";\nvi.mock("${COMPAT}/react", () => ({ useAction: vi.fn() }));`, "src/a.tsx": `import { useAction } from "${COMPAT}/react";` });
    expect(r.report).toContain("- Mocks in the app's tests, of names that nothing imports or that stay anyway:\n  - `src/a.test.tsx` (0 files)");
  });

  test("says in one line how much moved", () => {
    const files = { "src/a.tsx": `${API}import { useQuery, useAction } from "${COMPAT}/react"; useQuery(api.a.b);`, "src/b.tsx": `${API}import { useQuery } from "convex/react"; useQuery(api.a.b);\nimport { v } from "convex/values";` };
    const line = (r: { report: string }) => r.report.split("\n").find((l) => l.includes("Ember's own packages"));
    const r = run(files);
    expect(line(r)).toBe("| Moved to Ember's own packages (`--native`) | `useQuery` in 2 files, `v` in 1 file |");
    expect(line(r.go())).toBe("| Moved to Ember's own packages (`--native`) | nothing |");
    expect(line(run(files, { dryRun: true }))).toContain("| To move to Ember's own packages (`--native`) | `useQuery` in 2 files");
    expect(line(run(files, { native: false }))).toBeUndefined();
  });

  test("a name that the compat package does not have is an item, and holds nothing", () => {
    const r = run({ "src/a.ts": 'import { convexToJson, v } from "convex/values";' });
    expect(r.text("src/a.ts")).toBe(`import { convexToJson } from "${COMPAT}/values";\nimport { v } from "@freecorps/ember-values";`);
    expect([r.findings.map((f) => f.code), r.holds]).toEqual([["name"], {}]);
    expect(r.report).toContain("Nothing of these files.");
  });

  test("nothing of it without `--native`", () => {
    const r = run({ "src/a.tsx": `import { useQuery } from "${COMPAT}/react";` });
    expect(r.report).toContain("What holds");
    const plain = migrateClient({ cwd: r.cwd, force: true });
    expect([plain.holds, plain.report.includes("What holds")]).toEqual([undefined, false]);
  });
});
