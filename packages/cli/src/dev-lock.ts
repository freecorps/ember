// One `ember dev` at a time over a project's local state (#1038): two runtimes would write the same SQLite files.

import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { Project } from "./config.ts";

/** The lock of `<project>/.ember/state`, beside it: deleting the state leaves it. */
export const devLockFile = (project: Project) => join(project.stateDir, "dev.lock");

/** How long a start waits for a session that is ending (a tool that stops one and starts the next at once). */
const ENDING_MS = 2_000;
const SQLITE_BUSY = 5;

export interface DevLock {
  /** Where this session answers, for whoever finds the lock held. */
  at(url: URL): void;
  release(): void;
}

/** Another session holds the local state. Nothing was touched. */
export class DevRunningError extends Error {
  override name = "DevRunningError";
}

/**
 * Holds the project's local state for this session, or throws `DevRunningError`. As the lock of an import (`onlyRun` in import-files.ts) it is
 * a transaction of SQLite that writes nothing: the operating system's, which ends with the process however that ends, so none is left behind.
 * Where it cannot be taken (a Node without `node:sqlite`, a file system without locks) the session runs as if there were none.
 */
export async function lockDev(project: Project, waitMs = ENDING_MS): Promise<DevLock> {
  const file = devLockFile(project);
  const by = `${file}.json`;
  const none: DevLock = { at: () => {}, release: () => {} };
  const Database = await sqlite();
  if (!Database) return none;
  let db: DatabaseSync;
  try {
    mkdirSync(project.stateDir, { recursive: true });
    db = new Database(file);
  } catch {
    return none;
  }
  const end = Date.now() + waitMs;
  for (;;) {
    try {
      db.exec("BEGIN IMMEDIATE");
      break;
    } catch (e) {
      if ((e as { errcode?: unknown }).errcode !== SQLITE_BUSY) {
        db.close();
        return none;
      }
      if (Date.now() >= end) {
        db.close();
        throw new DevRunningError(running(project, by));
      }
      await new Promise((r) => setTimeout(r, 50));
    }
  }
  const since = new Date().toISOString();
  const say = (url?: URL) => {
    try {
      writeFileSync(by, JSON.stringify({ pid: process.pid, since, ...(url ? { url: url.href } : {}) }) + "\n");
    } catch {
      // Without it the message of another session does not name this one.
    }
  };
  say();
  let held = true;
  return {
    at: say,
    release: () => {
      if (!held) return;
      held = false;
      rmSync(by, { force: true });
      db.close();
    },
  };
}

/** `node:sqlite` without the warning that Node 22 prints at its first use, or null. */
async function sqlite(): Promise<typeof DatabaseSync | null> {
  const warn = process.emitWarning;
  process.emitWarning = ((w: string | Error, ...rest: unknown[]) => {
    if (!/SQLite/i.test(String(w))) (warn as (...a: unknown[]) => void).call(process, w, ...rest);
  }) as typeof process.emitWarning;
  try {
    return (await import("node:sqlite")).DatabaseSync;
  } catch {
    return null;
  } finally {
    process.emitWarning = warn;
  }
}

function running(project: Project, by: string): string {
  let who = "";
  try {
    const { pid, since, url } = JSON.parse(readFileSync(by, "utf8")) as { pid?: unknown; since?: unknown; url?: unknown };
    const told = [typeof pid === "number" ? `process ${pid}` : "", typeof since === "string" ? `since ${since}` : ""].filter(Boolean).join(", ");
    who = `${typeof url === "string" ? ` at ${url}` : ""}${told ? ` (${told})` : ""}`;
  } catch {
    // It has not said who it is yet.
  }
  return `another \`ember dev\` of this project is running${who}, and two cannot share the local state in ${join(project.stateDir, "state")}. Use that one, or stop it and run this again; \`ember dev --no-persist\` runs beside it on another port, with an empty state of its own.`;
}
