# R27: a call an alarm starts and does not await (#597)

An Auth shard's alarm sends its queues to many app shards, and waits for all of a turn's sends. One app shard that does
not answer holds the turns after it for up to 10 s. A fix may let the alarm go on, or end, while that send is still out.
What becomes of the send then is the platform's to say.

Cloudflare's changelog of 2026-10-01 says that pending calls, `waitUntil` and timers keep a Durable Object from being
evicted for up to 15 minutes, from compatibility date 2026-10-01. It does not name alarms.
([changelog](https://developers.cloudflare.com/changelog/post/2026-10-01-pending-io-keep-alive/))

Code: [`workers/pending-call.js`](workers/pending-call.js), driver [`scripts/pending-call.ts`](scripts/pending-call.ts).
Evidence: `evidence/pending-call-r27.json`.

## Plan (written before the run)

**Questions.** An alarm calls another object, does not await it, and returns.

1. Does the answer reach the object that asked, and is it the same instance?
2. Does the next alarm run on time while the call is out?
3. Does the called object finish its work, whether or not the caller is still there?

**Cases.** Two Workers with the same code, compatibility dates 2026-09-30 and 2026-10-01. On each: the call not awaited,
under `ctx.waitUntil`, and awaited (the control); the called object answers after 5, 30, 120 and 240 s; 3 objects per
case. 72 objects, each read once, 30 s after its answer was due. No request reaches an object in between, since one
would keep it alive.

**What the answers decide.** #597's design is correct either way: a send still out after about a second is written down as
a failed attempt before the alarm goes on, so a lost answer is sent again. The run says only how good the case of a
slow target is:

- **Answers arrive on both dates:** a slow target is served by its first send, for every app.
- **Only from 2026-10-01:** the same for apps with that date (what `ember init` writes); with an older date the send is
  repeated, and a target that always takes longer than that second needs a longer wait each time.
- **On neither, or the next alarm waits for the call:** the alarm has to stay open while slow sends are out.

**Envelope.** Two Workers `ember-bench-pend-r27-<random>-old|new`, their two Durable Object namespaces each, a few hundred
requests, about 6 minutes, well under $0.01. The run refuses to start while a Worker with that prefix exists, deletes
both at the end, and lists what is left. Synthetic data only.

## Result

Run once, 2026-12-23 23:37 UTC, both Workers deleted after. **Within 30 s, the answer of a call the alarm did not await
arrived on both dates. At 120 and 240 s it arrived only with compatibility date 2026-10-01.** The run lost half of its
objects, so every case has 0 to 3 samples.

Of 72 objects, 20 were never armed: their request got a 404 or a 500 page. In 17 more the call failed within 200 ms with
`internal error; reference = …`, 7 on the old date and 10 on the new one, in all three ways of calling. A guess, not
checked: the Workers and their namespaces had just been created and were not everywhere yet. 35 calls are left.

Each cell: answered / answer lost / call failed at once / never armed, of 3.

| Date | How | 5 s | 30 s | 120 s | 240 s |
| --- | --- | --- | --- | --- | --- |
| 2026-09-30 | not awaited | 1 / 0 / 0 / 2 | 1 / 0 / 0 / 2 | 0 / 1 / 1 / 1 | 0 / 3 / 0 / 0 |
| 2026-09-30 | `waitUntil` | 3 / 0 / 0 / 0 | 1 / 0 / 1 / 1 | 0 / 1 / 2 / 0 | 0 / 1 / 1 / 1 |
| 2026-09-30 | awaited | 3 / 0 / 0 / 0 | 1 / 0 / 1 / 1 | 2 / 0 / 1 / 0 | 2 / 0 / 0 / 1 |
| 2026-10-01 | not awaited | 2 / 0 / 0 / 1 | 0 / 0 / 2 / 1 | 2 / 0 / 1 / 0 | 1 / 0 / 1 / 1 |
| 2026-10-01 | `waitUntil` | 0 / 0 / 1 / 2 | 1 / 0 / 0 / 2 | 1 / 0 / 1 / 1 | 1 / 0 / 1 / 1 |
| 2026-10-01 | awaited | 3 / 0 / 0 / 0 | 1 / 0 / 1 / 1 | 1 / 0 / 1 / 1 | 2 / 0 / 1 / 0 |

1. **Does the answer arrive?** All 29 that did reached the instance that asked. The 6 lost ones are all calls not awaited
   (`waitUntil` or not) on the old date, at 120 s (2 of 2) and 240 s (4 of 4).
2. **Does the next alarm run on time?** Yes when the call is not awaited: the alarm returned at once, and the next one came
   at its second, whatever became of the call. When it is awaited, the next one waited for the answer.
3. **Does the called object finish?** Yes when its answer arrived. Of the 6 lost, the two that work 120 s finished; the four
   that work 240 s did not.

**What it does not say.** Nothing between 30 and 120 s on the old date, and nothing about an object that gets requests
meanwhile, which stays in memory. Few samples per case; the run is not to be repeated.

**What follows for #597.** An answer counts for 10 s there, which is inside what arrived on both dates. The alarm still
stays open for a slow send while nothing else is due, so that a target slower than a second does not depend on this
(auth-sharding.md §5.2, "A target that does not answer").
