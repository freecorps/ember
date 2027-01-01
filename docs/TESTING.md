# Writing tests

Read this before you add or change a test. The suite has more than 16,000 tests, and in December 2026 much of their time turned out to
be spent on waiting, on starting things, and on doing the same work twice. Most of the flaky ones had one
cause: they counted on a fast machine. These are the rules that keep both from coming back, each with the pull request that shows it.

## The short version

1. Test at the cheapest level that can see the fault.
2. Wait for the event, never for a time.
3. When time itself is the subject, move the time, and leave **one** test per wait that really waits.
4. Do costly work once: one app, one build, one conversion for all the cases that can share it.
5. See the test fail: plant the fault it is for, and look at the message.
6. A flaky test is a bug in the test or in the product. Find out which; do not run it again until it is green, and do not raise a limit.
7. Never pay for speed with coverage. A test that is made faster has to fail on the same faults as before.

## 1. The cheapest level

| Level | One more test costs roughly | For |
|---|---|---|
| A pure function in Node | 1 ms | parsers, planners, SQL text, encodings, decisions |
| The engine in Node (`emberTest` of `@freecorps/ember-testing`, `node:sqlite`) | 5 to 50 ms | what an app's functions do, components, rules of the schema |
| A model or an order walk (`test/*-model`, `packages/auth/test/order-walk.ts`) | seconds to minutes; the large ones have CI jobs of their own | protocols: every order of steps, crashes, lost and repeated messages |
| A simulated run (`bench/simulation`, [`docs/design/simulation.md`](design/simulation.md)) | 15 ms a seed; its own CI job | what clients see of the real runtime and client under crashes, cuts, restarts and retries, in orders nobody thought of |
| workerd (`@cloudflare/vitest-plugin`) | 50 ms to seconds, and 1 to 5 s for each new **file** | what only the platform does: alarms, hibernation, the output gate, eviction, real WebSockets, R2, D1, Queues |
| A browser | many seconds | IndexedDB, OPFS, Web Locks, several tabs |

- **Go up a level only for what the lower one cannot see.** A table of 40 cases belongs to the pure function; one or two in workerd show
  that it is wired in.
- **Put a test in the file that already has the setting it needs.** Each file of a workerd suite starts a workerd of its own. A new file
  is right when its objects or its build flags must be its own, or when the old one takes over a minute: a file is never split over
  CI jobs, so the longest one is the floor for the whole suite. In the runtime, a file that needs a build flag goes in that project's list in `vitest.config.ts`
  (docs/maps/runtime.md); in no list, it runs without the flag.
- A test that needs a combination of many values: walk through them in one loop over a cheap function, and name the failing one in the
  message. Do not start an object for each.

## 2. Wait for the event

A fixed `sleep` is wrong twice: too long on a fast machine, too short on a slow one. CI's runners differ by 40% and now and then stand still
for a second or two.

| Instead of | Write |
|---|---|
| `await sleep(500)` and then an assertion | `await vi.waitFor(() => expect(...)..., SOON)`, or wait for the frame, the row or the call itself |
| `vi.waitFor(f)` with its own limit of 1 s | the same with `SOON` (10 s, `packages/runtime/test/helpers.ts`). It costs nothing when all is well |
| a fake that answers after 20 ms, to be "later" than something | a fake that answers when the test says so: hold a promise, and resolve it once the other thing has happened (`holdOpening` in `packages/client/test/helpers.ts`, #992) |
| `runDurableObjectAlarm(stub)` and its boolean | `runAlarm`, `alarmUntil` or `byHand` (`packages/runtime/test/alarms.ts`, `helpers.ts`): the platform may run the alarm by itself at that very moment, and the call then answers `false` (#988, #995) |
| "the job is 30 ms ahead, so it is still pending" | far enough ahead that no slow step passes it, or a clock that the test moves (#981) |
| an order in which two objects' calls arrive | the order in which one object made them: nothing else is promised |

`vi.waitFor` ends as soon as its callback does not **throw**: put an `expect` in it, never a boolean (`vi.waitFor(() => false)` ends at once). `soon` and
`alarmUntil` do not throw when their limit passes: assert afterwards what you waited for.

**That something happens at once** is not a matter of a short limit either. Wait as long as `SOON`, and assert that the product asked for no
timer (`timersIn`) or set its alarm for no later than it could (`alarmLate`) (#999).

**That nothing happens** is the one case for a fixed wait. First look for an event that proves it: send a second message, and when *its* answer is
there, the first one had its turn. If there is none, keep the wait short, say in a comment what would show in that time, and make sure that the
fault really shows within it. And do not pause "to settle" right before you begin to count: what comes late in that pause is seen by nobody.

`bun run lint:test-waits` holds the line: a new pause of 100 ms or more fails, unless a comment on its line or the one above says why it has to be there
(`// real time: <reason>`). Budgets for the old ones are in `scripts/test-waits.json`; after removing some, run it with `--update`.

## 3. When time is the subject

- **Move the time.** Where the product keeps a time in a row (a window, a backoff, a lease), the test sets that row to now **and the alarm with it**, in one
  `runInDurableObject`: `UPDATE … SET due = ?`, then `storage.setAlarm(now)`. The row alone leaves the alarm at its old time, and running the alarm alone finds
  nothing due. No constant of the product changes (#1007).
- **Or give the product a clock**: an existing option (`now`, `sleep`, `timeouts`), or `vi.useFakeTimers()` in Node. In workerd fake timers do not move alarms.
  Do not add an option to the public API only for a test.
- **Leave one test on real time for each wait**, and say in the pull request which. A fault that makes the wait ten times too long must still turn a test red.
  Moving the alarm hides a product that never armed it: leave one test where it arms it itself, for each place in the code that does.
- **Tests that have to wait wait side by side**: `describe.concurrent`, when each has a server, a client and a name of its own and none
  replaces a global (#966).

## 4. Do costly work once

- **Share what does not change**: a compiled app, a transpiled text, a key pair, a schema. Build it once for the file and give each test
  its own data: a shard name of its own costs nothing (`crypto.randomUUID()`), a new Worker does.
- **Batch the setup.** 1,000 rows go in with one mutation, not with 1,000.
- **Do not check everything after every step** when the end shows the same. A walk that dumps the whole database at each step costs the square of its length.
- **A cache in the tests** has its rules (#947, #949, #950, #957, #967): the key is *everything* the result depends on; it lives in the process, never on
  disk between runs; a test compares it with the answer found anew; and `EMBER_TESTS_FULL=1` turns it off, which the nightly run and the release set.
- **Profile before you optimise**: `node --cpu-prof` on the slow file. In nearly every case the time was not where it seemed to be.

## 5. See it fail

A test that never failed proves nothing. Before the pull request:

1. Plant the fault in the product: remove the line, turn the condition round, delay the write. Your test has to go red, **with a message that says what is
   wrong**. A time-out is not such a message.
2. Take it out again, and say in the pull request which faults you planted.
3. For a change that makes tests faster or moves them: the same faults before and after, and a table of which tests go red. The names and the
   number of the tests stay the same, unless you say which one went and what sees its fault now.

**A crash is `ctx.abort()` inside the object, not an eviction.** `evicted(stub)` (`packages/runtime/test/helpers.ts`) shows a cold start and keeps every write; only an abort
loses what no `sync()` made durable. Take a new stub afterwards. A test for a `sync()` has to go red without it, several times in a row (#1004).

## 6. Robust on a slow machine

- **Limits are guards against hanging, not measurements.** Set them far above the slowest you have seen. A number that has to be *small* is asserted
  as a count (rows written, calls, turns of a timer: `turns()`), not as milliseconds.
- **Leave nothing behind**: a client, a socket, an alarm (`retire`) or a global that outlives its test fails another one.
- **The tests of one workerd file share the isolate and the storage**: `global:main`, System, D1, R2, the config (`setEmberConfig`, `createEmberWorker`), test knobs, and
  spies on `Shard.prototype`. Put each back in `finally` or `afterAll`.
- **Names of your own**: shards, databases, ports (`0`), directories (`mkdtemp`). Files run side by side, and so do other worktrees on the same machine.
- **Try it under load** when it has to do with time: a busy loop for each CPU beside it, and the file ten times. A minute or two is enough, under the heavy lock
  (AGENTS.md); end the loops afterwards.

## 7. Before you push

- Run the files you changed: `bunx vitest run test/<file>.test.ts` in the package. Look at the time that Vitest prints: **a new test over 1 s, or a file over 30 s, needs a
  reason** in the pull request.
- A file that is new or much longer than before in runtime, auth, cli or e2ee: put its time in the weights of that package's `vitest.config.ts`. They
  balance CI's jobs, and one long file without a weight makes one job wait for it (#447).
- A test that reads a file outside its workspace declares it in `scripts/ci-changes.mjs` (`FILE_READS`, `TEST_READS`), or CI refuses it with
  `Permission denied`.
- `vi.mock` and `vi.resetModules` do not work in the workerd suites that load one built file, nor where Node loads the sources (codemod, codegen); they throw and say what to do. `vi.spyOn` of a
  module's namespace fails there too: spy on a prototype or an object.

## When CI is red

1. Read the log of the job. `Permission denied` is an undeclared read; no output at all is a machine that hung.
2. The same test on `main`, and on a machine under load? That tells the test from your change. The runtime's databases are in memory in CI, and on the disk on a laptop and
   at night, so a fault may show in only one of them: on Linux, `CI=1` gives CI's setting (a Mac has no `/dev/shm`). `VITEST_MAX_WORKERS` says how many files run at once there;
   `--maxWorkers` is ignored.
3. A real race: fix the order as in section 2, and look in the same file for its siblings. A product fault: fix it, and keep the test that found it.
4. Cannot fix it now: open an issue with the log and what you know. No `retry`, no `skip`, no longer limit without a cause.

One kind of `skip` is allowed: the test needs something of the machine that is not there just now, and says so itself. It has to **measure** that, in the same process, beside
the product and without it: `packages/cli/test/dev.test.ts` skips its test on the system's file watchers when a plain `fs.watch` hears nothing either. It does so
only outside CI, where the same thing is a failure, it says why with `console.warn`, and it never skips because the product did not do its part.

## When the suite is slow again

CI warns when a job takes more than 6 minutes, and each run's summary lists its longest jobs. Look first at three things, in this order: which **job** is the longest (`gh run view <id>`), which **file** in it (the reporter prints each one's time), and whether that file
**computes or waits**: compare its wall time with its CPU time (`time bunx vitest run …`). A file that waits needs section 2 or 3, one that computes section 4.
More workers help only the ones that wait or whose machine has CPUs to spare, and they bring out every race of section 2 (#983, #988, #996).
