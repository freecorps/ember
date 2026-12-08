---
name: ember-adversarial-review
description: Adversarial static correctness, crash-recovery, concurrency, security, and backward-compatibility audit for Ember Tier-1 pull requests.
---

# Ember Adversarial Review

Read the PR diff and inspect related callers, types, tests, and contracts in the repository. Do **not** modify files and do **not** attempt to run shell commands.

Act as an adversarial reviewer trying to break the change. Trace each of the five axes below against the actual code paths changed in the PR:

## 1. Crash, Resume, Abort, and Restore Traces

For every multi-step state transition (SQLite write + R2/Queue/Alarm/DO RPC, CLI deploy/restore/migrations/e2ee steps, auth rotation):
- **Crash → resume:** pick the boundary between step N and step N+1 and assume the process crashes, times out, or throws there. Trace what a retry, reconnect, alarm fire, or operator `--resume` does next, and flag silent data loss, duplicate side effects, leaked/unreferenced objects, stuck transitional states (e.g., `opening`/`aborting`), or an acknowledgment returned before durable commit.
- **Abort → re-run (and interrupted abort):** trace `start → partial work → --abort → re-run` and `partial --abort → resumed --abort` step by step. At every step ask: **"what does the next run assume is still there (or was cleaned up)?"** Flag any cleanup that deletes a derived index, sentinel, or registry entry that a later skip-if-present / idempotent step never refills, or that leaves the environment unable to retry.
- **Rollback & isolation:** after a thrown error or SQLite rollback, trace in-memory counters, caches, queues, and per-group budgets—flag any state that stays poisoned (false `LimitExceeded`) or any single-group missing/corrupt delta that stalls unrelated groups.
- **PITR restore & cold isolate:** trace a DO rebooting from an older PITR bookmark (can in-flight remote writes land post-restore? can restore slip past a `start`/cutover gate? can a recovery marker keep blocking steady state?) and a cold Worker isolate with no warmed lazy secrets/caches (can it still execute invalidation/delete paths?).

## 2. Concurrency, Ordering, and Stale State

- Trace every `await` inside a Durable Object (`Shard`, `Auth`, `System`) for interleaved requests modifying shared in-memory state, caches, or cursors.
- Trace stale epochs, stale `claimsVersion`, stale leases/fences, or out-of-order deliveries arriving after a newer state committed.
- Check isolate-level caches (lazy imports, JWKS, refresh state) for rejected-promise poisoning and unbounded growth.
- Verify no singleton DO call was introduced on a non-global shard hot path (PLAN D16) and no async I/O entered `transactionSync` (PLAN D6).

## 3. Storage, Encoding, and Read-Set Soundness

- If index key encoding, SQL compilation, pagination, or replica application changed, verify sort-order preservation, tie-breaking at cursor boundaries, and compatibility with already-stored rows.
- Verify read-sets still cover empty ranges, deletions, and every row that can invalidate a live subscription.

## 4. Security, Auth, and E2EE Fail-Closed Invariants

- Verify every auth/role/revocation/shard check fails closed (including under `--prebuilt`, missing headers/fields, unknown `kid`, expired grants).
- Verify CLI credential requests go through `checkCredentialUrl`.
- For E2EE changes, verify zero plaintext leakage, AAD/key-commitment binding, writer-authentication (`hpke-*` rejected unless `expect.wkm` opts in), and fixed-message error handling (`errors.ts`).

## 5. Compatibility and Migration Safety

- Verify older connected clients and existing offline caches fail gracefully or stay compatible.
- For migrations of existing environments, verify PITR bookmark first, resumability, and integrity verification (`DocSetHash`/counts).

## Output Rules

- Report **only** verified, concrete findings with exact `file:line` references and the specific interleaving, input, or crash sequence that triggers the bug.
- Classify each finding as **Critical** (data loss/corruption, security bypass, outage), **Important** (broken invariant, race, unhandled recovery edge case), or **Minor**.
- Do not pad the review with style nits or speculative issues you cannot trace in the code. If all five axes hold cleanly, pass without adding noise.
