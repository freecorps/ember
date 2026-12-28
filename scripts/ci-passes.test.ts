import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { deflateRawSync } from "node:zlib";
import { detectChanges, readWorkspaces, ROOT } from "./ci-changes.mjs";
import { fetchPassed, filesOf, keysByJob, keysOf, reuses, unitsOf, unzipOne, withoutPassed } from "./ci-passes.mjs";

const packages = readWorkspaces();
const files = filesOf() as Array<[string, string]>;
const keys = keysOf(files, packages) as Record<string, string>;
const full = detectChanges(null, packages);
const RUN = 77;
/** The passes of a run that ran all units of `keys`. */
const passedIn = (k: Record<string, string>) => new Map(Object.entries(k).map(([unit, key]) => [`${unit} ${key}`, RUN]));
/** The keys after a file has other contents (or is new, or is gone). */
const edited = (file: string, blob: string | null = "100644 edited") => keysOf([...files.filter(([f]) => f !== file), ...(blob === null ? [] : [[file, blob]])], packages) as Record<string, string>;
const changed = (k: Record<string, string>) => [...new Set([...Object.keys(keys), ...Object.keys(k)])].filter((unit) => keys[unit] !== k[unit]).sort();

/** A ZIP archive of one file, as `upload-artifact` makes them (sizes after the data, a data descriptor). */
function zip(text: string, method: 0 | 8 = 8): Buffer {
  const name = Buffer.from("ci-passes.json");
  const data = method === 8 ? deflateRawSync(Buffer.from(text)) : Buffer.from(text);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(8, 6);
  local.writeUInt16LE(method, 8);
  local.writeUInt16LE(name.length, 26);
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(method, 10);
  central.writeUInt32LE(data.length, 20);
  central.writeUInt32LE(Buffer.byteLength(text), 24);
  central.writeUInt16LE(name.length, 28);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(46 + name.length, 12);
  end.writeUInt32LE(30 + name.length + data.length, 16);
  return Buffer.concat([local, name, data, central, name, end]);
}

describe("the key of a job", () => {
  test("every part of a full run has one", () => {
    expect(Object.keys(keys).sort()).toEqual([...unitsOf(full, packages)].sort());
  });

  test("changes with each file that the job runs for, and with no other", () => {
    for (const file of [
      "bun.lock",
      ".github/workflows/ci.yml",
      "packages/server/src/index.ts",
      "packages/runtime/test/answers.test.ts",
      "packages/cli/test/migrate-roots.test.ts",
      "packages/email/src/component.ts",
      "packages/auth/src/adapter.ts",
      "packages/runtime/src/shard.ts",
      "packages/email/README.md",
      "docs/PLAN.md",
    ]) {
      expect(files.some(([f]) => f === file), file).toBe(true);
      const ran = [...unitsOf(detectChanges([file], packages), packages)].sort();
      expect(changed(edited(file)), file).toEqual(ran);
      expect(changed(edited(file, null)), `${file}, deleted`).toEqual(ran);
    }
    expect(changed(edited("packages/server/src/new-file.ts"))).toContain("test_runtime");
    expect(changed(edited("docs/PLAN.md"))).toEqual([]);
  });

  test("changes when a file moves, and with the mode of a file", () => {
    const [file, blob] = files.find(([f]) => f === "packages/runtime/src/shard.ts")!;
    expect(changed(keysOf([...files.filter(([f]) => f !== file), ["packages/runtime/src/shard2.ts", blob]], packages) as Record<string, string>)).toContain("test_runtime");
    expect(changed(edited(file, blob.replace("100644", "100755")))).toContain("test_runtime");
  });

  test("does not depend on the order of the files, and does on the image of the runner", () => {
    expect(keysOf([...files].reverse(), packages)).toEqual(keys);
    expect(keysOf(files, packages, "ubuntu26").test_cli).not.toBe(keys.test_cli);
  });
});

describe("what is left of a run", () => {
  test("nothing, when all of it passed with the same files", () => {
    const { plan, reused } = withoutPassed(full, keys, passedIn(keys), packages);
    expect(unitsOf(plan, packages)).toEqual([]);
    expect(Object.keys(reused).sort()).toEqual(Object.keys(keys).sort());
    for (const [gate, on] of Object.entries(plan)) if (gate === "types" || gate === "pack" || gate.startsWith("test_")) expect(on, gate).toBe(false);
  });

  test("the whole of it, when nothing passed", () => {
    expect(withoutPassed(full, keys, new Map(), packages)).toEqual({ plan: full, reused: {} });
  });

  test("exactly the parts whose files changed since", () => {
    for (const file of ["packages/email/src/component.ts", "packages/auth/src/adapter.ts", "packages/runtime/test/answers.test.ts", "bun.lock"]) {
      const { plan } = withoutPassed(full, edited(file), passedIn(keys), packages);
      expect([...unitsOf(plan, packages)].sort(), file).toEqual([...unitsOf(detectChanges([file], packages), packages)].sort());
      expect(plan.test_auth_models, file).toBe(plan.test_auth_model || plan.test_auth_directory_model);
    }
  });

  test("never more than the run had, and a part without a key stays", () => {
    const small = detectChanges(["packages/email/src/component.ts"], packages);
    const { plan } = withoutPassed(small, edited("bun.lock"), passedIn(keys), packages);
    expect([...unitsOf(plan, packages)].sort()).toEqual([...unitsOf(small, packages)].sort());
    const { test_cli: _none, ...others } = keys;
    expect(unitsOf(withoutPassed(full, others, passedIn(keys), packages).plan, packages)).toEqual(["test_cli"]);
  });

  test("a job that this file does not know always runs", () => {
    expect(withoutPassed({ ...full, test_new: true }, keys, passedIn(keys), packages).plan).toMatchObject({ test_new: true, test_cli: false });
  });
});

describe("whose passes count", () => {
  const now = Date.parse("2026-12-28T12:00:00Z");
  const artifact = (over: object = {}, run: object = {}) => ({ name: "ci-passes", expired: false, created_at: "2026-12-28T10:00:00Z", archive_download_url: "https://api.test/zip", workflow_run: { id: RUN, repository_id: 1, head_repository_id: 1, ...run }, ...over });
  const ask = (artifacts: object[], body: Buffer | number = zip(JSON.stringify({ passes: { test_cli: "k" } }))) =>
    fetchPassed({
      api: "https://api.test",
      repository: "o/r",
      token: "t",
      now,
      fetch: (async (url: string) => (url.includes("/actions/artifacts?") ? Response.json({ artifacts }) : typeof body === "number" ? new Response(null, { status: body }) : new Response(new Uint8Array(body)))) as unknown as typeof fetch,
    });

  test("this repository's, of the last week", async () => {
    expect(await ask([artifact()])).toEqual(new Map([["test_cli k", RUN]]));
  });

  test("not a fork's, an old one, an expired one, or one of another name", async () => {
    for (const a of [artifact({}, { head_repository_id: 2 }), artifact({}, { head_repository_id: null }), artifact({ workflow_run: null }), artifact({ created_at: "2026-12-20T10:00:00Z" }), artifact({ created_at: "?" }), artifact({ expired: true }), artifact({ name: "other" })])
      expect(await ask([a])).toEqual(new Map());
  });

  test("one that cannot be read says nothing", async () => {
    for (const body of [404, zip("{"), zip("{}"), Buffer.from("no archive")]) expect(await ask([artifact()], body)).toEqual(new Map());
  });

  test("only runs of a pull request and of main reuse them: not a release's tag, the nightly run, or one by hand", () => {
    expect(reuses({ GITHUB_EVENT_NAME: "pull_request", GITHUB_REF: "refs/pull/1/merge" })).toBe(true);
    expect(reuses({ GITHUB_EVENT_NAME: "push", GITHUB_REF: "refs/heads/main" })).toBe(true);
    for (const [GITHUB_EVENT_NAME, GITHUB_REF] of [["push", "refs/tags/v1.0.0"], ["schedule", "refs/heads/main"], ["workflow_dispatch", "refs/heads/main"]]) expect(reuses({ GITHUB_EVENT_NAME, GITHUB_REF })).toBe(false);
  });

  test("an archive's file is read whole, compressed or not", () => {
    const text = JSON.stringify({ passes: keys });
    for (const method of [0, 8] as const) expect(unzipOne(zip(text, method)).toString()).toBe(text);
  });
});

test("`Check` stores the keys of the jobs that passed, and of no other (the script of ci.yml)", () => {
  const yml = readFileSync(path.join(ROOT, ".github/workflows/ci.yml"), "utf8");
  const script = /- name: Collect what passed[\s\S]*?run: \|\n([\s\S]*?)\n {6}- name:/.exec(yml)![1]!;
  const dir = mkdtempSync(path.join(tmpdir(), "ci-passes-"));
  try {
    writeFileSync(path.join(dir, "s.sh"), script);
    const store = (needs: object) => {
      execFileSync("bash", ["-e", "s.sh"], { cwd: dir, env: { ...process.env, RESULTS: JSON.stringify(needs) } });
      return JSON.parse(readFileSync(path.join(dir, "ci-passes.json"), "utf8")) as unknown;
    };
    const plan = { ...full, test_rest: true, rest_packages: "@freecorps/ember-email @freecorps/ember-flags" };
    const byJob = JSON.stringify(keysByJob(plan, keys, packages));
    const { test_cli, "test_rest:@freecorps/ember-email": email, "test_rest:@freecorps/ember-flags": flags } = keys;
    expect(store({ changes: { result: "success", outputs: { keys: byJob } }, test_cli: { result: "success" }, test_rest: { result: "success" }, types: { result: "failure" }, pack: { result: "cancelled" }, test_auth: { result: "skipped" } })).toEqual({
      passes: { test_cli, "test_rest:@freecorps/ember-email": email, "test_rest:@freecorps/ember-flags": flags },
    });
    expect(store({ changes: { result: "failure", outputs: {} } })).toEqual({ passes: {} });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
