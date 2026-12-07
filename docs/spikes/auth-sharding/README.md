# Sharded Auth: reservation model

Evidence for [`docs/design/auth-sharding.md`](../../design/auth-sharding.md) §5.4.

`reservation-model.ts` is an explicit-state model of the uniqueness directory's reservation protocol (revision 2). It runs on the checker of #218's directory model (`packages/runtime/test/directory-model/checker.ts`). Its header states:
- the steps: the reserve before the transaction, grants outside it, commit or abort, and the fence and cancel on abort;
- binding ids, which are the acquiring request's id;
- D's tombstone set;
- the invariants: U1, U2, and U3 as liveness;
- the bounds.

```sh
bun docs/spikes/auth-sharding/reservation-model.ts --job "remote 1/1/2 all"   # one job
bun docs/spikes/auth-sharding/reservation-model.ts --seeded                  # the seeded bugs
bun docs/spikes/auth-sharding/reservation-model.ts                           # every job, then the seeded bugs
```

What the run checks:
- **Jobs** (`JOBS`): the target bounds `S_BOUNDS`, reduced in a stated way. Each job checks safety and liveness. In `remote`, a symmetry reduction treats A and B as interchangeable when their bounds are equal.
- **Seeded bugs** (`SEEDED`), each at its own small bounds:
  - revision 1's protocol: `reservation-in-transaction`, review A1/B1;
  - B3's per-row versions: `binding-restarts-per-row`;
  - A9's version bumped by an update: `binding-bumped-by-update`;
  - the earlier protocol bugs;
  - `abort-without-cancel`, which is expected to **pass**: the cancel is an optimisation, not a safety rule.

The run exits non-zero when a correct job fails or a seeded bug is not caught. A job over the 5M-state budget, or over its time limit, is reported as such: "unchecked at these bounds", never a pass.

Run each job under the shared heavy lock (AGENTS.md), **one job per acquisition**, so queued work can get in between. The design note's §5.4 lists each job's numbers and the bounds that stay unchecked.

Slice c2 moves this model into `packages/auth/test/` (design note §17). Nothing imports this directory.
