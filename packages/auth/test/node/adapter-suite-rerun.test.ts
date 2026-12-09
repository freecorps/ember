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
  it("ran: each sign-up in exactly 3 runs (its email's lookup and reservation are its two needs), the reset's own transaction in 1", () => {
    console.log(`adapter suite through the re-run: ${runs.transactions} transactions, ${runs.reruns} re-runs`);
    const t = (name: string) => `Durable Object SQLite > ${name}`;
    // Every sign-up (each test below signs a user up first): run 1 meets the email's lookup inside the transaction
    // (a need), run 2 its reservation (a need: the email's directory shard is the other one), run 3 commits (K + 1 runs,
    // K = 2, §4.2). The password reset's own transaction (the token consumed, the password updated) is local: 1 run.
    // "should not sign in with invalid email" runs no transaction.
    expect(runs.perTx).toEqual([
      { test: t("should successfully sign up"), runs: 3 },
      { test: t("should successfully sign in"), runs: 3 },
      { test: t("should reset password with a single-use token"), runs: 3 },
      { test: t("should reset password with a single-use token"), runs: 1 },
      { test: t("should successfully get session"), runs: 3 },
      { test: t("should store and retrieve timestamps correctly across timezones"), runs: 3 },
      { test: t("should sign up with additional fields"), runs: 3 },
    ]);
    expect(runs).toMatchObject({ transactions: 7, reruns: 12 });
  });
});
