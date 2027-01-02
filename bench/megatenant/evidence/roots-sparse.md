# Root draws on each side of an advisory cut

Local Node 24.22.1 on Apple M3, 2027-01-02. The [original](https://github.com/freecorps/ember/commit/9dcc014ab)
has the same tree as `f5dec4388`. The [candidate](https://github.com/freecorps/ember/commit/230312864)
changes the planner only. Run in `bench/megatenant` at each revision under the heavy lock.

The full owner reports 4 GB, with 2 GB on each of two tokens. Place the first
weight at 0 or 65,534 and the second at 65,535. For each resulting interval
give the allocator the same 128 synthetic requests from seeds 300000–300127,
one new root per request and 32,768 draws per root. Assign the same number
of requests to each side to expose the narrow owner. This measures exhaustion
conditional on the chosen owner. It does not estimate tenant traffic.

Require the original weighted sides in both cases, no exhausted draws on
the new balanced intervals and unchanged behavior when the two weighted tokens
are adjacent. Count an exhaustion at the full budget. The [harness](../roots.ts)
checks the clock, prefix and token on every success and stops on invalid results.
No clock times or real data transfers enter this comparison.

```sh
node --experimental-transform-types --conditions=@freecorps/ember-source --no-warnings --input-type=module <<'JS'
import { requireHeavyLock } from "./lock.ts";
import { measure } from "./roots.ts";
import { RangeTable } from "../../packages/server/src/range-map.ts";
import { observeRange, rangeProposals } from "../../packages/server/src/range-signals.ts";
requireHeavyLock("sparse cuts");
const stamp = { shard: "org:a", generation: 1, version: 1 };
const entry = { lo: 0, hi: 65536, owner: 1, epoch: 1 };
const table = new RangeTable(stamp.shard, { ...stamp, entries: [entry] });
const h = observeRange(undefined, { ...stamp, ...entry, minute: 1,
  bytes: 4000000000, subscribers: 0, commits: 0, ceiling: null });
for (const first of [0, 65534]) {
  const [p] = rangeProposals(table, 1, new Map([[1, h]]), () => [[first, 2e9], [65535, 2e9]]);
  if (p?.kind !== "split" || p.cut <= first || p.cut > 65535) throw Error("Changed sides");
  for (const [lo, hi] of [[0, p.cut], [p.cut, 65536]]) {
    const { exhausted, draws } = measure([{ lo, hi }], 300000, 128, 32768, hi - lo === 1);
    console.log(JSON.stringify({ first, lo, hi, exhausted, draws }));
  }
}
JS
```

## Original

```jsonl
{"first":0,"lo":0,"hi":65535,"exhausted":0,"draws":{"p50":1,"p99":1,"max":1}}
{"first":0,"lo":65535,"hi":65536,"exhausted":81,"draws":{"p50":32768,"p99":32768,"max":32768}}
{"first":65534,"lo":0,"hi":65535,"exhausted":0,"draws":{"p50":1,"p99":1,"max":1}}
{"first":65534,"lo":65535,"hi":65536,"exhausted":81,"draws":{"p50":32768,"p99":32768,"max":32768}}
```

## Candidate

```jsonl
{"first":0,"lo":0,"hi":32768,"exhausted":0,"draws":{"p50":1,"p99":7,"max":8}}
{"first":0,"lo":32768,"hi":65536,"exhausted":0,"draws":{"p50":1,"p99":7,"max":7}}
{"first":65534,"lo":0,"hi":65535,"exhausted":0,"draws":{"p50":1,"p99":1,"max":1}}
{"first":65534,"lo":65535,"hi":65536,"exhausted":81,"draws":{"p50":32768,"p99":32768,"max":32768}}
```
