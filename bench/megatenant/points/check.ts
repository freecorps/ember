// Keep the expected routes independent of the router's map lookup.
export type Counts = { gets: number; patches: number; refused: number };
export type Config = { ranges: 0 | 1 | 4 | 64; operations: number; seed: number };
export const counts = (): Counts => ({ gets: 0, patches: 0, refused: 0 });

export function checkPath(index: number, path: string[], owner: string, directory: string, stale: boolean) {
  const expected = stale ? [owner, directory, owner] : directory && !index ? [directory, owner] : [owner];
  if (path.length !== expected.length || expected.some((name, i) => name !== path[i]))
    throw new Error(`Unexpected RPCs at ${index}: ${JSON.stringify(path)}`);
}

export function reconcile(sent: Counts, actual: Counts, ids: string[], values: number[], expected: Map<string, number>) {
  if (sent.gets !== actual.gets || sent.patches !== actual.patches || sent.refused !== actual.refused)
    throw new Error("Recipient counters disagree");
  if (values.length !== ids.length || ids.some((id, i) => !expected.has(id) || values[i] !== expected.get(id)))
    throw new Error("Final values disagree");
}
