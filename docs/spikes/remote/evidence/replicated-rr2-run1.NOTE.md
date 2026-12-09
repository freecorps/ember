# Note on `replicated-rr2-run1.json`

`replicated-rr2-run1.json` is kept byte-identical to what R-r2's first run wrote (evidence is never edited after the
fact). Its SHA-256 is
`23df36ebf38c52ec79c0978ae3d71e67b652512b4e436d99a834688c4f81b5b5`, the same as the file committed as
`replicated-rr2.json` in `179a4e72` before the rename. This note says how to read its `rows` block.

## Fields that read 0, and why

These fields in `rows` are **blind, not zero**:

- `perRatesWritePerTarget` (`mean`, `min`, `max`: 0)
- `perTargetAtWarm` (`mean`, `min`, `max`: 0)
- `perTargetAtEnd` (`mean`, `min`, `max`: 0)
- `noiseOnly.rowsPerTarget` (twenty 0s)

They come from the 20 sampled targets' `inspect` counter `rows.written`. That counter is held in memory by each Durable
Object instance (`DoSqlDriver.rowsWritten`), so it starts again at 0 whenever an instance is evicted or restarted. On
Cloudflare it read 0 for every sampled target. The Miniflare dry run read real values from the same counter. These
fields therefore do not measure the rows the targets wrote.

`allTargetsAtEnd` (669,403) is not a measurement either: it is the harness's projection, built from those same blind
counters, a boot floor of 59 rows per target (the dry run's figure; Cloudflare's is 73) and `global:main`'s counter.

## Where the true figure is

The account's analytics: the GraphQL Analytics API field `durableObjectsPeriodicGroups.sum.rowsWritten` for the run's
namespaces, transcribed in [`replicated-rr2-run1-usage.json`](replicated-rr2-run1-usage.json):

- the whole run: **974,267** rows written (the Shard namespace 974,259, the System namespace 8);
- per minute: `shardPerMinute`; summed by phase in `phases`:
  - the warm-up (≈ 10,000 first boots): ≈ 731k rows, **≈ 73 per target**;
  - the noise-only window: **≈ 0 per target**;
  - the 5 `rates` writes: ≈ 203k rows, ≈ 40.6k per write, **≈ 4 per target per write**.

From run 2 on, the run's own JSON carries this figure in `rows.analytics` (with its source), and the sampled counters
are labelled `sampledCounters: "inspect rows.written: per-instance in-memory counters, reset on eviction"`.
