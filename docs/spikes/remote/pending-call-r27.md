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

Not run on Cloudflare yet.
