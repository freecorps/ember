// The #254 record comes from scheduled runs on main only. Never count a rerun in place of the original.
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export function summarizeNight(run, parts, result) {
  const sorted = [...parts].sort((a, b) => a.from - b.from);
  const failures = sorted.flatMap((p) => p.bad.map((b) => b.seed));
  // Even the shortest successful application history retains the first final read and at least one event.
  const covered = ({ seeds, ops, events, counts }) => Number.isSafeInteger(ops) && ops >= seeds &&
    Number.isSafeInteger(events) && events >= seeds && counts["range cold"] === seeds && counts["range warm"] === 5 * seeds &&
    counts["range frozen history"] === seeds / 16 && counts["range registered patch"] === seeds / 16 &&
    counts["range preflight"] === seeds / 16 && counts["range static group"] === seeds / 32 &&
    counts["range static group RPC"] === seeds / 32 &&
    counts["range fixed RPC"] === seeds / 16 && counts["range refresh race"] === seeds / 16 &&
    counts["range stale"] === seeds && counts["range boundary change"] > 0 && counts["range epoch change"] > 0 &&
    counts["range boundary change"] + counts["range epoch change"] === seeds;
  const green = result === "success" && failures.length === 0 && sorted.length === 10 &&
    sorted.every((p, i) => p.from === run * 1000000 + i * 100000 && p.seeds === 100000 && covered(p));
  const sum = (value) => sorted.reduce((n, p) => n + value(p), 0);
  return { green, failures, races: sum((p) => p.counts["range refresh race"] ?? 0),
    groupRpc: sum((p) => p.counts["range static group RPC"] ?? 0),
    groups: sum((p) => p.counts["range static group"] ?? 0),
    preflights: sum((p) => p.counts["range preflight"] ?? 0),
    fixedRpc: sum((p) => p.counts["range fixed RPC"] ?? 0),
    registered: sum((p) => p.counts["range registered patch"] ?? 0),
    frozen: sum((p) => p.counts["range frozen history"] ?? 0), seeds: sum((p) => p.seeds), ops: sum((p) => p.ops), stale: sum((p) => p.counts["range stale"] ?? 0), crashes: sum((p) => (p.counts.crash ?? 0) + (p.counts["crash that lost writes"] ?? 0)) };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { GITHUB_RUN_ID: id, GITHUB_REPOSITORY: repo, GITHUB_RUN_NUMBER: run, GITHUB_SHA: sha, RESULT: result } = process.env;
  const gh = (...args) => execFileSync("gh", args, { encoding: "utf8" }).trim();
  const files = readdirSync("parts", { recursive: true }).filter((f) => /simulation-\d+\.json$/.test(f));
  const stats = summarizeNight(Number(run), files.map((f) => JSON.parse(readFileSync(`parts/${f}`, "utf8"))), result);
  const day = gh("api", `repos/${repo}/actions/runs/${id}`, "--jq", ".created_at[:10]");
  const marker = `<!-- simulation-${day.slice(0, 7)} -->`;
  const url = `https://github.com/${repo}/actions/runs/${id}`;
  const line = `- [${day}](${url}) · \`${sha.slice(0, 9)}\` · ${stats.green ? "green" : "failed or incomplete"} · ${stats.seeds} seeds · ${stats.ops} single-range operations · ${stats.crashes} crashes · ${stats.stale} four-range stale calls · ${stats.frozen} frozen history checks · ${stats.registered} registered patches · ${stats.fixedRpc} fixed RPC traces · ${stats.races} concurrent refresh probes · ${stats.preflights} local deployment checks · ${stats.groups} static group checks · ${stats.groupRpc} static group RPC traces` +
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
