/** #651: how long what a session token answered may be used runs from the question, not from the answer. */
import { expect, it } from "vitest";
import { createVerifier } from "../../src/verify-core.ts";

it("a slow lookup's older claims end no later than those of a newer, faster one", async () => {
  let now = 1_000_000_000;
  const waiting: Array<(claims: object) => void> = [];
  const v = createVerifier({
    now: () => now,
    jwks: { fetch: async () => ({ keys: [] }) },
    appClaims: 300,
    lookup: () => new Promise((r) => waiting.push((claims) => r({ userId: "u", sessionId: "s", expiresAt: now + 7 * 86_400_000, claims } as never))),
  });
  const old = v.verify("a".repeat(32));
  now += 1_000;
  const fresh = v.verify("a".repeat(32));
  waiting[1]!({ role: "member" });
  const second = await fresh;
  now += 8_000;
  waiting[0]!({ role: "admin" });
  expect((await old)?.exp).toBe(1_000_300);
  expect(second?.exp).toBe(1_000_301);
});

it("a renewal is checked by the id of the session or the key, for its user; the Auth object is told when a client was there", async () => {
  const asked: object[] = [];
  const v = createVerifier({
    jwks: { fetch: async () => ({ keys: [] }) },
    appClaims: 300,
    lookup: async (q) => (asked.push(q), { userId: "u", sessionId: "s", expiresAt: Date.now() + 1e6, claims: {} } as never),
  });
  const [session, key] = ["a".repeat(32), "k".repeat(64)];
  for (const token of [session, key]) for (const used of [false, true]) expect((await v.verify(token, { renewal: { subject: "u", sid: "s", used } }))?.subject).toBe("u");
  expect(asked).toEqual([session, key].flatMap((token) => [{ sessionId: "s", renewal: {} }, { sessionId: "s", renewal: { extend: token } }]));
  expect(await v.verify(key, { renewal: { subject: "somebody else", sid: "s", used: false } })).toBeNull();
  asked.length = 0;
  await v.verify(key, { renewal: { subject: "u", used: false } });
  expect(asked).toEqual([{ token: key }]);
});
