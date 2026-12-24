/** #651: what a renewal (`TokenRenewal`) does in the Auth object: it is no use of an API key, whatever the key looks like. */
import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, expect, it } from "vitest";
import { isSessionTokenShape } from "../src/routing.ts";
import { Client, rnd } from "./helpers.ts";
import { feedAuthOf, feedSwitch } from "./worker.ts";

afterEach(() => void (feedSwitch.variant = undefined));

/** An Auth object of `variant`, with a user, their session and an API key. */
async function world(variant: "apikey" | "apikeyStored" | "base") {
  feedSwitch.variant = variant;
  const name = `renewal-${rnd()}`;
  const c = new Client();
  const req = (path: string, body?: unknown) => c.req(`/api/auth${path}`, { ...(body ? { body } : {}), headers: { "x-auth": "feed", "x-feed-name": name } });
  expect((await req("/sign-up/email", { email: `u-${rnd()}@example.com`, password: "correct horse battery staple", name: "U" })).status).toBe(200);
  const { session } = (await req("/get-session")).json as { session: { id: string; token: string } };
  const sql = (q: string, ...p: unknown[]) => runInDurableObject(env.AUTH_FEED.get(env.AUTH_FEED.idFromName(name)), (_i, s: DurableObjectState) => s.storage.sql.exec(q, ...p).toArray());
  return { req, session, sql, auth: feedAuthOf(name) };
}
const newKey = async (w: Awaited<ReturnType<typeof world>>) => (await w.req("/api-key/create", { name: "k" })).json as { key: string; id: string };

it("a key with a session token's shape, read from the bearer: no use counted, a client's own frames or not", async () => {
  const w = await world("apikey");
  const { key, id } = await newKey(w);
  expect(isSessionTokenShape(key)).toBe(true);
  const { subject, claims } = (await w.auth.verify(key))!;
  expect(claims!.sid).toBe(id);
  const uses = () => w.sql(`SELECT "requestCount", "remaining", "lastRequest" FROM "apikey" WHERE id = ?`, id);
  const before = await uses();
  for (const used of [false, true, true]) expect(await w.auth.verify(key, { renewal: { subject, sid: id, used } })).toMatchObject({ subject, claims: { sid: id } });
  expect(await uses()).toEqual(before);
});

it("a session is extended by a renewal whose client was there, by no other, and only by its own token", async () => {
  const w = await world("base");
  const { subject } = (await w.auth.verify(w.session.token))!;
  const ends = new Date(Date.now() + 86_400_000).toISOString();
  await w.sql(`UPDATE "session" SET "expiresAt" = ? WHERE id = ?`, ends, w.session.id);
  const end = async () => Date.parse(String((await w.sql(`SELECT "expiresAt" FROM "session" WHERE id = ?`, w.session.id))[0]!.expiresAt));
  const renew = (token: string, used: boolean) => w.auth.verify(token, { renewal: { subject, sid: w.session.id, used } });
  expect(await renew(w.session.token, false)).not.toBeNull();
  expect(await end()).toBe(Date.parse(ends));
  expect(await renew("x".repeat(32), true)).toBeNull();
  expect(await end()).toBe(Date.parse(ends));
  expect(await renew(w.session.token, true)).toMatchObject({ subject, claims: { sid: w.session.id } });
  expect(await end()).toBeGreaterThan(Date.parse(ends) + 86_400_000);
});

it("a key in the plugin's `customStorage` has no row to find by its id: a request goes, a renewal does not (contracts.md)", async () => {
  const w = await world("apikeyStored");
  const { key, id } = await newKey(w);
  expect(await w.sql(`SELECT id FROM "apikey"`)).toEqual([]);
  const { subject, claims } = (await w.auth.verify(key))!;
  expect(claims!.sid).toBe(id);
  for (const used of [false, true]) expect(await w.auth.verify(key, { renewal: { subject, sid: id, used } })).toBeNull();
  // As for a `sensitive` check of a JWT from such a key.
  expect(await w.auth.verify(key)).not.toBeNull();
});
