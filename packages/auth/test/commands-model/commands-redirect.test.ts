/**
 * #235's command delivery (`commands.ts`, model C, jobs in `jobs.ts`; docs/design/auth-commands.md §4.3): a command by
 * a directory key goes to the key's directory shard D, which redirects it to the holder H; the app shard moves the
 * row, same id, to H's pair in the transaction that records the answer. Every reachable state explored, across an
 * app-shard crash, an Auth crash (D, H or A), a lost answer and a timed-out call re-sent.
 *
 * The seeded bug: the redirect deleting the row in one transaction and inserting it on H's pair in a later one, so a
 * crash between loses the command (C-final). Under a minute and a half.
 */
import { describe, expect, it } from "vitest";
import { explore } from "./checker.ts";
import { commandsModel } from "./commands.ts";
import { COMMANDS } from "./jobs.ts";

describe("#235 model C: commands by a directory key, redirected to the holder", () => {
  it("a keyed command then one to A, with the crashes and a lost answer: applied once on the holder, in order, one onComplete each", () => {
    const r = explore(commandsModel(COMMANDS.redirect));
    expect(r.failing).toBeNull();
    expect(r.states).toBe(452_686);
    expect(r.counts).toEqual({ "answers": 32_096, "applied": 19_297, "crash:A": 7_861, "crash:D": 12_544, "crash:H": 8_115, "crash:S": 48_847, "duplicates": 21_719, "lost": 61_427, "redirects": 27_247, "sends": 11_026, "staleAnswers": 47_271, "timeouts": 4_593 });
  }, 300_000);
  it("seeded: the redirect deleting the row before re-enqueueing it, in two transactions", () => {
    const r = explore(commandsModel(COMMANDS.redirect, { redirectDeleteFirst: true }));
    expect(r.failing?.violations[0]).toBe("C-final: command 1 applied 0 times");
    expect(r.failing!.path).toEqual(["insert D", "send D", "deliver 1", "prepare D#1", "commit D#1", "reply D#1", "recv 1", "crash S"]);
  }, 60_000);
});
