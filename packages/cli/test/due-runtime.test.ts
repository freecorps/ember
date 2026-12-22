// Due indexes need a runtime that delivers them (#247, docs/design/due-indexes.md §6.1): the bundled
// @freecorps/ember-runtime's package.json `"ember": { "dueIndexes": n }` (set by the first runtime with due-index
// support), read by the build; `ember deploy` and `ember dev` refuse a schema with `.due()` without it, codegen warns.
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { dueRuntimeProblem, runtimeDueIndexes } from "../src/build.ts";
import { projectFrom, validateConfig } from "../src/config.ts";
import { deploy, type DeployOptions } from "../src/deploy/index.ts";
import { fakeAccount } from "./fake-account.ts";
import { TMP } from "./helpers.ts";

const root = join(TMP, `due-runtime-${process.pid}`);
afterAll(() => rmSync(root, { recursive: true, force: true }));

const DUE_SCHEMA = { tables: { notes: { indexes: [] }, sessions: { indexes: [], due: [{ index: "by_expiresAt", field: "expiresAt", batch: 100, fn: "sessions:expire", binding: "sessions.by_expiresAt#00000000" }] } } };

function runtimeAt(dir: string, ember: Record<string, unknown> | undefined) {
  const pkg = join(dir, "node_modules", "@freecorps", "ember-runtime");
  mkdirSync(pkg, { recursive: true });
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "@freecorps/ember-runtime", version: "9.9.9", ...(ember ? { ember } : {}) }));
  return dir;
}

describe("the runtime's due-index marker", () => {
  it("is read from the bundled runtime's package.json", () => {
    const withIt = runtimeAt(join(root, "with"), { dueIndexes: 1 });
    const without = runtimeAt(join(root, "without"), { directoryProtocol: 1 });
    expect(runtimeDueIndexes(withIt, withIt)).toBe(1);
    expect(runtimeDueIndexes(without, without)).toBeNull();
  });

  it("is set by this repository's runtime, which delivers due rows (slice 2)", () => {
    const repo = join(import.meta.dirname, "..", "..", "runtime");
    expect(JSON.parse(readFileSync(join(repo, "package.json"), "utf8"))).toMatchObject({ ember: { dueIndexes: 1 } });
  });

  it("is required by a schema with .due(), and only by one", () => {
    expect(dueRuntimeProblem({ tables: { notes: { indexes: [] } } }, null)).toBeNull();
    expect(dueRuntimeProblem(DUE_SCHEMA, 1)).toBeNull();
    expect(dueRuntimeProblem(DUE_SCHEMA, null)).toBe(
      'schema.ts declares due indexes (.due() on sessions.by_expiresAt), but the bundled @freecorps/ember-runtime does not deliver them (its package.json has no "ember": { "dueIndexes" }): their rows would never be delivered. Upgrade @freecorps/ember-runtime to a version with due indexes, or remove the .due() calls.',
    );
    expect(dueRuntimeProblem(DUE_SCHEMA, undefined)).toMatch(/does not deliver them/);
  });

  it("ember deploy refuses .due() on a runtime without it, before uploading anything", async () => {
    const dir = join(root, "deploy");
    mkdirSync(dir, { recursive: true });
    const config = validateConfig({ project: "chat", compatibilityDate: "2026-10-01", environments: { prod: {} } });
    writeFileSync(join(dir, "ember.json"), JSON.stringify(config));
    const project = projectFrom(dir, config);
    const cf = fakeAccount({ namespaces: true, versions: true });
    const CODE = "export default { fetch() { return new Response('ok') } }";
    const prebuilt = (dueIndexes: number | null): NonNullable<DeployOptions["prebuilt"]> => ({
      build: { code: CODE, entry: "entry.mjs", outFile: "index.js", bytes: CODE.length, sha256: "f".repeat(64), auth: null, directoryProtocol: 1, dueIndexes },
      hasCrons: false,
      schemaVersion: "a".repeat(64),
      schema: DUE_SCHEMA as never,
    });
    const run = (dueIndexes: number | null) => deploy(project, { env: "prod", token: "t", accountId: "acc", fetch: cf.fetchImpl, adminToken: "admin", prebuilt: prebuilt(dueIndexes), log: () => {} });
    await expect(run(null)).rejects.toThrow(/declares due indexes \(\.due\(\) on sessions\.by_expiresAt\), but the bundled @freecorps\/ember-runtime does not deliver them/);
    expect(cf.calls.filter((c) => c.method === "POST" && /\/workers\/scripts\//.test(c.path))).toEqual([]);
    // With the marker, the deploy goes past the check (whatever the fake account then answers).
    const after = await run(1).then(
      () => "deployed",
      (e: Error) => e.message,
    );
    expect(after).not.toMatch(/due indexes/);
  });
});
