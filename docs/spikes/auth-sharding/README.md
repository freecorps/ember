# Sharded Auth: reservation model

Evidence for [`docs/design/auth-sharding.md`](../../design/auth-sharding.md) §5.4.

`reservation-model.ts` is an explicit-state model of the uniqueness directory's reservation protocol. It runs on the checker of #218's directory model (`packages/runtime/test/directory-model/checker.ts`). Its header states the steps, the invariants (U1, U2, and U3 as liveness) and the bounds.

```sh
bun docs/spikes/auth-sharding/reservation-model.ts
```

The run has two parts:
- the `colo` and `remote` scenarios at `S_BOUNDS`, with safety and liveness;
- each seeded bug at its own small bounds.

It exits non-zero when a correct scenario fails or a seeded bug is not caught. The full run is heavy: run it under the shared heavy lock (AGENTS.md).

Slice c2 moves this model into `packages/auth/test/` (design note §17). Nothing imports this directory.
