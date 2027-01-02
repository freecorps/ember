// Give every planted bug its first chunk before speculating on later seeds.
// The parent serializes assignment and delivery. Children can finish in any order.
type Witness = { seed: number; violation: string };
type Search = { fault: string; at: number; first: Witness | null };
type Chunk = { index: number; fault: string; from: number; to: number };

export function faultSearch(names: string[], from: number, seeds: number, size: number) {
  const end = from + seeds;
  const searches: Search[] = names.map(fault => ({ fault, at: from, first: null }));
  let initial = 0;
  function next(): Chunk | null {
    const index = initial < searches.length ? initial++ : searches.findIndex(s => !s.first && s.at < end);
    if (index < 0) return null;
    const search = searches[index]!;
    const start = search.at;
    search.at = Math.min(start + size, end);
    return { index, fault: search.fault, from: start, to: search.at };
  }

  function took(task: Chunk, { bad }: { bad: Witness[] }) {
    // A late report from an earlier chunk can still replace the witness.
    const search = searches[task.index]!;
    for (const b of bad) if (!search.first || b.seed < search.first.seed) search.first = b;
  }

  return { next, took, searches };
}

/** A fresh control and an exact replay are both required, even when the
 * original symptom already matched the fault's pattern. */
export async function confirmWitness(fault: string, witness: Witness, symptom: RegExp,
  run: (seed: number, fault?: string) => Promise<string | null>) {
  const control = await run(witness.seed);
  const replay = await run(witness.seed, fault);
  if (control !== null || replay !== witness.violation || !symptom.test(witness.violation))
    throw new Error(`unconfirmed ${fault} at seed ${witness.seed}: control=${control}, replay=${replay}`);
}

/** Compiled variants can stay resident after references are dropped. Only
 * fault workers switch bundles. Wait for exit before replacing one. */
const FAULT_TASKS = 8;
export async function workerSlot<T extends { fault?: string | undefined }>(next: () => T | null,
  launch: (first: T, more: () => T | null) => Promise<void>) {
  for (let first = next(); first; first = next()) {
    let remaining = first.fault === undefined ? Infinity : FAULT_TASKS - 1;
    await launch(first, () => remaining-- > 0 ? next() : null);
  }
}
