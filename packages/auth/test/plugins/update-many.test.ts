// The count that a plugin or a hook gets from the adapter's `updateMany` (#770), on a real Auth object with its journals.
import { env, runInDurableObject } from "cloudflare:test";
import { expect, it } from "vitest";
import { signedIn, signedUp } from "./helpers.ts";

type Adapter = { updateMany(q: object): Promise<number>; count(q: object): Promise<number>; transaction<R>(run: (a: Adapter) => Promise<R>): Promise<R> };
const adapter = <R>(run: (a: Adapter) => Promise<R>) =>
  runInDurableObject(env.AUTH.get(env.AUTH.idFromName("auth")), async (i) => run((await (i as unknown as { auth: { $context: Promise<{ adapter: Adapter }> } }).auth.$context).adapter));

it("the rows that were updated: one is 1, whatever its indexes and journals; none is 0", async () => {
  const [a, b] = [await signedUp("many-a"), await signedUp("many-b")];
  await signedIn(a.email);
  const of = (user: { id: string }) => [{ field: "userId", value: user.id }];
  const move = (from: { id: string }, to: { id: string }) => ({ model: "session", where: of(from), update: { userId: to.id } });
  const [mine, others] = await adapter(async (db) => [await db.count({ model: "session", where: of(a.user) }), await db.count({ model: "session", where: of(b.user) })]);
  expect([mine, others]).toEqual([2, 1]);
  // A column with an index, by itself and within a transaction.
  expect(await adapter((db) => db.updateMany(move(b.user, a.user)))).toBe(1);
  expect(await adapter((db) => db.transaction((tx) => tx.updateMany(move(a.user, b.user))))).toBe(3);
  expect(await adapter((db) => db.updateMany(move(a.user, b.user)))).toBe(0);
  // The user's own journal.
  expect(await adapter((db) => db.updateMany({ model: "user", where: [{ field: "id", value: a.user.id }], update: { name: "Another" } }))).toBe(1);
});
