// The page of a version on GitHub, made after npm has every package (.github/workflows/github-release.yml, docs/RELEASING.md):
//
//   bun scripts/github-release.ts v0.13.5             wait for npm, then create the Release (one that exists is left as it is)
//   bun scripts/github-release.ts v0.13.5 --dry-run   print the page, and write nothing
//
// The text is the release PR's: its introduction and its "Breaking / operator notes". Under it, each pull request since the
// version before, by kind, with who wrote it. It runs on `gh` and `git` alone, without an install; the tag has to be here
// (`fetch-depth: 0`).
import { spawnSync } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";

const REPO = "freecorps/ember";
const NOTES = "## Breaking / operator notes";

export interface Change {
  /** A pull request's title, or the subject of a commit without one. */
  title: string;
  /** Its number, or the commit's short hash. */
  ref: number | string;
  /** The login to thank: null for a bot, and for a commit without a pull request. */
  author: string | null;
}

type Version = { tag: string; numbers: [number, number, number]; pre: string };

function parse(tag: string): Version | null {
  const m = /^v(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(tag);
  return m && { tag, numbers: [Number(m[1]), Number(m[2]), Number(m[3])], pre: m[4] ?? "" };
}

function compare(a: Version, b: Version): number {
  for (const i of [0, 1, 2] as const) if (a.numbers[i] !== b.numbers[i]) return a.numbers[i] - b.numbers[i];
  // 1.0.0-next.1 comes before 1.0.0.
  if (!a.pre || !b.pre) return Number(!a.pre) - Number(!b.pre);
  return a.pre.localeCompare(b.pre, "en", { numeric: true });
}

/** What the tag says: the version before it, whether it is a prerelease, and whether no stable version is newer. */
export function place(tag: string, tags: readonly string[]): { previous: string | null; prerelease: boolean; latest: boolean } {
  const own = parse(tag);
  if (!own) throw new Error(`${tag} is no version tag (vX.Y.Z)`);
  const all = tags.map(parse).filter((v): v is Version => v !== null);
  // A stable version tells all that changed since the last stable one, its prereleases included.
  const before = all.filter((v) => compare(v, own) < 0 && (own.pre || !v.pre)).sort(compare);
  return { previous: before.at(-1)?.tag ?? null, prerelease: own.pre !== "", latest: !own.pre && !all.some((v) => !v.pre && compare(v, own) > 0) };
}

/** The introduction and the operator notes of a release PR's body, without who it speaks for, its checks and what bots add. */
export function releaseText(body: string): { intro: string; notes: string | null } {
  const lines = body.replace(/\r\n/g, "\n").split("\n");
  const headings: number[] = [];
  let fence = false;
  lines.forEach((line, i) => {
    if (/^\s*(```|~~~)/.test(line)) fence = !fence;
    else if (!fence && line.startsWith("## ")) headings.push(i);
  });
  const at = headings.find((i) => lines[i]!.trim() === NOTES);
  const end = headings.find((i) => at !== undefined && i > at);
  const intro = lines.slice(0, headings[0] ?? 0).join("\n").replace(/^\s*\[[^\]\n]*\] RESPONDING ON BEHALF OF [^\n]*\n+(-{3,}[ \t]*\n)?/, "");
  return { intro: intro.trim(), notes: at === undefined ? null : lines.slice(at + 1, end).join("\n").trim() };
}

/** A title as text: `@types/node` and `v.id<T>` mention nobody and are no HTML. What stands in backticks stays. */
const asText = (title: string) =>
  title
    .split(/(`[^`]*`)/)
    .map((part, i) => (i % 2 ? part : part.replace(/</g, "&lt;").replace(/(^|[^\w/])(@[\w-]+(?:\/[\w.-]+)?)/g, "$1`$2`")))
    .join("");

const KINDS = [
  ["breaking", "### ⚠️ Breaking"],
  ["feat", "### ✨ New"],
  ["fix", "### 🐛 Fixed"],
  ["perf", "### ⚡ Faster"],
] as const;

function listed(c: Change): { kind: string; line: string } {
  const m = /^([a-z]+)(?:\(([^)]*)\))?(!)?:\s*(.+)$/.exec(c.title);
  const ref = typeof c.ref === "number" ? `#${c.ref}` : c.ref;
  const by = c.author ? ` by @${c.author}` : "";
  const what = m ? `${m[2] ? `**${asText(m[2])}**: ` : ""}${asText(m[4]!)}` : asText(c.title);
  return { kind: m?.[3] ? "breaking" : (m?.[1] ?? ""), line: `- ${what} (${ref})${by}` };
}

/** The page. `newcomers`: GitHub's own lines on who is here for the first time. */
export function page(o: { tag: string; previous: string | null; release: string | null; changes: readonly Change[]; newcomers: readonly string[]; packages: number }): string {
  const { intro, notes } = o.release === null ? { intro: "", notes: null } : releaseText(o.release);
  const items = o.changes.map(listed);
  const known = new Set<string>(KINDS.map(([kind]) => kind));
  const inside = items.filter((i) => !known.has(i.kind));
  const out: string[] = [];
  if (intro) out.push(intro);
  if (notes) out.push(NOTES, notes);
  if (items.length) out.push("## What changed");
  for (const [kind, heading] of KINDS) {
    const lines = items.filter((i) => i.kind === kind).map((i) => i.line);
    if (lines.length) out.push(heading, lines.join("\n"));
  }
  if (inside.length) out.push(`<details>\n<summary>Tests, docs and the repository (${inside.length})</summary>\n\n${inside.map((i) => i.line).join("\n")}\n\n</details>`);
  if (o.newcomers.length) out.push("## 👋 New contributors", o.newcomers.join("\n"));
  const authors = [...new Set(o.changes.flatMap((c) => (c.author ? [`@${c.author}`] : [])))].sort();
  if (authors.length) out.push(`❤️ Thanks to ${new Intl.ListFormat("en").format(authors)}.`);
  const all = o.previous ? ` · [every change since ${o.previous}](https://github.com/${REPO}/compare/${o.previous}...${o.tag})` : "";
  out.push(`---\n\n📦 [${o.packages} packages on npm](https://www.npmjs.com/org/freecorps) at \`${o.tag.slice(1)}\`${all}`);
  return `${out.join("\n\n")}\n`;
}

/** Until npm gives every package at `version`: it shows one some minutes after it took it. Throws after `tries`. */
export async function onNpm(names: readonly string[], version: string, io: { has(name: string, version: string): Promise<boolean>; pause(): Promise<void>; log(line: string): void }, tries = 60): Promise<void> {
  let missing = [...names];
  for (let i = 0; ; i++) {
    const found = await Promise.all(missing.map((n) => io.has(n, version)));
    missing = missing.filter((_, j) => !found[j]);
    if (!missing.length) return;
    if (i + 1 >= tries) throw new Error(`npm does not show ${missing.join(", ")} at ${version}: run this job again once it does`);
    io.log(`npm does not show ${missing.length} of ${names.length} packages yet`);
    await io.pause();
  }
}

function run(cmd: string, args: string[], input?: string): { ok: boolean; out: string; err: string } {
  const r = spawnSync(cmd, args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, ...(input === undefined ? {} : { input }) });
  return { ok: r.status === 0, out: r.stdout ?? "", err: r.stderr || (r.error?.message ?? "") };
}

function must(cmd: string, args: string[], input?: string): string {
  const r = run(cmd, args, input);
  if (!r.ok) throw new Error(`${cmd} ${args.slice(0, 3).join(" ")} failed: ${r.err.trim()}`);
  return r.out.trim();
}

type PullRequest = { number: number; title: string; body: string; author: { login: string; is_bot: boolean } };

/** The pull request that a commit's subject ends with; null when it names none, or an issue. */
function pullRequestOf(subject: string): PullRequest | null {
  const n = /\(#(\d+)\)$/.exec(subject)?.[1];
  if (!n) return null;
  const r = run("gh", ["pr", "view", n, "-R", REPO, "--json", "number,title,body,author"]);
  if (r.ok) return JSON.parse(r.out) as PullRequest;
  if (/Could not resolve to a PullRequest/.test(r.err)) return null;
  throw new Error(`gh pr view ${n} failed: ${r.err.trim()}`);
}

async function hasVersion(name: string, version: string): Promise<boolean> {
  try {
    // The document that an install reads, not the version's own: npm may show that one first.
    const res = await fetch(`https://registry.npmjs.org/${name}`, { headers: { accept: "application/vnd.npm.install-v1+json" }, signal: AbortSignal.timeout(20_000) });
    return res.ok && version in ((await res.json()) as { versions: Record<string, unknown> }).versions;
  } catch {
    return false;
  }
}

if (import.meta.main) {
  const [tag = "", ...flags] = process.argv.slice(2);
  const dryRun = flags.includes("--dry-run");
  const { prerelease, latest } = place(tag, must("git", ["tag", "--list", "v*"]).split("\n"));
  // Of its own line: 0.12.5 comes after 0.12.4, also when 0.13.0 is out.
  const { previous } = place(tag, must("git", ["tag", "--list", "v*", "--merged", tag]).split("\n"));

  if (!dryRun) {
    const there = run("gh", ["release", "view", tag, "-R", REPO, "--json", "url", "--jq", ".url"]);
    if (there.ok) {
      console.log(`${tag} has its page, which stays as it is: ${there.out.trim()}`);
      process.exit(0);
    }
    if (!/release not found/.test(there.err)) throw new Error(`gh release view failed: ${there.err.trim()}`);
  }

  const names = must("git", ["ls-tree", "-d", "--name-only", tag, "packages/"])
    .split("\n")
    .map((dir) => JSON.parse(must("git", ["show", `${tag}:${dir}/package.json`])) as { name: string; private?: boolean })
    .filter((p) => !p.private)
    .map((p) => p.name);

  const commits = must("git", ["log", "--first-parent", "--reverse", "--format=%h %s", previous ? `${previous}..${tag}` : tag]).split("\n");
  let release: string | null = null;
  const changes: Change[] = [];
  for (const commit of commits) {
    const space = commit.indexOf(" ");
    const subject = commit.slice(space + 1);
    const pr = pullRequestOf(subject);
    if (subject.startsWith(`chore(release): ${tag} `)) release = pr?.body ?? null;
    else changes.push(pr ? { title: pr.title, ref: pr.number, author: pr.author.is_bot ? null : pr.author.login } : { title: subject, ref: commit.slice(0, space), author: null });
  }
  if (release === null || releaseText(release).notes === null) console.log(`::warning::No "chore(release): ${tag}" pull request with "${NOTES}": the page only lists the changes`);

  const own = must("gh", ["api", "-X", "POST", `repos/${REPO}/releases/generate-notes`, "-f", `tag_name=${tag}`, ...(previous ? ["-f", `previous_tag_name=${previous}`] : []), "--jq", ".body"]);
  const newcomers = own.split("\n").filter((l) => /^\* @\S+ made their first contribution/.test(l));
  const text = page({ tag, previous, release, changes, newcomers, packages: names.length });

  if (dryRun) console.log(text);
  else {
    await onNpm(names, tag.slice(1), { has: hasVersion, pause: () => sleep(20_000), log: (l) => console.log(l) });
    console.log(must("gh", ["release", "create", tag, "-R", REPO, "--verify-tag", "--title", `Ember ${tag.slice(1)}`, "--notes-file", "-", `--latest=${latest}`, ...(prerelease ? ["--prerelease"] : [])], text));
  }
}
