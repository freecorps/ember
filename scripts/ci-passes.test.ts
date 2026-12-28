import { describe, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { deflateRawSync } from "node:zlib";
import { BROWSER_PACKAGES, detectChanges, readWorkspaces, ROOT } from "./ci-changes.mjs";
import { fetchPassed, filesOf, keysByJob, keysOf, reuses, undeclared, unitsOf, unzipOne, withoutPassed } from "./ci-passes.mjs";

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
      "docs/design/contracts.md",
      "packages/convex-compat/README.md",
    ]) {
      expect(files.some(([f]) => f === file), file).toBe(true);
      const ran = [...unitsOf(detectChanges([file], packages), packages)].sort();
      expect(changed(edited(file)), file).toEqual(ran);
      expect(changed(edited(file, null)), `${file}, deleted`).toEqual(ran);
    }
    expect(changed(edited("packages/server/src/new-file.ts"))).toContain("test_runtime");
    expect(changed(edited("docs/PLAN.md"))).toEqual([]);
    expect(changed(edited("docs/design/contracts.md"))).toContain("test_auth");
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
  /** What a run stores. `at`: the hour of its plan, that of `artifact` unless it says so. */
  const stored = (passes: object, failures: object, at = "2026-12-28T00:30:00Z") => zip(JSON.stringify({ at: Date.parse(at), passes, failures }));
  const ask = (artifacts: object[], body: Buffer | number | Record<string, Buffer> = stored({ test_cli: "k" }, {})) =>
    fetchPassed({
      api: "https://api.test",
      repository: "o/r",
      token: "t",
      now,
      fetch: (async (url: string) => (url.includes("/actions/artifacts?") ? Response.json({ artifacts }) : typeof body === "number" ? new Response(null, { status: body }) : new Response(new Uint8Array(Buffer.isBuffer(body) ? body : body[url]!)))) as unknown as typeof fetch,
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

  test("the latest result of a key counts: a failure takes back an older pass, and a newer pass the failure", async () => {
    const at = (hour: number) => artifact({ created_at: `2026-12-28T0${hour}:00:00Z`, archive_download_url: `u${hour}` }, { id: hour });
    const passAt = (hour: number) => stored({ test_cli: "k", types: "t" }, {}, `2026-12-28T0${hour - 1}:30:00Z`);
    const fail = stored({}, { test_cli: "k" });
    // (GitHub lists the newest first; the order of the list does not matter.)
    for (const list of [[at(2), at(1)], [at(1), at(2)]]) {
      expect(await ask(list, { u1: passAt(1), u2: fail })).toEqual(new Map([["types t", 1]]));
      expect(await ask(list, { u1: fail, u2: passAt(2) })).toEqual(new Map([["types t", 2], ["test_cli k", 2]]));
      // Another key's failure says nothing of this one.
      expect(await ask(list, { u1: passAt(1), u2: stored({}, { test_cli: "other" }) })).toEqual(new Map([["types t", 1], ["test_cli k", 1]]));
      // One that cannot be read may have been a failure.
      expect(await ask(list, { u1: passAt(1), u2: Buffer.from("no archive") })).toEqual(new Map());
    }
  });

  test("a re-run of failed jobs neither takes back a newer failure nor makes its old passes new", async () => {
    const at = (day: number, run: number) => artifact({ created_at: `2026-12-${day}T09:00:00Z`, archive_download_url: `u${run}` }, { id: run });
    // Run 1 passed `types` on the 24th; run 2 failed it on the 26th; run 1 is stored again on the 27th, for `test_cli`.
    const again = stored({ types: "t", test_cli: "k" }, {}, "2026-12-24T09:00:00Z");
    expect(await ask([at(27, 1), at(26, 2)], { u1: again, u2: stored({}, { types: "t" }, "2026-12-26T08:00:00Z") })).toEqual(new Map([["test_cli k", 1]]));
    // A pass of eight days ago, stored again yesterday.
    expect(await ask([at(27, 1)], { u1: stored({ types: "t" }, {}, "2026-12-20T09:00:00Z") })).toEqual(new Map());
    // The re-run fails: newer than another run's pass in between.
    expect(await ask([at(27, 1), at(26, 2)], { u1: stored({}, { types: "t" }, "2026-12-24T09:00:00Z"), u2: stored({ types: "t" }, {}, "2026-12-26T08:00:00Z") })).toEqual(new Map());
    // Forty others in between, and the failure has left the list: what the list does not reach is not believed.
    const others = Array.from({ length: 39 }, (_, i) => artifact({ created_at: `2026-12-26T1${i % 10}:00:00Z`, archive_download_url: "other" }, { id: 100 + i }));
    expect(await ask([at(27, 1), ...others], { u1: again, other: stored({}, {}, "2026-12-26T08:00:00Z") })).toEqual(new Map());
    expect(await ask([at(27, 1), ...others.slice(1)], { u1: again, other: stored({}, {}, "2026-12-26T08:00:00Z") })).toEqual(new Map([["types t", 1], ["test_cli k", 1]]));
    // Nor what is only a little newer than its oldest: uploads of the same time are not in order.
    const minutes = (n: number) => fetchOf(new Date(Date.parse("2026-12-26T10:00:00Z") + n * 60_000).toISOString());
    const fetchOf = (at: string) => ask([artifact({ created_at: "2026-12-27T09:00:00Z", archive_download_url: "u1" }, { id: 1 }), ...others], { u1: stored({ types: "t" }, {}, at), other: stored({}, {}, "2026-12-26T08:00:00Z") });
    expect([await minutes(59), await minutes(61)]).toEqual([new Map(), new Map([["types t", 1]])]);
    // A time that is missing, or after the artifact's own, is not believed.
    for (const body of [zip(JSON.stringify({ passes: { types: "t" }, failures: {} })), stored({ types: "t" }, {}, "2026-12-27T10:00:00Z")]) expect(await ask([at(27, 1)], { u1: body })).toEqual(new Map());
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

describe("what a job may read", () => {
  test("the files that run it, and no other", () => {
    const hidden = (...units: string[]) => undeclared(files, packages, new Set(units)) as string[];
    expect(hidden("test_cli")).toContain("docs/design/contracts.md");
    expect(hidden("test_cli")).toContain("docs/migrate-from-convex.md");
    expect(hidden("test_codemod")).not.toContain("docs/migrate-from-convex.md");
    expect(hidden("test_auth")).toContain("packages/cli/src/index.ts");
    expect(hidden("test_auth")).not.toContain("docs/design/contracts.md");
    for (const unit of ["test_cli", "test_auth_model", "test_rest:@freecorps/ember-values"]) expect(hidden(unit)).not.toContain("bun.lock");
    // A union of two is what either may read.
    const [a, b] = [hidden("test_cli"), new Set(hidden("test_auth"))];
    expect(hidden("test_cli", "test_auth")).toEqual(a.filter((file) => b.has(file)));
  });

  test("a command that runs `locked` reads what runs its unit alone, ends as the command ends, and gives the rest back", () => {
    // In a repository of its own: a lock takes files away from whatever else runs in this one.
    const root = mkdtempSync(path.join(tmpdir(), "ci-locked-"));
    try {
      for (const script of ["ci-passes.mjs", "ci-changes.mjs"]) cpSync(path.join(ROOT, "scripts", script), path.join(root, "scripts", script));
      writeFileSync(path.join(root, "package.json"), JSON.stringify({ workspaces: ["packages/*"] }));
      for (const name of ["offline", "values"]) {
        mkdirSync(path.join(root, "packages", name, "test"), { recursive: true });
        writeFileSync(path.join(root, "packages", name, "package.json"), JSON.stringify({ name: `@freecorps/ember-${name}`, scripts: { test: "true" } }));
        writeFileSync(path.join(root, "packages", name, "test/a.test.ts"), "");
      }
      const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: root });
      git("init", "-q");
      git("add", ".");
      git("commit", "-qm", "all", "--no-gpg-sign");
      const run = (...args: string[]) => spawnSync("node", ["scripts/ci-passes.mjs", "locked", ...args], { cwd: root, encoding: "utf8" });
      const read = (name: string) => ["node", "-e", `require("node:fs").readFileSync("packages/${name}/test/a.test.ts")`];
      const offline = "test_browser:@freecorps/ember-offline";
      expect(run(offline, ...read("offline")).status).toBe(0);
      const refused = run(offline, ...read("values"));
      expect(refused.status).toBe(1);
      expect(refused.stderr).toContain("EACCES");
      expect(run("test_rest:@freecorps/ember-values", ...read("values")).status).toBe(0);
      expect(run(offline, "node", "-e", "process.exit(7)").status).toBe(7);
      // A program that is not there, or that a signal ends, is no pass.
      expect(run(offline, "no-such-program").status).toBe(1);
      expect(run(offline, "node", "-e", 'process.kill(process.pid, "SIGKILL")').status).toBe(1);
      for (const name of ["offline", "values"]) expect(readFileSync(path.join(root, "packages", name, "test/a.test.ts"), "utf8")).toBe("");
      // A name that is no unit would take everything away.
      for (const wrong of [["test_browser", "true"], ["test_browser:@freecorps/ember-values", "true"], ["test_cli"]]) {
        const { status, stderr } = run(...wrong);
        expect(status).toBe(1);
        expect(stderr).toContain("not a unit and a command");
      }
    } finally {
      rmSync(root, { recursive: true });
    }
  });

  test("every job of ci.yml that has a key takes away the rest", () => {
    const yml = readFileSync(path.join(ROOT, ".github/workflows/ci.yml"), "utf8");
    const jobs = [...yml.matchAll(/\n {2}([a-z_0-9]+):\n([\s\S]*?)(?=\n {2}[a-z_0-9]+:\n|$)/g)].filter(([, , body]) => body!.includes("./.github/actions/setup"));
    expect(jobs.map(([, name]) => name).sort()).toEqual(Object.keys(keysByJob(full, keys, packages)).sort());
    for (const [, name, body] of jobs) {
      if (name === "test_browser") {
        // Each suite of it alone, and it runs nothing else.
        const suites = [...body!.matchAll(/^ {10}suite (\S+) bun run --cwd /gm)].map((m) => m[1]!);
        expect(suites.sort()).toEqual([...BROWSER_PACKAGES].sort());
        expect(body).toContain('node scripts/ci-passes.mjs locked "test_browser:$1" "${@:2}"');
        expect([...body!.matchAll(/\bbun run\b/g)].length).toBe(suites.length);
        continue;
      }
      const locks = [...body!.matchAll(/run: node scripts\/ci-passes\.mjs lock ([a-z_0-9 ]+)/g)];
      expect(locks.length, name).toBe(1);
      expect(locks[0]![1]!.split(" "), name).toEqual(name === "test_auth_models" ? ["test_auth_model", "test_auth_directory_model"] : [name!]);
      // Before the first thing that the job tests.
      expect(body!.indexOf("ci-passes.mjs lock"), name).toBeLessThan(body!.search(/run: (bun|\$\{\{ matrix\.run|node scripts\/run-rest)|run: \|/));
    }
  });
});

test("`Check` stores the keys of the jobs that passed, and of those that failed (the script of ci.yml)", () => {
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
    const byJob = JSON.stringify({ at: 5, jobs: keysByJob(plan, keys, packages) });
    const { test_cli, "test_rest:@freecorps/ember-email": email, "test_rest:@freecorps/ember-flags": flags } = keys;
    expect(store({ changes: { result: "success", outputs: { keys: byJob } }, test_cli: { result: "success" }, test_rest: { result: "success" }, types: { result: "failure" }, pack: { result: "cancelled" }, test_auth: { result: "skipped" } })).toEqual({
      at: 5,
      passes: { test_cli, "test_rest:@freecorps/ember-email": email, "test_rest:@freecorps/ember-flags": flags },
      // (What the plan has and did not pass, whatever the reason: a job that was skipped by a cancelled re-run too.)
      failures: Object.fromEntries(unitsOf(plan, packages).filter((unit) => unit !== "test_cli" && !unit.startsWith("test_rest:")).map((unit) => [unit, keys[unit]])),
    });
    expect(store({ changes: { result: "failure", outputs: {} } })).toEqual({ at: 0, passes: {}, failures: {} });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
