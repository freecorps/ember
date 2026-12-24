// Global indexes need a runtime that keeps them (#248, docs/design/routing.md §6): the bundled runtime's package.json
// `"ember": { "globalIndexes": n }`. Without it `ember deploy` and `ember dev` refuse a schema with one, codegen warns.
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { defineSchema, defineTable, v } from "@freecorps/ember-server";
import { afterAll, describe, expect, it } from "vitest";
import { globalRuntimeProblem, runtimeGlobalIndexes } from "../src/build.ts";
import { projectFrom, validateConfig } from "../src/config.ts";
import { deploy } from "../src/deploy/index.ts";
import { fakeAccount } from "./fake-account.ts";
import { TMP } from "./helpers.ts";

const root = join(TMP, `global-runtime-${process.pid}`);
afterAll(() => rmSync(root, { recursive: true, force: true }));

const table = () => defineTable({ email: v.string() });
const schema = defineSchema({ tables: { notes: table().index("by_email", ["email"]), identities: table().index("by_email", ["email"], { global: true }) } }).manifest;

function runtimeAt(name: string, ember: Record<string, unknown>) {
  const pkg = join(root, name, "node_modules", "@freecorps", "ember-runtime");
  mkdirSync(pkg, { recursive: true });
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "@freecorps/ember-runtime", version: "9.9.9", ember }));
  return join(root, name);
}

describe("the runtime's global-index marker", () => {
  it("is read from the bundled runtime, and this repository's has it", () => {
    const [withIt, without] = [runtimeAt("with", { globalIndexes: 1 }), runtimeAt("without", { dueIndexes: 1 })];
    expect([runtimeGlobalIndexes(withIt, withIt), runtimeGlobalIndexes(without, without)]).toEqual([1, null]);
    const repo = JSON.parse(readFileSync(join(import.meta.dirname, "../../runtime/package.json"), "utf8")) as { ember: object };
    expect(repo.ember).toMatchObject({ globalIndexes: 1 });
  });

  it("is required by a schema with { global: true }, and only by one", () => {
    expect(globalRuntimeProblem({ tables: { notes: schema.tables.notes } }, null)).toBeNull();
    expect(globalRuntimeProblem(schema, 1)).toBeNull();
    for (const none of [null, undefined]) expect(globalRuntimeProblem(schema, none)).toMatch(/\{ global: true \} on identities\.by_email\), but the bundled @freecorps\/ember-runtime does not keep them/);
  });

  it("ember deploy refuses without it, before uploading anything", async () => {
    const dir = join(root, "deploy");
    mkdirSync(dir, { recursive: true });
    const config = validateConfig({ project: "chat", compatibilityDate: "2026-10-01", environments: { prod: {} } });
    writeFileSync(join(dir, "ember.json"), JSON.stringify(config));
    const cf = fakeAccount({ namespaces: true, versions: true });
    const code = "export default { fetch() { return new Response('ok') } }";
    const run = (globalIndexes: number | null) =>
      deploy(projectFrom(dir, config), {
        env: "prod", token: "t", accountId: "acc", fetch: cf.fetchImpl, adminToken: "admin", log: () => {}, sleep: async () => {},
        prebuilt: { build: { code, entry: "entry.mjs", outFile: "index.js", bytes: code.length, sha256: "f".repeat(64), auth: null, directoryProtocol: 1, globalIndexes }, hasCrons: false, schemaVersion: "a".repeat(64), schema: schema as never },
      });
    await expect(run(null)).rejects.toThrow(/declares global indexes/);
    expect(cf.calls.filter((c) => c.method !== "GET")).toEqual([]);
    // Uploaded. No Worker answers here, so the index gets no build (deploy-global-indexes.test.ts has one).
    await expect(run(1)).rejects.toThrow("the new code is live and works, but identities.by_email has no build yet");
    expect(cf.calls.filter((c) => c.method === "PUT").map((c) => c.path)).toContain("/workers/scripts/ember-chat-prod");
  });
});
