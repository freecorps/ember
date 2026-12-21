/**
 * #235's command delivery (`commands.ts`, model C, jobs in `jobs.ts`; docs/design/auth-commands.md §4–§6): every
 * reachable state of each job explored, C-once, C-result and C-order after each step, C-final from each state. The
 * counts show each mechanism run (sends, timeouts, duplicates deduped by `seen`, stale answers dropped, crashes,
 * lost answers, transient failures, restores).
 *
 * This file: commands to one Auth shard, across an app-shard crash after commit, an Auth crash mid-batch (the
 * issue's acceptance criterion), a lost answer, a transient failure, a timed-out call re-sent while the first still
 * runs, and the app shard's restore to a bookmark anywhere. The seeded bugs, each caught at its shortest path:
 * - `seen` written outside the effect's transaction: a crash between them applies the command twice (C-once);
 * - `seen` not checked again inside the transaction: two calls with the same rows both commit (C-once);
 * - the answered rows deleted apart from scheduling `onComplete`: a crash between loses it (C-final);
 * - `seen` forgotten once answered: a timed-out call's re-send applies again (C-once);
 * - the id drawn at send, not at insert: a re-send is a new command (C-once);
 * - a transient failure skipped: the next command applies first (C-order);
 * - dedup by the source's sequence, not by id (#396's hazard in this direction): the restored app shard's new command
 *   is taken for an old one and gets its result (C-result);
 * - a permanent failure written to `seen` without re-checking it (M1): a timed-out call's re-send prepares while the
 *   first commits, fails at its commit, and reports the command's own applied effect as its failure (C-result).
 * - `HookFailed` written without re-checking `seen`: it contradicts the effect a call timed out had made (C-result);
 * - a transient failure counted as a hook's: the command fails for good before its hook threw often enough (C-hook).
 * Under a minute.
 */
import { describe, expect, it } from "vitest";
import { explore } from "./checker.ts";
import { commandsModel, type CommandsOptions, type CommandsSeed } from "./commands.ts";
import { COMMANDS } from "./jobs.ts";

const run = (o: CommandsOptions, seed: CommandsSeed = {}) => explore(commandsModel(o, seed));

describe("#235 model C: commands to one Auth shard", () => {
  it("an app-shard crash after commit, an Auth crash mid-batch, a lost answer, a transient failure: applied exactly once, in order, one onComplete each", () => {
    const r = run(COMMANDS.exact);
    expect(r.failing).toBeNull();
    expect(r.states).toBe(67_040);
    expect(r.counts).toEqual({ "answers": 2_587, "applied": 4_892, "crash:A": 1_168, "crash:S": 14_850, "duplicates": 6_741, "lost": 2_644, "sends": 2_783, "staleAnswers": 1_855, "timeouts": 1_311, "transient": 1_801 });
  }, 120_000);
  it("the app shard restored to a bookmark anywhere: its pending commands deduped by id, its new ones applied", () => {
    const r = run(COMMANDS.restore);
    expect(r.failing).toBeNull();
    expect(r.states).toBe(138_939);
    expect(r.counts).toEqual({ "answers": 5_470, "applied": 8_767, "crash:A": 2_720, "duplicates": 8_793, "lost": 5_867, "restore": 9_270, "sends": 4_769, "staleAnswers": 3_076, "timeouts": 3_996 });
  }, 120_000);
  it("the app's hook throws: retried, then HookFailed with nothing applied, and the pair goes on; never against an effect made", () => {
    const r = run(COMMANDS.hook);
    expect(r.failing).toBeNull();
    expect(r.states).toBe(216_600);
    expect(r.counts).toEqual({ "answers": 9_124, "applied": 18_137, "crash:A": 4_209, "duplicates": 16_032, "duplicates:hook": 1_764, "hookFailed": 5_493, "hookThrows": 12_270, "sends": 4_970, "staleAnswers": 11_129, "timeouts": 5_414, "transient": 8_969 });
  }, 120_000);
  it("the app shard restored between the throws: the count is the Auth shard's, and goes on", () => {
    const r = run(COMMANDS.hookRestore);
    expect(r.failing).toBeNull();
    expect(r.states).toBe(93_724);
    expect(r.counts).toEqual({ "answers": 6_146, "applied": 4_044, "duplicates": 8_513, "duplicates:hook": 414, "hookFailed": 1_571, "hookThrows": 2_870, "lost": 6_174, "restore": 7_551, "sends": 4_239, "staleAnswers": 3_242, "timeouts": 3_746 });
  }, 120_000);
});

describe("#235 model C: seeded bugs, each caught at its shortest path", () => {
  const cases: Array<[string, CommandsSeed, CommandsOptions, string, string[]]> = [
    ["seen written outside the effect's transaction", { seenOutsideTx: true }, COMMANDS.exact, "C-once: command 1 applied 2 times (completion)",
      ["insert A", "send A", "deliver 1", "prepare A#1", "commit A#1", "crash A"]],
    ["seen not checked again inside the transaction", { noRecheck: true }, COMMANDS.exact, "C-once: command 1 applied 2 times (completion)",
      ["insert A", "send A", "timeout A", "send A", "deliver 1", "deliver 2", "prepare A#1", "prepare A#2"]],
    ["the answered rows deleted apart from their onComplete", { resultApart: true }, COMMANDS.exact, "C-final: onComplete of command 1 ran 0 times",
      ["insert A", "send A", "deliver 1", "prepare A#1", "commit A#1", "reply A#1", "recv 1", "crash S"]],
    ["seen forgotten once answered", { pruneOnAnswer: true }, COMMANDS.exact, "C-once: command 1 applied 2 times (completion)", ["insert A", "send A", "timeout A"]],
    ["the id drawn at send", { idAtSend: true }, COMMANDS.exact, "C-once: command 1 applied 2 times (completion)", ["insert A", "send A", "timeout A"]],
    ["a transient failure skipped", { skipTransient: true }, COMMANDS.exact, "C-order: on A, command 1 (pair A) applied after command 2 (completion)",
      ["insert A", "insert A", "send A", "deliver 1", "prepare A#1", "transient A#1"]],
    ["dedup by the source's sequence", { seqDedup: true }, COMMANDS.restore, 'C-result: onComplete of command 2 got {"k":"ok","at":"A","n":1}, the effect recorded undefined (completion)',
      ["bookmark S", "insert A", "send A", "restore S"]],
    ["a permanent failure written without re-checking seen", { failNoRecheck: true }, COMMANDS.exact, 'C-result: onComplete of command 1 got {"k":"fail"}, the effect recorded {"k":"ok","at":"A","n":1} (completion)',
      ["insert A", "send A", "timeout A", "send A", "deliver 1", "deliver 2", "prepare A#1", "prepare A#2", "commit A#1", "fail A#2"]],
    ["HookFailed written without re-checking seen", { hookNoRecheck: true }, COMMANDS.hook, 'C-result: onComplete of command 1 got {"k":"hookFailed"}, the effect recorded {"k":"ok","at":"A","n":1} (completion)',
      ["insert A", "send A", "timeout A", "send A", "timeout A", "deliver 1", "prepare A#1", "hook A#1", "count A#1", "crash A", "send A", "deliver 2", "deliver 3", "prepare A#2", "prepare A#3", "hook A#3", "commit A#2"]],
    ["a transient failure counted as a hook's", { transientCounts: true }, COMMANDS.hook, "C-hook: command 1 failed HookFailed after its hook threw 1 time(s), fewer than 2",
      ["insert A", "send A", "timeout A", "send A", "deliver 1", "deliver 2", "prepare A#1", "hook A#1", "count A#1", "prepare A#2", "transient A#2"]],
  ];
  for (const [name, seed, job, want, path] of cases) {
    it(name, () => {
      const r = run(job, seed);
      expect(r.failing?.violations[0]).toBe(want);
      expect(r.failing!.path).toEqual(path);
    }, 60_000);
  }
  it("dedup by the source's sequence needs a restore: without one, every invariant holds", () => {
    expect(run(COMMANDS.exact, { seqDedup: true }).failing).toBeNull();
  }, 120_000);
});
