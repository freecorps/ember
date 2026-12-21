/**
 * #235's command delivery (`commands.ts`, model C, jobs in `jobs.ts`; docs/design/auth-commands.md §4.3): a command by
 * a directory key while the key's binding moves between holders H and G (each move through a pending entry, every
 * binding under a new bid), with a lost answer, or with the app shard's restore to a bookmark anywhere. Every
 * reachable state explored. D redirects to `(holder, bid)`; a holder applies only under its current bid, else answers
 * `notHeld`; the row goes back to D's pair naming the bid that failed, and D re-resolves only when its cached redirect
 * still names that bid (a compare-and-set); a pending entry answers `retry`.
 *
 * The seeded bugs (M2), each caught at its shortest path:
 * - `notHeld` answered from D's cache again (no re-resolve): the command loops between D and the old holder forever
 *   (the completion does not converge);
 * - a holder applying a redirect without checking the bid: G applies the command, the key moves back to H, and a
 *   delayed delivery redirected under H's first bid lands there and applies again (C-once);
 * - D's redirect not cached in `seen`: the restored app shard sends the row to D again, which redirects it to the new
 *   holder, and the command applies on both (C-once);
 * - D re-resolving on any `notHeld`, without the compare-and-set: the restored app shard's row still carries H's
 *   first `notHeld`; D re-resolves it though its cache already names G's redirect, which G applied (C-once).
 * Under thirty seconds.
 */
import { describe, expect, it } from "vitest";
import { explore } from "./checker.ts";
import { commandsModel, type CommandsOptions, type CommandsSeed } from "./commands.ts";
import { COMMANDS } from "./jobs.ts";

const run = (o: CommandsOptions, seed: CommandsSeed = {}) => explore(commandsModel(o, seed));

describe("#235 model C: a keyed command while its binding moves", () => {
  it("the binding moving H → G → H through pending, a lost answer: applied once, by the holder of the bid it was sent under", () => {
    const r = run(COMMANDS.move);
    expect(r.failing).toBeNull();
    expect(r.states).toBe(124_459);
    expect(r.counts).toEqual({ "answers": 2_977, "applied": 2_818, "duplicates": 3_172, "lost": 4_531, "moves": 30_689, "notHeld": 2_872, "pending": 1_218, "redirects": 2_048, "sends": 1_777, "staleAnswers": 2_458, "timeouts": 1_777 });
  }, 120_000);
  it("the binding moving twice, the app shard restored anywhere: a stale notHeld never re-resolves a newer redirect", () => {
    const r = run(COMMANDS.moveRestore);
    expect(r.failing).toBeNull();
    expect(r.states).toBe(39_079);
    expect(r.counts).toEqual({ "answers": 1_880, "applied": 391, "duplicates": 1_427, "moves": 4_578, "notHeld": 742, "pending": 608, "redirects": 613, "restore": 2_777, "sends": 1_971, "staleAnswers": 1_258, "timeouts": 1_813 });
  }, 120_000);
});

describe("#235 model C: seeded bugs of the holder change, each caught at its shortest path", () => {
  const cases: Array<[string, CommandsSeed, CommandsOptions, string, string[]]> = [
    ["notHeld answered from D's cache again", { notHeldReusesCache: true }, COMMANDS.move, "no convergence within 300 steps (enabled: send H)",
      ["insert D", "send D", "deliver 1", "prepare D#1", "commit D#1", "release key"]],
    ["a holder applying without checking the bid", { holderNoBid: true }, COMMANDS.move, "C-once: command 1 applied 2 times (completion)",
      ["insert D", "send D", "deliver 1", "prepare D#1", "commit D#1", "reply D#1", "recv 1", "send H", "timeout H", "send H", "deliver 3", "prepare H#3", "release key", "commit H#3", "reply H#3", "recv 3", "send D", "deliver 4", "prepare D#4", "bind key", "commit D#4", "reply D#4", "recv 4", "send G", "deliver 5", "prepare G#5", "commit G#5", "release key"]],
    ["D's redirect not cached", { noRedirectCache: true }, COMMANDS.moveRestore, "C-once: command 1 applied 2 times (completion)",
      ["insert D", "send D", "deliver 1", "prepare D#1", "commit D#1", "reply D#1", "bookmark S", "recv 1", "send H", "deliver 2", "prepare H#2", "commit H#2", "release key", "restore S"]],
    ["D re-resolving without the compare-and-set", { redirectNoCas: true }, COMMANDS.moveRestore, "C-once: command 1 applied 2 times (completion)",
      ["insert D", "send D", "deliver 1", "prepare D#1", "commit D#1", "reply D#1", "recv 1", "send H", "deliver 2", "prepare H#2", "release key", "commit H#2", "reply H#2", "recv 2", "send D", "deliver 3", "prepare D#3", "bind key", "commit D#3", "reply D#3", "bookmark S", "recv 3", "send G", "deliver 4", "prepare G#4", "commit G#4", "release key", "restore S"]],
  ];
  for (const [name, seed, job, want, path] of cases) {
    it(name, () => {
      const r = run(job, seed);
      expect(r.failing?.violations[0]).toBe(want);
      expect(r.failing!.path).toEqual(path);
    }, 120_000);
  }
});
