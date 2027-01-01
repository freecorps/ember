// Which CI jobs have already passed with the very same inputs, so that a run does not repeat them (the `changes` job of ci.yml).
//
// A job is a function of its inputs: the files of the commit that `detectChanges` runs it for, one by one, among them every
// global file (bun.lock, ci.yml, scripts/, ...). Their paths and blob hashes make the job's key. `Check` stores the keys of the
// jobs that passed or failed in the artifact `ci-passes` of the run, and `changes` turns off a job that passed the last time
// it ran with its key. (A job that was cancelled may have hung: it counts as failed.) Every job first takes away its own right
// to read the other files (`lock`), so a file that a suite reads and ci-changes.mjs does not know about fails it, and does not
// leave it out one day.
// So a push that fixes one package runs that package again and not the rest, and a merge whose tree its pull request tested
// runs nothing twice.
//
// What always runs everything: the nightly run, one started by hand, and a release (`reuses`). What depends on more than the
// files (the runner's image, a clock, luck) shows there, and nightly.yml opens an issue when it fails. A pass of a fork's run is
// never used, and none is after a week. Any doubt runs the job.
//
// Pure Node ESM with zero dependencies, as ci-changes.mjs.
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, lstatSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { inflateRawSync } from "node:zlib";
import { BROWSER_PACKAGES, DEDICATED_TEST_PACKAGES, detectChanges, readWorkspaces, resolveCiFiles, ROOT, writeOutputs } from "./ci-changes.mjs";

export const ARTIFACT = "ci-passes";
/** A pass is not used after this long, although GitHub may still have it. */
const MAX_AGE_MS = 7 * 24 * 3_600_000;
/** How many of the latest runs are asked for theirs. */
const RUNS = 40;
/** How far the order of that list may be from the order of time. */
const ORDER_MS = 3_600_000;

/** Whether a run may leave out what passed. (A release calls ci.yml with the event of its tag, a push too.) */
export const reuses = ({ GITHUB_EVENT_NAME: event, GITHUB_REF: ref }) => event === "pull_request" || (event === "push" && ref === "refs/heads/main");

/** The jobs that run whole or not at all. `test_auth_models`, `test_browser` and `test_rest` run in parts (`parts`). */
const WHOLE = ["types", "pack", "test_runtime", "test_directory_model", "test_replicated_model", "test_gidx_model", "test_convex_corpus", "test_cli", "test_codemod", "test_auth", "test_auth_commands_model", "test_e2ee", "test_e2ee_example", "test_simulation"];
const AUTH_MODELS = ["test_auth_model", "test_auth_directory_model"];

/** What the plan of a run covers, as units: a whole job, one of the auth models, or one package of `rest` or `browser`. */
export function unitsOf(plan, packages) {
  const listed = (gate, names, all) => (plan[gate] ? (names === "" ? all : names.split(" ")).map((name) => `${gate}:${name}`) : []);
  return [
    ...[...WHOLE, ...AUTH_MODELS].filter((gate) => plan[gate]),
    ...listed("test_browser", plan.browser_packages, BROWSER_PACKAGES),
    ...listed("test_rest", plan.rest_packages, packages.filter((p) => p.hasTest && !DEDICATED_TEST_PACKAGES.has(p.name)).map((p) => p.name)),
  ];
}

/** The job of ci.yml that a unit is of. */
const jobOf = (unit) => (AUTH_MODELS.includes(unit) ? "test_auth_models" : unit.split(":")[0]);

/** What each file runs, by its path alone: worked out once for the packages of a commit. */
const unitsByFile = new WeakMap();
export function unitsFor(file, packages) {
  if (!unitsByFile.has(packages)) unitsByFile.set(packages, new Map());
  const known = unitsByFile.get(packages);
  if (!known.has(file)) known.set(file, unitsOf(detectChanges([file], packages), packages));
  return known.get(file);
}

/** The key of each unit. `files`: every file of the commit, as [path, mode and blob]. */
export function keysOf(files, packages, salt = "") {
  const hashes = new Map();
  for (const [file, blob] of [...files].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
    for (const unit of unitsFor(file, packages)) {
      if (!hashes.has(unit)) hashes.set(unit, createHash("sha256").update(`${salt}\n${unit}\n`));
      hashes.get(unit).update(`${file}\0${blob}\n`);
    }
  return Object.fromEntries([...hashes].map(([unit, hash]) => [unit, hash.digest("hex")]));
}

/** Every file of a commit or a tree (its trees are enough: no file has to be checked out). */
export function filesOf(commit = "HEAD", root = ROOT) {
  const out = execFileSync("git", ["ls-tree", "-r", "-z", "--format=%(path)%x09%(objectmode) %(objectname)", commit], { cwd: root, encoding: "utf8", maxBuffer: 1 << 28 });
  return out.split("\0").filter(Boolean).map((line) => {
    const tab = line.lastIndexOf("\t");
    return [line.slice(0, tab), line.slice(tab + 1)];
  });
}

/** The plan without the units that `passed` has under the same key, and these units with the run each passed in. */
export function withoutPassed(plan, keys, passed, packages) {
  const reused = {};
  const left = new Set();
  for (const unit of unitsOf(plan, packages)) {
    const run = keys[unit] === undefined ? undefined : passed.get(`${unit} ${keys[unit]}`);
    if (run === undefined) left.add(unit);
    else reused[unit] = run;
  }
  if (Object.keys(reused).length === 0) return { plan, reused };
  const names = (gate) => [...left].filter((unit) => unit.startsWith(`${gate}:`)).map((unit) => unit.slice(gate.length + 1)).join(" ");
  const next = { ...plan };
  for (const gate of [...WHOLE, ...AUTH_MODELS]) next[gate] = left.has(gate);
  next.test_auth_models = AUTH_MODELS.some((gate) => left.has(gate));
  next.browser_packages = names("test_browser");
  next.test_browser = next.browser_packages !== "";
  next.rest_packages = names("test_rest");
  next.test_rest = next.rest_packages !== "";
  next.reason = `${plan.reason}; ${Object.keys(reused).length} of ${Object.keys(reused).length + left.size} parts already passed with the same files`;
  return { plan: next, reused };
}

/** The keys by job: `Check` stores those of the jobs that passed, and only what this run runs is in here. */
export function keysByJob(plan, keys, packages) {
  const out = {};
  for (const unit of unitsOf(plan, packages)) if (keys[unit]) (out[jobOf(unit)] ??= {})[unit] = keys[unit];
  return out;
}

/** The first file of a ZIP archive of one file, as GitHub serves an artifact. */
export function unzipOne(zip) {
  const end = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 5, 6]));
  if (end < 0) throw new Error("not a ZIP archive");
  const entry = zip.readUInt32LE(end + 16);
  const [method, size, local] = [zip.readUInt16LE(entry + 10), zip.readUInt32LE(entry + 20), zip.readUInt32LE(entry + 42)];
  const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
  const data = zip.subarray(start, start + size);
  if (method === 0) return data;
  if (method === 8) return inflateRawSync(data);
  throw new Error(`a ZIP method that is not read here: ${method}`);
}

/** The artifacts to believe: of this repository's own branches, recent, and still there. */
export function trusted(artifacts, now) {
  return artifacts.filter((a) => a.name === ARTIFACT && !a.expired && a.workflow_run && a.workflow_run.head_repository_id === a.workflow_run.repository_id && now - Date.parse(a.created_at) < MAX_AGE_MS);
}

/** `unit key` → the run it passed in, of those whose latest result is a pass. A run whose artifact cannot be read says nothing. */
export async function fetchPassed({ api, repository, token, now = Date.now(), fetch = globalThis.fetch }) {
  const get = (url) => fetch(url, { headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "user-agent": "ember-ci" }, signal: AbortSignal.timeout(15_000) });
  const res = await get(`${api}/repos/${repository}/actions/artifacts?name=${ARTIFACT}&per_page=${RUNS}`);
  if (!res.ok) throw new Error(`the artifacts could not be listed: HTTP ${res.status}`);
  const { artifacts } = await res.json();
  const results = await Promise.all(
    trusted(artifacts, now).map(async (a) => {
      const stored = Date.parse(a.created_at);
      try {
        const zip = await get(a.archive_download_url);
        const { at, passes, failures } = JSON.parse(unzipOne(Buffer.from(await zip.arrayBuffer())).toString("utf8"));
        // "Re-run failed jobs" stores the run again, with the passes of its first attempt: a pass is as old as the plan it was
        // in, which such a re-run keeps, and a failure as new as the last time it was stored.
        if (!(at <= stored)) throw new Error("no time");
        return [{ time: at, run: a.workflow_run.id, passes: Object.entries(passes) }, { time: stored, failures: Object.entries(failures) }];
      } catch {
        // It may have been a failure of anything: nothing older counts.
        return [{ time: stored, unread: true }];
      }
    }),
  );
  // (In a full list, what is older than its oldest is not known, a failure neither. It is in the order of the ids, which is that
  // of the times but for uploads at the same moment.)
  const known = Math.max(now - MAX_AGE_MS, artifacts.length < RUNS ? 0 : Math.min(...artifacts.map((a) => Date.parse(a.created_at))) + ORDER_MS);
  const passed = new Map();
  for (const result of results.flat().sort((a, b) => a.time - b.time)) {
    if (result.unread) passed.clear();
    if (result.time > known) for (const [unit, key] of result.passes ?? []) passed.set(`${unit} ${key}`, result.run);
    for (const [unit, key] of result.failures ?? []) passed.delete(`${unit} ${key}`);
  }
  return passed;
}

/** The files of a commit that run none of `units`: what these units may not read. */
export function undeclared(files, packages, units) {
  return files.map(([file]) => file).filter((file) => !unitsFor(file, packages).some((unit) => units.has(unit)));
}

/**
 * Takes away the right to read the files that run none of `units`. Returns what gives it back.
 *
 * What this does not catch is a reader that goes on without the file. `tsgo -b` does, for a file that a tsconfig.json only includes: the
 * type checks of the examples leave out the tests of the packages they refer to. The job `types` checks those.
 */
export function lock(units, packages = readWorkspaces(), root = ROOT) {
  const locked = [];
  for (const file of undeclared(filesOf(), packages, units)) {
    const at = path.join(root, file);
    const stat = lstatSync(at, { throwIfNoEntry: false });
    // (Read before there is a test, by whoever installs and starts it.)
    if (!stat?.isFile() || path.basename(file) === "package.json") continue;
    chmodSync(at, 0);
    locked.push([at, stat.mode]);
  }
  console.log(`${locked.length} files that do not run ${[...units].join(", ")} cannot be read now (scripts/ci-passes.mjs)`);
  return () => locked.forEach(([at, mode]) => chmodSync(at, mode));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const packages = readWorkspaces();
  const [command, ...gates] = process.argv.slice(2);
  if (command === "lock") {
    // node scripts/ci-passes.mjs lock <job...>, with REST_PACKAGES and BROWSER_PACKAGES as the job has them.
    const plan = { ...Object.fromEntries(gates.map((gate) => [gate, true])), rest_packages: process.env.REST_PACKAGES ?? "", browser_packages: process.env.BROWSER_PACKAGES ?? "" };
    const units = new Set(unitsOf(plan, packages));
    if (gates.length === 0 || gates.some((gate) => ![...units].some((unit) => unit.split(":")[0] === gate))) throw new Error(`not a job: ${gates.join(" ")}`);
    lock(units, packages);
    process.exit(0);
  }
  if (command === "locked") {
    // node scripts/ci-passes.mjs locked <unit> <command...>: runs it with the right to read what runs that unit alone.
    const [unit, program, ...args] = gates;
    const all = { ...Object.fromEntries([...WHOLE, ...AUTH_MODELS, "test_browser", "test_rest"].map((gate) => [gate, true])), browser_packages: "", rest_packages: "" };
    if (!program || !unitsOf(all, packages).includes(unit)) throw new Error(`not a unit and a command: ${gates.join(" ")}`);
    const unlock = lock(new Set([unit]), packages);
    let status;
    try {
      ({ status } = spawnSync(program, args, { stdio: "inherit" }));
    } finally {
      unlock();
    }
    process.exit(status ?? 1);
  }
  let plan = detectChanges(resolveCiFiles(), packages);
  let [keys, reused] = [{}, {}];
  try {
    keys = keysOf(filesOf(), packages, process.env.ImageOS);
    const { GITHUB_API_URL: api, GITHUB_REPOSITORY: repository, GITHUB_TOKEN: token } = process.env;
    if (reuses(process.env) && token) ({ plan, reused } = withoutPassed(plan, keys, await fetchPassed({ api, repository, token }), packages));
  } catch (e) {
    console.log(`::warning::nothing is reused from earlier runs: ${e.message}`);
  }
  writeOutputs(plan, { keys: JSON.stringify({ at: Date.now(), jobs: keysByJob(plan, keys, packages) }), reused: JSON.stringify(reused) });
}
