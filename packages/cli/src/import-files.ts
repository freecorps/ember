// What the runs of one import share on this computer (#837): a file put in the place of another so that a power cut leaves one of the two, and
// the lock that a run holds while it works.

import { closeSync, fsyncSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname } from "node:path";
import type { DatabaseSync } from "node:sqlite";

/**
 * Opens a database file. `node:sqlite` is loaded here and not by an `import`: Node has it from 22.13 on, and the published CLI is one file,
 * whose imports run with every command (#978, test/startup.test.ts).
 */
export function openSqlite(path: string): DatabaseSync {
  let sqlite: typeof import("node:sqlite");
  try {
    sqlite = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
  } catch (e) {
    throw new Error(`ember import keeps its state with node:sqlite, which this Node (${process.version}) does not have: use Node 22.13 or later (${(e as Error).message})`, { cause: e });
  }
  return new sqlite.DatabaseSync(path);
}

/** The names in a folder (a file made, or renamed) are on disk. */
export function syncFolder(dir: string): void {
  let fd: number;
  try {
    fd = openSync(dir, "r");
  } catch {
    return; // Windows does not open a folder: it has no such step.
  }
  try {
    fsyncSync(fd);
  } catch {
    // Some file systems do not have it either (network folders).
  } finally {
    closeSync(fd);
  }
}

/** `text` in the place of what `path` has: whole or not at all, and on disk when this returns. */
export function replaceFile(path: string, text: string): void {
  const fd = openSync(`${path}.tmp`, "w");
  try {
    writeFileSync(fd, text);
    // Before the rename: else the new name may be on disk and the text not.
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(`${path}.tmp`, path);
  syncFolder(dirname(path));
}

/** How long a run that looks at another's files waits for that one to say what it does, or to end. */
const LOOKS_MS = 1000;
/** And for others that look: they may be deleting a plan of some 100 GB. */
const LOOKED_MS = 600_000;

/**
 * Holds `<path>.lock` until the function that it returns is called, or throws when another run holds it. The lock is a transaction of SQLite
 * that writes nothing, so it is the operating system's: it ends with the process, however that ends, and none is ever left behind. The file
 * stays, empty: a run that deleted it could take away the one that the next run has just locked. `looks`: this one only looks at the files,
 * and so may others at that moment, for which every run waits (nothing else goes on in this process meanwhile).
 */
export function onlyRun(path: string, what: string, { looks = false, log }: { looks?: boolean; log?: (l: string) => void } = {}): () => void {
  const lock = `${path}.lock`;
  const by = `${lock}.json`;
  const db = openSqlite(lock);
  const last = Date.now() + LOOKED_MS;
  let until = Date.now() + (looks ? LOOKS_MS : 0);
  let said = false;
  const began = Date.now();
  for (;;) {
    try {
      db.exec("PRAGMA busy_timeout = 50");
      db.exec("BEGIN IMMEDIATE");
      break;
    } catch (e) {
      if ((e as { errcode?: unknown }).errcode !== SQLITE_BUSY) {
        db.close();
        throw new Error(`${lock} cannot be locked, so another run of this import could go on beside this one: ${(e as Error).message}. Nothing was sent.`);
      }
      const now = Date.now();
      const h = holder(by);
      // (And a moment for the next one, which may have the lock and not have said so yet.)
      if (h.looks) until = Math.max(until, now + LOOKS_MS);
      if (h.looks && !said && now > began + LOOKS_MS) {
        said = true;
        log?.(`waiting for another run${h.text}, which looks at the files of an earlier one or deletes them`);
      }
      if (now < Math.min(until, last)) continue;
      db.close();
      throw new Error(`another run of ${what} is going on${h.text}. Nothing was sent. Two at once would lose track of what each has sent: wait until it ends or stop it, then run this again.`);
    }
  }
  try {
    writeFileSync(by, JSON.stringify({ pid: process.pid, since: new Date().toISOString(), ...(looks ? { looks } : {}) }));
  } catch {
    // Without it the message of another run does not name this one.
  }
  return () => {
    rmSync(by, { force: true });
    db.close();
  };
}

const SQLITE_BUSY = 5;

/** What the holder of a lock says of itself. (The file may be of a run that is gone, for an instant, or not be there yet.) */
function holder(by: string): { looks: boolean; text: string } {
  try {
    const { pid, since, looks } = JSON.parse(readFileSync(by, "utf8")) as { pid?: unknown; since?: unknown; looks?: unknown };
    return { looks: looks === true, text: typeof pid === "number" && typeof since === "string" ? ` (process ${pid}, since ${since})` : "" };
  } catch {
    return { looks: false, text: "" };
  }
}
