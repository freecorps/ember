/**
 * Better Auth's adapter conformance suite (@better-auth/test-utils) at N = 2 through the adapter's router (#217 c3a,
 * docs/design/auth-sharding.md §18 c3a). The suite's adapter is shard 1's; the suite draws untagged ids, which the
 * owner rule places on shard 0, so every operation it makes is classified, sent through `Auth.remote` and served by
 * shard 0's router, and every directory key it writes is reserved by shard 0, the committing shard (RB3-3), with the
 * directory of either shard. N = 1 runs the same suite unchanged in workerd (`test/adapter.test.ts`, all 460).
 *
 * The tests the router refuses are disabled by name (`DISABLED`, `adapter-suite-disabled.ts`), each with the clause kind
 * that makes it unroutable; `shard-router.test.ts` pins the list and asserts `AuthNotRoutable` for each kind.
 *
 * Deterministic placement: the suite builds a user's email from an id it draws (`user-<id>@email.com`, through
 * `customIdGenerator`), so the generator below draws only ids whose email's directory shard is not `EXEC`. Every
 * sign-up's lookup of its email inside its transaction then reads another shard, which c3b's re-run serves; past it,
 * its user (an untagged id, homed on shard 0) is created from `EXEC` inside the transaction with its email, a remote
 * key write that D-77 keeps refused: refused, every run (`transaction-read`), never by the luck of a random email
 * landing on `EXEC`. The same six tests with ids placed as Ember places them pass through the re-run
 * (`adapter-suite-rerun.test.ts`).
 */
import {
  authFlowTestSuite,
  caseInsensitiveTestSuite,
  joinsTestSuite,
  normalTestSuite,
  numberIdTestSuite,
  testAdapter,
  transactionsTestSuite,
  uuidTestSuite,
} from "@better-auth/test-utils/adapter";
import { generateId } from "@better-auth/core/utils/id";
import { place } from "../../src/routing.ts";
import { DISABLED } from "./adapter-suite-disabled.ts";
import { EXEC, N, placeKey, suiteNodes } from "./adapter-suite-nodes.ts";

const { adapter, runMigrations } = suiteNodes();

/** The suite's id generator: Better Auth's own, keeping only ids whose `user-<id>@email.com` has its directory shard off `EXEC`. */
async function idOffExec(): Promise<string> {
  for (;;) {
    const id = generateId();
    if ((await place(await placeKey, `email:user-${id}@email.com`.toLowerCase())) % N !== EXEC) return id;
  }
}

const { execute } = await testAdapter({
  customIdGenerator: idOffExec,
  adapter,
  runMigrations,
  tests: [
    normalTestSuite({ disableTests: DISABLED.normal }),
    transactionsTestSuite({ disableTests: DISABLED.transactions }),
    authFlowTestSuite({ disableTests: DISABLED.authFlow }),
    joinsTestSuite({ disableTests: DISABLED.joins }),
    numberIdTestSuite({ disableTests: DISABLED.numberId }),
    uuidTestSuite({ disableTests: DISABLED.uuid }),
    caseInsensitiveTestSuite({ disableTests: DISABLED.caseInsensitive }),
  ],
});

execute();
