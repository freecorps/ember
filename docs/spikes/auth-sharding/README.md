# Sharded Auth: reservation and move models

Evidence for [`docs/design/auth-sharding.md`](../../design/auth-sharding.md) §5.4 and [`docs/design/auth-rebalance.md`](../../design/auth-rebalance.md) §11.3.6. The rebalance is deferred (D-49 on #250), so model R's move jobs stay here, with no CI row, for #327. Its no-move part goes to CI with auth-sharding.md's slices (D-52): c5a moves it into `packages/auth/test/move-model/` with R2 and R3 at `moves: 0`, and c5c adds R17 and R18 at `moves: 0` and R19. Both models run on the explicit-state checker of #218's directory model (`packages/runtime/test/directory-model/checker.ts`). Each file's header states its steps, invariants and bounds.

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

## `move-model.ts`: the rebalance's move protocol (auth-rebalance.md §11.3, model R)

One user U moves between three Auth shards (A is G, the shard its id names), with an org shard O, the app shard APP, the directory shard DIR of U's key K and, from revision 4, a rival user V who signs up with K. From revision 5, V can move once and ask D about its moved marker, a third user W signs up with K after V, and messages for V travel on the pairs U's messages use (A4-2, RB4-3, RB4-4). A message that must wait for U goes to the receiver's per-user waiting table, and APP buffers session events per user. The move runs concurrently with:
- sign-in, refresh grants, revocation, password changes and profile updates;
- sign-in and refresh grants against a FROZEN copy (the sign-in is refused, RB3-2);
- deletion;
- add-member and remove-member, and a crash of add-member's request;
- V's sign-ups with K, which dispute D's entry and make D `query` U's binding wherever U lives (RC1, RB3-1);
- the creation and use of U's API key, looked up by id as an API-key JWT's `sid` is (RC3), and, from revision 5, its deletion after up to two moves, with `keyGone` to every former home that holds its forwarding rows (RB4-8; revision 4's README listed a deletion the model did not have);
- a legacy key whose entry the backfill's adopt creates (CodeRabbit r4830239313);
- a #235 command about U, re-sent while its answer is lost, whose dedup row moves with U (CodeRabbit r4830965208);
- session events to APP, with T's `sessionRekeyed` at activation ordered by U's `sev` (CodeRabbit r4830965226);
- a former home's `markerCheck` to D before it drops a moved marker (CodeRabbit r4830965246), for U and for V, with D's rehome epoch reset at every change of binding (A4-2);
- from revision 6, a lost session event (only one with a later event behind it, which APP can see as a gap), a point-in-time restore of APP to a bookmark (its profile row, session state and buffer), and the recovery: APP's gap timer asks G for a resync (`sevResync` → `sessionsResync`), and a restore sends an audit to A, B and C, which resync U (A5-1, RB5-2);
- further moves and abandons.

The invariants are U1 (no key bound to two users), U2 (D's entry names the holder), W1 (one writer), W2 (no lost write: password, sessions, `uver`, refs, the binding, the API key and O's member row), W3 (revocation reaches every session), W4 (routing resolves within the hop bound, for U's id, the email's entry, every token and the API key's id) W5 (per-user order at APP, deletes included), W7 (a command applies at most once) and, from revision 5, W8 (no pair's queue holds at its head a message its receiver cannot take while another user's message waits behind it). U1 covers U, V and W. W6 is the liveness goal: no INCOMING copy and no open dispute; no waiting message and an empty APP buffer; one active copy, APP current (its `uver` and its session ids), the entry current (V's too, after V moves), org refs complete, no forwarding row left for a deleted API key, and a sent command answered and applied once.

```sh
bun docs/spikes/auth-sharding/move-model.ts --job "R7 directory, two moves, rival, delete"
bun docs/spikes/auth-sharding/move-model.ts --seeded   # 44 seeded bugs: every reviewer scenario and the model's own gaps
bun docs/spikes/auth-sharding/move-model.ts --probes   # variants expected to pass: defence-in-depth rules
```

The jobs, with revision 6's state counts (each a pass, one heavy-lock acquisition each; auth-rebalance.md §11.3.6 has the bounds and times):

| Job | States |
|---|---|
| R1 one move, user actions | over the 5M-state budget: unchecked |
| R1b one move, user actions, no abandon | 2,106,576 |
| R2 one move, org member | 64,978 |
| R3 one move, add-member | 241,221 |
| R4 two moves, sessions | 552,752 |
| R5 two moves, org member, abandon | 547,975 |
| R6 frozen user, grants and sign-ins | 38,100 |
| R7 directory, two moves, rival, delete | 3,405 |
| R8 directory, three moves, abandon, rival | 38,090 |
| R9 API key, two moves | 129,780 |
| R9b API key deleted after two moves | 2,317 |
| R10 legacy adopt, delete, rival, move | 646 |
| R11 command re-sent across two moves | 39,300 |
| R12 moved markers expire, rival, two moves | 245,547 |
| R13 session events across two moves | 2,636,200 |
| R14 two users: moving rival, markers, waiting messages | 1,387,027 |
| R15 two users: session events and waiting messages | 436,642 |
| R16 two users: waiting queries across moves and an abandon | 14,271 |
| R1c abandon, password change, delete across two moves | 658,174 |
| R17 session-event gap: a lost event across two moves | 71,649 |
| R18 restore of APP: profile sync, session events, delete | 1,731,073 |
| R19 a lost event and a restore of APP, two sessions | 3,230 |

Each seed names the property it must violate (`expect`). Before each seed, the correct model runs at the same bounds and must pass, and a seed caught by another property fails the run (CodeRabbit r4830239443). `R1` is over the 5M-state budget since revision 4 and stays unchecked at its bounds; `R1b` is R1 without the abandon, which R5, R6 and R8 cover, and `R1c` (revision 6, A5-10) is R1 without its profile update, which checks the abandon × password change × delete class. A first R17 and R18 at larger bounds went over the budget and were split into R17–R19. Revision 6 retires the seed `shared-fifo` (it tested the same bug as `wait-at-queue-head`) and adds six seeds for the gap recovery, the waiting tables' replay and A4-2's halves; the probes (`PROBES`) show that the control queue and `markerCheck`'s home test are defence in depth. A model R run takes at most 2 sessions (`tk` and the alias bits hold two), and `moveModel` refuses larger bounds (CodeRabbit r4830965274).

## Running

Both scripts take the same arguments:
- none: every job, then every seeded bug;
- `--job <label>`: one job;
- `--seeded`: every seeded bug;
- `--seeded --job <bug>`: one seeded bug;
- `--probes [--job <name>]` (move model only, revision 6): the probes, variants that must **pass** because the rule they remove is defence in depth (`PROBE FAILS` otherwise). A run with no arguments does not include them.

Anything else is refused with exit code 2: an unknown flag, a label that names no job (or no seeded bug, with `--seeded`), or a missing or repeated `--job`. A run that checked nothing exits 1, so a script never reads "nothing ran" as a pass (Mira r4829804724).

Each run exits non-zero when a correct job fails or a seeded bug is not caught. A job over the 5M-state budget, or over its time limit, is reported as "unchecked at these bounds", never as a pass.

Run each job under the shared heavy lock (AGENTS.md), **one job per acquisition**, so queued work can get in between. The design note lists each job's numbers and the bounds that stay unchecked.

Slice c2 moves the reservation model into `packages/auth/test/` (auth-sharding.md §17); c5a moves model R's no-move part (D-52); c8a would move the rest, if the deferred rebalance is built (auth-rebalance.md §17, #327). Nothing imports this directory.
