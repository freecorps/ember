/**
 * #235's uniqueness results (`conflicts.ts`, model U, jobs in `jobs.ts`; docs/design/auth-commands.md §6.2): every
 * reachable state of each job explored, U1 after each step, U-final from each state. A command's result is `conflict`
 * only when the directory's entry is active, so a command retried after its own crashed try never reports its own
 * pending entry as a conflict, and a conflict always names a real holder.
 *
 * The seeded bugs, each caught by the invariant it breaks:
 * - a pending entry read as a conflict: the command's own crashed try makes it report one, and no home holds the key
 *   (U-final);
 * - the commit not needing its grant (c2's trigger bug, through a command), and the holder answering `free` without
 *   fencing: two homes hold the key (U1);
 * - a permanent failure written without re-checking the result (M1): with two tries of one command at once, the second
 *   reads the first's active entry as a conflict and overwrites the command's own `ok` (U-final).
 * Under twenty seconds.
 */
import { describe, expect, it } from "vitest";
import { explore } from "./checker.ts";
import { conflictsModel, type ConflictsOptions, type ConflictsSeed } from "./conflicts.ts";
import { CONFLICTS } from "./jobs.ts";

const run = (o: ConflictsOptions, seed: ConflictsSeed = {}) => explore(conflictsModel(o, seed));

describe("#235 model U: uniqueness results through the directory", () => {
  it("one command alone on its key, tried again after its own crash and abort: it creates the row, never a conflict", () => {
    const r = run(CONFLICTS.alone);
    expect(r.failing).toBeNull();
    expect(r.states).toBe(6_119);
    expect(r.counts).toEqual({ "aborts": 61, "cancel": 331, "checks": 713, "commits": 193, "confirm": 242, "conflicts:pending": 135, "crashes": 80, "refusals": 43 });
  }, 60_000);
  it("two commands for one key on two homes: exactly one holds it, the other's result is the conflict", () => {
    const r = run(CONFLICTS.race);
    expect(r.failing).toBeNull();
    expect(r.states).toBe(464_057);
    expect(r.counts).toEqual({ "aborts": 5_266, "cancel": 18_868, "checks": 42_894, "commits": 19_937, "confirm": 28_808, "conflicts": 6_710, "conflicts:pending": 11_292, "crashes": 6_782, "refusals": 3_408 });
  }, 300_000);
  it("two tries of one command at once: the second's active conflict finds the first's result and keeps it", () => {
    const r = run(CONFLICTS.resend);
    expect(r.failing).toBeNull();
    expect(r.states).toBe(25_267);
    expect(r.counts).toEqual({ "aborts": 354, "cancel": 1_042, "checks": 2_923, "commits": 658, "confirm": 1_404, "conflicts:pending": 206, "conflicts:seen": 2, "crashes": 923, "refusals": 143 });
  }, 60_000);
});

describe("#235 model U: seeded bugs, each caught", () => {
  it("a pending entry read as a conflict: the command reports its own crashed try's entry", () => {
    const r = run(CONFLICTS.alone, { pendingIsConflict: true });
    expect(r.failing?.violations[0]).toBe("U-final: 0 homes hold K (results A conflict)");
    expect(r.failing!.path).toEqual(["try A", "crash A", "try A"]);
  }, 60_000);
  it("the commit not needing its grant: two homes hold the key", () => {
    const r = run(CONFLICTS.race, { noGrantCheck: true });
    expect(r.failing?.violations[0]).toMatch(/^U1: A and B both hold K/);
  }, 60_000);
  it("the holder answering free without fencing: two homes hold the key", () => {
    const r = run(CONFLICTS.race, { freeWithoutFence: true });
    expect(r.failing?.violations[0]).toMatch(/^U1: A and B both hold K/);
  }, 60_000);
  it("a permanent failure written without re-checking the result: the command reports its own row as the conflict", () => {
    const r = run(CONFLICTS.resend, { failNoRecheck: true });
    expect(r.failing?.violations[0]).toBe("U-final: A holds K with the result conflict");
    expect(r.failing!.path).toEqual(["try A", "try A", "reserve A/1", "grant A/1", "commit A#1"]);
  }, 60_000);
});
