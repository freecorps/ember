// `ember dev`'s shard catalog layout (#218 slice 8, docs/design/catalog.md §9.6 W16, Z2, AA4; D-86).
//
// - The layout asked: `environments.local.directory`, else the top-level `directory`, else the new-environment default
//   (`buckets`, N = 32).
// - A state is new exactly when its directory (`.ember/state`, what Miniflare persists) does not exist (AA4). A new
//   state asked for `buckets` is born: `{ layout, n, born }` is written to `STATE_FILE` inside that directory before
//   the runtime starts, and every later run builds the binding `EMBER_DIR_LAYOUT = buckets:<n>:dev:86400:born` from it
//   (Z2). With persistence off there is no state directory: every run is a fresh born state.
// - An existing state directory without the file is a pre-slice-8 `global` state: it stays `global` and is never
//   re-born. When ember.json asks `buckets` for it, one notice says why and names the fix (D-86: no local migration,
//   which without a registry would be lossy; never migrated or deleted automatically, `--dashboard` included).
// - A born state asked for `global`, or for another N, is refused with both fixes named.
// - After start, the layout the local runtime reports (`GET /api/_ember/shards/migration`) must be the one decided
//   here; a disagreement (a state file edited or deleted by hand) is refused the same way.
// - The bundle's bucket support (its `@freecorps/ember-runtime`'s `ember.directoryProtocol`, as `ember deploy` reads it):
//   without it a new state starts `global` with a notice (deploy's `dir_pending_default`), no state file written; a
//   born state is refused naming the runtime upgrade; and a runtime older than `/shards/migration` (404) runs `global`,
//   which a `global` state accepts (review A on #390, A-M2).

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DirectoryLayoutError, resolveDirectory, type Project } from "./config.ts";

/** The state file of a state created bucketed, inside the persisted state directory (Z2). */
export const STATE_FILE = "ember-directory.json";
/** N of a new bucketed local state (W16). */
const DEFAULT_N = 32;

export type DevDirectory = { layout: "global"; notice?: string } | { layout: "buckets"; n: number; born: boolean; binding: string; created: boolean };

const stateDirOf = (project: Project) => join(project.stateDir, "state");

const fixes = (project: Project) =>
  `Either delete the local state directory ${stateDirOf(project)} (its local data is lost; the next \`ember dev\` starts a fresh state), or set ember.json's directory (environments.local.directory) to match the state.`;

const upgrade = "upgrade the project's @freecorps/ember-runtime (`bun add @freecorps/ember-runtime@latest`)";

/**
 * Decides the local state's layout, writing the state file of a new bucketed state. Before the runtime starts.
 * `protocol`: the bundle's directory protocol (null: its runtime has no bucket support; undefined: not known, as given).
 */
export function devDirectory(project: Project, o: { persist: boolean; protocol?: number | null }): DevDirectory {
  const want = resolveDirectory(project, "local");
  const dir = stateDirOf(project);
  const file = join(dir, STATE_FILE);
  const unsupported = o.protocol === null;
  if (o.persist && existsSync(file) && unsupported) {
    throw new DirectoryLayoutError(`the local state is bucketed (${file}), but this project's @freecorps/ember-runtime has no bucket support: ${upgrade}, then run \`ember dev\` again.`);
  }
  if (o.persist && existsSync(file)) {
    let s: { layout?: unknown; n?: unknown; born?: unknown } | null;
    try {
      s = JSON.parse(readFileSync(file, "utf8")) as typeof s;
    } catch {
      s = null; // Truncated or hand-edited: the same refusal as a wrong shape (Mira on #390).
    }
    if (!s || typeof s !== "object" || s.layout !== "buckets" || typeof s.n !== "number") throw new DirectoryLayoutError(`${file} is not an ember dev state file. ${fixes(project)}`);
    if (want.layout === "global") throw new DirectoryLayoutError(`the local state is bucketed (N = ${s.n}) and ember.json asks the global layout: there is no way back to global. ${fixes(project)}`);
    if (want.buckets !== undefined && want.buckets !== s.n) throw new DirectoryLayoutError(`the local state is bucketed with N = ${s.n} and ember.json asks directory.buckets = ${want.buckets}: N is fixed once bucketed. ${fixes(project)}`);
    return bucketed(s.n, s.born === true, false);
  }
  if (o.persist && existsSync(dir)) {
    // AA4: an existing state without the file predates slice 8 (it had a legacy table), so it is never re-born.
    if (want.layout !== "buckets") return { layout: "global" };
    return {
      layout: "global",
      notice: `note: ember.json asks the buckets layout, but the local state in ${dir} predates it and stays global: a local migration has no registry to record it, so it would be lossy (D-86). To start a fresh bucketed state, ${unsupported ? `${upgrade}, then ` : ""}delete ${dir} (its local data is lost).`,
    };
  }
  if (want.layout === "global") return { layout: "global" };
  if (unsupported) {
    // As `ember deploy` starts a new environment `global` under `dir_pending_default`: no state file, so nothing claims
    // buckets; the state directory Miniflare then creates stays `global` (AA4).
    return { layout: "global", notice: `note: this project's @freecorps/ember-runtime has no bucket support, so the new local state starts on the global layout and stays global (a local state is never migrated, D-86); to start bucketed, ${upgrade} before the first \`ember dev\` of a new state.` };
  }
  const n = want.buckets ?? DEFAULT_N;
  if (o.persist) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(file, JSON.stringify({ layout: "buckets", n, born: true }) + "\n");
  }
  return bucketed(n, true, true);
}

function bucketed(n: number, born: boolean, created: boolean): DevDirectory {
  return { layout: "buckets", n, born, binding: `buckets:${n}:dev:86400${born ? ":born" : ""}`, created };
}

/**
 * After start: the layout the local runtime reports against the decided one. Null: they agree; else the refusal.
 * `status` is `GET /api/_ember/shards/migration`'s answer (null: the runtime could not be read, which refuses too, and says nothing of
 * the state: `read` is where it was asked and what came instead).
 */
export function devDirectoryMismatch(project: Project, decided: DevDirectory, status: { layout?: unknown; n?: unknown; incarnation?: unknown; mismatch?: unknown } | "absent" | null, read?: { url: URL; why: string }): string | null {
  // `absent`: the endpoint answered 404, a runtime older than it, which runs `global` only.
  if (status === "absent") return decided.layout === "global" ? null : `the local runtime has no bucket support (no /api/_ember/shards/migration), but the local state is bucketed: ${upgrade}.`;
  if (!status) return `the local runtime could not be read${read ? ` at ${read.url.origin} (${read.why})` : ""}. The local state was not changed, and nothing says that it is wrong. If another program answers on that port, stop it or pass another \`--port\`; else run \`ember dev\` again.`;
  if (typeof status.mismatch === "string" && status.mismatch) return `the local runtime's directory refuses every call (${status.mismatch}). ${fixes(project)}`;
  const layout = status.layout === "buckets" ? "buckets" : "global";
  if (layout !== decided.layout) return `the local state runs the ${layout} layout, but ${decided.layout === "buckets" ? "its state file" : "it has no state file and"} says ${decided.layout}. ${fixes(project)}`;
  if (decided.layout === "buckets" && status.n !== null && status.n !== undefined && status.n !== decided.n) return `the local state runs N = ${String(status.n)}, but its state file says N = ${decided.n}. ${fixes(project)}`;
  return null;
}
