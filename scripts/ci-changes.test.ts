import { describe, expect, test } from "bun:test";
import { detectChanges, readWorkspaces } from "./ci-changes.mjs";
import { shardWorkspaces } from "./run-rest-tests.mjs";

const workspaces = readWorkspaces();

describe("ci-changes", () => {
  test("docs and markdown-only PRs skip all heavy jobs", () => {
    const r = detectChanges(["docs/PLAN.md", "README.md", "examples/e2ee/README.md", "AGENTS.md"], workspaces);
    expect(r.all).toBe(false);
    expect(r.types).toBe(false);
    expect(r.pack).toBe(false);
    expect(r.test_runtime).toBe(false);
    expect(r.test_cli).toBe(false);
    expect(r.test_auth).toBe(false);
    expect(r.test_e2ee).toBe(false);
    expect(r.test_e2ee_example).toBe(false);
    expect(r.test_browser).toBe(false);
    expect(r.test_rest).toBe(false);
  });

  test("LICENSE or publishable package README changes trigger pack only", () => {
    for (const file of ["LICENSE", "packages/e2ee/README.md"]) {
      const r = detectChanges([file], workspaces);
      expect(r.all).toBe(false);
      expect(r.pack).toBe(true);
      expect(r.types).toBe(false);
      expect(r.test_runtime).toBe(false);
      expect(r.test_e2ee).toBe(false);
      expect(r.test_rest).toBe(false);
    }
  });

  test("a leaf component change runs types, pack, that package in rest, and cli (reads its schema)", () => {
    const r = detectChanges(["packages/flags/src/index.ts"], workspaces);
    expect(r.all).toBe(false);
    expect(r.types).toBe(true);
    expect(r.pack).toBe(true);
    expect(r.test_runtime).toBe(false);
    expect(r.test_cli).toBe(true);
    expect(r.affected).not.toContain("@freecorps/ember-cli");
    expect(r.test_auth).toBe(false);
    expect(r.test_e2ee).toBe(false);
    expect(r.test_e2ee_example).toBe(false);
    expect(r.test_browser).toBe(false);
    expect(r.test_rest).toBe(true);
    expect(r.rest_packages).toBe("@freecorps/ember-flags");
  });

  test("an e2ee change triggers e2ee, browser (e2ee browser tests), e2ee example, cli (dynamic load), and pack", () => {
    const r = detectChanges(["packages/e2ee/src/keys.ts"], workspaces);
    expect(r.all).toBe(false);
    expect(r.types).toBe(true);
    expect(r.pack).toBe(true);
    expect(r.test_e2ee).toBe(true);
    expect(r.test_e2ee_example).toBe(true);
    expect(r.test_browser).toBe(true);
    expect(r.browser_packages).toContain("@freecorps/ember-e2ee");
    expect(r.test_cli).toBe(true);
    expect(r.test_runtime).toBe(false);
    expect(r.test_auth).toBe(false);
  });

  test("an apps/dashboard change triggers browser, cli (bundles dashboard), pack, and files-auth-jobs", () => {
    const r = detectChanges(["apps/dashboard/src/worker.ts"], workspaces);
    expect(r.all).toBe(false);
    expect(r.types).toBe(true);
    expect(r.pack).toBe(true);
    expect(r.test_browser).toBe(true);
    expect(r.browser_packages).toBe("@freecorps/ember-dashboard");
    expect(r.test_cli).toBe(true);
    expect(r.test_rest).toBe(true);
    expect(r.rest_packages).toContain("@freecorps/ember-example-files-auth-jobs");
    expect(r.test_e2ee).toBe(false);
  });

  test("a server-only change runs the dashboard suite (its tests import packages/server/src/limits.ts)", () => {
    const r = detectChanges(["packages/server/src/limits.ts"], workspaces);
    expect(r.all).toBe(false);
    expect(r.tested).toContain("@freecorps/ember-dashboard");
    expect(r.test_browser).toBe(true);
    expect(r.browser_packages.split(" ")).toContain("@freecorps/ember-dashboard");
  });

  test("an example-only change runs cli (reads its schema) but skips pack and unrelated packages", () => {
    const r = detectChanges(["examples/chat/ember/messages.ts"], workspaces);
    expect(r.all).toBe(false);
    expect(r.types).toBe(true);
    expect(r.pack).toBe(false);
    expect(r.test_rest).toBe(true);
    expect(r.rest_packages).toBe("@freecorps/ember-example-chat");
    expect(r.test_cli).toBe(true);
    expect(r.test_e2ee_example).toBe(false);
    expect(r.test_runtime).toBe(false);
    expect(r.test_e2ee).toBe(false);
  });

  test("root / workflow / script files fail open and run everything", () => {
    for (const file of ["package.json", "bun.lock", "vitest.shared.mjs", ".github/workflows/ci.yml", "scripts/build.ts"]) {
      const r = detectChanges([file], workspaces);
      expect(r.all).toBe(true);
      expect(r.types).toBe(true);
      expect(r.pack).toBe(true);
      expect(r.test_runtime).toBe(true);
      expect(r.test_e2ee).toBe(true);
      expect(r.rest_packages).toBe("");
    }
  });

  test("null file list (push to main / workflow_call / unresolved diff) fails open", () => {
    const r = detectChanges(null, workspaces);
    expect(r.all).toBe(true);
    expect(r.test_runtime).toBe(true);
    expect(r.test_rest).toBe(true);
    expect(r.rest_packages).toBe("");
  });

  test("a file under a deleted workspace manifest fails open", () => {
    const withoutFlags = workspaces.filter((w) => w.name !== "@freecorps/ember-flags");
    const r = detectChanges(["packages/flags/package.json", "packages/flags/src/index.ts"], withoutFlags);
    expect(r.all).toBe(true);
    expect(r.test_rest).toBe(true);
    expect(r.rest_packages).toBe("");
  });
});

describe("shardWorkspaces", () => {
  test("partitions every workspace cleanly across 2 shards with no duplicates or drops", () => {
    const testable = workspaces.filter((w) => w.hasTest);
    const s1 = shardWorkspaces(testable, 1, 2).map((w) => w.name);
    const s2 = shardWorkspaces(testable, 2, 2).map((w) => w.name);
    expect(s1.length).toBeGreaterThan(0);
    expect(s2.length).toBeGreaterThan(0);
    expect(new Set([...s1, ...s2]).size).toBe(testable.length);
    expect(s1.length + s2.length).toBe(testable.length);
  });
});
