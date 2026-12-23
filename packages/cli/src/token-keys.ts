// The secret of `ctx.tokens` (docs/design/routing.md §2.4, #248): `EMBER_TOKEN_SECRET` and its rotations
// `EMBER_TOKEN_SECRET_R<n>`. `ember deploy` generates the first; `ember keys rotate --tokens` adds the next.
//
//   --tokens                                adds a generation, which signs. Every older one keeps verifying: a link may
//                                           live for months, so none is deleted unless asked.
//   --tokens --prune-old-generations --yes  then deletes every generation below the one that signed until now.
//   --tokens --emergency --yes              a leaked key: adds a generation, then deletes every other one.
//
// The new generation is written before any deletion, so tokens can be minted all along. A deletion that fails is an error
// that names what is still bound and the command that deletes it: running the rotation again would delete more than that
// (the generation that signed until now, or the one just added). So would a second run after a write that failed and yet
// landed: after any failure the write is looked up in the Worker's secrets (worker-secrets.ts).

import { randomBytes } from "node:crypto";
import { MAX_TOKEN_GENERATION } from "@freecorps/ember-server";
import type { CfClient } from "./deploy/cf.ts";
import { deleteCommands, deleteSecret, putNewSecret, secretNames } from "./worker-secrets.ts";

export const TOKEN_SECRET = "EMBER_TOKEN_SECRET";
const NAME = /^EMBER_TOKEN_SECRET(?:_R(\d+))?$/;
export const isTokenSecretName = (name: string): boolean => NAME.test(name);

/** The generations among a Worker's secrets, oldest first, and the names the runtime refuses (`_R0`, `_R01`, too high). */
export function tokenGenerations(secretNames: string[]): { gens: Array<{ name: string; gen: number }>; bad: string[] } {
  const gens: Array<{ name: string; gen: number }> = [];
  const bad: string[] = [];
  for (const name of secretNames) {
    const m = NAME.exec(name);
    if (!m) continue;
    const n = m[1];
    if (n === undefined) gens.push({ name, gen: 0 });
    else if (/^[1-9]/.test(n) && Number(n) <= MAX_TOKEN_GENERATION) gens.push({ name, gen: Number(n) });
    else bad.push(name);
  }
  return { gens: gens.sort((a, b) => a.gen - b.gen), bad };
}

export const newTokenSecret = (): string => randomBytes(32).toString("base64url");

/** Why the runtime refuses these names: with one bound, `mint` and `verify` throw (`TokenSecretMissing`). */
export const notTokenNames = (bad: string[]): string =>
  `${bad.join(", ")} ${bad.length === 1 ? "is not a valid name" : "are not valid names"}: the first generation is ${TOKEN_SECRET}, the next ones are _R1 to _R${MAX_TOKEN_GENERATION}, with no zero in front`;
export const badTokenNames = (bad: string[], worker: string): string =>
  `${notTokenNames(bad)}. While bound to ${worker}, ctx.tokens throws TokenSecretMissing. Delete with ${deleteCommands(bad, worker)}`;

export interface RotateTokensOptions {
  client: CfClient;
  worker: string;
  yes?: boolean;
  emergency?: boolean;
  pruneOldGenerations?: boolean;
  log: (line: string) => void;
  /** The command that repeats this rotation, and no other kind of the same run. */
  command: string;
  deployCommand: string;
}

/** Refuses a run that would delete keys without `--yes`. Before any change, of this kind or of another in the same run. */
export function checkRotateTokens(o: Pick<RotateTokensOptions, "yes" | "emergency" | "pruneOldGenerations">): void {
  if (o.emergency && o.pruneOldGenerations) throw new Error("--tokens --emergency already deletes every older generation: leave out --prune-old-generations");
  if (o.yes) return;
  if (o.emergency) throw new Error("--tokens --emergency replaces the token key and deletes every older one: every token and link already sent stops working; pass --yes to proceed");
  if (o.pruneOldGenerations) throw new Error('--tokens --prune-old-generations deletes the token keys older than the current one: the tokens and links they signed stop working, those minted with ttlMs: "never" included; pass --yes to proceed');
}

export async function rotateTokens(o: RotateTokensOptions): Promise<{ added: string; removed: string[] }> {
  checkRotateTokens(o);
  const { client, worker, log } = o;
  const { gens, bad } = tokenGenerations(await secretNames(client, worker));
  if (bad.length) throw new Error(`keys rotate --tokens: ${badTokenNames(bad, worker)}. Nothing was changed`);
  const current = gens.at(-1);
  // The first one has no suffix: the runtime refuses `_R0`.
  const next = current ? `${TOKEN_SECRET}_R${current.gen + 1}` : TOKEN_SECRET;
  if (current && current.gen >= MAX_TOKEN_GENERATION) throw new Error(`keys rotate --tokens: ${current.name} is the last generation that fits in a token; nothing was changed`);
  const remove = gens.filter((g) => o.emergency || (o.pruneOldGenerations && g !== current)).map((g) => g.name);

  if (o.emergency) log(`  let no deploy run until this ends: a version uploaded before the deletion and started after it brings the leaked key back`);
  // The list is read right before this write. Two rotations at once still race: they must not run together.
  const put = await putNewSecret(client, worker, next, newTokenSecret());
  if (put.state !== "written") {
    const failed = `keys rotate --tokens: ${next} could not be written (${put.error})`;
    if (put.state === "refused") throw new Error(`${failed}; nothing was changed. Once the cause is fixed, run ${o.command}`);
    // Another run would take a write that landed for the generation that signed until now, and
    // `--prune-old-generations` would delete the one that did.
    throw new Error(
      `${failed}, and it is not known whether it was. No generation was deleted. Before anything else, look for ${next} in \`bunx wrangler secret list --name ${worker}\`. ` +
        `If it is there, it signs${remove.length ? `: finish with ${deleteCommands(remove, worker)}, not with another rotation` : " and the rotation is done"}. If it is not, wait a minute and look again; only then run ${o.command}`,
    );
  }
  if (put.error) log(`  tokens: the write of ${next} failed (${put.error}), but ${next} is there`);
  log(`  tokens: ${next} signs from now on`);

  const removed: string[] = [];
  for (const name of remove) {
    try {
      await deleteSecret(client, worker, name);
    } catch (e) {
      const left = remove.filter((n) => !removed.includes(n));
      throw new Error(
        `keys rotate --tokens: ${next} signs, but ${name} could not be deleted (${(e as Error).message}). ` +
          `${removed.length ? `Deleted: ${removed.join(", ")}. ` : ""}Still bound (${name} perhaps not): ${left.join(", ")}. ` +
          `${o.emergency ? "Whoever holds a leaked key can still use it. " : ""}Finish with ${deleteCommands(left, worker)}, not with another rotation, which would delete more than these`,
      );
    }
    removed.push(name);
  }

  const kept = gens.filter((g) => !remove.includes(g.name)).map((g) => g.name);
  if (removed.length) log(`  tokens: deleted ${removed.join(", ")}: the tokens and links signed by ${removed.length === 1 ? "it" : "them"} no longer work`);
  if (o.pruneOldGenerations && current) log(`  tokens: run --prune-old-generations once: a second run is a second rotation, and deletes ${current.name}, which signed until now`);
  if (kept.length) log(`  tokens: ${kept.join(", ")} still verif${kept.length === 1 ? "ies" : "y"} the tokens already sent`);
  if (o.emergency) log(`  warning: secrets belong to Worker versions. Rolling the Worker back to a version from before now brings the leaked key back: after such a rollback run ${o.deployCommand}, then ${o.command}`);
  return { added: next, removed };
}
