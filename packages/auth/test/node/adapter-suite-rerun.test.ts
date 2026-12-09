/**
 * #217 c3b (docs/design/auth-sharding.md §4.2, §18 c3b): Better Auth's auth-flow suite at N = 2 through the re-run,
 * nothing disabled. Its six tests are the `transaction-read` entries of the untagged run (`adapter-suite-shards.test.ts`),
 * where the suite's untagged user ids put every user on shard 0 and D-77 refuses the user's create from `EXEC`.
 *
 * Here ids are placed as Ember's placement places a sign-up's (the user's home is the executing shard, `EXEC`), and
 * every email's directory shard is the other one: each sign-up's lookup of its email inside its transaction and its
 * email's reservation are needs, so every sign-up commits through the re-run (rollback, the lookup and the reserve
 * outside the transaction, then the run that commits), at most K + 1 runs.
 */
import { authFlowTestSuite, testAdapter } from "@better-auth/test-utils/adapter";
import { describe, expect, it } from "vitest";
import { place, taggedRandom } from "../../src/routing.ts";
import { EXEC, N, placeKey, suiteNodes } from "./adapter-suite-nodes.ts";

const { adapter, runMigrations, runs, overrideBetterAuthOptions } = suiteNodes({ placed: true });

/** Ids in `EXEC`'s bucket (its rows are its own), whose `user-<id>@email.com` has its directory shard off `EXEC`. */
async function placedOffExec(): Promise<string> {
  for (;;) {
    const id = taggedRandom(EXEC);
    if ((await place(await placeKey, `email:user-${id}@email.com`.toLowerCase())) % N !== EXEC) return id;
  }
}

const { execute } = await testAdapter({
  customIdGenerator: placedOffExec,
  adapter,
  runMigrations,
  overrideBetterAuthOptions,
  tests: [authFlowTestSuite()],
});

execute();

// Registered after the suite's tests, so it runs after them.
describe("the re-run under the suite", () => {
  it("ran: transactions rolled back for a re-run and ran again (each sign-up's email lookup and reservation are needs)", () => {
    console.log(`adapter suite through the re-run: ${runs.transactions} transactions, ${runs.reruns} re-runs`);
    expect(runs.reruns).toBeGreaterThan(0);
  });
});
