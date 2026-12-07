# Sharded Auth: reservation model

Evidence for [`docs/design/auth-sharding.md`](../../design/auth-sharding.md) §5.4.

`reservation-model.ts` is an explicit-state model of the uniqueness directory's reservation protocol. It runs on the checker of #218's directory model (`packages/runtime/test/directory-model/checker.ts`). Its header states the steps, the invariants (U1, U2, and U3 as liveness) and the bounds.

```sh
bun docs/spikes/auth-sharding/reservation-model.ts
```

The run has two parts (`--seeded` runs only the second):
- the `colo` and `remote` jobs (`JOBS`: the target bounds `S_BOUNDS` reduced in a stated way, design note §5.4), with safety and liveness;
- each seeded bug at its own small bounds.

It exits non-zero when a correct job fails or a seeded bug is not caught. The jobs take about 19 minutes; run them under the shared heavy lock (AGENTS.md), one job at a time when others are queued.

Slice c2 moves this model into `packages/auth/test/` (design note §17). Nothing imports this directory.
