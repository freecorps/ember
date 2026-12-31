// What `ember dev` has already taken up, so that an event of a watcher is only a hint to look, and never a build by itself. An
// event may come late, twice, or for a write from before the watcher began: macOS (FSEvents) hands over what its journal had not
// passed on yet, so a session that starts right after a write (`git checkout`, `ember init`, an editor) hears of every file that
// its first build has read, ember.json included.

import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { functionFiles } from "./codegen/current.ts";
import { CONFIG_FILE, type Project } from "./config.ts";
import { DEV_VARS_FILE } from "./env.ts";

/** `code`: the functions directory; `config`: ember.json; `vars`: .dev.vars. */
export type ChangeKind = "code" | "config" | "vars";

/**
 * A file's content and the time of its last write. The content alone would leave out a file saved again as it was, which is how
 * one asks for a build after a change that nobody watches (a file outside ember/, a package); the time alone would leave out
 * another file moved to its name (a rename keeps the time), and a second save within one tick of the file system's clock.
 */
function stateOf(file: string): string {
  const s = statSync(file, { bigint: true, throwIfNoEntry: false });
  return s ? `${s.mtimeNs} ${createHash("sha256").update(readFileSync(file)).digest("hex")}` : "missing";
}

export class TakenUp {
  readonly #states = new Map<ChangeKind, string | null>();

  /** `kind` is read next. Always before the read: a save during it differs from this, and is a change. */
  take(kind: ChangeKind, project: Project): void {
    this.#states.set(kind, this.#now(kind, project));
  }

  /** What was read does not run, or something changed that `take` does not look at: the next event counts, whatever the files say. */
  forget(...kinds: ChangeKind[]): void {
    for (const k of kinds) this.#states.delete(k);
  }

  /** Whether the files of `kind` are others than those last taken up. In doubt, yes. */
  changed(kind: ChangeKind, project: Project): boolean {
    const now = this.#now(kind, project);
    return now === null || now !== this.#states.get(kind);
  }

  /** Null: a file went away meanwhile, or cannot be read. */
  #now(kind: ChangeKind, project: Project): string | null {
    try {
      if (kind !== "code") return stateOf(join(project.root, kind === "config" ? CONFIG_FILE : DEV_VARS_FILE));
      return [project.dir, ...functionFiles(project.dir).map((f) => `${f} ${stateOf(f)}`)].join("\n");
    } catch {
      return null;
    }
  }
}
