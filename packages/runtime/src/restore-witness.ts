// Whether a source of numbered changes was restored to an earlier time, asked of one of its targets (#1011, contracts.md
// "Cross-shard replication"). Pure: auth's `test/witness-model/` runs these rules over every order of the steps.
// Nothing here is the Auth object's own: `global:main`'s replicas can use it too (#853).
//
// The generation of a Durable Object's bookmark moves with a restore, and by one each time the object starts after it was
// dropped from memory. A restored object cannot tell the two apart by what it holds: all of it is of the earlier time. So
// it keeps something outside, at one target, its **witness**, by one rule:
//
//   **No other target is sent a number above the last one that the witness confirmed.**
//
// Let the object be restored to a point P, where its counter was C. All it numbered after P is above C. If any target got
// something after P, the witness that P's state names had confirmed a number above C before. So the object asks that witness:
// - its mark is above C: restored;
// - its mark is C or less: no target holds anything that P's state does not know. Nothing has to be sent again.
//
// Any target's mark would not do: one that got nothing after P says nothing. What the rule needs besides:
// - Rows read for a resync hold changes that have no number yet, so then the resync takes a new number, which the witness
//   confirms before the rows leave.
// - Another witness: the one before is owed a last number, since P's state may name it.
// - No target can be told: the object names no witness from then on, and the next move counts as a restore.
//
// The numbers are told in ordinary rows, deletes of a row that never exists, so a shard of any version takes them.

/** A row that no target ever has: its delete changes nothing but the target's mark. */
export type WitnessRow = { table: string; id: string };
export type WitnessAsk = { prev: number; rows: Array<WitnessRow & { seq: number; op: "delete" }> };

/** How far one ask moves the numbers: above all that an erased time could still have under way to the witness. */
const ASK_GAP = 2 ** 24;

/** The generation went up by exactly one, as it does by itself. By more, or back: only a restore was seen to do that. */
export const oneStep = (from: string, to: string): boolean => parseInt(to, 16) - parseInt(from, 16) === 1;

/**
 * What to send the witness: `last`, the number it confirmed last; `counter`, the last one the source gave. Two rows, applied
 * in one transaction there: the first is skipped exactly when the witness's mark is above `counter`, and the second lifts
 * the mark past what the erased time may still have under way to it. Null: no room is left below `highest`.
 */
export function witnessAsk(row: WitnessRow, last: number, counter: number, highest: number): WitnessAsk | null {
  const top = Math.min(counter + ASK_GAP, highest);
  return top < counter + 2 ? null : { prev: last, rows: [counter + 1, top].map((seq) => ({ ...row, seq, op: "delete" as const })) };
}
/** The source's counter, and the witness's confirmed number, once the witness said that there was no restore. */
export const askedUpTo = (ask: WitnessAsk): number => ask.rows[1]!.seq;

/** Why the answer does not rule a restore out, or null: there was none. */
export function witnessSays(ask: WitnessAsk, answer: { seq: number; applied: number; skipped: number; resync?: boolean }): string | null {
  if (answer.resync) return "the shard asked has lost what it was sent";
  if (answer.skipped !== 0) return "the shard asked holds a change that this object does not know";
  if (answer.applied !== ask.rows.length || answer.seq !== askedUpTo(ask)) return "the shard asked gave an answer that says nothing";
  return null;
}
