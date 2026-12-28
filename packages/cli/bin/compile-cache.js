// Where Node may keep the compiled code of the CLI. What is in that folder runs as the user, who may be about to deploy, so
// it is one that nobody else can write to, and not Node's own choice: `node-compile-cache` in the temporary folder, which on
// Linux everyone shares and anyone could fill first.
import { existsSync, lstatSync, mkdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";

/** The folder, made if it was not there, or undefined: then the CLI runs without. May throw, which is the same answer. */
export function compileCacheFolder(env = process.env) {
  const windows = process.platform === "win32";
  const own = windows ? env.LOCALAPPDATA : env.XDG_CACHE_HOME;
  const base = own && isAbsolute(own) ? own : windows ? undefined : join(homedir(), ".cache");
  if (!base || !isAbsolute(base)) return undefined;
  const folder = join(base, "freecorps-ember", "compile-cache");
  if (windows) {
    // (%LOCALAPPDATA% is the user's alone by its access list, which Node cannot read.)
    mkdirSync(folder, { recursive: true });
    return folder;
  }

  // The part that is there, its links followed; the rest is made below it.
  let there = folder;
  const rest = [];
  while (!existsSync(there)) {
    rest.unshift(basename(there));
    there = dirname(there);
  }
  there = realpathSync(there);
  const real = join(there, ...rest);
  const me = process.geteuid();
  // Whoever can write to a folder above can put another one in this one's place. Not so where the sticky bit is, as in /tmp.
  const safe = (dir) => {
    const s = lstatSync(dir);
    const closed = (s.mode & 0o022) === 0 || (s.mode & 0o1000) !== 0;
    return s.isDirectory() && (s.uid === me || s.uid === 0) && closed && (dir === dirname(dir) || safe(dirname(dir)));
  };
  if (!safe(there)) return undefined; // before anything is made: with sudo, not root's folder in the home of the user
  mkdirSync(real, { recursive: true, mode: 0o700 });
  const s = lstatSync(real);
  return s.uid === me && (s.mode & 0o077) === 0 && safe(real) ? real : undefined;
}
