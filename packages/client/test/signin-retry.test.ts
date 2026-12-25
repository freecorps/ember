// A sign-in whose token source fails at first (no network) is asked again with the backoff while something on the screen
// waits for it, not when the token of the user before would have been renewed (#825).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FUNCTION_SHARD, makeFunctionReference, unsafeRef, watchAuth } from "../src/index.ts";
import { makeClient, messagesServer } from "./helpers.ts";
import { useRealTime, useSimulatedTime } from "./sim-time.ts";

beforeEach(useSimulatedTime);
afterEach(useRealTime);

const me = unsafeRef<"query">("users:me");
const S = 1000;
const pass = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const claims = (t: string) => JSON.parse(atob(t.split(".")[1]!)) as { sub: string; exp: number };
const mint = (sub: string, more = {}) => `h.${btoa(JSON.stringify({ sub, exp: Math.floor(Date.now() / S) + 120, ...more })).replace(/=+$/, "")}.s`;

/** `ana` is signed in for 10 s, then `bob` signs in while his source fails for `down` s (and hers `before` s earlier). */
async function signIn(down: number, { open = true, before = 0 } = {}) {
  vi.setSystemTime(1_800_000_000_000);
  const server = messagesServer({ verify: (t) => (claims(t).exp * S <= Date.now() ? null : { subject: claims(t).sub, exp: claims(t).exp }) });
  let until = 0;
  let asked = 0;
  const source = (u: string) => async () => {
    asked++;
    if (Date.now() < until) throw new Error("no network");
    return mint(u);
  };
  const c = makeClient(server, { auth: source("ana"), onError: () => {} });
  const auth = watchAuth(c);
  auth.subscribe(() => {});
  let value: unknown;
  if (open) c.subscribe(me, {}, {}, (s) => (value = s.value));
  await pass(10 * S);
  const from = Date.now() + before * S;
  until = from + down * S;
  await pass(before * S);
  asked = 0;
  c.setAuth(source("bob"));
  let after: number | undefined;
  auth.subscribe(() => (after ??= auth.getSnapshot().status === "authenticated" ? (Date.now() - from) / S : undefined));
  await pass(300 * S);
  const r = { after, value, asked, status: auth.getSnapshot().status };
  c.close();
  return r;
}

describe("a sign-in whose source fails at first", () => {
  for (const [down, most] of [[5, 10], [35, 65]] as const)
    it(`for ${down} s: signed in within the backoff`, async () => {
      const r = await signIn(down);
      expect(r).toMatchObject({ value: "bob", status: "authenticated" });
      expect(r.after).toBeGreaterThanOrEqual(down);
      expect(r.after).toBeLessThanOrEqual(most);
    });

  it("in an outage that began before it, with the renewal of the token before due and gone", async () => {
    const r = await signIn(20, { before: 100 });
    expect(r).toMatchObject({ value: "bob", status: "authenticated" });
    expect(r.after).toBeLessThanOrEqual(45);
  });

  it("with nothing open, it is not asked over and over", async () => {
    expect((await signIn(10_000, { open: false })).asked).toBeLessThanOrEqual(2);
  });

  it("the first one of a page, with only a subscription that waits for the token to name its shard", async () => {
    let up = false;
    const server = messagesServer({ verify: (t) => ({ subject: claims(t).sub }) });
    const c = makeClient(server, { auth: async () => { if (!up) throw new Error("no network"); return mint("ana", { org: "acme" }); }, onError: () => {} });
    const ref = makeFunctionReference<"query">("users:me") as unknown as Record<symbol, unknown>;
    ref[FUNCTION_SHARD] = { kind: "org", fromClaim: "org" };
    const watched = c.watchQuery(ref as unknown as typeof me, {});
    watched.subscribe(() => {});
    await pass(3 * S);
    up = true;
    await pass(10 * S);
    expect(watched.getSnapshot().value).toBe("ana");
    expect(server.open("org:acme")).toHaveLength(1);
    c.close();
  });
});
