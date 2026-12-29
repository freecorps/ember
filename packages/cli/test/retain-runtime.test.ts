// `.retain()` needs a runtime that has the archive (#222, docs/design/cold-tier.md §7.7): the bundled runtime's package.json
// `"ember": { "coldRows": n }`. Without it `ember deploy` and `ember dev` refuse a schema with one, codegen warns.
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { defineSchema, defineTable, v } from "@freecorps/ember-server";
import { afterAll, expect, it } from "vitest";
import { retainRuntimeProblem, runtimeColdRows } from "../src/build.ts";
import { projectFrom, validateConfig } from "../src/config.ts";
import { deploy } from "../src/deploy/index.ts";
import { fakeAccount } from "./fake-account.ts";
import { TMP } from "./helpers.ts";

const root = join(TMP, `retain-runtime-${process.pid}`);
afterAll(() => rmSync(root, { recursive: true, force: true }));

const table = () => defineTable({ closedAt: v.number() }).index("by_closed", ["closedAt"]);
const schema = defineSchema({ tables: { notes: table(), orders: table().retain({ hot: "30d", by: "closedAt" }) } }).manifest;

it("is read from the bundled runtime, this repository's has it, and only a schema with .retain() needs it", () => {
  const at = (name: string, ember: object) => {
    const pkg = join(root, name, "node_modules", "@freecorps", "ember-runtime");
    mkdirSync(pkg, { recursive: true });
    writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "@freecorps/ember-runtime", version: "9.9.9", ember }));
    return runtimeColdRows(join(root, name), join(root, name));
  };
  expect([at("with", { coldRows: 1 }), at("without", { dueIndexes: 1 })]).toEqual([1, null]);
  expect((JSON.parse(readFileSync(join(import.meta.dirname, "../../runtime/package.json"), "utf8")) as { ember: object }).ember).toMatchObject({ coldRows: 1 });
  expect([retainRuntimeProblem({ tables: { notes: schema.tables.notes } }, null), retainRuntimeProblem(schema, 1)]).toEqual([null, null]);
  expect(retainRuntimeProblem(schema, undefined)).toMatch(/\.retain\(\) on orders, but the bundled @freecorps\/ember-runtime has no archive/);
});

it("ember deploy refuses without it, before uploading anything", async () => {
  const dir = join(root, "deploy");
  mkdirSync(dir, { recursive: true });
  const config = validateConfig({ project: "chat", compatibilityDate: "2026-10-01", environments: { prod: {} } });
  writeFileSync(join(dir, "ember.json"), JSON.stringify(config));
  const cf = fakeAccount({ namespaces: true, versions: true });
  const code = "export default { fetch() { return new Response('ok') } }";
  const run = (coldRows: number | null) =>
    deploy(projectFrom(dir, config), {
      env: "prod", token: "t", accountId: "acc", fetch: cf.fetchImpl, adminToken: "admin", log: () => {}, sleep: async () => {},
      prebuilt: { build: { code, entry: "entry.mjs", outFile: "index.js", bytes: code.length, sha256: "f".repeat(64), auth: null, directoryProtocol: 1, coldRows }, hasCrons: false, schemaVersion: "a".repeat(64), schema: schema as never },
    });
  await expect(run(null)).rejects.toThrow(/\.retain\(\) on orders/);
  expect(cf.calls.filter((c) => c.method !== "GET")).toEqual([]);
  await run(1);
  expect(cf.calls.filter((c) => c.method === "PUT").map((c) => c.path)).toContain("/workers/scripts/ember-chat-prod");
});
