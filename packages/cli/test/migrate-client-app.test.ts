// The public fixture of #241 (fixtures/convex-client): two clients that use each name of the issue. As they are they
// type-check against the real `convex` 1.52.0; then `ember migrate convex`, codegen and `ember migrate convex-client`,
// and with no edit by hand they type-check against Ember and run against the converted backend in Miniflare. Then all of
// it again with `--native`.
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type * as Testing from "@testing-library/react";
import { Window } from "happy-dom";
import type { Miniflare } from "miniflare";
import { createElement, Suspense, type ComponentType, type ReactNode } from "react";
import ts from "typescript";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { buildWorker } from "../src/build.ts";
import { codegen } from "../src/codegen/index.ts";
import { loadProject } from "../src/config.ts";
import { startLocal } from "../src/local.ts";
import { type ClientResult, migrateClient } from "../src/migrate-client/index.ts";
import { migrateConvex } from "../src/migrate/index.ts";
import { convexGenerated } from "./convex-oracle.ts";
import { TMP } from "./helpers.ts";

let t: typeof Testing;
afterAll(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe.each([
  ["to the compat package", false],
  ["--native", true],
])("%s", (_, native) => {
  const dir = join(TMP, `convex-client-${native ? "native-" : ""}${process.pid}`);
  const backend = join(dir, "packages/backend");
  let mf: Miniflare | undefined;
  let url: string;
  let before: string[];
  let result: ClientResult;
  let dirty: string[];

  /** The type errors of one client, by its own config. */
  function typeErrors(client: string): string[] {
    const path = join(dir, "apps", client, "tsconfig.json");
    const config = ts.parseJsonConfigFileContent(ts.readConfigFile(path, (f) => readFileSync(f, "utf8")).config, ts.sys, join(dir, "apps", client));
    // (Ember's packages from their sources, as every test here.)
    const program = ts.createProgram(config.fileNames, { ...config.options, types: [], allowImportingTsExtensions: true, customConditions: ["@freecorps/ember-source"] });
    return program
      .getSourceFiles()
      .filter((f) => f.fileName.startsWith(join(dir, "apps")))
      .flatMap((f) => [...program.getSyntacticDiagnostics(f), ...program.getSemanticDiagnostics(f)])
      .map((d) => `${d.file!.fileName.slice(dir.length + 1)}: ${ts.flattenDiagnosticMessageText(d.messageText, "\n")}`);
  }

  beforeAll(async () => {
    rmSync(dir, { recursive: true, force: true });
    cpSync(fileURLToPath(new URL("fixtures/convex-client", import.meta.url)), dir, { recursive: true });
    // What `npm install` and `convex codegen` leave.
    mkdirSync(join(dir, "node_modules/@notes"), { recursive: true });
    symlinkSync(backend, join(dir, "node_modules/@notes/backend"));
    convexGenerated(backend);
    writeFileSync(join(backend, "convex/_generated/api.d.ts"), 'import type { ApiFromModules, FilterApi, FunctionReference } from "convex/server";\nimport type * as notes from "../notes.js";\nexport declare const api: FilterApi<ApiFromModules<{ notes: typeof notes }>, FunctionReference<any, "public">>;\n');
    before = ["web", "mobile"].flatMap(typeErrors);

    migrateConvex({ src: join(backend, "convex"), out: join(backend, "ember") });
    writeFileSync(join(backend, "ember.json"), '{ "project": "notes", "compatibilityDate": "2026-11-01", "environments": { "prod": {} } }\n');
    const project = loadProject(backend);
    await codegen(project);
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: dir, encoding: "utf8" });
    git("init", "-q");
    git("add", "-A");
    git("commit", "-qm", "x", "--no-gpg-sign");
    result = migrateClient({ cwd: dir, convex: "packages/backend/convex", native });
    dirty = git("diff", "--name-only").trim().split("\n");

    const local = await startLocal(project, await buildWorker(project), { persist: false });
    mf = local.mf;
    url = local.url.origin;
  }, 120_000);
  afterAll(async () => {
    await mf?.dispose();
    rmSync(dir, { recursive: true, force: true });
  });

  test("the fixture is an app of `convex` 1.52.0", () => {
    expect(before).toEqual([]);
    expect((JSON.parse(readFileSync(new URL("../node_modules/convex/package.json", import.meta.url), "utf8")) as { version: string }).version).toBe("1.52.0");
  });

  test("only the clients change, and nothing of Convex is left in them", () => {
    expect(dirty.sort()).toEqual(["apps/mobile/package.json", "apps/mobile/src/App.tsx", "apps/web/package.json", "apps/web/src/Board.tsx", "apps/web/src/router.tsx", "apps/web/src/routes/notes.tsx", "apps/web/src/server.ts"]);
    for (const f of dirty.filter((f) => f.endsWith("x") || f.endsWith("ts"))) expect(readFileSync(join(dir, f), "utf8")).not.toMatch(/from "(convex|@convex-dev)\/|\/convex\//);
    // What is left is where the app is.
    expect([...new Set(result.findings.map((f) => `${f.severity} ${f.code}`))].sort()).toEqual(["review address", "review env"]);
    expect(result.mixed).toEqual([]);
  });

  test.runIf(native)("the names that are the same in Ember's own packages come from there, and the rest is accounted for", () => {
    const imports = (f: string) => readFileSync(join(dir, "apps", f), "utf8").split("\n").filter((l) => /from "@freecorps/.test(l));
    expect(imports("web/src/Board.tsx")).toEqual([
      'import { AuthLoading, Authenticated, Unauthenticated, useAction, useConvex, useConvexAuth, useConvexConnectionState, useMutation, usePaginatedQuery, useQueries } from "@freecorps/ember-convex-compat/react";',
      'import { useQuery } from "@freecorps/ember-react";',
      'import { getFunctionName, type FunctionArgs, type FunctionReturnType } from "@freecorps/ember-client";',
      'import { ConvexError } from "@freecorps/ember-convex-compat/values";',
    ]);
    expect(imports("mobile/src/App.tsx")).toEqual([
      'import { ConvexProvider, ConvexReactClient } from "@freecorps/ember-convex-compat/react";',
      'import { useMutation, useQuery } from "@freecorps/ember-react";',
      'import type { FunctionReturnType } from "@freecorps/ember-client";',
      'import { ConvexError } from "@freecorps/ember-convex-compat/values";',
      'import { v, type Infer } from "@freecorps/ember-values";',
    ]);
    expect(migrateClient({ cwd: dir, convex: "packages/backend/convex", native, dryRun: true })).toMatchObject({ files: [], packages: [], holds: result.holds });
  });

  test("with no edit by hand, the clients type-check against Ember", () => {
    expect(["web", "mobile"].flatMap(typeErrors)).toEqual([]);
  });

  describe("the clients run against the converted backend", () => {
    const load = (path: string) => import(/* @vite-ignore */ join(dir, "apps", path)) as Promise<any>;
    const shown = (id: string) => t.screen.getByTestId(id).textContent;
    const press = (name: string) => t.act(async () => t.screen.getByText(name).click());
    const until = (check: () => void) => t.waitFor(check, { timeout: 10_000 });

    beforeAll(async () => {
      vi.stubEnv("VITE_CONVEX_URL", url);
      // One document for both runs: the library keeps the first.
      if (t) return;
      // (Not the `happy-dom` environment: esbuild and Miniflare want Node's own globals.)
      const window = new Window({ url: "http://localhost/" });
      for (const name of ["document", "HTMLElement", "HTMLIFrameElement", "Element", "Node", "MutationObserver"] as const) vi.stubGlobal(name, window[name as keyof Window]);
      vi.stubGlobal("window", Object.assign(window, { WebSocket, fetch }));
      t = await import("@testing-library/react");
    });

    test("over HTTP: `ConvexHttpClient`", async () => {
      const { seed } = await load("web/src/server.ts");
      const { shouted, notes } = await seed();
      expect([shouted, notes.map((n: { text: string; at: bigint }) => [n.text, n.at])]).toEqual(["OK", [["first", 1n], ["second", 1n], ["third", 1n]]]);
    });

    test("the hooks of `convex/react`", async () => {
      const { createApp } = await load("web/src/router.tsx");
      const { Board } = (await load("web/src/Board.tsx")) as { Board: ComponentType<{ lists: string[] }> };
      const { convex, Wrap } = createApp() as { convex: { close(): Promise<void> }; Wrap: ComponentType<{ children: ReactNode }> };
      const lists = ["inbox", "empty"];
      const view = t.render(createElement(Wrap, null, createElement(Board, { lists })));
      expect([shown("inbox"), shown("late"), shown("out"), shown("name")]).toEqual(["loading", "none", "false", "notes:list"]);
      await until(() => expect(shown("inbox")).toBe("first,second,third"));
      await until(() => expect([shown("page"), shown("each"), shown("connected")]).toEqual(["CanLoadMore first,second", "inbox:3 empty:0", "true"]));
      // The optimistic update is there at once, and the server's own takes its place.
      await press("add");
      expect(shown("inbox")).toBe("first,second,third,fourth");
      await until(() => expect(shown("added")).toBe("yes"));
      await press("more");
      await until(() => expect(shown("page")).toBe("Exhausted first,second,third,fourth"));
      await press("late");
      await until(() => expect(shown("late")).toBe("4"));
      await press("long");
      await until(() => expect(shown("said")).toBe("too_long true"));
      expect(shown("inbox")).toBe("first,second,third,fourth");
      await press("shout");
      await until(() => expect(shown("said")).toBe("HEY"));
      await press("once");
      await until(() => expect(shown("said")).toBe("0 found"));
      view.unmount();
      await convex.close();
    });

    test("`@convex-dev/react-query`, after a loader", async () => {
      const { createApp } = await load("web/src/router.tsx");
      const { Notes, Route } = await load("web/src/routes/notes.tsx");
      const { convex, queryClient, Wrap } = createApp();
      await Route.loader({ context: { queryClient } });
      const tree = (other?: string) => createElement(Wrap, null, createElement(Suspense, { fallback: "…" }, createElement(Notes, { other })));
      const view = t.render(tree());
      expect([shown("suspense"), shown("second")]).toEqual(["first,second,third,fourth", "pending"]);
      await press("rq");
      await until(() => expect(shown("suspense")).toBe("first,second,third,fourth,by React Query"));
      view.rerender(tree("empty"));
      await until(() => expect(shown("second")).toBe("0"));
      view.unmount();
      queryClient.clear();
      await convex.close();
    });

    test("the mobile client", async () => {
      const { createApp } = await load("mobile/src/App.tsx");
      const { convex, App } = createApp(url);
      const view = t.render(createElement(App));
      await until(() => expect(shown("phone")).toBe(""));
      await press("note");
      await until(() => expect(shown("phone")).toBe("from the phone"));
      await press("too long");
      await until(() => expect(shown("failed")).toBe("refused"));
      view.unmount();
      await convex.close();
    });
  });

  test("the Convex folder is where it was", () => {
    expect(existsSync(join(backend, "convex/notes.ts"))).toBe(true);
  });
});
