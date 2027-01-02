// Keep the expected routes independent of the router's map lookup.
export type Counts = { gets: number; patches: number; refused: number; replays: number };
export type Config = { ranges: 0 | 1 | 4 | 64; operations: number; seed: number; retained?: boolean; dispatchQueries?: boolean; fixedRpc?: boolean; resident?: boolean };
export const counts = (): Counts => ({ gets: 0, patches: 0, refused: 0, replays: 0 });

export function checkPath(index: number, path: string[], owner: string, directory: string, stale: boolean) {
  const expected = stale ? [owner, directory, owner] : directory && !index ? [directory, owner] : [owner];
  if (path.length !== expected.length || expected.some((name, i) => name !== path[i]))
    throw new Error(`Unexpected RPCs at ${index}: ${JSON.stringify(path)}`);
}

export function reconcile(sent: Counts, actual: Counts, ids: string[], values: number[], expected: Map<string, number>) {
  if (sent.gets !== actual.gets || sent.patches !== actual.patches || sent.refused !== actual.refused || sent.replays !== actual.replays)
    throw new Error("Recipient counters disagree");
  if (values.length !== ids.length || ids.some((id, i) => !expected.has(id) || values[i] !== expected.get(id)))
    throw new Error("Final values disagree");
}

export function checkOutcome(bytes: unknown, id: string, n: number) {
  if (bytes !== JSON.stringify({ _id: id, n })) throw new Error("Wrong retained response");
}

export function checkReadOnly(written: number, guard: number) {
  if (written !== 0 || guard !== 0) throw new Error("Replay or refusal wrote rows");
}

type RouteCounts = { calls: number; loads: number; joins: number; hits: number; refreshes: number;
  refreshLoads: number; lastRanges: number | null; ownerCalls: number };

// Each run starts with a cold get, then expires one get and one patch in
// succession. Replays must be direct and must not change the query counters.
export function checkMetrics(snapshot: Record<"query" | "mutation", RouteCounts>, ranges: number, operations: number, replays: number) {
  for (const kind of ["query", "mutation"] as const) {
    const c = snapshot[kind], cold = Number(kind === "query");
    const calls = operations / 2 + (kind === "mutation" ? replays : 0);
    if (c.calls !== calls || c.ownerCalls !== calls + 1 || c.loads !== cold || c.joins !== 0 ||
        c.refreshes !== 1 || c.refreshLoads !== 1 || c.hits !== calls - cold - 1 || c.lastRanges !== ranges)
      throw new Error(`Unexpected ${kind} Worker counters: ${JSON.stringify(c)}`);
  }
}
