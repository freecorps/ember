// Which files the version that `ember dev` runs was made from, so that an event of a watcher is only a hint to look, and never a
// build by itself. What a reload reads is noted here, and forgotten again when that reload fails (`failed`): until what was read
// runs, every event for it counts.
//
// An event may come late, twice, or for a write from before the watcher began: macOS (FSEvents) hands over what its journal had not
// passed on yet, so a session that starts right after a write (`git checkout`, `ember init`, an editor) hears of every file that
// its first build has read, ember.json included.

import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { functionFiles } from "./codegen/current.ts";
import { CONFIG_FILE, type Project } from "./config.ts";
import { DEV_VARS_FILE } from "./env.ts";

/** `code`: the functions directory; `config`: ember.json; `vars`: .dev.vars. */
export type ChangeKind = "code" | "config" | "vars";

/**
 * A file's times and its content. The content alone would leave out a file saved again as it was, which is how one asks for a build
 * after a change that nobody watches (a file outside ember/, a package). `ctime` tells of a file that was another one, or away, while
 * a build read it, and is back with its old content and `mtime` (`mv`, `cp -p`); not every file system keeps it, so `mtime` stays. The
 * times alone would leave out a second save within one tick of the file system's clock.
 */
function stateOf(file: string): string {
  const s = statSync(file, { bigint: true, throwIfNoEntry: false });
  return s ? `${s.mtimeNs} ${s.ctimeNs} ${createHash("sha256").update(readFileSync(file)).digest("hex")}` : "missing";
}

/**
 * The files of the functions directory, and the folders in it: one that was away and is back changed no time of its files. Not the
 * directory itself, whose time changes when codegen makes `_generated`.
 */
function codeState(dir: string): string {
  const files = functionFiles(dir);
  const folders = new Set<string>();
  for (const f of files) for (let d = dirname(f); d.length > dir.length && !folders.has(d); d = dirname(d)) folders.add(d);
  return [dir, ...[...folders].map((d) => `${d} ${statSync(d, { bigint: true }).ctimeNs}`), ...files.map((f) => `${f} ${stateOf(f)}`)].join("\n");
}

export class TakenUp {
  readonly #states = new Map<ChangeKind, string | null>();
  /** What the reload under way has read. */
  readonly #read = new Set<ChangeKind>();

  /** A reload begins. They run one after the other, and whether there is a change is asked between two of them. */
  begin(): void {
    this.#read.clear();
  }

  /**
   * The reload failed, for whatever reason: what it read does not run. Only that: with ember.json forgotten because code did not build,
   * a late event for it would build the same again.
   */
  failed(): void {
    for (const k of this.#read) this.#states.delete(k);
  }

  /** `kind` is read next. Always before the read: a save during it differs from this, and is a change. */
  take(kind: ChangeKind, project: Project): void {
    this.#read.add(kind);
    this.#states.set(kind, this.#now(kind, project));
  }

  /**
   * The next event for `kind` (without it: for each of them) counts, whatever the files say: something changed that `take` does not
   * look at, or nothing may be running.
   */
  forget(kind?: ChangeKind): void {
    if (kind) this.#states.delete(kind);
    else this.#states.clear();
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
      return codeState(project.dir);
    } catch {
      return null;
    }
  }
}
