/**
 * Which rows an Auth command may write, by where it comes from (#235, docs/design/auth-commands.md §7.1): the source is
 * the app shard's name, which the runtime states from the Durable Object's own name, never the command. Plain data and
 * string rules only (`defineAuth` reads this at codegen too); the checks are in `command-authority.ts`.
 */

/** `ember.commands` in `auth.config.ts` (§7.1). */
export interface EmberAuthCommands {
  /** Shard kinds whose every shard has system authority, as `global:main` always has. */
  system?: string[];
  /** The kind of the per-user shards (`<kind>:<userId>`): each may write its user's own rows. None by default. */
  userShard?: string;
  /**
   * Lets an organization's shard update the `user` rows of its members. Off by default. An organization's shard may also
   * create member rows, so with this on it can reach **any** user's profile fields: turn it on only if you trust every
   * organization shard's code with them.
   */
  orgMemberUsers?: boolean;
}

interface CommandsRpc<B, O> {
  applyCommands(source: string, batch: B): Promise<O>;
  applyTenantCommands(source: string, batch: B): Promise<O>;
}
/** One pair's batch to its Auth shard, by the RPC of its source (`AuthRpc.applyTenantCommands`). */
export const sendCommands = <B, O>(auth: CommandsRpc<B, O>, source: string, batch: B): Promise<O> => (source === "global:main" ? auth.applyCommands(source, batch) : auth.applyTenantCommands(source, batch));

/** What a source may do: its class, and the one organization or user it speaks for. */
export type CommandAuthority = { as: "system" } | { as: "org"; org: string; memberUsers: boolean; numericIds?: true } | { as: "user"; user: string } | { as: "none" };

/** A shard kind, as `@freecorps/ember-server` accepts one. */
const SHARD_KIND = /^[a-z][a-z0-9_-]{0,39}$/i;

interface Classes {
  system: readonly string[];
  org: string;
  user: string | null;
  memberUsers: boolean;
}

/** The classes of an `ember` block, checked: a kind has one class, or an organization's shard could be a system source by accident. */
export function commandClassesOf(ember: unknown, who: string): Classes {
  const e = (ember ?? {}) as { commands?: unknown; replicate?: { organization?: unknown } };
  const replicated = (e.replicate?.organization as { shard?: unknown } | undefined)?.shard;
  const org = typeof replicated === "string" ? replicated : "org";
  if (e.commands === undefined) return { system: [], org, user: null, memberUsers: false };
  const bad = (why: string) => new Error(`${who}: ember.commands${why}`);
  if (typeof e.commands !== "object" || e.commands === null || Array.isArray(e.commands)) throw bad(" must be an object");
  const { system = [], userShard, orgMemberUsers = false, ...rest } = e.commands as Record<string, unknown>;
  const [unknown] = Object.keys(rest);
  if (unknown !== undefined) throw bad(`.${unknown} is not an option (system, userShard, orgMemberUsers)`);
  const kind = (x: unknown): x is string => typeof x === "string" && SHARD_KIND.test(x);
  if (!Array.isArray(system) || !system.every(kind)) throw bad('.system must be an array of shard kinds, like ["billing"]');
  if (userShard !== undefined && (!kind(userShard) || userShard === "global")) throw bad(`.userShard must be a shard kind like "user" (got ${JSON.stringify(userShard)})`);
  if (typeof orgMemberUsers !== "boolean") throw bad(".orgMemberUsers must be true or false");
  if (system.includes(org)) throw bad(`.system lists ${JSON.stringify(org)}, the kind of the organizations' shards: each would write every organization's rows`);
  if (userShard !== undefined && system.includes(userShard)) throw bad(`.system lists ${JSON.stringify(userShard)}, the kind of ember.commands.userShard: each would write every user's rows`);
  if (userShard === org) throw bad(`.userShard is ${JSON.stringify(org)}, the kind of the organizations' shards`);
  return { system: system as string[], org, user: userShard ?? null, memberUsers: orgMemberUsers };
}

/** Whether `key` is how an integer id is written: `5`, never `05`, `5.0`, ` 5` or `0x5`, which name the same row. */
const canonicalInteger = (key: string): boolean => Number.isSafeInteger(Number(key)) && String(Number(key)) === key;

/**
 * §7.1's table: the authority of the shard named `source`. `numericIds`: the ids are integers (`generateId: "serial"`),
 * and an id's value is converted on its way to SQLite, so only the canonical text of one names an organization or a user.
 */
export function commandAuthority(ember: unknown, source: string, numericIds = false): CommandAuthority {
  const c = commandClassesOf(ember, "auth");
  if (source === "global:main") return { as: "system" };
  const colon = source.indexOf(":");
  const [kind, key] = [source.slice(0, Math.max(colon, 0)), source.slice(colon + 1)];
  if (!kind || !key) return { as: "none" };
  if (c.system.includes(kind)) return { as: "system" };
  if (numericIds && !canonicalInteger(key)) return { as: "none" };
  if (kind === c.org) return { as: "org", org: key, memberUsers: c.memberUsers, ...(numericIds ? { numericIds: true as const } : {}) };
  if (kind === c.user) return { as: "user", user: key };
  return { as: "none" };
}
