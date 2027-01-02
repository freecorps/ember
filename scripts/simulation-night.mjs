// The #254 record comes from scheduled runs on main only. Never count a rerun in place of the original.
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

// Stay aligned with both the one-in-16 and one-in-32 probes. Keep the
// original run-number offset even when the number of jobs changes.
const million = 1_000_000;
const size = 40_000;
const jobs = million / size;

export function nightPart(run, part) {
  if (!Number.isSafeInteger(run) || run < 1 || (run + 1) * million > 2 ** 32 ||
      !Number.isInteger(part) || part < 1 || part > jobs)
    throw new Error("Invalid nightly simulation range");
  return { from: run * million + (part - 1) * size, seeds: size };
}

export function summarizeNight(run, parts, result) {
  const sorted = [...parts].sort((a, b) => a.from - b.from);
  const failures = sorted.flatMap((p) => p.bad.map((b) => b.seed));
  // Even the shortest successful application history retains the first final read and at least one event.
  const covered = ({ seeds, ops, events, counts }) => Number.isSafeInteger(ops) && ops >= seeds &&
    Number.isSafeInteger(events) && events >= seeds && counts["range cold"] === seeds && counts["range warm"] === 5 * seeds &&
    counts["range frozen history"] === seeds / 16 && counts["range registered patch"] === seeds / 16 &&
    counts["range preflight"] === seeds / 16 && counts["range narrow root"] === seeds / 16 && counts["range static group"] === seeds / 32 &&
    counts["range HTTP query"] === seeds / 16 && counts["range HTTP mutation"] === seeds / 16 &&
    counts["range derived query"] === seeds / 16 && counts["range app admission"] === seeds / 16 &&
    counts["range deployment inspection"] === seeds / 32 &&
    counts["range HTTP client"] === seeds / 32 &&
    counts["range static group RPC"] === seeds / 32 && counts["range fixed preflight"] === seeds / 32 &&
    counts["range fixed tenants"] === seeds / 16 && counts["range catalog inventory"] === seeds / 16 &&
    counts["range fixed RPC"] === seeds / 16 && counts["range refresh race"] === seeds / 16 &&
    counts["range stale"] === seeds && counts["range sparse cut"] === seeds && counts["range boundary change"] > 0 && counts["range epoch change"] > 0 &&
    counts["range boundary change"] + counts["range epoch change"] === seeds;
  const green = result === "success" && failures.length === 0 && sorted.length === jobs &&
    sorted.every((p, i) => {
      const expected = nightPart(run, i + 1);
      return p.from === expected.from && p.seeds === expected.seeds && covered(p);
    });
  const sum = (value) => sorted.reduce((n, p) => n + value(p), 0);
  return { green, failures, races: sum((p) => p.counts["range refresh race"] ?? 0),
    appAdmissions: sum((p) => p.counts["range app admission"] ?? 0),
    httpMutations: sum((p) => p.counts["range HTTP mutation"] ?? 0),
    httpQueries: sum((p) => p.counts["range HTTP query"] ?? 0),
    derivedQueries: sum((p) => p.counts["range derived query"] ?? 0),
    inspections: sum((p) => p.counts["range deployment inspection"] ?? 0),
    fixedPreflights: sum((p) => p.counts["range fixed preflight"] ?? 0),
    httpClients: sum((p) => p.counts["range HTTP client"] ?? 0),
    groupRpc: sum((p) => p.counts["range static group RPC"] ?? 0),
    groups: sum((p) => p.counts["range static group"] ?? 0),
    sparseCuts: sum((p) => p.counts["range sparse cut"] ?? 0),
    narrowRoots: sum((p) => p.counts["range narrow root"] ?? 0),
    preflights: sum((p) => p.counts["range preflight"] ?? 0),
    inventories: sum((p) => p.counts["range catalog inventory"] ?? 0),
    fixedTenants: sum((p) => p.counts["range fixed tenants"] ?? 0),
    fixedRpc: sum((p) => p.counts["range fixed RPC"] ?? 0),
    registered: sum((p) => p.counts["range registered patch"] ?? 0),
    frozen: sum((p) => p.counts["range frozen history"] ?? 0), seeds: sum((p) => p.seeds), ops: sum((p) => p.ops), stale: sum((p) => p.counts["range stale"] ?? 0), crashes: sum((p) => (p.counts.crash ?? 0) + (p.counts["crash that lost writes"] ?? 0)) };
}

if (process.argv[1] === fileURLToPath(import.meta.url) && process.argv[2] === "--part") {
  const part = Number(process.env.PART);
  const { from, seeds } = nightPart(Number(process.env.GITHUB_RUN_NUMBER), part);
  execFileSync("bun", ["run", "--cwd", "bench/simulation", "sim", "--seeds", String(seeds), "--from", String(from),
    "--json", `${process.env.RUNNER_TEMP}/simulation-${part}.json`], { stdio: "inherit" });
} else if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { GITHUB_RUN_ID: id, GITHUB_REPOSITORY: repo, GITHUB_RUN_NUMBER: run, GITHUB_SHA: sha, RESULT: result } = process.env;
  const gh = (...args) => execFileSync("gh", args, { encoding: "utf8" }).trim();
  const files = readdirSync("parts", { recursive: true }).filter((f) => /simulation-\d+\.json$/.test(f));
  const stats = summarizeNight(Number(run), files.map((f) => JSON.parse(readFileSync(`parts/${f}`, "utf8"))), result);
  const day = gh("api", `repos/${repo}/actions/runs/${id}`, "--jq", ".created_at[:10]");
  const marker = `<!-- simulation-${day.slice(0, 7)} -->`;
  const url = `https://github.com/${repo}/actions/runs/${id}`;
  const line = `- [${day}](${url}) · \`${sha.slice(0, 9)}\` · ${stats.green ? "green" : "failed or incomplete"} · ${stats.seeds} seeds · ${stats.ops} single-range operations · ${stats.crashes} crashes · ${stats.stale} four-range stale calls · ${stats.frozen} frozen history checks · ${stats.registered} registered patches · ${stats.fixedRpc} fixed RPC traces · ${stats.fixedTenants} multi-tenant fixed checks · ${stats.inventories} catalog inventory checks · ${stats.races} concurrent refresh probes · ${stats.preflights} local deployment checks · ${stats.groups} static group checks · ${stats.groupRpc} static group RPC traces · ${stats.fixedPreflights} fixed deployment checks · ${stats.inspections} deployment inspections · ${stats.derivedQueries} query binding checks · ${stats.httpQueries} HTTP query checks · ${stats.httpMutations} HTTP mutation checks · ${stats.httpClients} HTTP client traces · ${stats.appAdmissions} app admission checks · ${stats.narrowRoots} narrow root probes · ${stats.sparseCuts} sparse cut checks` +
    (stats.failures.length ? ` · failing seeds ${stats.failures.join(", ")}` : "");
  const path = `repos/${repo}/issues`;
  const comments = JSON.parse(gh("api", "--paginate", "--slurp", `${path}/254/comments?per_page=100`)).flat();
  const existing = comments.find((c) => c.user.login === "github-actions[bot]" && c.body.includes(marker));
  const header = `[gpt-6.3-astra] RESPONDING ON BEHALF OF HEITOR\n-----\n\n${marker}\n**Scheduled #234 runs · ${day.slice(0, 7)} UTC**\n`;
  if (!existing?.body.includes(url + ")")) {
    const target = existing ? `${path}/comments/${existing.id}` : `${path}/254/comments`;
    gh("api", target, "-X", existing ? "PATCH" : "POST", "-f", `body=${existing?.body ?? header}\n${line}`);
  }
  if (!stats.green) process.exitCode = 1;
}
