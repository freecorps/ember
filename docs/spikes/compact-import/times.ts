// Spike for compact imports (#216): a compact row's `_rowid` is its `_creationTime` in whole units, one row for each unit. Convex gives
// each insert of a mutation the next float64 after the one before (`CreationTime::increment`), 1/4096 ms today, and its export is in
// the order of `_id`, which is random. How many documents have to move to a free unit, how far, and does their order stay?
//
//   bun --conditions=@freecorps/ember-source docs/spikes/compact-import/times.ts
import { seededRandom } from "../../../packages/server/src/index.ts";

const N = 200_000;
const STEP = 2 ** -12;
type Doc = { id: number; ct: number };

/**
 * Mutations of `size` documents of the table (`mixed`: each of 1 to `size`), `gap` ms apart on average. `tied`: the share that starts at the same time as the one
 * before (two transactions at once, right after a commit: `CreationTime::for_transaction` then takes the next whole ms for both).
 */
function documents(size: number, gap: number, tied: number, mixed: boolean): Doc[] {
  const r = seededRandom(size);
  const out: Doc[] = [];
  let [now, start, last] = [1.767e12, 1.767e12, 0];
  while (out.length < N) {
    if (r() >= tied) start = now = Math.max(now + Math.floor(r() * 2 * gap * 4096) / 4096, last + STEP);
    last = Math.max(last, start);
    const n = mixed ? 1 + Math.floor(r() * size) : size;
    for (let i = 0; i < n; i++) out.push({ id: out.length, ct: (last = Math.max(last, start + i * STEP), start + i * STEP) });
  }
  // Ids are random: they say nothing of the order of the inserts.
  const ids = shuffled(out.map((_, i) => i));
  return out.map((d, i) => ({ ...d, id: ids[i]! }));
}

/** Each batch in the order of its times: the document's own unit, or the next free one. */
function place(docs: Doc[], units: number): Map<number, Doc> {
  const rows = new Map<number, Doc>();
  for (let i = 0; i < docs.length; i += 500) {
    for (const d of docs.slice(i, i + 500).sort((x, y) => x.ct - y.ct || x.id - y.id)) {
      let at = Math.round(d.ct * units);
      while (rows.has(at)) at++;
      rows.set(at, d);
    }
  }
  return rows;
}

function shuffled<T>(xs: T[], r = seededRandom(7)): T[] {
  return xs.map((x) => [r(), x] as const).sort((a, b) => a[0] - b[0]).map((x) => x[1]);
}

console.log("| documents a mutation, ms between, tied starts | unit | file | moved | moved, its time is its own | farthest, µs | neighbours out of order |\n|---|---|---|---|---|---|---|");
for (const [size, gap, tied, mixed = false] of [[1, 50, 0], [5, 50, 0], [100, 50, 0], [1000, 50, 0], [1, 50, 0.01], [5, 50, 0.01], [100, 50, 0.01], [100, 50, 0.01, true]] as const) {
  const docs = documents(size, gap, tied, mixed);
  const times = new Map<number, number>();
  for (const d of docs) times.set(d.ct, (times.get(d.ct) ?? 0) + 1);
  for (const [unit, units] of [["1 µs", 1000], ["1/4096 ms", 4096]] as const) {
    for (const [name, file] of [["by time", docs], ["by id", [...docs].sort((a, b) => a.id - b.id)]] as const) {
      let [moved, alone, far, wrong, prev] = [0, 0, 0, 0, null as Doc | null];
      for (const [at, d] of [...place(file, units)].sort((a, b) => a[0] - b[0])) {
        const own = Math.round(d.ct * units);
        if (at !== own) moved++;
        if (at !== own && times.get(d.ct) === 1) alone++;
        far = Math.max(far, ((at - own) * 1000) / units);
        if (prev && (d.ct < prev.ct || (d.ct === prev.ct && d.id < prev.id))) wrong++;
        prev = d;
      }
      const pct = (n: number) => `${((100 * n) / docs.length).toFixed(1)}%`;
      console.log(`| ${mixed ? "1 to " : ""}${size}, ${gap}, ${tied * 100}% | ${unit} | ${name} | ${pct(moved)} | ${pct(alone)} | ${far.toFixed(1)} | ${pct(wrong)} |`);
    }
  }
}
