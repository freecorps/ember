// What the runs of one import share on this computer (#837): a file put in the place of another so that a power cut leaves one of the two, and
// the lock that a run holds while it works.

import { closeSync, fsyncSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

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

/**
 * Holds `<path>.lock` until the function that it returns is called, or throws when another run holds it. The lock is a transaction of SQLite
 * that writes nothing, so it is the operating system's: it ends with the process, however that ends, and none is ever left behind. The file
 * stays, empty: a run that deleted it could take away the one that the next run has just locked. `waitMs`: for one who holds it for a
 * moment only (nothing else goes on in this process meanwhile).
 */
export function onlyRun(path: string, what: string, waitMs = 0): () => void {
  const lock = `${path}.lock`;
  const by = `${lock}.json`;
  const db = new DatabaseSync(lock);
  try {
    db.exec(`PRAGMA busy_timeout = ${waitMs}`);
    db.exec("BEGIN IMMEDIATE");
  } catch (e) {
    db.close();
    if ((e as { errcode?: unknown }).errcode !== SQLITE_BUSY) throw new Error(`${lock} cannot be locked, so another run of this import could go on beside this one: ${(e as Error).message}. Nothing was sent.`);
    throw new Error(`another run of ${what} is going on${holder(by)}. Nothing was sent. Two at once would lose track of what each has sent: wait until it ends or stop it, then run this again.`);
  }
  try {
    writeFileSync(by, JSON.stringify({ pid: process.pid, since: new Date().toISOString() }));
  } catch {
    // Without it the message of another run does not name this one.
  }
  return () => {
    rmSync(by, { force: true });
    db.close();
  };
}

const SQLITE_BUSY = 5;

/** (For the message alone: the file may be of a run that is gone, for an instant, or not be there yet.) */
function holder(by: string): string {
  try {
    const { pid, since } = JSON.parse(readFileSync(by, "utf8")) as { pid?: unknown; since?: unknown };
    return typeof pid === "number" && typeof since === "string" ? ` (process ${pid}, since ${since})` : "";
  } catch {
    return "";
  }
}
