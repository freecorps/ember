# Sharded Auth: reservation and move models

Evidence for [`docs/design/auth-sharding.md`](../../design/auth-sharding.md) §5.4 and §11.3.6. Both models run on the explicit-state checker of #218's directory model (`packages/runtime/test/directory-model/checker.ts`). Each file's header states its steps, invariants and bounds.

## `reservation-model.ts`: the uniqueness directory (§5)

An explicit-state model of the reservation protocol, revision 3. It covers:
- the steps: the reserve before the transaction, grants outside it, commit or abort, the fence and cancel at the end of a request;
- binding ids, which are the acquiring request's id;
- D's tombstone set;
- the entry's `owner`, set by the confirm and by `held` (RA9, RB6);
- the re-run: a rollback that keeps its grant (RB4);
- an optional bounded clock, with tombstone expiry, the age check on `sentAt` and the sender's skew (CodeRabbit r4828402788);
- the invariants: U1, U2 (with the owner), and U3 as liveness.

```sh
bun docs/spikes/auth-sharding/reservation-model.ts --job "remote 1/1/2 all"   # one job
bun docs/spikes/auth-sharding/reservation-model.ts --seeded                  # the seeded bugs
bun docs/spikes/auth-sharding/reservation-model.ts                           # every job, then the seeded bugs
```

What the run checks:
- **Jobs** (`JOBS`): the target bounds `S_BOUNDS`, reduced in a stated way. Each job checks safety and liveness. In `remote`, a symmetry reduction treats A and B as interchangeable when their bounds are equal. The `R3 …` jobs add the re-run, the owner and the clock.
- **Seeded bugs** (`SEEDED`), each at its own small bounds:
  - revision 1's protocol: `reservation-in-transaction`, review A1/B1;
  - B3's per-row versions: `binding-restarts-per-row`;
  - A9's version bumped by an update: `binding-bumped-by-update`;
  - revision 3: `stale-owner`, `rerun-fences`, `tomb-expiry-without-age`, `skew-beyond-margin`, `resend-refreshes-sentat`;
  - the earlier protocol bugs;
  - `abort-without-cancel`, which is expected to **pass**: the cancel is an optimisation, not a safety rule.

  Each seed names the property it must violate (`why`: U1, U2 or `liveness`). Before each seed, the correct model runs at the same bounds and must pass (`BASELINE FAILS` otherwise), and a seed caught by another property fails the run (`WRONG REASON`, CodeRabbit r4830239443).

## `move-model.ts`: the rebalance's move protocol (§11.3, model R)

One user U moves between three Auth shards (A is G, the shard its id names), with an org shard O, the app shard APP, the directory shard DIR of U's key K and, from revision 4, a rival user V who signs up with K. The move runs concurrently with:
- sign-in, refresh grants, revocation, password changes and profile updates;
- sign-in and refresh grants against a FROZEN copy (the sign-in is refused, RB3-2);
- deletion;
- add-member and remove-member, and a crash of add-member's request;
- V's sign-ups with K, which dispute D's entry and make D `query` U's binding wherever U lives (RC1, RB3-1);
- the creation, use and deletion of U's API key, looked up by id as an API-key JWT's `sid` is (RC3);
- a legacy key whose entry the backfill's adopt creates (CodeRabbit r4830239313);
- a #235 command about U, re-sent while its answer is lost, whose dedup row moves with U (CodeRabbit r4830965208);
- session events to APP, with T's `sessionRekeyed` at activation ordered by U's `sev` (CodeRabbit r4830965226);
- a former home's `markerCheck` to D before it drops a moved marker (CodeRabbit r4830965246);
- further moves and abandons.

The invariants are U1 (no key bound to two users), U2 (D's entry names the holder), W1 (one writer), W2 (no lost write: password, sessions, `uver`, refs, the binding, the API key and O's member row), W3 (revocation reaches every session), W4 (routing resolves within the hop bound, for U's id, the email's entry, every token and the API key's id) W5 (per-user order at APP, deletes included) and W7 (a command applies at most once). W6 is the liveness goal: no INCOMING copy and no open dispute; one active copy, APP current (its `uver` and its session ids), the entry current, org refs complete, and a sent command answered and applied once.

```sh
bun docs/spikes/auth-sharding/move-model.ts --job "R7 directory, two moves, rival, delete"
bun docs/spikes/auth-sharding/move-model.ts --seeded   # 34 seeded bugs: every reviewer scenario and the model's own gaps
```

Each seed names the property it must violate (`expect`). Before each seed, the correct model runs at the same bounds and must pass, and a seed caught by another property fails the run (CodeRabbit r4830239443). `R1` is over the 5M-state budget in revision 4 and stays unchecked at its bounds; `R1b` is R1 without the abandon, which R5, R6 and R8 cover. A model R run takes at most 2 sessions (`tk` and the alias bits hold two), and `moveModel` refuses larger bounds (CodeRabbit r4830965274).

## Running

Both scripts take the same arguments:
- none: every job, then every seeded bug;
- `--job <label>`: one job;
- `--seeded`: every seeded bug;
- `--seeded --job <bug>`: one seeded bug.

Anything else is refused with exit code 2: an unknown flag, a label that names no job (or no seeded bug, with `--seeded`), or a missing or repeated `--job`. A run that checked nothing exits 1, so a script never reads "nothing ran" as a pass (Mira r4829804724).

Each run exits non-zero when a correct job fails or a seeded bug is not caught. A job over the 5M-state budget, or over its time limit, is reported as "unchecked at these bounds", never as a pass.

Run each job under the shared heavy lock (AGENTS.md), **one job per acquisition**, so queued work can get in between. The design note lists each job's numbers and the bounds that stay unchecked.

Slices c2 and c8a move these models into `packages/auth/test/` (design note §17). Nothing imports this directory.
