# Broad intervals after the root allocation change

[Paired p99 times](roots-wide.json) in microseconds, measured on an Apple M3
with Node 24.22.1 on 2027-01-02. Each pair is [original, candidate].
For each shape take the median of the ten percentage changes, using the
mean of the two middle values. Investigate a median increase above 5% or
an increase in at least nine pairs. This covers widths above 2,048 tokens.

Run in a clean candidate checkout at `e847dbc69` under the heavy lock.
Set `BASE` to a clean checkout of `2fca9f285` with dependencies installed
in both trees. The measured base checkout was `e40473fd6`, which has the
same tree as `2fca9f285`. Run before saving any results in either checkout.

```sh
cd bench/megatenant
BASE="$BASE" node --conditions=@freecorps/ember-source --experimental-transform-types --no-warnings --input-type=module <<'JS'
import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { requireHeavyLock } from "./lock.ts";
requireHeavyLock("paired roots");
const base = "2fca9f285", candidate = "e847dbc69";
function verify() {
  for (const [tree, ref] of [[process.env.BASE, base], ["../..", candidate]]) {
    execFileSync("git", ["-C", tree, "diff", "--exit-code", ref, "--", "packages", "bench/megatenant"]);
  }
}
verify();
const before = await import(pathToFileURL(process.env.BASE + "/bench/megatenant/roots.ts"));
const after = await import("./roots.ts");
const runs = [];
for (const ranges of [1, 2, 4, 8, 16]) {
  for (const skew of ranges === 1 || ranges === 16 ? [false] : [false, true]) {
    const owners = before.intervals({ ranges, skew });
    const rounds = [];
    for (let i = -1; i < 10; ++i) {
      const pair = {};
      for (const side of i % 2 ? ["after", "before"] : ["before", "after"]) {
        const { measure } = side === "before" ? before : after;
        pair[side] = measure(owners, i < 0 ? 0 : 225000 + i * 8192, i < 0 ? 2048 : 8192, 32768);
      }
      assert.deepEqual(pair.before.draws, pair.after.draws);
      if (i >= 0) rounds.push([pair.before.us.p99, pair.after.us.p99]);
    }
    runs.push({ ranges, skew, rounds });
  }
}
verify();
console.log(JSON.stringify({ base, candidate, node: process.version, runs }, null, 2));
JS
```
