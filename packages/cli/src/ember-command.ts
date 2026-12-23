// The `ember …` commands that the messages of `ember keys` tell the operator to run. Without `--env` a command goes to the
// default environment: a check that reads another one, or an `ember env rm` that deletes from it. So every one is built
// here, with the flags of the run (a test refuses one written out in `keys.ts`, `token-keys.ts` or `main.ts`'s `keys`).

/** The environment a run works on, and its `--url` when it was given. */
export interface CommandTarget {
  env: string;
  url?: string;
}

/** They write or read through Cloudflare and `ember.json` only, and take no `--url`. */
const NO_URL = /^(?:env|deploy)\b/;

/** `ember <command>` in backticks, with the target's flags. A user and password in `--url` are never printed back. */
export function emberCommand(target: CommandTarget | undefined, command: string): string {
  const flags = target ? [`--env ${target.env}`] : [];
  let left = "";
  if (target?.url && !NO_URL.test(command) && URL.canParse(target.url)) {
    const u = new URL(target.url);
    const shown = u.origin + (u.pathname === "/" ? "" : u.pathname);
    // What a shell would read as its own is quoted (a path may hold it as is).
    flags.push(`--url ${/^[\w:/.%~@+\[\]-]+$/.test(shown) ? shown : `'${shown.replaceAll("'", "%27")}'`}`);
    if (u.username || u.password) left = " (the user and password of --url are left out here)";
  }
  return `\`${["ember", command, ...flags].join(" ")}\`${left}`;
}
