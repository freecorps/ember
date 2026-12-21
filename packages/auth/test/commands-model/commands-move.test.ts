/**
 * #235's command delivery (`commands.ts`, model C, jobs in `jobs.ts`; docs/design/auth-commands.md §4.3, §5.2): a
 * command by a directory key while the key's binding moves between holders H and G (a holder releases: it drops its
 * binding and its release reaches D later; D's entry is then pending, then bound again under a new bid), with a lost
 * answer, or with the app shard's restore to a bookmark anywhere, or with time passing. Every reachable state
 * explored. D redirects to `(holder, bid)`; a holder applies only under its current bid, else answers `notHeld`; the
 * row goes back to D's pair naming the bid that failed; D re-resolves only when its cached redirect still names that
 * bid (a compare-and-set), answers `retry` while that binding is still its entry (the release not arrived) or while
 * the entry is pending, and past N re-resolutions (N = 1 here) caches the terminal `KeyUnstable`. With a clock, `seen`
 * entries expire, and every target refuses a command past the cutoff that it has no entry for (`CommandExpired`).
 *
 * Invariants beyond C-once, C-result, C-order and C-final: **C-term**, D redirects a command to at most N + 1
 * bindings; **C-unstable**, `KeyUnstable` only after N + 1 bindings (the key really moved N times under the command).
 *
 * The seeded bugs, each caught at its shortest path:
 * - `notHeld` answered from D's cache again (no re-resolve): the command loops between D and the old holder for ever
 *   (the completion does not converge);
 * - D answering the same redirect while the failed binding is still its entry: the row bounces between D and H until
 *   the release lands, each bounce counted, and the command fails `KeyUnstable` though its key never moved (C-unstable);
 * - no terminal result after N: D chases the key to a third binding (C-term);
 * - a holder applying without checking the bid: H applies after releasing, the key moves to G, and the restored app
 *   shard's re-send makes G apply too (C-once);
 * - D's redirect not cached: the restored app shard sends the row to D again, which redirects it to the new holder,
 *   and the command applies on both (C-once);
 * - D re-resolving on any `notHeld`, without the compare-and-set: the restored app shard's row still carries H's first
 *   `notHeld`; D re-resolves it past G's redirect, which G applied, into a `KeyUnstable` (C-result);
 * - no age check: H applies while S has stopped waiting (a timeout), time passes beyond the retention, and S's re-send
 *   finds no `seen` entry anywhere; without the cutoff it is applied as new (C-once).
 * Under forty seconds.
 */
import { describe, expect, it } from "vitest";
import { explore } from "./checker.ts";
import { commandsModel, type CommandsOptions, type CommandsSeed } from "./commands.ts";
import { COMMANDS } from "./jobs.ts";

const run = (o: CommandsOptions, seed: CommandsSeed = {}) => explore(commandsModel(o, seed));

describe("#235 model C: a keyed command while its binding moves", () => {
  it("the binding moving twice, each release reaching D late, a lost answer: applied once, or KeyUnstable after N re-resolutions", () => {
    const r = run(COMMANDS.move);
    expect(r.failing).toBeNull();
    expect(r.states).toBe(169_155);
    expect(r.counts).toEqual({ "answers": 3_032, "applied": 2_858, "duplicates": 3_178, "lost": 4_565, "moves": 30_689, "notHeld": 2_872, "pending": 386, "redirects": 2_046, "releasePending": 832, "sends": 1_788, "staleAnswers": 2_478, "timeouts": 1_788, "unstable": 2 });
  }, 120_000);
  it("the binding moving twice, the app shard restored anywhere: a stale notHeld never re-resolves a newer redirect", () => {
    const r = run(COMMANDS.moveRestore);
    expect(r.failing).toBeNull();
    expect(r.states).toBe(52_905);
    expect(r.counts).toEqual({ "answers": 2_533, "applied": 432, "duplicates": 2_030, "moves": 3_183, "notHeld": 836, "pending": 512, "redirects": 869, "releasePending": 159, "restore": 3_863, "sends": 2_706, "staleAnswers": 1_729, "timeouts": 2_487, "unstable": 25 });
  }, 120_000);
  it("time passing, seen entries expiring, the app shard restored anywhere: an old command is refused, never applied twice", () => {
    const r = run(COMMANDS.expiry);
    expect(r.failing).toBeNull();
    expect(r.states).toBe(165_902);
    expect(r.counts).toEqual({ "answers": 6_022, "applied": 607, "duplicates": 3_800, "expired": 5_716, "moves": 762, "notHeld": 375, "pending": 750, "redirects": 1_930, "releasePending": 122, "restore": 9_819, "sends": 5_422, "staleAnswers": 6_593, "swept": 30_671, "timeouts": 4_869 });
  }, 120_000);
});

describe("#235 model C: seeded bugs of the holder change and the retention, each caught at its shortest path", () => {
  const cases: Array<[string, CommandsSeed, CommandsOptions, string, string[]]> = [
    ["notHeld answered from D's cache again", { notHeldReusesCache: true }, COMMANDS.move, "no convergence within 300 steps (enabled: timeout D | recv 55)",
      ["insert D", "send D", "deliver 1", "prepare D#1", "commit D#1", "release key"]],
    ["D answering the same redirect while the release is on its way", { notHeldRedirectsSameBid: true }, COMMANDS.move, "C-unstable: command 1 failed KeyUnstable after 1 binding(s) of its key, fewer than N + 1 = 2 (completion)",
      ["insert D", "send D", "deliver 1", "prepare D#1", "commit D#1", "reply D#1", "recv 1", "send H", "deliver 2", "prepare H#2", "release key", "commit H#2", "reply H#2", "recv 2", "send D", "deliver 3", "prepare D#3", "commit D#3"]],
    ["no terminal result after N re-resolutions", { noTerminalAfterN: true }, COMMANDS.move, "C-term: D redirected command 1 to 3 bindings, past N + 1 = 2 (completion)",
      ["insert D", "send D", "deliver 1", "prepare D#1", "commit D#1", "reply D#1", "recv 1", "send H", "deliver 2", "prepare H#2", "release key", "commit H#2", "reply H#2", "recv 2", "send D", "deliver 3", "prepare D#3", "released at D", "bind key", "commit D#3", "release key"]],
    ["a holder applying without checking the bid", { holderNoBid: true }, COMMANDS.moveRestore, "C-once: command 1 applied 2 times (completion)",
      ["insert D", "send D", "deliver 1", "prepare D#1", "commit D#1", "reply D#1", "recv 1", "send H", "deliver 2", "prepare H#2", "release key", "commit H#2", "reply H#2", "released at D", "bind key", "bookmark S", "recv 2", "send D", "deliver 3", "prepare D#3", "commit D#3", "reply D#3", "recv 3", "send G", "deliver 4", "prepare G#4", "commit G#4", "release key", "restore S"]],
    ["D's redirect not cached", { noRedirectCache: true }, COMMANDS.moveRestore, "C-once: command 1 applied 2 times (completion)",
      ["insert D", "send D", "deliver 1", "prepare D#1", "commit D#1", "reply D#1", "bookmark S", "recv 1", "send H", "deliver 2", "prepare H#2", "commit H#2", "release key", "restore S"]],
    ["D re-resolving without the compare-and-set", { redirectNoCas: true }, COMMANDS.moveRestore, 'C-result: onComplete of command 1 got {"k":"unstable"}, the effect recorded {"k":"ok","at":"G","n":1} (completion)',
      ["insert D", "send D", "deliver 1", "prepare D#1", "commit D#1", "reply D#1", "recv 1", "send H", "deliver 2", "prepare H#2", "release key", "commit H#2", "reply H#2", "recv 2", "send D", "deliver 3", "prepare D#3", "released at D", "bind key", "commit D#3", "reply D#3", "bookmark S", "recv 3", "send G", "restore S"]],
    ["no age check against the retention", { noAgeCheck: true }, COMMANDS.expiry, "C-once: command 1 applied 2 times (completion)",
      ["insert D", "send D", "deliver 1", "prepare D#1", "commit D#1", "reply D#1", "recv 1", "send H", "timeout H", "deliver 2", "prepare H#2", "commit H#2", "tick", "tick"]],
  ];
  for (const [name, seed, job, want, path] of cases) {
    it(name, () => {
      const r = run(job, seed);
      expect(r.failing?.violations[0]).toBe(want);
      expect(r.failing!.path).toEqual(path);
    }, 120_000);
  }
});
