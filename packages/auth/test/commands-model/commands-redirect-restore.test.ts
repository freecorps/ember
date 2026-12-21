/**
 * #235's command delivery (`commands.ts`, model C, jobs in `jobs.ts`; docs/design/auth-commands.md §4.3, §5.5): two
 * commands by a directory key, redirected, with a bookmark of the app shard and a restore to it anywhere (the restored
 * timeline keeps the rows it had, with their ids, and writes new ones; the erased timeline's calls still in flight may
 * land). Every reachable state explored.
 *
 * The seeded bug: a redirect re-enqueueing the command under a new id. The restored timeline still holds the row on
 * D's pair under its old id, the erased one sent the new id to H, so the command applies twice (C-once). Without a
 * restore the new id is used once, and the bug hides. Under a minute and a half.
 */
import { describe, expect, it } from "vitest";
import { explore } from "./checker.ts";
import { commandsModel } from "./commands.ts";
import { COMMANDS } from "./jobs.ts";

describe("#235 model C: redirected commands across the app shard's restore", () => {
  it("two keyed commands, the app shard restored anywhere: each applied once on the holder, one onComplete each", () => {
    const r = explore(commandsModel(COMMANDS.redirectRestore));
    expect(r.failing).toBeNull();
    expect(r.states).toBe(574_586);
    expect(r.counts).toEqual({ "answers": 44_466, "applied": 40_040, "duplicates": 20_173, "lost": 76_822, "redirects": 22_277, "restore": 39_608, "sends": 11_222, "staleAnswers": 43_091, "timeouts": 9_248 });
  }, 300_000);
  it("seeded: a redirect under a new id", () => {
    const r = explore(commandsModel(COMMANDS.redirectRestore, { redirectNewId: true }));
    expect(r.failing?.violations[0]).toBe("C-once: command 1 applied 2 times (completion)");
    expect(r.failing!.path).toEqual(["insert D", "send D", "deliver 1", "prepare D#1", "commit D#1", "reply D#1", "bookmark S", "recv 1", "send H", "restore S"]);
  }, 60_000);
});
